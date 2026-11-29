import { RichText } from "./MarkdownReply";
import { useEffect, useRef, useState } from "react";
import { ArrowLeftRight, Check, ChevronDown, ChevronRight, Link2, LoaderCircle } from "lucide-react";
import type { DiscussionChoice, DiscussionView, TurnAnchor } from "@qharness/shared";
import { Dialog } from "./Dialogs";
import { Diffs } from "./TurnContent";
import { historicalFile, useLiveTurn } from "./live-turn";
import type { StudioTurn } from "./model";

export function HistoricalAnchor({
  session,
  head,
  anchor,
  onUse,
  onLocate,
}: {
  session: string;
  head: string | null;
  anchor: TurnAnchor;
  onLocate?: (anchor: TurnAnchor) => void;
  onUse: (text: string) => void;
}) {
  const [open, setOpen] = useState(false),
    [file, setFile] = useState<{ content: string; blobHash: string }>(),
    [error, setError] = useState("");
  const [location, setLocation] = useState("");
  const line = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setFile(undefined);
    setError("");
    void historicalFile(session, anchor)
      .then((v) => {
        if (active) {
          if (v.blobHash !== anchor.blobHash) throw new Error("历史 blob 与选区不符。");
          setFile(v);
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [open, session, anchor.originNodeId, anchor.side, anchor.path, anchor.blobHash]);
  useEffect(() => {
    setLocation("");
    if (!file || !open || !head) return;
    let active = true;
    void historicalFile(session, { ...anchor, originNodeId: head, side: "new" })
      .then((current) => {
        if (!active) return;
        if (current.blobHash === file.blobHash) {
          setLocation("工作位置 · L" + anchor.startLine + "–" + anchor.endLine);
          return;
        }
        const original = file.content.split(/\r\n|\n|\r/).slice(anchor.startLine - 1, anchor.endLine);
        const lines = current.content.split(/\r\n|\n|\r/);
        const hits = lines.flatMap((_, i) =>
          original.every((s, j) => s === lines[i + j]) ? [i + 1] : [],
        );
        setLocation(
          hits.length === 1
            ? "工作位置 · L" + hits[0] + "–" + (hits[0]! + original.length - 1)
            : "工作位置无法唯一匹配，可在当前 diff 重新选择。",
        );
      })
      .catch(() => {
        if (active) setLocation("工作位置已无此文本文件，可在当前 diff 重新选择。");
      });
    return () => {
      active = false;
    };
  }, [file, open, head, session, anchor.path, anchor.startLine, anchor.endLine]);
  useEffect(() => {
    if (file) line.current?.scrollIntoView({ block: "center" });
  }, [file]);
  const lines = file?.content.split(/\r\n|\n|\r/);
  return (
    <>
      <button className="ref-link" onClick={() => setOpen(true)}>
        <Link2 size={13} />
        {anchor.path} · L{anchor.startLine}–{anchor.endLine} · {anchor.side === "old" ? "旧侧" : "新侧"}
      </button>
      {open && (
        <Dialog title="历史代码选区" close={() => setOpen(false)}>
          <div className="dialog-body">
            <strong>{anchor.path}</strong>
            <small>{anchor.blobHash}</small>
            {error ? (
              <p role="alert">{error}</p>
            ) : !lines ? (
              <LoaderCircle size={16} />
            ) : (
              <div className="anchor-source" tabIndex={0}>
                {lines.map((s, i) => (
                  <div
                    key={i}
                    ref={i + 1 === anchor.startLine ? line : undefined}
                    className={i + 1 >= anchor.startLine && i + 1 <= anchor.endLine ? "highlight" : ""}
                  >
                    <span>{i + 1}</span>
                    <code>{s}</code>
                  </div>
                ))}
              </div>
            )}
            {location && <p className="inline-status">{location}</p>}
            <footer>
              {onLocate && <button className="outline" onClick={() => {setOpen(false); onLocate(anchor);}}>定位到来源轮差异</button>}
              <button
                className="primary"
                disabled={!lines}
                onClick={() => {
                  onUse(lines!.slice(anchor.startLine - 1, anchor.endLine).join("\n"));
                  setOpen(false);
                }}
              >
                引用选区继续讨论
              </button>
            </footer>
          </div>
        </Dialog>
      )}
    </>
  );
}
type Live = ReturnType<typeof useLiveTurn>;
interface Props {
  node: StudioTurn;
  data: Live;
  editable: boolean;
  allowOverride: boolean;
  onChoose: (c: DiscussionChoice) => void;
  onSkip: () => void;
  onOverride: (c: DiscussionChoice) => void;
  override?: DiscussionChoice;
  onStop: () => void;
  onRetry: () => void;
  onDiscussAgain: (participants: DiscussionView["participants"]) => void;
  onAdjust: () => void;
  onApply: (action: "apply" | "discard" | "refresh") => void;
}
export function LiveTurnPanel({
  node,
  data,
  editable,
  allowOverride,
  onChoose,
  onSkip,
  onOverride,
  override,
  onStop,
  onRetry,
  onDiscussAgain,
  onApply,
  onAdjust,
}: Props) {
  const [showOriginal, setShowOriginal] = useState(false),
    [frozen, setFrozen] = useState(""),
    [error, setError] = useState("");
  const mode = node.contextManifest.turn?.mode;
  if (mode !== "discuss" && editable && (node.status === "failed" || node.status === "aborted"))
    return (
      <button className="outline" disabled={data.busy} onClick={onRetry}>
        核对现场并重试
      </button>
    );
  if (mode !== "discuss" && mode !== "edit_proposal") return null;
  if (data.error)
    return (
      <div role="alert">
        {data.error}{" "}
        <button className="quiet-link" onClick={data.reload}>
          重新读取
        </button>
      </div>
    );
  if (mode === "edit_proposal") {
    const op = data.proposal;
    if (!op) return null;
    return (
      <section className="proposal">
        <Diffs heading="拟议小改" nodeId={node.id} patches={op.diffs} anchor={null} />
        {op.conflicts.length > 0 && <p className="notice">需重新预览 · {op.conflicts.join("、")}</p>}
        {op.status === "preview" ? (
          <div className="proposal-actions">
            <button
              className="outline"
              disabled={!editable || data.busy}
              onClick={() => onApply("discard")}
            >
              放弃
            </button>
            <button className="outline" disabled={!editable || data.busy} onClick={onAdjust}>
              要求调整
            </button>
            <button
              className="primary"
              disabled={!editable || data.busy}
              onClick={() => onApply("apply")}
            >
              <Check size={14} />
              接受小改
            </button>
          </div>
        ) : (
          <div className="inline-status">
            {
              {
                applied: "已接受小改",
                applying: "正在应用",
                discarded: "已放弃小改",
                conflict: "预览已失效",
              }[op.status]
            }
          </div>
        )}
        {op.status === "conflict" && (
          <button
            className="outline"
            disabled={!editable || data.busy}
            onClick={() => onApply("refresh")}
          >
            重新定位并预览
          </button>
        )}
      </section>
    );
  }
  const d = data.discussion;
  if (!d)
    return (
      <div className="discussion-state">
        <LoaderCircle size={15} />
        正在读取讨论…
      </div>
    );
  const finished = d.phase === "ready";
  const failed = ["unknown", "stopped", "failed"].includes(d.phase);
  function onFrozen() {
    if (frozen) {
      setFrozen("");
      return;
    }
    void data
      .frozen()
      .then((f) => setFrozen(f.canonicalPrompt))
      .catch((e) => setError(e.message));
  }
  return (
    <section className="discuss-card" aria-label="双模型讨论结果">
      <div className="discuss-head">
        <span className="pair-symbol">
          <ArrowLeftRight size={16} />
        </span>
        <strong>双模型讨论</strong>
        <span className="muted">仅本轮</span>
      </div>
      <div className="discuss-steps">
        <span className={d.drafts ? "done" : ""}>独立作答</span>
        <ChevronRight size={12} />
        <span className={d.drafts ? "done" : ""}>交换初答</span>
        <ChevronRight size={12} />
        <span className={finished ? "done" : ""}>交叉复核</span>
      </div>
      <div className="answer-grid">
        {(["A", "B"] as const).map((s) => {
          const attempt = d.attempts.filter((a) => a.slot === s).at(-1);
          const status = attempt
            ? {
                running: "进行中",
                completed: "已完成",
                failed: "失败",
                unknown: "结果未知",
                stopped: "已停止",
              }[attempt.status]
            : "等待";
          return (
            <article key={s} className={"answer " + (d.choice?.includes(s) ? "accepted" : "")}>
              <span className={"model-letter side-" + s}>{s}</span>
              <small>
                {d.participants[s].modelId} · {d.participants[s].provider}
              </small>
              {finished ? (
                <RichText text={d.finals?.[s] ?? ""} />
              ) : (
                <p>
                  {attempt?.phase === "cross" ? "复核" : "初答"} · {status}
                  {attempt?.error ? " · " + attempt.error : ""}
                </p>
              )}
              {showOriginal && d.drafts && (
                <div className="original">
                  <strong>独立初答</strong>
                  <RichText text={d.drafts[s]} />
                </div>
              )}
            </article>
          );
        })}
      </div>
      <div className="discuss-steps">
        <button className="quiet-link" onClick={onFrozen}>
          {frozen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}共同输入
        </button>
        {d.drafts && (
          <button className="quiet-link" onClick={() => setShowOriginal(!showOriginal)}>
            {showOriginal ? <ChevronDown size={13} /> : <ChevronRight size={13} />}独立初答
          </button>
        )}
        {(finished || failed) && <button className="quiet-link" disabled={data.busy}
          title="在当前工作位置填入原问题，可补充材料后发送"
          onClick={() => onDiscussAgain(d.participants)}>用原问题新开讨论</button>}
      </div>
      {frozen && <pre className="merge-code frozen-input">{frozen}</pre>}
      {error && <p>{error}</p>}
      {finished ? (
        <div className="choice-bar">
          <strong>{d.choice ? "已采纳 " + d.choice + " · " + (d.choice === "A+B"
            ? [d.participants.A.modelId, d.participants.B.modelId].join("、")
            : d.participants[d.choice].modelId) : "采纳到后续对话"}</strong>
          {(["A", "B", "A+B"] as const).map((c) => (
            <button
              className={d.choice === c ? "chosen" : ""}
              key={c}
              aria-pressed={d.choice === c}
              title={c === "A+B" ? "将两份最终答复带入后续对话" : "采纳 " + d.participants[c].modelId + " 的最终答复"}
              disabled={!editable || data.busy}
              onClick={() => onChoose(c)}
            >
              {c}
            </button>
          ))}
          {editable && !d.choice && (
            <button disabled={data.busy} onClick={onSkip}>
              直接继续
            </button>
          )}
        </div>
      ) : failed ? (
        <div className="discussion-state">
          {" "}
          {d.phase === "unknown" ? "上次请求结果未知" : d.phase === "stopped" ? "已停止" : "执行失败"}
          <button className="quiet-link" title="沿用当时的共同输入和已完成的回答"
            disabled={!editable || data.busy} onClick={onRetry}>
            重试未完成步骤
          </button>
        </div>
      ) : (
        <div className="discussion-state">
          <LoaderCircle size={14} className="spin" />
          正在{d.phase === "cross" ? "交叉复核" : "独立作答"}
          <button className="quiet-link" onClick={onStop}>
            停止
          </button>
        </div>
      )}
      {finished && allowOverride && (
        <label className="branch-selection">
          新分支继承{" "}
          <select
            value={override === undefined ? "default" : (override ?? "none")}
            onChange={(e) =>
              onOverride(
                e.target.value === "none"
                  ? null
                  : e.target.value === "default"
                    ? d.choice
                    : (e.target.value as DiscussionChoice),
              )
            }
          >
            <option value="default">原选择</option>
            <option value="none">仅继承问题</option>
            {["A", "B", "A+B"].map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
      )}
    </section>
  );
}


export function PriorTurnPanel({node,session,onDiscussAgain}:{node:StudioTurn;session:string;onDiscussAgain:Props["onDiscussAgain"]}) {
  const data=useLiveTurn(session,node,0);
  const idle=()=>{};
  return <LiveTurnPanel node={node} data={data} editable={false} allowOverride={false}
    onChoose={idle} onSkip={idle} onOverride={idle} onRetry={idle} onStop={idle} onApply={idle} onAdjust={idle} onDiscussAgain={onDiscussAgain}/>;
}
