import { useEffect, useState, type FormEvent } from "react";
import { ArrowUpRight, FolderGit2, FolderPlus, MessagesSquare, X } from "lucide-react";
import type { AiZoneScanProposal, ProjectRecord, SessionRecord, ZoneKind, ZonePolicy } from "@qharness/shared";
import { api } from "../api";
import { ApprovalSetting } from "./PermissionControls";
import "./project-settings.css";

const zoneNames: Record<ZoneKind, string> = {
  readonly: "只读", workspace: "工作区", scratch: "临时区", hidden: "隐藏",
};

function FilePolicy({ project, onSave }: { project: ProjectRecord; onSave: (p: ProjectRecord) => void }) {
  const [proposal, setProposal] = useState<AiZoneScanProposal | null>(null);
  const [pattern, setPattern] = useState("");
  const [zone, setZone] = useState<ZoneKind>("readonly");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const policy = project.zonePolicy;

  async function scan() {
    setBusy(true);
    setError("");
    try { setProposal(await api.scanZones(project.id)); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function save(next: ZonePolicy) {
    setBusy(true);
    setError("");
    try {
      onSave((await api.updateZones(project.id, next)).project);
      setProposal(null);
      setPattern("");
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function addRule(e: FormEvent) {
    e.preventDefault();
    const path = pattern.trim().replaceAll("\\", "/");
    if (!path || busy) return;
    const rules = policy.rules.filter(r => r.source !== "user" || r.pattern.toLowerCase() !== path.toLowerCase());
    void save({ ...policy, rules: [...rules, {
      id: crypto.randomUUID(), pattern: path, zone, source: "user", reason: "工程设置",
      ...(zone === "scratch" ? { category: "temp" as const } : {}),
    }] });
  }
  const displayed = proposal ?? policy;
  return (
    <details className="project-file-policy">
      <summary>文件分区规则 <small>{policy.rules.length}</small></summary>
      <div className="project-rule-body">
        <div className="field-head">
          <span>{proposal ? "待应用建议" : "当前规则"} · 默认{zoneNames[displayed.defaultZone]}</span>
          {!proposal && <button className="quiet-link" disabled={busy} onClick={() => void scan()}>扫描分区建议</button>}
        </div>
        {proposal && <p>{proposal.summary}{proposal.warning && " · " + proposal.warning}</p>}
        {displayed.rules.length > 0 && <ul className="project-rule-list">
          {displayed.rules.map(r => <li key={r.id}><code title={r.reason}>{r.pattern}</code><span>{zoneNames[r.zone]}</span></li>)}
        </ul>}
        {proposal ? <div className="project-setting-actions">
          <button className="outline" disabled={busy} onClick={() => setProposal(null)}>取消</button>
          <button className="primary" disabled={busy} onClick={() => void save({
            version: 1, defaultZone: proposal.defaultZone, rules: proposal.rules, cmakePresets: proposal.cmakePresets,
          })}>应用建议</button>
        </div> : <form className="project-rule-form" onSubmit={addRule}>
          <label>路径或匹配规则<input value={pattern} onChange={e => setPattern(e.target.value)} placeholder="例如 src/**" /></label>
          <label>分区<select value={zone} onChange={e => setZone(e.target.value as ZoneKind)}>
            {Object.entries(zoneNames).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select></label>
          <button className="outline" disabled={!pattern.trim() || busy}>保存规则</button>
        </form>}
        {error && <p role="alert">{error}</p>}
      </div>
    </details>
  );
}

function ProjectDetail({ project, onOpenTask, onSave }: {
  project: ProjectRecord; onOpenTask: (id: string) => void; onSave: (p: ProjectRecord) => void;
}) {
  const [sessions, setSessions] = useState<SessionRecord[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api.listSessions(project.id)
      .then(r => { if (active) setSessions(r.sessions); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [project.id]);
  return (
    <div className="project-detail">
      <div>
        <h3>工程任务</h3>
        {error ? <p role="alert">{error}</p> : sessions?.length ? <div className="pick-list project-task-list">
          {sessions.map(s => <button key={s.id} onClick={() => onOpenTask(s.id)}>
            <MessagesSquare size={15} /><span>{s.title}</span>
            {s.id === project.activeSessionId && <small>最近打开</small>}<ArrowUpRight size={14} />
          </button>)}
        </div> : <p>{sessions ? "这个工程还没有任务。" : "正在读取任务…"}</p>}
      </div>
      <ApprovalSetting projectId={project.id} />
      <FilePolicy project={project} onSave={onSave} />
    </div>
  );
}

export function ProjectSettings({ initialProject, onOpenTask, openAfterImport }: {
  initialProject?: ProjectRecord; onOpenTask: (id: string) => void; openAfterImport?: boolean;
}) {
  const [projects, setProjects] = useState<ProjectRecord[]>(initialProject ? [initialProject] : []);
  const [selectedId, setSelectedId] = useState(initialProject?.id ?? "");
  const [loading, setLoading] = useState(true);
  const [showImport, setShowImport] = useState(false);
  const [root, setRoot] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api.listProjects().then(({projects: rows}) => {
      if (!active) return;
      setProjects(rows);
      setSelectedId(current => rows.some(p => p.id === current) ? current : rows[0]?.id ?? "");
      if (!rows.length) setShowImport(true);
    }).catch(e => { if (active) setError(e.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  const project = projects.find(p => p.id === selectedId);
  async function importProject(e: FormEvent) {
    e.preventDefault();
    if (!root.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const {project, session} = await api.createProject(root.trim(), name.trim() || undefined);
      if (openAfterImport) { onOpenTask(session.id); return; }
      setProjects(all => [project, ...all.filter(p => p.id !== project.id)]);
      setSelectedId(project.id);
      setShowImport(false);
      setRoot("");
      setName("");
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return (
    <div className="dialog-body project-settings">
      <div className="field-head">
        <h3>本地工程</h3>
        {!showImport && <button className="outline" disabled={loading} onClick={() => setShowImport(true)}><FolderPlus size={15} />导入工程</button>}
        {showImport && projects.length > 0 && <button className="quiet-link" disabled={busy} onClick={() => {setShowImport(false);setError("");}}><X size={14} />取消导入</button>}
      </div>
      {showImport && <form className="project-import" onSubmit={importProject}>
        <label>工程目录<input value={root} onChange={e => setRoot(e.target.value)} placeholder="F:\Projects\MyProject" required /></label>
        <label>显示名称（可选）<input value={name} onChange={e => setName(e.target.value)} placeholder="默认使用目录名" /></label>
        <div className="project-setting-actions"><button className="primary" disabled={busy || !root.trim()}>{busy ? "正在导入…" : "确认导入"}</button></div>
      </form>}
      {error && <p role="alert">{error}</p>}
      {!project && loading && <p>正在读取工程…</p>}
      {project && <>
        <label className="project-select">已导入的工程
          <select value={project.id} onChange={e => setSelectedId(e.target.value)}>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <div className="project-directory"><FolderGit2 size={15}/><code>{project.rootPath}</code></div>
        <ProjectDetail key={project.id} project={project} onOpenTask={onOpenTask}
          onSave={saved => setProjects(rows => rows.map(p => p.id === saved.id ? saved : p))} />
      </>}
    </div>
  );
}
