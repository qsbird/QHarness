import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  BookOpen,
  Check,
  ChevronRight,
  Circle,
  CircleDot,
  FileCode2,
  GitMerge,
  ListChecks,
  Pencil,
  Plus,
  X,
} from "lucide-react";
import {
  ancestors,
  createTask,
  lineChanges,
  mergeLines,
  numberOf,
  presets,
  sourceAt,
  titleOf,
  type Preset,
  type Task,
} from "./model";
import { presetIcons } from "./TurnContent";

export function Dialog({
  title,
  icon,
  children,
  close,
  className,
}: {
  title: string;
  icon?: ReactNode;
  children: ReactNode;
  close: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null),
    titleId = useId();
  const onClose = useRef(close);
  onClose.current = close;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const box = ref.current!;
    (box.querySelector<HTMLElement>("[data-initial]") ?? box).focus();
    function key(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose.current();
      }
      if (e.key === "Tab") {
        const all = Array.from(
          box.querySelectorAll<HTMLElement>(
            "button:not([disabled]), input, textarea, select, a[href], [tabindex='0']",
          ),
        ).filter((el) => el.getClientRects().length);
        if (!all.length) return;
        if (e.shiftKey && (document.activeElement === all[0] || document.activeElement === box)) {
          e.preventDefault();
          all.at(-1)?.focus();
        } else if (!e.shiftKey && document.activeElement === all.at(-1)) {
          e.preventDefault();
          all[0]?.focus();
        }
      }
    }
    box.addEventListener("keydown", key);
    return () => {
      box.removeEventListener("keydown", key);
      previous?.focus();
    };
  }, []);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className={className ? "studio-dialog " + className : "studio-dialog"}
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header>
          {icon}
          <h2 id={titleId}>{title}</h2>
          <button className="icon" aria-label="关闭弹窗" onClick={close}>
            <X size={18} />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}
