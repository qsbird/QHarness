import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentProfile, FileDiffEntry, TurnMessageRecord, TurnNode } from "@qharness/shared";
import { api, connectWs } from "../api";
import { presets, readLocal, saveLocal, type Preset, type StudioTurn, type Task } from "./model";

type SessionData = Awaited<ReturnType<typeof api.getSessionTree>>;
interface Detail {
  body: string;
  patches: FileDiffEntry[];
}
interface Workflow {
  preset: Preset;
  stage: number;
}
const workflowKey = (id: string) => "qharness.workbench.workflow." + id;
export const sessionUrl = (id: string) => "?session=" + encodeURIComponent(id);
export function saveWorkflow(id: string, workflow: Workflow) {
  saveLocal(workflowKey(id), workflow);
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
export function useConnectedSession(id: string | null) {
  const [data, setData] = useState<SessionData | null>(null),
    [error, setError] = useState("");
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [workflow, setWorkflow] = useState<Workflow>(() =>
    readLocal(workflowKey(id ?? ""), { preset: presets[0]!, stage: 0 }),
  );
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
    if (ticket === epoch.current) {
      haveTree.current = true;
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
    void refresh().catch((e) => {
      if (active) setError(String(e.message ?? e));
    });
    void api
      .listAgents()
      .then((r) => {
        if (active) setAgents(r.agents.filter((a) => a.enabled));
      })
      .catch(() => {});
    const disconnect = connectWs((e) => {
      if (!active || e.sessionId !== id) return;
      if (e.type === "tree_updated") {
        if (haveTree.current) epoch.current++;
        setData((d) =>
          d ? { ...d, nodes: e.nodes, session: { ...d.session, activeNodeId: e.activeNodeId } } : d,
        );
      } else if (e.type === "turn_started" || e.type === "turn_completed") updateNode(e.node);
      else if (e.type === "assistant_delta")
        setStreams((s) => ({ ...s, [e.nodeId]: (s[e.nodeId] ?? "") + e.delta }));
    });
    const onFocus = () => {
      void refresh().catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      epoch.current++;
      disconnect();
      window.removeEventListener("focus", onFocus);
    };
  }, [id, refresh, updateNode]);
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
          [nodeId]: { patches: d.diffs, body: assistantText(m.messages) },
        }));
    },
    [id],
  );
  async function send(parentId: string | null, prompt: string, agentId?: string, branchName?: string) {
    if (!id || sendingRef.current || running) return false;
    sendingRef.current = true;
    setSending(true);
    try {
      const res = await api.startTurn(id, { parentId, prompt, agentId, branchName });
      updateNode(res.node);
      return true;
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
  function stage(value: number) {
    if (!id) return;
    const next = { ...workflow, stage: value };
    setWorkflow(next);
    saveWorkflow(id, next);
  }
  const task: Task | null = data
    ? {
        id: data.session.id,
        title: data.session.title,
        ...workflow,
        head: data.session.activeNodeId,
        turns: data.nodes.map((n): StudioTurn => {
          const detail = details[n.id],
            stream = streams[n.id];
          const body =
            (n.status === "running" ? stream : detail?.body || stream) ||
            n.errorMessage ||
            n.capsule?.summary ||
            (n.status === "running" ? "正在生成回复…" : undefined);
          return { ...n, body, patches: detail?.patches };
        }),
      }
    : null;
  return {
    id,
    data,
    task,
    agents,
    error,
    running,
    sending,
    refresh,
    send,
    checkout,
    stage,
    inspect,
    stop: () => (id && running ? api.abortTurn(id, running.id) : Promise.resolve()),
  };
}
