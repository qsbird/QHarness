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
import { Diffs, DiscussCard } from "./TurnContent";
import { RichText } from "./MarkdownReply";
import type { TurnAnchor } from "@qharness/shared";
import type { ReactNode } from "react";
import { HistoricalAnchor } from "./LiveTurnPanel";
import { TurnMaterials } from "./TurnMaterials";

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
  livePanel?: ReactNode;
  onAnchor: (a: Anchor) => void;
  onInspect: (id: string) => void;
  onReview: () => void;
  onWriteback?: () => void;
  locationAnchor?: Anchor | null;
  onLocateAnchor?: (anchor: Anchor) => void;
  onChoose: (c: Choice) => void;
  onSkip: () => void;
  onPhase: (phase: "draft" | "stopped") => void;
  onAdjust: () => void;
  onProposal: (action: "applied" | "discarded") => void;
}
export function ConversationTurn({
  task,
  turn: n,
  anchor,
  changesOnly,
  livePanel,
  onAnchor,
  onInspect,
  onReview,
  onWriteback, locationAnchor, onLocateAnchor,
  onChoose,
  onSkip,
  onPhase,
  onProposal,
  onAdjust,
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
  const locate = (a: TurnAnchor) => onLocateAnchor?.({nodeId:a.originNodeId, path:a.path, side:a.side, start:a.startLine, end:a.endLine, text:""});
  const diff = (
    <Diffs
      nodeId={n.id}
      patches={patches}
      anchor={anchor}
      discussions={task.turns
        .filter((t) => t.anchor?.nodeId === n.id)
        .map((t) => ({ id: t.id, anchor: t.anchor! }))}
      locationAnchor={locationAnchor}
      onWriteback={onWriteback}
      onInspect={onInspect}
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
        <TurnMaterials meta={n.contextManifest.turn}/>
      </div>
      <div className="assistant-turn">
        <div className="speaker assistant-speaker">
          <Mark small />
          <strong>QHarness</strong>
          <span className="speaker-model">
            {n.discussion || n.contextManifest.turn?.mode === "discuss"
              ? "本轮双模型讨论"
              : (n.agentName?.startsWith("示例模型") ? "本地演示" : n.agentName ?? "工程默认模型")}
          </span>
        </div>
        {n.contextManifest.turn?.anchor && (
          <HistoricalAnchor
            session={task.id}
            head={task.head}
            anchor={n.contextManifest.turn.anchor}
            onLocate={onLocateAnchor && locate}
            onUse={(text) => {
              const a = n.contextManifest.turn!.anchor!;
              onAnchor({
                nodeId: a.originNodeId,
                path: a.path,
                side: a.side,
                start: a.startLine,
                end: a.endLine,
                text,
              });
            }}
          />
        )}
        {n.anchor && !n.contextManifest.turn?.anchor && (
          <button className="ref-link" onClick={() => onLocateAnchor ? onLocateAnchor(n.anchor!) : onInspect(n.anchor!.nodeId)}>
            <Link2 size={13} />
            {anchorName(n.anchor)}
            <ArrowUpRight size={12} />
          </button>
        )}
        {n.body && (
          <div className="reply-text"><RichText text={n.body} /></div>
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
            onSkip={onSkip}
            onStop={() => onPhase("stopped")}
            onRetry={() => onPhase("draft")}
            editable={editable}
          />
        )}
        {livePanel}
        {n.contextManifest.turn?.findings?.map((finding, i) => (
          <div className="preset-detail" key={i}>
            <p>{finding.reason}</p>
            <HistoricalAnchor
              session={task.id}
              head={task.head}
              anchor={finding.anchor}
              onLocate={onLocateAnchor && locate}
              onUse={(text) =>
                onAnchor({
                  nodeId: finding.anchor.originNodeId,
                  path: finding.anchor.path,
                  side: finding.anchor.side,
                  start: finding.anchor.startLine,
                  end: finding.anchor.endLine,
                  text,
                })
              }
            />
          </div>
        ))}
        {n.contextManifest.turn?.resultRefs.map((ref) => (
          <button
            key={ref.originNodeId}
            className="ref-link"
            onClick={() => onInspect(ref.originNodeId)}
          >
            <Link2 size={12} />第 {numberOf(task.turns, ref.originNodeId)} 轮 ·{" "}
            {ref.choice ? "沿用 " + ref.choice : "仅继承问题"}
            <ArrowUpRight size={12} />
          </button>
        ))}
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
              <button className="outline" disabled={!editable} onClick={onAdjust}>
                要求调整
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
