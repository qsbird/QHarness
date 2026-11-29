import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AgentModelRuntime,
  ContextAssembler,
  type LoopCallbacks,
  type QStreamFn,
  createAgentRuntime,
  completeTextViaAcp,
  createDeepSeekRuntime,
  createReadOnlyTools,
  createRuntimeTools,
  formatContextAsAcpPrompt,
  runAcpAgentTurn,
  runQAgentTurn,
} from "@qharness/agent-core";
import { LocalWindowsRuntime } from "@qharness/runtime-daemon";
import { isCodexReasoningEffort } from "@qharness/shared";
import type {
  AgentProfile,
  AiZoneScanProposal,
  CliToolAvailability,
  CodexModelListResponse,
  CollectiveDecisionRecord,
  ContextManifest,
  ContextPreview,
  CreateAgentProfileInput,
  CreateProjectInput,
  DeepSeekSettings,
  FileDiffEntry,
  FileTreeEntry,
  ForkInput,
  HygieneActionInput,
  OAuthProviderId,
  OAuthProviderStatus,
  ProjectRecord,
  ResolveDecisionInput,
  RunMultiAgentInput,
  RunTurnInput,
  ScratchArtifact,
  SessionRecord,
  TurnMessageRecord,
  TurnNode,
  UpdateAgentProfileInput,
  WsServerEvent,
  ZonePolicy,
  ZoneRule,
} from "@qharness/shared";
import { ZoneResolver, runAiZoneScan } from "@qharness/zone-engine";
import { QHarnessDb, uuidv7 } from "./db.js";
import { MultiAgentOrchestrator,runCandidateChecks } from "./multi-agent-orchestrator.js";
import { TaskWorkspaces } from "./task-workspaces.js";
import { issue, WorkbenchStore } from "./workbench-store.js";
import { TurnRecovery, hasUnknownWrite, toolsForRetry } from "./turn-recovery.js";
import { WorkspaceOperations } from "./workspace-operations.js";
import { ManagementControls } from "./management.js";
import { OAuthManager, detectCliTools } from "./oauth-manager.js";
import { SqliteCredentialStore } from "./oauth-store.js";
import { DiscussionStore, acpIdentity, conflict, freezeInput, identity, readOnlyAnswer, type FrozenInput } from "./discussions.js";
import { DiscussionFiles } from "./discussion-snapshot.js";
import { anchoredLines, parseAnswerJson,parseProposedEdit, replaceSelection } from "./selected-edit.js";
import { resolveTurnReferences } from "./turn-references.js";
import { configurationKey, recordTest, testFailure, withLastTest } from "./model-diagnostics.js";
import type { Participant, ResultSelection } from "@qharness/shared";

export interface ModelFactoryOverride {
  createRuntime: (settings: DeepSeekSettings) => {
    model: Model<Api>;
    streamFn: QStreamFn;
    completeText: (prompt: string, signal?: AbortSignal) => Promise<string>;
  };
  createAgentRuntime?: (agent: AgentProfile, fallbackDeepSeek: DeepSeekSettings) => AgentModelRuntime;
}

export interface SessionTreeServiceOptions {
  dataDir?: string;
  modelFactory?: ModelFactoryOverride;
  oauthFetch?: typeof fetch;
  onEvent?: (event: WsServerEvent) => void;
}

interface ActiveRunControl {
  abortController: AbortController;
  steeringQueue?: string[];
  promise: Promise<TurnNode>;
}

interface ProjectImportResult {
  project: ProjectRecord;
  session: SessionRecord;
  nodes: TurnNode[];
}

export class SessionTreeService {
  readonly discussions: DiscussionStore;
  readonly workbench: WorkbenchStore;
  private readonly recovery: TurnRecovery;
  private readonly recovering = new Map<string, Promise<void>>();
  readonly db: QHarnessDb;
  readonly operations: WorkspaceOperations;
  readonly management: ManagementControls;
  readonly credentialStore: SqliteCredentialStore;
  readonly oauthManager: OAuthManager;
  private readonly dataDir?: string;
  private readonly modelFactory?: ModelFactoryOverride;
  private readonly onEvent?: (event: WsServerEvent) => void;
  private readonly runtimes = new Map<string, LocalWindowsRuntime>();
  private readonly projectImports = new Map<string, Promise<ProjectImportResult>>();
  private readonly taskWorkspaces: TaskWorkspaces;
  private readonly candidateSessions = new Set<string>();
  private readonly activeRuns = new Map<string, ActiveRunControl>();
  private readonly preparingTurns = new Set<string>();
  private readonly assembler = new ContextAssembler();
  private readonly orchestrator: MultiAgentOrchestrator;

  constructor(options?: SessionTreeServiceOptions) {
    this.dataDir = options?.dataDir;
    this.taskWorkspaces = new TaskWorkspaces(this.dataDir);
    this.modelFactory = options?.modelFactory;
    this.onEvent = options?.onEvent;
    this.db = new QHarnessDb(this.dataDir);
    this.workbench = new WorkbenchStore(this.db);
    this.management = new ManagementControls(this.db, (event) => this.emit(event));
    this.operations = new WorkspaceOperations(this, (event) => this.emit(event));
    this.discussions = new DiscussionStore(this.db, (event) => this.emit(event));
    this.recovery = new TurnRecovery(this.db);
    this.credentialStore = new SqliteCredentialStore(this.db);
    this.oauthManager = new OAuthManager(this.credentialStore, {
      fetchImpl: options?.oauthFetch,
    });
    this.orchestrator = new MultiAgentOrchestrator({
      db: this.db,
      management: this.management,
      getTaskRuntime: (id) => this.getTaskRuntime(id),
      createIsolatedRuntime: (id, key, tree, overrides) =>
        this.createIsolatedRuntime(id, key, tree, overrides),
      getSessionOrThrow: (sessionId) => this.getSessionOrThrow(sessionId),
      getProjectOrThrow: (projectId) => this.getProjectOrThrow(projectId),
      assembler: this.assembler,
      resolveAgentModelRuntime: (agent, settings) => this.resolveAgentRuntime(agent, settings),
      emit: (event) => this.emit(event),
      protectUnsavedHumanEdits: (project, session) => this.protectUnsavedHumanEdits(project, session),
      checkoutNode: (sessionId, targetNodeId) => this.checkoutNode(sessionId, targetNodeId),
      getAncestorChain: (sessionId, leafNodeId) => this.getAncestorChain(sessionId, leafNodeId),
      resolveEffectiveBranchOverrides: (sessionId, nodeId, extra) =>
        this.resolveEffectiveBranchOverrides(sessionId, nodeId, extra),
      buildDefaultManifest: (sessionId, parentId) => this.buildDefaultManifest(sessionId, parentId),
    });
  }

  close(): void {
    this.management.close();
    this.db.close();
  }
  async stopActiveTurns() {
    const runs = [...this.activeRuns.values()];
    for (const run of runs) run.abortController.abort();
    await Promise.allSettled([...runs.map((run) => run.promise), this.orchestrator.stopActiveRuns()]);
  }

  private emit(event: WsServerEvent): void {
    this.workbench.event(event);
    this.onEvent?.(event);
  }

  notifyWorkspaceChanged(sessionId: string): void {
    this.emit({ type: "workspace_updated", sessionId, reason: "mutation" });
  }

  getRuntime(project: ProjectRecord): LocalWindowsRuntime {
    let rt = this.runtimes.get(project.id);
    if (!rt) {
      rt = new LocalWindowsRuntime(project.rootPath, { dataDir: this.dataDir });
      this.runtimes.set(project.id, rt);
    }
    return rt;
  }

  private getModelRuntime() {
    const settings = this.db.getDeepSeekSettings();
    return this.modelFactory
      ? this.modelFactory.createRuntime(settings)
      : createDeepSeekRuntime(settings);
  }

  async getTaskRuntime(sessionId: string) {
    const { session, project } = this.getSessionOrThrow(sessionId);
    const active = session.activeNodeId ? this.db.getTurnNode(session.activeNodeId) : null;
    return this.taskWorkspaces.open(
      project,
      session,
      this.getRuntime(project),
      active?.codeState?.postTreeHash ?? null,
      active?.zoneOverride,
      () => {
        const artifacts = new Set<string>();
        for (const node of this.db.listTurnNodes(sessionId)) {
          for (const name of node.contextManifest.pinnedArtifacts) artifacts.add(name);
          if (node.multiAgent?.spec?.artifactName) artifacts.add(node.multiAgent.spec.artifactName);
          if (node.kind === "consensus_decision" && node.multiAgent?.runId)
            artifacts.add("decision-" + node.multiAgent.runId.slice(-6) + ".md");
        }
        return artifacts;
      },
    );
  }

  async createIsolatedRuntime(sessionId: string, key: string, tree: string, overrides?: ZoneRule[]) {
    const { project } = this.getSessionOrThrow(sessionId);
    return this.taskWorkspaces.isolate(
      sessionId,
      key,
      tree,
      project,
      this.getRuntime(project),
      overrides,
    );
  }

