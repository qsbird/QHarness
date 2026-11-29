import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentProfile, CodexModelOption, FileDiffEntry, TurnActivity, TurnMessageRecord, TurnNode } from "@qharness/shared";
import { api, req } from "../api";
import type { WorkflowPreset, SessionRecord, WsServerEvent } from "@qharness/shared";
import { type Preset, type StudioTurn, type Task } from "./model";

type SessionData = Awaited<ReturnType<typeof api.getSessionTree>>;
interface Detail {
  body: string;
  patches: FileDiffEntry[];
  messages:TurnMessageRecord[];
}
export const sessionUrl = (id: string) => "?session=" + encodeURIComponent(id);
export function presentPreset(p: WorkflowPreset):Preset {
  return {...p,stages:p.stages.map(s=>s.name),stageIds:p.stages.map(s=>s.id)};
}
function assistantText(messages: TurnMessageRecord[]) {
  return messages
    .filter((m) => m.role === "assistant")
    .map((m) => {
      const payload = m.payload as { content?: string | { type: string; text?: string }[] } | null;
      if (typeof payload?.content === "string") return payload.content;
      return Array.isArray(payload?.content)
        ? payload.content
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("")
        : "";
    })
    .filter(Boolean)
    .join("\n\n");
}
function activityLabel(activity: TurnActivity) {
  if (activity.type === "step_started") {
    return activity.maxSteps > 0 && activity.step > activity.maxSteps
      ? "正在整理最终答复…"
      : `第 ${activity.step} 步 · 正在等待模型回复…`;
  }
  if (activity.type === "tool_start") return `正在运行工具 ${activity.toolName}…`;
  return `工具 ${activity.toolName} ${activity.isError ? "执行失败" : "已完成"} · 等待模型继续`;
}
export function useConnectedSession(id: string | null) {
  const [data, setData] = useState<SessionData | null>(null),
    [error, setError] = useState("");
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [modelStatus, setModelStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [savingModel, setSavingModel] = useState(false);
  const [codexModels, setCodexModels] = useState<CodexModelOption[]>([]);
  const [defaults, setDefaults] = useState({ modelId: "DeepSeek", hasApiKey: false });
  const agentRequest = useRef(0);
  const refreshAgents = useCallback(async () => {
    const request = ++agentRequest.current;
    const [{agents}, settings] = await Promise.all([api.listAgents(), api.getSettings()]).catch(error => {
      if (request === agentRequest.current) setModelStatus("failed");
      throw error;
    });
    if (request !== agentRequest.current) return;
    setDefaults({ modelId: settings.modelId, hasApiKey: !!settings.hasApiKey });
    const enabled = agents.filter(agent => agent.enabled && (agent.hasApiKey || agent.provider === "openai-compatible"));
    setAgents(enabled);
    setModelStatus("ready");
    if (enabled.some(agent => agent.provider === "openai-codex")) {
      void api.getCodexModels().then(result => {
        if (request === agentRequest.current) setCodexModels([...result.models, ...result.legacyModels]);
      }).catch(() => {});
    } else {
      setCodexModels([]);
    }
  }, []);
  const [templates,setTemplates]=useState<Preset[]>([]);
  const cursor=useRef(0);
  const projectId=data?.project.id;
  useEffect(()=>{
    if(!projectId)return;
    let active=true;
    void req<{presets:WorkflowPreset[]}>("/api/projects/"+projectId+"/presets").then(r=>{if(active)setTemplates(r.presets.map(presentPreset));}).catch(e=>setError(e.message));
    return ()=>{active=false;};
  },[projectId]);
  async function saveTemplate(p:Preset){
    const previous=templates.find(t=>t.id===p.id);
    const stages = p.stages.map((name, index) => {
      const oldIndex = previous?.stages.indexOf(name) ?? -1;
      const oldName = previous?.stages[index];
      const renamed = oldName !== undefined && !p.stages.includes(oldName);
      return {name, id: previous?.stageIds?.[oldIndex >= 0 ? oldIndex : renamed ? index : -1] ?? crypto.randomUUID()};
    });
    const {preset}=await req<{preset:WorkflowPreset}>("/api/projects/"+projectId+"/presets",{method:"POST",body:JSON.stringify({preset:{...p,stages},expectedVersion:previous?.version??0,requestId:crypto.randomUUID()})});
    setTemplates(prev=>[...prev.filter(x=>x.id!==p.id),presentPreset(preset)]);
  }
  const [details, setDetails] = useState<Record<string, Detail>>({}),
    [streams, setStreams] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false),
    sendingRef = useRef(false);
  const epoch = useRef(0),
    haveTree = useRef(false);
  const refresh = useCallback(async () => {
    if (!id) return;
    const ticket = ++epoch.current;
    const next = await api.getSessionTree(id);
    if (ticket === epoch.current && next.eventSeq >= cursor.current) {
      haveTree.current = true;
      if(next.eventSeq>=cursor.current){
        cursor.current=next.eventSeq;
        setStreams(s=>({...s,...next.streams}));
      }
      setData(next);
      setError("");
    }
  }, [id]);
  const updateNode = useCallback((n: TurnNode) => {
    setData((d) => {
      if (!d) return d;
      const prev = d.nodes.find((v) => v.id === n.id);
      // The HTTP acknowledgment can arrive after the WebSocket completion.
      if (prev && prev.status !== "running" && n.status === "running") return d;
      return {
        ...d,
        nodes: prev ? d.nodes.map((v) => (v.id === n.id ? n : v)) : [...d.nodes, n],
        session: { ...d.session, activeNodeId: n.id },
      };
    });
  }, []);
  useEffect(() => {
    if (!id) return;
    let active = true;
    void refreshAgents().catch(() => {});
    let ws:WebSocket|undefined,retry=0,sync=0;
    const scheduleRefresh=()=>{clearTimeout(sync);sync=window.setTimeout(()=>{if(active)void refresh().catch(e=>setError(e.message));},40);};
    const receive = (e:WsServerEvent & {eventSeq?:number}) => {
      if (!active || e.sessionId !== id) return;
      if(e.eventSeq && e.eventSeq<=cursor.current)return;
      if(e.eventSeq)cursor.current=e.eventSeq;
      if (e.type === "tree_updated") {
        if (haveTree.current) epoch.current++;
        setData((d) =>
          d ? { ...d, nodes: e.nodes, session: { ...d.session, activeNodeId: e.activeNodeId } } : d,
        );
        scheduleRefresh();
      } else if (e.type === "turn_started" || e.type === "turn_completed") {updateNode(e.node);scheduleRefresh();}
      else if(e.type==="workspace_updated"||e.type==="discussion_updated"||e.type==="multi_agent_progress")scheduleRefresh();
      else if (e.type === "assistant_delta")
        setStreams((s) => ({ ...s, [e.nodeId]: (s[e.nodeId] ?? "") + e.delta }));
      else if (e.type === "step_started" || e.type === "tool_start" || e.type === "tool_end")
        setData(current => current && { ...current, activity: e });
    };
    const subscribe=()=>{
      if(!active)return;
      ws=new WebSocket((location.protocol==="https:"?"wss://":"ws://")+location.host+"/ws?sessionId="+encodeURIComponent(id)+"&after="+cursor.current);
      ws.onmessage=event=>{if(typeof event.data==="string")receive(JSON.parse(event.data));};
      ws.onclose=()=>{if(active)retry=window.setTimeout(subscribe,500);};
    };
    const open = () => {
      void refresh().then(subscribe).catch(e => {
        if (active) { setError(e.message); retry = window.setTimeout(open, 1200); }
      });
    };
    open();
    const onFocus = () => {
      void refresh().catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      agentRequest.current++;
      epoch.current++;
      clearTimeout(retry);clearTimeout(sync);ws?.close();
      window.removeEventListener("focus", onFocus);
    };
  }, [id, refresh, refreshAgents, updateNode]);
  const running = data?.nodes.find((n) => n.status === "running");
  useEffect(() => {
    if (!running) return;
    const poll = window.setInterval(() => {
      void refresh().catch(() => {});
    }, 2500);
    return () => clearInterval(poll);
  }, [refresh, running?.id]);
  const inspect = useCallback(
    async (nodeId: string, cancelled: () => boolean) => {
      if (!id) return;
      const [d, m] = await Promise.all([api.getNodeDiff(id, nodeId), api.getNodeMessages(id, nodeId)]);
      if (!cancelled())
        setDetails((cache) => ({
          ...cache,
          [nodeId]: { patches: d.diffs, body: assistantText(m.messages),messages:m.messages },
        }));
    },
    [id],
  );
  async function selectModel(agentId: string | null) {
    if (!id || savingModel) return;
    setSavingModel(true);
    try {
      const {session} = await req<{session:SessionRecord}>("/api/sessions/" + id + "/reply-model", {
        method:"PUT", body:JSON.stringify({agentId}),
      });
      setData(d => d && {...d, session:{...d.session, preferredAgentId:session.preferredAgentId}});
    } finally { setSavingModel(false); }
  }
  async function send(parentId: string | null, prompt: string, agentId?: string | null, branchName?: string,extra:Partial<import("@qharness/shared").RunTurnInput> & {requestId?:string}={}) {
    if (!id || sendingRef.current || running) return false;
    sendingRef.current = true;
    setSending(true);
    const receiptKey = "qh.pending-send." + id;
    const params = { parentId, prompt, agentId, branchName, ...extra };
    const signature = JSON.stringify(params);
    let pending = { signature, requestId: crypto.randomUUID(), revision: data?.session.revision };
    try {
      const saved = JSON.parse(sessionStorage.getItem(receiptKey) ?? "null");
      if (saved?.signature === signature) pending = saved;
      sessionStorage.setItem(receiptKey, JSON.stringify(pending));
    } catch { /* A disabled browser store still permits sending. */ }
    const clearReceipt = () => { try { sessionStorage.removeItem(receiptKey); } catch {} };
    try {
      const res = await api.startTurn(id, { ...params, requestId:pending.requestId, expectedSessionRevision:pending.revision });
      updateNode(res.node);
      clearReceipt();
      await refresh().catch(() => {});
      return true;
    } catch (error) {
      const status = (error as {status?:number}).status;
      if (status && status >= 400 && status < 500) clearReceipt();
      throw error;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }
  async function checkout(nodeId: string) {
    if (!id) return;
    const res = await api.checkoutNode(id, nodeId);
    epoch.current++;
    setData((d) => (d ? { ...d, nodes: res.nodes, session: res.session } : d));
  }
  async function stage(value: number,action="set",presetId?:string) {
    if (!id) return;
    const {session}=await req<{session:SessionRecord}>("/api/sessions/"+id+"/workflow",{method:"PATCH",body:JSON.stringify({stageIndex:value,action,presetId,expectedSessionRevision:data?.session.revision,requestId:crypto.randomUUID()})});
    setData(d=>d?{...d,session}:d);
  }
  const task: Task | null = data
    ? {
        id: data.session.id,
        title: data.session.title,
        preset:data.session.workflow?presentPreset(data.session.workflow.preset):{id:"unset",name:"未设置工作流",guide:"",stages:[]},
        stage:data.session.workflow?.stageIndex??0,
        stageStatuses:data.session.workflow?.statuses,
        stageHistory:data.session.workflow?.history,
        head: data.session.activeNodeId,
        turns: data.nodes.map((n): StudioTurn => {
          const detail = details[n.id],
            stream = streams[n.id];
          const body =
            (n.status === "running" ? stream : detail?.body || stream) ||
            n.errorMessage ||
            n.capsule?.summary ||
            (n.status === "running" && data.activity?.nodeId !== n.id ? "正在生成回复…" : undefined);
          const meta=n.contextManifest.turn,a=meta?.anchor;
          const operation=n.capsule?.operation;
          const labels={merge:"合并",undo:"撤销",edit_proposal:"小改",adopt_candidate:"采纳候选",apply_to_project:"应用到工程"};
          const label=operation?labels[operation.kind]:meta?.mode==="discuss"?"双模型讨论":meta?.mode==="edit_proposal"?"小改":meta?.mode==="review"?"评审":a?"局部讨论":undefined;
          return { ...n,label,relation:operation?(operation.includeCode?"code":"note"):undefined,body:meta?.mode==="discuss"?undefined:meta?.reviewSummary??body, patches: detail?.patches,
            anchor:a?{nodeId:a.originNodeId,side:a.side,path:a.path,start:a.startLine,end:a.endLine,text:""}:undefined };
        }),
      }
    : null;
  return {
    id,
    data,
    task,
    agents, modelStatus, selectModel, savingModel,
    codexModels,
    activity: data?.activity && { nodeId: data.activity.nodeId, label: activityLabel(data.activity) },
    refreshAgents,
    defaultModel: defaults.modelId, defaultReady: defaults.hasApiKey,
    error,
    running,
    sending,
    refresh,
    send,
    checkout,
    stage,
    templates,saveTemplate,
    inspect,
    messages:(nodeId:string)=>details[nodeId]?.messages??[],
    stop: () => (id && running ? api.abortTurn(id, running.id) : Promise.resolve()),
  };
}
