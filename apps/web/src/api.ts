import type {
  AgentProfile,
  AiZoneScanProposal,
  CliToolAvailability,
  CodexModelListResponse,
  ContextManifest,
  ContextPreview,
  CreateAgentProfileInput,
  DeepSeekSettings,
  FileDiffEntry,
  FileTreeEntry,
  HygieneActionInput,
  OAuthProviderId,
  OAuthProviderStatus,
  ProjectRecord,
  ResolveDecisionInput,
  RunMultiAgentInput,
  ScratchArtifact,
  TurnActivity,
  SessionRecord,
  TurnMessageRecord,
  TurnNode,
  UpdateAgentProfileInput,
  WsServerEvent,
  ZonePolicy,
} from "@qharness/shared";

export async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status:res.status });
  }
  return data;
}

export const api = {
  getSettings: () => req<DeepSeekSettings>("/api/settings"),
  saveSettings: (body: Partial<DeepSeekSettings> & { clearApiKey?: boolean }) =>
    req<DeepSeekSettings>("/api/settings", { method: "PUT", body: JSON.stringify(body) }),

  listAgents: () => req<{ agents: AgentProfile[] }>("/api/agents"),
  createAgent: (body: CreateAgentProfileInput) =>
    req<{ agent: AgentProfile }>("/api/agents", { method: "POST", body: JSON.stringify(body) }),
  updateAgent: (id: string, body: UpdateAgentProfileInput) =>
    req<{ agent: AgentProfile }>(`/api/agents/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteAgent: (id: string) =>
    req<{ deleted: boolean }>(`/api/agents/${encodeURIComponent(id)}`, { method: "DELETE" }),

  getOAuthStatus: () => req<{ providers: OAuthProviderStatus[] }>("/api/oauth/status"),
  getCodexModels: (refresh = false) =>
    req<CodexModelListResponse>(
      `/api/oauth/openai-codex/models${refresh ? "?refresh=true" : ""}`,
    ),
  startOAuthLogin: (providerId: OAuthProviderId, method: "browser" | "device_code") =>
    req<{ status: OAuthProviderStatus }>(
      `/api/oauth/${encodeURIComponent(providerId)}/start`,
      { method: "POST", body: JSON.stringify({ method }) },
    ),
  submitOAuthCode: (providerId: OAuthProviderId, code: string) =>
    req<{ accepted: boolean }>(
      `/api/oauth/${encodeURIComponent(providerId)}/submit-code`,
      { method: "POST", body: JSON.stringify({ code }) },
    ),
  cancelOAuthLogin: (providerId: OAuthProviderId) =>
    req<{ cancelled: boolean }>(
      `/api/oauth/${encodeURIComponent(providerId)}/cancel`,
      { method: "POST" },
    ),
  logoutOAuth: (providerId: OAuthProviderId) =>
    req<{ status: OAuthProviderStatus }>(
      `/api/oauth/${encodeURIComponent(providerId)}/logout`,
      { method: "POST" },
    ),
  getCliStatus: () => req<{ tools: CliToolAvailability[] }>("/api/cli-status"),

  listProjects: () => req<{ projects: ProjectRecord[] }>("/api/projects"),
  createProject: (rootPath: string, name?: string) =>
    req<{ project: ProjectRecord; session: SessionRecord; nodes: TurnNode[] }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ rootPath, name }),
    }),
  scanZones: (projectId: string) =>
    req<AiZoneScanProposal>(`/api/projects/${encodeURIComponent(projectId)}/scan`, {
      method: "POST",
    }),
  updateZones: (projectId: string, policy: ZonePolicy) =>
    req<{ project: ProjectRecord }>(`/api/projects/${encodeURIComponent(projectId)}/zones`, {
      method: "PUT",
      body: JSON.stringify(policy),
    }),
  getProjectTree: (projectId: string, sessionId?: string, includeHidden = true) =>
    req<{ tree: FileTreeEntry[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/tree?includeHidden=${includeHidden}${
        sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ""
      }`,
    ),
  readProjectFile: (projectId: string, filePath: string) =>
    req<{ path: string; content: string; zone: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(filePath)}`,
    ),

  listSessions: (projectId: string) =>
    req<{ sessions: SessionRecord[] }>(`/api/projects/${encodeURIComponent(projectId)}/sessions`),
  createSession: (projectId: string, title?: string, presetId?:string, presetVersion?:number) =>
    req<{ session: SessionRecord; nodes: TurnNode[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions`,
        { method: "POST", body: JSON.stringify({ title,presetId,presetVersion,requestId:crypto.randomUUID() }) },
    ),

  getSessionTree: (sessionId: string) =>
    req<{ project: ProjectRecord; session: SessionRecord; nodes: TurnNode[];eventSeq:number;streams?:Record<string,string>;activity?:TurnActivity;canSteer?:boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/tree`,
    ),
  previewContext: (
    sessionId: string,
    parentId: string | null,
    prompt: string,
    contextManifest?: ContextManifest,
  ) =>
    req<ContextPreview>(`/api/sessions/${encodeURIComponent(sessionId)}/context-preview`, {
      method: "POST",
      body: JSON.stringify({ parentId, prompt, contextManifest }),
    }),
  startTurn: (
    sessionId: string,
    body: import("@qharness/shared").RunTurnInput & {requestId?:string;expectedSessionRevision?:number},
  ) =>
    req<{ node: TurnNode }>(`/api/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  startMultiAgent: (sessionId: string, body: RunMultiAgentInput) =>
    req<{ runId: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/multi-agent`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  abortMultiAgent: (sessionId: string, runId: string) =>
    req<{ aborted: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/multi-agent/${encodeURIComponent(runId)}/abort`,
      { method: "POST" },
    ),
  resolveDecision: (sessionId: string, body: ResolveDecisionInput) =>
    req<{ node: TurnNode; nodes: TurnNode[]; session: SessionRecord }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/decisions/resolve`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  abortTurn: (sessionId: string, nodeId: string) =>
    req<{ aborted: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(nodeId)}/abort`,
      { method: "POST" },
    ),
  steerTurn: (sessionId: string, nodeId: string, message: string) =>
    req<{ queued: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(nodeId)}/steer`,
      { method: "POST", body: JSON.stringify({ message }) },
    ),
  checkoutNode: (sessionId: string, targetNodeId: string) =>
    req<{ session: SessionRecord; nodes: TurnNode[]; autoCapturedHumanNode: TurnNode | null }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/checkout`,
      { method: "POST", body: JSON.stringify({ targetNodeId }) },
    ),
  forkNode: (sessionId: string, sourceNodeId: string, branchName: string) =>
    req<{ session: SessionRecord; nodes: TurnNode[]; forkedBranch: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
      { method: "POST", body: JSON.stringify({ sourceNodeId, branchName }) },
    ),
  applyHygiene: (sessionId: string, body: HygieneActionInput) =>
    req<{ node: TurnNode }>(`/api/sessions/${encodeURIComponent(sessionId)}/hygiene`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  promoteCommit: (sessionId: string, nodeId: string, commitMessage: string) =>
    req<{ commitHash: string; committedPaths: string[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/promote-commit`,
      { method: "POST", body: JSON.stringify({ nodeId, commitMessage }) },
    ),
  getNodeDiff: (sessionId: string, nodeId: string) =>
    req<{ diffs: FileDiffEntry[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/nodes/${encodeURIComponent(nodeId)}/diff`,
    ),
  getNodeMessages: (sessionId: string, nodeId: string) =>
    req<{ messages: TurnMessageRecord[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/nodes/${encodeURIComponent(nodeId)}/messages`,
    ),

  listArtifacts: (projectId: string) =>
    req<{ artifacts: ScratchArtifact[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts`,
    ),
  readArtifact: (projectId: string, name: string) =>
    req<{ name: string; content: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts?name=${encodeURIComponent(name)}`,
    ),
  promoteArtifact: (projectId: string, artifactName: string, targetRelPath: string) =>
    req<{ path: string; blobHash: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts/promote`,
      { method: "POST", body: JSON.stringify({ artifactName, targetRelPath }) },
    ),
};

export function connectWs(onEvent: (event: WsServerEvent) => void): () => void {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onmessage = (ev) => {
    try {
      onEvent(JSON.parse(String(ev.data)) as WsServerEvent);
    } catch {
      // ignore malformed frames
    }
  };
  return () => ws.close();
}
