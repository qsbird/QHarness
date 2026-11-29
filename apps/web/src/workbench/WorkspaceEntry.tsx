import { useEffect, useState } from "react";
import { FolderOpen, RotateCw } from "lucide-react";
import { api } from "../api";
import { Mark } from "./ConversationTurn";
import { ProjectSettings } from "./ProjectSettings";
import { SettingsDialog } from "./SettingsDialog";
import { readLocal } from "./model";

// The URL contains only a one-time identifier. Prompt text stays in this browser tab.
export function enterWorkspace(text: string) {
  const url = new URL(location.protocol === "file:" ? "http://127.0.0.1:3840/" : location.pathname, location.href);
  url.searchParams.set("choose", "1");
  if (text.trim() && url.origin === location.origin) {
    const token = crypto.randomUUID();
    sessionStorage.setItem("qh.transfer." + token, text);
    url.searchParams.set("draft", token);
  }
  location.assign(url.href);
}

export function WorkspaceEntry() {
  const params = new URLSearchParams(location.search);
  const choose = params.has("choose");
  const [state, setState] = useState<"loading" | "choose" | "offline">("loading");
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [settings, setSettings] = useState(params.get("view") === "tools");
  function open(id: string, replace = false) {
    const url = new URL(location.href);
    url.searchParams.delete("choose");
    url.searchParams.set("session", id);
    if (replace) location.replace(url.href);
    else location.assign(url.href);
  }
  useEffect(() => {
    let active = true;
    setState("loading");
    void api.listProjects().then(({ projects }) => {
      if (!active) return;
      const saved = readLocal<string | null>("qharness.last-project", null);
      const recent = projects.find(p => p.id === saved && p.activeSessionId) ?? projects.find(p => p.activeSessionId);
      if (recent?.activeSessionId && !choose) open(recent.activeSessionId, true);
      else setState("choose");
    }).catch(e => {
      if (active) { setError(e.message); setState("offline"); }
    });
    return () => { active = false; };
  }, [attempt, choose]);
  return <main className="qh-app load-app workspace-entry" data-theme={readLocal("qharness.workbench.theme", "light")}>
    <div className="entry-card">
      <div className="entry-brand"><Mark/> QHarness</div>
      <h1>{state === "loading" ? "正在打开工程…" : state === "offline" ? "无法连接工程服务" : "打开工程"}</h1>
      {state === "choose" && <>
        <p>选择任务继续开发，或导入本地工程目录。</p>
        <ProjectSettings onOpenTask={open} openAfterImport />
      </>}
      {state === "offline" && <>
        <p role="alert">{error}</p>
        <p>在 QHarness 目录运行 <code>npm run qh -- doctor</code> 后重试。</p>
        <button className="primary" onClick={() => setAttempt(n => n + 1)}><RotateCw size={14}/> 重试连接</button>
      </>}
      {state !== "loading" && <div className="entry-links">
        {state === "choose" && <button className="quiet-link" onClick={() => setSettings(true)}><FolderOpen size={14}/> 工程与模型</button>}
        <a className="quiet-link" href="?demo=1">查看本地演示</a>
      </div>}
    </div>
    {state === "choose" && settings && <SettingsDialog initialSection={params.get("tab") === "models" ? "models" : "project"}
      onOpenTask={open} onModelsChanged={() => {}} close={() => setSettings(false)}/>}
  </main>;
}
