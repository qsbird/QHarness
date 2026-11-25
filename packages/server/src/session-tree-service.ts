import { existsSync } from "node:fs";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AgentModelRuntime,
  ContextAssembler,
  type LoopCallbacks,
  type QStreamFn,
  createAgentRuntime,
  createDeepSeekRuntime,
  createRuntimeTools,
  formatContextAsAcpPrompt,
  runAcpAgentTurn,
  runQAgentTurn,
} from "@qharness/agent-core";
import { LocalWindowsRuntime } from "@qharness/runtime-daemon";
import type {
  AgentProfile,
  AiZoneScanProposal,
  CliToolAvailability,
  CodexModelListResponse,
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
import { MultiAgentOrchestrator } from "./multi-agent-orchestrator.js";
import { OAuthManager, detectCliTools } from "./oauth-manager.js";
import { SqliteCredentialStore } from "./oauth-store.js";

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
  steeringQueue: string[];
  promise: Promise<TurnNode>;
}

export class SessionTreeService {
  readonly db: QHarnessDb;
  readonly credentialStore: SqliteCredentialStore;
  readonly oauthManager: OAuthManager;
  private readonly dataDir?: string;
  private readonly modelFactory?: ModelFactoryOverride;
  private readonly onEvent?: (event: WsServerEvent) => void;
  private readonly runtimes = new Map<string, LocalWindowsRuntime>();
  private readonly activeRuns = new Map<string, ActiveRunControl>();
  private readonly assembler = new ContextAssembler();
  private readonly orchestrator: MultiAgentOrchestrator;

