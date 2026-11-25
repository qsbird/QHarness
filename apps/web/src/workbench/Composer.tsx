import { useRef, type RefObject } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  Cpu,
  GitBranch,
  GitFork,
  Link2,
  MessageSquare,
  PencilLine,
  Split,
  Square,
  X,
} from "lucide-react";
import { anchorName, numberOf, type Anchor, type Task } from "./model";

export interface Draft {
  adjusting?:boolean;
  revisesProposalId?:string;
  text: string;
  dual: boolean;
  mode: "chat" | "edit";
  model: "A" | "B";
  anchor: Anchor | null;
  branch?: string;
  agentId?: string;
  agentAId?: string;
  agentBId?: string;
  skipChoice?: boolean;
  overrideChoice?: import("@qharness/shared").DiscussionChoice;
}
export function freshDraft(): Draft {
  return { text: "", dual: false, mode: "chat", model: "A", anchor: null };
}
interface Props {
  draft: Draft;
  task: Task;
  selected: string | null;
  isPreview: boolean;
  blocked: string;
  field: RefObject<HTMLTextAreaElement | null>;
  update: (values: Partial<Draft>) => void;
  send: () => void;
  onReturn: () => void;
  onCheckout: () => void;
  live?: { agents: { id: string; name: string;provider:string;modelId:string }[]; running: boolean; stop: () => void };
}
export function modelPair(draft:Draft,agents:NonNullable<Props["live"]>["agents"]) {
  const available=agents.filter(a=>a.provider!=="agy-acp");
  const a=available.find(a=>a.id===draft.agentAId)??available[0];
  const b=available.find(b=>b.id===draft.agentBId && b.id!==a?.id)
    ??available.find(b=>b.id!==a?.id && (b.provider!==a?.provider || b.modelId!==a?.modelId))
    ??available.find(b=>b.id!==a?.id);
  return {agentAId:a?.id??"",agentBId:b?.id??"",available};
}
export function Composer({
  draft,
  task,
  selected,
  isPreview,
  blocked,
  field,
  update,
  send,
  onReturn,
  onCheckout,
  live,
}: Props) {
  const composing = useRef(false);
  const current = task.turns.find((n) => n.id === selected);
  if (isPreview)
    return (
      <section className="composer-dock">
        <div className="preview-bar">
          <GitFork size={18} />
          <span>
            <strong>正在预览第 {numberOf(task.turns, selected!)} 轮</strong>
            <small>工作位置在第 {numberOf(task.turns, task.head!)} 轮</small>
          </span>
          <button className="outline" onClick={onReturn}>
            <ArrowLeft size={14} />
            返回当前
          </button>
          <button className="primary" onClick={onCheckout}>
            从这里继续
            <ArrowRight size={14} />
          </button>
        </div>
      </section>
    );
  const slash = draft.text.trim() === "/";
  const pair = modelPair(draft,live?.agents??[]);
  const enableDual = () => {
    update({ dual: !draft.dual, mode: "chat" });
    field.current?.focus();
  };
  return (
    <section className="composer-dock">
      <div className={"compose-box" + (draft.dual ? " dual-on" : "")}>
        {draft.anchor && (
          <div className="anchor-controls">
            <span className="anchor-chip">
              <Link2 size={12} />
              {anchorName(draft.anchor)}
              <button aria-label="移除选区" onClick={() => update({ anchor: null, mode: "chat" })}>
                <X size={12} />
              </button>
            </span>
            <button
              className={draft.mode === "chat" ? "active" : ""}
              aria-pressed={draft.mode === "chat"}
              onClick={() => update({ mode: "chat" })}
            >
              <MessageSquare size={12} />
              追问
            </button>
            {(
              <button
                className={draft.mode === "edit" ? "active" : ""}
                aria-pressed={draft.mode === "edit"}
                onClick={() => update({ mode: "edit", dual: false })}
              >
                <PencilLine size={12} />
                小改
              </button>
            )}
          </div>
        )}
        {draft.branch && (
          <div className="anchor-controls">
            <span className="anchor-chip">
              <GitFork size={12} />
              {draft.branch}
              <button aria-label="取消新分支" onClick={() => update({ branch: undefined })}>
                <X size={12} />
              </button>
            </span>
          </div>
        )}
        {slash && (
          <button
            className="slash-option"
            onClick={() => {
              update({ dual: true, text: "", mode: "chat" });
              field.current?.focus();
            }}
          >
            <Split size={15} />
            <strong>/discuss</strong> 开启本轮双模型讨论
          </button>
        )}
        {draft.dual && live && <div className="anchor-controls">
          {(["A","B"] as const).map(slot=><label key={slot}>{slot} <select aria-label={"讨论模型 "+slot}
            value={slot==="A"?pair.agentAId:pair.agentBId} onChange={e=>update(slot==="A"?{agentAId:e.target.value}:{agentBId:e.target.value})}>
            {pair.available.filter(a=>slot==="A"||a.id!==pair.agentAId).map(a=><option key={a.id} value={a.id}>{a.name} · {a.modelId}</option>)}
          </select></label>)}
          {!pair.agentBId && <span>请在「工程与模型」配置两个支持无工具调用的连接。</span>}
        </div>}
        <textarea
          ref={field}
          aria-label="对话输入框"
          rows={2}
          value={draft.text}
          placeholder={
            blocked ||
            (draft.mode === "edit"
              ? "描述对所选代码的小改，例如：给这段判断加一句注释…"
              : draft.dual
                ? "给两个模型同一个问题…"
                : draft.anchor
                  ? "针对这段代码继续讨论…"
                  : live
                    ? "向工程中的模型发送消息…"
                    : "继续对话，或输入 / 查看命令…")
          }
          disabled={!!blocked}
          onChange={(e) => update({ text: e.target.value })}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              (e.ctrlKey || e.metaKey) &&
              !e.nativeEvent.isComposing &&
              !composing.current &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="compose-toolbar">
          <span className="compose-branch" title="下一轮的发送分支">
            <GitBranch size={14} />
            {draft.branch || current?.branchName || "main"}
          </span>
          {live && !draft.dual ? (
            <label className="model-picker">
              <Cpu size={14} />
              <span>{live.agents.find((a) => a.id === draft.agentId)?.name ?? "工程默认模型"}</span>
              <ChevronDown size={12} />
              <select
                aria-label="回复模型"
                value={draft.agentId ?? ""}
                onChange={(e) => update({ agentId: e.target.value || undefined })}
              >
                <option value="">工程默认模型</option>
                {live.agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            !draft.dual && (
              <label className="model-picker">
                <Cpu size={14} />
                <span>模型 {draft.model}</span>
                <ChevronDown size={12} />
                <select
                  aria-label="回复模型"
                  value={draft.model}
                  onChange={(e) => update({ model: e.target.value as "A" | "B" })}
                >
                  <option value="A">模型 A</option>
                  <option value="B">模型 B</option>
                </select>
              </label>
            )
          )}
          <span className="toolbar-space" />
          {(
            <button
              className="dual-switch"
              role="switch"
              aria-checked={draft.dual}
              aria-label="本轮双模型讨论"
              title="/discuss · 仅对下一次发送生效"
              onClick={enableDual}
              disabled={!!blocked}
            >
              <Split size={14} />
              <span>本轮双模型</span>
              <i className="switch-track">
                <b>{draft.dual && <Check size={7} />}</b>
              </i>
            </button>
          )}
          {live?.running ? (
            <button className="send-button" aria-label="停止生成" title="停止生成" onClick={live.stop}>
              <Square size={13} />
            </button>
          ) : (
            <button
              className="send-button"
              aria-label="发送消息"
              title="发送 · Ctrl + Enter"
              disabled={!!blocked || !draft.text.trim()}
              onClick={send}
            >
              <ArrowUp size={18} strokeWidth={2.3} />
            </button>
          )}
        </div>
      </div>
      <div className="compose-hint">
        <span>{live ? "已连接工程服务" : "示例模型在本机演示"}</span>
        <span>
          <kbd>Ctrl</kbd> + <kbd>Enter</kbd> 发送
        </span>
      </div>
    </section>
  );
}
