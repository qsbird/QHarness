import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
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
  CollectiveDecisionRecord,
  ConsensusQuorumMode,
  ConsensusSpec,
  ContextManifest,
  DeepSeekSettings,
  DevCandidateSummary,
  MultiAgentStage,
  ProjectRecord,
  RequirementProposal,
  ResolveDecisionInput,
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

export interface MultiAgentOrchestratorDeps {
  db: QHarnessDb;
  getRuntime: (project: ProjectRecord) => LocalWindowsRuntime;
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
    return requestedIds
      .map((id) => byId.get(id))
      .filter((a): a is AgentProfile => Boolean(a));
  }
  return enabledAgents.filter((a) => a.roles.includes(role));
}

export class MultiAgentOrchestrator {
  private readonly activeRuns = new Map<
    string,
    { abortController: AbortController; promise: Promise<TurnNode> }
  >();

  constructor(private readonly deps: MultiAgentOrchestratorDeps) {}

  async startRun(
    sessionId: string,
    input: RunMultiAgentInput,
  ): Promise<{ runId: string; completion: Promise<TurnNode> }> {
    const { session, project } = this.deps.getSessionOrThrow(sessionId);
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
      (input.arbiterAgentId
        ? enabledAgents.find((a) => a.id === input.arbiterAgentId)
        : undefined) ??
      enabledAgents.find((a) => a.roles.includes("arbiter")) ??
      analysts[0] ??
      reviewers[0] ??
      developers[0];

    const runtime = this.deps.getRuntime(project);
    const requestedParentId = input.parentId ?? session.activeNodeId;
    if (requestedParentId) {
      const parentNode = this.deps.db.getTurnNode(requestedParentId);
      if (!parentNode || parentNode.sessionId !== sessionId) {
        throw new Error(`Parent node not found: ${requestedParentId}`);
      }
      if (session.activeNodeId !== requestedParentId) {
        await this.deps.checkoutNode(sessionId, requestedParentId);
      } else {
        await this.deps.protectUnsavedHumanEdits(project, session);
      }
    }

    const refreshedSession = this.deps.db.getSession(sessionId)!;
    const baseParentId = refreshedSession.activeNodeId ?? requestedParentId;
    const baseBranch = input.branchName?.trim() || refreshedSession.activeBranchName || "main";
    const manifest =
      input.contextManifest ?? this.deps.buildDefaultManifest(sessionId, baseParentId);
    const branchOverrides = this.deps.resolveEffectiveBranchOverrides(
      sessionId,
      baseParentId,
      input.zoneOverride,
    );

    const baseTreeHash = await runtime.snapshotCapture(project.zonePolicy, branchOverrides);
    const realHeadCommit = await runtime.getRealGitHead();

    const runId = uuidv7();
    const abortController = new AbortController();

    const completion = this.executeRunAsync({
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
    });

    this.activeRuns.set(runId, { abortController, promise: completion });
    return { runId, completion };
  }

  abortRun(runId: string): boolean {
    const active = this.activeRuns.get(runId);
    if (!active) return false;
    active.abortController.abort();
    return true;
  }

  async waitForRun(runId: string): Promise<TurnNode | null> {
    const active = this.activeRuns.get(runId);
    return active ? active.promise : null;
  }