  async testModel(agentId: string) {
    const agent = this.db.getAgentProfile(agentId);
    if (!agent) throw issue(404, "找不到模型档案");
    const signature = configurationKey(this.db, agent);
    const started = Date.now(),
      signal = AbortSignal.timeout(30_000),
      prompt = "Reply only with OK.";
    let response: string;
    try {
      if (agent.provider === "agy-acp") {
        const root = path.resolve(tmpdir());
        const dir = await mkdtemp(path.join(root, "qh-model-test-"));
        try {
          response = await completeTextViaAcp({
            command: agent.cliCommand || "agy",
            args: agent.cliArgs?.length ? agent.cliArgs : ["acp"],
            cwd: dir,
            prompt,
            modelId: agent.modelId,
            signal,
            timeoutMs: 30_000,
          });
        } finally {
          if (path.dirname(dir) === root && path.basename(dir).startsWith("qh-model-test-"))
            await rm(dir, { recursive: true, force: true });
        }
      } else {
        const runtime = this.resolveAgentRuntime(agent, this.db.getDeepSeekSettings());
        response = await runtime.completeText(prompt, signal);
      }
      if (!response?.trim() || (agent.provider === "agy-acp" && response === "(empty ACP response)"))
        throw new Error("empty");
    } catch (error) {
      const detail = testFailure(error, signal.aborted);
      recordTest(this.db, agent.id, signature, {startedAt:started, testedAt:Date.now(), elapsedMs:Date.now()-started, ok:false, detail});
      throw issue(502, agent.name + " · " + detail);
    }
    recordTest(this.db, agent.id, signature, {startedAt:started, testedAt:Date.now(), elapsedMs:Date.now()-started, ok:true, detail:"测试通过"});
    return {
      agentId: agent.id,
      name: agent.name,
      provider: agent.provider,
      modelId: agent.modelId,
      elapsedMs: Date.now() - started,
      ok: true,
    };
  }

  private resolveAgentRuntime(agent: AgentProfile, settings: DeepSeekSettings): AgentModelRuntime {
    if (this.modelFactory?.createAgentRuntime) {
      return this.modelFactory.createAgentRuntime(agent, settings);
    }
    if (this.modelFactory?.createRuntime) {
      return this.modelFactory.createRuntime({
        apiKey: agent.apiKey || settings.apiKey,
        baseUrl: agent.baseUrl || settings.baseUrl,
        modelId: agent.modelId || settings.modelId,
        thinkingEnabled: agent.thinkingEnabled,
        maxSteps: agent.maxSteps ?? settings.maxSteps ?? 0,
      });
    }
    return createAgentRuntime(agent, settings, this.credentialStore);
  }

  getOAuthStatuses(): Promise<OAuthProviderStatus[]> {
    return this.oauthManager.listStatuses();
  }

  listCodexModels(refresh = false): Promise<CodexModelListResponse> {
    return this.oauthManager.listCodexModels({ refresh });
  }

  startOAuthLogin(
    providerId: OAuthProviderId,
    method: "browser" | "device_code",
  ): Promise<OAuthProviderStatus> {
    return this.oauthManager.startLogin(providerId, method);
  }

  submitOAuthCode(providerId: OAuthProviderId, input: string): boolean {
    return this.oauthManager.submitManualCode(providerId, input);
  }

  cancelOAuthLogin(providerId: OAuthProviderId): boolean {
    return this.oauthManager.cancelLogin(providerId);
  }

  logoutOAuth(providerId: OAuthProviderId): Promise<OAuthProviderStatus> {
    return this.oauthManager.logout(providerId);
  }

  detectCliTools(): CliToolAvailability[] {
    return detectCliTools();
  }

  listAgents(): AgentProfile[] {
    return this.db.listAgentProfiles().map(p => withLastTest(this.db,p));
  }

  createAgent(input: CreateAgentProfileInput): AgentProfile {
    return this.db.createAgentProfile(input);
  }

  updateAgent(id: string, partial: UpdateAgentProfileInput): AgentProfile {
    return withLastTest(this.db,this.db.updateAgentProfile(id, partial));
  }

  deleteAgent(id: string): boolean {
    return this.db.deleteAgentProfile(id);
  }

  isTaskBusy(sessionId: string) {
    return (
      this.preparingTurns.has(sessionId) ||
      this.candidateSessions.has(sessionId) ||
      [...this.activeRuns.keys()].some((id) => this.db.getTurnNode(id)?.sessionId === sessionId)
    );
  }

  private assertTaskIdle(sessionId: string) {
    if (this.isTaskBusy(sessionId))
      throw Object.assign(new Error("任务仍在执行，请在完成或停止后切换。"), { statusCode: 409 });
  }

  async startMultiAgentRun(
    sessionId: string,
    input: RunMultiAgentInput,
  ): Promise<{ runId: string; completion: Promise<TurnNode> }> {
    this.assertTaskIdle(sessionId);
    this.candidateSessions.add(sessionId);
    try {
      const additions = this.db.taskMaterials(sessionId);
      const guide = this.db.getSession(sessionId)?.workflow?.preset.guide;
      const prompt = [input.prompt, guide, additions].filter(Boolean).join("\n\n");
      const run = await this.orchestrator.startRun(sessionId, { ...input, prompt });
      void run.completion.then(
        () => this.candidateSessions.delete(sessionId),
        () => this.candidateSessions.delete(sessionId),
      );
      return run;
    } catch (e) {
      this.candidateSessions.delete(sessionId);
      throw e;
    }
  }

  abortMultiAgentRun(runId: string): boolean {
    return this.orchestrator.abortRun(runId);
  }

  waitForMultiAgentRun(runId: string): Promise<TurnNode | null> {
    return this.orchestrator.waitForRun(runId);
  }

  listCandidateRuns(sessionId: string) {
    this.getSessionOrThrow(sessionId);
    return this.orchestrator.listRuns(sessionId);
  }

  adoptCandidateMetadata(decisionNodeId: string, candidateId: string): CollectiveDecisionRecord {
    const d = this.db.getTurnNode(decisionNodeId);
    const record = d?.multiAgent;
    const cand = record?.candidates?.find((c) => c.nodeId === candidateId);
    const node = this.db.getTurnNode(candidateId);
    if (
      !d ||
      d.kind !== "consensus_decision" ||
      !record ||
      !cand ||
      !node?.codeState ||
      node.sessionId !== d.sessionId ||
      node.status !== "completed"
    )
      throw new Error("无法从这个决策中采纳所选候选。");
    return {
      ...record,
      winningCandidateNodeId: candidateId,
      winningAgentName: cand.agentName,
      outcome: "approved",
      rationale: cand.summary,
      adoptedChecks: cand.checks,
      humanOverride: { chosenCandidateNodeId: candidateId, decision: "approve", decidedAt: Date.now() },
    };
  }

  async verifyAdoption(sessionId: string, record: CollectiveDecisionRecord, tree: string) {
    const candidate = record.candidates?.find((c) => c.nodeId === record.winningCandidateNodeId);
    if (candidate?.treeHash === tree || !record.checkPlan?.length) return record;
    const { project } = this.getSessionOrThrow(sessionId);
    const runner = await this.createIsolatedRuntime(sessionId, "verify-" + uuidv7(), tree);
    return {
      ...record,
      adoptedChecks: await runCandidateChecks(runner, tree, record.checkPlan, project.zonePolicy),
    };
  }

  async resolveDecision(
    sessionId: string,
    input: ResolveDecisionInput,
  ): Promise<{ node: TurnNode; nodes: TurnNode[]; session: SessionRecord }> {
    this.assertTaskIdle(sessionId);
    const { session } = this.getSessionOrThrow(sessionId);
    const decision = this.db.getTurnNode(input.decisionNodeId);
    if (
      !decision?.multiAgent ||
      decision.sessionId !== sessionId ||
      decision.kind !== "consensus_decision"
    )
      throw new Error("决策节点无效。");
    const target = session.activeNodeId && this.db.getTurnNode(session.activeNodeId);
    if (!target || !target.codeState) throw new Error("当前节点缺少代码版本。");
    let result: TurnNode;
    if (
      input.action === "reject" ||
      (input.action === "approve_as_is" && !decision.multiAgent.candidates?.length)
    ) {
      const reject = input.action === "reject";
      result = {
        id: uuidv7(),
        sessionId,
        parentId: target.id,
        kind: "consensus_decision",
        branchName: session.activeBranchName,
        status: "completed",
        userPrompt: reject ? "保留当前实现，放弃候选" : "确认评审结果",
        createdAt: Date.now(),
        completedAt: Date.now(),
        contextManifest: this.buildDefaultManifest(sessionId, target.id),
        capsule: {
          summary: input.note || "已记录人工决定。",
          decisions: [],
          touchedFiles: [],
          estimatedTokens: 20,
        },
        codeState: { ...target.codeState, preTreeHash: target.codeState.postTreeHash, changedFiles: [] },
        multiAgent: {
          ...decision.multiAgent,
          outcome: reject ? "rejected" : "approved",
          humanOverride: {
            decision: reject ? "reject" : "approve",
            note: input.note,
            decidedAt: Date.now(),
          },
        },
      };
      this.db.insertTurnNode(result);
      this.db.updateSessionActive(sessionId, result.id, result.branchName);
      this.emit({
        type: "tree_updated",
        sessionId,
        activeNodeId: result.id,
        nodes: this.db.listTurnNodes(sessionId),
      });
    } else {
      const cand = input.candidateNodeId ?? decision.multiAgent.winningCandidateNodeId;
      if (!cand) throw new Error("请选择候选。");
      this.adoptCandidateMetadata(decision.id, cand);
      const op = await this.operations.preview(sessionId, {
        kind: "adopt_candidate",
        sourceNodeId: cand,
        targetNodeId: target.id,
        decisionNodeId: decision.id,
        includeCode: true,
      });
      if (op.conflicts.length)
        throw Object.assign(new Error("候选与当前版本存在冲突：" + op.conflicts.join(", ")), {
          statusCode: 409,
        });
      const applied = await this.operations.apply(sessionId, op.operationId);
      result = this.db.getTurnNode(applied.nodeId!)!;
    }
    return {
      node: result,
      nodes: this.db.listTurnNodes(sessionId),
      session: this.db.getSession(sessionId)!,
    };
  }

  listProjects(): ProjectRecord[] {
    return this.db.listProjects();
  }

  getProjectOrThrow(projectId: string): ProjectRecord {
    const p = this.db.getProject(projectId);
    if (!p) throw new Error(`Project not found: ${projectId}`);
    return p;
  }

  getSessionOrThrow(sessionId: string): { session: SessionRecord; project: ProjectRecord } {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const project = this.getProjectOrThrow(session.projectId);
    return { session, project };
  }

