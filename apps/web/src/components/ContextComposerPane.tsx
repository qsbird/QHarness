import { useState } from "react";
import type {
  AgentProfile,
  ConsensusQuorumMode,
  ContextInheritMode,
  ContextManifest,
  ContextPreview,
  MultiAgentStage,
  ResolveDecisionInput,
  RunMultiAgentInput,
  ScratchArtifact,
  TurnMessageRecord,
  TurnNode,
  WsServerEvent,
} from "@qharness/shared";
import { type ActiveMultiRunState, MultiAgentPanel } from "./MultiAgentPanel.js";

export interface LiveToolItem {
  toolCallId: string;
  toolName: string;
  args: unknown;
  done: boolean;
  isError?: boolean;
  resultPreview?: string;
}

interface ContextComposerPaneProps {
  ancestors: TurnNode[];
  manifest: ContextManifest;
  onChangeManifest: (next: ContextManifest) => void;
  preview: ContextPreview | null;
  artifacts: ScratchArtifact[];
  agents: AgentProfile[];
  inspectedNode: TurnNode | null;
  inspectedMessages: TurnMessageRecord[];
  activeRunningNodeId: string | null;
  activeMultiRun: ActiveMultiRunState | null;
  liveStep: { step: number; maxSteps: number } | null;
  liveThinking: string;
  liveText: string;
  liveTools: LiveToolItem[];
  liveEvents: WsServerEvent[];
  promptText: string;
  onChangePromptText: (text: string) => void;
  onSendTurn: (agentId?: string) => Promise<void>;
  onStartMultiAgent: (
    opts: Omit<RunMultiAgentInput, "parentId" | "prompt" | "contextManifest" | "branchName">,
  ) => Promise<void>;
  onAbortMultiAgent: (runId: string) => Promise<void>;
  onResolveDecision: (input: ResolveDecisionInput) => Promise<void>;
  onSteerTurn: (msg: string) => Promise<void>;
  onAbortTurn: () => Promise<void>;
}

const MODES: Array<{ id: ContextInheritMode; label: string }> = [
  { id: "full", label: "Full" },
  { id: "compact", label: "Compact" },
  { id: "diff_only", label: "Diff" },
  { id: "omit", label: "Omit" },
];

