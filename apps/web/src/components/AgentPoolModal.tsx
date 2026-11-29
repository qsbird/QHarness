import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Plus } from "lucide-react";
import { isCodexReasoningEffort } from "@qharness/shared";
import type {
  AgentProfile,
  AgentProviderKind,
  CliToolAvailability,
  CodexModelListResponse,
  CodexModelOption,
  CodexReasoningEffort,
  CreateAgentProfileInput,
  OAuthProviderStatus,
  UpdateAgentProfileInput,
} from "@qharness/shared";
import { api, req } from "../api.js";

interface AgentPoolModalProps {
  agents: AgentProfile[];
  onClose: () => void;
  onCreateAgent: (input: CreateAgentProfileInput) => Promise<void>;
  onUpdateAgent: (id: string, input: UpdateAgentProfileInput) => Promise<void>;
  onDeleteAgent: (id: string) => Promise<void>;
  onRefreshAgents: () => Promise<void>;
}

const PROVIDER_PRESETS: Record<
  AgentProviderKind,
  { label: string; baseUrl: string; defaultModel: string }
> = {
  deepseek: {
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-flash",
  },
  "openai-codex": {
    label: "OpenAI Codex (ChatGPT Plus/Pro 订阅 OAuth)",
    baseUrl: "https://chatgpt.com/backend-api",
    defaultModel: "gpt-6.2-sol",
  },
  "agy-acp": {
    label: "Antigravity CLI (Gemini Pro/Ultra 订阅 · ACP)",
    baseUrl: "",
    defaultModel: "default",
  },
  "openai-compatible": {
    label: "OpenAI Compatible (Ollama/vLLM/中转)",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen2.5-coder:32b",
  },
  openai: {
    label: "OpenAI API Key",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
  },
  anthropic: {
    label: "Anthropic (Claude API Key)",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-20250514",
  },
  google: {
    label: "Google AI Studio (GEMINI_API_KEY)",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-pro",
  },
};

const INITIAL_CODEX_MODELS: CodexModelOption[] = [
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextWindow: 500_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", contextWindow: 272_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", contextWindow: 500_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", contextWindow: 500_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-6-sol", name: "GPT-6 Sol", contextWindow: 272_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-6-astra", name: "GPT-6 Astra", contextWindow: 272_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-6-luna", name: "GPT-6 Luna", contextWindow: 272_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", contextWindow: 272_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", contextWindow: 272_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", contextWindow: 272_000, maxTokens: 128_000, reasoning: true, source: "catalog" },
];

export function AgentPoolModal(props: AgentPoolModalProps) {
  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal-card" style={{ width: "min(920px, 95vw)" }} onClick={e => e.stopPropagation()}>
        <div className="node-row">
          <strong>模型连接</strong>
          <button className="btn" onClick={props.onClose}>关闭</button>
        </div>
        <AgentPoolEditor {...props} />
      </div>
    </div>
  );
}

