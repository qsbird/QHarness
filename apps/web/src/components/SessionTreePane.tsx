import { useMemo, useState } from "react";
import { computeGitGraphLayout, type TurnNode } from "@qharness/shared";

interface SessionTreePaneProps {
  nodes: TurnNode[];
  activeNodeId: string | null;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  onCheckout: (nodeId: string) => Promise<void>;
  onFork: (nodeId: string, branchName: string) => Promise<void>;
  onPromoteCommit: (nodeId: string, commitMessage: string) => Promise<void>;
}

const LANE_STEP = 16;
const PAD_X = 14;
const NODE_Y = 22;

function laneX(lane: number): number {
  return PAD_X + lane * LANE_STEP;
}

function getKindMeta(node: TurnNode): { label: string; badgeClass: string } {
  if (node.kind === "human_edit") {
    return { label: "手工保护", badgeClass: "badge-scratch" };
  }
  if (node.kind === "checkpoint") {
    return { label: "基线", badgeClass: "badge-hidden" };
  }
  if (node.kind === "consensus_spec") {
    return { label: "需求共识", badgeClass: "badge-readonly" };
  }
  if (node.kind === "agent_candidate") {
    return { label: `${node.agentName ?? "候选"} · 候选`, badgeClass: "badge-accent" };
  }
  if (node.kind === "consensus_decision") {
    const out = node.multiAgent?.outcome;
    if (out === "approved") return { label: "共识通过", badgeClass: "badge-workspace" };
    if (out === "needs_human") return { label: "待人工裁决", badgeClass: "badge-scratch" };
    if (out === "rejected") return { label: "审查拒绝", badgeClass: "badge-danger" };
    return { label: "需修改", badgeClass: "badge-scratch" };
  }
  return {
    label: node.agentName ? `${node.branchName} · ${node.agentName}` : node.branchName,
    badgeClass: "badge-accent",
  };
}

