import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { AgentProfile, DeepSeekSettings } from "@qharness/shared";
import { api } from "../api";
import { AgentPoolEditor } from "../components/AgentPoolModal";
import "./model-settings.css";

type Props = { onModelsChanged: () => void };

function DefaultModel({ onModelsChanged }: Props) {
  const [settings, setSettings] = useState<DeepSeekSettings | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    void api.getSettings().then(value => {
      if (active) setSettings({ ...value, apiKey: "" });
    }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [attempt]);

  function change(values: Partial<DeepSeekSettings>) {
    setSettings(previous => previous && { ...previous, ...values });
    setSaved(false);
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !settings) return;
    setBusy(true);
    setError("");
    try {
      const { baseUrl, modelId, thinkingEnabled, maxSteps, apiKey } = settings;
      const next = await api.saveSettings({
        baseUrl: baseUrl.trim(), modelId: modelId.trim(), thinkingEnabled, maxSteps,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      setSettings({ ...next, apiKey: "" });
      setSaved(true);
      onModelsChanged();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  return (
    <details className="model-disclosure">
      <summary tabIndex={0}>DeepSeek 默认设置 <ChevronDown size={15} /></summary>
      {error && <p className="model-error" role="alert">{error} {!settings &&
        <button className="outline" onClick={() => setAttempt(n => n + 1)}>重试</button>}</p>}
      {settings ? (
        <form className="model-profile-form" onSubmit={save}>
          <label>服务地址<input required type="url" value={settings.baseUrl} onChange={e => change({baseUrl:e.target.value})} /></label>
          <label>默认模型 ID<input required list="qh-deepseek-models" value={settings.modelId} onChange={e => change({modelId:e.target.value})} /></label>
          <datalist id="qh-deepseek-models">
            {["deepseek-flash","deepseek-v4-pro","deepseek-chat","deepseek-reasoner"].map(id => <option key={id} value={id} />)}
          </datalist>
          <label>API Key<input type="password" autoComplete="off" value={settings.apiKey}
            placeholder={settings.hasApiKey ? "已配置，留空保留当前密钥" : "输入密钥"}
            onChange={e => change({apiKey:e.target.value})} /></label>
          <label>单轮步数上限（0 为不限）<input type="number" min="0" step="1" value={settings.maxSteps ?? 0}
            onChange={e => change({maxSteps:Number(e.target.value)})} /></label>
          <label className="model-check"><input type="checkbox" checked={settings.thinkingEnabled}
            onChange={e => change({thinkingEnabled:e.target.checked})} />启用推理</label>
          <div className="model-save">
            {saved && <span role="status">已保存</span>}
            <button className="primary" disabled={busy || !settings.modelId.trim() || !settings.baseUrl.trim()}>{busy ? "保存中…" : "保存默认设置"}</button>
          </div>
        </form>
      ) : !error && <p role="status">正在读取设置…</p>}
    </details>
  );
}

export function ModelSettings({ onModelsChanged }: Props) {
  const [agents, setAgents] = useState<AgentProfile[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const changed = useRef(onModelsChanged);
  changed.current = onModelsChanged;
  const refreshAgents = useCallback(async () => {
    const list = await api.listAgents();
    setAgents(list.agents);
    changed.current();
  }, []);
  useEffect(() => {
    let active = true;
    setError("");
    void api.listAgents().then(({agents}) => { if (active) setAgents(agents); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [attempt]);
  return (
    <div className="model-settings">
      {error && <p className="model-error" role="alert">{error} <button className="outline" onClick={() => setAttempt(n => n + 1)}>重试</button></p>}
      {agents ? (
        <AgentPoolEditor agents={agents} onRefreshAgents={refreshAgents}
          onCreateAgent={async input => {
            const {agent} = await api.createAgent(input);
            setAgents(list => [...(list ?? []), agent]);
            changed.current();
          }}
          onUpdateAgent={async (id, input) => {
            const {agent} = await api.updateAgent(id, input);
            setAgents(list => list?.map(item => item.id === id ? agent : item) ?? null);
            changed.current();
          }}
          onDeleteAgent={async id => {
            await api.deleteAgent(id);
            setAgents(list => list?.filter(item => item.id !== id) ?? null);
            changed.current();
          }}
        />
      ) : !error && <p role="status">正在读取模型连接…</p>}
      <DefaultModel onModelsChanged={refreshAgentsAfterSettings} />
    </div>
  );

  function refreshAgentsAfterSettings() {
    void refreshAgents().catch(e => setError(e.message));
  }
}