  async createProject(input: CreateProjectInput): Promise<ProjectImportResult> {
    const resolvedRoot = path.resolve(input.rootPath);
    if (!existsSync(resolvedRoot)) {
      throw new Error(`Project directory does not exist: ${resolvedRoot}`);
    }
    const root = realpathSync(resolvedRoot);
    const key = root.toLowerCase();
    const pending = this.projectImports.get(key);
    if (pending) return pending;

    const importing = this.importProject(root, input.name);
    this.projectImports.set(key, importing);
    try {
      return await importing;
    } finally {
      this.projectImports.delete(key);
    }
  }

  private async importProject(root: string, name?: string): Promise<ProjectImportResult> {
    const existing = this.db.getProjectByRootPath(root);
    if (existing) {
      const sessions = this.db.listSessions(existing.id);
      const session =
        (existing.activeSessionId
          ? sessions.find((s) => s.id === existing.activeSessionId)
          : sessions[0]) ?? (await this.createSession(existing.id, "Main Session")).session;
      const nodes = this.db.listTurnNodes(session.id);
      if (!session.activeNodeId && nodes.length === 0) {
        nodes.push(await this.createBaselineCheckpoint(existing, session));
      }
      return { project: this.getProjectOrThrow(existing.id), session, nodes };
    }

    const source = new LocalWindowsRuntime(root, { dataDir: this.dataDir });
    const prescan = await source.inspectRepo();
    const initialPolicy: ZonePolicy = {
      version: 1,
      defaultZone: "readonly",
      rules: prescan.candidateRules,
      cmakePresets: prescan.suggestedCmake,
    };

    const projectId = uuidv7();
    const sessionId = uuidv7();
    const now = Date.now();
    const project: ProjectRecord = {
      id: projectId,
      name: name?.trim() || path.basename(root),
      rootPath: source.realRootPath,
      driverType: "local-windows",
      zonePolicy: initialPolicy,
      activeSessionId: sessionId,
      createdAt: now,
    };
    const session: SessionRecord = {
      id: sessionId,
      projectId,
      title: "Main Session",
      activeNodeId: null,
      activeBranchName: "main",
      createdAt: now,
    };
    const runtime = await this.taskWorkspaces.open(project, session, source, null);
    const rootNode = await this.buildBaselineCheckpoint(project, session, runtime, source);
    session.activeNodeId = rootNode.id;
    this.db.db.exec("SAVEPOINT import_project");
    try {
      this.db.insertProject(project);
      this.db.insertSession(session);
      this.db.insertTurnNode(rootNode);
      this.db.db.exec("RELEASE import_project");
    } catch (error) {
      this.db.db.exec("ROLLBACK TO import_project; RELEASE import_project");
      throw error;
    }
    this.runtimes.set(project.id, source);
    return { project, session, nodes: [rootNode] };
  }

  private async createBaselineCheckpoint(
    project: ProjectRecord,
    session: SessionRecord,
  ): Promise<TurnNode> {
    const runtime = await this.getTaskRuntime(session.id);
    const rootNode = await this.buildBaselineCheckpoint(project, session, runtime, this.getRuntime(project));
    this.db.insertTurnNode(rootNode);
    this.db.updateSessionActive(session.id, rootNode.id, "main");
    session.activeNodeId = rootNode.id;
    return rootNode;
  }

  private async buildBaselineCheckpoint(
    project: ProjectRecord,
    session: SessionRecord,
    runtime: LocalWindowsRuntime,
    source: LocalWindowsRuntime,
  ): Promise<TurnNode> {
    const treeHash = await runtime.snapshotCapture(project.zonePolicy);
    const realHead = await source.getRealGitHead();
    const now = Date.now();
    return {
      id: uuidv7(),
      sessionId: session.id,
      parentId: session.activeNodeId,
      branchName: "main",
      kind: "checkpoint",
      status: "completed",
      userPrompt: "Initial baseline checkpoint",
      contextManifest: { inheritedNodes: [], pinnedArtifacts: [], injectedFiles: [] },
      capsule: {
        summary: `Initialized baseline snapshot (${treeHash.slice(0, 8)})`,
        decisions: [],
        touchedFiles: [],
        estimatedTokens: 16,
      },
      codeState: {
        realHeadCommit: realHead,
        preTreeHash: treeHash,
        postTreeHash: treeHash,
        changedFiles: [],
        readonlyViolations: [],
        hygieneWarnings: [],
      },
      createdAt: now,
      completedAt: now,
    };
  }

