import { useEffect, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  FolderGit2,
  Layers2,
  MessagesSquare,
  Monitor,
  Settings2,
} from "lucide-react";
import type { ProjectRecord } from "@qharness/shared";
import { api,req } from "../api";
import { Dialog } from "./Dialogs";
import { sessionUrl } from "./connected";
import { ApprovalSetting } from "./PermissionControls";

type TaskSummary = {
  id: string; title: string; activeNodeId: string | null; recentAt: number;
  status: "idle" | "running" | "failed" | "waiting"; statusNodeId: string | null;
};
const statusLabel = {idle:"", running:"运行中", failed:"执行失败", waiting:"等待授权"};

export function WorkspacePicker({
  close,
  initialProject,
  sessionId,
  onNew,
  onSettings,
}: {
  close: () => void;
  initialProject?: ProjectRecord;
  sessionId?: string | null;
  onNew?: () => void;
  onSettings: (project?: ProjectRecord) => void;
}) {
  const [projects, setProjects] = useState<ProjectRecord[]>([]),
    [project, setProject] = useState(initialProject);
  const [sessions, setSessions] = useState<TaskSummary[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    let active = true;
    setQuery("");
    setLoading(true);
    setError("");
    const refresh = async () => {
      try {
        if (project) {
          const {sessions} = await req<{sessions: TaskSummary[]}>("/api/projects/" + project.id + "/task-summaries");
          if (active) setSessions(sessions);
        } else {
          const {projects} = await api.listProjects();
          if (active) setProjects(projects);
        }
        if (active) setError("");
      } catch (e) { if (active) setError(e instanceof Error ? e.message : String(e)); }
      finally { if (active) setLoading(false); }
    };
    let timer: number;
    const poll = async () => {
      await refresh();
      if (active && project) timer = window.setTimeout(poll, 5000);
    };
    void poll();
    return () => {active = false; window.clearTimeout(timer);};
  }, [project]);
  const search = query.trim().toLocaleLowerCase();
  const visibleTasks = sessions.filter(s => (s.title + " " + statusLabel[s.status]).toLocaleLowerCase().includes(search));
  const visibleProjects = projects.filter(p => (p.name + " " + p.rootPath).toLocaleLowerCase().includes(search));
  return (
    <Dialog
      title={project ? "切换工程任务" : "工作区"}
      icon={project ? <Layers2 size={20} /> : <FolderGit2 size={20} />}
      close={close}
    >
      <div className="dialog-body">
        {project ? (
          <>
            <button className="quiet-link" onClick={() => setProject(undefined)}>
              <ChevronLeft size={14} />
              全部工作区
            </button>
            <strong>{project.name}</strong>

          </>
        ) : (
          <a className="workspace-current" href="?demo=1">
            <Monitor size={17} />
            <span>
              <strong>sample-cpp-cmake</strong>
              <small>本地示例 · 在浏览器内保存</small>
            </span>
            {!sessionId && <Check size={15} />}
          </a>
        )}
        {!project && (
          <div className="field-head">
            <strong>已导入的工程</strong>
          </div>
        )}
        <input type="search" className="workspace-search" aria-label={project ? "搜索工程任务" : "搜索工程"}
          placeholder={project ? "搜索任务名称或状态…" : "搜索工程名称或目录…"} value={query} onChange={e=>setQuery(e.target.value)} />
        {loading ? (
          <p>正在读取…</p>
        ) : error ? (
          <p role="alert">无法读取工程服务。{error}</p>
        ) : (
          <div className="pick-list">
            {project ? (
              visibleTasks.length ? (
                visibleTasks.map((s) => (
                  <a key={s.id} href={sessionUrl(s.id) + (s.status !== "idle" && s.statusNodeId ? "&turn=" + encodeURIComponent(s.statusNodeId) : "")}>
                    <MessagesSquare size={16} />
                    <span><strong>{s.title}</strong><small>{[statusLabel[s.status], project.activeSessionId === s.id ? "最近打开" : "", new Date(s.recentAt).toLocaleString()].filter(Boolean).join(" · ")}</small></span>
                    {sessionId === s.id ? <Check size={14} /> : <ChevronRight size={14} />}
                  </a>
                ))
              ) : (
                <p>{sessions.length ? "没有匹配的任务。" : "这个工程还没有任务。"}</p>
              )
            ) : visibleProjects.length ? (
              visibleProjects.map((p) => (
                <button key={p.id} onClick={() => setProject(p)}>
                  <FolderGit2 size={16} />
                  <span>
                    <strong>{p.name}</strong>
                    <small>{p.rootPath}</small>
                  </span>
                  <ChevronRight size={14} />
                </button>
              ))
            ) : (
              <p>{projects.length ? "没有匹配的工程。" : "还没有导入工程。"}</p>
            )}
          </div>
        )}
        {project && <details><summary>工程授权设置</summary><ApprovalSetting projectId={project.id}/></details>}
        <footer>
          {project && initialProject?.id === project.id && onNew && (
            <button className="primary" onClick={onNew}>
              新建任务
            </button>
          )}
          <button className="outline" onClick={() => onSettings(project)}>
            <Settings2 size={14} />
            工程与模型
          </button>
        </footer>
      </div>
    </Dialog>
  );
}
