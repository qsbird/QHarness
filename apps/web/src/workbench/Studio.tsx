import { useEffect, useRef, useState } from "react";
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
import { Composer, freshDraft, type Draft } from "./Composer";
import { Dialog, MergeDialog, NewTaskDialog, StageDialog } from "./Dialogs";
import { useConnectedSession, sessionUrl, saveWorkflow } from "./connected";
import { WorkspacePicker } from "./WorkspacePicker";
import { api } from "../api";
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

type Sheet =
  | { type: "new" | "stages" | "tasks" | "project" }
  | { type: "merge"; from: string; into: string }
  | { type: "target" | "undo" | "checkout"; id: string }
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
  const id = new URLSearchParams(location.search).get("session");
  const connected = useConnectedSession(id);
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
          <a className="quiet-link" href="/">
            返回示例工作台
          </a>
        </div>
      </div>
    );
  return <Workbench connected={id ? connected : undefined} />;
}
function Workbench({ connected }: { connected?: ReturnType<typeof useConnectedSession> }) {
  const [lib, setLib] = useState(loadLibrary),
    [drafts, setDrafts] = useState<Drafts>(() => readLocal(draftKey, {}));
  const [theme, setTheme] = useState<"light" | "dark">(() => readLocal(themeKey, "light"));
  const [peek, setPeek] = useState<string | null>(null),
    [tab, setTab] = useState<"chat" | "diff">("chat");
  const [sheet, setSheet] = useState<Sheet>(null),
    [menu, setMenu] = useState<NodeMenu | null>(null);
  const [mobileTree, setMobileTree] = useState(false),
    [collapsed, setCollapsed] = useState(false),
    [history, setHistory] = useState(false);
  const [notice, setNotice] = useState("");
  const [checkingOut, setCheckingOut] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null),
    scroller = useRef<HTMLDivElement>(null);
  const task = connected?.task ?? lib.tasks.find((t) => t.id === lib.current)!,
    selected = peek && task.turns.some((n) => n.id === peek) ? peek : task.head;
  const node = task.turns.find((n) => n.id === selected),
    preview = selected !== task.head;
  const key = task.id + "/" + (selected ?? "root"),
    draft = drafts[key] ?? freshDraft();
  const path = chain(task.turns, selected),
    past = path.slice(0, -1);
  const stageLabel = task.preset.stages[task.stage] ?? "已完成",
    num = (id: string) => numberOf(task.turns, id);
  const stageTotal = task.preset.stages.length;
  const unresolved = node?.discussion && !node.discussion.choice && node.discussion.phase !== "stopped";
  const blocked = connected?.sending
    ? "正在发送…"
    : connected?.running
      ? "模型正在运行…"
      : unresolved
        ? node?.discussion?.phase === "ready"
          ? "先选择本轮采纳的结果…"
          : "本轮双模型讨论进行中…"
        : node?.proposal?.status === "pending"
          ? "先处理上方的拟议小改…"
          : "";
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
    setHistory(false);
    scroller.current?.scrollTo({ top: 0 });
  }, [selected, task.id, tab]);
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
    setDrafts((d) => ({ ...d, [at]: { ...(d[at] ?? freshDraft()), ...values } }));
  }
  function inspect(id: string | null) {
    setPeek(id);
    setTab("chat");
    setMenu(null);
    setMobileTree(false);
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
    if (preview || blocked) return;
    const raw = draft.text.trim(),
      command = /^\/discuss(?:\s+|$)/i.test(raw);
    if (connected) {
      if (!raw) return;
      if (command) {
        setNotice("单轮双模型讨论目前可在本地示例中体验。");
        return;
      }
      const prompt = draft.anchor
        ? "针对 " +
          anchorName(draft.anchor) +
          "（" +
          draft.anchor.path +
          "）\n" +
          draft.anchor.text +
          "\n\n" +
          raw
        : raw;
      void connected
        .send(selected, prompt, draft.agentId, draft.branch)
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
        .catch((e) => setNotice(e.message));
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
      agentName: "示例模型 " + draft.model,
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
      const prompt =
        "请只评审这一轮的代码改动，给出具体文件、行号和理由，保持文件原样。\n\n" +
        target.patches.map((f) => f.path + "\n" + f.patch).join("\n\n");
      void connected
        .send(id, prompt, draft.agentId, "评审支线")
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
    if (connected) {
      setNotice("拖拽合并目前可在本地示例中体验。");
      return;
    }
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
        const { session } = await api.createSession(connected.data.project.id, t.title);
        saveWorkflow(session.id, { preset: t.preset, stage: 0 });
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
    return (
      <ConversationTurn
        key={n.id}
        task={task}
        turn={n}
        anchor={draft.anchor}
        changesOnly={changesOnly}
        onAnchor={pick}
        onInspect={inspect}
        onReview={() => review(n.id)}
        onChoose={choose}
        onPhase={phase}
        onProposal={proposal}
      />
    );
  }
  const menuNode = menu ? task.turns.find((n) => n.id === menu.id) : null;
  return (
    <div
      className={
        "qh-app " + (collapsed ? "sidebar-collapsed " : "") + (mobileTree ? "drawer-open" : "")
      }
      data-theme={theme}
    >
      {mobileTree && (
        <button className="drawer-shade" aria-label="关闭侧栏" onClick={() => setMobileTree(false)} />
      )}
      <aside className="sidebar" inert={!!sheet}>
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
            新建任务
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
          <a className="tools-link" href="?view=tools">
            <Settings2 size={16} />
            工程与模型
            <ArrowUpRight size={13} />
          </a>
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
                {tab === "chat" && history && (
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
                {turnView(node, tab === "diff")}
              </>
            )}
          </div>
        </div>
        <div className="composer-wrap inner">
          <Composer
            task={task}
            selected={selected}
            draft={draft}
            isPreview={preview}
            blocked={blocked}
            field={field}
            update={setDraft}
            send={send}
            onReturn={() => inspect(null)}
            onCheckout={() => selected && checkout(selected)}
            live={
              connected
                ? {
                    agents: connected.agents,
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
            {!connected && (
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
            )}
            <button disabled={!menuNode.patches?.length} onClick={() => review(menu.id)}>
              <MessageSquareText />
              评审本轮
            </button>
            {!connected && (
              <button
                disabled={!menuNode.patches?.length}
                onClick={() => {
                  setSheet({ type: "undo", id: menu.id });
                  setMenu(null);
                }}
              >
                <Undo2 />
                撤销本轮改动…
              </button>
            )}
          </div>
        </>
      )}
      {sheet?.type === "new" && (
        <NewTaskDialog
          custom={lib.custom}
          close={() => setSheet(null)}
          onCreate={newTask}
          onSave={(p) =>
            setLib((l) => ({ ...l, custom: [...l.custom.filter((c) => c.id !== p.id), p] }))
          }
        />
      )}
      {sheet?.type === "stages" && (
        <StageDialog
          task={task}
          close={() => setSheet(null)}
          onStage={(stage) => {
            if (connected) connected.stage(stage);
            else changeTask((t) => ({ ...t, stage }));
            setSheet(null);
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
        />
      )}
      {sheet?.type === "checkout" && connected && (
        <Dialog title="切换工程工作位置" icon={<GitBranch size={20} />} close={() => setSheet(null)}>
          <div className="dialog-body">
            <p>
              将工程目录中的工作文件切换到第 {num(sheet.id)}{" "}
              轮的代码版本。只想阅读对话时，可以保留当前预览。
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
      {sheet?.type === "merge" && (
        <MergeDialog
          key={sheet.from + "/" + sheet.into}
          task={task}
          from={sheet.from}
          into={sheet.into}
          close={() => setSheet(null)}
          onMerge={doMerge}
        />
      )}
      {sheet?.type === "undo" && (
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
