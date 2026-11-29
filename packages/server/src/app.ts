import { existsSync, readFileSync, statSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type {
  AgentProfile,
  CheckoutInput,
  CreateAgentProfileInput,
  CreateProjectInput,
  DeepSeekSettings,
  ForkInput,
  HygieneActionInput,
  OAuthProviderId,
  PromoteCommitInput,
  ResolveDecisionInput,
  RunMultiAgentInput,
  RunTurnInput,
  UpdateAgentProfileInput,
  WsServerEvent,
  ZonePolicy,
} from "@qharness/shared";
import { SessionTreeService, type SessionTreeServiceOptions } from "./session-tree-service.js";
import { issue, WorkbenchStore } from "./workbench-store.js";
import { assertLocalDocumentRequest, importDocument, MAX_DOCUMENT_REQUEST_BYTES } from "./import-document.js";
import { workbenchRoute } from "./workbench-routes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packagedWeb=path.resolve(__dirname,"../web");
const DEFAULT_WEB_DIST = existsSync(path.join(packagedWeb,"index.html")) ? packagedWeb : path.resolve(__dirname, "../../../apps/web/dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

async function readJsonBody<T>(req: IncomingMessage, maxBytes = Infinity): Promise<T> {
  if (Number(req.headers["content-length"]) > maxBytes) throw issue(413, "文档请求超过大小上限。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw issue(413, "文档请求超过大小上限。");
    chunks.push(bytes);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(body);
}

function sanitizeAgentProfile(
  agent: AgentProfile,
  deepSeekSettings: DeepSeekSettings,
  hasCodexOAuth: boolean,
): AgentProfile {
  if (agent.provider === "agy-acp") {
    return { ...agent, apiKey: "", hasApiKey: true };
  }
  let hasApiKey = Boolean(agent.apiKey);
  if (!hasApiKey) {
    if (agent.provider === "deepseek") {
      hasApiKey = Boolean(deepSeekSettings.apiKey || process.env.DEEPSEEK_API_KEY);
    } else if (agent.provider === "openai-codex") {
      hasApiKey = hasCodexOAuth;
    } else if (agent.provider === "openai" || agent.provider === "openai-compatible") {
      hasApiKey = Boolean(process.env.OPENAI_API_KEY);
    } else if (agent.provider === "anthropic") {
      hasApiKey = Boolean(process.env.ANTHROPIC_API_KEY);
    } else if (agent.provider === "google") {
      hasApiKey = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
    }
  }
  return { ...agent, apiKey: "", hasApiKey };
}

export interface QHarnessServerHandle {
  server: http.Server;
  wss: WebSocketServer;
  service: SessionTreeService;
  listen: (port?: number, host?: string) => Promise<{ port: number; host: string; url: string }>;
  close: () => Promise<void>;
}

export function createQHarnessServer(
  options?: SessionTreeServiceOptions & { webDistDir?: string },
): QHarnessServerHandle {
  const clients = new Set<WebSocket>();
  const subscriptions = new WeakMap<WebSocket,string>();
  let workbench: WorkbenchStore;
  const service = new SessionTreeService({
    ...options,
    onEvent: (event: WsServerEvent) => {
      options?.onEvent?.(event);
      const payload = JSON.stringify({...event,eventSeq:workbench?.cursor(event.sessionId)});
      for (const ws of clients) {
        if (ws.readyState === ws.OPEN && (!subscriptions.has(ws) || subscriptions.get(ws) === event.sessionId)) {
          ws.send(payload);
        }
      }
    },
  });

  workbench=service.workbench;
  const webDistDir = options?.webDistDir ?? DEFAULT_WEB_DIST;

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = urlObj.pathname;
    const method = req.method ?? "GET";

    try {
      const documentRoute = /^\/api\/sessions\/([^/]+)\/import-document$/.exec(pathname);
      if (documentRoute && method === "POST") {
        assertLocalDocumentRequest(req);
        if (!service.db.getSession(decodeURIComponent(documentRoute[1]!))) throw issue(404, "找不到这个任务。");
        const source = await readJsonBody<unknown>(req, MAX_DOCUMENT_REQUEST_BYTES);
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, await importDocument(source));
      }
      const handled=await workbenchRoute(service,workbench,req,urlObj,()=>readJsonBody(req));
      if(handled){
        return sendJson(res,handled.status,handled.body);
      }
      if (method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, { ok: true, node: process.version });
      }

      if (pathname === "/api/settings") {
        if (method === "GET") {
          const settings = service.db.getDeepSeekSettings();
          return sendJson(res, 200, {
            ...settings,
            apiKey: "",
            hasApiKey: Boolean(settings.apiKey || process.env.DEEPSEEK_API_KEY),
          });
        }
        if (method === "PUT") {
          const body = await readJsonBody<Partial<DeepSeekSettings> & { clearApiKey?: boolean }>(req);
          const updated = service.db.saveDeepSeekSettings(body);
          return sendJson(res, 200, {
            ...updated,
            apiKey: "",
            hasApiKey: Boolean(updated.apiKey || process.env.DEEPSEEK_API_KEY),
          });
        }
      }

      if (pathname === "/api/agents") {
        const dsSettings = service.db.getDeepSeekSettings();
        const oauthStatuses = await service.getOAuthStatuses();
        const hasCodexOAuth = oauthStatuses.some(
          (s) => s.providerId === "openai-codex" && s.connected,
        );
        if (method === "GET") {
          return sendJson(res, 200, {
            agents: service
              .listAgents()
              .map((a) => sanitizeAgentProfile(a, dsSettings, hasCodexOAuth)),
          });
        }
        if (method === "POST") {
          const body = await readJsonBody<CreateAgentProfileInput>(req);
          const created = service.createAgent(body);
          return sendJson(res, 201, {
            agent: sanitizeAgentProfile(created, dsSettings, hasCodexOAuth),
          });
        }
      }

      if (pathname === "/api/oauth/status" && method === "GET") {
        return sendJson(res, 200, { providers: await service.getOAuthStatuses() });
      }

      if (pathname === "/api/oauth/openai-codex/models" && method === "GET") {
        const refreshParam = urlObj.searchParams.get("refresh");
        const refresh = refreshParam === "true" || refreshParam === "1";
        return sendJson(res, 200, await service.listCodexModels(refresh));
      }

      if (pathname === "/api/cli-status" && method === "GET") {
        return sendJson(res, 200, { tools: service.detectCliTools() });
      }

      let match: RegExpExecArray | null;

      if ((match = /^\/api\/oauth\/([^/]+)\/(start|submit-code|cancel|logout)$/.exec(pathname)) && method === "POST") {
        const providerId = decodeURIComponent(match[1]!) as OAuthProviderId;
        if (providerId !== "openai-codex") {
          return sendJson(res, 400, { error: `Unsupported OAuth provider: ${providerId}` });
        }
        const action = match[2]!;
        if (action === "start") {
          const body = await readJsonBody<{ method?: "browser" | "device_code" }>(req);
          const status = await service.startOAuthLogin(providerId, body.method ?? "browser");
          return sendJson(res, 200, { status });
        }
        if (action === "submit-code") {
          const body = await readJsonBody<{ code?: string }>(req);
          const accepted = service.submitOAuthCode(providerId, body.code ?? "");
          return sendJson(res, 200, { accepted });
        }
        if (action === "cancel") {
          return sendJson(res, 200, { cancelled: service.cancelOAuthLogin(providerId) });
        }
        if (action === "logout") {
          const status = await service.logoutOAuth(providerId);
          return sendJson(res, 200, { status });
        }
      }

      if ((match = /^\/api\/agents\/([^/]+)$/.exec(pathname))) {
        const agentId = decodeURIComponent(match[1]!);
        const dsSettings = service.db.getDeepSeekSettings();
        const oauthStatuses = await service.getOAuthStatuses();
        const hasCodexOAuth = oauthStatuses.some(
          (s) => s.providerId === "openai-codex" && s.connected,
        );
        if (method === "PUT") {
          const body = await readJsonBody<UpdateAgentProfileInput>(req);
          const updated = service.updateAgent(agentId, body);
          return sendJson(res, 200, {
            agent: sanitizeAgentProfile(updated, dsSettings, hasCodexOAuth),
          });
        }
        if (method === "DELETE") {
          return sendJson(res, 200, { deleted: service.deleteAgent(agentId) });
        }
      }

      if (pathname === "/api/projects") {
        if (method === "GET") {
          return sendJson(res, 200, { projects: service.listProjects() });
        }
        if (method === "POST") {
          const body = await readJsonBody<CreateProjectInput>(req);
          const created = await service.createProject(body);
          return sendJson(res, 201, created);
        }
      }

      if ((match = /^\/api\/projects\/([^/]+)\/scan$/.exec(pathname)) && method === "POST") {
        const proposal = await service.scanProjectZones(decodeURIComponent(match[1]!));
        return sendJson(res, 200, proposal);
      }

      if ((match = /^\/api\/projects\/([^/]+)\/zones$/.exec(pathname)) && method === "PUT") {
        const body = await readJsonBody<ZonePolicy>(req);
        const project = service.updateZonePolicy(decodeURIComponent(match[1]!), body);
        return sendJson(res, 200, { project });
      }

      if ((match = /^\/api\/projects\/([^/]+)\/tree$/.exec(pathname)) && method === "GET") {
        const projectId = decodeURIComponent(match[1]!);
        const sessionId = urlObj.searchParams.get("sessionId") ?? undefined;
        const includeHidden = urlObj.searchParams.get("includeHidden") === "true";
        const tree = await service.listProjectTree(projectId, sessionId, includeHidden);
        return sendJson(res, 200, { tree });
      }

      if ((match = /^\/api\/projects\/([^/]+)\/file$/.exec(pathname)) && method === "GET") {
        const projectId = decodeURIComponent(match[1]!);
        const relPath = urlObj.searchParams.get("path") ?? "";
        const file = await service.readProjectFile(projectId, relPath, urlObj.searchParams.get("sessionId") ?? undefined);
        return sendJson(res, 200, file);
      }

      if ((match = /^\/api\/projects\/([^/]+)\/artifacts$/.exec(pathname)) && method === "GET") {
        const projectId = decodeURIComponent(match[1]!);
        const name = urlObj.searchParams.get("name");
        if (name) {
          return sendJson(res, 200, await service.readArtifact(projectId, name, urlObj.searchParams.get("sessionId") ?? undefined));
        }
        return sendJson(res, 200, { artifacts: await service.listArtifacts(projectId,urlObj.searchParams.get("sessionId") ?? undefined) });
      }

      if ((match = /^\/api\/projects\/([^/]+)\/artifacts\/promote$/.exec(pathname)) && method === "POST") {
        const projectId = decodeURIComponent(match[1]!);
        const body = await readJsonBody<{ artifactName: string; targetRelPath: string }>(req);
        const result = await service.promoteArtifact(
          projectId,
          body.artifactName,
          body.targetRelPath,
          urlObj.searchParams.get("sessionId") ?? undefined,
        );
        return sendJson(res, 200, result);
      }

      if ((match = /^\/api\/projects\/([^/]+)\/sessions$/.exec(pathname))) {
        const projectId = decodeURIComponent(match[1]!);
        if (method === "GET") {
          return sendJson(res, 200, { sessions: service.db.listSessions(projectId) });
        }
        if (method === "POST") {
          const body = await readJsonBody<{ title?: string }>(req);
          return sendJson(res, 201, await service.createSession(projectId, body.title));
        }
      }

      if ((match = /^\/api\/sessions\/([^/]+)\/tree$/.exec(pathname)) && method === "GET") {
        const data = service.getSessionTree(decodeURIComponent(match[1]!));
        return sendJson(res, 200, data);
      }

      if ((match = /^\/api\/sessions\/([^/]+)\/context-preview$/.exec(pathname)) && method === "POST") {
        const body = await readJsonBody<{
          parentId: string | null;
          prompt: string;
          contextManifest?: RunTurnInput["contextManifest"];
        }>(req);
        const preview = await service.previewContext(
          decodeURIComponent(match[1]!),
          body.parentId,
          body.prompt,
          body.contextManifest,
        );
        return sendJson(res, 200, preview);
      }

      if ((match = /^\/api\/sessions\/([^/]+)\/turns$/.exec(pathname)) && method === "POST") {
        const body = await readJsonBody<RunTurnInput>(req);
        const { node } = await service.startTurn(decodeURIComponent(match[1]!), body);
        return sendJson(res, 202, { node });
      }

      if ((match = /^\/api\/sessions\/([^/]+)\/multi-agent$/.exec(pathname)) && method === "POST") {
        const body = await readJsonBody<RunMultiAgentInput>(req);
        const { runId } = await service.startMultiAgentRun(decodeURIComponent(match[1]!), body);
        return sendJson(res, 202, { runId });
      }

      if (
        (match = /^\/api\/sessions\/[^/]+\/multi-agent\/([^/]+)\/abort$/.exec(pathname)) &&
        method === "POST"
      ) {
        const aborted = service.abortMultiAgentRun(decodeURIComponent(match[1]!));
        return sendJson(res, 200, { aborted });
      }

      if (
        (match = /^\/api\/sessions\/([^/]+)\/decisions\/resolve$/.exec(pathname)) &&
        method === "POST"
      ) {
        const body = await readJsonBody<ResolveDecisionInput>(req);
        const result = await service.resolveDecision(decodeURIComponent(match[1]!), body);
        return sendJson(res, 200, result);
      }

      if (
        (match = /^\/api\/sessions\/[^/]+\/turns\/([^/]+)\/abort$/.exec(pathname)) &&
        method === "POST"
      ) {
        const aborted = service.abortTurn(decodeURIComponent(match[1]!));
        return sendJson(res, 200, { aborted });
      }

      if (
        (match = /^\/api\/sessions\/[^/]+\/turns\/([^/]+)\/steer$/.exec(pathname)) &&
        method === "POST"
      ) {
        const body = await readJsonBody<{ message: string }>(req);
        const queued = service.steerTurn(decodeURIComponent(match[1]!), body.message);
        return sendJson(res, 200, { queued });
      }

      if ((match = /^\/api\/sessions\/([^/]+)\/checkout$/.exec(pathname)) && method === "POST") {
        const body = await readJsonBody<CheckoutInput>(req);
        const result = await service.checkoutNode(
          decodeURIComponent(match[1]!),
          body.targetNodeId,
        );
        return sendJson(res, 200, result);
      }

      if ((match = /^\/api\/sessions\/([^/]+)\/fork$/.exec(pathname)) && method === "POST") {
        const body = await readJsonBody<ForkInput>(req);
        const result = await service.forkFromNode(decodeURIComponent(match[1]!), body);
        return sendJson(res, 200, result);
      }

      if ((match = /^\/api\/sessions\/([^/]+)\/hygiene$/.exec(pathname)) && method === "POST") {
        const body = await readJsonBody<HygieneActionInput>(req);
        const node = await service.applyHygieneAction(decodeURIComponent(match[1]!), body);
        return sendJson(res, 200, { node });
      }

      if ((match = /^\/api\/sessions\/([^/]+)\/promote-commit$/.exec(pathname)) && method === "POST") {
        const body = await readJsonBody<PromoteCommitInput>(req);
        const result = await service.promoteToRealGit(
          decodeURIComponent(match[1]!),
          body.nodeId,
          body.commitMessage,
        );
        return sendJson(res, 200, result);
      }

      if (
        (match = /^\/api\/sessions\/([^/]+)\/nodes\/([^/]+)\/diff$/.exec(pathname)) &&
        method === "GET"
      ) {
        const diffs = await service.getNodeDiff(
          decodeURIComponent(match[1]!),
          decodeURIComponent(match[2]!),
        );
        return sendJson(res, 200, { diffs });
      }

      if (
        (match = /^\/api\/sessions\/[^/]+\/nodes\/([^/]+)\/messages$/.exec(pathname)) &&
        method === "GET"
      ) {
        const messages = service.getNodeMessages(decodeURIComponent(match[1]!));
        return sendJson(res, 200, { messages });
      }

      // Static web assets when built
      if (!pathname.startsWith("/api/") && existsSync(webDistDir)) {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const candidate = path.resolve(webDistDir, rel);
        const targetFile =
          candidate.startsWith(webDistDir) && existsSync(candidate) && statSync(candidate).isFile()
            ? candidate
            : path.join(webDistDir, "index.html");
        if (existsSync(targetFile)) {
          const ext = path.extname(targetFile).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
          });
          res.end(readFileSync(targetFile));
          return;
        }
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const status=Number((err as {statusCode?:number})?.statusCode) || 400;
      sendJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws,request) => {
    clients.add(ws);
    const query=new URL(request.url??"/ws","http://localhost").searchParams;
    const sessionId=query.get("sessionId");
    if(sessionId){
      subscriptions.set(ws,sessionId);
      let cursor=Number(query.get("after")??workbench.cursor(sessionId));
      if(!Number.isSafeInteger(cursor)||cursor<0){ws.close(1008,"Invalid cursor");return;}
      for(let page=workbench.events(sessionId,cursor);page.length;page=workbench.events(sessionId,cursor)){
        for(const event of page){ws.send(JSON.stringify(event));cursor=event.eventSeq;}
      }
    }
    ws.on("close", () => clients.delete(ws));
  });

  return {
    server,
    wss,
    service,
    listen: async (port = 3840, host = "127.0.0.1") => {
      await service.operations.recover();
      return new Promise<{port:number;host:string;url:string}>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          resolve({ port: actualPort, host, url: `http://${host}:${actualPort}` });
        });
      });
    },
    close: async () => {
      for (const ws of clients) ws.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await service.stopActiveTurns();
      service.close();
    },
  };
}
