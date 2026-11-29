import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { CandidateWorkbench } from "./CandidateWorkbench";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  CircleDot,
  ClipboardList,
  CornerDownRight,
  FolderGit2,
  GitBranch,
  GitCompareArrows,
  GitFork,
  GitMerge,
  History,
  Layers2,
  ListChecks,
  MessageSquareText,
  MessagesSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings2,
  Sun,
  Undo2,
  X,
} from "lucide-react";
import { ConversationTree } from "./ConversationTree";
import { ConversationTurn, Mark } from "./ConversationTurn";
import { Composer, codexEffortsFor, freshDraft, modelPair, type Draft, type ComposerCommand } from "./Composer";
import { useLiveTurn, resolveAnchor,anchorForDraft } from "./live-turn";
import { LiveTurnPanel,PriorTurnPanel } from "./LiveTurnPanel";
import { Dialog, MergeDialog, NewTaskDialog, StageDialog } from "./Dialogs";
import { useConnectedSession, sessionUrl } from "./connected";
import { WorkspacePicker } from "./WorkspacePicker";
import { WorkspaceEntry, enterWorkspace } from "./WorkspaceEntry";
import { SettingsDialog } from "./SettingsDialog";
import type { DiscussionView, ProjectRecord, TurnReference } from "@qharness/shared";
import { documentKey, mergeDocumentRefs, pendingDocumentPaths } from "./document-paths";
import { PermissionRequests } from "./PermissionControls";
import { Transcript,ToolLog } from "./Transcript";
import { api, req } from "../api";
import {
  anchorName,
  append,
  chain,
  chosenAnswer,
  libraryKey,
  loadLibrary,
  makeProposal,
  numberOf,
  patchFor,
  readLocal,
  saveLocal,
  sourceAt,
  titleOf,
  updateTurn,
  type Anchor,
  type Choice,
  type Discussion,
  type StudioTurn,
  type Task,
} from "./model";
import "./workbench.css";
import { BaselineMenuItem, LiveOperations, RecoverBaseline } from "./LiveOperations";

type Sheet =
  | { type: "new" | "stages" | "tasks" | "project" | "reply" }
  | { type: "settings"; project?: ProjectRecord; tab?: "models" }
  | { type: "merge"; from: string; into: string }
  | { type: "target" | "undo" | "checkout" | "apply" | "baseline"; id: string }
  | null;
type NodeMenu = { id: string; left: number; top: number };
type Drafts = Record<string, Draft>;
const draftKey = "qharness.workbench.drafts.v1",
  themeKey = "qharness.workbench.theme";