export function NewTaskDialog({
  custom,
  close,
  onCreate,
  onSave,
}: {
  custom: Preset[];
  close: () => void;
  onCreate: (task: Task) => Promise<void> | void;
  onSave: (preset: Preset) => Promise<void>|void;
}) {
  const [title, setTitle] = useState(""),
    [selected, setSelected] = useState(presets[0]!.id);
  const [edit, setEdit] = useState<Preset | null>(null),
    [stages, setStages] = useState("");
  const items = [...presets, ...custom],
    preset = items.find((p) => p.id === selected) ?? presets[0]!;
  const [creating, setCreating] = useState(false);
  const [error,setError]=useState("");
  function editPreset(p?: Preset) {
    setEdit(p ? { ...p } : {...preset,id:crypto.randomUUID(),version:undefined,name:preset.name+" 副本"});
    setStages((p??preset).stages.join("、"));
  }
  return (
    <Dialog
      title={edit ? "编辑工作流预设" : "新建任务"}
      icon={edit ? <ListChecks size={21} /> : <Plus size={21} />}
      close={close}
    >
      {edit ? (
        <form
          className="dialog-body"
          onSubmit={async (e) => {
            e.preventDefault();
            const next = {
              ...edit,
              name: edit.name.trim(),
              stages: stages
                .split(/[、,，\n]/)
                .map((v) => v.trim())
                .filter(Boolean),
              guide: edit.guide.trim(),
            };
            if (!next.name || !next.stages.length) return;
            try{await onSave(next);}catch(e){setError(e instanceof Error?e.message:String(e)); return;}
            setSelected(next.id);
            setEdit(null);
          }}
        >
          <label>
            预设名称
            <input
              value={edit.name}
              required
              onChange={(e) => setEdit({ ...edit, name: e.target.value })}
              placeholder="例如：性能调查"
            />
          </label>
          {error&&<p role="alert">{error}</p>}
          <label>
            阶段顺序
            <input
              required
              value={stages}
              onChange={(e) => setStages(e.target.value)}
              placeholder="建立基准、定位瓶颈、验证"
            />
          </label>
          <label>
            工作指引
            <textarea
              rows={3}
              value={edit.guide}
              onChange={(e) => setEdit({ ...edit, guide: e.target.value })}
              placeholder="创建任务时带入的工作流说明"
            />
          </label>
          <footer>
            <button type="button" className="outline" onClick={() => setEdit(null)}>
              返回
            </button>
            <button
              className="primary"
              disabled={!edit.name.trim() || !stages.split(/[、,，\n]/).some((v) => v.trim())}
            >
              保存预设
            </button>
          </footer>
        </form>
      ) : (
        <form
          className="dialog-body"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!title.trim() || creating) return;
            setCreating(true);
            try {
              await onCreate(createTask(title.trim(), preset));
            } finally {
              setCreating(false);
            }
          }}
        >
          <label>
            任务名称
            <input
              data-initial
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="这次要解决什么问题？"
            />
          </label>
          <div className="field-head">
            <strong>工作流预设</strong>
            <button type="button" className="quiet-link" onClick={() => editPreset()}>
              <Plus size={13} />
              自定义预设
            </button>
          </div>
          <div className="preset-list">
            {items.map((p) => (
              <button
                className={p.id === selected ? "selected" : ""}
                key={p.id}
                aria-pressed={p.id === selected}
                type="button"
                onClick={() => setSelected(p.id)}
              >
                {presetIcons[p.id] ?? <ListChecks size={18} />}
                <span>{p.name}</span>
                {p.id === selected && <Check size={13} />}
              </button>
            ))}
          </div>
          <div className="preset-detail">
            <div className="field-head">
              <strong>{preset.name}</strong>
              {custom.some((p) => p.id === selected) && (
                <button type="button" className="quiet-link" onClick={() => editPreset(preset)}>
                  <Pencil size={13} />
                  编辑
                </button>
              )}
            </div>
            <div className="stage-trail">
              {preset.stages.map((s, i) => (
                <span key={i}>
                  {i > 0 && <ChevronRight size={12} />} {s}
                </span>
              ))}
            </div>
            <p>{preset.guide}</p>
          </div>
          <footer>
            <button type="button" className="outline" onClick={close}>
              取消
            </button>
            <button className="primary" disabled={!title.trim() || creating}>
              {creating ? "正在创建…" : "创建任务"}
              <ChevronRight size={14} />
            </button>
          </footer>
        </form>
      )}
    </Dialog>
  );
}
export function StageDialog({
  task,
  close,
  onStage,
}: {
  task: Task;
  close: () => void;
  onStage: (i:number,action?:string,presetId?:string) => void;
}) {
  const [stage, setStage] = useState(task.stage);
  const [newPreset,setNewPreset]=useState("feature");
  return (
    <Dialog title="任务工作流" icon={<ListChecks size={21} />} close={close}>
      <div className="dialog-body">
        <div className="preset-detail">
          <strong>{task.preset.name}</strong>
          <p>{task.preset.guide}</p>
        </div>
        <div className="stage-options">
          {task.preset.id==="unset" && <label>选择预设<select value={newPreset} onChange={e=>setNewPreset(e.target.value)}>{presets.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
          {task.preset.stages.map((s, i) => (
            <button
              key={i}
              aria-pressed={stage === i}
              className={stage === i ? "selected" : ""}
              onClick={() => setStage(i)}
            >
              {i < stage ? (
                <Check size={16} />
              ) : i === stage ? (
                <CircleDot size={16} />
              ) : (
                <Circle size={15} />
              )}
              <span>{s}</span>
              <small>{i < stage ? task.stageStatuses?.[i]==="skipped"?"已跳过":"已完成" : i === stage ? "进行中" : "待进行"}</small>
            </button>
          ))}
          <button
            aria-pressed={stage === task.preset.stages.length}
            className={stage === task.preset.stages.length ? "selected" : ""}
            onClick={() => setStage(task.preset.stages.length)}
          >
            <Check size={16} />
            <span>完成全部阶段</span>
          </button>
        </div>
        <footer>
          <button className="outline" onClick={close}>
            取消
          </button>
          {stage<task.preset.stages.length && <button className="outline" onClick={()=>onStage(Math.min(task.stage+1,task.preset.stages.length),"skip")}>跳过当前阶段</button>}
          <button className="primary" onClick={() => onStage(stage,stage<task.stage?"reopen":"set",task.preset.id==="unset"?newPreset:undefined)}>
            保存阶段
          </button>
        </footer>
        {stage<task.stage&&<p>重新打开后，其后的阶段将回到待进行。</p>}
        {!!task.stageHistory?.length&&<details><summary>阶段历史</summary>{task.stageHistory.map((h,i)=><p key={i}>{new Date(h.at).toLocaleString()} · {h.stageId} · {h.action}</p>)}</details>}
      </div>
    </Dialog>
  );
}
export function MergeDialog({
  task,
  from,
  into,
  close,
  onMerge,
}: {
  task: Task;
  from: string;
  into: string;
  close: () => void;
  onMerge: (withCode: boolean, lines: string[]) => void;
}) {
  const [code, setCode] = useState(false);
  const source = task.turns.find((n) => n.id === from)!,
    target = task.turns.find((n) => n.id === into)!;
  const left = ancestors(task, from, true),
    right = ancestors(task, into, true);
  const base = [...task.turns].reverse().find((n) => left.has(n.id) && right.has(n.id));
  const targetLines = sourceAt(task, into),
    result = mergeLines(sourceAt(task, base?.id ?? null), targetLines, sourceAt(task, from));
  const changes = result ? lineChanges(targetLines, result).filter((r) => r.kind !== " ") : [];
  return (
    <Dialog title="合并到会话节点" icon={<GitMerge size={20} />} close={close}>
      <div className="dialog-body">
        <div className="merge-route">
          <strong>
            #{numberOf(task.turns, from)} {titleOf(source)}
          </strong>
          <ChevronRight size={16} />
          <strong>
            #{numberOf(task.turns, into)} {titleOf(target)}
          </strong>
        </div>
        <div className="preset-list merge-options">
          <button className={!code ? "selected" : ""} onClick={() => setCode(false)}>
            <BookOpen size={17} />
            只引用结论
          </button>
          <button className={code ? "selected" : ""} onClick={() => setCode(true)}>
            <FileCode2 size={17} />
            合入代码与结论
          </button>
        </div>
        {code ? (
          !result ? (
            <p className="notice">两条分支修改了相同位置。可以先引用结论，再逐行调整。</p>
          ) : changes.length ? (
            <pre className="merge-code">{changes.map((r) => r.kind + " " + r.text).join("\n")}</pre>
          ) : (
            <p>两个版本之间没有需要合入的代码。</p>
          )
        ) : (
          <p className="preset-detail">
            {source.discussion?.choice
              ? "引用该轮采纳的 " + source.discussion.choice + " 结论。"
              : source.body || titleOf(source)}
          </p>
        )}
        <footer>
          <button className="outline" onClick={close}>
            取消
          </button>
          <button
            className="primary"
            disabled={code && !result}
            onClick={() => onMerge(code, code ? result! : targetLines)}
          >
            确认合并
          </button>
        </footer>
      </div>
    </Dialog>
  );
}