  async useProjectBaseline(sessionId: string) {
    this.assertTaskIdle(sessionId);
    const { session, project } = this.getSessionOrThrow(sessionId);
    const source = this.getRuntime(project),
      head = session.activeNodeId && this.db.getTurnNode(session.activeNodeId);
    if (head && head.codeState && (await source.shadowGit.hasTree(head.codeState.postTreeHash)))
      throw new Error("当前任务快照仍可用。");
    const tree = await source.snapshotCapture(project.zonePolicy);
    const rt = await this.taskWorkspaces.open(project, session, source, tree);
    await rt.snapshotRestore(tree, project.zonePolicy);
    const node = await this.createBaselineCheckpoint(project, session);
    this.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: node.id,
      nodes: this.db.listTurnNodes(sessionId),
    });
    return { node, ...this.getSessionTree(sessionId) };
  }

  async createSession(
    projectId: string,
    title?: string,
    workflow?: SessionRecord["workflow"],
  ): Promise<{ session: SessionRecord; nodes: TurnNode[] }> {
    const project = this.getProjectOrThrow(projectId);
    const session: SessionRecord = {
      id: uuidv7(),
      projectId,
      title: title?.trim() || `Session ${new Date().toLocaleTimeString()}`,
      workflow,
      activeNodeId: null,
      activeBranchName: "main",
      createdAt: Date.now(),
    };
    this.db.insertSession(session);
    this.db.updateProjectActiveSession(projectId, session.id);
    const rootNode = await this.createBaselineCheckpoint(project, session);
    return { session, nodes: [rootNode] };
  }

  async scanProjectZones(projectId: string): Promise<AiZoneScanProposal> {
    const project = this.getProjectOrThrow(projectId);
    const runtime = this.getRuntime(project);
    const prescan = await runtime.inspectRepo();
    const settings = this.db.getDeepSeekSettings();
    const hasKey = Boolean(settings.apiKey || process.env.DEEPSEEK_API_KEY);
    if (!hasKey && !this.modelFactory) {
      return runAiZoneScan(prescan);
    }
    const { completeText } = this.getModelRuntime();
    return runAiZoneScan(prescan, (prompt) => completeText(prompt));
  }

  updateZonePolicy(projectId: string, policy: ZonePolicy): ProjectRecord {
    const project = this.getProjectOrThrow(projectId);
    this.db.updateProjectPolicy(project.id, policy);
    return this.getProjectOrThrow(projectId);
  }

  getSessionTree(sessionId: string): {
    project: ProjectRecord;
    session: SessionRecord;
    nodes: TurnNode[];
  } {
    const { session, project } = this.getSessionOrThrow(sessionId);
    return {
      project,
      session,
      nodes: this.db.listTurnNodes(sessionId),
    };
  }

  getAncestorChain(sessionId: string, leafNodeId: string | null): TurnNode[] {
    if (!leafNodeId) return [];
    const all = this.db.listTurnNodes(sessionId);
    const byId = new Map(all.map((n) => [n.id, n]));
    const chain: TurnNode[] = [];
    const visited = new Set<string>();
    let curId: string | null = leafNodeId;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const node = byId.get(curId);
      if (!node) break;
      chain.push(node);
      curId = node.parentId;
    }
    return chain.reverse();
  }

  resolveEffectiveBranchOverrides(
    sessionId: string,
    nodeId: string | null,
    extraOverrides?: ZoneRule[],
  ): ZoneRule[] | undefined {
    const chain = this.getAncestorChain(sessionId, nodeId);
    const collected: ZoneRule[] = [];
    for (const node of chain) {
      if (node.zoneOverride?.length) {
        collected.push(...node.zoneOverride);
      }
    }
    if (extraOverrides?.length) {
      collected.push(...extraOverrides);
    }
    return collected.length > 0 ? collected : undefined;
  }

  buildDefaultManifest(sessionId: string, parentId: string | null): ContextManifest {
    const ancestors = this.getAncestorChain(sessionId, parentId).filter((n) => n.kind !== "checkpoint");
    const recentFullThreshold = Math.max(0, ancestors.length - 4);
    return {
      inheritedNodes: ancestors.map((node, idx) => ({
        nodeId: node.id,
        mode: idx >= recentFullThreshold ? "full" : "compact",
      })),
      pinnedArtifacts: [],
      injectedFiles: [],
    };
  }

  async previewContext(
    sessionId: string,
    parentId: string | null,
    prompt: string,
    manifest?: ContextManifest,
  ): Promise<ContextPreview> {
    const { project } = this.getSessionOrThrow(sessionId);
    const runtime = await this.getTaskRuntime(sessionId);
    const ancestors = this.getAncestorChain(sessionId, parentId);
    const effectiveManifest = manifest ?? this.buildDefaultManifest(sessionId, parentId);
    const messagesByNodeId = this.db.getMessagesForNodes(ancestors.map((a) => a.id));
    const branchOverrides = this.resolveEffectiveBranchOverrides(sessionId, parentId);
    const tools = createRuntimeTools(runtime, () => ({
      policy: project.zonePolicy,
      branchOverrides,
    })).map((t) => t.declaration);

    const { preview } = await this.assembler.assemble(
      {
        policy: project.zonePolicy,
        branchOverrides,
        tools,
        ancestorNodes: ancestors,
        messagesByNodeId,
        selectedConclusions: this.selectedContext(ancestors, effectiveManifest, parentId)
          .selectedConclusions,
        manifest: effectiveManifest,
        currentPrompt: prompt || "(empty draft)",
        driver: runtime,
      },
      false,
    );
    return preview;
  }

  /**
   * Captures any uncommitted manual edits on the currently active node as a `human_edit`
   * child node before switching/forking/running from another node.
   */
  private async protectUnsavedHumanEdits(
    project: ProjectRecord,
    session: SessionRecord,
  ): Promise<TurnNode | null> {
    if (!session.activeNodeId) return null;
    const activeNode = this.db.getTurnNode(session.activeNodeId);
    if (!activeNode?.codeState) return activeNode;

    const runtime = await this.getTaskRuntime(session.id);
    const branchOverrides = this.resolveEffectiveBranchOverrides(session.id, activeNode.id);
    const currentTree = await runtime.snapshotCapture(project.zonePolicy, branchOverrides);

    if (currentTree === activeNode.codeState.postTreeHash) {
      return activeNode;
    }

    const changedFiles = await runtime.snapshotFiles(activeNode.codeState.postTreeHash, currentTree);
    if (changedFiles.length === 0) {
      return activeNode;
    }

    const now = Date.now();
    const humanNode: TurnNode = {
      id: uuidv7(),
      sessionId: session.id,
      parentId: activeNode.id,
      branchName: activeNode.branchName,
      kind: "human_edit",
      status: "completed",
      userPrompt: `Manual workspace edit (${changedFiles.length} file${changedFiles.length > 1 ? "s" : ""})`,
      contextManifest: { inheritedNodes: [], pinnedArtifacts: [], injectedFiles: [] },
      capsule: {
        summary: `Human manually modified: ${changedFiles.map((f) => f.path).join(", ")}`,
        decisions: ["Auto-captured before tree switch to avoid losing manual edits"],
        touchedFiles: changedFiles.map((f) => f.path),
        estimatedTokens: 32,
      },
      codeState: {
        realHeadCommit: await runtime.getRealGitHead(),
        preTreeHash: activeNode.codeState.postTreeHash,
        postTreeHash: currentTree,
        changedFiles,
        readonlyViolations: [],
        hygieneWarnings: [],
      },
      createdAt: now,
      completedAt: now,
    };

    this.db.insertTurnNode(humanNode);
    this.db.updateSessionActive(session.id, humanNode.id, humanNode.branchName);
    session.activeNodeId = humanNode.id;

    this.emit({
      type: "tree_updated",
      sessionId: session.id,
      activeNodeId: humanNode.id,
      nodes: this.db.listTurnNodes(session.id),
    });
    return humanNode;
  }

  async checkoutNode(
    sessionId: string,
    targetNodeId: string,
  ): Promise<{
    session: SessionRecord;
    nodes: TurnNode[];
    autoCapturedHumanNode: TurnNode | null;
  }> {
    this.assertTaskIdle(sessionId);
    const { session, project } = this.getSessionOrThrow(sessionId);
    const targetNode = this.db.getTurnNode(targetNodeId);
    if (!targetNode || targetNode.sessionId !== sessionId) {
      throw new Error(`Target node not found in session: ${targetNodeId}`);
    }

    const beforeActiveId = session.activeNodeId;
    const maybeLatest = await this.protectUnsavedHumanEdits(project, session);
    const autoCapturedHumanNode = maybeLatest && maybeLatest.id !== beforeActiveId ? maybeLatest : null;

    const runtime = await this.getTaskRuntime(sessionId);
    const targetTree = targetNode.codeState?.postTreeHash;
    if (targetTree) {
      const targetOverrides = this.resolveEffectiveBranchOverrides(sessionId, targetNode.id);
      await runtime.snapshotRestore(targetTree, project.zonePolicy, targetOverrides);
    }

    this.db.updateSessionActive(sessionId, targetNode.id, targetNode.branchName);
    const updatedSession = this.db.getSession(sessionId)!;
    const nodes = this.db.listTurnNodes(sessionId);

    this.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: targetNode.id,
      nodes,
    });

    return { session: updatedSession, nodes, autoCapturedHumanNode };
  }

  async forkFromNode(
    sessionId: string,
    input: ForkInput,
  ): Promise<{
    session: SessionRecord;
    nodes: TurnNode[];
    forkedBranch: string;
  }> {
    const branchName = input.branchName.trim() || `fork-${Date.now().toString().slice(-4)}`;
    const checkoutRes = await this.checkoutNode(sessionId, input.sourceNodeId);
    this.db.updateSessionActive(sessionId, input.sourceNodeId, branchName);
    const updatedSession = this.db.getSession(sessionId)!;

    this.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: input.sourceNodeId,
      nodes: checkoutRes.nodes,
    });

    return {
      session: updatedSession,
      nodes: checkoutRes.nodes,
      forkedBranch: branchName,
    };
  }

  async startTurn(
    sessionId: string,
    input: RunTurnInput,
  ): Promise<{ node: TurnNode; completion: Promise<TurnNode> }> {
    if (this.isTaskBusy(sessionId)) throw conflict("此任务正在执行其他操作。");
    this.preparingTurns.add(sessionId);
    try {
      return await this.acceptTurn(sessionId, input);
    } finally {
      this.preparingTurns.delete(sessionId);
    }
  }

  private async acceptTurn(sessionId: string, input: RunTurnInput) {
    const { session, project } = this.getSessionOrThrow(sessionId);
    const runtime = await this.getTaskRuntime(sessionId);
    if (typeof input.prompt !== "string" || !input.prompt.trim()) throw new Error("请输入本轮问题。");
    const mode = input.mode ?? "agent";
    if (!["agent", "review", "discuss", "edit_proposal"].includes(mode))
      throw new Error("未知轮次模式。");
    if (input.readOnly !== undefined && typeof input.readOnly !== "boolean") throw issue(400, "只读设置无效。");
    const agentId = input.agentId === undefined ? session.preferredAgentId : input.agentId;
    const profile = mode !== "discuss" && agentId ? this.requireProfile(agentId) : null;
    const frozenAnswer = mode !== "agent" || !!input.anchor;
    const readOnly = frozenAnswer || input.readOnly === true;
    if (readOnly && profile?.provider === "agy-acp") {
      throw issue(400, "此 ACP 连接不支持本轮只读执行。请选择 API 模型。");
    }
    if (input.reasoningEffort !== undefined && (
      mode === "discuss" || profile?.provider !== "openai-codex" || !profile.thinkingEnabled ||
      !isCodexReasoningEffort(input.reasoningEffort)
    )) throw issue(400, "请为支持推理的 Codex 模型选择有效的 effort。");
    const selectedAgent = profile && input.reasoningEffort !== undefined
      ? { ...profile, reasoningEffort: input.reasoningEffort }
      : profile;
    if (mode === "edit_proposal" && !input.anchor) throw new Error("请先选择要修改的行段。");
    if (this.db.listTurnNodes(sessionId).some((n) => n.status === "running"))
      throw conflict("此任务还有轮次正在执行。");

    // Ensure workspace matches requested parentId cleanly
    const parentId = input.parentId ?? session.activeNodeId;
    if (parentId) {
      const parentNode = this.db.getTurnNode(parentId);
      if (!parentNode || parentNode.sessionId !== sessionId) {
        throw new Error(`Parent node not found: ${parentId}`);
      }
      if (session.activeNodeId !== parentId) {
        throw conflict("工作位置已改变，请显式切换或分叉。");
      } else {
        await this.protectUnsavedHumanEdits(project, session);
      }
    }

    const refreshedSession = this.db.getSession(sessionId)!;
    const effectiveParentId = refreshedSession.activeNodeId ?? parentId;
    const branchName = input.branchName?.trim() || refreshedSession.activeBranchName || "main";
    const manifest = input.contextManifest ?? this.buildDefaultManifest(sessionId, effectiveParentId);
    const branchOverrides = this.resolveEffectiveBranchOverrides(
      sessionId,
      effectiveParentId,
      input.zoneOverride,
    );

    const preTreeHash = await runtime.snapshotCapture(project.zonePolicy, branchOverrides);
    const realHeadCommit = await runtime.getRealGitHead();

    const profiles = mode === "discuss" ? this.discussionProfiles(input) : selectedAgent ? [selectedAgent] : [];
    const nodeId = uuidv7();
    const node: TurnNode = {
      id: nodeId,
      sessionId,
      parentId: effectiveParentId,
      branchName,
      kind: "agent_turn",
      status: "running",
      agentName: profiles.length ? profiles.map(p => p.modelId).join(" / ") : this.db.getDeepSeekSettings().modelId,
      userPrompt: input.prompt,
      contextManifest: manifest,
      zoneOverride: input.zoneOverride,
      codeState: {
        realHeadCommit,
        preTreeHash,
        postTreeHash: preTreeHash,
        changedFiles: [],
        readonlyViolations: [],
        hygieneWarnings: [],
      },
      createdAt: Date.now(),
    };
    const workflow = refreshedSession.workflow;
    node.stageAtStart = workflow?.preset.stages[workflow.stageIndex]?.id;
    if (readOnly && profiles.some((p) => p.provider === "agy-acp"))
      throw new Error("此 ACP 连接不支持本轮固定快照的只读执行，请选择 API 模型。");
    const runtimes = profiles.length
      ? profiles
          .filter((p) => p.provider !== "agy-acp")
          .map((p) => this.resolveAgentRuntime(p, this.db.getDeepSeekSettings()))
      : [this.getModelRuntime()];
    const participants = runtimes.map((rt, i) =>
      identity(profiles[i]?.id ?? "default", profiles[i]?.name ?? rt.model.name, rt),
    );
    if (selectedAgent?.provider === "agy-acp") participants.push(acpIdentity(selectedAgent));
    const { frozen, anchor, referenceLabels } = await this.prepareTurn(
      project,
      node,
      input,
      frozenAnswer,
      runtime,
      participants,
      runtimes,
    );
    node.contextManifest = {
      ...manifest,
      turn: {
        mode,
        inputId: frozen.inputId,
        referenceLabels,
        revisesProposalId: input.revisesProposalId,
        readOnly,
        anchor,
        reviewNodeId:
          mode === "review" ? (input.reviewNodeId ?? effectiveParentId ?? undefined) : undefined,
        resultRefs: frozen.resultRefs,
      },
    };
    // Nothing asynchronous between checking the expected selections and storing the frozen input.
    this.checkChoices(sessionId, input.expectedChoiceRevisions);
    for (const ref of frozen.resultRefs) {
      const revision = this.discussions.view(sessionId, ref.originNodeId).choiceRevision;
      if (revision !== ref.choiceRevision) throw conflict("采纳结果在提交期间变化，请复查。");
    }
    if (this.db.getSession(sessionId)?.activeNodeId !== effectiveParentId)
      throw conflict("工作位置已改变。");
    this.db.db.exec("SAVEPOINT accept_turn");
    try {
      this.db.insertTurnNode(node);
      this.db.updateSessionActive(sessionId, node.id, branchName);
      this.discussions.saveInput(node, frozen);
      if (mode === "discuss") this.discussions.create(node, frozen);
      this.emit({ type: "turn_started", sessionId, node });
      this.emit({
        type: "tree_updated",
        sessionId,
        activeNodeId: node.id,
        nodes: this.db.listTurnNodes(sessionId),
      });
      this.db.db.exec("RELEASE accept_turn");
    } catch (e) {
      this.db.db.exec("ROLLBACK TO accept_turn; RELEASE accept_turn");
      throw e;
    }

    const abortController = new AbortController();
    const steeringQueue: string[] = [];

    const completion = frozenAnswer
      ? this.executeReadOnly(node, runtimes, abortController.signal)
      : this.executeTurnAsync(
          project,
          sessionId,
          node,
          preTreeHash,
          realHeadCommit,
          branchOverrides,
          abortController,
          steeringQueue,
          selectedAgent ?? undefined,
          frozen,
        );

    this.activeRuns.set(nodeId, {
      abortController,
      steeringQueue: !frozenAnswer && selectedAgent?.provider !== "agy-acp" ? steeringQueue : undefined,
      promise: completion,
    });
    return { node, completion };
  }

  private requireProfile(id: string) {
    const profile = this.db.getAgentProfile(id);
    if (!profile?.enabled) throw new Error("模型连接不存在或已停用：" + id);
    return profile;
  }
  private discussionProfiles(input: RunTurnInput) {
    const pair = input.discussion;
    if (!pair || !pair.agentAId || !pair.agentBId || pair.agentAId === pair.agentBId)
      throw new Error("请选择两个不同的模型连接。");
    const a = this.requireProfile(pair.agentAId);
    const b = this.requireProfile(pair.agentBId);
    if (a.provider === b.provider && a.modelId === b.modelId &&
        a.baseUrl.replace(/\/+$/, "") === b.baseUrl.replace(/\/+$/, "")) {
      throw new Error("这两个连接指向同一个模型，请选择另一模型进行对照。");
    }
    return [a, b];
  }
  private checkChoices(sessionId: string, revisions: Record<string, number> | undefined) {
    for (const [id, expected] of Object.entries(revisions ?? {})) {
      if (this.discussions.view(sessionId, id).choiceRevision !== expected)
        throw conflict("讨论的采纳版本已变化，请重新查看。");
    }
  }
  private selectedContext(
    ancestors: TurnNode[],
    manifest: ContextManifest,
    parentId: string | null,
    overrides?: RunTurnInput["choiceOverrides"],
  ) {
    const selections = new Map(manifest.inheritedNodes.map((n) => [n.nodeId, n.mode]));
    const selectedConclusions = new Map<string, string>(),
      resultRefs: ResultSelection[] = [];
    for (const origin of Object.keys(overrides ?? {})) {
      if (origin !== parentId || this.db.getTurnNode(origin)?.contextManifest.turn?.mode !== "discuss")
        throw new Error("从原讨论轮分叉时可以指定另一份终答。");
    }
    const fixed = new Map(
      ancestors.flatMap(
        (n) => n.contextManifest.turn?.resultRefs.map((ref) => [ref.originNodeId, ref] as const) ?? [],
      ),
    );
    for (const n of ancestors) {
      if (n.contextManifest.turn?.mode !== "discuss" || (selections.get(n.id) ?? "omit") === "omit")
        continue;
      const override = Object.hasOwn(overrides ?? {}, n.id) ? overrides![n.id] : fixed.get(n.id)?.choice;
      const selected = this.discussions.selected(n.id, override);
      if (!selected) continue;
      const { text, ...ref } = selected;
      resultRefs.push(ref);
      selectedConclusions.set(n.id, text);
    }
    return { selectedConclusions, resultRefs };
  }
  private async prepareTurn(
    project: ProjectRecord,
    node: TurnNode,
    input: RunTurnInput,
    frozenAnswer: boolean,
    runtime: LocalWindowsRuntime,
    participants: Participant[],
    runtimes: AgentModelRuntime[],
  ) {
    const mode = input.mode ?? "agent",
      sessionId = node.sessionId;
    this.checkChoices(sessionId, input.expectedChoiceRevisions);
    const ancestors = this.getAncestorChain(sessionId, node.parentId);
    const { resultRefs, selectedConclusions } = this.selectedContext(
      ancestors,
      node.contextManifest,
      node.parentId,
      input.choiceOverrides,
    );
    const referencePolicy = new ZoneResolver(project.zonePolicy,
      this.resolveEffectiveBranchOverrides(sessionId, node.parentId, node.zoneOverride));
    if (!node.codeState) throw conflict("缺少本轮代码快照。");
    const references = await resolveTurnReferences(input.references, runtime.shadowGit, node.codeState.preTreeHash, referencePolicy);
    const taskMaterials = this.db.taskMaterials(sessionId);
    let prompt = [input.prompt, taskMaterials,
      ...references.map(r => "[本轮引用 " + r.label + "]\n" + r.content)].filter(Boolean).join("\n\n");
    if (mode === "review") {
      const target = input.reviewNodeId ?? node.parentId;
      if (!target || this.db.getTurnNode(target)?.sessionId !== sessionId)
        throw new Error("缺少待评审轮次。");
      const diff = await this.getNodeDiff(sessionId, target);
      prompt +=
        '\n\n请评审下列轮次的改动，返回 JSON {"summary":"整体结论","findings":[{"path":"文件","side":"new 或 old","startLine":1,"endLine":1,"reason":"问题及理由"}]}。行号对应 diff 的一侧。没有发现时返回空列表。\n' +
        diff.map((f) => f.path + "\n" + f.patch).join("\n");
    }
    let anchor = input.anchor;
    if (anchor) {
      if (anchor.side !== "old" && anchor.side !== "new") throw new Error("无效的代码选区侧。");
      const file = await this.operations.file(sessionId, anchor.originNodeId, anchor.side, anchor.path);
      if (file.binary || typeof file.content !== "string") throw new Error("所选版本没有可讨论的文本。");
      if (anchor.blobHash && file.blobHash !== anchor.blobHash)
        throw conflict("代码引用的 blob 不匹配。");
      anchor = { ...anchor, path: file.path, blobHash: file.blobHash };
      const quote = anchoredLines(file.content, anchor);
      prompt +=
        "\n\n[固定代码选区] " +
        anchor.path +
        " " +
        anchor.side +
        " L" +
        anchor.startLine +
        "–" +
        anchor.endLine +
        " blob=" +
        anchor.blobHash +
        "\n" +
        quote.join("\n");
    }
    if (input.revisesProposalId) {
      const previous = this.operations.get(sessionId, input.revisesProposalId);
      if (
        mode !== "edit_proposal" ||
        previous.kind !== "edit_proposal" ||
        !["preview", "conflict"].includes(previous.status) ||
        !ancestors.some((n) => n.id === previous.sourceNodeId)
      )
        throw conflict("待调整的小改已变化，请重新查看。");
      prompt += "\n[上一版待调整的小改]\n" + previous.diffs.map((d) => d.patch).join("\n");
    }
    if (mode === "edit_proposal")
      prompt +=
        '\n仅替换选中行，返回 JSON {"replacement":"替换整段选区的原始代码","reason":"修改理由"}。保留必要的缩进。';
    const branchOverrides = this.resolveEffectiveBranchOverrides(
      sessionId,
      node.parentId,
      node.zoneOverride,
    );
    const createTools = input.readOnly ? createReadOnlyTools : createRuntimeTools;
    const tools = frozenAnswer
      ? []
      : createTools(runtime, () => ({ policy: project.zonePolicy, branchOverrides })).map(
          (t) => t.declaration,
        );
    const { context } = await this.assembler.assemble(
      {
        policy: project.zonePolicy,
        branchOverrides,
        tools,
        ancestorNodes: ancestors,
        messagesByNodeId: this.db.getMessagesForNodes(ancestors.map((a) => a.id)),
        selectedConclusions,
        requireMaterials: true,
        manifest: node.contextManifest,
        currentPrompt: prompt,
        driver: runtime,
      },
      true,
    );
    const workflow = this.db.getSession(sessionId)?.workflow;
    if (workflow)
      context.systemPrompt +=
        "\n任务工作流：" +
        workflow.preset.name +
        "\n" +
        workflow.preset.guide +
        "\n阶段：" +
        (workflow.preset.stages[workflow.stageIndex]?.name ?? "已完成");
    if (mode === "discuss") context.systemPrompt += "\n两位模型使用相同的工程快照。初答阶段可用 list_files 查文件、grep_files 搜索内容、read_file 阅读文本行。问题涉及本地代码时，请先查证，注明路径和行号。交叉复核阶段依据共同材料和双方初答。";
    else if (frozenAnswer) context.systemPrompt += "\n本轮仅根据所提供的材料回答，工具不可用。";
    else if (input.readOnly) context.systemPrompt += "\n本轮只读。可搜索、读取工程文件并回答，不能写入文件或执行命令。";
    return {
      frozen: freezeInput(context, input.prompt, resultRefs, participants, runtimes, mode === "discuss", [
        ...node.contextManifest.injectedFiles.map(file => file.path),
        ...node.contextManifest.pinnedArtifacts,
        ...references.map(r => r.label),
        ...(anchor ? [anchor.path + " L" + anchor.startLine + "–" + anchor.endLine] : []),
      ], mode === "discuss" ? {
        version: 1, tree: node.codeState.preTreeHash, policy: project.zonePolicy, overrides: branchOverrides ?? [],
      } : undefined),
      anchor,
      referenceLabels: references.length || taskMaterials ? references.map(r => r.label) : undefined,
    };
  }
  async retryTurn(sessionId: string, id: string) {
    const source = this.db.getTurnNode(id);
    if (!source || source.sessionId !== sessionId) throw new Error("找不到轮次。");
    if (source.contextManifest.turn?.mode === "discuss") return this.retryDiscussion(sessionId, id);
    if (this.isTaskBusy(sessionId) || !["failed", "aborted"].includes(source.status))
      throw conflict("当前状态不可重试。");
    if (
      this.db.getSession(sessionId)?.activeNodeId !== id ||
      this.db
        .listTurnNodes(sessionId)
        .some((n) => n.parentId === id || n.secondaryParentIds?.includes(id))
    )
      throw conflict("请从当前叶节点继续，已有后继的输入已固定。");
    this.preparingTurns.add(sessionId);
    try {
      const { project } = this.getSessionOrThrow(sessionId);
      const runtime = await this.getTaskRuntime(sessionId);
      const node = this.db.getTurnNode(id)!;
      const code = node.codeState;
      if (!code || !node.contextManifest.turn) throw conflict("该轮没有冻结输入，无法原地重试。");
      const overrides = this.resolveEffectiveBranchOverrides(sessionId, id);
      const tree = await runtime.snapshotCapture(project.zonePolicy, overrides);
      if (tree !== code.postTreeHash) throw conflict("现场在停止后又有改动，请从这里继续新轮次。");
      const frozen = this.discussions.input(sessionId, id);
      const participant = frozen.participants[0];
      if (!participant) throw conflict("缺少原模型版本，请新建一轮。");
      const currentProfile =
        participant.agentId === "default" ? undefined : this.requireProfile(participant.agentId);
      const profile = currentProfile && participant.reasoningEffort
        ? { ...currentProfile, reasoningEffort: participant.reasoningEffort }
        : currentProfile;
      const rt =
        profile?.provider === "agy-acp"
          ? undefined
          : profile
            ? this.resolveAgentRuntime(profile, this.db.getDeepSeekSettings())
            : this.getModelRuntime();
      const snapshot = rt ? identity(participant.agentId, participant.name, rt) : acpIdentity(profile!);
      if (snapshot.configurationHash !== participant.configurationHash)
        throw conflict("模型配置已变化，请新建一轮。");
      const previous = this.db.getMessagesForNodes([id]).get(id) ?? [];
      const partial = this.recovery.partial(node, previous);
      if (partial) this.db.insertTurnMessages([partial]);
      const receipts = this.recovery.receipts(node);
      const unknown =
        hasUnknownWrite(receipts) || (profile?.provider === "agy-acp" && receipts.length > 0);
      const diffs = await runtime.snapshotDiff(code.preTreeHash, tree);
      const controller = new AbortController();
      const steering: string[] = [];
      const recovery = {
        receipts,
        unknown,
        note:
          "[重试前核对的执行现场]\n" +
          JSON.stringify({
            toolReceipts: receipts.map((r) => ({
              name: r.start.toolName,
              args: r.start.args,
              outcome: r.end?.resultPreview ?? "结果未知",
            })),
            actualChanges: diffs.map((d) => ({ path: d.path, patch: d.patch })),
            previousOutput: partial?.payload ?? node.capsule?.summary,
            instruction: unknown
              ? "有写操作缺少完成回执。仅核对现场与说明剩余工作。"
              : "从已完成的步骤继续。",
          }),
      };
      node.status = "running";
      node.errorMessage = undefined;
      node.completedAt = undefined;
      this.db.updateTurnNode(node);
      this.emit({ type: "turn_started", sessionId, node });
      const frozenAnswer = node.contextManifest.turn.mode !== "agent" || !!node.contextManifest.turn.anchor;
      const completion = frozenAnswer
        ? this.executeReadOnly(node, [rt!], controller.signal)
        : this.executeTurnAsync(
            project,
            sessionId,
            node,
            code.preTreeHash,
            code.realHeadCommit,
            overrides,
            controller,
            steering,
            profile,
            frozen,
            recovery,
          );
      this.activeRuns.set(id, {
        abortController: controller,
        steeringQueue: !frozenAnswer && profile?.provider !== "agy-acp" ? steering : undefined,
        promise: completion,
      });
      return { node, completion };
    } finally {
      this.preparingTurns.delete(sessionId);
    }
  }
  async retryDiscussion(sessionId: string, id: string) {
    const node = this.db.getTurnNode(id);
    if (!node || node.sessionId !== sessionId) throw new Error("Discussion not found");
    const state = this.discussions.view(sessionId, id);
    if (this.isTaskBusy(sessionId) || !["failed", "stopped", "unknown"].includes(state.phase))
      throw conflict("当前状态不可重试。");
    if (this.db.getSession(sessionId)?.activeNodeId !== id) throw conflict("请先切换到该轮。");
    const rts = (["A", "B"] as const).map((slot) => {
      const p = state.participants[slot],
        savedProfile = this.requireProfile(p.agentId),
        profile = p.reasoningEffort ? { ...savedProfile, reasoningEffort: p.reasoningEffort } : savedProfile,
        rt = this.resolveAgentRuntime(profile, this.db.getDeepSeekSettings());
      if (identity(profile.id, profile.name, rt).configurationHash !== p.configurationHash)
        throw conflict("模型配置已变化，请重新发起讨论。");
      return rt;
    });
    const controller = new AbortController();
    node.status = "running";
    node.errorMessage = undefined;
    node.completedAt = undefined;
    this.db.updateTurnNode(node);
    this.emit({ type: "turn_started", sessionId, node });
    const completion = this.executeReadOnly(node, rts, controller.signal);
    this.activeRuns.set(id, { abortController: controller, promise: completion });
    return { node, completion };
  }
  private async executeReadOnly(
    node: TurnNode,
    runtimes: AgentModelRuntime[],
    signal: AbortSignal,
  ): Promise<TurnNode> {
    const meta = node.contextManifest.turn!,
      sessionId = node.sessionId;
    let reply = "";
    try {
      const frozen = this.discussions.input(sessionId, node.id);
      if (meta.mode === "discuss") {
        const files = frozen.snapshot
          ? new DiscussionFiles((await this.getTaskRuntime(sessionId)).shadowGit, frozen.snapshot)
          : undefined;
        await this.discussions.run(node, { A: runtimes[0]!, B: runtimes[1]! }, signal, files);
      } else {
        reply = await readOnlyAnswer(
          runtimes[0]!,
          frozen.canonicalPrompt,
          node.createdAt,
          frozen.outputLimit,
          signal,
          meta.mode === "agent"
            ? (delta) => this.emit({ type: "assistant_delta", sessionId, nodeId: node.id, delta })
            : undefined,
        );
        if (meta.mode === "review" && meta.reviewNodeId) {
          const reviewed = await this.reviewFindings(sessionId, meta.reviewNodeId, reply);
          if (reviewed) {
            meta.reviewSummary = reviewed.summary;
            meta.findings = reviewed.findings;
            reply = [
              reviewed.summary,
              ...reviewed.findings.map(
                (f) =>
                  f.anchor.path +
                  " " +
                  f.anchor.side +
                  " L" +
                  f.anchor.startLine +
                  "–" +
                  f.anchor.endLine +
                  " · " +
                  f.reason,
              ),
            ].join("\n");
            this.db.db
              .prepare("UPDATE turn_nodes SET context_manifest_json=? WHERE id=?")
              .run(JSON.stringify(node.contextManifest), node.id);
          }
        }
        if (meta.mode === "edit_proposal") {
          const proposal = parseProposedEdit(reply),
            a = meta.anchor!;
          const { project } = this.getSessionOrThrow(sessionId);
          const overrides = this.resolveEffectiveBranchOverrides(sessionId, node.id);
          const [origin, current] = await Promise.all([
            this.operations.file(sessionId, a.originNodeId, a.side, a.path),
            this.operations.file(sessionId, node.id, "old", a.path),
          ]);
          if (
            origin.binary ||
            current.binary ||
            typeof origin.content !== "string" ||
            typeof current.content !== "string"
          )
            throw new Error("选区所在的文件已删除或不可编辑。");
          const updated = replaceSelection(current.content, origin.content, a, proposal.replacement);
          const rt = await this.createIsolatedRuntime(
            sessionId,
            node.id,
            node.codeState!.preTreeHash,
            overrides,
          );
          signal.throwIfAborted();
          await rt.writeFile(a.path, updated, project.zonePolicy, overrides);
          const tree = await rt.snapshotCapture(project.zonePolicy, overrides);
          signal.throwIfAborted();
          const operation = await this.operations.proposeEdit(
            sessionId,
            node.id,
            tree,
            a,
            proposal.replacement,
          );
          meta.operationId = operation.operationId;
          this.db.db
            .prepare("UPDATE turn_nodes SET context_manifest_json=? WHERE id=?")
            .run(JSON.stringify(node.contextManifest), node.id);
          reply = proposal.reason;
        }
      }
      signal.throwIfAborted();
      node.status = "completed";
    } catch (err) {
      node.status = signal.aborted ? "aborted" : "failed";
      node.errorMessage = err instanceof Error ? err.message : String(err);
    }
    node.completedAt = Date.now();
    node.capsule = {
      summary: meta.mode === "discuss" ? "双模型讨论" : reply || node.errorMessage || "",
      decisions: [],
      touchedFiles: [],
      estimatedTokens: Math.ceil(reply.length / 3),
    };
    this.db.db.exec("SAVEPOINT finish_readonly");
    try {
      if (reply && node.status === "completed") {
        const previousSeq = this.db.getMessagesForNodes([node.id]).get(node.id)?.at(-1)?.seq ?? 0;
        this.db.insertTurnMessages([
          {
            id: uuidv7(),
            nodeId: node.id,
            seq: previousSeq + 1,
            role: "user",
            payload: { role: "user", content: node.userPrompt, timestamp: node.createdAt },
            createdAt: node.createdAt,
          },
          {
            id: uuidv7(),
            nodeId: node.id,
            seq: previousSeq + 2,
            role: "assistant",
            payload: {
              role: "assistant",
              content: [{ type: "text", text: reply }],
              api: runtimes[0]!.model.api,
              provider: runtimes[0]!.model.provider,
              model: runtimes[0]!.model.id,
              stopReason: "stop",
              timestamp: node.completedAt,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
            },
            createdAt: node.completedAt,
          },
        ]);
      }
      this.db.updateTurnNode(node);
      if (meta.mode === "discuss")
        this.discussions.setPhase(
          node,
          node.status === "completed" ? "ready" : node.status === "aborted" ? "stopped" : "failed",
        );
      this.emit({ type: "turn_completed", sessionId, node });
      this.emit({
        type: "tree_updated",
        sessionId,
        activeNodeId: this.db.getSession(sessionId)!.activeNodeId,
        nodes: this.db.listTurnNodes(sessionId),
      });
      this.db.db.exec("RELEASE finish_readonly");
    } catch (e) {
      this.db.db.exec("ROLLBACK TO finish_readonly; RELEASE finish_readonly");
      throw e;
    } finally {
      this.activeRuns.delete(node.id);
    }
    return node;
  }
  private async reviewFindings(sessionId: string, originNodeId: string, answer: string) {
    let obj: unknown;
    try {
      obj = parseAnswerJson(answer);
    } catch {
      return;
    }
    if (
      !obj ||
      typeof obj !== "object" ||
      !("summary" in obj) ||
      typeof obj.summary !== "string" ||
      !("findings" in obj) ||
      !Array.isArray(obj.findings)
    )
      return;
    const findings: NonNullable<NonNullable<ContextManifest["turn"]>["findings"]> = [];
    const unresolved: string[] = [];
    for (const item of obj.findings) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.reason !== "string" ||
        typeof item.path !== "string"
      )
        continue;
      try {
        const side = item.side === "old" ? "old" : "new";
        const file = await this.operations.file(sessionId, originNodeId, side, item.path);
        const anchor = {
          originNodeId,
          path: file.path,
          side,
          blobHash: file.blobHash,
          startLine: item.startLine,
          endLine: item.endLine,
        } as const;
        anchoredLines(file.content, anchor);
        findings.push({ anchor, reason: item.reason });
      } catch {
        unresolved.push(item.path + " · " + item.reason + "（行号未核实）");
      }
    }
    return { summary: [obj.summary, ...unresolved].join("\n"), findings };
  }

  private async executeTurnAsync(
    project: ProjectRecord,
    sessionId: string,
    node: TurnNode,
    preTreeHash: string,
    realHeadCommit: string | null,
    branchOverrides: ZoneRule[] | undefined,
    abortController: AbortController,
    steeringQueue: string[],
    selectedAgent: AgentProfile | undefined,
    frozen: FrozenInput,
    recovery?: { receipts: ReturnType<TurnRecovery["receipts"]>; unknown: boolean; note: string },
  ): Promise<TurnNode> {
    try {
      const runtime = await this.getTaskRuntime(sessionId);
      const createTools = node.contextManifest.turn?.readOnly ? createReadOnlyTools : createRuntimeTools;
      const availableTools = createTools(runtime, () => ({
        policy: this.getProjectOrThrow(project.id).zonePolicy,
        branchOverrides,
      }));
      const tools = recovery
        ? toolsForRetry(availableTools, recovery.receipts, recovery.unknown)
        : availableTools;
      const context = structuredClone(frozen.context);
      if (recovery)
        context.messages.push({ role: "user", content: recovery.note, timestamp: Date.now() });
      const settings = this.db.getDeepSeekSettings();
      let seq = this.db.getMessagesForNodes([node.id]).get(node.id)?.at(-1)?.seq ?? 0;
      const callbacks: LoopCallbacks = {
        onRecorded: (message) => {
          if (
            recovery &&
            message.role === "user" &&
            (message.payload as { content?: unknown }).content === recovery.note
          )
            return;
          this.db.insertTurnMessages([
            { ...message, id: uuidv7(), nodeId: node.id, seq: ++seq, createdAt: Date.now() },
          ]);
        },
        onStepStart: (step, maxSteps) =>
          this.emit({ type: "step_started", sessionId, nodeId: node.id, step, maxSteps }),
        onThinkingDelta: (delta) =>
          this.emit({ type: "thinking_delta", sessionId, nodeId: node.id, delta }),
        onTextDelta: (delta) =>
          this.emit({ type: "assistant_delta", sessionId, nodeId: node.id, delta }),
        onToolStart: (toolCallId, toolName, args) =>
          this.emit({ type: "tool_start", sessionId, nodeId: node.id, toolCallId, toolName, args }),
        onToolEnd: (info) => this.emit({ type: "tool_end", sessionId, nodeId: node.id, ...info }),
        onReadonlyViolation: (violations) =>
          this.emit({ type: "readonly_violation", sessionId, nodeId: node.id, violations }),
        onHygieneWarning: (warnings) =>
          this.emit({ type: "hygiene_warning", sessionId, nodeId: node.id, warnings }),
      };

      let loopRes;
      if (selectedAgent?.provider === "agy-acp") {
        const latestBefore = this.getProjectOrThrow(project.id).zonePolicy;
        loopRes = await runAcpAgentTurn({
          command: selectedAgent.cliCommand || "agy",
          args:
            selectedAgent.cliArgs && selectedAgent.cliArgs.length > 0 ? selectedAgent.cliArgs : ["acp"],
          cwd: runtime.realRootPath,
          prompt: formatContextAsAcpPrompt(context),
          modelId: selectedAgent.modelId,
          permissionMode: recovery?.unknown ? "read_only" : "workspace",
          requestApproval: (tool, signal) =>
            this.management.request(project.id, sessionId, node.id, null, tool, signal),
          zoneResolver: new ZoneResolver(latestBefore, branchOverrides),
          signal: abortController.signal,
          callbacks,
        });

        const latestAfterAcp = this.getProjectOrThrow(project.id).zonePolicy;
        const postAudit = await runtime.auditWorkspaceChanges(
          preTreeHash,
          latestAfterAcp,
          branchOverrides,
        );
        if (postAudit.readonlyViolations.length > 0) {
          loopRes.readonlyViolations.push(...postAudit.readonlyViolations);
          this.emit({
            type: "readonly_violation",
            sessionId,
            nodeId: node.id,
            violations: postAudit.readonlyViolations,
          });
        }
      } else {
        const { model, streamFn } = selectedAgent
          ? this.resolveAgentRuntime(selectedAgent, settings)
          : this.getModelRuntime();

        loopRes = await runQAgentTurn({
          model,
          streamFn,
          initialContext: context,
          tools,
          signal: abortController.signal,
          maxSteps: selectedAgent?.maxSteps ?? settings.maxSteps ?? 0,
          pullSteeringMessages: () => {
            if (steeringQueue.length === 0) return [];
            return steeringQueue.splice(0, steeringQueue.length);
          },
          closeSteering: () => {
            const active = this.activeRuns.get(node.id);
            if (active) active.steeringQueue = undefined;
          },
          callbacks,
        });
      }

      const latestPolicy = this.getProjectOrThrow(project.id).zonePolicy;
      const postTreeHash = await runtime.snapshotCapture(latestPolicy, branchOverrides);
      const changedFiles = await runtime.snapshotFiles(preTreeHash, postTreeHash);
      const hygieneWarnings = await runtime.hygieneCheck(
        preTreeHash,
        postTreeHash,
        latestPolicy,
        branchOverrides,
      );

      if (selectedAgent?.provider === "agy-acp") {
        for (const message of loopRes.messages) callbacks.onRecorded?.(message);
      }

      node.status = loopRes.status;
      node.errorMessage = loopRes.errorMessage;
      node.usage = loopRes.usage;
      node.capsule = loopRes.capsule;
      node.completedAt = Date.now();
      node.codeState = {
        realHeadCommit,
        preTreeHash,
        postTreeHash,
        changedFiles,
        readonlyViolations: loopRes.readonlyViolations,
        hygieneWarnings,
      };
      this.db.updateTurnNode(node);
      this.savePartial(node);

      if (hygieneWarnings.length > 0) {
        this.emit({ type: "hygiene_warning", sessionId, nodeId: node.id, warnings: hygieneWarnings });
      }
      this.emit({ type: "turn_completed", sessionId, node });
      this.emit({
        type: "tree_updated",
        sessionId,
        activeNodeId: node.id,
        nodes: this.db.listTurnNodes(sessionId),
      });
      return node;
    } catch (err) {
      const runtime = await this.getTaskRuntime(sessionId);
      const latestPolicy = this.getProjectOrThrow(project.id).zonePolicy;
      const postTreeHash = await runtime
        .snapshotCapture(latestPolicy, branchOverrides)
        .catch(() => preTreeHash);
      node.status = abortController.signal.aborted ? "aborted" : "failed";
      node.errorMessage = err instanceof Error ? err.message : String(err);
      node.completedAt = Date.now();
      node.codeState = {
        realHeadCommit,
        preTreeHash,
        postTreeHash,
        changedFiles: await runtime.snapshotFiles(preTreeHash, postTreeHash).catch(() => []),
        readonlyViolations: [],
        hygieneWarnings: [],
      };
      this.db.updateTurnNode(node);
      this.savePartial(node);
      this.emit({ type: "turn_completed", sessionId, node });
      this.emit({
        type: "tree_updated",
        sessionId,
        activeNodeId: node.id,
        nodes: this.db.listTurnNodes(sessionId),
      });
      return node;
    } finally {
      this.activeRuns.delete(node.id);
    }
  }

  abortTurn(nodeId: string): boolean {
    const active = this.activeRuns.get(nodeId);
    if (!active) return false;
    active.abortController.abort();
    return true;
  }

  canSteer(nodeId: string): boolean {
    const active = this.activeRuns.get(nodeId);
    return !!active?.steeringQueue && !active.abortController.signal.aborted;
  }

  steerTurn(nodeId: string, message: string): boolean {
    const active = this.activeRuns.get(nodeId);
    if (!active?.steeringQueue || active.abortController.signal.aborted)
      throw conflict("当前轮次已结束或不支持追加指令，可保留草稿发送给下一轮。");
    if (typeof message !== "string" || !message.trim()) throw issue(400, "请输入要补充的指令。");
    active.steeringQueue.push(message.trim());
    return true;
  }

  async waitForTurn(nodeId: string): Promise<TurnNode | null> {
    const active = this.activeRuns.get(nodeId);
    if (active) return active.promise;
    return this.db.getTurnNode(nodeId);
  }

  async applyHygieneAction(sessionId: string, input: HygieneActionInput): Promise<TurnNode> {
    this.assertTaskIdle(sessionId);
    const { project } = this.getSessionOrThrow(sessionId);
    const node = this.db.getTurnNode(input.nodeId);
    if (!node || node.sessionId !== sessionId || !node.codeState) {
      throw new Error(`Node not found or missing codeState: ${input.nodeId}`);
    }

    if (this.db.getSession(sessionId)?.activeNodeId !== node.id)
      throw new Error("请先切换到需要整理的轮次。");
    const runtime = await this.getTaskRuntime(sessionId);
    let policy = project.zonePolicy;
    const branchOverrides = this.resolveEffectiveBranchOverrides(sessionId, node.id);

    if (input.action === "move_to_scratch") {
      await runtime.moveWorkspaceFileToScratch(input.path);
    } else if (input.action === "add_scratch_rule") {
      const nextRules: ZoneRule[] = [
        ...policy.rules,
        {
          id: `hygiene-${Date.now()}`,
          pattern: input.path,
          zone: "scratch",
          category: "temp",
          reason: "通过洁净门禁归入临时区",
          source: "user",
        },
      ];
      policy = { ...policy, rules: nextRules };
      this.db.updateProjectPolicy(project.id, policy);
    }

    if (input.action !== "keep") {
      const cleanPost = await runtime.snapshotCapture(policy, branchOverrides);
      const changedFiles = await runtime.snapshotFiles(node.codeState.preTreeHash, cleanPost);
      node.codeState = {
        ...node.codeState,
        postTreeHash: cleanPost,
        changedFiles,
        hygieneWarnings: node.codeState.hygieneWarnings.filter((w) => w.path !== input.path),
      };
    } else {
      node.codeState = {
        ...node.codeState,
        hygieneWarnings: node.codeState.hygieneWarnings.filter((w) => w.path !== input.path),
      };
    }

    this.db.updateTurnNode(node);
    this.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: this.db.getSession(sessionId)?.activeNodeId ?? node.id,
      nodes: this.db.listTurnNodes(sessionId),
    });
    return node;
  }

  async promoteToRealGit(
    sessionId: string,
    nodeId: string,
    commitMessage: string,
  ): Promise<{ commitHash: string; committedPaths: string[] }> {
    const { project } = this.getSessionOrThrow(sessionId);
    this.assertTaskIdle(sessionId);
    const runtime = this.getRuntime(project);
    const branchOverrides = this.resolveEffectiveBranchOverrides(sessionId, nodeId);
    const op = await this.operations.preview(sessionId, {
      kind: "apply_to_project",
      sourceNodeId: nodeId,
    });
    const paths = op.diffs.map((f) => f.path);
    await runtime.assertRealIndexUntouched(paths);
    await this.operations.apply(sessionId, op.operationId);
    return runtime.promoteToRealGit(commitMessage, project.zonePolicy, branchOverrides, paths);
  }

  async getNodeDiff(sessionId: string, nodeId: string): Promise<FileDiffEntry[]> {
    const { project, session } = this.getSessionOrThrow(sessionId);
    if (session.activeNodeId === nodeId && this.recovery.needsSnapshot(nodeId))
      await this.getTaskRuntime(sessionId);
    const node = this.db.getTurnNode(nodeId);
    if (!node || node.sessionId !== sessionId || !node.codeState) return [];
    const runtime = this.getRuntime(project);
    return runtime.snapshotDiff(node.codeState.preTreeHash, node.codeState.postTreeHash);
  }

  private savePartial(node: TurnNode) {
    if (node.status !== "failed" && node.status !== "aborted") return;
    const records = this.db.getMessagesForNodes([node.id]).get(node.id) ?? [];
    const partial = this.recovery.partial(node, records);
    if (partial) this.db.insertTurnMessages([partial]);
  }

  getNodeMessages(nodeId: string): TurnMessageRecord[] {
    const records = this.db.getMessagesForNodes([nodeId]).get(nodeId) ?? [];
    const node = this.db.getTurnNode(nodeId);
    const partial = node ? this.recovery.partial(node, records) : undefined;
    return partial ? [...records, partial] : records;
  }

  async listProjectTree(
    projectId: string,
    sessionId?: string,
    includeHidden = false,
  ): Promise<FileTreeEntry[]> {
    const project = this.getProjectOrThrow(projectId);
    if (sessionId && this.getSessionOrThrow(sessionId).project.id !== projectId)
      throw new Error("Task belongs to a different project");
    const runtime = sessionId ? await this.getTaskRuntime(sessionId) : this.getRuntime(project);
    let branchOverrides: ZoneRule[] | undefined;
    if (sessionId) {
      const sess = this.db.getSession(sessionId);
      if (sess?.activeNodeId) {
        branchOverrides = this.resolveEffectiveBranchOverrides(sessionId, sess.activeNodeId);
      }
    }
    return runtime.listTree(project.zonePolicy, branchOverrides, includeHidden);
  }

  private referencePaths?: {tree: string; paths: Promise<string[]>};
  async searchReferenceFiles(sessionId: string, nodeId: string, query: string) {
    const node = this.db.getTurnNode(nodeId);
    if (!node || node.sessionId !== sessionId) throw issue(404, "找不到引用来源轮次。");
    const {project} = this.getSessionOrThrow(sessionId), tree = node.codeState?.postTreeHash;
    if (!tree) throw issue(409, "这个节点没有可引用的代码快照。");
    if (!this.referencePaths || this.referencePaths.tree !== tree) {
      const paths = this.getRuntime(project).shadowGit.trackedPaths(tree);
      this.referencePaths = {tree, paths};
      void paths.catch(() => { if (this.referencePaths?.paths === paths) this.referencePaths = undefined; });
    }
    const resolver = new ZoneResolver(project.zonePolicy, this.resolveEffectiveBranchOverrides(sessionId, nodeId));
    const needle = query.toLowerCase(), result = [];
    for (const path of await this.referencePaths.paths) {
      if (path.toLowerCase().includes(needle) && resolver.isSnapshotTracked(path)) result.push(path);
      if (result.length === 40) break;
    }
    return result;
  }

  private async projectTaskRuntime(project: ProjectRecord, sessionId?: string) {
    const id = sessionId ?? project.activeSessionId;
    if (!id) return this.getRuntime(project);
    if (this.getSessionOrThrow(id).session.projectId !== project.id)
      throw new Error("Task belongs to a different project");
    return this.getTaskRuntime(id);
  }

  async readProjectFile(
    projectId: string,
    relPath: string,
    sessionId?: string,
  ): Promise<{ path: string; content: string; zone: string }> {
    const project = this.getProjectOrThrow(projectId);
    const runtime = await this.projectTaskRuntime(project, sessionId);
    const taskId = sessionId ?? project.activeSessionId;
    const task = taskId ? this.db.getSession(taskId) : null;
    const overrides = task
      ? this.resolveEffectiveBranchOverrides(task.id, task.activeNodeId)
      : undefined;
    const res = await runtime.readFile(relPath, project.zonePolicy, overrides);
    const resolver = new ZoneResolver(project.zonePolicy, overrides);
    return { path: res.path, content: res.content, zone: resolver.resolve(res.path).zone };
  }

  async listArtifacts(projectId: string, sessionId?: string): Promise<ScratchArtifact[]> {
    const project = this.getProjectOrThrow(projectId);
    return (await this.projectTaskRuntime(project, sessionId)).listScratchArtifacts();
  }

  async readArtifact(
    projectId: string,
    name: string,
    sessionId?: string,
  ): Promise<{ name: string; content: string }> {
    const project = this.getProjectOrThrow(projectId);
    return (await this.projectTaskRuntime(project, sessionId)).readScratchArtifact(name);
  }

  async promoteArtifact(
    projectId: string,
    artifactName: string,
    targetRelPath: string,
    sessionId?: string,
  ): Promise<{ path: string; blobHash: string }> {
    const project = this.getProjectOrThrow(projectId);
    return (await this.projectTaskRuntime(project, sessionId)).promoteArtifact(
      artifactName,
      targetRelPath,
      project.zonePolicy,
    );
  }
}