  constructor(options?: SessionTreeServiceOptions) {
    this.dataDir = options?.dataDir;
    this.modelFactory = options?.modelFactory;
    this.onEvent = options?.onEvent;
    this.db = new QHarnessDb(this.dataDir);
    this.credentialStore = new SqliteCredentialStore(this.db);
    this.oauthManager = new OAuthManager(this.credentialStore, {
      fetchImpl: options?.oauthFetch,
    });
    this.orchestrator = new MultiAgentOrchestrator({
      db: this.db,
      getRuntime: (project) => this.getRuntime(project),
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
    this.db.close();
  }

  private emit(event: WsServerEvent): void {
    this.onEvent?.(event);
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

  private resolveAgentRuntime(
    agent: AgentProfile,
    settings: DeepSeekSettings,
  ): AgentModelRuntime {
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
    return this.db.listAgentProfiles();
  }

  createAgent(input: CreateAgentProfileInput): AgentProfile {
    return this.db.createAgentProfile(input);
  }

  updateAgent(id: string, partial: UpdateAgentProfileInput): AgentProfile {
    return this.db.updateAgentProfile(id, partial);
  }

  deleteAgent(id: string): boolean {
    return this.db.deleteAgentProfile(id);
  }

  startMultiAgentRun(
    sessionId: string,
    input: RunMultiAgentInput,
  ): Promise<{ runId: string; completion: Promise<TurnNode> }> {
    return this.orchestrator.startRun(sessionId, input);
  }

  abortMultiAgentRun(runId: string): boolean {
    return this.orchestrator.abortRun(runId);
  }

  waitForMultiAgentRun(runId: string): Promise<TurnNode | null> {
    return this.orchestrator.waitForRun(runId);
  }

  resolveDecision(
    sessionId: string,
    input: ResolveDecisionInput,
  ): Promise<{ node: TurnNode; nodes: TurnNode[]; session: SessionRecord }> {
    return this.orchestrator.resolveDecision(sessionId, input);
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

  async createProject(input: CreateProjectInput): Promise<{
    project: ProjectRecord;
    session: SessionRecord;
    nodes: TurnNode[];
  }> {
    const resolvedRoot = path.resolve(input.rootPath);
    if (!existsSync(resolvedRoot)) {
      throw new Error(`Project directory does not exist: ${resolvedRoot}`);
    }

    const existing = this.db.getProjectByRootPath(resolvedRoot);
    if (existing) {
      const sessions = this.db.listSessions(existing.id);
      const session =
        (existing.activeSessionId
          ? sessions.find((s) => s.id === existing.activeSessionId)
          : sessions[0]) ?? (await this.createSession(existing.id, "Main Session")).session;
      return {
        project: existing,
        session,
        nodes: this.db.listTurnNodes(session.id),
      };
    }

    const tempRt = new LocalWindowsRuntime(resolvedRoot, { dataDir: this.dataDir });
    const prescan = await tempRt.inspectRepo();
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
      name: input.name?.trim() || path.basename(resolvedRoot),
      rootPath: tempRt.realRootPath,
      driverType: "local-windows",
      zonePolicy: initialPolicy,
      activeSessionId: sessionId,
      createdAt: now,
    };
    this.db.insertProject(project);
    this.runtimes.set(project.id, tempRt);

    const session: SessionRecord = {
      id: sessionId,
      projectId,
      title: "Main Session",
      activeNodeId: null,
      activeBranchName: "main",
      createdAt: now,
    };
    this.db.insertSession(session);

    const rootNode = await this.createBaselineCheckpoint(project, session);
    return { project, session, nodes: [rootNode] };
  }

  private async createBaselineCheckpoint(
    project: ProjectRecord,
    session: SessionRecord,
  ): Promise<TurnNode> {
    const runtime = this.getRuntime(project);
    const treeHash = await runtime.snapshotCapture(project.zonePolicy);
    const realHead = await runtime.getRealGitHead();
    const now = Date.now();
    const rootNode: TurnNode = {
      id: uuidv7(),
      sessionId: session.id,
      parentId: null,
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
    this.db.insertTurnNode(rootNode);
    this.db.updateSessionActive(session.id, rootNode.id, "main");
    session.activeNodeId = rootNode.id;
    return rootNode;
  }

  async createSession(
    projectId: string,
    title?: string,
  ): Promise<{ session: SessionRecord; nodes: TurnNode[] }> {
    const project = this.getProjectOrThrow(projectId);
    const session: SessionRecord = {
      id: uuidv7(),
      projectId,
      title: title?.trim() || `Session ${new Date().toLocaleTimeString()}`,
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

  private getAncestorChain(sessionId: string, leafNodeId: string | null): TurnNode[] {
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

  private resolveEffectiveBranchOverrides(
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
    const ancestors = this.getAncestorChain(sessionId, parentId).filter(
      (n) => n.kind !== "checkpoint",
    );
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
    const runtime = this.getRuntime(project);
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

    const runtime = this.getRuntime(project);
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

  async checkoutNode(sessionId: string, targetNodeId: string): Promise<{
    session: SessionRecord;
    nodes: TurnNode[];
    autoCapturedHumanNode: TurnNode | null;
  }> {
    const { session, project } = this.getSessionOrThrow(sessionId);
    const targetNode = this.db.getTurnNode(targetNodeId);
    if (!targetNode || targetNode.sessionId !== sessionId) {
      throw new Error(`Target node not found in session: ${targetNodeId}`);
    }

    const beforeActiveId = session.activeNodeId;
    const maybeLatest = await this.protectUnsavedHumanEdits(project, session);
    const autoCapturedHumanNode =
      maybeLatest && maybeLatest.id !== beforeActiveId ? maybeLatest : null;

    const runtime = this.getRuntime(project);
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

  async forkFromNode(sessionId: string, input: ForkInput): Promise<{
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
    const { session, project } = this.getSessionOrThrow(sessionId);
    const runtime = this.getRuntime(project);

    // Ensure workspace matches requested parentId cleanly
    const parentId = input.parentId ?? session.activeNodeId;
    if (parentId) {
      const parentNode = this.db.getTurnNode(parentId);
      if (!parentNode || parentNode.sessionId !== sessionId) {
        throw new Error(`Parent node not found: ${parentId}`);
      }
      if (session.activeNodeId !== parentId) {
        await this.checkoutNode(sessionId, parentId);
      } else {
        await this.protectUnsavedHumanEdits(project, session);
      }
    }

    const refreshedSession = this.db.getSession(sessionId)!;
    const effectiveParentId = refreshedSession.activeNodeId ?? parentId;
    const branchName = input.branchName?.trim() || refreshedSession.activeBranchName || "main";
    const manifest =
      input.contextManifest ?? this.buildDefaultManifest(sessionId, effectiveParentId);
    const branchOverrides = this.resolveEffectiveBranchOverrides(
      sessionId,
      effectiveParentId,
      input.zoneOverride,
    );

    const preTreeHash = await runtime.snapshotCapture(project.zonePolicy, branchOverrides);
    const realHeadCommit = await runtime.getRealGitHead();

    const selectedAgent = input.agentId ? this.db.getAgentProfile(input.agentId) : null;
    const nodeId = uuidv7();
    const node: TurnNode = {
      id: nodeId,
      sessionId,
      parentId: effectiveParentId,
      branchName,
      kind: "agent_turn",
      status: "running",
      agentName: selectedAgent?.name,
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

    this.db.insertTurnNode(node);
    this.db.updateSessionActive(sessionId, node.id, branchName);
    this.emit({ type: "turn_started", sessionId, node });
    this.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: node.id,
      nodes: this.db.listTurnNodes(sessionId),
    });

    const abortController = new AbortController();
    const steeringQueue: string[] = [];

    const completion = this.executeTurnAsync(
      project,
      sessionId,
      node,
      preTreeHash,
      realHeadCommit,
      branchOverrides,
      abortController,
      steeringQueue,
      selectedAgent ?? undefined,
    );

    this.activeRuns.set(nodeId, { abortController, steeringQueue, promise: completion });
    return { node, completion };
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
    selectedAgent?: AgentProfile,
  ): Promise<TurnNode> {
    const runtime = this.getRuntime(project);

    try {
      const ancestors = this.getAncestorChain(sessionId, node.parentId);
      const messagesByNodeId = this.db.getMessagesForNodes(ancestors.map((a) => a.id));
      const tools = createRuntimeTools(runtime, () => ({
        policy: this.getProjectOrThrow(project.id).zonePolicy,
        branchOverrides,
      }));

      const { context } = await this.assembler.assemble(
        {
          policy: project.zonePolicy,
          branchOverrides,
          tools: tools.map((t) => t.declaration),
          ancestorNodes: ancestors,
          messagesByNodeId,
          manifest: node.contextManifest,
          currentPrompt: node.userPrompt,
          driver: runtime,
        },
        true,
      );

      if (selectedAgent?.systemPromptSuffix) {
        context.systemPrompt = `${context.systemPrompt ?? ""}\n\n[Agent 角色职责]: ${selectedAgent.systemPromptSuffix}`;
      }

      const settings = this.db.getDeepSeekSettings();
      const callbacks: LoopCallbacks = {
        onStepStart: (step, maxSteps) =>
          this.emit({ type: "step_started", sessionId, nodeId: node.id, step, maxSteps }),
        onThinkingDelta: (delta) =>
          this.emit({ type: "thinking_delta", sessionId, nodeId: node.id, delta }),
        onTextDelta: (delta) =>
          this.emit({ type: "assistant_delta", sessionId, nodeId: node.id, delta }),
        onToolStart: (toolCallId, toolName, args) =>
          this.emit({ type: "tool_start", sessionId, nodeId: node.id, toolCallId, toolName, args }),
        onToolEnd: (info) =>
          this.emit({ type: "tool_end", sessionId, nodeId: node.id, ...info }),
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
            selectedAgent.cliArgs && selectedAgent.cliArgs.length > 0
              ? selectedAgent.cliArgs
              : ["acp"],
          cwd: runtime.realRootPath,
          prompt: formatContextAsAcpPrompt(context),
          modelId: selectedAgent.modelId,
          permissionMode: "workspace",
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

      const persistedMessages: TurnMessageRecord[] = loopRes.messages.map((m, idx) => ({
        id: uuidv7(),
        nodeId: node.id,
        seq: idx + 1,
        role: m.role,
        payload: m.payload,
        fileHashes: m.fileHashes,
        createdAt: Date.now(),
      }));
      this.db.insertTurnMessages(persistedMessages);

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

  steerTurn(nodeId: string, message: string): boolean {
    const active = this.activeRuns.get(nodeId);
    if (!active || !message.trim()) return false;
    active.steeringQueue.push(message.trim());
    return true;
  }

  async waitForTurn(nodeId: string): Promise<TurnNode | null> {
    const active = this.activeRuns.get(nodeId);
    if (active) return active.promise;
    return this.db.getTurnNode(nodeId);
  }

  async applyHygieneAction(sessionId: string, input: HygieneActionInput): Promise<TurnNode> {
    const { project } = this.getSessionOrThrow(sessionId);
    const node = this.db.getTurnNode(input.nodeId);
    if (!node || node.sessionId !== sessionId || !node.codeState) {
      throw new Error(`Node not found or missing codeState: ${input.nodeId}`);
    }

    const runtime = this.getRuntime(project);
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
    await this.checkoutNode(sessionId, nodeId);
    const runtime = this.getRuntime(project);
    const branchOverrides = this.resolveEffectiveBranchOverrides(sessionId, nodeId);
    return runtime.promoteToRealGit(commitMessage, project.zonePolicy, branchOverrides);
  }

  async getNodeDiff(sessionId: string, nodeId: string): Promise<FileDiffEntry[]> {
    const { project } = this.getSessionOrThrow(sessionId);
    const node = this.db.getTurnNode(nodeId);
    if (!node || node.sessionId !== sessionId || !node.codeState) return [];
    const runtime = this.getRuntime(project);
    return runtime.snapshotDiff(node.codeState.preTreeHash, node.codeState.postTreeHash);
  }

  getNodeMessages(nodeId: string): TurnMessageRecord[] {
    return this.db.getMessagesForNodes([nodeId]).get(nodeId) ?? [];
  }

  async listProjectTree(
    projectId: string,
    sessionId?: string,
    includeHidden = false,
  ): Promise<FileTreeEntry[]> {
    const project = this.getProjectOrThrow(projectId);
    const runtime = this.getRuntime(project);
    let branchOverrides: ZoneRule[] | undefined;
    if (sessionId) {
      const sess = this.db.getSession(sessionId);
      if (sess?.activeNodeId) {
        branchOverrides = this.resolveEffectiveBranchOverrides(sessionId, sess.activeNodeId);
      }
    }
    return runtime.listTree(project.zonePolicy, branchOverrides, includeHidden);
  }

  async readProjectFile(projectId: string, relPath: string): Promise<{ path: string; content: string; zone: string }> {
    const project = this.getProjectOrThrow(projectId);
    const runtime = this.getRuntime(project);
    const res = await runtime.readFile(relPath, project.zonePolicy);
    const resolver = new ZoneResolver(project.zonePolicy);
    return { path: res.path, content: res.content, zone: resolver.resolve(res.path).zone };
  }

  async listArtifacts(projectId: string): Promise<ScratchArtifact[]> {
    const project = this.getProjectOrThrow(projectId);
    return this.getRuntime(project).listScratchArtifacts();
  }

  async readArtifact(projectId: string, name: string): Promise<{ name: string; content: string }> {
    const project = this.getProjectOrThrow(projectId);
    return this.getRuntime(project).readScratchArtifact(name);
  }

  async promoteArtifact(
    projectId: string,
    artifactName: string,
    targetRelPath: string,
  ): Promise<{ path: string; blobHash: string }> {
    const project = this.getProjectOrThrow(projectId);
    return this.getRuntime(project).promoteArtifact(artifactName, targetRelPath, project.zonePolicy);
  }
}
