import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import path from "node:path";
import {
  type AgentModelRuntime,
  ContextAssembler,
  type LoopCallbacks,
  type QToolDefinition,
  type RunQAgentTurnResult,
  completeTextViaAcp,
  createReadOnlyTools,
  createRuntimeTools,
  evaluateReviewConsensus,
  formatConsensusSpecMarkdown,
  formatContextAsAcpPrompt,
  parseRequirementProposal,
  parseReviewVerdict,
  runAcpAgentTurn,
  runQAgentTurn,
  synthesizeConsensusSpec,
} from "@qharness/agent-core";
import type { LocalWindowsRuntime } from "@qharness/runtime-daemon";
import { ZoneResolver } from "@qharness/zone-engine";
import type {
  AgentProfile,
  AgentRole,
  CandidateTally,
  CandidateCheck,
  CollectiveDecisionRecord,
  ConsensusQuorumMode,
  ConsensusSpec,
  ContextManifest,
  DeepSeekSettings,
  DevCandidateSummary,
  MultiAgentStage,
  ProjectRecord,
  RequirementProposal,
  ReviewVerdict,
  RunMultiAgentInput,
  SessionRecord,
  TurnMessageRecord,
  TurnNode,
  WsServerEvent,
  ZonePolicy,
  ZoneRule,
} from "@qharness/shared";
import { type QHarnessDb, uuidv7 } from "./db.js";

export async function runCandidateChecks(
  runner: LocalWindowsRuntime,
  treeHash: string,
  plan: NonNullable<RunMultiAgentInput["checks"]>,
  policy: ZonePolicy,
  overrides?: ZoneRule[],
  signal?: AbortSignal,
  onCheck?: (checks: CandidateCheck[]) => void,
) {
  const checks: CandidateCheck[] = [];
  for (const check of plan) {
    if (signal?.aborted) break;
    const startedAt = Date.now();
    const output = await runner.execShell(
      { command: check.command, useMsvcEnv: true, signal },
      policy,
      overrides,
    );
    const validationError = output.aborted
      ? "验证已中断"
      : output.timedOut
        ? "验证超时"
        : output.audit.preTreeHash !== treeHash ||
            output.audit.postTreeHash !== treeHash ||
            output.audit.readonlyViolations.length
          ? "验证命令改写了受跟踪的源码，结果无法证明本次候选版本。"
          : undefined;
    checks.push({
      ...check,
      treeHash,
      exitCode: output.exitCode,
      validationError,
      stdout: output.stdout,
      stderr: output.stderr,
      cwd: runner.rootPath,
      buildDir: runner.scratchBuildDir,
      tmpDir: runner.scratchTmpDir,
      startedAt,
      completedAt: Date.now(),
      logPath: output.spillLogPath ? path.join(runner.scratchLogsDir, output.spillLogPath) : undefined,
    });
    onCheck?.(checks);
    if (output.exitCode !== 0 || validationError) break;
  }
  return checks;
}

export interface MultiAgentOrchestratorDeps {
  db: QHarnessDb;
  management: import("./management.js").ManagementControls;
  getTaskRuntime: (sessionId: string) => Promise<LocalWindowsRuntime>;
  createIsolatedRuntime: (
    sessionId: string,
    key: string,
    tree: string,
    overrides?: ZoneRule[],
  ) => Promise<LocalWindowsRuntime>;
  getSessionOrThrow: (sessionId: string) => { session: SessionRecord; project: ProjectRecord };
  getProjectOrThrow: (projectId: string) => ProjectRecord;
  assembler: ContextAssembler;
  resolveAgentModelRuntime: (agent: AgentProfile, settings: DeepSeekSettings) => AgentModelRuntime;
  emit: (event: WsServerEvent) => void;
  protectUnsavedHumanEdits: (
    project: ProjectRecord,
    session: SessionRecord,
  ) => Promise<TurnNode | null>;
  checkoutNode: (
    sessionId: string,
    targetNodeId: string,
  ) => Promise<{
    session: SessionRecord;
    nodes: TurnNode[];
    autoCapturedHumanNode: TurnNode | null;
  }>;
  getAncestorChain: (sessionId: string, leafNodeId: string | null) => TurnNode[];
  resolveEffectiveBranchOverrides: (
    sessionId: string,
    nodeId: string | null,
    extraOverrides?: ZoneRule[],
  ) => ZoneRule[] | undefined;
  buildDefaultManifest: (sessionId: string, parentId: string | null) => ContextManifest;
}

interface RevisionRequest {
  record: CollectiveDecisionRecord;
  candidate: DevCandidateSummary;
  baseline: string;
}

interface ActiveCandidateState {
  summary: DevCandidateSummary;
  node: TurnNode;
  devProfile: AgentProfile;
}

function extractFinalAssistantText(
  messages: Array<{ role: string; payload: unknown }>,
  fallback: string,
): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "assistant") {
      const payload = msg.payload as AssistantMessage;
      const text = payload.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return fallback;
}

function resolveRoleAgents(
  enabledAgents: AgentProfile[],
  requestedIds: string[] | undefined,
  role: AgentRole,
): AgentProfile[] {
  if (requestedIds && requestedIds.length > 0) {
    const byId = new Map(enabledAgents.map((a) => [a.id, a]));
    return requestedIds.map((id) => byId.get(id)).filter((a): a is AgentProfile => Boolean(a));
  }
  return enabledAgents.filter((a) => a.roles.includes(role));
}

export class MultiAgentOrchestrator {
  private readonly activeRuns = new Map<
    string,
    { abortController: AbortController; promise: Promise<TurnNode> }
  >();

  constructor(private readonly deps: MultiAgentOrchestratorDeps) {
    deps.db.db.exec(
      "CREATE TABLE IF NOT EXISTS candidate_runs(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,state TEXT NOT NULL,phase TEXT NOT NULL,message TEXT NOT NULL,node_id TEXT,owner_pid INTEGER NOT NULL)",
    );
    for (const row of deps.db.db
      .prepare("SELECT id,owner_pid FROM candidate_runs WHERE state='running'")
      .all()) {
      try {
        process.kill(Number(row.owner_pid), 0);
      } catch {
        const message = "服务中断，已有轮次和检查仍可查看。";
        deps.db.db
          .prepare("UPDATE candidate_runs SET state='interrupted',message=? WHERE id=?")
          .run(message, String(row.id));
        deps.db.db
          .prepare(
            "UPDATE turn_nodes SET status='failed',completed_at=?,error_message=? WHERE status='running' AND json_extract(multi_agent_json,'$.runId')=?",
          )
          .run(Date.now(), message, String(row.id));
      }
    }
  }

  listRuns(sessionId: string) {
    return this.deps.db.db
      .prepare(
        "SELECT id AS runId,state,phase,message,node_id AS nodeId FROM candidate_runs WHERE session_id=? ORDER BY rowid DESC",
      )
      .all(sessionId);
  }

