import type { MultiAgentStage, ResolveDecisionInput, TurnNode } from "@qharness/shared";

export interface LiveMultiAgentItem {
  key: string;
  stage: MultiAgentStage | "decision";
  agentId: string;
  agentName: string;
  nodeId?: string;
  status: "running" | "completed" | "failed";
  text: string;
  message?: string;
}

export interface ActiveMultiRunState {
  runId: string;
  currentStage: MultiAgentStage | "decision";
  stageStatuses: Record<
    MultiAgentStage | "decision",
    "pending" | "running" | "completed" | "failed"
  >;
  agents: LiveMultiAgentItem[];
  statusMessage?: string;
}

interface MultiAgentPanelProps {
  activeMultiRun: ActiveMultiRunState | null;
  inspectedNode: TurnNode | null;
  onAbortMultiAgent: (runId: string) => Promise<void>;
  onResolveDecision: (input: ResolveDecisionInput) => Promise<void>;
}

const STAGE_LABELS: Array<{ id: MultiAgentStage | "decision"; label: string }> = [
  { id: "requirements", label: "1. 需求盲审共识" },
  { id: "development", label: "2. 候选功能开发" },
  { id: "review", label: "3. Code Review" },
  { id: "decision", label: "4. 共同决策" },
];

export function MultiAgentPanel(props: MultiAgentPanelProps) {
  if (props.activeMultiRun) {
    const run = props.activeMultiRun;
    return (
      <div className="context-box" style={{ borderColor: "var(--accent)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
          <strong>多 Agent 协同管线执行中...</strong>
          <button
            className="btn btn-xs btn-danger"
            onClick={() => void props.onAbortMultiAgent(run.runId)}
          >
            中止多 Agent 运行
          </button>
        </div>

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
          {STAGE_LABELS.map((s) => {
            const st = run.stageStatuses[s.id];
            const cls =
              st === "completed"
                ? "badge-workspace"
                : st === "running"
                  ? "badge-scratch"
                  : st === "failed"
                    ? "badge-danger"
                    : "badge-hidden";
            return (
              <span key={s.id} className={`badge ${cls}`}>
                {s.label} · {st}
              </span>
            );
          })}
        </div>

        {run.statusMessage && (
          <div style={{ color: "var(--muted)", fontSize: 12, marginBottom: 8 }}>
            {run.statusMessage}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {run.agents.map((a) => (
            <div key={a.key} className="msg-card" style={{ marginBottom: 0 }}>
              <div className="node-row">
                <strong>
                  [{a.stage}] {a.agentName}
                </strong>
                <span
                  className={`badge ${
                    a.status === "completed"
                      ? "badge-workspace"
                      : a.status === "failed"
                        ? "badge-danger"
                        : "badge-scratch"
                  }`}
                >
                  {a.status === "completed" ? "完成" : a.status === "failed" ? "失败" : "运行中"}
                  {a.message ? ` · ${a.message}` : ""}
                </span>
              </div>
              {a.text && (
                <pre className="pre-wrap" style={{ marginTop: 4, maxHeight: 150, overflowY: "auto", color: "var(--muted)" }}>
                  {a.text.slice(-1200)}
                </pre>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  }

  const decision = props.inspectedNode?.multiAgent;
  if (!decision || !props.inspectedNode) return null;

  const outcomeClass =
    decision.outcome === "approved" || decision.outcome === "spec_ready"
      ? "badge-workspace"
      : decision.outcome === "rejected"
        ? "badge-danger"
        : "badge-scratch";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 12 }}>
      <div className="context-box" style={{ marginBottom: 0 }}>
        <div className="node-row" style={{ marginBottom: 6 }}>
          <strong>多 Agent 共同决策档案</strong>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <span className="badge badge-accent">策略: {decision.quorumMode}</span>
            {typeof decision.fixRoundsUsed === "number" && decision.fixRoundsUsed > 0 && (
              <span className="badge badge-hidden">自动修复 {decision.fixRoundsUsed} 轮</span>
            )}
            <span className={`badge ${outcomeClass}`}>{decision.outcome}</span>
          </div>
        </div>
        <div style={{ lineHeight: 1.45 }}>{decision.rationale}</div>
        {decision.humanOverride && (
          <div className="badge badge-workspace" style={{ marginTop: 6 }}>
            人工裁决: {decision.humanOverride.decision}
            {decision.humanOverride.note ? ` (${decision.humanOverride.note})` : ""}
          </div>
        )}
      </div>

      {/* Spec + Blind Requirement Proposals */}
      {decision.spec && (
        <details className="context-box" open={props.inspectedNode.kind === "consensus_spec"} style={{ marginBottom: 0 }}>
          <summary style={{ cursor: "pointer", fontWeight: 600 }}>
            需求共识规格书（Proceed {decision.spec.proceedWeight.toFixed(1)} / {decision.spec.totalWeight.toFixed(1)}）
          </summary>
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            <div>{decision.spec.summary}</div>
            {decision.spec.agreedGoals.length > 0 && (
              <div>
                <strong>共识目标：</strong>
                <ul style={{ margin: "4px 0", paddingLeft: 18 }}>
                  {decision.spec.agreedGoals.map((g, i) => (
                    <li key={i}>{g}</li>
                  ))}
                </ul>
              </div>
            )}
            {decision.spec.divergences.length > 0 && (
              <div style={{ color: "var(--scratch)" }}>
                <strong>分歧点：</strong> {decision.spec.divergences.join("；")}
              </div>
            )}
            {decision.proposals && decision.proposals.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <strong>各分析师盲审投票：</strong>
                {decision.proposals.map((p) => (
                  <div key={p.agentId} className="msg-card" style={{ marginBottom: 0 }}>
                    <div className="node-row">
                      <span>
                        <strong>{p.agentName}</strong> (w={p.weight})
                      </span>
                      <span className="badge badge-accent">
                        {p.vote} ({Math.round(p.confidence * 100)}%)
                      </span>
                    </div>
                    <div style={{ color: "var(--muted)", marginTop: 4 }}>{p.summary}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </details>
      )}

      {/* Candidate Dev Comparison */}
      {decision.candidates && decision.candidates.length > 0 && (
        <div className="context-box" style={{ marginBottom: 0 }}>
          <strong style={{ display: "block", marginBottom: 6 }}>候选实现方案对比</strong>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {decision.candidates.map((cand) => {
              const tally = decision.tallies?.find((t) => t.candidateNodeId === cand.nodeId);
              const isWinner = decision.winningCandidateNodeId === cand.nodeId;
              return (
                <div
                  key={cand.nodeId}
                  className="msg-card"
                  style={{
                    marginBottom: 0,
                    borderColor: isWinner ? "var(--workspace)" : "var(--border)",
                  }}
                >
                  <div className="node-row">
                    <span>
                      <strong>{cand.agentName}</strong>{" "}
                      <span className="badge badge-accent">{cand.branchName}</span>
                      {cand.fixRound > 0 && (
                        <span className="badge badge-hidden" style={{ marginLeft: 4 }}>
                          修复 R{cand.fixRound}
                        </span>
                      )}
                      {isWinner && (
                        <span className="badge badge-workspace" style={{ marginLeft: 4 }}>
                          {decision.humanOverride?.decision === "approve" ? "人工采纳" : "模型推荐"}
                        </span>
                      )}
                    </span>

                    {props.inspectedNode?.kind === "consensus_decision" && cand.status === "completed" && !decision.humanOverride && (
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={() =>
                          void props.onResolveDecision({
                            decisionNodeId: props.inspectedNode!.id,
                            action: "adopt_candidate",
                            candidateNodeId: cand.nodeId,
                            note: `人工切换采纳 ${cand.agentName}`,
                          })
                        }
                      >
                        采纳此方案
                      </button>
                    )}
                  </div>

                  <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 4 }}>
                    变更 {cand.changedFilesCount} 文件 (+{cand.additions}/-{cand.deletions}) · 只读拦截{" "}
                    {cand.readonlyViolations} · 洁净告警 {cand.hygieneWarnings}
                    {tally &&
                      ` · 通过率 ${Math.round(tally.approvalRatio * 100)}% (${tally.approveCount}/${tally.reviewerCount}) · 均分 ${tally.averageScore} · blocker ${tally.blockerCount}`}
                  </div>
                  <p>{cand.summary}</p>
                  {cand.checks?.length ? cand.checks.map((check,i)=>
                    <details key={i}><summary>{check.exitCode===0&&!check.validationError?"通过":"失败"} · {check.name} · {check.treeHash.slice(0,8)}</summary>
                      <pre className="pre-wrap">{[check.command,check.cwd,"exit "+check.exitCode,check.validationError,check.stdout,check.stderr,check.logPath].filter(Boolean).join("\n")}</pre>
                    </details>):<small>尚无检查记录</small>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Blind Review Verdicts */}
      {decision.tallies && decision.tallies.length > 0 && (
        <details className="context-box" open style={{ marginBottom: 0 }}>
          <summary style={{ cursor: "pointer", fontWeight: 600 }}>
            盲审 Code Review 投票详情
          </summary>
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            {decision.tallies.flatMap((t) =>
              t.verdicts.map((v) => (
                <div key={`${t.candidateNodeId}-${v.agentId}`} className="msg-card" style={{ marginBottom: 0 }}>
                  <div className="node-row">
                    <span>
                      <strong>{v.agentName}</strong> → {t.agentName}
                    </span>
                    <span
                      className={`badge ${
                        v.verdict === "approve"
                          ? "badge-workspace"
                          : v.verdict === "reject"
                            ? "badge-danger"
                            : "badge-scratch"
                      }`}
                    >
                      {v.verdict} · {v.score}分 (w={v.weight})
                    </span>
                  </div>
                  <div style={{ marginTop: 4 }}>{v.summary}</div>
                  {v.findings.length > 0 && (
                    <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                      {v.findings.map((f, idx) => (
                        <div key={idx} style={{ fontSize: 12 }}>
                          <span
                            className={`badge ${
                              f.severity === "blocker" || f.severity === "major"
                                ? "badge-danger"
                                : "badge-scratch"
                            }`}
                            style={{ marginRight: 6 }}
                          >
                            {f.severity}
                          </span>
                          {f.file && (
                            <code style={{ marginRight: 6 }}>
                              {f.file}
                              {f.line ? `:${f.line}` : ""}
                            </code>
                          )}
                          <span>{f.message}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )),
            )}
          </div>
        </details>
      )}

      {/* Human tie-break / override buttons */}
      {props.inspectedNode.kind === "consensus_decision" && decision.outcome !== "rejected" && (
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          {decision.outcome !== "approved" && (
            <button
              className="btn btn-primary"
              onClick={() =>
                void props.onResolveDecision({
                  decisionNodeId: props.inspectedNode!.id,
                  action: "approve_as_is",
                  note: "人工确认通过当前共识结果",
                })
              }
            >
              人工批准通过
            </button>
          )}
          <button
            className="btn btn-danger"
            onClick={() =>
              void props.onResolveDecision({
                decisionNodeId: props.inspectedNode!.id,
                action: "reject",
                note: "人工驳回并回退到基线状态",
              })
            }
          >
            驳回并回退基线
          </button>
        </div>
      )}
    </div>
  );
}