export function SessionTreePane(props: SessionTreePaneProps) {
  const [forkTargetId, setForkTargetId] = useState<string | null>(null);
  const [forkBranchName, setForkBranchName] = useState("");
  const [commitTargetId, setCommitTargetId] = useState<string | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const layout = useMemo(
    () => computeGitGraphLayout(props.nodes, props.activeNodeId),
    [props.nodes, props.activeNodeId],
  );

  const gutterWidth = Math.max(2, layout.maxLanes) * LANE_STEP + PAD_X;

  return (
    <section className="pane">
      <div className="pane-header">
        <span>Git-Graph 会话树 ({props.nodes.length})</span>
        <span style={{ color: "var(--muted)", fontWeight: 400, fontSize: 11 }}>
          绿环=HEAD 工作区
        </span>
      </div>

      <div className="pane-body" style={{ padding: 0 }}>
        {layout.rows.length === 0 && (
          <div style={{ color: "var(--muted)", padding: 12 }}>请先导入项目或选择会话。</div>
        )}

        <div className="git-graph-list">
          {layout.rows.map((row) => {
            const { node } = row;
            const isActive = node.id === props.activeNodeId;
            const isSelected = node.id === props.selectedNodeId;
            const nodeX = laneX(row.lane);

            const additions = node.codeState?.changedFiles.reduce((a, f) => a + f.additions, 0) ?? 0;
            const deletions = node.codeState?.changedFiles.reduce((a, f) => a + f.deletions, 0) ?? 0;
            const violations = node.codeState?.readonlyViolations.length ?? 0;
            const hygiene = node.codeState?.hygieneWarnings.length ?? 0;
            const inputTok = node.usage?.inputTokens ?? 0;
            const cacheTok = node.usage?.cacheReadTokens ?? 0;
            const cacheRate = inputTok > 0 ? Math.round((cacheTok / inputTok) * 100) : 0;
            const kindMeta = getKindMeta(node);

            return (
              <div
                key={node.id}
                className={`git-graph-row ${isSelected ? "selected" : ""} ${isActive ? "active" : ""}`}
                onClick={() => props.onSelectNode(node.id)}
              >
                <svg
                  className="git-graph-gutter"
                  width={gutterWidth}
                  height="100%"
                  style={{ minHeight: 54 }}
                >
                  {/* Pass-through lanes spanning full row height */}
                  {row.passThrough.map((pt) => {
                    const x = laneX(pt.lane);
                    return (
                      <line
                        key={`pt-${pt.lane}`}
                        x1={x}
                        y1={0}
                        x2={x}
                        y2="100%"
                        stroke={pt.color}
                        strokeWidth={2}
                      />
                    );
                  })}

                  {/* Incoming edges from top (children converging to this node) */}
                  {row.incomingEdges.map((edge, idx) => {
                    const fromX = laneX(edge.fromLane);
                    if (edge.fromLane === edge.toLane) {
                      return (
                        <line
                          key={`in-${idx}`}
                          x1={nodeX}
                          y1={0}
                          x2={nodeX}
                          y2={NODE_Y}
                          stroke={edge.color}
                          strokeWidth={2}
                        />
                      );
                    }
                    return (
                      <path
                        key={`in-${idx}`}
                        d={`M ${fromX} 0 C ${fromX} 12, ${nodeX} 10, ${nodeX} ${NODE_Y}`}
                        fill="none"
                        stroke={edge.color}
                        strokeWidth={2}
                      />
                    );
                  })}

                  {/* Outgoing edges to bottom (primary + secondary parents) */}
                  {row.outgoingEdges.map((edge, idx) => {
                    const toX = laneX(edge.toLane);
                    if (edge.fromLane === edge.toLane) {
                      return (
                        <line
                          key={`out-${idx}`}
                          x1={nodeX}
                          y1={NODE_Y}
                          x2={nodeX}
                          y2="100%"
                          stroke={edge.color}
                          strokeWidth={2}
                        />
                      );
                    }
                    return (
                      <g key={`out-${idx}`}>
                        <path
                          d={`M ${nodeX} ${NODE_Y} C ${nodeX} 34, ${toX} 32, ${toX} 44`}
                          fill="none"
                          stroke={edge.color}
                          strokeWidth={2}
                        />
                        <line
                          x1={toX}
                          y1={44}
                          x2={toX}
                          y2="100%"
                          stroke={edge.color}
                          strokeWidth={2}
                        />
                      </g>
                    );
                  })}

                  {/* HEAD / running rings */}
                  {isActive && (
                    <circle
                      cx={nodeX}
                      cy={NODE_Y}
                      r={8.5}
                      fill="none"
                      stroke="#34d399"
                      strokeWidth={2}
                    />
                  )}
                  {node.status === "running" && (
                    <circle
                      className="pulse-ring"
                      cx={nodeX}
                      cy={NODE_Y}
                      r={8}
                      fill="none"
                      stroke="#fbbf24"
                      strokeWidth={2}
                    />
                  )}

                  {/* Node commit shape by kind */}
                  {node.kind === "consensus_decision" ? (
                    <polygon
                      points={`${nodeX},${NODE_Y - 6} ${nodeX + 6},${NODE_Y} ${nodeX},${NODE_Y + 6} ${nodeX - 6},${NODE_Y}`}
                      fill={row.color}
                      stroke="var(--bg)"
                      strokeWidth={1.5}
                    />
                  ) : node.kind === "consensus_spec" ? (
                    <>
                      <circle
                        cx={nodeX}
                        cy={NODE_Y}
                        r={6.5}
                        fill="var(--bg)"
                        stroke={row.color}
                        strokeWidth={1.8}
                        strokeDasharray="2.5 2"
                      />
                      <circle cx={nodeX} cy={NODE_Y} r={2.5} fill={row.color} />
                    </>
                  ) : node.kind === "human_edit" ? (
                    <rect
                      x={nodeX - 4.5}
                      y={NODE_Y - 4.5}
                      width={9}
                      height={9}
                      rx={2}
                      fill="#fbbf24"
                      stroke="var(--bg)"
                      strokeWidth={1.5}
                    />
                  ) : node.kind === "checkpoint" ? (
                    <circle
                      cx={nodeX}
                      cy={NODE_Y}
                      r={4.5}
                      fill="var(--bg)"
                      stroke={row.color}
                      strokeWidth={2}
                    />
                  ) : (
                    <circle
                      cx={nodeX}
                      cy={NODE_Y}
                      r={5}
                      fill={row.color}
                      stroke="var(--bg)"
                      strokeWidth={1.5}
                    />
                  )}
                </svg>

                <div className="git-graph-content">
                  <div className="node-row">
                    <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                      {node.kind !== "agent_turn" && (
                        <span
                          className="badge"
                          style={{
                            color: row.color,
                            background: "rgba(15, 23, 42, 0.7)",
                            border: `1px solid ${row.color}`,
                          }}
                        >
                          {node.branchName}
                        </span>
                      )}
                      <span className={`badge ${kindMeta.badgeClass}`}>{kindMeta.label}</span>
                      {node.status === "running" && (
                        <span className="badge badge-scratch">运行中</span>
                      )}
                      {node.status === "failed" && <span className="badge badge-danger">失败</span>}
                      {node.status === "aborted" && (
                        <span className="badge badge-hidden">已中止</span>
                      )}
                      {isActive && <span className="badge badge-workspace">HEAD</span>}
                    </div>
                    <span style={{ color: "var(--muted)", fontSize: 11, fontFamily: "monospace" }}>
                      {node.codeState?.postTreeHash.slice(0, 7) ?? ""}
                    </span>
                  </div>

                  <div
                    style={{
                      marginTop: 4,
                      fontWeight: 500,
                      lineHeight: 1.32,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      display: "-webkit-box",
                      WebkitLineClamp: isSelected ? 4 : 2,
                      WebkitBoxOrient: "vertical",
                    }}
                  >
                    {node.userPrompt.slice(0, 120)}
                  </div>

                  <div
                    style={{
                      marginTop: 4,
                      display: "flex",
                      gap: 6,
                      flexWrap: "wrap",
                      alignItems: "center",
                      fontSize: 11,
                    }}
                  >
                    {(additions > 0 ||
                      deletions > 0 ||
                      (node.codeState?.changedFiles.length ?? 0) > 0) && (
                      <span style={{ color: "var(--workspace)" }}>
                        {node.codeState?.changedFiles.length} 文件 (+{additions}/-{deletions})
                      </span>
                    )}
                    {inputTok > 0 && (
                      <span style={{ color: "var(--muted)" }}>
                        {inputTok} tok (Cache {cacheRate}%)
                      </span>
                    )}
                    {violations > 0 && (
                      <span className="badge badge-danger">只读拦截 {violations}</span>
                    )}
                    {hygiene > 0 && (
                      <span className="badge badge-scratch">洁净告警 {hygiene}</span>
                    )}
                  </div>

                  {(isSelected || isActive) && (
                    <div className="node-actions" onClick={(e) => e.stopPropagation()}>
                      {!isActive && (
                        <button
                          className="btn btn-xs"
                          disabled={busyId === node.id}
                          onClick={async () => {
                            setBusyId(node.id);
                            try {
                              await props.onCheckout(node.id);
                            } finally {
                              setBusyId(null);
                            }
                          }}
                        >
                          Checkout 回退
                        </button>
                      )}
                      <button
                        className="btn btn-xs"
                        onClick={() => {
                          setForkTargetId(node.id);
                          setForkBranchName(`fork-${node.id.slice(-4)}`);
                        }}
                      >
                        Fork 分叉
                      </button>
                      {node.codeState && node.codeState.changedFiles.length > 0 && (
                        <button
                          className="btn btn-xs"
                          onClick={() => {
                            setCommitTargetId(node.id);
                            setCommitMsg(node.userPrompt.slice(0, 72));
                          }}
                        >
                          Promote Git
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {forkTargetId && (
        <div className="modal-backdrop" onClick={() => setForkTargetId(null)}>
          <div className="modal-card" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
            <strong>从该节点 Fork 新分支</strong>
            <div className="modal-body">
              <input
                className="input"
                style={{ width: "100%" }}
                value={forkBranchName}
                onChange={(e) => setForkBranchName(e.target.value)}
                placeholder="新分支名称"
              />
            </div>
            <div className="topbar-group" style={{ justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setForkTargetId(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={async () => {
                  await props.onFork(forkTargetId, forkBranchName);
                  setForkTargetId(null);
                }}
              >
                Checkout 并 Fork
              </button>
            </div>
          </div>
        </div>
      )}

      {commitTargetId && (
        <div className="modal-backdrop" onClick={() => setCommitTargetId(null)}>
          <div className="modal-card" style={{ width: 460 }} onClick={(e) => e.stopPropagation()}>
            <strong>Promote 工作区变更到真实 Git 提交</strong>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ color: "var(--muted)", fontSize: 12 }}>
                仅提交处于 workspace 分区的变更文件，scratch 与 readonly 绝对不会混入真实 Git。
              </div>
              <input
                className="input"
                style={{ width: "100%" }}
                value={commitMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                placeholder="feat: ..."
              />
            </div>
            <div className="topbar-group" style={{ justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setCommitTargetId(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={!commitMsg.trim()}
                onClick={async () => {
                  await props.onPromoteCommit(commitTargetId, commitMsg.trim());
                  setCommitTargetId(null);
                }}
              >
                确认提交
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