export function ContextComposerPane(props: ContextComposerPaneProps) {
  const [composerOpen, setComposerOpen] = useState(true);
  const [composerMode, setComposerMode] = useState<"single" | "multi">("single");
  const [singleAgentId, setSingleAgentId] = useState<string>("");
  const [stages, setStages] = useState<MultiAgentStage[]>(["requirements", "development", "review"]);
  const [quorumMode, setQuorumMode] = useState<ConsensusQuorumMode>("weighted");
  const [maxFixLoops, setMaxFixLoops] = useState<number>(1);
  const [showParticipants, setShowParticipants] = useState(false);
  const [analystIds, setAnalystIds] = useState<string[]>([]);
  const [developerIds, setDeveloperIds] = useState<string[]>([]);
  const [reviewerIds, setReviewerIds] = useState<string[]>([]);
  const [steerInput, setSteerInput] = useState("");
  const [sending, setSending] = useState(false);

  const selectionMap = new Map(props.manifest.inheritedNodes.map((n) => [n.nodeId, n.mode]));

  const setNodeMode = (nodeId: string, mode: ContextInheritMode) => {
    const rest = props.manifest.inheritedNodes.filter((n) => n.nodeId !== nodeId);
    const nextMap = new Map(rest.map((n) => [n.nodeId, n.mode]));
    nextMap.set(nodeId, mode);
    const ordered = props.ancestors
      .filter((a) => a.kind !== "checkpoint")
      .map((a) => ({ nodeId: a.id, mode: nextMap.get(a.id) ?? "omit" }));
    props.onChangeManifest({ ...props.manifest, inheritedNodes: ordered });
  };

  const toggleArtifact = (name: string) => {
    const exists = props.manifest.pinnedArtifacts.includes(name);
    const next = exists
      ? props.manifest.pinnedArtifacts.filter((a) => a !== name)
      : [...props.manifest.pinnedArtifacts, name];
    props.onChangeManifest({ ...props.manifest, pinnedArtifacts: next });
  };

  const isRunning = Boolean(props.activeRunningNodeId);
  const isMultiRunning = Boolean(props.activeMultiRun);
  const inheritCandidates = props.ancestors.filter((a) => a.kind !== "checkpoint");
  const enabledAgents = props.agents.filter((a) => a.enabled);

  const toggleStage = (st: MultiAgentStage) => {
    setStages((prev) =>
      prev.includes(st) ? (prev.length > 1 ? prev.filter((x) => x !== st) : prev) : [...prev, st],
    );
  };

  const toggleParticipant = (list: string[], setter: (v: string[]) => void, id: string) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  return (
    <section className="pane">
      <div className="pane-header">
        <span>上下文裁剪 &amp; 对话流</span>
        <div className="topbar-group">
          {props.preview && (
            <span className="badge badge-accent">
              预估 {props.preview.totalEstimatedTokens} tok · 前缀 {props.preview.staticPrefixHash.slice(0, 8)}
            </span>
          )}
          <button className="btn btn-xs" onClick={() => setComposerOpen((v) => !v)}>
            {composerOpen ? "收起上下文清单" : "展开上下文清单"}
          </button>
        </div>
      </div>

      <div className="pane-body">
        {composerOpen && (
          <div className="context-box">
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
              <strong>下一轮上下文继承清单（仅勾选所需祖先）</strong>
              {props.preview && props.preview.staleFiles.length > 0 && (
                <span className="badge badge-scratch">
                  已折叠 {props.preview.staleFiles.length} 个过期读取
                </span>
              )}
            </div>

            {inheritCandidates.length === 0 ? (
              <div style={{ color: "var(--muted)", fontSize: 12 }}>当前处于根节点，无历史祖先轮次。</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {inheritCandidates.map((node) => {
                  const curMode = selectionMap.get(node.id) ?? "omit";
                  const block = props.preview?.blocks.find((b) => b.nodeId === node.id);
                  return (
                    <div
                      key={node.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "3px 4px",
                        borderRadius: 4,
                        background: "var(--panel)",
                      }}
                    >
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          flex: 1,
                        }}
                        title={node.userPrompt}
                      >
                        [{node.kind === "human_edit" ? "手工" : node.branchName}] {node.userPrompt}
                      </span>
                      {block && (
                        <span style={{ color: "var(--muted)", fontSize: 11 }}>
                          ~{block.estimatedTokens}t
                        </span>
                      )}
                      <div className="mode-pills">
                        {MODES.map((m) => (
                          <button
                            key={m.id}
                            className={curMode === m.id ? "active" : ""}
                            onClick={() => setNodeMode(node.id, m.id)}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {props.artifacts.filter((a) => a.kind === "artifact").length > 0 && (
              <div style={{ marginTop: 8, borderTop: "1px solid var(--border)", paddingTop: 6 }}>
                <div style={{ color: "var(--muted)", fontSize: 11, marginBottom: 4 }}>
                  挂载 /scratch/artifacts 文档到本轮上下文：
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {props.artifacts
                    .filter((a) => a.kind === "artifact")
                    .map((art) => {
                      const checked = props.manifest.pinnedArtifacts.includes(art.name);
                      return (
                        <label
                          key={art.name}
                          style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleArtifact(art.name)}
                          />
                          {art.name}
                        </label>
                      );
                    })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Multi-Agent Pipeline Live / Collective Decision Dossier */}
        {(props.activeMultiRun || props.inspectedNode?.multiAgent) && (
          <MultiAgentPanel
            activeMultiRun={props.activeMultiRun}
            inspectedNode={props.inspectedNode}
            onAbortMultiAgent={props.onAbortMultiAgent}
            onResolveDecision={props.onResolveDecision}
          />
        )}

        {/* Current Running Live Stream */}
        {isRunning && (
          <div style={{ marginBottom: 12 }}>
            <div className="msg-card msg-assistant">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                <span style={{ fontWeight: 600 }}>DeepSeek 正在执行当前轮次...</span>
                {props.liveStep && (
                  <span className="badge badge-accent">
                    Step {props.liveStep.step}
                    {props.liveStep.maxSteps > 0 ? ` / ${props.liveStep.maxSteps}` : " · 无限制"}
                  </span>
                )}
              </div>
              {props.liveThinking && (
                <details open style={{ marginBottom: 6 }}>
                  <summary style={{ cursor: "pointer", color: "var(--muted)" }}>Thinking 思考过程</summary>
                  <pre className="pre-wrap" style={{ color: "var(--muted)", marginTop: 4 }}>
                    {props.liveThinking}
                  </pre>
                </details>
              )}
              {props.liveTools.map((tool) => (
                <div key={tool.toolCallId} className="msg-card msg-tool" style={{ marginTop: 6 }}>
                  <div>
                    <strong>{tool.toolName}</strong>{" "}
                    <span className={`badge ${tool.done ? (tool.isError ? "badge-danger" : "badge-workspace") : "badge-scratch"}`}>
                      {tool.done ? (tool.isError ? "错误" : "完成") : "执行中"}
                    </span>
                  </div>
                  <pre className="pre-wrap" style={{ color: "var(--muted)", marginTop: 3 }}>
                    {JSON.stringify(tool.args)}
                  </pre>
                  {tool.resultPreview && (
                    <pre className="pre-wrap" style={{ marginTop: 4 }}>
                      {tool.resultPreview}
                    </pre>
                  )}
                </div>
              ))}
              {props.liveText && <pre className="pre-wrap">{props.liveText}</pre>}
            </div>
          </div>
        )}

        {/* Inspected Historical Turn Messages */}
        {props.inspectedNode && !isRunning && (
          <div>
            <div style={{ color: "var(--muted)", fontSize: 12, marginBottom: 6 }}>
              当前查看节点：{props.inspectedNode.userPrompt} ({props.inspectedNode.status})
            </div>
            {props.inspectedNode.errorMessage && (
              <div className="alert-banner alert-danger">{props.inspectedNode.errorMessage}</div>
            )}
            {props.inspectedMessages.length === 0 ? (
              <div className="msg-card">
                <pre className="pre-wrap">
                  {props.inspectedNode.capsule?.summary ?? props.inspectedNode.userPrompt}
                </pre>
              </div>
            ) : (
              props.inspectedMessages.map((rec) => {
                const payload = rec.payload as {
                  role: string;
                  content: unknown;
                  toolName?: string;
                  isError?: boolean;
                };
                if (rec.role === "user") {
                  return (
                    <div key={rec.id} className="msg-card msg-user">
                      <div style={{ fontWeight: 600, marginBottom: 4 }}>User</div>
                      <pre className="pre-wrap">
                        {typeof payload.content === "string"
                          ? payload.content
                          : JSON.stringify(payload.content, null, 2)}
                      </pre>
                    </div>
                  );
                }
                if (rec.role === "toolResult") {
                  const text = Array.isArray(payload.content)
                    ? (payload.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n")
                    : String(payload.content ?? "");
                  return (
                    <div key={rec.id} className="msg-card msg-tool">
                      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                        <strong>Tool: {payload.toolName}</strong>
                        <span className={`badge ${payload.isError ? "badge-danger" : "badge-workspace"}`}>
                          {payload.isError ? "拦截/失败" : "成功"}
                        </span>
                      </div>
                      <pre className="pre-wrap">{text.slice(0, 2000)}</pre>
                    </div>
                  );
                }
                const blocks = Array.isArray(payload.content)
                  ? (payload.content as Array<{ type: string; text?: string; thinking?: string; name?: string; arguments?: unknown }>)
                  : [];
                return (
                  <div key={rec.id} className="msg-card msg-assistant">
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>Assistant</div>
                    {blocks.map((b, idx) => {
                      if (b.type === "thinking" && b.thinking) {
                        return (
                          <details key={idx} style={{ marginBottom: 6 }}>
                            <summary style={{ cursor: "pointer", color: "var(--muted)" }}>
                              Thinking 思考过程
                            </summary>
                            <pre className="pre-wrap" style={{ color: "var(--muted)", marginTop: 4 }}>
                              {b.thinking}
                            </pre>
                          </details>
                        );
                      }
                      if (b.type === "toolCall") {
                        return (
                          <div key={idx} className="msg-card msg-tool" style={{ marginBottom: 4 }}>
                            <strong>调用工具: {b.name}</strong>
                            <pre className="pre-wrap">{JSON.stringify(b.arguments)}</pre>
                          </div>
                        );
                      }
                      if (b.type === "text" && b.text) {
                        return (
                          <pre key={idx} className="pre-wrap">
                            {b.text}
                          </pre>
                        );
                      }
                      return null;
                    })}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>

      <div className="composer-footer">
        {isRunning || isMultiRunning ? (
          isRunning ? (
            <div style={{ display: "flex", gap: 6 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                value={steerInput}
                onChange={(e) => setSteerInput(e.target.value)}
                placeholder="运行中插话纠偏 (Steer)..."
              />
              <button
                className="btn"
                disabled={!steerInput.trim()}
                onClick={async () => {
                  await props.onSteerTurn(steerInput.trim());
                  setSteerInput("");
                }}
              >
                插入指令
              </button>
              <button className="btn btn-danger" onClick={() => void props.onAbortTurn()}>
                中止执行
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ color: "var(--muted)", fontSize: 12 }}>
                多 Agent 协同管线正在执行（{props.activeMultiRun?.currentStage}）...
              </span>
              {props.activeMultiRun && (
                <button
                  className="btn btn-danger"
                  onClick={() => void props.onAbortMultiAgent(props.activeMultiRun!.runId)}
                >
                  中止多 Agent 运行
                </button>
              )}
            </div>
          )
        ) : (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <div className="tabs">
                <button
                  className={`tab-btn ${composerMode === "single" ? "active" : ""}`}
                  onClick={() => setComposerMode("single")}
                >
                  单 Agent
                </button>
                <button
                  className={`tab-btn ${composerMode === "multi" ? "active" : ""}`}
                  onClick={() => setComposerMode("multi")}
                >
                  多 Agent 共同决策
                </button>
              </div>

              {composerMode === "single" ? (
                <select
                  className="select"
                  style={{ fontSize: 12, padding: "3px 6px" }}
                  value={singleAgentId}
                  onChange={(e) => setSingleAgentId(e.target.value)}
                >
                  <option value="">默认全局 DeepSeek 配置</option>
                  {enabledAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.provider}:{a.modelId})
                    </option>
                  ))}
                </select>
              ) : (
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  {(
                    [
                      { id: "requirements", label: "需求分析" },
                      { id: "development", label: "功能开发" },
                      { id: "review", label: "代码 Review" },
                    ] as const
                  ).map((st) => (
                    <label key={st.id} style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={stages.includes(st.id)}
                        onChange={() => toggleStage(st.id)}
                      />
                      {st.label}
                    </label>
                  ))}
                  <select
                    className="select"
                    style={{ fontSize: 11, padding: "2px 6px" }}
                    value={quorumMode}
                    onChange={(e) => setQuorumMode(e.target.value as ConsensusQuorumMode)}
                  >
                    <option value="weighted">加权共识 (Weighted)</option>
                    <option value="majority">多数赞成 (Majority)</option>
                    <option value="unanimous">全票通过 (Unanimous)</option>
                  </select>
                  <select
                    className="select"
                    style={{ fontSize: 11, padding: "2px 6px" }}
                    value={maxFixLoops}
                    onChange={(e) => setMaxFixLoops(Number(e.target.value))}
                  >
                    <option value={0}>不自动修复</option>
                    <option value={1}>最多修复 1 轮</option>
                    <option value={2}>最多修复 2 轮</option>
                  </select>
                  <button
                    className="btn btn-xs"
                    onClick={() => setShowParticipants((v) => !v)}
                  >
                    {showParticipants ? "收起成员选择" : "自定义成员"}
                  </button>
                </div>
              )}
            </div>

            {composerMode === "multi" && showParticipants && (
              <div className="context-box" style={{ marginBottom: 0, fontSize: 11, display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <strong>分析师:</strong>
                  {enabledAgents
                    .filter((a) => a.roles.includes("analyst"))
                    .map((a) => (
                      <label key={a.id} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                        <input
                          type="checkbox"
                          checked={analystIds.length === 0 || analystIds.includes(a.id)}
                          onChange={() => toggleParticipant(analystIds, setAnalystIds, a.id)}
                        />
                        {a.name}
                      </label>
                    ))}
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <strong>开发者(多选则并行竞争分支):</strong>
                  {enabledAgents
                    .filter((a) => a.roles.includes("developer"))
                    .map((a) => (
                      <label key={a.id} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                        <input
                          type="checkbox"
                          checked={developerIds.length === 0 || developerIds.includes(a.id)}
                          onChange={() => toggleParticipant(developerIds, setDeveloperIds, a.id)}
                        />
                        {a.name}
                      </label>
                    ))}
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <strong>审查官:</strong>
                  {enabledAgents
                    .filter((a) => a.roles.includes("reviewer"))
                    .map((a) => (
                      <label key={a.id} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                        <input
                          type="checkbox"
                          checked={reviewerIds.length === 0 || reviewerIds.includes(a.id)}
                          onChange={() => toggleParticipant(reviewerIds, setReviewerIds, a.id)}
                        />
                        {a.name}
                      </label>
                    ))}
                </div>
              </div>
            )}

            <textarea
              className="textarea"
              rows={3}
              value={props.promptText}
              onChange={(e) => props.onChangePromptText(e.target.value)}
              placeholder={
                composerMode === "multi"
                  ? "输入需求指令，将按勾选环节依次执行：多分析师盲审需求 -> 候选开发 -> 盲审 Code Review -> 共同决策落盘..."
                  : "输入本轮指令（例如：给 Calculator 新增乘法和除法，使用 CMake + MSVC 编译并运行 ctest）..."
              }
            />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ color: "var(--muted)", fontSize: 11 }}>
                将基于当前 HEAD 节点与上方裁剪的祖先上下文发起
              </span>
              <button
                className="btn btn-primary"
                disabled={sending || !props.promptText.trim()}
                onClick={async () => {
                  setSending(true);
                  try {
                    if (composerMode === "multi") {
                      await props.onStartMultiAgent({
                        stages,
                        quorumMode,
                        maxFixLoops,
                        ...(analystIds.length > 0 ? { analystAgentIds: analystIds } : {}),
                        ...(developerIds.length > 0 ? { developerAgentIds: developerIds } : {}),
                        ...(reviewerIds.length > 0 ? { reviewerAgentIds: reviewerIds } : {}),
                      });
                    } else {
                      await props.onSendTurn(singleAgentId || undefined);
                    }
                  } finally {
                    setSending(false);
                  }
                }}
              >
                {sending
                  ? "启动中..."
                  : composerMode === "multi"
                    ? "发起多 Agent 共同决策"
                    : "发起轮次"}
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