  async startRun(
    sessionId: string,
    input: RunMultiAgentInput,
  ): Promise<{ runId: string; completion: Promise<TurnNode> }> {
    const { session, project } = this.deps.getSessionOrThrow(sessionId);
    const priorId = input.parentId ?? session.activeNodeId;
    const previousSpec = priorId ? this.deps.db.getTurnNode(priorId) : null;
    if (
      input.clarification?.trim() &&
      previousSpec?.sessionId === sessionId &&
      previousSpec.kind === "consensus_spec" &&
      previousSpec.multiAgent?.continuation
    ) {
      input = { ...input, ...previousSpec.multiAgent.continuation };
    }
    let revision: RevisionRequest | undefined;
    if (input.reviseCandidate) {
      const previous = this.deps.db.getTurnNode(input.reviseCandidate.decisionNodeId);
      const record = previous?.multiAgent;
      const candidate = record?.candidates?.find(
        (c) => c.nodeId === input.reviseCandidate!.candidateId,
      );
      if (!previous?.codeState || previous.sessionId !== sessionId || !candidate || !record)
        throw new Error("候选修订来源无效。");
      revision = { record, candidate, baseline: previous.codeState.preTreeHash };
      const reviewers = [
        ...new Set(record.tallies?.flatMap((t) => t.verdicts.map((v) => v.agentId)) ?? []),
      ];
      input = {
        ...input,
        developerAgentIds: [candidate.agentId],
        reviewerAgentIds: reviewers,
        checks: record.checkPlan,
        quorumMode: record.quorumMode,
        maxFixLoops: 0,
        stages: reviewers.length ? ["development", "review"] : ["development"],
      };
    }
    const stages: MultiAgentStage[] =
      input.stages && input.stages.length > 0
        ? input.stages
        : ["requirements", "development", "review"];
    const quorumMode: ConsensusQuorumMode = input.quorumMode ?? "weighted";
    const maxFixLoops = Math.max(0, Math.min(3, Math.floor(input.maxFixLoops ?? 1)));

    const enabledAgents = this.deps.db.listAgentProfiles().filter((a) => a.enabled);
    const analysts = stages.includes("requirements")
      ? resolveRoleAgents(enabledAgents, input.analystAgentIds, "analyst")
      : [];
    const developers = stages.includes("development")
      ? resolveRoleAgents(enabledAgents, input.developerAgentIds, "developer")
      : [];
    const reviewers = stages.includes("review")
      ? resolveRoleAgents(enabledAgents, input.reviewerAgentIds, "reviewer")
      : [];

    if (stages.includes("requirements") && analysts.length === 0) {
      throw new Error("未找到已启用的需求分析 Agent（role=analyst），请在“多 Agent 池”中配置。");
    }
    if (stages.includes("development") && developers.length === 0) {
      throw new Error("未找到已启用的开发 Agent（role=developer），请在“多 Agent 池”中配置。");
    }
    if (stages.includes("review") && reviewers.length === 0) {
      throw new Error("未找到已启用的代码审查 Agent（role=reviewer），请在“多 Agent 池”中配置。");
    }

    const arbiter =
      (input.arbiterAgentId ? enabledAgents.find((a) => a.id === input.arbiterAgentId) : undefined) ??
      enabledAgents.find((a) => a.roles.includes("arbiter")) ??
      analysts[0] ??
      reviewers[0] ??
      developers[0];

    const runtime = await this.deps.getTaskRuntime(sessionId);
    const requestedParentId = input.parentId ?? session.activeNodeId;
    if (requestedParentId) {
      const parentNode = this.deps.db.getTurnNode(requestedParentId);
      if (!parentNode || parentNode.sessionId !== sessionId) {
        throw new Error(`Parent node not found: ${requestedParentId}`);
      }
      if (session.activeNodeId !== requestedParentId) {
        throw Object.assign(new Error("工作位置已变化，请先显式切换。"), { statusCode: 409 });
      } else {
        await this.deps.protectUnsavedHumanEdits(project, session);
      }
    }

    const refreshedSession = this.deps.db.getSession(sessionId)!;
    const baseParentId = refreshedSession.activeNodeId ?? requestedParentId;
    const baseBranch = input.branchName?.trim() || refreshedSession.activeBranchName || "main";
    const manifest = input.contextManifest ?? this.deps.buildDefaultManifest(sessionId, baseParentId);
    const branchOverrides = this.deps.resolveEffectiveBranchOverrides(
      sessionId,
      baseParentId,
      input.zoneOverride,
    );

    const baseTreeHash =
      revision?.baseline ?? (await runtime.snapshotCapture(project.zonePolicy, branchOverrides));
    const realHeadCommit = await runtime.getRealGitHead();

    const runId = uuidv7();
    const abortController = new AbortController();
    this.deps.db.db
      .prepare("INSERT INTO candidate_runs VALUES(?,?, 'running','requirements','准备中',NULL,?)")
      .run(runId, sessionId, process.pid);

    const completion = this.executeRunAsync({
      revision,
      runId,
      project,
      sessionId,
      baseParentId,
      baseBranch,
      baseTreeHash,
      realHeadCommit,
      manifest,
      branchOverrides,
      input,
      stages,
      quorumMode,
      maxFixLoops,
      analysts,
      developers,
      reviewers,
      arbiter,
      abortController,
    }).then(
      (node) => {
        this.deps.db.db
          .prepare("UPDATE candidate_runs SET state=?,node_id=? WHERE id=?")
          .run(abortController.signal.aborted ? "aborted" : "completed", node.id, runId);
        return node;
      },
      (error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.db.db
          .prepare("UPDATE candidate_runs SET state=?,message=? WHERE id=?")
          .run(abortController.signal.aborted ? "aborted" : "failed", message, runId);
        this.deps.emit({
          type: "multi_agent_progress",
          sessionId,
          runId,
          stage: "decision",
          phaseStatus: "run_completed",
          message,
        });
        throw error;
      },
    );

    this.activeRuns.set(runId, { abortController, promise: completion });
    return { runId, completion };
  }

  abortRun(runId: string): boolean {
    const active = this.activeRuns.get(runId);
    if (!active) return false;
    active.abortController.abort();
    return true;
  }

  async stopActiveRuns() {
    const runs = [...this.activeRuns.values()];
    for (const run of runs) run.abortController.abort();
    await Promise.allSettled(runs.map((run) => run.promise));
  }

  async waitForRun(runId: string): Promise<TurnNode | null> {
    const active = this.activeRuns.get(runId);
    if (active) return active.promise;
    const job=this.deps.db.db.prepare("SELECT state,node_id FROM candidate_runs WHERE id=?").get(runId);
    if(job)return job.state==="completed"&&job.node_id?this.deps.db.getTurnNode(String(job.node_id)):null;
    const found = this.deps.db.db
      .prepare(
        "SELECT id FROM turn_nodes WHERE json_extract(multi_agent_json,'$.runId')=? ORDER BY created_at DESC,id DESC LIMIT 1",
      )
      .get(runId);
    return found ? this.deps.db.getTurnNode(String(found.id)) : null;
  }

