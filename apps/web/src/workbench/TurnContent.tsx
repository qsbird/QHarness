import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeftRight,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  FileCode2,
  GitCompareArrows,
  LoaderCircle,
  MessageSquareCode,
  ScanLine,
} from "lucide-react";
import type { FileDiffEntry } from "@qharness/shared";
import { answersFor, parsePatch, rangeFrom, type Anchor, type Choice, type Discussion } from "./model";

import { RichText } from "./MarkdownReply";

function Syntax({ line }: { line: string }) {
  const parts = line.split(
    /(\/\/.*|#\s*\w+|<\w+>|"(?:[^"\\]|\\.)*"|\b(?:if|return|else|int|class|enum|const|bool|void|std|nullopt|numeric_limits|optional|checked_div|min)\b|\b\d+\b)/g,
  );
  return (
    <>
      {parts.map((v, i) => {
        if (i % 2 === 0) return v;
        const tone = v.startsWith("//")
          ? "comment"
          : /^(#|if$|return$|else$|class$|enum$|const$)/.test(v)
            ? "key"
            : /^(?:\d|["<])/.test(v)
              ? "literal"
              : /^(int|bool|void|std|numeric_limits|optional)$/.test(v)
                ? "type"
                : "name";
        return (
          <span className={"syn-" + tone} key={i}>
            {v}
          </span>
        );
      })}
    </>
  );
}

interface DiffProps {
  nodeId: string;
  patches: FileDiffEntry[];
  anchor: Anchor | null;
  onPick?: (anchor: Anchor) => void;
  onReview?: () => void;
  onWriteback?: () => void;
  locationAnchor?: Anchor | null;
  heading?: string;
  discussions?: { id: string; anchor: Anchor }[];
  onInspect?: (id: string) => void;
}
export function Diffs({
  nodeId,
  patches,
  anchor,
  onPick,
  onReview,
  onWriteback,
  locationAnchor,
  discussions = [],
  onInspect,
  heading = "本轮改动",
}: DiffProps) {
  const [closed, setClosed] = useState<string[]>([]);
  const root = useRef<HTMLElement>(null);
  const located = useRef<HTMLButtonElement & HTMLDivElement>(null);
  const [file, setFile] = useState("");
  useEffect(() => {
    if (!locationAnchor || !patches.some(p => p.path === locationAnchor.path)) return;
    setClosed(prev => prev.includes(locationAnchor.path) ? prev.filter(p => p !== locationAnchor.path) : prev);
    const frame = requestAnimationFrame(() => located.current?.scrollIntoView({block:"center"}));
    return () => cancelAnimationFrame(frame);
  }, [locationAnchor, patches]);
  function goToFile(path: string) {
    setFile(path);
    setClosed(prev => prev.filter(p => p !== path));
    const target = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-diff-path]") ?? []).find(el => el.dataset.diffPath === path);
    target?.scrollIntoView({block:"start"});
    target?.querySelector("button")?.focus({preventScroll:true});
  }
  const Row = onPick ? "button" : "div";
  if (!patches.length)
    return (
      <div className="empty-diff">
        <GitCompareArrows size={19} />
        这一轮没有文件改动
        {onWriteback && <button className="quiet-link" onClick={onWriteback}>预览写回工程</button>}
      </div>
    );
  return (
    <section ref={root} className="diff-section" aria-label={heading}>
      <div className="section-caption">
        <div>
          <GitCompareArrows size={16} />
          <strong>{heading}</strong>
          <small>{patches.length} 个文件</small>
        </div>
        {onReview && (
          <button className="quiet-link" onClick={onReview}>
            <MessageSquareCode size={14} />
            评审本轮
          </button>
        )}
      </div>
      {(patches.length > 1 || onWriteback) && <div className="diff-navigation">
        {patches.length > 1 && <select aria-label="定位变更文件" value={file} onChange={e => goToFile(e.target.value)}>
          <option disabled value="">定位文件…</option>
          {patches.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
        </select>}
        {onWriteback && <button className="quiet-link" onClick={onWriteback}>预览写回工程</button>}
      </div>}
      {patches.map((file) => {
        const folded = closed.includes(file.path),
          rows = parsePatch(file.patch);
        const name = file.path.split("/").pop(),
          folder = file.path.slice(0, file.path.length - (name?.length ?? 0));
        return (
          <article className="diff-file" key={file.path} data-diff-path={file.path}>
            <button
              className="file-heading"
              aria-expanded={!folded}
              onClick={() =>
                setClosed((prev) =>
                  folded ? prev.filter((p) => p !== file.path) : [...prev, file.path],
                )
              }
            >
              <FileCode2 size={15} />
              <span className="file-name">
                <span>{folder}</span>
                {name}
              </span>
              <span className="diff-counts">
                <b>+{file.additions}</b>
                <i>−{file.deletions}</i>
              </span>
              {folded ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
            </button>
            {!folded && (
              <div className="editor-scroll">
                {file.binary ? (
                  <p className="binary">二进制文件</p>
                ) : (
                  <div className="editor-lines">
                    {rows.map((r, i) => {
                      const num = anchor?.side === "old" ? r.old : r.next;
                      const selected =
                        anchor?.nodeId === nodeId &&
                        anchor.path === file.path &&
                        num !== undefined &&
                        num >= anchor.start &&
                        num <= anchor.end;
                      const line = locationAnchor?.side === "old" ? r.old : r.next;
                      const atLocation = locationAnchor?.path === file.path && line !== undefined &&
                        line >= locationAnchor.start && line <= locationAnchor.end;
                      const related = discussions.filter(
                        ({ anchor: a }) =>
                          a.path === file.path && a.start === (a.side === "old" ? r.old : r.next),
                      );
                      return (
                        <Fragment key={i}>
                          {i > 0 && rows[i - 1]?.hunk !== r.hunk && <div className="hunk-gap">···</div>}
                          <Row
                            ref={atLocation && line === locationAnchor?.start ? located : undefined}
                            className={
                              "code-row " +
                              (r.kind === "+" ? "added" : r.kind === "-" ? "removed" : "context") +
                              (selected || atLocation ? " picked" : "")
                            }
                            title={onPick ? "点击选择这一行，Shift 点击选择行段" : undefined}
                            aria-label={
                              (r.kind === "-" ? "旧" : "新") + "行 " + (r.next ?? r.old) + " " + r.text
                            }
                            onClick={(e) =>
                              onPick?.(rangeFrom(rows, anchor, nodeId, file.path, i, e.shiftKey))
                            }
                          >
                            <span className="line-num">{r.next ?? r.old}</span>
                            <span className="diff-sign">{r.kind}</span>
                            <code>
                              <Syntax line={r.text} />
                            </code>
                          </Row>
                          {related.length > 0 && (
                            <details className="code-discussions">
                              <summary>{related.length} 条选区讨论</summary>
                              {related.map((item, index) => (
                                <button
                                  key={item.id}
                                  className="quiet-link"
                                  onClick={() => onInspect?.(item.id)}
                                >
                                  讨论 {index + 1} · L{item.anchor.start}–{item.anchor.end}
                                </button>
                              ))}
                            </details>
                          )}
                        </Fragment>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}

interface DiscussProps {
  discussion: Discussion;
  onChoose: (c: Choice) => void;
  onStop: () => void;
  onRetry: () => void;
  editable: boolean;
  onSkip: () => void;
}
export function DiscussCard({
  discussion: d,
  onChoose,
  onStop,
  onRetry,
  editable,
  onSkip,
}: DiscussProps) {
  const [showOriginal, setShowOriginal] = useState(false);
  const answers = answersFor(d);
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
        {["独立回答", "交换初答", "交叉比对"].map((step, i) => {
          const completed = d.phase === "ready" || (d.phase === "cross" && i < 2);
          return (
            <span key={step} className={completed ? "done" : ""}>
              {completed ? <Check size={12} /> : <i />}
              {step}
              {i < 2 && <ChevronRight size={12} />}
            </span>
          );
        })}
      </div>
      {d.phase === "stopped" ? (
        <div className="discussion-state">
          讨论已停止
          <button className="text-button" disabled={!editable} onClick={onRetry}>
            重新讨论
          </button>
        </div>
      ) : d.phase !== "ready" ? (
        <div className="discussion-state">
          <LoaderCircle className="spin" size={15} />
          {d.phase === "draft" ? "两个模型正在独立回答…" : "正在分别比对对方的初答…"}
          <button className="text-button" onClick={onStop}>
            停止
          </button>
        </div>
      ) : (
        <>
          <div className="answer-grid">
            {(["A", "B"] as const).map((s) => (
              <article key={s} className={"answer " + (d.choice?.includes(s) ? "accepted" : "")}>
                <span className={"model-letter side-" + s}>{s}</span>
                <small>演示答复 {s}</small>
                <h4>{answers[s].title}</h4>
                <RichText text={answers[s].answer} />
                <p className="model-note">
                  <ArrowLeftRight size={12} />
                  {answers[s].note}
                </p>
                {showOriginal && (
                  <div className="original">
                    <strong>独立初答</strong>
                    <RichText text={answers[s].first} />
                  </div>
                )}
              </article>
            ))}
          </div>
          <button
            className="quiet-link originals"
            aria-expanded={showOriginal}
            onClick={() => setShowOriginal(!showOriginal)}
          >
            {showOriginal ? <ChevronDown size={14} /> : <ChevronRight size={14} />}独立初答
          </button>
          <div className="choice-bar">
            <strong>{d.choice ? "已采纳 " + d.choice : "采纳到后续对话"}</strong>
            {(["A", "B", "A+B"] as const).map((c) => (
              <button
                className={d.choice === c ? "chosen" : ""}
                key={c}
                aria-pressed={d.choice === c}
                disabled={!editable}
                onClick={() => onChoose(c)}
              >
                {d.choice === c && <Check size={12} />}
                <span>{c}</span>
              </button>
            ))}
            {editable && !d.choice && <button onClick={onSkip}>直接继续</button>}
          </div>
        </>
      )}
    </section>
  );
}

export const presetIcons: Record<string, ReactNode> = {
  feature: <Code2 size={18} />,
  explore: <Braces size={18} />,
  bug: <ScanLine size={18} />,
};
