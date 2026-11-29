import { useRef, useState, type RefObject } from "react";
import { isCodexReasoningEffort, type AgentProfile, type CodexModelOption, type CodexReasoningEffort, type TurnReference } from "@qharness/shared";
import { TurnReferences } from "./TurnReferences";
import { DocumentImports } from "./DocumentImports";
import { documentKey, documentPaths, pendingDocumentPaths } from "./document-paths";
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
  anchor: Anchor | null;
  branch?: string;
  agentId?: string;
  readOnly?: boolean;
  references?: TurnReference[];
  pathsAsText?: string[];
  reasoningEffort?: CodexReasoningEffort;
  agentAId?: string;
  agentBId?: string;
  skipChoice?: boolean;
  overrideChoice?: import("@qharness/shared").DiscussionChoice;
}
export function freshDraft(): Draft {
  return { text: "", dual: false, mode: "chat", anchor: null };
}
interface Props {
  draft: Draft;
  task: Task;
  selected: string | null;
  isPreview: boolean;
  blocked: string;
  field: RefObject<HTMLTextAreaElement | null>;
  update: (values: Partial<Draft>) => void;
  onDocuments: (refs: TurnReference[]) => void;
  send: () => void;
  onReturn: () => void;
  onCheckout: () => void;
  onSettings: () => void;
  onEnterDevelopment: () => void;
  onCommand: (command: ComposerCommand) => void;
  live?: { projectId: string; defaultModel: string; defaultReady: boolean; agents: AgentProfile[]; codexModels: CodexModelOption[];
    modelStatus:"loading"|"ready"|"failed"; savingModel:boolean; running: boolean; canSteer:boolean; steering:boolean; steer:()=>void; stop: () => void };
}
const commands = [
  {id:"model", title:"选择回复模型"}, {id:"discuss", title:"开启本轮双模型讨论"},
  {id:"diff", title:"查看本轮变更"}, {id:"review", title:"评审本轮改动"}, {id:"fork", title:"从当前轮开分支"},
] as const;
export type ComposerCommand = typeof commands[number]["id"];
export function codexEffortsFor(agent: AgentProfile | undefined, catalog: CodexModelOption[]) {
  if (agent?.provider !== "openai-codex" || !agent.thinkingEnabled) return [];
  return catalog.find(model => model.id === agent.modelId)?.reasoningEfforts ?? [];
}
function connectionLabel(connection: { modelId: string; name: string }) {
  return connection.name && connection.name !== connection.modelId
    ? connection.modelId + " · " + connection.name
    : connection.modelId;
}
export function modelPair(draft:Draft,agents:NonNullable<Props["live"]>["agents"]) {
  const available=agents.filter(a=>a.provider!=="agy-acp");
  const a=available.find(a=>a.id===draft.agentAId)??available[0];
  const second = available.filter(b => a && (b.provider !== a.provider || b.modelId !== a.modelId ||
    b.baseUrl.replace(/\/+$/, "") !== a.baseUrl.replace(/\/+$/, "")));
  const b = second.find(b => b.id === draft.agentBId) ?? second[0];
  return {agentAId:a?.id??"",agentBId:b?.id??"",available,second};
}
export function Composer({
  draft,
  task,
  selected,
  isPreview,
  blocked,
  field,
  update,
  onDocuments,
  send,
  onReturn,
  onCheckout,
  live,
  onSettings,
  onEnterDevelopment,
  onCommand,
}: Props) {
  const composing = useRef(false);
  const [cursor, setCursor] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [importing, setImporting] = useState(false);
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
  const query = draft.text.trim().toLowerCase();
  const discussion = draft.dual || /^\/discuss(?:\s+|$)/i.test(query);
  const pending = live ? pendingDocumentPaths(draft.text, draft.references, draft.pathsAsText) : [];
  const paths = documentPaths(draft.text).map(documentKey);
  const pathsAsText = (draft.pathsAsText ?? []).filter(path => paths.includes(documentKey(path)));
  const showCommands = !dismissed && /^\/[^\s/]*$/.test(query) && !live?.running;
  const matches = showCommands ? commands.filter(c => (c.id.startsWith(query.slice(1)) || c.title.includes(query.slice(1)))
    && (c.id !== "review" || !!current?.patches?.length) && (c.id !== "fork" || !!current)) : [];
  const activeCommand = Math.min(cursor, Math.max(matches.length - 1, 0));
  function executeCommand(id: ComposerCommand) {
    setCursor(0);
    setDismissed(false);
    onCommand(id);
  }
  function submit() {
    if (importing || pending.length) return;
    const exact = matches.find(c => "/" + c.id === query);
    if (exact) executeCommand(exact.id);
    else send();
  }
  const pair = modelPair(draft,live?.agents??[]);
  const reply = live?.agents.find(a => a.id === draft.agentId);
  const unsupportedRead = !discussion && reply?.provider === "agy-acp" && (draft.readOnly || draft.anchor);
  const efforts = codexEffortsFor(reply, live?.codexModels ?? []);
  const chosenEffort = draft.reasoningEffort && efforts.includes(draft.reasoningEffort) ? draft.reasoningEffort : "";
  const defaultLabel = live ? live.defaultModel + "（默认）" : "";
  const missingPair = !!live && discussion && !pair.agentBId && query !== "/discuss";
  const enableDual = () => {
    update({dual:!discussion, mode:"chat", ...(discussion && /^\/discuss(?:\s|$)/i.test(draft.text.trimStart())
      ? {text:draft.text.trimStart().replace(/^\/discuss\s*/i, "")} : {})});
    field.current?.focus();
  };
  return (
    <section className="composer-dock">
      <div className={"compose-box" + (discussion ? " dual-on" : "")}>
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
        {showCommands && <div className="command-list" aria-label="对话命令">
          {matches.map((c,i) => <button type="button" key={c.id} className={"slash-option"+(i===activeCommand?" active":"")}
            onClick={() => executeCommand(c.id)}><strong>/{c.id}</strong>{c.title}</button>)}
          {!matches.length && <small>没有匹配的命令</small>}
        </div>}
        {discussion && (
          <div className="discussion-models">
            <small>{live ? "同一条消息发给两个模型，双方各自作答后交换复核。" : "双模型流程演示 · 使用两份预置答复"}</small>
            {live && <div className="discussion-pair">{(["A", "B"] as const).map(slot => {
              const options = slot === "A" ? pair.available : pair.second;
              return <label key={slot}>模型 {slot}
                <select aria-label={"讨论模型 " + slot} value={slot === "A" ? pair.agentAId : pair.agentBId}
                  disabled={!options.length}
                  onChange={e => update(slot === "A" ? {agentAId:e.target.value} : {agentBId:e.target.value})}>
                  {!options.length && <option value="">待配置</option>}
                  {options.map(a => <option key={a.id} value={a.id}>{connectionLabel(a)}</option>)}
                </select>
              </label>;
            })}</div>}
            {missingPair && <button className="quiet-link" onClick={onSettings}>配置另一个可用于讨论的模型</button>}
          </div>
        )}
        {live && <TurnReferences sessionId={task.id} projectId={live.projectId} nodeId={selected}
          text={draft.text} references={draft.references ?? []}
          onChange={(references,text)=>update({references,...(text===undefined?{}:{text})})}>
          <DocumentImports sessionId={task.id} pending={pending} pathsAsText={pathsAsText}
            importing={importing} onBusy={setImporting} onImported={onDocuments}
            onPathsAsText={pathsAsText => update({pathsAsText})}/>
        </TurnReferences>}
        <textarea
          ref={field}
          aria-label="对话输入框"
          rows={2}
          value={draft.text}
          placeholder={
            (live?.running ? "可以先写下一轮草稿…" : blocked) ||
            (draft.mode === "edit"
              ? "描述对所选代码的小改，例如：给这段判断加一句注释…"
              : discussion
                ? "给两个模型同一个问题…"
                : draft.anchor
                  ? "针对这段代码继续讨论…"
                  : live
                    ? "向工程中的模型发送消息…"
                    : "体验示例回复，或进入真实开发…")
          }
          onChange={(e) => {
            setCursor(0);setDismissed(false);
            const text = e.target.value;
            const paths = new Set(documentPaths(text).map(documentKey));
            update({text, pathsAsText:pathsAsText.filter(path => paths.has(documentKey(path)))});
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || composing.current || e.nativeEvent.keyCode === 229) return;
            if (showCommands && e.key==="Escape") {e.preventDefault();setDismissed(true);return;}
            if (matches.length && (e.key==="ArrowDown" || e.key==="ArrowUp")) {
              e.preventDefault();setCursor((activeCommand + (e.key==="ArrowDown"?1:-1) + matches.length) % matches.length);return;
            }
            if (matches.length && e.key==="Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
              e.preventDefault();executeCommand(matches[activeCommand]!.id);return;
            }
            if (
              e.key === "Enter" &&
              (e.ctrlKey || e.metaKey) &&
              !e.nativeEvent.isComposing &&
              !composing.current &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="compose-toolbar">
          <span className="compose-branch" title="下一轮的发送分支">
            <GitBranch size={14} />
            {draft.branch || current?.branchName || "main"}
          </span>
          {!discussion && live && (!live.agents.length && !live.defaultReady ? (
            <button className="model-setup" onClick={onSettings} disabled={live.modelStatus==="loading"}>
              <Cpu size={14}/>{live.modelStatus==="loading"?"正在读取模型…":live.modelStatus==="failed"?"检查模型连接":"配置模型连接"}</button>
          ) : (
            <label className="model-picker" title="选择接收消息的模型">
              <Cpu size={14}/><span>{reply ? "发送给 " + connectionLabel(reply) : live.defaultReady ? "发送给 " + defaultLabel : "选择模型连接"}</span><ChevronDown size={12}/>
              <select aria-label="回复模型" value={reply?.id ?? ""}
                disabled={live.savingModel}
                onChange={e => e.target.value === "settings" ? onSettings() : update({agentId:e.target.value || undefined,reasoningEffort:undefined})}>
                {live.defaultReady ? <option value="">{defaultLabel}</option> : !reply && <option value="" disabled>尚无可用模型</option>}
                {live.agents.map(a => <option key={a.id} value={a.id}>{connectionLabel(a)}</option>)}
                <option value="settings">管理模型连接…</option>
              </select>
            </label>
          ))}
          {!live && <button className="demo-enter" onClick={onEnterDevelopment}>进入真实开发 <ArrowRight size={13}/></button>}
          {live && !discussion && !draft.anchor && <select className="access-picker" aria-label="本轮工作模式"
            title="只读提问可查阅工程，允许修改可在任务工作区编辑文件"
            value={draft.readOnly ? "read" : "write"}
            onChange={e => update({readOnly:e.target.value === "read"})}>
            <option value="read">只读提问</option><option value="write">允许修改</option>
          </select>}
          {!discussion && efforts.length > 0 && (
            <label className="model-picker effort-picker" title="调整本轮 Codex 推理强度">
              <span>effort · {chosenEffort || reply?.reasoningEffort || "默认"}</span><ChevronDown size={12}/>
              <select aria-label="本轮 effort" value={chosenEffort} onChange={event => {
                const effort = event.target.value;
                update({ reasoningEffort: isCodexReasoningEffort(effort) ? effort : undefined });
              }}>
                <option value="">连接默认{reply?.reasoningEffort ? `（${reply.reasoningEffort}）` : ""}</option>
                {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
              </select>
            </label>
          )}
          <span className="toolbar-space" />
          {(
            <button
              className="dual-switch"
              role="switch"
              aria-checked={discussion}
              aria-label="本轮双模型讨论"
              title="/discuss · 仅对下一次发送生效"
              onClick={enableDual}
              disabled={!!blocked}
            >
              <Split size={14} />
              <span>本轮双模型</span>
              <i className="switch-track">
                <b>{discussion && <Check size={7} />}</b>
              </i>
            </button>
          )}
          {live?.running && live.canSteer && <button className="quiet-link steer-button"
            title="模型将在下一步读取这条文本" disabled={importing || pending.length > 0 || live.steering || !draft.text.trim() || !!draft.references?.length}
            onClick={live.steer}>补充给当前轮</button>}
          {live?.running ? (
            <button className="send-button" aria-label="停止生成" title="停止生成" onClick={live.stop}>
              <Square size={13} />
            </button>
          ) : (
            <button
              className="send-button"
              aria-label="发送消息"
              title="发送 · Ctrl + Enter"
              disabled={importing || pending.length > 0 || !!blocked || missingPair || !!unsupportedRead || live?.savingModel || !draft.text.trim()}
              onClick={submit}
            >
              <ArrowUp size={18} strokeWidth={2.3} />
            </button>
          )}
        </div>
      </div>
      <div className="compose-hint">
        <span>{unsupportedRead ? "此 CLI 连接仅支持开发模式，请切换模型或工作模式。" :
          live ? live.running ? "下一轮草稿 · 由你发送" : "已连接工程服务" : "本地演示 · 使用预置回复"}</span>
        <span>
          <kbd>Ctrl</kbd> + <kbd>Enter</kbd> 发送
        </span>
      </div>
    </section>
  );
}
