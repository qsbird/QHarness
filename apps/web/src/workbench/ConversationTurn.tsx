import { ArrowUpRight, Check, ChevronRight, FolderGit2, GitMerge, Link2, Undo2 } from "lucide-react";
import {
  anchorName,
  numberOf,
  patchFor,
  sourceAt,
  type Anchor,
  type Choice,
  type StudioTurn,
  type Task,
} from "./model";
import { Diffs, DiscussCard, RichText } from "./TurnContent";

export function Mark({ small = false }: { small?: boolean }) {
  return (
    <span className={"brand-mark" + (small ? " small" : "")} aria-hidden="true">
      <svg width="23" height="23" viewBox="0 0 24 24" fill="none">
        <path
          d="M16.7 15.4a6.65 6.65 0 1 1 1-6.7"
          stroke="currentColor"
          strokeWidth="2.65"
          strokeLinecap="round"
        />
        <path
          d="m13.1 13 5.8 5.8m-4.5-.1 4.5.1-.1-4.6"
          stroke="currentColor"
          strokeWidth="2.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}
interface Props {
  task: Task;
  turn: StudioTurn;
  anchor: Anchor | null;
  changesOnly: boolean;
  onAnchor: (a: Anchor) => void;
  onInspect: (id: string) => void;
  onReview: () => void;
  onChoose: (c: Choice) => void;
  onPhase: (phase: "draft" | "stopped") => void;
  onProposal: (action: "applied" | "discarded") => void;
}
export function ConversationTurn({
  task,
  turn: n,
  anchor,
  changesOnly,
  onAnchor,
  onInspect,
  onReview,
  onChoose,
  onPhase,
  onProposal,
}: Props) {
  const patches = n.patches ?? [],
    editable =
      task.head === n.id &&
      !task.turns.some((c) => c.parentId === n.id || c.secondaryParentIds?.includes(n.id));
  const time = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(n.createdAt);
  const diff = (
    <Diffs
      nodeId={n.id}
      patches={patches}
      anchor={anchor}
      onPick={onAnchor}
      onReview={patches.length ? onReview : undefined}
    />
  );
  if (changesOnly) return diff;
  if (n.kind === "checkpoint")
    return (
      <div className="baseline">
        <FolderGit2 size={22} />
        <h2>工程基线已建立</h2>
        <p>{task.preset.guide || "从这里发送第一条消息，后续轮次的改动都可以与这一版比较。"}</p>
      </div>
    );
  return (
    <article className="turn" aria-label={"第 " + numberOf(task.turns, n.id) + " 轮对话"}>
      <div className="user-turn">
        <div className="speaker user-speaker">
          <span>你</span>
          <time>{time}</time>
        </div>
        <div className="user-bubble">{n.userPrompt}</div>
      </div>
      <div className="assistant-turn">
        <div className="speaker assistant-speaker">
          <Mark small />
          <strong>QHarness</strong>
          <span className="speaker-model">
            {n.discussion ? "模型 A + B" : (n.agentName?.replace(/^示例/, "") ?? "工程默认模型")}
          </span>
        </div>
        {n.anchor && (
          <button className="ref-link" onClick={() => onInspect(n.anchor!.nodeId)}>
            <Link2 size={13} />
            {anchorName(n.anchor)}
            <ArrowUpRight size={12} />
          </button>
        )}
        {n.body && (
          <p className="reply-text">
            <RichText text={n.body} />
          </p>
        )}
        {(n.status === "failed" || n.status === "aborted") && (
          <div className="turn-state">
            {n.status === "failed" ? "执行失败" : "已停止"}
            {n.errorMessage && n.errorMessage !== n.body ? " · " + n.errorMessage : ""}
          </div>
        )}
        {n.discussion && (
          <DiscussCard
            discussion={n.discussion}
            onChoose={onChoose}
            onStop={() => onPhase("stopped")}
            onRetry={() => onPhase("draft")}
            editable={editable}
          />
        )}
        {patches.length > 0 && diff}
        {n.proposal?.status === "pending" && (
          <div className="proposal">
            <Diffs
              nodeId={n.id}
              patches={patchFor(sourceAt(task, n.parentId), n.proposal.lines)}
              anchor={null}
              heading="拟议小改"
            />
            <div className="proposal-actions">
              <button className="outline" disabled={!editable} onClick={() => onProposal("discarded")}>
                <Undo2 size={13} />
                放弃
              </button>
              <button className="primary" disabled={!editable} onClick={() => onProposal("applied")}>
                <Check size={14} />
                接受小改
              </button>
            </div>
          </div>
        )}
        {n.proposal && n.proposal.status !== "pending" && (
          <div className="inline-status">
            <Check size={13} />
            {n.proposal.status === "applied" ? "已接受小改" : "已放弃小改"}
          </div>
        )}
        {n.secondaryParentIds?.map((id) => (
          <button className="source-link" key={id} onClick={() => onInspect(id)}>
            <GitMerge size={14} />
            来源<span>第 {numberOf(task.turns, id)} 轮</span>
            {task.turns.find((t) => t.id === id)?.title}
            <ChevronRight size={12} />
          </button>
        ))}
        {n.inherited && !n.secondaryParentIds?.includes(n.inherited.nodeId) && (
          <button
            className="ref-link"
            title={n.inherited.text}
            onClick={() => onInspect(n.inherited!.nodeId)}
          >
            <Link2 size={12} />
            沿用第 {numberOf(task.turns, n.inherited.nodeId)} 轮采纳的 {n.inherited.choice}
            <ArrowUpRight size={12} />
          </button>
        )}
      </div>
    </article>
  );
}