  private async runDevNode(params: {
    runId: string;
    quorumMode: ConsensusQuorumMode;
    project: ProjectRecord;
    sessionId: string;
    parentId: string | null;
    branchName: string;
    promptTitle: string;
    effectivePrompt: string;
    manifest: ContextManifest;
    branchOverrides?: ZoneRule[];
    devProfile: AgentProfile;
    preTreeHash: string;
    realHeadCommit: string | null;
    settings: DeepSeekSettings;
    fixRound: number;
    abortController: AbortController;
    checks: NonNullable<RunMultiAgentInput["checks"]>;
    baseTreeHash: string;
  }): Promise<ActiveCandidateState> {
    const {
      runId,
      project,
      sessionId,
      parentId,
      branchName,
      promptTitle,
      effectivePrompt,
      manifest,
      branchOverrides,
      devProfile,
      preTreeHash,
      realHeadCommit,
      settings,
      fixRound,
      abortController,
    } = params;

    const nodeId = uuidv7();
    const runtime = await this.deps.createIsolatedRuntime(
      sessionId,
      nodeId,
      preTreeHash,
      branchOverrides,
    );
    const taskRuntime = await this.deps.getTaskRuntime(sessionId);
    for (const name of manifest.pinnedArtifacts) {
      const artifact = await taskRuntime.readScratchArtifact(name);
      await runtime.writeScratchArtifact(name, artifact.content);
    }
    const ancestors = this.deps.getAncestorChain(sessionId, parentId);
    const messagesByNodeId = this.deps.db.getMessagesForNodes(ancestors.map((a) => a.id));
    const tools = createRuntimeTools(runtime, () => ({
      policy: this.deps.getProjectOrThrow(project.id).zonePolicy,
      branchOverrides,
    }));

    const { context } = await this.deps.assembler.assemble(
      {
        policy: this.deps.getProjectOrThrow(project.id).zonePolicy,
        branchOverrides,
        tools: tools.map((t) => t.declaration),
        ancestorNodes: ancestors,
        messagesByNodeId,
        manifest,
        currentPrompt: effectivePrompt,
        driver: runtime,
      },
      true,
    );

    if (devProfile.systemPromptSuffix) {
      context.systemPrompt = `${context.systemPrompt ?? ""}\n\n[Agent 角色职责]: ${devProfile.systemPromptSuffix}`;
    }

    const candNode: TurnNode = {
      id: nodeId,
      sessionId,
      parentId,
      branchName,
      kind: "agent_candidate",
      multiAgent: {
        runId,
        stage: "development",
        quorumMode: params.quorumMode,
        outcome: "needs_human",
        rationale: "候选实现，等待人工比较。",
      },
      status: "running",
      agentName: devProfile.name,
      userPrompt: promptTitle,
      contextManifest: manifest,
      zoneOverride: params.branchOverrides,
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

    this.deps.db.insertTurnNode(candNode);
    this.deps.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: this.deps.db.getSession(sessionId)!.activeNodeId,
      nodes: this.deps.db.listTurnNodes(sessionId),
    });
    this.deps.emit({
      type: "multi_agent_progress",
      sessionId,
      runId,
      stage: "development",
      phaseStatus: "agent_started",
      agentId: devProfile.id,
      agentName: devProfile.name,
      nodeId: candNode.id,
      message: fixRound > 0 ? `第 ${fixRound} 轮修复中...` : "正在编写实现代码...",
    });

    const devCallbacks: LoopCallbacks = {
      onStepStart: (step, maxSteps) =>
        this.deps.emit({ type: "step_started", sessionId, nodeId: candNode.id, step, maxSteps }),
      onThinkingDelta: (delta) =>
        this.deps.emit({ type: "thinking_delta", sessionId, nodeId: candNode.id, delta }),
      onTextDelta: (delta) => {
        this.deps.emit({ type: "assistant_delta", sessionId, nodeId: candNode.id, delta });
        this.deps.emit({
          type: "multi_agent_progress",
          sessionId,
          runId,
          stage: "development",
          phaseStatus: "agent_delta",
          agentId: devProfile.id,
          agentName: devProfile.name,
          nodeId: candNode.id,
          delta,
        });
      },
      onToolStart: (toolCallId, toolName, args) =>
        this.deps.emit({
          type: "tool_start",
          sessionId,
          nodeId: candNode.id,
          toolCallId,
          toolName,
          args,
        }),
      onToolEnd: (info) =>
        this.deps.emit({ type: "tool_end", sessionId, nodeId: candNode.id, ...info }),
      onReadonlyViolation: (violations) =>
        this.deps.emit({
          type: "readonly_violation",
          sessionId,
          nodeId: candNode.id,
          violations,
        }),
      onHygieneWarning: (warnings) =>
        this.deps.emit({ type: "hygiene_warning", sessionId, nodeId: candNode.id, warnings }),
    };

