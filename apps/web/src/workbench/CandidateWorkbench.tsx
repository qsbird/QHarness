import { useEffect, useState, useImperativeHandle, type Ref } from "react";
import { createPortal } from "react-dom";
import { GitCompareArrows, GitFork } from "lucide-react";
import type {
  AgentProfile,
  CandidateCheck,
  OperationPreview,
  RunMultiAgentInput,
  TurnNode,
} from "@qharness/shared";
import { api } from "../api";
import { Dialog } from "./Dialogs";
import "./candidates.css";

interface Props {
  sessionId: string;
  head: string | null;
  revision?: number;
  selected: string | null;
  nodes: TurnNode[];
  agents: AgentProfile[];
  launcherRef?: Ref<{openFrom:(nodeId: string) => void}>;
  onInspect: (id: string) => void;
}
interface Job {
  runId: string;
  state: string;
  phase: string;
  message: string;
  nodeId: string | null;
}
async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(
    url,
    body === undefined
      ? {}
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  );
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? response.statusText);
  return result;
}
function Checks({ checks }: { checks?: CandidateCheck[] }) {
  if (!checks?.length) return <p>未运行检查</p>;
  return (
    <div className="candidate-checks">
      {checks.map((c, i) => (
        <details key={i}>
          <summary>
            {c.exitCode === 0 && !c.validationError ? "通过" : "失败"} · {c.name}
          </summary>
          <pre>
            {[
              c.command,
              c.cwd,
              "版本 " + c.treeHash,
              "退出码 " + c.exitCode,
              c.validationError,
              c.stdout,
              c.stderr,
              c.logPath,
            ]
              .filter(Boolean)
              .join("\n")}
          </pre>
        </details>
      ))}
    </div>
  );
}
export function CandidateWorkbench({
  sessionId,
  head,
  revision,
  selected,
  nodes,
  agents,
  onInspect,
  launcherRef,
}: Props) {
  const [source, setSource] = useState<string | null>(null);
  const [open, setOpen] = useState(false),
    [form, setForm] = useState(false),
    [prompt, setPrompt] = useState(""),
    [commands, setCommands] = useState("");
  const [jobs, setJobs] = useState<Job[]>([]),
    [recordId, setRecordId] = useState(""),
    [revise, setRevise] = useState("");
  const [devs, setDevs] = useState<string[]>([]),
    [analysts, setAnalysts] = useState<string[]>([]),
    [reviewers, setReviewers] = useState<string[]>([]);
  const [preview, setPreview] = useState<OperationPreview | null>(null),
    [choices, setChoices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const base = "/api/sessions/" + encodeURIComponent(sessionId);
  const records = nodes
    .filter(
      (n) =>
        n.multiAgent &&
        (n.kind === "consensus_decision" || n.kind === "consensus_spec") &&
        !n.multiAgent.humanOverride,
    )
    .reverse();
  const decision = records.find((n) => n.id === recordId) ?? records[0],
    record = decision?.multiAgent;
  const active = jobs.find((j) => j.state === "running");
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const poll = () =>
      void request<{ runs: Job[] }>(base + "/candidate-runs")
        .then((r) => {
          if (alive) setJobs(r.runs);
        })
        .catch((e) => {
          if (alive) setError(e.message);
        });
    poll();
    const id = window.setInterval(poll, 1800);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [open, base]);
  function show(from?: string) {
    setSource(from ?? head);
    const n = records.find(
      (r) => r.id === selected || r.multiAgent?.candidates?.some((c) => c.nodeId === selected),
    );
    setRecordId(n?.id ?? records[0]?.id ?? "");
    setPreview(null);
    setRevise("");
    setForm(!!from || !records.length);
    setError("");
    setOpen(true);
    setDevs(agents.slice(0, 2).map(a => a.id));
    setAnalysts([]);
    setReviewers([]);
  }
  useImperativeHandle(launcherRef, () => ({ openFrom: show }));
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function launch(input: RunMultiAgentInput, checkoutSource = false) {
    let expectedRevision = revision;
    if (checkoutSource && input.parentId && input.parentId !== head) {
      const result = await request<{session:{revision:number}}>(base + "/checkout", {
        targetNodeId:input.parentId, expectedSessionRevision:revision, requestId:crypto.randomUUID(),
      });
      expectedRevision = result.session.revision;
    }
    const run = await request<{ runId: string }>(base + "/multi-agent", {
      ...input,
      requestId: crypto.randomUUID(),
      expectedSessionRevision: expectedRevision,
    });
    setJobs((old) => [
      { runId: run.runId, state: "running", phase: "development", message: "已接收", nodeId: null },
      ...old,
    ]);
    setForm(false);
    setRecordId("");
    setPrompt("");
    setRevise("");
  }
  function roles(title: string, ids: string[], set: (v: string[]) => void) {
    return (
      <fieldset>
        <legend>{title}</legend>
        {agents.map((a) => (
          <label key={a.id}>
            <input
              type="checkbox"
              checked={ids.includes(a.id)}
              onChange={(e) => set(e.target.checked ? [...ids, a.id] : ids.filter((i) => i !== a.id))}
            />
            {a.modelId}
            <small>{a.name === a.modelId ? a.provider : a.name}</small>
          </label>
        ))}
      </fieldset>
    );
  }
  const close = () => setOpen(false);
  const modal = open && (
    <Dialog title="独立候选实现" icon={<GitCompareArrows size={19} />} close={close}>
      <div className="dialog-body candidate-body">
        {error && <p role="alert">{error}</p>}
        {active ? (
          <section className="preset-detail">
            <strong>
              运行中 ·{" "}
              {(
                {
                  development: "开发",
                  requirements: "需求分析",
                  review: "评审",
                  decision: "汇总",
                } as Record<string, string>
              )[active.phase] ?? active.phase}
            </strong>
            <p>{active.message}</p>
            <button
              className="outline"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  await api.abortMultiAgent(sessionId, active.runId);
                })
              }
            >
              停止运行
            </button>
          </section>
        ) : null}
        {jobs
          .filter((j) => ["failed", "interrupted", "aborted"].includes(j.state))
          .map((job) => (
            <details key={job.runId}>
              <summary>
                {
                  (
                    { failed: "运行失败", interrupted: "服务中断", aborted: "已停止" } as Record<
                      string,
                      string
                    >
                  )[job.state]
                }{" "}
                · {job.runId.slice(-8)}
              </summary>
              <p>{job.message}</p>
              {nodes
                .filter((n) => n.kind === "agent_candidate" && n.multiAgent?.runId === job.runId)
                .map((n) => (
                  <section key={n.id}>
                    <button
                      className="quiet-link"
                      onClick={() => {
                        onInspect(n.id);
                        close();
                      }}
                    >
                      {n.agentName} · 查看保存的代码 ↗
                    </button>
                    {n.errorMessage && <p>{n.errorMessage}</p>}
                    <Checks checks={n.multiAgent?.candidates?.[0]?.checks} />
                  </section>
                ))}
            </details>
          ))}
        {form && !active ? (
          <>
            <label>
              开发需求
              <textarea value={prompt} rows={3} onChange={(e) => setPrompt(e.target.value)} />
            </label>
            {source && <p>起点 · {nodes.find(n => n.id === source)?.userPrompt.slice(0, 90) || "工程基线"}
              {source !== head && " · 开始时会将任务工作位置切换到这一轮。"}</p>}
            <div className="candidate-roles">{roles("本次独立实现的模型", devs, setDevs)}</div>
            <details><summary>添加需求分析或独立评审</summary><div className="candidate-roles">
              {roles("先分析需求", analysts, setAnalysts)}
              {roles("实现后评审", reviewers, setReviewers)}
            </div></details>
            <label>
              统一验证命令
              <textarea
                rows={2}
                placeholder="每行一条 PowerShell 命令，留空使用工程 CMake 配置"
                value={commands}
                onChange={(e) => setCommands(e.target.value)}
              />
            </label>
            <footer>
              <button className="outline" onClick={() => setForm(false)}>
                返回
              </button>
              <button
                className="primary"
                disabled={busy || !prompt.trim() || !devs.length}
                onClick={() =>
                  void action(() =>
                    launch({
                      parentId: source ?? head,
                      arbiterAgentId: reviewers[0] ?? analysts[0] ?? devs[0],
                      quorumMode: "majority",
                      prompt: prompt.trim(),
                      stages: [
                        ...(analysts.length ? ["requirements" as const] : []),
                        "development",
                        ...(reviewers.length ? ["review" as const] : []),
                      ],
                      analystAgentIds: analysts,
                      developerAgentIds: devs,
                      reviewerAgentIds: reviewers,
                      checks: commands.trim()
                        ? commands
                            .split("\n")
                            .map((s) => s.trim())
                            .filter(Boolean)
                            .map((command, i) => ({ name: "检查 " + (i + 1), command }))
                        : undefined,
                    }, true),
                  )
                }
              >
                {source && source !== head ? "切换工作位置并开始" : "开始运行"}
              </button>
            </footer>
          </>
        ) : preview ? (
          <>
            <h3>预览候选采纳</h3>
            <p>{preview.conclusion}</p>
            {preview.diffs.map((d) => (
              <details key={d.path}>
                <summary>
                  {d.path} · +{d.additions} −{d.deletions}
                </summary>
                <pre>{d.binary ? "二进制文件" : d.patch}</pre>
              </details>
            ))}
            {preview.conflicts.map((path) => (
              <label key={path}>
                {path} · 冲突
                <select
                  value={choices[path] ?? ""}
                  onChange={(e) => setChoices({ ...choices, [path]: e.target.value })}
                >
                  <option value="">选择处理方式</option>
                  <option value="target">保留目标</option>
                  <option value="source">采用候选</option>
                </select>
              </label>
            ))}
            <footer>
              <button
                className="outline"
                onClick={() =>
                  void action(async () => {
                    await request(base + "/operations/" + preview.operationId + "/discard", {});
                    setPreview(null);
                  })
                }
              >
                取消
              </button>
              {preview.conflicts.length ? (
                <button
                  className="primary"
                  disabled={busy || !preview.conflicts.every((p) => choices[p])}
                  onClick={() =>
                    void action(async () =>
                      setPreview(
                        await request<OperationPreview>(
                          base + "/operations/" + preview.operationId + "/resolve",
                          { resolutions: choices },
                        ),
                      ),
                    )
                  }
                >
                  重新预览
                </button>
              ) : (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    void action(async () => {
                      const applied = await request<OperationPreview>(
                        base + "/operations/" + preview.operationId + "/apply",
                        {},
                      );
                      setPreview(null);
                      close();
                      if (applied.nodeId) onInspect(applied.nodeId);
                    })
                  }
                >
                  确认采纳
                </button>
              )}
            </footer>
          </>
        ) : (
          <>
            {records.length > 0 && (
              <label>
                运行记录
                <select
                  value={decision?.id ?? ""}
                  onChange={(e) => {
                    setRecordId(e.target.value);
                    setRevise("");
                  }}
                >
                  {records.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.kind === "consensus_spec" ? "需求" : "比较"} · {n.userPrompt}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {decision && record && (
              <>
                {record.spec && (
                  <details open={record.outcome === "needs_human" && record.stage === "requirements"}>
                    <summary>需求与验收意见</summary>
                    <p>{record.spec.summary}</p>
                    <ul>
                      {[...record.spec.acceptanceCriteria, ...record.spec.divergences].map((s, i) => (
                        <li key={i}>{s}</li>
                      ))}
                    </ul>
                  </details>
                )}
                {record.stage === "requirements" && record.outcome === "needs_human" && (
                  <>
                    <label>
                      澄清验收要求
                      <textarea rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
                    </label>
                    <button
                      className="primary"
                      disabled={!prompt.trim() || active !== undefined || busy}
                      onClick={() =>
                        void action(async () => {
                          if (head !== decision.id) throw new Error("请先切换到这轮需求讨论。");
                          await launch({
                            parentId: head,
                            stages: ["development", "review"],
                            prompt: decision.userPrompt,
                            clarification: prompt,
                          });
                        })
                      }
                    >
                      按澄清继续
                    </button>
                  </>
                )}
                {record.baselineChecks && (
                  <details>
                    <summary>基线验证</summary>
                    <Checks checks={record.baselineChecks} />
                  </details>
                )}
                <div className="candidate-grid">
                  {record.candidates?.map((c, i) => (
                    <article key={c.nodeId}>
                      <strong>
                        {c.agentName} · 修订 {c.fixRound + 1}
                      </strong>
                      <small>
                        {record.winningCandidateNodeId === c.nodeId ? "模型推荐 · " : ""}
                        {c.treeHash?.slice(0, 8) ?? c.nodeId.slice(-8)}
                      </small>
                      <p>{c.summary}</p>
                      <button
                        className="quiet-link"
                        onClick={() => {
                          onInspect(c.nodeId);
                          close();
                        }}
                      >
                        查看这一版的改动 ↗
                      </button>
                      <Checks checks={c.checks} />
                      {record.tallies
                        ?.find((t) => t.candidateNodeId === c.nodeId)
                        ?.verdicts.map((v) => (
                          <details key={v.agentId}>
                            <summary>
                              {v.agentName} · {v.score} 分
                              {(v.selfReview ?? v.agentId === c.agentId)
                                ? " · 自评"
                                : v.sameModel
                                  ? " · 同模型"
                                  : ""}
                            </summary>
                            <p>{v.summary}</p>
                            {v.findings.map((f, i) => (
                              <p key={i}>
                                {f.file} {f.line} {f.message}
                              </p>
                            ))}
                          </details>
                        ))}
                      <div className="candidate-buttons">
                        <button
                          className="outline"
                          disabled={busy || !!active}
                          onClick={() => {
                            setRevise(c.nodeId);
                            setPrompt("");
                          }}
                        >
                          退修
                        </button>
                        <button
                          className="primary"
                          aria-label={"预览采纳候选 " + (i + 1)}
                          disabled={busy || !!active || c.status !== "completed"}
                          onClick={() =>
                            void action(async () => {
                              setChoices({});
                              setPreview(
                                await request<OperationPreview>(base + "/operations/preview", {
                                  kind: "adopt_candidate",
                                  sourceNodeId: c.nodeId,
                                  targetNodeId: head,
                                  decisionNodeId: decision.id,
                                  includeCode: true,
                                  expectedSessionRevision: revision,
                                  requestId: crypto.randomUUID(),
                                }),
                              );
                            })
                          }
                        >
                          预览采纳
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
                {revise && (
                  <label>
                    本次退修要求
                    <textarea rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
                    <button
                      className="primary"
                      disabled={busy || !prompt.trim() || !!active}
                      onClick={() =>
                        void action(() =>
                          launch({
                            parentId: head,
                            prompt,
                            stages: ["development", "review"],
                            reviseCandidate: { decisionNodeId: decision.id, candidateId: revise },
                          }),
                        )
                      }
                    >
                      仅修订所选实现
                    </button>
                  </label>
                )}
              </>
            )}
            <footer>
              {decision && record?.stage === "decision" && (
                <button
                  className="outline"
                  disabled={busy || !!active}
                  onClick={() =>
                    void action(async () => {
                      await api.resolveDecision(sessionId, {
                        decisionNodeId: decision.id,
                        action: "reject",
                      });
                      close();
                    })
                  }
                >
                  全部拒绝
                </button>
              )}
              <button
                className="primary"
                disabled={busy || !!active}
                onClick={() => {
                  setSource(head);
                  setForm(true);
                  setPrompt("");
                }}
              >
                新一轮独立实现
              </button>
            </footer>
          </>
        )}
      </div>
    </Dialog>
  );
  return (
    <>
      <button className="candidate-launch" title="比较独立候选、验证与盲审" onClick={() => show()}>
        <GitFork size={14} />
        <span>独立实现</span>
      </button>
      {modal &&
        createPortal(
          <div className="candidate-dialog">{modal}</div>,
          document.querySelector(".qh-app")!,
        )}
    </>
  );
}