  private async runDevNode(params: {
    runId: string;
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

    const runtime = this.deps.getRuntime(project);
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

    const nodeId = uuidv7();
    const candNode: TurnNode = {
      id: nodeId,
      sessionId,
      parentId,
      branchName,
      kind: "agent_candidate",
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
    this.deps.db.updateSessionActive(sessionId, candNode.id, branchName);
    this.deps.emit({ type: "turn_started", sessionId, node: candNode });
    this.deps.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: candNode.id,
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

    let loopRes: RunQAgentTurnResult;
    if (devProfile.provider === "agy-acp") {
      const latestBefore = this.deps.getProjectOrThrow(project.id).zonePolicy;
      loopRes = await runAcpAgentTurn({
        command: devProfile.cliCommand || "agy",
        args:
          devProfile.cliArgs && devProfile.cliArgs.length > 0
            ? devProfile.cliArgs
            : ["acp"],
        cwd: runtime.realRootPath,
        prompt: formatContextAsAcpPrompt(context),
        modelId: devProfile.modelId,
        permissionMode: "workspace",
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

    this.deps.emit({ type: "turn_completed", sessionId, node: candNode });
    this.deps.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: candNode.id,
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
    };

    return { summary, node: candNode, devProfile };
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

    const runtime = this.deps.getRuntime(project);
    const verdicts: ReviewVerdict[] = [];

    for (const cand of targetCandidates) {
      if (abortController.signal.aborted) break;

      const latestPolicy = this.deps.getProjectOrThrow(project.id).zonePolicy;
      if (cand.node.codeState?.postTreeHash) {
        await runtime.snapshotRestore(
          cand.node.codeState.postTreeHash,
          latestPolicy,
          branchOverrides,
        );
      }

      const preTree = cand.node.codeState?.preTreeHash ?? "";
      const postTree = cand.node.codeState?.postTreeHash ?? "";
      const diffEntries =
        preTree && postTree ? await runtime.snapshotDiff(preTree, postTree) : [];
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
            pinnedArtifacts: spec?.artifactName ? [spec.artifactName] : [],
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
            `\n候选分支：${cand.summary.branchName}（作者: ${cand.summary.agentName}）`,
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
            cwd: runtime.realRootPath,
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

    const runtime = this.deps.getRuntime(project);
    const settings = this.deps.db.getDeepSeekSettings();

    const progress = (
      stage: MultiAgentStage | "decision",
      phaseStatus: Extract<WsServerEvent, { type: "multi_agent_progress" }>["phaseStatus"],
      extra?: Partial<Extract<WsServerEvent, { type: "multi_agent_progress" }>>,
    ) => {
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
      let spec: ConsensusSpec | undefined;
      let proposals: RequirementProposal[] | undefined;

      // ================= Stage 1: Blind Parallel Requirements Analysis =================
      if (stages.includes("requirements")) {
        progress("requirements", "started", {
          message: `启动 ${analysts.length} 位需求分析师独立盲审`,
        });

        const latestPolicy = this.deps.getProjectOrThrow(project.id).zonePolicy;
        const ancestors = this.deps.getAncestorChain(sessionId, baseParentId);
        const messagesByNodeId = this.deps.db.getMessagesForNodes(ancestors.map((a) => a.id));
        const readOnlyTools = createReadOnlyTools(runtime, () => ({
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
            driver: runtime,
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
              cwd: runtime.realRootPath,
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
                  args:
                    arbiter.cliArgs && arbiter.cliArgs.length > 0
                      ? arbiter.cliArgs
                      : ["acp"],
                  cwd: runtime.realRootPath,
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
            outcome: "spec_ready",
            rationale: `${proposals.length} 位分析师独立分析达成共识，规格已写入 /scratch/artifacts/${artifact.name}。`,
            spec,
            proposals,
          },
          createdAt: now,
          completedAt: now,
        };

        this.deps.db.insertTurnNode(specNode);
        this.deps.db.updateSessionActive(sessionId, specNode.id, baseBranch);
        stageParentId = specNode.id;

        this.deps.emit({
          type: "tree_updated",
          sessionId,
          activeNodeId: specNode.id,
          nodes: this.deps.db.listTurnNodes(sessionId),
        });
        progress("requirements", "stage_completed", {
          nodeId: specNode.id,
          outcome: "spec_ready",
        });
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
      const candidateHistory: DevCandidateSummary[] = [];

      if (stages.includes("development")) {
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

        for (let idx = 0; idx < developers.length; idx++) {
          if (abortController.signal.aborted) break;
          const dev = developers[idx]!;
          const latestPolicy = this.deps.getProjectOrThrow(project.id).zonePolicy;
          if (idx > 0) {
            await runtime.snapshotRestore(baseTreeHash, latestPolicy, branchOverrides);
          }

          const candBranch =
            developers.length > 1 ? `${baseBranch}/cand-${idx + 1}` : baseBranch;
          const result = await this.runDevNode({
            runId,
            project,
            sessionId,
            parentId: stageParentId,
            branchName: candBranch,
            promptTitle:
              developers.length > 1
                ? `[候选实现 #${idx + 1} · ${dev.name}] ${input.prompt}`
                : input.prompt,
            effectivePrompt: devTaskPrompt,
            manifest: devManifest,
            branchOverrides,
            devProfile: dev,
            preTreeHash: baseTreeHash,
            realHeadCommit,
            settings,
            fixRound: 0,
            abortController,
          });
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
          targetCandidates: reviewTargets,
          reviewers,
          spec,
          taskPrompt: input.prompt,
          quorumMode,
          branchOverrides,
          settings,
          abortController,
        });
        reviewEval = roundResult.evaluation;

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
          const latestPolicy = this.deps.getProjectOrThrow(project.id).zonePolicy;
          if (targetCand.node.codeState?.postTreeHash) {
            await runtime.snapshotRestore(
              targetCand.node.codeState.postTreeHash,
              latestPolicy,
              branchOverrides,
            );
          }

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

      const winningCandidateId =
        reviewEval?.winningCandidateNodeId ?? activeCandidates[0]?.node.id;
      const primaryParentId = winningCandidateId ?? stageParentId;
      const allCandIds = activeCandidates.map((c) => c.node.id);
      const secondaryParentIds = allCandIds.filter((id) => id !== primaryParentId);

      const latestPolicy = this.deps.getProjectOrThrow(project.id).zonePolicy;
      let finalTreeHash = baseTreeHash;
      let finalOutcome: CollectiveDecisionRecord["outcome"] = reviewEval?.outcome ?? "approved";
      let finalRationale =
        reviewEval?.rationale ??
        (activeCandidates.length > 1
          ? "多开发分支均已完成（未启用 Review 阶段），请对比选择要采纳的候选分支。"
          : `开发 Agent ${activeCandidates[0]?.summary.agentName ?? ""} 已完成实现。`);

      if (!reviewEval && activeCandidates.length > 1) {
        finalOutcome = "needs_human";
      }

      if (stages.includes("review") && finalOutcome === "rejected" && stages.includes("development")) {
        finalTreeHash = baseTreeHash;
        await runtime.snapshotRestore(baseTreeHash, latestPolicy, branchOverrides);
      } else if (winningCandidateId) {
        const winNode = this.deps.db.getTurnNode(winningCandidateId);
        if (winNode?.codeState?.postTreeHash) {
          finalTreeHash = winNode.codeState.postTreeHash;
          await runtime.snapshotRestore(finalTreeHash, latestPolicy, branchOverrides);
        }
      }

      const finalChangedFiles = await runtime.snapshotFiles(baseTreeHash, finalTreeHash);
      const decisionRecord: CollectiveDecisionRecord = {
        runId,
        stage: "decision",
        quorumMode,
        outcome: finalOutcome,
        winningCandidateNodeId: winningCandidateId,
        winningAgentName:
          reviewEval?.winningAgentName ?? activeCandidates[0]?.summary.agentName,
        rationale: finalRationale,
        spec,
        proposals,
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
          summary: finalRationale.slice(0, 500),
          decisions: [
            `Outcome: ${finalOutcome}`,
            ...(decisionRecord.winningAgentName
              ? [`Winner: ${decisionRecord.winningAgentName}`]
              : []),
          ],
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
      this.deps.db.updateSessionActive(sessionId, decisionNode.id, baseBranch);
      this.deps.emit({
        type: "tree_updated",
        sessionId,
        activeNodeId: decisionNode.id,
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

  async resolveDecision(
    sessionId: string,
    input: ResolveDecisionInput,
  ): Promise<{ node: TurnNode; nodes: TurnNode[]; session: SessionRecord }> {
    const { project } = this.deps.getSessionOrThrow(sessionId);
    const decisionNode = this.deps.db.getTurnNode(input.decisionNodeId);
    if (!decisionNode || decisionNode.sessionId !== sessionId || !decisionNode.multiAgent) {
      throw new Error(`Decision node not found: ${input.decisionNodeId}`);
    }

    const runtime = this.deps.getRuntime(project);
    const branchOverrides = this.deps.resolveEffectiveBranchOverrides(
      sessionId,
      decisionNode.id,
    );
    const preTreeHash = decisionNode.codeState?.preTreeHash;
    let nextPostTreeHash = decisionNode.codeState?.postTreeHash ?? preTreeHash ?? "";
    let chosenCandidateId = decisionNode.multiAgent.winningCandidateNodeId;
    let chosenAgentName = decisionNode.multiAgent.winningAgentName;
    let nextOutcome: CollectiveDecisionRecord["outcome"] = "approved";

    if (input.action === "adopt_candidate") {
      const targetCandId = input.candidateNodeId ?? chosenCandidateId;
      if (!targetCandId) {
        throw new Error("Missing candidateNodeId for adopt_candidate.");
      }
      const candNode = this.deps.db.getTurnNode(targetCandId);
      if (!candNode || candNode.sessionId !== sessionId || !candNode.codeState) {
        throw new Error(`Candidate node not found: ${targetCandId}`);
      }
      await runtime.snapshotRestore(
        candNode.codeState.postTreeHash,
        project.zonePolicy,
        branchOverrides,
      );
      nextPostTreeHash = candNode.codeState.postTreeHash;
      chosenCandidateId = candNode.id;
      chosenAgentName = candNode.agentName ?? chosenAgentName;
      nextOutcome = "approved";
    } else if (input.action === "approve_as_is") {
      if (nextPostTreeHash) {
        await runtime.snapshotRestore(nextPostTreeHash, project.zonePolicy, branchOverrides);
      }
      nextOutcome = "approved";
    } else if (input.action === "reject") {
      if (preTreeHash) {
        await runtime.snapshotRestore(preTreeHash, project.zonePolicy, branchOverrides);
        nextPostTreeHash = preTreeHash;
      }
      nextOutcome = "rejected";
    }

    const changedFiles =
      preTreeHash && nextPostTreeHash
        ? await runtime.snapshotFiles(preTreeHash, nextPostTreeHash)
        : [];

    decisionNode.multiAgent = {
      ...decisionNode.multiAgent,
      outcome: nextOutcome,
      winningCandidateNodeId: chosenCandidateId,
      winningAgentName: chosenAgentName,
      humanOverride: {
        chosenCandidateNodeId: chosenCandidateId,
        decision: input.action === "reject" ? "reject" : "approve",
        note: input.note,
        decidedAt: Date.now(),
      },
    };

    if (decisionNode.codeState) {
      decisionNode.codeState = {
        ...decisionNode.codeState,
        postTreeHash: nextPostTreeHash,
        changedFiles,
      };
    }

    this.deps.db.updateTurnNode(decisionNode);
    this.deps.db.updateSessionActive(sessionId, decisionNode.id, decisionNode.branchName);

    const updatedSession = this.deps.db.getSession(sessionId)!;
    const nodes = this.deps.db.listTurnNodes(sessionId);

    this.deps.emit({
      type: "tree_updated",
      sessionId,
      activeNodeId: decisionNode.id,
      nodes,
    });

    return { node: decisionNode, nodes, session: updatedSession };
  }
}