function sampleReply(t: Task, prompt: string, anchor: Anchor | null) {
  if (anchor) {
    if (/min\(\)|-1/.test(anchor.text))
      return "这个判断覆盖最小整数除以 −1 的情况。数学上的商超过 int 的上限，提前返回空值可以避免执行这次除法。";
    if (/nullopt|rhs == 0/.test(anchor.text))
      return "这里用 std::nullopt 表示输入无效。调用方可以在读取商之前检查返回值。";
    return "已把这段代码作为本轮的讨论范围。可以继续追问，也可以选“小改”，用“替换为：新代码”试一处调整。";
  }
  if (t.id === "sample" && /边界|测试|验证|回归/.test(prompt))
    return "可以用三个输入检查这个实现：除数为零、最小整数除以 −1，以及 −7 除以 2。前两种应返回空值，最后一种应返回 −3。";
  if (t.id === "sample" && /除法|溢出|接口/.test(prompt))
    return "当前接口使用 std::optional<int> 返回结果。无效输入返回空值，有效输入保留整数除法向零截断的行为。";
  return (
    "已记录这轮问题。当前阶段是「" +
    (t.preset.stages[t.stage] ?? "已完成") +
    "」。" +
    (t.preset.guide || "可以继续补充判断依据。")
  );
}
export function Studio() {
  const params = new URLSearchParams(location.search);
  const id = params.get("session");
  const demo = params.has("demo") || location.protocol === "file:";
  const connected = useConnectedSession(id);
  const projectId = connected.data?.project.id;
  useEffect(() => {
    if (id && projectId) {
      saveLocal("qharness.last-project", projectId);
      void req("/api/projects/" + projectId + "/active-session", {
        method: "PUT", body: JSON.stringify({ sessionId: id }),
      }).catch(() => {});
    }
  }, [id, projectId]);
  if (!id && !demo) return <WorkspaceEntry/>;
  if (id && !connected.task)
    return (
      <div className="qh-app load-app">
        <div className="load-workspace">
          <Mark />
          <h1>{connected.error ? "无法打开这项工程任务" : "正在打开工程任务…"}</h1>
          {connected.error && (
            <>
              <p>{connected.error}</p>
              <button className="outline" onClick={() => void connected.refresh().catch(() => {})}>
                重试
              </button>
            </>
          )}
          {connected.error && <a className="quiet-link" href="?choose=1">选择其他工程任务</a>}
        </div>
      </div>
    );
  return <Workbench connected={id ? connected : undefined} />;
}
function Workbench({ connected }: { connected?: ReturnType<typeof useConnectedSession> }) {
  const [lib, setLib] = useState(loadLibrary),
    [drafts, setDrafts] = useState<Drafts>(() => readLocal(draftKey, {}));
  const [theme, setTheme] = useState<"light" | "dark">(() => readLocal(themeKey, "light"));
  const [peek, setPeek] = useState<string | null>(() => new URLSearchParams(location.search).get("turn")),
    [tab, setTab] = useState<"chat" | "diff">("chat");
  const [sheet, setSheet] = useState<Sheet>(() => {
    const params = new URLSearchParams(location.search);
    return params.get("view") === "tools"
      ? { type: "settings", tab: params.get("tab") === "models" ? "models" : undefined }
      : null;
  }),
    [menu, setMenu] = useState<NodeMenu | null>(null);
  const [mobileTree, setMobileTree] = useState(false),
    [collapsed, setCollapsed] = useState(false),
    [history, setHistory] = useState(!!connected);
  const [locatedAnchor, setLocatedAnchor] = useState<Anchor | null>(null);
  const candidateRef = useRef<{openFrom:(id:string)=>void}>(null);
  const [notice, setNotice] = useState("");
  const [steering, setSteering] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  const [sideWidth, setSideWidth] = useState<number | null>(() => readLocal("qharness.tree-width", null));
  function resizeSidebar(width: number) {
    const value = Math.round(Math.min(420, Math.max(180, width)));
    setSideWidth(value);
    saveLocal("qharness.tree-width", value);
  }
  const field = useRef<HTMLTextAreaElement>(null),
    scroller = useRef<HTMLDivElement>(null);
  const currentTurn = useRef<HTMLDivElement>(null);
  const positionAtTurn = useCallback(() => {
    if (currentTurn.current && scroller.current) {
      const y = currentTurn.current.getBoundingClientRect().top - scroller.current.getBoundingClientRect().top;
      scroller.current.scrollTop += y - 12;
    }
  }, []);
  const task = connected?.task ?? lib.tasks.find((t) => t.id === lib.current)!,
    selected = peek && task.turns.some((n) => n.id === peek) ? peek : task.head;
  const node = task.turns.find((n) => n.id === selected),
    preview = selected !== task.head;
  const key = task.id + "/" + (selected ?? "root"),
    storedModel = connected?.data?.session.preferredAgentId,
    savedReply = storedModel === undefined ? readLocal<string | null>("qharness.reply-model." + task.id, null) : storedModel ?? "",
    preferred = savedReply === "" && connected?.defaultReady ? "" :
      connected?.agents.find(a => a.id === savedReply)?.id ?? connected?.agents[0]?.id,
    draft = {...freshDraft(), ...drafts[key]};
  draft.agentId = preferred || undefined;
  draft.readOnly ??= readLocal("qharness.readonly." + task.id, task.preset.id === "explore");
  useEffect(() => {
    if (!connected?.id) return;
    const url = new URL(location.href);
    const token = url.searchParams.get("draft");
    if (!token) return;
    const storageKey = "qh.transfer." + token;
    const text = sessionStorage.getItem(storageKey);
    if (text) {
      setDrafts(all => {
        const current = all[key] ?? freshDraft();
        return {...all, [key]:{...current, text:[current.text, text].filter(Boolean).join("\n\n")}};
      });
      sessionStorage.removeItem(storageKey);
    }
    url.searchParams.delete("draft");
    window.history.replaceState(window.history.state, "", url);
  }, [connected?.id, key]);
  const efforts = codexEffortsFor(connected?.agents.find(agent => agent.id === draft.agentId), connected?.codexModels ?? []);
  const reasoningEffort = draft.reasoningEffort && efforts.includes(draft.reasoningEffort) ? draft.reasoningEffort : undefined;
  const path = chain(task.turns, selected),
    past = path.slice(0, -1);
  const stageLabel = task.preset.id==="unset"?"未设置工作流":task.preset.stages[task.stage] ?? "已完成",
    num = (id: string) => numberOf(task.turns, id);
  const stageTotal = task.preset.stages.length;
  const actual = useLiveTurn(connected?.id,node,(connected?.data as {eventSeq?:number}|undefined)?.eventSeq??0);
  const livePendingChoice=actual.discussion?.phase==="ready" && !actual.discussion.choice && !draft.skipChoice && draft.overrideChoice===undefined && !task.turns.some(n=>n.parentId===selected);
  const unresolved = node?.discussion && !node.discussion.choice && node.discussion.phase !== "stopped" && !draft.skipChoice;
  const readingChoice=connected && node?.contextManifest.turn?.mode==="discuss" && node.status==="completed" && !actual.discussion;
  const blocked = readingChoice?"正在读取讨论结果…":actual.busy?"正在保存本轮决定…":livePendingChoice?"采纳一个结果，或选择直接继续…":actual.proposal?.status==="preview"&&!draft.adjusting?"先处理上方的小改…":connected?.sending
    ? "正在发送…"
    : connected?.running
      ? "模型正在运行…"
      : unresolved
        ? node?.discussion?.phase === "ready"
          ? "先选择本轮采纳的结果…"
          : "本轮双模型讨论进行中…"
        : node?.proposal?.status === "pending" && !draft.adjusting
          ? "先处理上方的拟议小改…"
          : "";
  const inheritedAnchor=node?.contextManifest.turn?.anchor, inheritedMode=node?.contextManifest.turn?.mode;
  useEffect(()=>{
    const session=connected?.id;
    if(!session || !inheritedAnchor || !["agent","review"].includes(inheritedMode??"") || drafts[key])return;
    let active=true;
    void anchorForDraft(session,inheritedAnchor).then(anchor=>{
      if(active)setDrafts(prev=>prev[key]?prev:{...prev,[key]:{...freshDraft(),anchor}});
    }).catch(e=>{if(active)setNotice(e.message);});
    return ()=>{active=false;};
  },[connected?.id,key,drafts,inheritedAnchor?.blobHash,inheritedMode]);
  const inspectLive = connected?.inspect;
  useEffect(() => {
    if (!inspectLive || !selected || node?.status === "running") return;
    let cancelled = false;
    void inspectLive(selected, () => cancelled).catch((e) => {
      if (!cancelled) setNotice("无法读取本轮记录：" + e.message);
    });
    return () => {
      cancelled = true;
    };
  }, [inspectLive, selected, node?.status]);

  useEffect(() => {
    saveLocal(libraryKey, lib);
  }, [lib]);
  useEffect(() => {
    saveLocal(draftKey, drafts);
  }, [drafts]);
  useEffect(() => {
    saveLocal(themeKey, theme);
    document.documentElement.style.colorScheme = theme;
  }, [theme]);
  useEffect(() => {
    document.title = task.title + " · QHarness";
  }, [task.title]);
  useEffect(() => {
    if (tab === "chat") positionAtTurn();
    else scroller.current?.scrollTo({ top: 0 });
  }, [selected, task.id, tab, positionAtTurn]);
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(""), 4200);
    return () => clearTimeout(id);
  }, [notice]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenu(null);
        setMobileTree(false);
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b" && !e.altKey) {
        e.preventDefault();
        if (window.innerWidth < 620) setMobileTree((v) => !v);
        else setCollapsed((v) => !v);
      }
    };
    window.addEventListener("keydown", esc);
    const desktop = window.matchMedia("(min-width: 620px)");
    const closeDrawer = () => {
      if (desktop.matches) setMobileTree(false);
    };
    desktop.addEventListener("change", closeDrawer);
    return () => {
      window.removeEventListener("keydown", esc);
      desktop.removeEventListener("change", closeDrawer);
    };
  }, []);
  const pending = JSON.stringify(
    lib.tasks.flatMap((t) =>
      t.turns
        .filter((n) => n.discussion?.phase === "draft" || n.discussion?.phase === "cross")
        .map((n) => [t.id, n.id, n.discussion!.phase]),
    ),
  );
  useEffect(() => {
    const entries = JSON.parse(pending) as [string, string, "draft" | "cross"][];
    const timers = entries.map(([taskId, id, phase]) =>
      window.setTimeout(
        () => {
          setLib((l) => ({
            ...l,
            tasks: l.tasks.map((t) =>
              t.id !== taskId
                ? t
                : updateTurn(t, id, (n) =>
                    n.discussion?.phase === phase
                      ? {
                          ...n,
                          discussion: { ...n.discussion, phase: phase === "draft" ? "cross" : "ready" },
                        }
                      : n,
                  ),
            ),
          }));
        },
        phase === "draft" ? 750 : 1000,
      ),
    );
    return () => timers.forEach(clearTimeout);
  }, [pending]);
  function changeTask(f: (old: Task) => Task) {
    setLib((l) => ({ ...l, tasks: l.tasks.map((t) => (t.id === task.id ? f(t) : t)) }));
  }
  function setDraft(values: Partial<Draft>, at = key) {
    if (connected && "agentId" in values) {
      const chosen = values.agentId || null;
      void connected.selectModel(chosen).then(() => saveLocal("qharness.reply-model." + task.id, chosen ?? ""))
        .catch(e => setNotice("模型选择未保存：" + e.message));
    }
    if (typeof values.readOnly === "boolean") saveLocal("qharness.readonly." + task.id, values.readOnly);
    setDrafts((d) => ({ ...d, [at]: { ...(d[at] ?? freshDraft()), ...values } }));
  }
  function enterDevelopment() {
    try { enterWorkspace(draft.text); }
    catch { setNotice("无法转存当前草稿，请复制内容后从工程选择器打开任务。"); }
  }
  function addDocuments(refs: TurnReference[]) {
    setDrafts(all => {
      const current = all[key] ?? freshDraft();
      const names = new Set(refs.flatMap(ref => ref.kind === "text" ? [documentKey(ref.name)] : []));
      return {...all, [key]:{...current, references:mergeDocumentRefs(current.references ?? [], refs),
        pathsAsText:current.pathsAsText?.filter(path => !names.has(documentKey(path)))}};
    });
  }
  function discussAgain(source: StudioTurn, participants: DiscussionView["participants"]) {
    const at = task.id + "/" + (task.head ?? "root");
    setDrafts(all => {
      const current = all[at] ?? freshDraft();
      const previous = current.text.trim();
      const alreadyIncluded = previous === source.userPrompt || previous.endsWith("\n\n" + source.userPrompt);
      const text = !previous ? source.userPrompt : alreadyIncluded ? current.text : current.text + "\n\n" + source.userPrompt;
      return {...all, [at]:{...current, text, dual:true, mode:"chat", pathsAsText:[],
        agentAId:participants.A.agentId, agentBId:participants.B.agentId,
        skipChoice:source.id === task.head || current.skipChoice}};
    });
    inspect(null);
    requestAnimationFrame(() => field.current?.focus());
  }
  function runCommand(command: ComposerCommand) {
    setDraft({text:""});
    if (command === "discuss") setDraft({dual:true,mode:"chat"});
    if (command === "diff") setTab("diff");
    if (command === "fork" && selected) setDraft({branch:"分支 " + (task.turns.length + 1)});
    if (command === "review" && selected) review(selected);
    if (command === "model") {
      if (connected) setSheet(connected.agents.length || connected.defaultReady ? {type:"reply"} : {type:"settings",tab:"models"});
      else enterWorkspace("");
    }
  }
  async function steer() {
    const running = connected?.running;
    const text = draft.text.trim();
    if (!connected?.data?.canSteer || !running || !text || steering || draft.references?.length) return;
    setSteering(true);
    try {
      const {queued} = await api.steerTurn(task.id, running.id, text);
      if (!queued) throw new Error("该轮已结束，草稿已保留");
      setDrafts(all => all[key]?.text === draft.text ? {...all,[key]:{...all[key],text:""}} : all);
      setNotice("当前轮已接收补充，模型将在下一步读取。");
    } catch (e) { setNotice(e instanceof Error ? e.message : String(e)); }
    finally { setSteering(false); }
  }
  function inspect(id: string | null, keepDrawer = false) {
    setPeek(id);
    setLocatedAnchor(null);
    setTab("chat");
    setMenu(null);
    if (!keepDrawer) setMobileTree(false);
  }
  function checkout(id: string) {
    if (connected) {
      setMenu(null);
      if (id === task.head) inspect(null);
      else if (connected.running) setNotice("当前轮次完成后可切换工作位置。");
      else setSheet({ type: "checkout", id });
      return;
    }
    changeTask((t) => ({ ...t, head: id }));
    inspect(null);
  }
  function add(
    parent: string | null,
    values: Partial<StudioTurn> & { userPrompt: string; body: string },
    branch?: string,
  ) {
    changeTask((t) => append(t, parent, values, branch));
    inspect(null);
  }
  function pick(a: Anchor) {
    if (preview) {
      setDraft({ anchor: a });
      setNotice("已选中 " + anchorName(a) + "，从这里继续即可讨论。");
      return;
    }
    setDraft({ anchor: a });
    field.current?.focus({ preventScroll: true });
  }
  function send() {
    if (preview || blocked || connected?.savingModel) return;
    const raw = draft.text.trim(),
      command = /^\/discuss(?:\s+|$)/i.test(raw);
    if (connected?.id) {
      const prompt=command?raw.replace(/^\/discuss\s*/i,""):raw;
      if(!prompt){if(command)setDraft({text:"",dual:true,mode:"chat"});return;}
      const mode=command||draft.dual?"discuss":draft.mode==="edit"?"edit_proposal":"agent";
      if (pendingDocumentPaths(prompt, draft.references, draft.pathsAsText).length) {
        setNotice("请先确认是否将本机文档正文加入本轮。");
        return;
      }
      if (mode !== "discuss" && (draft.readOnly || draft.anchor) && connected.agents.find(a=>a.id===draft.agentId)?.provider==="agy-acp") {
        setNotice("此 CLI 连接仅支持开发模式，请切换模型或工作模式。");
        return;
      }
      if (mode !== "discuss" && !draft.agentId && !connected.defaultReady) {
        setSheet({type:"settings",tab:"models"});
        return;
      }
      const {agentAId,agentBId}=modelPair(draft,connected.agents);
      if(mode==="discuss"&&(!agentAId||!agentBId)){setDraft({dual:true});setNotice("请先配置两个可用于讨论的模型连接。");return;}
      const sessionId=connected.id;
      const anchorRef=draft.anchor?resolveAnchor(sessionId,draft.anchor):Promise.resolve(undefined);
      void anchorRef.then(anchor=>connected.send(selected,prompt,mode==="discuss"?undefined:(draft.agentId ?? null),
          draft.branch || (anchor && node?.label!=="局部讨论"&&node?.label!=="评审"?"局部讨论":undefined),
          {mode,anchor,revisesProposalId:mode==="edit_proposal"?draft.revisesProposalId:undefined,discussion:mode==="discuss"?{agentAId,agentBId}:undefined,
           reasoningEffort:mode==="discuss"?undefined:reasoningEffort,
           readOnly:mode==="agent" && !!draft.readOnly, references:draft.references,
           expectedChoiceRevisions:actual.discussion&&selected?{[selected]:actual.discussion.choiceRevision}:undefined,
           choiceOverrides:draft.overrideChoice!==undefined&&selected?{[selected]:draft.overrideChoice}:undefined}))
        .then((sent) => {
          if (sent) {
            setDrafts((d) => {
              if (d[key]?.text !== draft.text) return d;
              const next = { ...d };
              delete next[key];
              return next;
            });
            inspect(null);
          }
        })
        .catch((e) => {setNotice(e.message);actual.reload();void connected.refresh().catch(()=>{});});
      return;
    }
    const prompt = command ? raw.replace(/^\/discuss\s*/i, "") : raw;
    if (!prompt) {
      if (command) {
        setDraft({ dual: true, text: "", mode: "chat" });
        field.current?.focus();
      }
      return;
    }
    const dual = command || draft.dual;
    const branch =
      draft.branch ||
      (draft.anchor && node?.label !== "局部讨论" && node?.label !== "评审" && node?.label !== "小改"
        ? "局部讨论"
        : undefined);
    const common = {
      userPrompt: prompt,
      agentName: "本地演示",
      anchor: draft.anchor ?? undefined,
    };
    if (dual) {
      const discussion: Discussion = {
        topic:
          task.id === "sample" &&
          /边界|除法|整数|用例|测试|溢出/.test(prompt + " " + (draft.anchor?.text ?? ""))
            ? "division"
            : "general",
        phase: "draft",
      };
      add(
        selected,
        { ...common, label: "双模型讨论", body: "", agentName: "模型 A ↔ B", discussion },
        branch,
      );
    } else if (draft.mode === "edit" && draft.anchor && selected) {
      try {
        const lines = makeProposal(task, selected, draft.anchor, prompt);
        add(
          selected,
          {
            ...common,
            label: "小改",
            body: "请核对下面的改动。接受后会记入本轮的代码版本。",
            proposal: { lines, status: "pending" },
          },
          branch,
        );
      } catch (e) {
        setNotice(e instanceof Error ? e.message : String(e));
        return;
      }
    } else
      add(
        selected,
        {
          ...common,
          label: draft.anchor ? "局部讨论" : "对话",
          body: sampleReply(task, prompt, draft.anchor),
        },
        branch,
      );
    setDrafts((d) => {
      const next = { ...d };
      delete next[key];
      return next;
    });
  }
  function review(id: string) {
    const target = task.turns.find((n) => n.id === id)!;
    if (!target.patches?.length) {
      setNotice("这一轮没有代码改动。");
      return;
    }
    if (connected) {
      if (id !== task.head) {
        setNotice("先从该轮继续，再发起工程评审。");
        return;
      }
      const anchor=draft.anchor&&connected.id?resolveAnchor(connected.id,draft.anchor):Promise.resolve(undefined);
      void anchor.then(a=>connected.send(id,"评审本轮改动，指出具体问题及理由。",draft.agentId,"评审支线",{mode:"review",reviewNodeId:id,anchor:a,reasoningEffort}))
        .then((sent) => {
          if (sent) inspect(null);
        })
        .catch((e) => setNotice(e.message));
      return;
    }
    const guarded = sourceAt(task, id).some((l) => l.includes("min()")),
      partial = sourceAt(task, id).some((l) => l.includes("lhs / rhs"));
    add(
      id,
      {
        title: "评审：" + titleOf(target),
        label: "评审",
        userPrompt: "评审第 " + num(id) + " 轮的代码改动。",
        body: guarded
          ? "除零和最小整数溢出都已在除法之前处理。建议用负数输入补一条回归用例，确认整数商向零截断。"
          : partial
            ? "除零已处理。最小整数除以 −1 的商超出 int 范围，建议在执行除法前加上保护。"
            : "对照当前变更检查了返回约定。建议先验证调用方如何处理失败，再测试正常输入。",
        agentName: "示例模型 B",
      },
      "评审支线",
    );
  }
  function choose(choice: Choice) {
    if (node)
      changeTask((t) =>
        updateTurn(t, node.id, (n) =>
          n.discussion ? { ...n, discussion: { ...n.discussion, choice } } : n,
        ),
      );
  }
  function phase(value: "draft" | "stopped") {
    if (node)
      changeTask((t) =>
        updateTurn(t, node.id, (n) =>
          n.discussion ? { ...n, discussion: { ...n.discussion, phase: value, choice: undefined } } : n,
        ),
      );
  }
  function proposal(status: "applied" | "discarded") {
    if (!node?.proposal) return;
    changeTask((t) =>
      updateTurn(t, node.id, (n) => {
        if (n.proposal?.status !== "pending") return n;
        const lines = status === "applied" ? n.proposal.lines : sourceAt(t, n.parentId);
        return {
          ...n,
          lines,
          patches: patchFor(sourceAt(t, n.parentId), lines),
          proposal: { ...n.proposal, status },
          body: status === "applied" ? "已将这处小改记入本轮代码。" : "已放弃这处小改。",
        };
      }),
    );
  }
  function openMerge(from: string, into: string) {
    if (from === into) return;
    setSheet({ type: "merge", from, into });
    setMenu(null);
    setMobileTree(false);
  }
  function doMerge(withCode: boolean, lines: string[]) {
    if (sheet?.type !== "merge") return;
    const { from, into } = sheet,
      source = task.turns.find((n) => n.id === from)!;
    const inherited = source.discussion?.choice
      ? { nodeId: from, choice: source.discussion.choice, text: chosenAnswer(source.discussion) }
      : source.inherited;
    add(into, {
      label: "合并",
      title: "合入" + titleOf(source),
      userPrompt:
        "将第 " +
        num(from) +
        " 轮" +
        (withCode ? "的代码与结论" : "的结论") +
        "合入第 " +
        num(into) +
        " 轮。",
      body: source.discussion?.choice
        ? chosenAnswer(source.discussion)
        : source.body || titleOf(source),
      secondaryParentIds: [from],
      relation: withCode ? "code" : "note",
      lines,
      ...(inherited ? { inherited } : {}),
    });
    setSheet(null);
  }
  function applyUndo(id: string) {
    const n = task.turns.find((v) => v.id === id)!;
    add(id, {
      label: "撤销",
      title: "撤销" + titleOf(n),
      userPrompt: "撤销第 " + num(id) + " 轮的代码修改。",
      body: "已从该轮创建一个反向改动，之前的对话和版本都可以继续查看。",
      lines: sourceAt(task, n.parentId),
    });
    setSheet(null);
  }
  function switchTask(id: string) {
    setLib((l) => ({ ...l, current: id }));
    inspect(null);
    setSheet(null);
  }
  async function newTask(t: Task) {
    if (connected?.data) {
      try {
        const { session } = await api.createSession(connected.data.project.id,t.title,t.preset.id,t.preset.version);
        location.assign(sessionUrl(session.id));
      } catch (e) {
        setNotice(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    setLib((l) => ({ ...l, current: t.id, tasks: [t, ...l.tasks] }));
    inspect(null);
    setSheet(null);
    requestAnimationFrame(() => field.current?.focus());
  }
  function turnView(n: StudioTurn, changesOnly = false) {
    const successors=task.turns.some(t=>t.parentId===n.id || t.secondaryParentIds?.includes(n.id));
    const act=(fn:()=>Promise<unknown>)=>void fn().then(()=>connected?.refresh()).catch(e=>{setNotice(e.message);actual.reload();});
    return (
      <ConversationTurn
        key={n.id}
        task={task}
        turn={n}
        anchor={draft.anchor}
        changesOnly={changesOnly}
        locationAnchor={locatedAnchor?.nodeId === n.id ? locatedAnchor : null}
        onLocateAnchor={a => {inspect(a.nodeId);setLocatedAnchor(a);setTab("diff");}}
        onWriteback={connected && n.status === "completed" ? () => setSheet({type:"apply",id:n.id}) : undefined}
        livePanel={connected && (selected!==n.id?<PriorTurnPanel node={n} session={task.id} onDiscussAgain={p=>discussAgain(n,p)}/>:<LiveTurnPanel key={n.id} node={n} data={actual} editable={!preview&&!successors&&!connected.sending}
          allowOverride={!preview&&successors} override={draft.overrideChoice} onOverride={choice=>setDraft({overrideChoice:choice})}
          onChoose={c=>act(()=>actual.choose(c))} onSkip={()=>{setDraft({skipChoice:true});requestAnimationFrame(()=>field.current?.focus());}}
          onAdjust={()=>act(async()=>{const ref=n.contextManifest.turn?.anchor;if(!ref)return;
            setDraft({adjusting:true,revisesProposalId:actual.proposal?.operationId,mode:"edit",dual:false,anchor:await anchorForDraft(task.id,ref)});requestAnimationFrame(()=>field.current?.focus());})}
          onStop={()=>act(()=>connected.stop())} onRetry={()=>act(()=>actual.retry())} onDiscussAgain={p=>discussAgain(n,p)} onApply={accept=>act(async()=>{await actual.proposalAction(accept);await connected.inspect(n.id,()=>false);})}/>)}
        onAnchor={pick}
        onInspect={inspect}
        onReview={() => review(n.id)}
        onChoose={choose}
        onSkip={()=>{setDraft({skipChoice:true});requestAnimationFrame(()=>field.current?.focus());}}
        onPhase={phase}
        onAdjust={()=>{setDraft({adjusting:true,mode:"edit",dual:false,anchor:n.anchor??null});field.current?.focus();}}
        onProposal={proposal}
      />
    );
  }
  function closeSettings() {
    const url = new URL(location.href);
    if (url.searchParams.get("view") === "tools") {
      url.searchParams.delete("view");
      url.searchParams.delete("tab");
      window.history.replaceState(window.history.state, "", url);
    }
    setSheet(null);
  }
  const menuNode = menu ? task.turns.find((n) => n.id === menu.id) : null;
  return (
    <div
      className={
        "qh-app " + (collapsed ? "sidebar-collapsed " : "") + (mobileTree ? "drawer-open" : "")
      }
      data-theme={theme}
      style={sideWidth ? { "--chosen-side-w": sideWidth + "px" } as CSSProperties : undefined}
    >
      {mobileTree && (
        <button className="drawer-shade" aria-label="关闭侧栏" onClick={() => setMobileTree(false)} />
      )}
      <aside className="sidebar" inert={!!sheet}>
        <div className="sidebar-resizer" role="separator" aria-orientation="vertical"
          aria-label="调整会话树宽度" aria-valuemin={180} aria-valuemax={420} aria-valuenow={sideWidth ?? 266}
          tabIndex={collapsed ? -1 : 0} title="拖动调整会话树宽度，双击恢复默认"
          onPointerDown={e => { if (e.button === 0) { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); } }}
          onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) resizeSidebar(e.clientX); }}
          onDoubleClick={() => { setSideWidth(null); saveLocal("qharness.tree-width", null); }}
          onKeyDown={e => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            resizeSidebar((e.currentTarget.parentElement?.clientWidth ?? 266) + (e.key === "ArrowLeft" ? -12 : 12));
          }}
        />
        <div className="brand-row">
          <div className="brand-lock">
            <Mark />
            <span>QHarness</span>
          </div>
          <button
            className="icon collapse"
            aria-label="收起侧栏"
            title="收起侧栏 · Ctrl+B"
            onClick={() => {
              setMobileTree(false);
              setCollapsed(true);
            }}
          >
            <PanelLeftClose size={17} />
          </button>
        </div>
        <div className="side-actions">
          <button className="new-task" onClick={() => setSheet({ type: "new" })}>
            <Plus size={17} />
            {connected ? "新建任务" : "新建示例任务"}
          </button>
          <button className="task-picker" onClick={() => setSheet({ type: "tasks" })}>
            <MessagesSquare size={16} />
            <span>切换任务</span>
            <ChevronsUpDown size={14} />
          </button>
        </div>
        <section className="tree-section">
          <div className="tree-caption">
            <span>
              <GitFork size={15} />
              会话树
            </span>
            <small>{task.turns.length} 轮</small>
          </div>
          <ConversationTree
            task={task}
            selected={selected}
            onInspect={inspect}
            onCheckout={checkout}
            onMenu={(id, left, top) => setMenu({ id, left, top })}
            onMerge={openMerge}
          />
        </section>
        <div className="side-bottom">
          <button className="workflow-card" onClick={() => setSheet({ type: "stages" })}>
            <span className="workflow-caption">
              <ListChecks size={15} />
              任务工作流
              <ChevronRight size={14} />
            </span>
            <strong>{task.preset.name}</strong>
            <span className="progress-bars">
              {task.preset.stages.map((s, i) => (
                <i
                  title={s}
                  key={i}
                  className={i < task.stage ? "done" : i === task.stage ? "current" : ""}
                />
              ))}
            </span>
            <span className="workflow-foot">
              {stageLabel}
              <span>
                {Math.min(task.stage + 1, stageTotal)} / {stageTotal}
              </span>
            </span>
          </button>
          <button className="tools-link" onClick={() => setSheet({ type: "settings" })}>
            <Settings2 size={16} />
            工程与模型
            <ChevronRight size={13} />
          </button>
        </div>
      </aside>
      <main className="main-pane" inert={!!sheet || mobileTree}>
        <header className="top-strip">
          <button
            className="icon open-sidebar"
            onClick={() => {
              setCollapsed(false);
              if (window.innerWidth < 620) setMobileTree(true);
            }}
            aria-label="打开会话树"
          >
            <PanelLeftOpen size={18} />
            <span className="tree-label">会话树</span>
          </button>
          <button className="workspace-link" onClick={() => setSheet({ type: "project" })}>
            <FolderGit2 size={16} />
            <span>{connected?.data?.project.name ?? "sample-cpp-cmake"}</span>
            <ChevronDown size={12} />
          </button>
          <span className="crumb-slash">/</span>
          <span className="crumb">会话工作台</span>
          <div className="top-right">
            <span className="local-indicator">
              <i />
              {connected ? "工程会话" : "本地示例"}
            </span>
            <span className="top-divider" />
            <button
              className="icon theme-toggle"
              aria-label={theme === "light" ? "切换深色外观" : "切换浅色外观"}
              title={theme === "light" ? "切换深色外观" : "切换浅色外观"}
              onClick={() => setTheme(theme === "light" ? "dark" : "light")}
            >
              {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
            </button>
          </div>
        </header>
        <section className="task-head">
          <div className="inner">
            <div className="title-line">
              <h1>{task.title}</h1>
              <button className="stage-badge" onClick={() => setSheet({ type: "stages" })}>
                <CircleDot size={12} />
                {stageLabel}
                <ChevronDown size={11} />
              </button>
              {connected?.data && <CandidateWorkbench launcherRef={candidateRef} sessionId={task.id} head={task.head}
                revision={connected.data.session.revision} selected={selected} nodes={task.turns}
                agents={connected.agents} onInspect={inspect}/>}
            </div>
            <nav className="view-tabs" aria-label="工作视图">
              <button aria-current={tab === "chat" ? "page" : undefined} onClick={() => setTab("chat")}>
                <MessageSquareText size={15} />
                对话
              </button>
              <button aria-current={tab === "diff" ? "page" : undefined} onClick={() => setTab("diff")}>
                <GitCompareArrows size={15} />
                本轮变更
                <span>{node?.patches?.length ?? node?.codeState?.changedFiles.length ?? 0}</span>
              </button>
              {node && (
                <span className="view-position">
                  <GitBranch size={13} />
                  {node.branchName}
                  <i> / </i>#{num(node.id)}
                </span>
              )}
            </nav>
          </div>
        </section>
        <div className="thread-scroll" ref={scroller}>
          <div className="reading inner">
            {!node ? (
              <div className="first-turn">
                <Mark />
                <h2>开始第一轮对话</h2>
                <p>{task.preset.guide}</p>
                <button
                  className="workflow-prompt"
                  onClick={() => {
                    setDraft({ text: task.preset.guide });
                    field.current?.focus();
                  }}
                >
                  <ClipboardList size={15} />
                  把工作指引放入输入框
                  <CornerDownRight size={14} />
                </button>
              </div>
            ) : (
              <>
                {tab === "chat" && past.length > 0 && (
                  <div className="history-block">
                    <button
                      className="history-toggle"
                      aria-expanded={history}
                      onClick={() => setHistory(!history)}
                    >
                      <History size={14} />
                      {history ? "收起" : "展开"}上文 · {past.length} 轮
                      {history ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    </button>
                    <i />
                  </div>
                )}
                {tab==="chat" && history && connected && <Transcript task={task} head={node.id} onInspect={inspect} onReady={positionAtTurn}/>}
                {tab === "chat" && history && !connected && (
                  <div className="past-turns">
                    {past.map((n) => (
                      <div key={n.id}>
                        <button className="past-title" onClick={() => inspect(n.id)}>
                          #{num(n.id)}
                          <span>{titleOf(n)}</span>
                          <ArrowUpRight size={12} />
                        </button>
                        <p>{n.userPrompt}</p>
                        <p>{n.body || (n.discussion ? chosenAnswer(n.discussion) : "")}</p>
                      </div>
                    ))}
                  </div>
                )}
                {tab === "chat" && node.status === "running" && connected?.activity?.nodeId === node.id && (
                  <p className="inline-status" role="status">{connected.activity.label}</p>
                )}
                <div ref={currentTurn}>{turnView(node, tab === "diff")}</div>
                {tab==="chat"&&connected&&<ToolLog messages={connected.messages(node.id)}/>}
              </>
            )}
          </div>
        </div>
        {connected?.data&&<div className="inner"><PermissionRequests key={task.id} sessionId={task.id} cursor={connected.data.eventSeq} inspect={inspect}/></div>}
        <div className="composer-wrap inner">
          <Composer
            key={key}
            task={task}
            selected={selected}
            draft={draft}
            isPreview={preview}
            blocked={blocked}
            field={field}
            update={setDraft}
            onDocuments={addDocuments}
            send={send}
            onReturn={() => inspect(null)}
            onCheckout={() => selected && checkout(selected)}
            onSettings={() => setSheet({ type: "settings", tab: "models" })}
            onEnterDevelopment={enterDevelopment}
            onCommand={runCommand}
            live={
              connected
                ? {
                    agents: connected.agents,
                    projectId: connected.data!.project.id,
                    modelStatus: connected.modelStatus, savingModel: connected.savingModel,
                    canSteer: !!connected.data?.canSteer, steering, steer:()=>void steer(),
                    codexModels: connected.codexModels,
                    defaultModel: connected.defaultModel,
                    defaultReady: connected.defaultReady,
                    running: !!connected.running,
                    stop: () => void connected.stop().catch((e) => setNotice(e.message)),
                  }
                : undefined
            }
          />
        </div>
      </main>
      {notice && (
        <div className="toast" role="status">
          {notice}
          <button className="icon" aria-label="关闭提示" onClick={() => setNotice("")}>
            <X size={13} />
          </button>
        </div>
      )}
      {menu && menuNode && (
        <>
          <button className="menu-shade" aria-label="关闭节点菜单" onClick={() => setMenu(null)} />
          <div
            className="node-popup"
            role="group"
            aria-label="节点操作"
            style={{
              left: Math.max(8, Math.min(menu.left, window.innerWidth - 205)),
              top: Math.max(8, Math.min(menu.top, window.innerHeight - 232)),
            }}
          >
            <small>第 {num(menu.id)} 轮</small>
            {menuNode.stageAtStart && <small>当时阶段 · {task.preset.stages[task.preset.stageIds?.indexOf(menuNode.stageAtStart) ?? -1] ?? menuNode.stageAtStart}</small>}
            {menuNode.secondaryParentIds?.map(source => <button key={source} onClick={() => inspect(source)}>
              <History/>查看来源 · 第 {num(source)} 轮
            </button>)}
            <button onClick={() => checkout(menu.id)}>
              <ArrowRight />
              从这里继续
            </button>
            <button
              onClick={() => {
                checkout(menu.id);
                setDraft({ branch: "分支 " + (task.turns.length + 1) }, task.id + "/" + menu.id);
                requestAnimationFrame(() => field.current?.focus());
              }}
            >
              <GitFork />
              从这里开分支
            </button>
              <button
                onClick={() => {
                  setSheet({ type: "target", id: menu.id });
                  setMenu(null);
                }}
                disabled={task.turns.length < 2}
              >
                <GitMerge />
                合并到…
              </button>
            <button disabled={!menuNode.patches?.length} onClick={() => review(menu.id)}>
              <MessageSquareText />
              评审本轮
            </button>
              <button
                disabled={!(menuNode.patches?.length || menuNode.codeState?.changedFiles.length)}
                onClick={() => {
                  setSheet({ type: "undo", id: menu.id });
                  setMenu(null);
                }}
              >
                <Undo2 />
                撤销本轮改动…
              </button>
            {connected && <><button disabled={menuNode.status!=="completed" || !!connected.running} onClick={()=>{
              candidateRef.current?.openFrom(menu.id);setMenu(null);
            }}><GitFork/>从此轮独立实现</button><button onClick={()=>{setSheet({type:"apply",id:menu.id});setMenu(null);}}><Check/>应用到工程…</button>
              <BaselineMenuItem sessionId={task.id} open={()=>{setSheet({type:"baseline",id:menu.id});setMenu(null);}}/></>}
          </div>
        </>
      )}
      {sheet?.type === "new" && (
        <NewTaskDialog
          custom={connected?connected.templates.filter(p=>!["feature","explore","bug"].includes(p.id)):lib.custom}
          close={() => setSheet(null)}
          onCreate={newTask}
          onSave={async(p)=>{if(connected)await connected.saveTemplate(p);else setLib(l=>({...l,custom:[...l.custom.filter(c=>c.id!==p.id),p]}));}}
        />
      )}
      {sheet?.type === "stages" && (
        <StageDialog
          task={task}
          close={() => setSheet(null)}
          onStage={async(stage,action,presetId) => {
            try {
              if (connected) await connected.stage(stage,action,presetId);
              else changeTask((t) => ({ ...t, stage }));
              setSheet(null);
            }catch(e){setNotice(e instanceof Error?e.message:String(e));}
          }}
        />
      )}
      {sheet?.type === "tasks" && !connected && (
        <Dialog title="切换任务" icon={<Layers2 size={20} />} close={() => setSheet(null)}>
          <div className="dialog-body">
            <div className="pick-list">
              {lib.tasks.map((t) => (
                <button key={t.id} onClick={() => switchTask(t.id)}>
                  <MessagesSquare size={17} />
                  <span>
                    <strong>{t.title}</strong>
                    <small>
                      {t.preset.name} · {t.turns.length} 轮
                    </small>
                  </span>
                  {task.id === t.id ? <Check size={15} /> : <ChevronRight size={14} />}
                </button>
              ))}
            </div>
            <footer>
              <button className="primary" onClick={() => setSheet({ type: "new" })}>
                <Plus size={15} />
                新建任务
              </button>
            </footer>
          </div>
        </Dialog>
      )}
      {(sheet?.type === "project" || (sheet?.type === "tasks" && connected)) && (
        <WorkspacePicker
          initialProject={sheet.type === "tasks" ? connected?.data?.project : undefined}
          sessionId={connected?.id}
          close={() => setSheet(null)}
          onNew={() => setSheet({ type: "new" })}
          onSettings={project => setSheet({ type: "settings", project })}
        />
      )}
      {sheet?.type === "reply" && connected && <Dialog title="选择回复模型" close={()=>setSheet(null)}>
        <div className="dialog-body pick-list">
          {connected.agents.map(a => <button key={a.id} disabled={connected.savingModel} onClick={()=>{
            setDraft({agentId:a.id,reasoningEffort:undefined});setSheet(null);
          }}><span><strong>{a.modelId}</strong><small>{a.provider}{a.name!==a.modelId ? " · "+a.name : ""}</small></span>{a.id===draft.agentId && <Check size={15}/>}</button>)}
          {connected.defaultReady && <button onClick={()=>{setDraft({agentId:undefined,reasoningEffort:undefined});setSheet(null);}}>{connected.defaultModel}（默认）</button>}
          <button onClick={()=>setSheet({type:"settings",tab:"models"})}><Settings2 size={14}/>管理模型连接</button>
        </div>
      </Dialog>}
      {sheet?.type === "settings" && (
        <SettingsDialog
          initialSection={sheet.tab}
          project={sheet.project ?? connected?.data?.project}
          onModelsChanged={() => { void connected?.refreshAgents().catch(e => setNotice(e.message)); }}
          onOpenTask={id => {
            if (id !== connected?.id) location.assign(sessionUrl(id));
            else closeSettings();
          }}
          close={closeSettings}
        />
      )}
      {sheet?.type === "checkout" && connected && (
        <Dialog title="切换任务工作位置" icon={<GitBranch size={20} />} close={() => setSheet(null)}>
          <div className="dialog-body">
            <p>
              将任务私有目录切换到第 {num(sheet.id)} 轮的代码版本，并从这里继续对话。
            </p>
            <footer>
              <button className="outline" onClick={() => setSheet(null)}>
                保留预览
              </button>
              <button
                className="primary"
                disabled={checkingOut}
                onClick={() => {
                  setCheckingOut(true);
                  void connected
                    .checkout(sheet.id)
                    .then(() => {
                      inspect(null);
                      setSheet(null);
                    })
                    .catch((e) => setNotice(e.message))
                    .finally(() => setCheckingOut(false));
                }}
              >
                切换到此轮
              </button>
            </footer>
          </div>
        </Dialog>
      )}
      {sheet?.type === "target" && (
        <Dialog title="选择合并目标" icon={<GitMerge size={19} />} close={() => setSheet(null)}>
          <div className="dialog-body">
            <div className="pick-list">
              {task.turns
                .filter((n) => n.id !== sheet.id)
                .map((n) => (
                  <button key={n.id} onClick={() => openMerge(sheet.id, n.id)}>
                    <GitBranch size={15} />
                    <span>
                      #{num(n.id)}　{titleOf(n)}
                    </span>
                    <ChevronRight size={14} />
                  </button>
                ))}
            </div>
          </div>
        </Dialog>
      )}
      {connected && task.head && (sheet?.type==="merge" || sheet?.type==="undo" || sheet?.type==="apply") && (
        <LiveOperations key={JSON.stringify(sheet)} sessionId={task.id} kind={sheet.type==="apply"?"apply_to_project":sheet.type}
          sourceId={sheet.type==="merge"?sheet.from:sheet.id} targetId={sheet.type==="merge"?sheet.into:task.head}
          sourceLabel={"第 "+num(sheet.type==="merge"?sheet.from:sheet.id)+" 轮"} targetLabel={"第 "+num(sheet.type==="merge"?sheet.into:task.head)+" 轮"}
          projectPath={connected.data!.project.rootPath} revision={connected.data!.session.revision} onClose={()=>setSheet(null)}
          onDone={()=>{inspect(null);setSheet(null);void connected.refresh().catch(e=>setNotice(e.message));}}/>
      )}
      {connected && sheet?.type==="baseline" && <RecoverBaseline sessionId={task.id} close={()=>setSheet(null)} done={()=>{inspect(null);setSheet(null);void connected.refresh().catch(e=>setNotice(e.message));}}/>}
      {!connected && sheet?.type === "merge" && (
        <MergeDialog
          key={sheet.from + "/" + sheet.into}
          task={task}
          from={sheet.from}
          into={sheet.into}
          close={() => setSheet(null)}
          onMerge={doMerge}
        />
      )}
      {!connected && sheet?.type === "undo" && (
        <Dialog title="撤销本轮代码改动" icon={<Undo2 size={20} />} close={() => setSheet(null)}>
          <div className="dialog-body">
            <p>将从第 {num(sheet.id)} 轮创建新的反向改动，恢复到该轮开始时的代码。</p>
            <div className="merge-code">
              {task.turns
                .find((n) => n.id === sheet.id)
                ?.patches?.map((f) => (
                  <div key={f.path}>
                    {f.path}　+{f.deletions} −{f.additions}
                  </div>
                ))}
            </div>
            <footer>
              <button className="outline" onClick={() => setSheet(null)}>
                取消
              </button>
              <button className="primary" onClick={() => applyUndo(sheet.id)}>
                创建撤销轮次
              </button>
            </footer>
          </div>
        </Dialog>
      )}
    </div>
  );
}