export function AgentPoolEditor(props: Omit<AgentPoolModalProps, "onClose">) {
  const [formOpen, setFormOpen] = useState(false);
  const [subscriptionsOpen, setSubscriptionsOpen] = useState(false);
  const [error, setError] = useState("");
  const reportError = (error: unknown) => setError(error instanceof Error ? error.message : String(error));
  const updateLogin = async (action: () => Promise<void>) => {
    setError("");
    setBusy(true);
    try { await action(); } catch (error) { reportError(error); } finally { setBusy(false); }
  };
  const [diagnostics,setDiagnostics]=useState<Record<string,string>>({});
  async function testConnection(id:string) {
    setDiagnostics(prev=>({...prev,[id]:"测试中…"}));
    try{
      await req("/api/agents/"+encodeURIComponent(id)+"/test",{method:"POST"});
      setDiagnostics(prev=>({...prev,[id]:""}));
    }catch(error){setDiagnostics(prev=>({...prev,[id]:(error as Error).message}));}
    try {
      await props.onRefreshAgents();
    } catch(error) {reportError(error);}
  }
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<AgentProviderKind>("deepseek");
  const [baseUrl, setBaseUrl] = useState(PROVIDER_PRESETS.deepseek.baseUrl);
  const [modelId, setModelId] = useState(PROVIDER_PRESETS.deepseek.defaultModel);
  const [cliCommand, setCliCommand] = useState("agy");
  const [cliArgsText, setCliArgsText] = useState("acp");
  const [apiKey, setApiKey] = useState("");
  const [thinkingEnabled, setThinkingEnabled] = useState(true);
  const [reasoningEffort, setReasoningEffort] = useState<CodexReasoningEffort>();
  const [maxSteps, setMaxSteps] = useState(0);
  const [busy, setBusy] = useState(false);

  const [codexStatus, setCodexStatus] = useState<OAuthProviderStatus | null>(null);
  const [codexModelList, setCodexModelList] = useState<CodexModelListResponse | null>(null);
  const [codexModelChoice, setCodexModelChoice] = useState("");
  const [codexModelsError, setCodexModelsError] = useState("");
  const codexModelsRequest = useRef(0);
  const [loadingCodexModels, setLoadingCodexModels] = useState(false);
  const [showLegacyCodexModels, setShowLegacyCodexModels] = useState(false);
  const [cliTools, setCliTools] = useState<CliToolAvailability[]>([]);
  const [manualCodeInput, setManualCodeInput] = useState("");
  const [oauthMsg, setOauthMsg] = useState<string | null>(null);

  const onRefreshAgents = useRef(props.onRefreshAgents);
  onRefreshAgents.current = props.onRefreshAgents;

  const refreshSubscriptionStatus = useCallback(async () => {
    try {
      const oauthRes = await api.getOAuthStatus();
      const codex = oauthRes.providers.find((p) => p.providerId === "openai-codex") ?? null;
      setCodexStatus(codex);
      if (codex?.activeLogin?.status === "completed") {
        await onRefreshAgents.current();
      }
    } catch {
      // ignore transient status errors
    }
  }, []);

  const refreshCodexModels = useCallback(async (forceRefresh = false) => {
    const request = ++codexModelsRequest.current;
    setLoadingCodexModels(true);
    setCodexModelsError("");
    try {
      const res = await api.getCodexModels(forceRefresh);
      if (request === codexModelsRequest.current) setCodexModelList(res);
    } catch (error) {
      if (request === codexModelsRequest.current) {
        setCodexModelsError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (request === codexModelsRequest.current) setLoadingCodexModels(false);
    }
  }, []);

  useEffect(() => {
    void refreshSubscriptionStatus();
  }, [refreshSubscriptionStatus]);

  useEffect(() => {
    if (!subscriptionsOpen) return;
    void api.getCliStatus().then(result => setCliTools(result.tools)).catch(() => {});
  }, [subscriptionsOpen]);

  const codexConnected = Boolean(codexStatus?.connected);
  const editingCodex = formOpen && provider === "openai-codex";
  useEffect(() => {
    if (codexConnected || editingCodex) void refreshCodexModels();
    return () => { codexModelsRequest.current++; };
  }, [codexConnected, editingCodex, refreshCodexModels]);

  useEffect(() => {
    const st = codexStatus?.activeLogin?.status;
    if (st !== "starting" && st !== "waiting_auth") return;
    const timer = setInterval(() => {
      void refreshSubscriptionStatus();
    }, 1500);
    return () => clearInterval(timer);
  }, [codexStatus?.activeLogin?.status, refreshSubscriptionStatus]);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setProvider("deepseek");
    setBaseUrl(PROVIDER_PRESETS.deepseek.baseUrl);
    setModelId(PROVIDER_PRESETS.deepseek.defaultModel);
    setCliCommand("agy");
    setCliArgsText("acp");
    setApiKey("");
    setThinkingEnabled(true);
    setReasoningEffort(undefined);
    setMaxSteps(0);
  };

  const loadForEdit = (agent: AgentProfile) => {
    setFormOpen(true);
    setError("");
    setEditingId(agent.id);
    setName(agent.name === agent.modelId ? "" : agent.name);
    setProvider(agent.provider);
    setBaseUrl(agent.baseUrl);
    setModelId(agent.modelId);
    setCliCommand(agent.cliCommand ?? "agy");
    setCliArgsText(agent.cliArgs?.join(" ") || "acp");
    setApiKey("");
    setThinkingEnabled(agent.thinkingEnabled);
    setReasoningEffort(agent.reasoningEffort);
    setMaxSteps(agent.maxSteps ?? 0);
  };

  const codexModels = codexModelList?.models ?? [];
  const editEfforts = [...codexModels, ...(codexModelList?.legacyModels ?? [])]
    .find(model => model.id === modelId.trim())?.reasoningEfforts ?? [];
  const editedEffort = reasoningEffort && editEfforts.includes(reasoningEffort) ? reasoningEffort : undefined;
  const selectedCodexModel = codexModels.find(model => model.id === codexModelChoice)
    ?? codexModels.find(model => model.id === codexModelList?.defaultModelId)
    ?? codexModels[0];
  const savedCodexConnections = props.agents.filter(agent =>
    agent.provider === "openai-codex" && agent.modelId === selectedCodexModel?.id,
  );
  const savedCodexConnection = savedCodexConnections.find(agent => agent.enabled) ?? savedCodexConnections[0];

  const addSelectedCodexModel = async () => {
    if (!selectedCodexModel || savedCodexConnection?.enabled) return;
    setError("");
    setBusy(true);
    try {
      if (savedCodexConnection) {
        await props.onUpdateAgent(savedCodexConnection.id, { enabled: true });
        return;
      }
      await props.onCreateAgent({
        name: selectedCodexModel.id,
        enabled: true,
        provider: "openai-codex",
        apiKey: "",
        baseUrl: PROVIDER_PRESETS["openai-codex"].baseUrl,
        modelId: selectedCodexModel.id,
        thinkingEnabled: true,
        maxSteps: 0,
      });
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleQuickAddAgy = async () => {
    setBusy(true);
    try {
      await props.onCreateAgent({
        name: "Antigravity CLI",
        enabled: true,
        provider: "agy-acp",
        apiKey: "",
        baseUrl: "",
        modelId: "default",
        cliCommand: "agy",
        cliArgs: ["acp"],
        thinkingEnabled: true,
        maxSteps: 0,
      });
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  };

  const agyInfo = cliTools.find((t) => t.name === "agy");

  return (
    <div className="model-pool-editor">
      {error && <p className="model-error" role="alert">{error}</p>}
            {!formOpen && <div className="model-profile-list">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                <strong>模型连接 <small>{props.agents.length}</small></strong>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  <button className="btn btn-xs btn-primary" onClick={() => { resetForm(); setError(""); setFormOpen(true); }}>
                    <Plus size={13} /> 新建连接
                  </button>
                </div>
              </div>

              {codexConnected && (
                <div className="node-card codex-model-picker">
                  <label>
                    <strong>Codex 订阅模型</strong>
                    <select value={selectedCodexModel?.id ?? ""}
                      disabled={busy || loadingCodexModels || !selectedCodexModel}
                      onChange={event => setCodexModelChoice(event.target.value)}>
                      {!selectedCodexModel && <option value="">{loadingCodexModels ? "正在同步模型…" : "暂无可选模型"}</option>}
                      {codexModels.map(model => <option key={model.id} value={model.id}>{model.id}</option>)}
                    </select>
                  </label>
                  <div className="node-actions">
                    <button className="btn btn-primary" type="button"
                      disabled={busy || loadingCodexModels || !selectedCodexModel || savedCodexConnection?.enabled}
                      onClick={() => void addSelectedCodexModel()}>
                      {savedCodexConnection?.enabled ? "已添加" : savedCodexConnection ? "启用所选模型" : "添加所选模型"}
                    </button>
                    <button className="btn" type="button" disabled={busy || loadingCodexModels}
                      onClick={() => void refreshCodexModels(true)}>
                      {loadingCodexModels ? "同步中…" : "刷新模型"}
                    </button>
                  </div>
                  {codexModelsError && <p className="model-error" role="alert">{codexModelsError}</p>}
                  {codexModelList?.warning && <p role="status">正在显示内置模型目录。{codexModelList.warning}</p>}
                </div>
              )}
              {!props.agents.length && <p role="status">尚未添加模型连接。</p>}
              {props.agents.map((agent) => (
                <div key={agent.id} className="node-card" style={{ marginBottom: 0 }}>
                  <div className="node-row">
                    <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={agent.enabled}
                        onChange={(e) =>
                          void props.onUpdateAgent(agent.id, { enabled: e.target.checked }).catch(reportError)
                        }
                      />
                      <strong>{agent.modelId}</strong>
                    </label>
                    <span className="badge badge-accent">{agent.provider}</span>
                  </div>

                  <div style={{ color: "var(--muted)", fontSize: 11, marginTop: 4 }}>
                    {agent.provider === "agy-acp" ? (
                      <>
                        CLI <code>{agent.cliCommand ?? "agy"} {(agent.cliArgs ?? ["acp"]).join(" ")}</code> · 工作区开发 ·
                        {agent.enabled ? "已启用" : "已停用"}
                      </>
                    ) : (
                      <>
                        {agent.name !== agent.modelId && <>{agent.name} · </>}{agent.enabled ? "已启用" : "已停用"} ·{" "}
                        {agent.hasApiKey
                          ? agent.provider === "openai-codex"
                            ? "Codex 订阅已授权"
                            : "Key 就绪"
                          : agent.provider === "openai-codex"
                            ? "需先登录 Codex OAuth"
                            : agent.provider === "openai-compatible" ? "未设置 Key（本地服务可选）" : "未配 Key"}
                      </>
                    )}
                  </div>

                  <div className="node-actions">
                    <button className="btn btn-xs" disabled={diagnostics[agent.id]==="测试中…"} onClick={()=>void testConnection(agent.id)}>测试连接</button>
                    <button className="btn btn-xs" onClick={() => loadForEdit(agent)}>
                      编辑
                    </button>
                    <button
                      className="btn btn-xs btn-danger"
                      onClick={() => void props.onDeleteAgent(agent.id).catch(reportError)}
                    >
                      删除
                    </button>
                  </div>
                  <small role="status">{diagnostics[agent.id] || (agent.lastTest
                    ? "最近测试 " + new Date(agent.lastTest.testedAt).toLocaleString() + " · " + agent.lastTest.detail +
                      (agent.lastTest.ok ? " · " + (agent.lastTest.elapsedMs/1000).toFixed(1) + " 秒" : "")
                    : "尚未测试")}</small>
                </div>
              ))}
            </div>}

            {formOpen && <div className="model-profile-form">
              <strong>{editingId ? "编辑模型连接" : "新建模型连接"}</strong>
              <label>
                连接别名（可选）
                <input
                  className="input"
                  style={{ width: "100%", marginTop: 3 }}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="留空使用模型 ID"
                />
              </label>

              <label>
                Provider 类型
                <select
                  className="select"
                  style={{ width: "100%", marginTop: 3 }}
                  value={provider}
                  onChange={(e) => {
                    const p = e.target.value as AgentProviderKind;
                    setProvider(p);
                    setBaseUrl(PROVIDER_PRESETS[p].baseUrl);
                    setModelId(
                      p === "openai-codex"
                        ? codexModelList?.defaultModelId || PROVIDER_PRESETS[p].defaultModel
                        : PROVIDER_PRESETS[p].defaultModel,
                    );
                    setApiKey("");
                    setReasoningEffort(undefined);
                    if (p === "agy-acp") {
                      setCliCommand("agy");
                      setCliArgsText("acp");
                    }
                  }}
                >
                  {(Object.keys(PROVIDER_PRESETS) as AgentProviderKind[]).map((p) => (
                    <option key={p} value={p}>
                      {PROVIDER_PRESETS[p].label}
                    </option>
                  ))}
                </select>
              </label>

              {provider === "openai-codex" &&
                (() => {
                  const primaryModels =
                    codexModelList && codexModelList.models.length > 0
                      ? codexModelList.models
                      : INITIAL_CODEX_MODELS;
                  const legacyModels = codexModelList?.legacyModels ?? [];
                  const isLive = codexModelList?.source === "live";

                  return (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                        padding: 8,
                        borderRadius: 6,
                        border: "1px solid var(--border)",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: 6,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: 11, fontWeight: 600 }}>
                            Codex 可用模型 ({primaryModels.length})
                          </span>
                          <span
                            className={`badge ${isLive ? "badge-workspace" : "badge-scratch"}`}
                          >
                            {isLive ? "已同步订阅账号" : "内置完整目录"}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-xs"
                          disabled={loadingCodexModels}
                          onClick={() => void refreshCodexModels(true)}
                        >
                          {loadingCodexModels ? "刷新中..." : "刷新模型"}
                        </button>
                      </div>

                      {!codexConnected && (
                        <div style={{ color: "var(--muted)", fontSize: 11 }}>
                          登录上方 Codex OAuth 后可自动同步账号实时可用模型
                        </div>
                      )}
                      {codexModelList?.warning && (
                        <div style={{ color: "var(--muted)", fontSize: 11 }}>
                          实时同步暂不可用（已使用内置完整目录）：{codexModelList.warning}
                        </div>
                      )}

                      <div
                        style={{
                          display: "flex",
                          gap: 4,
                          flexWrap: "wrap",
                          maxHeight: 132,
                          overflowY: "auto",
                        }}
                      >
                        {primaryModels.map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            className={`btn btn-xs ${modelId === m.id ? "btn-primary" : ""}`}
                            title={`${m.name}${
                              m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}K context` : ""
                            }${m.description ? `\n${m.description}` : ""}`}
                            onClick={() => setModelId(m.id)}
                          >
                            {m.id}
                          </button>
                        ))}
                      </div>

                      {legacyModels.length > 0 && (
                        <div>
                          <button
                            type="button"
                            className="btn btn-xs"
                            onClick={() => setShowLegacyCodexModels((prev) => !prev)}
                          >
                            {showLegacyCodexModels ? "收起" : "展开"} 旧版/兼容模型 (
                            {legacyModels.length})
                          </button>
                          {showLegacyCodexModels && (
                            <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                              <div style={{ color: "var(--muted)", fontSize: 11 }}>
                                部分旧版模型 slug 可能受 ChatGPT 订阅账号后端限制，如遇拒绝请改选上方最新模型。
                              </div>
                              <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                                {legacyModels.map((m) => (
                                  <button
                                    key={m.id}
                                    type="button"
                                    className={`btn btn-xs ${modelId === m.id ? "btn-primary" : ""}`}
                                    title={`${m.name}${
                                      m.contextWindow
                                        ? ` · ${Math.round(m.contextWindow / 1000)}K context`
                                        : ""
                                    }`}
                                    onClick={() => setModelId(m.id)}
                                  >
                                    {m.id}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

              <div>
                <label>
                  {provider === "agy-acp" ? "Model ID (default=跟随agy)" : "Model ID"}
                  <input
                    className="input"
                    style={{ width: "100%", marginTop: 3 }}
                    value={modelId}
                    onChange={(e) => setModelId(e.target.value)}
                  />
                </label>
              </div>

              {provider === "agy-acp" ? (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <label>
                    CLI 命令（可填 agy / gemini / 绝对路径）
                    <input
                      className="input"
                      style={{ width: "100%", marginTop: 3 }}
                      value={cliCommand}
                      onChange={(e) => setCliCommand(e.target.value)}
                    />
                  </label>
                  <label>
                    CLI 参数（空格分隔）
                    <input
                      className="input"
                      style={{ width: "100%", marginTop: 3 }}
                      value={cliArgsText}
                      onChange={(e) => setCliArgsText(e.target.value)}
                      placeholder="acp"
                    />
                  </label>
                </div>
              ) : (
                <>
                  <label>
                    Base URL
                    <input
                      className="input"
                      style={{ width: "100%", marginTop: 3 }}
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                    />
                  </label>
                  {provider !== "openai-codex" ? (
                    <label>
                      API Key（DeepSeek 留空可自动继承全局 DeepSeek Key）
                      <input
                        type="password"
                        className="input"
                        style={{ width: "100%", marginTop: 3 }}
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        placeholder={editingId ? "留空保持原 Key 不变" : "sk-... 或留空"}
                      />
                    </label>
                  ) : (
                    <div style={{ color: "var(--muted)", fontSize: 11 }}>
                      认证方式：自动读取上方 OpenAI Codex OAuth 登录凭证并自动续期，无需 API Key。
                    </div>
                  )}
                </>
              )}

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, alignItems: "center" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={thinkingEnabled}
                    onChange={(e) => setThinkingEnabled(e.target.checked)}
                  />
                  启用 Thinking
                </label>
                {provider === "openai-codex" && thinkingEnabled && editEfforts.length > 0 && (
                  <label>默认 effort
                    <select value={editedEffort ?? ""} onChange={event => {
                      const value = event.target.value;
                      setReasoningEffort(isCodexReasoningEffort(value) ? value : undefined);
                    }}>
                      <option value="">默认</option>
                      {editEfforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
                    </select>
                  </label>
                )}
                <label>
                  步数上限 (0=不限)
                  <input
                    type="number"
                    min={0}
                    step={1}
                    className="input"
                    style={{ width: "100%", marginTop: 2 }}
                    value={maxSteps}
                    onChange={(e) => setMaxSteps(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                  />
                </label>
              </div>

              <div className="topbar-group" style={{ justifyContent: "flex-end", marginTop: 4 }}>
                  <button className="btn" disabled={busy} onClick={() => { resetForm(); setFormOpen(false); setError(""); }}>
                    取消
                  </button>
                <button
                  className="btn btn-primary"
                  disabled={busy || !modelId.trim()}
                  onClick={async () => {
                    setBusy(true);
                    const parsedCliArgs = cliArgsText
                      .trim()
                      .split(/\s+/)
                      .filter(Boolean);
                    try {
                      setError("");
                      if (editingId) setDiagnostics(previous => ({...previous, [editingId]: ""}));
                      if (editingId) {
                        await props.onUpdateAgent(editingId, {
                          name: name.trim() || modelId.trim(),
                          provider,
                          baseUrl: baseUrl.trim(),
                          modelId: modelId.trim(),
                          ...(provider === "agy-acp"
                            ? { cliCommand: cliCommand.trim() || "agy", cliArgs: parsedCliArgs }
                            : {}),
                          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                          thinkingEnabled,
                          ...(provider === "openai-codex" && editEfforts.length ? { reasoningEffort: editedEffort ?? null } : {}),
                          maxSteps,
                        });
                      } else {
                        await props.onCreateAgent({
                          name: name.trim() || modelId.trim(),
                          enabled: true,
                          provider,
                          baseUrl: baseUrl.trim(),
                          modelId: modelId.trim(),
                          ...(provider === "agy-acp"
                            ? { cliCommand: cliCommand.trim() || "agy", cliArgs: parsedCliArgs }
                            : {}),
                          apiKey: apiKey.trim(),
                          thinkingEnabled,
                          ...(provider === "openai-codex" && editedEffort ? { reasoningEffort: editedEffort } : {}),
                          maxSteps,
                        });
                      }
                      resetForm();
                      setFormOpen(false);
                    } catch (error) {
                      reportError(error);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {busy ? "保存中…" : "保存连接"}
                </button>
              </div>
            </div>}
      <details className="model-disclosure model-subscriptions" onToggle={e => setSubscriptionsOpen(e.currentTarget.open)}>
        <summary tabIndex={0}>订阅与登录 <ChevronDown size={15} /></summary>
          <div className="subscription-grid">
            <div className="context-box" style={{ marginBottom: 0 }}>
              <div className="node-row">
                <strong>OpenAI Codex 订阅 (ChatGPT Plus/Pro)</strong>
                <span
                  className={`badge ${codexStatus?.connected ? "badge-workspace" : "badge-scratch"}`}
                >
                  {codexStatus?.connected
                    ? `已登录 · ${codexStatus.accountId?.slice(0, 10) ?? "OAuth"}`
                    : "未登录"}
                </span>
              </div>

              <div className="node-actions" style={{ marginTop: 6 }}>
                <button
                  className="btn btn-xs btn-primary"
                  disabled={busy} onClick={() => void updateLogin(async () => {
                    setOauthMsg(null);
                    const res = await api.startOAuthLogin("openai-codex", "browser");
                    setCodexStatus(res.status);
                  })}
                >
                  浏览器 OAuth 登录
                </button>
                <button
                  className="btn btn-xs"
                  disabled={busy} onClick={() => void updateLogin(async () => {
                    setOauthMsg(null);
                    const res = await api.startOAuthLogin("openai-codex", "device_code");
                    setCodexStatus(res.status);
                  })}
                >
                  设备码登录
                </button>
                {codexStatus?.connected && (
                  <button
                    className="btn btn-xs btn-danger"
                    disabled={busy} onClick={() => void updateLogin(async () => {
                      const res = await api.logoutOAuth("openai-codex");
                      setCodexModelList(null);
                      setCodexModelChoice("");
                      setCodexStatus(res.status);
                      await props.onRefreshAgents();
                    })}
                  >
                    退出登录
                  </button>
                )}
              </div>

              {codexStatus?.activeLogin &&
                (codexStatus.activeLogin.status === "waiting_auth" ||
                  codexStatus.activeLogin.status === "starting" ||
                  codexStatus.activeLogin.status === "failed") && (
                  <div
                    style={{
                      marginTop: 8,
                      paddingTop: 6,
                      borderTop: "1px solid var(--border)",
                      fontSize: 11,
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                    }}
                  >
                    {codexStatus.activeLogin.authUrl && (
                      <div>
                        请在浏览器授权：{" "}
                        <a
                          href={codexStatus.activeLogin.authUrl}
                          target="_blank"
                          rel="noreferrer"
                          style={{ color: "var(--accent)" }}
                        >
                          点击打开 OpenAI 授权页面
                        </a>
                      </div>
                    )}
                    {codexStatus.activeLogin.userCode && (
                      <div>
                        打开{" "}
                        <a
                          href={codexStatus.activeLogin.verificationUri}
                          target="_blank"
                          rel="noreferrer"
                          style={{ color: "var(--accent)" }}
                        >
                          {codexStatus.activeLogin.verificationUri}
                        </a>{" "}
                        并输入设备码：{" "}
                        <strong style={{ color: "var(--workspace)", fontSize: 13 }}>
                          {codexStatus.activeLogin.userCode}
                        </strong>
                      </div>
                    )}
                    {codexStatus.activeLogin.needsManualCode && (
                      <div style={{ display: "flex", gap: 4 }}>
                        <input
                          className="input"
                          style={{ flex: 1, fontSize: 11 }}
                          value={manualCodeInput}
                          onChange={(e) => setManualCodeInput(e.target.value)}
                          placeholder="若 1455 端口被占用，请粘贴浏览器回调 URL 或授权码"
                        />
                        <button
                          className="btn btn-xs btn-primary"
                          disabled={busy || !manualCodeInput.trim()} onClick={() => void updateLogin(async () => {
                            const res = await api.submitOAuthCode("openai-codex", manualCodeInput);
                            if (res.accepted) {
                              setManualCodeInput("");
                              setOauthMsg("已提交授权码，正在交换 Token...");
                              await refreshSubscriptionStatus();
                            }
                          })}
                        >
                          提交
                        </button>
                      </div>
                    )}
                    {codexStatus.activeLogin.error && (
                      <div style={{ color: "var(--danger)" }}>{codexStatus.activeLogin.error}</div>
                    )}
                    {(codexStatus.activeLogin.status === "waiting_auth" ||
                      codexStatus.activeLogin.status === "starting") && (
                      <div>
                        <button
                          className="btn btn-xs"
                          disabled={busy} onClick={() => void updateLogin(async () => {
                            await api.cancelOAuthLogin("openai-codex");
                            await refreshSubscriptionStatus();
                          })}
                        >
                          取消登录流程
                        </button>
                      </div>
                    )}
                  </div>
                )}
              {oauthMsg && <div style={{ color: "var(--workspace)", fontSize: 11, marginTop: 4 }}>{oauthMsg}</div>}
            </div>

            <div className="context-box" style={{ marginBottom: 0 }}>
              <div className="node-row">
                <strong>Antigravity CLI · Gemini 订阅 (agy acp)</strong>
                <span
                  className={`badge ${agyInfo?.installed ? "badge-workspace" : "badge-danger"}`}
                >
                  {agyInfo?.installed ? "已检测到 agy" : "未检测到 agy"}
                </span>
              </div>
              <div style={{ color: "var(--muted)", fontSize: 11, marginTop: 6, lineHeight: 1.45 }}>
                {agyInfo?.resolvedPath ? (
                  <div>
                    路径：<code>{agyInfo.resolvedPath}</code>
                  </div>
                ) : (
                  <div>未在 PATH 中找到 agy，可自定义 CLI 绝对路径。</div>
                )}
                <div style={{ marginTop: 3 }}>
                  通过官方 ACP stdio 协议直接复用本机 <code>agy</code> 登录态（Google AI Pro /
                  Ultra）。如尚未登录，请在终端执行 <code>agy acp --login</code>。
                </div>
              </div>
              <button className="btn btn-xs" disabled={busy} onClick={() => void handleQuickAddAgy()}>添加 Gemini 连接</button>
            </div>
          </div>

      </details>
    </div>
  );
}
