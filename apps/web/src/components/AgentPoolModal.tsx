import { useCallback, useEffect, useState } from "react";
import type {
  AgentProfile,
  AgentProviderKind,
  AgentRole,
  CliToolAvailability,
  CodexModelListResponse,
  CodexModelOption,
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

const ALL_ROLES: Array<{ id: AgentRole; label: string }> = [
  { id: "analyst", label: "需求分析" },
  { id: "developer", label: "功能开发" },
  { id: "reviewer", label: "代码 Review" },
  { id: "arbiter", label: "共识仲裁" },
];

export function AgentPoolModal(props: AgentPoolModalProps) {
  const [diagnostics,setDiagnostics]=useState<Record<string,string>>({});
  async function testConnection(id:string) {
    setDiagnostics(prev=>({...prev,[id]:"测试中…"}));
    try{
      const result=await req<{elapsedMs:number}>("/api/agents/"+encodeURIComponent(id)+"/test",{method:"POST"});
      setDiagnostics(prev=>({...prev,[id]:"已连接 · "+(result.elapsedMs/1000).toFixed(1)+" 秒"}));
    }catch(error){setDiagnostics(prev=>({...prev,[id]:(error as Error).message}));}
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
  const [maxSteps, setMaxSteps] = useState(0);
  const [weight, setWeight] = useState(1.0);
  const [roles, setRoles] = useState<AgentRole[]>(["analyst", "reviewer"]);
  const [suffix, setSuffix] = useState("");
  const [busy, setBusy] = useState(false);

  const [codexStatus, setCodexStatus] = useState<OAuthProviderStatus | null>(null);
  const [codexModelList, setCodexModelList] = useState<CodexModelListResponse | null>(null);
  const [loadingCodexModels, setLoadingCodexModels] = useState(false);
  const [showLegacyCodexModels, setShowLegacyCodexModels] = useState(false);
  const [cliTools, setCliTools] = useState<CliToolAvailability[]>([]);
  const [manualCodeInput, setManualCodeInput] = useState("");
  const [oauthMsg, setOauthMsg] = useState<string | null>(null);

  const { onRefreshAgents } = props;

  const refreshSubscriptionStatus = useCallback(async () => {
    try {
      const [oauthRes, cliRes] = await Promise.all([api.getOAuthStatus(), api.getCliStatus()]);
      const codex = oauthRes.providers.find((p) => p.providerId === "openai-codex") ?? null;
      setCodexStatus(codex);
      setCliTools(cliRes.tools);
      if (codex?.activeLogin?.status === "completed") {
        await onRefreshAgents();
      }
    } catch {
      // ignore transient status errors
    }
  }, [onRefreshAgents]);

  const refreshCodexModels = useCallback(async (forceRefresh = false) => {
    setLoadingCodexModels(true);
    try {
      const res = await api.getCodexModels(forceRefresh);
      setCodexModelList(res);
    } catch {
      // ignore transient errors and retain fallback list
    } finally {
      setLoadingCodexModels(false);
    }
  }, []);

  useEffect(() => {
    void refreshSubscriptionStatus();
  }, [refreshSubscriptionStatus]);

  const codexConnected = Boolean(codexStatus?.connected);
  useEffect(() => {
    void refreshCodexModels(false);
  }, [codexConnected, refreshCodexModels]);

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
    setMaxSteps(0);
    setWeight(1.0);
    setRoles(["analyst", "reviewer"]);
    setSuffix("");
  };

  const loadForEdit = (agent: AgentProfile) => {
    setEditingId(agent.id);
    setName(agent.name);
    setProvider(agent.provider);
    setBaseUrl(agent.baseUrl);
    setModelId(agent.modelId);
    setCliCommand(agent.cliCommand ?? "agy");
    setCliArgsText(agent.cliArgs?.join(" ") || "acp");
    setApiKey("");
    setThinkingEnabled(agent.thinkingEnabled);
    setMaxSteps(agent.maxSteps ?? 0);
    setWeight(agent.weight);
    setRoles(agent.roles);
    setSuffix(agent.systemPromptSuffix ?? "");
  };

  const toggleRole = (role: AgentRole) => {
    setRoles((prev) =>
      prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role],
    );
  };

  const handleQuickAddCodex = async () => {
    setBusy(true);
    try {
      await props.onCreateAgent({
        name: "Codex 订阅开发工程师",
        enabled: true,
        provider: "openai-codex",
        apiKey: "",
        baseUrl: PROVIDER_PRESETS["openai-codex"].baseUrl,
        modelId:
          codexModelList?.defaultModelId || PROVIDER_PRESETS["openai-codex"].defaultModel,
        thinkingEnabled: true,
        maxSteps: 0,
        roles: ["developer", "reviewer"],
        weight: 1.2,
        systemPromptSuffix: "使用 ChatGPT Plus/Pro 订阅算力负责实现与深度 Code Review。",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleQuickAddAgy = async () => {
    setBusy(true);
    try {
      await props.onCreateAgent({
        name: "Gemini 订阅 Agent (agy)",
        enabled: true,
        provider: "agy-acp",
        apiKey: "",
        baseUrl: "",
        modelId: "default",
        cliCommand: "agy",
        cliArgs: ["acp"],
        thinkingEnabled: true,
        maxSteps: 0,
        roles: ["analyst", "reviewer"],
        weight: 1.2,
        systemPromptSuffix: "通过本机 Antigravity CLI 订阅视角独立分析需求、核查代码并给出客观 Review。",
      });
    } finally {
      setBusy(false);
    }
  };

  const agyInfo = cliTools.find((t) => t.name === "agy");

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div
        className="modal-card"
        style={{ width: "min(920px, 95vw)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong>多 Agent 池配置（异构模型 + Codex / Gemini 订阅接入）</strong>
          <button className="btn btn-xs" onClick={props.onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {/* Subscription status cards */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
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
                  onClick={async () => {
                    setOauthMsg(null);
                    const res = await api.startOAuthLogin("openai-codex", "browser");
                    setCodexStatus(res.status);
                  }}
                >
                  浏览器 OAuth 登录
                </button>
                <button
                  className="btn btn-xs"
                  onClick={async () => {
                    setOauthMsg(null);
                    const res = await api.startOAuthLogin("openai-codex", "device_code");
                    setCodexStatus(res.status);
                  }}
                >
                  设备码登录
                </button>
                {codexStatus?.connected && (
                  <button
                    className="btn btn-xs btn-danger"
                    onClick={async () => {
                      const res = await api.logoutOAuth("openai-codex");
                      setCodexStatus(res.status);
                      await props.onRefreshAgents();
                    }}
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
                          onClick={async () => {
                            const res = await api.submitOAuthCode("openai-codex", manualCodeInput);
                            if (res.accepted) {
                              setManualCodeInput("");
                              setOauthMsg("已提交授权码，正在交换 Token...");
                              await refreshSubscriptionStatus();
                            }
                          }}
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
                          onClick={async () => {
                            await api.cancelOAuthLogin("openai-codex");
                            await refreshSubscriptionStatus();
                          }}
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
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                <span style={{ fontWeight: 600 }}>已注册 Agent ({props.agents.length})</span>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  <button className="btn btn-xs" disabled={busy} onClick={() => void handleQuickAddCodex()}>
                    + Codex 订阅
                  </button>
                  <button className="btn btn-xs" disabled={busy} onClick={() => void handleQuickAddAgy()}>
                    + Gemini (agy)
                  </button>
                  <button className="btn btn-xs" onClick={resetForm}>
                    + 空白新建
                  </button>
                </div>
              </div>

              {props.agents.map((agent) => (
                <div key={agent.id} className="node-card" style={{ marginBottom: 0 }}>
                  <div className="node-row">
                    <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={agent.enabled}
                        onChange={(e) =>
                          void props.onUpdateAgent(agent.id, { enabled: e.target.checked })
                        }
                      />
                      <strong>{agent.name}</strong>
                    </label>
                    <span className="badge badge-accent">{agent.provider}</span>
                  </div>

                  <div style={{ color: "var(--muted)", fontSize: 11, marginTop: 4 }}>
                    {agent.provider === "agy-acp" ? (
                      <>
                        CLI: <code>{agent.cliCommand ?? "agy"} {(agent.cliArgs ?? ["acp"]).join(" ")}</code> ·
                        模型: <code>{agent.modelId || "default"}</code> · 权重: {agent.weight}
                      </>
                    ) : (
                      <>
                        模型: <code>{agent.modelId}</code> · 权重: {agent.weight} ·{" "}
                        {agent.hasApiKey
                          ? agent.provider === "openai-codex"
                            ? "Codex 订阅已授权"
                            : "Key 就绪"
                          : agent.provider === "openai-codex"
                            ? "需先登录 Codex OAuth"
                            : "未配 Key"}
                      </>
                    )}
                  </div>

                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 5 }}>
                    {agent.roles.map((r) => (
                      <span key={r} className="badge badge-workspace">
                        {ALL_ROLES.find((ar) => ar.id === r)?.label ?? r}
                      </span>
                    ))}
                  </div>

                  <div className="node-actions">
                    <button className="btn btn-xs" disabled={diagnostics[agent.id]==="测试中…"} onClick={()=>void testConnection(agent.id)}>测试连接</button>
                    <button className="btn btn-xs" onClick={() => loadForEdit(agent)}>
                      编辑
                    </button>
                    <button
                      className="btn btn-xs btn-danger"
                      disabled={props.agents.length <= 1}
                      onClick={() => void props.onDeleteAgent(agent.id)}
                    >
                      删除
                    </button>
                  </div>
                  {diagnostics[agent.id]&&<small role="status">{diagnostics[agent.id]}</small>}
                </div>
              ))}
            </div>

            <div className="context-box" style={{ marginBottom: 0, display: "flex", flexDirection: "column", gap: 8 }}>
              <strong>{editingId ? "编辑 Agent" : "新增异构 / 订阅 Agent"}</strong>
              <label>
                显示名称
                <input
                  className="input"
                  style={{ width: "100%", marginTop: 3 }}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：Codex 开发 / agy Gemini 审查官"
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

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <label>
                  {provider === "agy-acp" ? "Model ID (default=跟随agy)" : "Model ID"}
                  <input
                    className="input"
                    style={{ width: "100%", marginTop: 3 }}
                    value={modelId}
                    onChange={(e) => setModelId(e.target.value)}
                  />
                </label>
                <label>
                  决策权重 (Weight)
                  <input
                    type="number"
                    step={0.1}
                    min={0.1}
                    className="input"
                    style={{ width: "100%", marginTop: 3 }}
                    value={weight}
                    onChange={(e) => setWeight(Math.max(0.1, Number(e.target.value) || 1))}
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

              <div>
                <div style={{ marginBottom: 4 }}>承担环节（Roles）</div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {ALL_ROLES.map((r) => (
                    <label key={r.id} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <input
                        type="checkbox"
                        checked={roles.includes(r.id)}
                        onChange={() => toggleRole(r.id)}
                      />
                      {r.label}
                    </label>
                  ))}
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, alignItems: "center" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={thinkingEnabled}
                    onChange={(e) => setThinkingEnabled(e.target.checked)}
                  />
                  启用 Thinking
                </label>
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

              <label>
                视角职责提示词后缀（可选）
                <textarea
                  className="textarea"
                  rows={2}
                  style={{ width: "100%", marginTop: 3 }}
                  value={suffix}
                  onChange={(e) => setSuffix(e.target.value)}
                  placeholder="例如：重点关注内存安全、并发竞态与错误路径"
                />
              </label>

              <div className="topbar-group" style={{ justifyContent: "flex-end", marginTop: 4 }}>
                {editingId && (
                  <button className="btn" onClick={resetForm}>
                    取消编辑
                  </button>
                )}
                <button
                  className="btn btn-primary"
                  disabled={busy || !name.trim() || !modelId.trim() || roles.length === 0}
                  onClick={async () => {
                    setBusy(true);
                    const parsedCliArgs = cliArgsText
                      .trim()
                      .split(/\s+/)
                      .filter(Boolean);
                    try {
                      if (editingId) {
                        await props.onUpdateAgent(editingId, {
                          name: name.trim(),
                          provider,
                          baseUrl: baseUrl.trim(),
                          modelId: modelId.trim(),
                          ...(provider === "agy-acp"
                            ? { cliCommand: cliCommand.trim() || "agy", cliArgs: parsedCliArgs }
                            : {}),
                          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                          thinkingEnabled,
                          maxSteps,
                          roles,
                          weight,
                          systemPromptSuffix: suffix.trim() || undefined,
                        });
                      } else {
                        await props.onCreateAgent({
                          name: name.trim(),
                          enabled: true,
                          provider,
                          baseUrl: baseUrl.trim(),
                          modelId: modelId.trim(),
                          ...(provider === "agy-acp"
                            ? { cliCommand: cliCommand.trim() || "agy", cliArgs: parsedCliArgs }
                            : {}),
                          apiKey: apiKey.trim(),
                          thinkingEnabled,
                          maxSteps,
                          roles,
                          weight,
                          systemPromptSuffix: suffix.trim() || undefined,
                        });
                      }
                      resetForm();
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {busy ? "保存中..." : editingId ? "保存修改" : "添加到 Agent 池"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