    try {
      let loopRes: RunQAgentTurnResult;
      if (devProfile.provider === "agy-acp") {
        const latestBefore = this.deps.getProjectOrThrow(project.id).zonePolicy;
        loopRes = await runAcpAgentTurn({
          command: devProfile.cliCommand || "agy",
          args: devProfile.cliArgs && devProfile.cliArgs.length > 0 ? devProfile.cliArgs : ["acp"],
          cwd: runtime.realRootPath,
          prompt: formatContextAsAcpPrompt(context),
          modelId: devProfile.modelId,
          permissionMode: "workspace",
          requestApproval: (tool,signal)=>this.deps.management.request(project.id,sessionId,candNode.id,runId,tool,signal),
          zoneResolver: new ZoneResolver(latestBefore, branchOverrides),
          signal: abortController.signal,
          callbacks: devCallbacks,
        });

        const latestAfterAcp = this.deps.getProjectOrThrow(project.id).zonePolicy;
        const postAudit = await runtime.auditWorkspaceChanges(
          preTreeHash,
          latestAfterAcp,
          branchOverrides,
        );
        if (postAudit.readonlyViolations.length > 0) {
          loopRes.readonlyViolations.push(...postAudit.readonlyViolations);
          this.deps.emit({
            type: "readonly_violation",
            sessionId,
            nodeId: candNode.id,
            violations: postAudit.readonlyViolations,
          });
        }
      } else {
        const { model, streamFn } = this.deps.resolveAgentModelRuntime(devProfile, settings);
        loopRes = await runQAgentTurn({
          model,
          streamFn,
          initialContext: context,
          tools,
          signal: abortController.signal,
          maxSteps: devProfile.maxSteps ?? settings.maxSteps ?? 0,
          callbacks: devCallbacks,
        });
      }

      const latestPolicy = this.deps.getProjectOrThrow(project.id).zonePolicy;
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
        nodeId: candNode.id,
        seq: idx + 1,
        role: m.role,
        payload: m.payload,
        fileHashes: m.fileHashes,
        createdAt: Date.now(),
      }));
      this.deps.db.insertTurnMessages(persistedMessages);

      candNode.status = loopRes.status;
      candNode.errorMessage = loopRes.errorMessage;
      candNode.usage = loopRes.usage;
      candNode.capsule = loopRes.capsule;
      candNode.completedAt = Date.now();
      candNode.codeState = {
        realHeadCommit,
        preTreeHash,
        postTreeHash,
        changedFiles,
        readonlyViolations: loopRes.readonlyViolations,
        hygieneWarnings,
      };
      this.deps.db.updateTurnNode(candNode);

      this.deps.emit({
        type: "tree_updated",
        sessionId,
        activeNodeId: this.deps.db.getSession(sessionId)!.activeNodeId,
        nodes: this.deps.db.listTurnNodes(sessionId),
      });
      this.deps.emit({
        type: "multi_agent_progress",
        sessionId,
        runId,
        stage: "development",
        phaseStatus: candNode.status === "completed" ? "agent_completed" : "agent_failed",
        agentId: devProfile.id,
        agentName: devProfile.name,
        nodeId: candNode.id,
        message: `${changedFiles.length} 文件变更`,
      });

      const summary: DevCandidateSummary = {
        agentId: devProfile.id,
        agentName: devProfile.name,
        modelId: devProfile.modelId,
        provider: devProfile.provider,
        nodeId: candNode.id,
        branchName,
        status: loopRes.status,
        summary: candNode.capsule?.summary ?? "",
        changedFilesCount: changedFiles.length,
        additions: changedFiles.reduce((acc, f) => acc + f.additions, 0),
        deletions: changedFiles.reduce((acc, f) => acc + f.deletions, 0),
        readonlyViolations: candNode.codeState.readonlyViolations.length,
        hygieneWarnings: candNode.codeState.hygieneWarnings.length,
        fixRound,
        workspacePath: runtime.realRootPath,
        baseTreeHash: params.baseTreeHash,
        treeHash: postTreeHash,
        checks: [],
      };
      candNode.multiAgent!.candidates=[summary];
      this.deps.db.updateTurnNode(candNode);
      if(params.checks.length && candNode.status==="completed"){
        const runner=await this.deps.createIsolatedRuntime(sessionId,"check-"+nodeId,postTreeHash,branchOverrides);
        await runCandidateChecks(runner,postTreeHash,params.checks,latestPolicy,branchOverrides,abortController.signal,checks=>{
          summary.checks=checks;
          this.deps.db.updateTurnNode(candNode);
        });
      }

      return { summary, node: candNode, devProfile };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      candNode.status = abortController.signal.aborted ? "aborted" : "failed";
      candNode.errorMessage = message;
      candNode.completedAt = Date.now();
      this.deps.db.updateTurnNode(candNode);
      this.deps.emit({
        type: "multi_agent_progress",
        sessionId,
        runId,
        stage: "development",
        phaseStatus: "agent_failed",
        agentId: devProfile.id,
        nodeId: candNode.id,
        message,
      });
      const state = candNode.codeState!;
      return {
        node: candNode,
        devProfile,
        summary: {
          agentId: devProfile.id,
          agentName: devProfile.name,
          modelId: devProfile.modelId,
          provider: devProfile.provider,
          nodeId: candNode.id,
          branchName,
          status: candNode.status,
          summary: message,
          fixRound,
          workspacePath: runtime.realRootPath,
          treeHash: state.postTreeHash,
          baseTreeHash: params.baseTreeHash,
          checks: [],
          changedFilesCount: state.changedFiles.length,
          additions: state.changedFiles.reduce((sum, f) => sum + f.additions, 0),
          deletions: state.changedFiles.reduce((sum, f) => sum + f.deletions, 0),
          readonlyViolations: state.readonlyViolations.length,
          hygieneWarnings: state.hygieneWarnings.length,
        },
      };
    }
  }

  private async runReadOnlyTurn(params: {
    agent: AgentProfile;
    context: Context;
    readOnlyTools: QToolDefinition[];
    cwd: string;
    settings: DeepSeekSettings;
    signal: AbortSignal;
    onDelta: (delta: string) => void;
  }): Promise<RunQAgentTurnResult> {
    const { agent, context, readOnlyTools, cwd, settings, signal, onDelta } = params;
    if (agent.provider === "agy-acp") {
      return runAcpAgentTurn({
        command: agent.cliCommand || "agy",
        args: agent.cliArgs && agent.cliArgs.length > 0 ? agent.cliArgs : ["acp"],
        cwd,
        prompt: formatContextAsAcpPrompt(context),
        modelId: agent.modelId,
        permissionMode: "read_only",
        signal,
        callbacks: { onTextDelta: onDelta },
      });
    }
    const { model, streamFn } = this.deps.resolveAgentModelRuntime(agent, settings);
    return runQAgentTurn({
      model,
      streamFn,
      initialContext: context,
      tools: readOnlyTools,
      signal,
      maxSteps: agent.maxSteps ?? settings.maxSteps ?? 0,
      callbacks: { onTextDelta: onDelta },
    });
  }

  private async runBlindReviewRound(params: {
    runId: string;
    project: ProjectRecord;
    sessionId: string;
    targetCandidates: ActiveCandidateState[];
    reviewers: AgentProfile[];
    spec?: ConsensusSpec;
    taskPrompt: string;
    quorumMode: ConsensusQuorumMode;
    branchOverrides?: ZoneRule[];
    settings: DeepSeekSettings;
    abortController: AbortController;
  }): Promise<{
    verdicts: ReviewVerdict[];
    evaluation: ReturnType<typeof evaluateReviewConsensus>;
  }> {
    const {
      runId,
      project,
      sessionId,
      targetCandidates,
      reviewers,
      spec,
      taskPrompt,
      quorumMode,
      branchOverrides,
      settings,
      abortController,
    } = params;

    const verdicts: ReviewVerdict[] = [];

    for (const cand of targetCandidates) {
      if (abortController.signal.aborted) break;

      const latestPolicy = this.deps.getProjectOrThrow(project.id).zonePolicy;
      const preTree = cand.summary.baseTreeHash ?? cand.node.codeState?.preTreeHash ?? "";
      const postTree = cand.node.codeState?.postTreeHash ?? "";
      const runtime = await this.deps.createIsolatedRuntime(
        sessionId,
        "review-" + cand.node.id,
        postTree,
        branchOverrides,
      );
      const diffEntries = preTree && postTree ? await runtime.snapshotDiff(preTree, postTree) : [];
      const diffText =
        diffEntries.length > 0
          ? diffEntries
              .map(
                (d) =>
                  `### ${d.path} (${d.status}, +${d.additions}/-${d.deletions})\n${d.patch || "(binary)"}`,
              )
              .join("\n\n")
              .slice(0, 18_000)
          : "(无工作区代码变更)";

      const readOnlyTools = createReadOnlyTools(runtime, () => ({
        policy: this.deps.getProjectOrThrow(project.id).zonePolicy,
        branchOverrides,
      }));
      const baseAssembled = await this.deps.assembler.assemble(
        {
          policy: latestPolicy,
          branchOverrides,
          tools: readOnlyTools.map((t) => t.declaration),
          ancestorNodes: [],
          messagesByNodeId: new Map(),
          manifest: {
            inheritedNodes: [],
            pinnedArtifacts: [],
            injectedFiles: [],
          },
          currentPrompt: "review_placeholder",
          driver: runtime,
        },
        false,
      );

      const candVerdicts = await Promise.all(
        reviewers.map(async (rev): Promise<ReviewVerdict> => {
          this.deps.emit({
            type: "multi_agent_progress",
            sessionId,
            runId,
            stage: "review",
            phaseStatus: "agent_started",
            agentId: rev.id,
            agentName: rev.name,
            nodeId: cand.node.id,
            message: `正在盲审候选方案: ${cand.summary.agentName}`,
          });

          const reviewPrompt = [
            `你是独立代码审查官：${rev.name}。${rev.systemPromptSuffix ?? ""}`,
            "请盲审以下候选提交（你看不到其他审查官的评分，请独立做出客观判断；可使用只读工具 read_file / grep_files 核查上下文）。",
            "最终请输出单个严格合法 JSON 对象（可使用 ```json 代码块），结构：",
            "{",
            '  "verdict": "approve", // "approve" | "request_changes" | "reject"',
            '  "score": 88, // 0-100 整数',
            '  "summary": "总体评价与通过/打回理由",',
            '  "findings": [',
            '    { "severity": "blocker|major|minor|suggestion", "file": "相对路径", "line": 12, "message": "具体问题描述", "suggestedFix": "建议改法" }',
            "  ]",
            "}",
            "",
            `原始需求：\n${taskPrompt}`,
            spec
              ? `\n共识目标：\n${spec.agreedGoals.join("\n")}\n验收标准：\n${spec.acceptanceCriteria.join("\n")}`
              : "",
            `\n方案代号：${cand.node.id.slice(-8)}`,
            ...(cand.summary.checks ?? []).map(
              (c) =>
                `检查 ${c.name}: exit=${c.exitCode}\n${c.validationError ?? ""}\n${c.stdout}\n${c.stderr}`,
            ),
            `只读拦截次数：${cand.summary.readonlyViolations}，工作区洁净告警：${cand.summary.hygieneWarnings}`,
            `\n代码变更 Diff：\n${diffText}`,
          ]
            .filter(Boolean)
            .join("\n");

          const revContext = structuredClone(baseAssembled.context);
          revContext.systemPrompt = `${revContext.systemPrompt ?? ""}\n\n[Review 视角约束]: ${rev.systemPromptSuffix ?? ""}`;
          revContext.messages[revContext.messages.length - 1] = {
            role: "user",
            content: reviewPrompt,
            timestamp: Date.now(),
          };

          const loopRes = await this.runReadOnlyTurn({
            agent: rev,
            context: revContext,
            readOnlyTools,
            cwd:
              rev.provider === "agy-acp"
                ? (
                    await this.deps.createIsolatedRuntime(
                      sessionId,
                      "review-" + cand.node.id + rev.id,
                      postTree,
                      branchOverrides,
                    )
                  ).realRootPath
                : runtime.realRootPath,
            settings,
            signal: abortController.signal,
            onDelta: (delta) =>
              this.deps.emit({
                type: "multi_agent_progress",
                sessionId,
                runId,
                stage: "review",
                phaseStatus: "agent_delta",
                agentId: rev.id,
                agentName: rev.name,
                nodeId: cand.node.id,
                delta,
              }),
          });

          const rawText = extractFinalAssistantText(loopRes.messages, loopRes.capsule.summary);
          const parsed = parseReviewVerdict(rev, cand.node.id, rawText);
          parsed.modelId = rev.modelId;
          parsed.selfReview = rev.id === cand.summary.agentId;
          parsed.sameModel =
            cand.summary.provider === rev.provider && cand.summary.modelId === rev.modelId;
          this.deps.emit({
            type: "multi_agent_progress",
            sessionId,
            runId,
            stage: "review",
            phaseStatus: "agent_completed",
            agentId: rev.id,
            agentName: rev.name,
            nodeId: cand.node.id,
            message: `${parsed.verdict} (${parsed.score}分)`,
          });
          return parsed;
        }),
      );

      verdicts.push(...candVerdicts);
    }

    const evaluation = evaluateReviewConsensus(
      targetCandidates.map((c) => c.summary),
      verdicts,
      quorumMode,
    );
    return { verdicts, evaluation };
  }

  private async executeRunAsync(ctx: {
    revision?: RevisionRequest;
    runId: string;
    project: ProjectRecord;
    sessionId: string;
    baseParentId: string | null;
    baseBranch: string;
    baseTreeHash: string;
    realHeadCommit: string | null;
    manifest: ContextManifest;
    branchOverrides?: ZoneRule[];
    input: RunMultiAgentInput;
    stages: MultiAgentStage[];
    quorumMode: ConsensusQuorumMode;
    maxFixLoops: number;
    analysts: AgentProfile[];
    developers: AgentProfile[];
    reviewers: AgentProfile[];
    arbiter?: AgentProfile;
    abortController: AbortController;
  }): Promise<TurnNode> {
    const {
      revision,
      runId,
      project,
      sessionId,
      baseParentId,
      baseBranch,
      baseTreeHash,
      realHeadCommit,
      manifest,
      branchOverrides,
      input,
      stages,
      quorumMode,
      maxFixLoops,
      analysts,
      developers,
      reviewers,
      arbiter,
      abortController,
    } = ctx;

    const runtime = await this.deps.getTaskRuntime(sessionId);
    const cmake = project.zonePolicy.cmakePresets;
    const checks =
      input.checks ??
      Object.entries({
        configure: cmake?.configureCommand,
        build: cmake?.buildCommand,
        test: cmake?.testCommand,
      }).flatMap(([name, command]) => (command ? [{ name, command }] : []));
    const settings = this.deps.db.getDeepSeekSettings();

    const progress = (
      stage: MultiAgentStage | "decision",
      phaseStatus: Extract<WsServerEvent, { type: "multi_agent_progress" }>["phaseStatus"],
      extra?: Partial<Extract<WsServerEvent, { type: "multi_agent_progress" }>>,
    ) => {
      if (phaseStatus !== "agent_delta")
        this.deps.db.db
          .prepare("UPDATE candidate_runs SET phase=?,message=?,node_id=COALESCE(?,node_id) WHERE id=?")
          .run(stage, extra?.message ?? phaseStatus, extra?.nodeId ?? null, runId);
      this.deps.emit({
        type: "multi_agent_progress",
        sessionId,
        runId,
        stage,
        phaseStatus,
        ...extra,
      });
    };

    try {
      let stageParentId = baseParentId;
      let specNode: TurnNode | undefined;
      const priorSpec = baseParentId ? this.deps.db.getTurnNode(baseParentId)?.multiAgent : undefined;
      let spec: ConsensusSpec | undefined =
        revision?.record.spec ?? (priorSpec?.stage === "requirements" ? priorSpec.spec : undefined);
      if (
        priorSpec?.stage === "requirements" &&
        priorSpec.outcome === "needs_human" &&
        !stages.includes("requirements") &&
        !input.clarification?.trim()
      ) {
        throw new Error("请明确尚未解决的验收分歧后再开发。");
      }
      let proposals: RequirementProposal[] | undefined;

      // ================= Stage 1: Blind Parallel Requirements Analysis =================
      if (stages.includes("requirements")) {
        progress("requirements", "started", {
          message: `启动 ${analysts.length} 位需求分析师独立盲审`,
        });

        const isolated = await this.deps.createIsolatedRuntime(
          sessionId,
          "analysis-" + runId,
          baseTreeHash,
          branchOverrides,
        );
        for (const name of manifest.pinnedArtifacts)
          await isolated.writeScratchArtifact(name, (await runtime.readScratchArtifact(name)).content);
        const latestPolicy = this.deps.getProjectOrThrow(project.id).zonePolicy;
        const ancestors = this.deps.getAncestorChain(sessionId, baseParentId);
        const messagesByNodeId = this.deps.db.getMessagesForNodes(ancestors.map((a) => a.id));
        const readOnlyTools = createReadOnlyTools(isolated, () => ({
          policy: this.deps.getProjectOrThrow(project.id).zonePolicy,
          branchOverrides,
        }));

        const { context: baseContext } = await this.deps.assembler.assemble(
          {
            policy: latestPolicy,
            branchOverrides,
            tools: readOnlyTools.map((t) => t.declaration),
            ancestorNodes: ancestors,
            messagesByNodeId,
            manifest,
            currentPrompt: input.prompt,
            driver: isolated,
          },
          true,
        );

        proposals = await Promise.all(
          analysts.map(async (agent): Promise<RequirementProposal> => {
            progress("requirements", "agent_started", {
              agentId: agent.id,
              agentName: agent.name,
            });

            const analystPrompt = [
              `你的角色是：${agent.name}。${agent.systemPromptSuffix ?? ""}`,
              "请使用只读工具核查工程结构后，独立盲审以下需求（看不到其他分析师结论），并输出单个严格合法 JSON 对象（可使用 ```json 代码块）：",
              "{",
              '  "summary": "需求与架构分析总结",',
              '  "goals": ["核心开发目标1"],',
              '  "acceptanceCriteria": ["可测试验收标准1"],',
              '  "targetFiles": ["预计改动相对路径"],',
              '  "risks": ["技术风险"],',
              '  "edgeCases": ["边界条件"],',
              '  "vote": "proceed", // "proceed" | "clarify" | "reject"',
              '  "confidence": 0.9',
              "}",
              "",
              `用户任务指令：\n${input.prompt}`,
            ].join("\n");

            const agentContext = structuredClone(baseContext);
            agentContext.systemPrompt = `${agentContext.systemPrompt ?? ""}\n\n[分析师职责]: ${agent.systemPromptSuffix ?? ""}`;
            agentContext.messages[agentContext.messages.length - 1] = {
              role: "user",
              content: analystPrompt,
              timestamp: Date.now(),
            };

            const loopRes = await this.runReadOnlyTurn({
              agent,
              context: agentContext,
              readOnlyTools,
              cwd:
                agent.provider === "agy-acp"
                  ? (
                      await this.deps.createIsolatedRuntime(
                        sessionId,
                        "analyst-" + runId + agent.id,
                        baseTreeHash,
                        branchOverrides,
                      )
                    ).realRootPath
                  : isolated.realRootPath,
              settings,
              signal: abortController.signal,
              onDelta: (delta) =>
                progress("requirements", "agent_delta", {
                  agentId: agent.id,
                  agentName: agent.name,
                  delta,
                }),
            });

            const rawText = extractFinalAssistantText(loopRes.messages, loopRes.capsule.summary);
            const proposal = parseRequirementProposal(agent, rawText);
            progress("requirements", "agent_completed", {
              agentId: agent.id,
              agentName: agent.name,
              message: `投票: ${proposal.vote}`,
            });
            return proposal;
          }),
        );

        const arbiterCompleteText = arbiter
          ? arbiter.provider === "agy-acp"
            ? (prompt: string) =>
                completeTextViaAcp({
                  command: arbiter.cliCommand || "agy",
                  args: arbiter.cliArgs && arbiter.cliArgs.length > 0 ? arbiter.cliArgs : ["acp"],
                  cwd: isolated.realRootPath,
                  prompt,
                  modelId: arbiter.modelId,
                  signal: abortController.signal,
                })
            : (() => {
                const rt = this.deps.resolveAgentModelRuntime(arbiter, settings);
                return (prompt: string) => rt.completeText(prompt, abortController.signal);
              })()
          : undefined;
        spec = await synthesizeConsensusSpec(proposals, arbiterCompleteText);

        const artifact = await runtime.writeScratchArtifact(
          `consensus-spec-${runId.slice(-6)}.md`,
          formatConsensusSpecMarkdown(input.prompt, spec, proposals),
        );
        spec.artifactName = artifact.name;

        const specNodeId = uuidv7();
        const now = Date.now();
        specNode = {
          id: specNodeId,
          sessionId,
          parentId: baseParentId,
          branchName: baseBranch,
          kind: "consensus_spec",
          status: "completed",
          agentName: arbiter?.name ?? "多 Agent 需求共识",
          userPrompt: `[需求共识] ${input.prompt}`,
          contextManifest: manifest,
          zoneOverride: input.zoneOverride,
          capsule: {
            summary: spec.summary.slice(0, 500),
            decisions: [
              `Proceed=${spec.proceedWeight.toFixed(1)}/${spec.totalWeight.toFixed(1)}`,
              ...(spec.divergences.length > 0 ? spec.divergences : []),
            ],
            touchedFiles: [],
            estimatedTokens: 64,
          },
          codeState: {
            realHeadCommit,
            preTreeHash: baseTreeHash,
            postTreeHash: baseTreeHash,
            changedFiles: [],
            readonlyViolations: [],
            hygieneWarnings: [],
          },
          multiAgent: {
            runId,
            stage: "requirements",
            quorumMode,
            outcome:
              spec.clarifyWeight || spec.rejectWeight || spec.divergences.length
                ? "needs_human"
                : "spec_ready",
            rationale: `${proposals.length} 位分析师已提交意见，规格已写入 /scratch/artifacts/${artifact.name}。`,
            spec,
            proposals,
            continuation: stages.includes("development")
              ? {
                  stages: stages.filter((s) => s !== "requirements"),
                  developerAgentIds: developers.map((d) => d.id),
                  reviewerAgentIds: reviewers.map((r) => r.id),
                  arbiterAgentId: arbiter?.id,
                  checks,
                  maxFixLoops,
                  quorumMode,
                }
              : undefined,
          },
          createdAt: now,
          completedAt: now,
        };

        this.deps.db.insertTurnNode(specNode);
        const stopAtSpec =
          specNode.multiAgent!.outcome === "needs_human" ||
          (!stages.includes("development") && !stages.includes("review"));
        if (stopAtSpec) this.deps.db.updateSessionActive(sessionId, specNode.id, baseBranch);
        stageParentId = specNode.id;

        this.deps.emit({
          type: "tree_updated",
          sessionId,
          activeNodeId: stopAtSpec ? specNode.id : baseParentId,
          nodes: this.deps.db.listTurnNodes(sessionId),
        });
        progress("requirements", "stage_completed", {
          nodeId: specNode.id,
          outcome: specNode.multiAgent!.outcome,
        });
        if (specNode.multiAgent!.outcome === "needs_human") {
          progress("decision", "run_completed", {
            nodeId: specNode.id,
            outcome: "needs_human",
            message: "请确认需求分歧后继续。",
          });
          return specNode;
        }
      }

      // If only requirements stage was requested, return the spec node cleanly
      if (!stages.includes("development") && !stages.includes("review")) {
        progress("decision", "run_completed", {
          nodeId: specNode!.id,
          outcome: "spec_ready",
        });
        return specNode!;
      }

      // ================= Stage 2: Development (Single or Competitive Branches) =================
      const activeCandidates: ActiveCandidateState[] = [];
      let baselineChecks = revision?.record.baselineChecks;
      const candidateHistory: DevCandidateSummary[] = [...(revision?.record.candidates ?? [])];
      if (revision) {
        const latest = new Map(candidateHistory.map((c) => [c.agentId, c]));
        for (const summary of latest.values()) {
          if (summary.agentId === revision.candidate.agentId) continue;
          const node = this.deps.db.getTurnNode(summary.nodeId),
            devProfile = this.deps.db.getAgentProfile(summary.agentId);
          if (node && devProfile) activeCandidates.push({ node, devProfile, summary });
        }
      }

      if (stages.includes("development")) {
        if (checks.length && !baselineChecks) {
          const baselineRunner = await this.deps.createIsolatedRuntime(
            sessionId,
            "baseline-" + runId,
            baseTreeHash,
            branchOverrides,
          );
          baselineChecks = await runCandidateChecks(
            baselineRunner,
            baseTreeHash,
            checks,
            project.zonePolicy,
            branchOverrides,
            abortController.signal,
          );
        }
        progress("development", "started", {
          message: `启动 ${developers.length} 个开发 Agent 实现功能`,
        });

        const devManifest: ContextManifest = {
          ...manifest,
          pinnedArtifacts: spec?.artifactName
            ? [...new Set([...manifest.pinnedArtifacts, spec.artifactName])]
            : manifest.pinnedArtifacts,
        };

        const devTaskPrompt = spec
          ? [
              input.prompt,
              "",
              "### 需求共识规格约束（必须遵循）",
              `共识总结：${spec.summary}`,
              `核心目标：\n${spec.agreedGoals.map((g) => `- ${g}`).join("\n")}`,
              spec.acceptanceCriteria.length > 0
                ? `验收标准：\n${spec.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`
                : "",
              spec.targetFiles.length > 0 ? `参考目标文件：${spec.targetFiles.join(", ")}` : "",
            ]
              .filter(Boolean)
              .join("\n")
          : input.prompt;

        const completed = await Promise.allSettled(
          developers.map(async (dev, idx) => {
            const candBranch = revision?.candidate.branchName ?? `${baseBranch}/cand-${idx + 1}`;
            return this.runDevNode({
              runId,
              quorumMode,
              project,
              sessionId,
              parentId: revision?.candidate.nodeId ?? stageParentId,
              branchName: candBranch,
              promptTitle:
                developers.length > 1
                  ? `[候选实现 #${idx + 1} · ${dev.name}] ${input.prompt}`
                  : input.prompt,
              effectivePrompt: [devTaskPrompt, input.clarification?.trim()]
                .filter(Boolean)
                .join("\n\n"),
              manifest: revision
                ? this.deps.buildDefaultManifest(sessionId, revision.candidate.nodeId)
                : devManifest,
              branchOverrides,
              devProfile: dev,
              preTreeHash: revision?.candidate.treeHash ?? baseTreeHash,
              realHeadCommit,
              settings,
              fixRound: revision ? revision.candidate.fixRound + 1 : 0,
              checks,
              baseTreeHash,
              abortController,
            });
          }),
        );
        for (const entry of completed) {
          if (entry.status === "rejected") throw entry.reason;
          const result = entry.value;
          activeCandidates.push(result);
          candidateHistory.push(result.summary);
        }

        progress("development", "stage_completed", {
          message: `已完成 ${activeCandidates.length} 个开发候选实现`,
        });
      }

      // ================= Stage 3: Blind Parallel Code Review + Bounded Fix Loops =================
      let reviewEval: ReturnType<typeof evaluateReviewConsensus> | undefined;
      let fixRoundsUsed = 0;

      if (stages.includes("review")) {
        progress("review", "started", {
          message: `启动 ${reviewers.length} 位审查官盲审打分`,
        });

        let reviewTargets: ActiveCandidateState[] = activeCandidates;
        if (reviewTargets.length === 0) {
          const existingTarget = stageParentId ? this.deps.db.getTurnNode(stageParentId) : null;
          if (!existingTarget?.codeState) {
            throw new Error("当前节点缺少代码快照，无法单独执行 Code Review 阶段。");
          }
          const existingStats = existingTarget.codeState.changedFiles;
          reviewTargets = [
            {
              node: existingTarget,
              devProfile: developers[0] ?? reviewers[0]!,
              summary: {
                agentId: existingTarget.id,
                agentName: existingTarget.agentName ?? "当前节点",
                nodeId: existingTarget.id,
                branchName: existingTarget.branchName,
                status: existingTarget.status === "running" ? "completed" : existingTarget.status,
                summary: existingTarget.capsule?.summary ?? existingTarget.userPrompt,
                changedFilesCount: existingStats.length,
                additions: existingStats.reduce((a, f) => a + f.additions, 0),
                deletions: existingStats.reduce((a, f) => a + f.deletions, 0),
                readonlyViolations: existingTarget.codeState.readonlyViolations.length,
                hygieneWarnings: existingTarget.codeState.hygieneWarnings.length,
                fixRound: 0,
              },
            },
          ];
        }

        let roundResult = await this.runBlindReviewRound({
          runId,
          project,
          sessionId,
          targetCandidates: revision?reviewTargets.filter(c=>c.summary.agentId===revision.candidate.agentId):reviewTargets,
          reviewers,
          spec,
          taskPrompt: input.prompt,
          quorumMode,
          branchOverrides,
          settings,
          abortController,
        });
        reviewEval = roundResult.evaluation;
        if(revision){
          const retained=revision.record.tallies?.filter(t=>reviewTargets.some(c=>c.node.id===t.candidateNodeId && c.summary.agentId!==revision.candidate.agentId)).flatMap(t=>t.verdicts)??[];
          reviewEval=evaluateReviewConsensus(reviewTargets.map(c=>c.summary),[...retained,...roundResult.verdicts],quorumMode);
        }

        while (
          reviewEval.outcome === "changes_requested" &&
          stages.includes("development") &&
          fixRoundsUsed < maxFixLoops &&
          reviewEval.winningCandidateNodeId &&
          !abortController.signal.aborted
        ) {
          const targetIdx = activeCandidates.findIndex(
            (c) => c.node.id === reviewEval!.winningCandidateNodeId,
          );
          if (targetIdx === -1) break;
          const targetCand = activeCandidates[targetIdx]!;

          fixRoundsUsed += 1;

          const candVerdicts = roundResult.verdicts.filter(
            (v) => v.candidateNodeId === targetCand.node.id,
          );
          const feedbackLines = candVerdicts.flatMap((v) =>
            v.findings.length > 0
              ? v.findings.map(
                  (f) =>
                    `- [${v.agentName}][${f.severity}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ""} ` : ""}${f.message}${f.suggestedFix ? ` -> 建议: ${f.suggestedFix}` : ""}`,
                )
              : [`- [${v.agentName}] ${v.summary}`],
          );

          const fixPrompt = [
            `Code Review 第 ${fixRoundsUsed} 轮打回修改（必须解决以下审查问题并重新编译测试验证）：`,
            ...feedbackLines,
          ].join("\n");

          const fixManifest = this.deps.buildDefaultManifest(sessionId, targetCand.node.id);
          const fixed = await this.runDevNode({
            runId,
            quorumMode,
            project,
            sessionId,
            parentId: targetCand.node.id,
            branchName: targetCand.summary.branchName,
            promptTitle: `[自动修复 R${fixRoundsUsed} · ${targetCand.devProfile.name}]`,
            effectivePrompt: fixPrompt,
            manifest: fixManifest,
            branchOverrides,
            devProfile: targetCand.devProfile,
            preTreeHash: targetCand.node.codeState!.postTreeHash,
            realHeadCommit,
            settings,
            fixRound: fixRoundsUsed,
            checks,
            baseTreeHash,
            abortController,
          });

          activeCandidates[targetIdx] = fixed;
          candidateHistory.push(fixed.summary);

          roundResult = await this.runBlindReviewRound({
            runId,
            project,
            sessionId,
            targetCandidates: activeCandidates,
            reviewers,
            spec,
            taskPrompt: input.prompt,
            quorumMode,
            branchOverrides,
            settings,
            abortController,
          });
          reviewEval = roundResult.evaluation;
        }

        progress("review", "stage_completed", {
          outcome: reviewEval.outcome,
          message: reviewEval.rationale,
        });
      }

      // ================= Stage 4: Collective Decision / Merge Node =================
      progress("decision", "started", { message: "正在落盘多 Agent 共同决策结果节点..." });

      const winningCandidateId = reviewEval?.winningCandidateNodeId;
      const primaryParentId = stageParentId;
      const allCandIds = activeCandidates.map((c) => c.node.id);
      const secondaryParentIds = allCandIds.filter((id) => id !== primaryParentId);

      const finalTreeHash = baseTreeHash;
      const finalOutcome: CollectiveDecisionRecord["outcome"] = activeCandidates.length
        ? "needs_human"
        : (reviewEval?.outcome ?? "approved");
      const finalRationale = reviewEval?.rationale ?? "候选已完成，请根据代码与验证记录选择。";
      const finalChangedFiles: NonNullable<TurnNode["codeState"]>["changedFiles"] = [];
      const decisionRecord: CollectiveDecisionRecord = {
        runId,
        stage: "decision",
        quorumMode,
        outcome: finalOutcome,
        winningCandidateNodeId: winningCandidateId,
        winningAgentName: reviewEval?.winningAgentName,
        rationale: finalRationale,
        spec,
        proposals,
        checkPlan: checks,
        baselineChecks,
        candidates: candidateHistory.length > 0 ? candidateHistory : undefined,
        tallies: reviewEval?.tallies,
        fixRoundsUsed,
      };

      await runtime.writeScratchArtifact(
        `decision-${runId.slice(-6)}.md`,
        [
          `# 多 Agent 共同决策报告 (${finalOutcome})`,
          "",
          `- Run ID: ${runId}`,
          `- 共识策略: ${quorumMode}`,
          `- 决策结论: ${finalRationale}`,
          `- 修复轮次: ${fixRoundsUsed}`,
          "",
          "```json",
          JSON.stringify(decisionRecord, null, 2),
          "```",
        ].join("\n"),
      );

      const decisionNodeId = uuidv7();
      const now = Date.now();
      const decisionNode: TurnNode = {
        id: decisionNodeId,
        sessionId,
        parentId: primaryParentId,
        secondaryParentIds: secondaryParentIds.length > 0 ? secondaryParentIds : undefined,
        branchName: baseBranch,
        kind: "consensus_decision",
        status: abortController.signal.aborted ? "aborted" : "completed",
        agentName: "多 Agent 共识决策",
        userPrompt: `[共同决策 · ${finalOutcome}] ${input.prompt}`,
        contextManifest: manifest,
        zoneOverride: input.zoneOverride,
        capsule: {
          summary: activeCandidates.length ? "候选等待人工选择。" : finalRationale,
          decisions: [],
          touchedFiles: finalChangedFiles.map((f) => f.path),
          estimatedTokens: 64,
        },
        codeState: {
          realHeadCommit,
          preTreeHash: baseTreeHash,
          postTreeHash: finalTreeHash,
          changedFiles: finalChangedFiles,
          readonlyViolations: [],
          hygieneWarnings: [],
        },
        multiAgent: decisionRecord,
        createdAt: now,
        completedAt: now,
      };

      this.deps.db.insertTurnNode(decisionNode);
      if (!activeCandidates.length)
        this.deps.db.updateSessionActive(sessionId, decisionNode.id, baseBranch);
      this.deps.emit({
        type: "tree_updated",
        sessionId,
        activeNodeId: this.deps.db.getSession(sessionId)!.activeNodeId,
        nodes: this.deps.db.listTurnNodes(sessionId),
      });
      progress("decision", "run_completed", {
        nodeId: decisionNode.id,
        outcome: finalOutcome,
        message: finalRationale,
      });

      return decisionNode;
    } finally {
      this.activeRuns.delete(runId);
    }
  }
}
