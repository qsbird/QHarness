import { useState } from "react";
import type {
  AgentProfile,
  CreateAgentProfileInput,
  DeepSeekSettings,
  ProjectRecord,
  SessionRecord,
  UpdateAgentProfileInput,
} from "@qharness/shared";
import { AgentPoolModal } from "./AgentPoolModal.js";

interface TopBarProps {
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  sessions: SessionRecord[];
  activeSession: SessionRecord | null;
  settings: DeepSeekSettings | null;
  agents: AgentProfile[];
  onSelectProject: (projectId: string) => void;
  onImportProject: (rootPath: string, name?: string) => Promise<void>;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: () => Promise<void>;
  onSaveSettings: (next: Partial<DeepSeekSettings>) => Promise<void>;
  onCreateAgent: (input: CreateAgentProfileInput) => Promise<void>;
  onUpdateAgent: (id: string, input: UpdateAgentProfileInput) => Promise<void>;
  onDeleteAgent: (id: string) => Promise<void>;
  onRefreshAgents: () => Promise<void>;
}

const PRESET_MODELS = ["deepseek-flash", "deepseek-v4-pro", "deepseek-chat", "deepseek-reasoner"];

export function TopBar(props: TopBarProps) {
  const [showImport, setShowImport] = useState(false);
  const [importPath, setImportPath] = useState("F:\\Coding\\QHarness\\fixtures\\sample-cpp-cmake");
  const [importName, setImportName] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [baseUrlInput, setBaseUrlInput] = useState(props.settings?.baseUrl ?? "https://api.deepseek.com");
  const [modelIdInput, setModelIdInput] = useState(props.settings?.modelId ?? "deepseek-flash");
  const [thinkingEnabled, setThinkingEnabled] = useState(props.settings?.thinkingEnabled ?? true);
  const [maxStepsInput, setMaxStepsInput] = useState<number>(props.settings?.maxSteps ?? 0);
  const [showAgentPool, setShowAgentPool] = useState(false);
  const [busy, setBusy] = useState(false);

  const openSettings = () => {
    setBaseUrlInput(props.settings?.baseUrl ?? "https://api.deepseek.com");
    setModelIdInput(props.settings?.modelId ?? "deepseek-flash");
    setThinkingEnabled(props.settings?.thinkingEnabled ?? true);
    setMaxStepsInput(props.settings?.maxSteps ?? 0);
    setApiKeyInput("");
    setShowSettings(true);
  };

  return (
    <header className="topbar">
      <div className="topbar-group">
        <a className="brand" href={props.activeSession ? "/?session="+encodeURIComponent(props.activeSession.id) : "/"} title="返回会话工作台">QHarness</a>
        <select
          className="select"
          value={props.activeProject?.id ?? ""}
          onChange={(e) => e.target.value && props.onSelectProject(e.target.value)}
        >
          {props.projects.length === 0 && <option value="">未导入项目</option>}
          {props.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.rootPath})
            </option>
          ))}
        </select>
        <button className="btn" onClick={() => setShowImport(true)}>
          + 导入项目
        </button>

        {props.activeProject && (
          <>
            <select
              className="select"
              value={props.activeSession?.id ?? ""}
              onChange={(e) => e.target.value && props.onSelectSession(e.target.value)}
            >
              {props.sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
            <button className="btn" onClick={() => void props.onCreateSession()}>
              + 新会话
            </button>
          </>
        )}

        {props.activeSession && (
          <span className="badge badge-accent">分支: {props.activeSession.activeBranchName}</span>
        )}
      </div>

      <div className="topbar-group">
        <span className={`badge ${props.settings?.hasApiKey ? "badge-workspace" : "badge-scratch"}`}>
          {props.settings?.modelId ?? "deepseek-flash"} ·{" "}
          {props.settings?.hasApiKey ? "API Key 已就绪" : "未配置 Key"}
        </span>
        <button className="btn" onClick={() => setShowAgentPool(true)}>
          多 Agent 池 ({props.agents.filter((a) => a.enabled).length})
        </button>
        <button className="btn" onClick={openSettings}>
          DeepSeek 设置
        </button>
      </div>

      {showAgentPool && (
        <AgentPoolModal
          agents={props.agents}
          onClose={() => setShowAgentPool(false)}
          onCreateAgent={props.onCreateAgent}
          onUpdateAgent={props.onUpdateAgent}
          onDeleteAgent={props.onDeleteAgent}
          onRefreshAgents={props.onRefreshAgents}
        />
      )}

      {showImport && (
        <div className="modal-backdrop" onClick={() => setShowImport(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <strong>导入本地 Windows C++/CMake 项目</strong>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <label>
                项目目录路径（不会往项目内写入任何隐藏配置文件）
                <input
                  className="input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={importPath}
                  onChange={(e) => setImportPath(e.target.value)}
                  placeholder="F:\Coding\MyCppProject"
                />
              </label>
              <label>
                显示名称（可选）
                <input
                  className="input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={importName}
                  onChange={(e) => setImportName(e.target.value)}
                  placeholder="默认取目录名"
                />
              </label>
              <div>
                <button
                  className="btn btn-xs"
                  onClick={() => {
                    setImportPath("F:\\Coding\\QHarness\\fixtures\\sample-cpp-cmake");
                    setImportName("sample-cpp-cmake");
                  }}
                >
                  填入内置 C++/CMake 验收样例工程
                </button>
              </div>
            </div>
            <div className="topbar-group" style={{ justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setShowImport(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={busy || !importPath.trim()}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await props.onImportProject(importPath.trim(), importName.trim() || undefined);
                    setShowImport(false);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? "导入中..." : "确认导入"}
              </button>
            </div>
          </div>
        </div>
      )}

      {showSettings && (
        <div className="modal-backdrop" onClick={() => setShowSettings(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <strong>DeepSeek 模型与 API 设置（Key 仅保存在控制面 SQLite，不进入子进程）</strong>
            <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <label>
                DeepSeek API Key {props.settings?.hasApiKey ? "（已配置，留空则保持不变）" : ""}
                <input
                  type="password"
                  className="input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder="sk-..."
                />
              </label>
              <label>
                Base URL
                <input
                  className="input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={baseUrlInput}
                  onChange={(e) => setBaseUrlInput(e.target.value)}
                />
              </label>
              <div>
                <div>快捷预设模型</div>
                <div className="topbar-group" style={{ marginTop: 4, flexWrap: "wrap" }}>
                  {PRESET_MODELS.map((m) => (
                    <button
                      key={m}
                      className={`btn btn-xs ${modelIdInput === m ? "btn-primary" : ""}`}
                      onClick={() => setModelIdInput(m)}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>
              <label>
                当前模型 ID（支持自定义输入）
                <input
                  className="input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={modelIdInput}
                  onChange={(e) => setModelIdInput(e.target.value)}
                />
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={thinkingEnabled}
                  onChange={(e) => setThinkingEnabled(e.target.checked)}
                />
                启用 Thinking 思考链（多轮自动回传 reasoning_content）
              </label>
              <label>
                单轮最大步数上限（0 表示无限制）
                <input
                  type="number"
                  min={0}
                  step={1}
                  className="input"
                  style={{ width: "100%", marginTop: 4 }}
                  value={maxStepsInput}
                  onChange={(e) => {
                    const parsed = Number(e.target.value);
                    setMaxStepsInput(Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0);
                  }}
                />
              </label>
            </div>
            <div className="topbar-group" style={{ justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setShowSettings(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await props.onSaveSettings({
                      ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
                      baseUrl: baseUrlInput.trim(),
                      modelId: modelIdInput.trim(),
                      thinkingEnabled,
                      maxSteps: Number.isFinite(maxStepsInput) ? Math.max(0, Math.floor(maxStepsInput)) : 0,
                    });
                    setShowSettings(false);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                保存设置
              </button>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
