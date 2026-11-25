import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  FolderGit2,
  Layers2,
  MessagesSquare,
  Monitor,
  Settings2,
} from "lucide-react";
import type { ProjectRecord, SessionRecord } from "@qharness/shared";
import { api } from "../api";
import { Dialog } from "./Dialogs";
import { sessionUrl } from "./connected";

export function WorkspacePicker({
  close,
  initialProject,
  sessionId,
  onNew,
}: {
  close: () => void;
  initialProject?: ProjectRecord;
  sessionId?: string | null;
  onNew?: () => void;
}) {
  const [projects, setProjects] = useState<ProjectRecord[]>([]),
    [project, setProject] = useState(initialProject);
  const [sessions, setSessions] = useState<SessionRecord[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState("");
  useEffect(() => {
    let selected = true;
    setLoading(true);
    setError("");
    const req = project
      ? api.listSessions(project.id).then((r) => {
          if (selected) setSessions(r.sessions);
        })
      : api.listProjects().then((r) => {
          if (selected) setProjects(r.projects);
        });
    void req
      .catch((e) => {
        if (selected) setError(e.message);
      })
      .finally(() => {
        if (selected) setLoading(false);
      });
    return () => {
      selected = false;
    };
  }, [project]);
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
          <a className="workspace-current" href="/">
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
        {loading ? (
          <p>正在读取…</p>
        ) : error ? (
          <p role="alert">无法读取工程服务。{error}</p>
        ) : (
          <div className="pick-list">
            {project ? (
              sessions.length ? (
                sessions.map((s) => (
                  <a key={s.id} href={sessionUrl(s.id)}>
                    <MessagesSquare size={16} />
                    <span>{s.title}</span>
                    {sessionId === s.id ? <Check size={14} /> : <ChevronRight size={14} />}
                  </a>
                ))
              ) : (
                <p>这个工程还没有任务。</p>
              )
            ) : projects.length ? (
              projects.map((p) => (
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
              <p>还没有导入工程。</p>
            )}
          </div>
        )}
        <footer>
          {project && initialProject?.id === project.id && onNew && (
            <button className="primary" onClick={onNew}>
              新建任务
            </button>
          )}
          <a className="outline" href="?view=tools">
            <Settings2 size={14} />
            工程与模型
            <ArrowUpRight size={13} />
          </a>
        </footer>
      </div>
    </Dialog>
  );
}
