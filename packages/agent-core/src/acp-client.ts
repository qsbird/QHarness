import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import type { AssistantMessage, Context, Message, UserMessage } from "@earendil-works/pi-ai";
import type { TurnCapsule, TurnUsage } from "@qharness/shared";
import type { LoopCallbacks, PersistedMessageDraft, RunQAgentTurnResult } from "./loop.js";

const READ_ONLY_ACP_KINDS = new Set(["read", "search", "think", "fetch"]);
const STRIPPED_LLM_ENV_KEYS = new Set([
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
]);
const MAX_STDERR_CHARS = 8192;

export interface RunAcpAgentTurnOptions {
  command: string;
  args?: string[];
  cwd: string;
  prompt: string;
  modelId?: string;
  permissionMode: "read_only" | "workspace";
  zoneResolver?: { resolve(relPath: string, isDir?: boolean): { zone: string } };
  signal?: AbortSignal;
  timeoutMs?: number;
  callbacks?: LoopCallbacks;
  requestApproval?: (tool: AcpApprovalTool, signal:AbortSignal)=>Promise<"allow_once"|"deny"|"policy">;
}
export interface AcpApprovalTool {toolCallId:string;kind:string;title:string;paths:string[];canAllowOnce:boolean}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function buildScrubbedChildEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (STRIPPED_LLM_ENV_KEYS.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    // ignore cleanup failures when process already exited
  }
}

function extractTextFromAcpContent(content: unknown): string {
  if (!content || typeof content !== "object") return "";
  const obj = content as Record<string, unknown>;
  if (obj.type === "text" && typeof obj.text === "string") {
    return obj.text;
  }
  if (Array.isArray(content)) {
    return content.map(extractTextFromAcpContent).join("");
  }
  return "";
}

function extractToolPreview(update: Record<string, unknown>): string {
  if (typeof update.rawOutput === "string") return update.rawOutput;
  if (update.rawOutput !== undefined) {
    try {
      return JSON.stringify(update.rawOutput);
    } catch {
      // fallback
    }
  }
  if (Array.isArray(update.content)) {
    return update.content.map(extractTextFromAcpContent).filter(Boolean).join("\n");
  }
  return typeof update.title === "string" ? update.title : "";
}

function messageContentToText(msg: Message): string {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return String(msg.content ?? "");
  return msg.content
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "thinking") return "";
      if (block.type === "toolCall") {
        return `[ToolCall ${block.name}(${JSON.stringify(block.arguments)})]`;
      }
      return JSON.stringify(block);
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Serializes QHarness's 4-zone Context into a single prompt string for external
 * ACP agents (such as `agy acp`) that own their internal conversation loop.
 */
export function formatContextAsAcpPrompt(
  context: Context,
  extraInstructions?: string,
): string {
  const sections: string[] = [];
  if (context.systemPrompt?.trim()) {
    sections.push(`### System & Zone Governance\n${context.systemPrompt.trim()}`);
  }

  const msgs = context.messages;
  if (msgs.length > 1) {
    const historyLines: string[] = [];
    for (let i = 0; i < msgs.length - 1; i++) {
      const m = msgs[i]!;
      const text = messageContentToText(m);
      if (text.trim()) {
        historyLines.push(`[${m.role.toUpperCase()}]: ${text.trim()}`);
      }
    }
    if (historyLines.length > 0) {
      sections.push(`### Inherited Ancestor Context\n${historyLines.join("\n\n")}`);
    }
  }

  const last = msgs[msgs.length - 1];
  if (last) {
    sections.push(`### Current Task\n${messageContentToText(last)}`);
  }
  if (extraInstructions?.trim()) {
    sections.push(`### Additional Role Constraints\n${extraInstructions.trim()}`);
  }
  return sections.join("\n\n");
}

/**
 * Runs a single turn against an ACP (Agent Client Protocol) JSON-RPC 2.0 subprocess over stdio.
 */
export async function runAcpAgentTurn(
  options: RunAcpAgentTurnOptions,
): Promise<RunQAgentTurnResult> {
  const command = options.command.trim() || "agy";
  const args = options.args && options.args.length > 0 ? options.args : ["acp"];
  const timeoutMs = options.timeoutMs ?? 600_000;
  const cwdAbs = path.resolve(options.cwd);
  const approvalLifetime=new AbortController();

  const userMsg: UserMessage = {
    role: "user",
    content: options.prompt,
    timestamp: Date.now(),
  };

  if (options.signal?.aborted) {
    return {
      status: "aborted",
      errorMessage: "Aborted before ACP subprocess started",
      messages: [{ role: "user", payload: userMsg }],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      capsule: {
        summary: "Turn aborted",
        decisions: [],
        touchedFiles: [],
        estimatedTokens: 4,
      },
      readonlyViolations: [],
      hygieneWarnings: [],
    };
  }

  const useCmdWrapper = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
  const spawnBin = useCmdWrapper ? "cmd.exe" : command;
  const spawnArgs = useCmdWrapper ? ["/c", command, ...args] : args;

  const child = spawn(spawnBin, spawnArgs, {
    cwd: cwdAbs,
    env: buildScrubbedChildEnv(),
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
  });

  const pendingRequests = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  let nextId = 1;
  let sessionId: string | null = null;
  let cancelled = false;
  let timedOut = false;

  let assistantText = "";
  let thinkingText = "";
  const usage: TurnUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };

  const writeLine = (payload: unknown): void => {
    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    }
  };

  const sendRequest = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (cancelled || timedOut) {
        reject(new Error(timedOut ? "ACP request timed out" : "ACP request cancelled"));
        return;
      }
      pendingRequests.set(id, { resolve, reject });
      try {
        writeLine({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        pendingRequests.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const sendNotify = (method: string, params: Record<string, unknown>): void => {
    try {
      writeLine({ jsonrpc: "2.0", method, params });
    } catch {
      // ignore write failures during teardown
    }
  };

  const rejectAllPending = (err: Error) => {
    for (const [, p] of pendingRequests) {
      p.reject(err);
    }
    pendingRequests.clear();
  };

  const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("error", (err) => {
      rejectAllPending(
        new Error(`Failed to spawn ACP command "${command}": ${err.message}`),
      );
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      rejectAllPending(
        new Error(
          `ACP subprocess exited (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
        ),
      );
      resolve({ code, signal: signal ? String(signal) : null });
    });
  });

  const handlePermissionRequest = async (
    id: string | number | null,
    params: Record<string, unknown>,
  ) => {
    const toolCall = (
      params.toolCall && typeof params.toolCall === "object"
        ? (params.toolCall as Record<string, unknown>)
        : {}
    ) as Record<string, unknown>;
    const toolKind = String(toolCall.kind ?? "other").toLowerCase();
    const rawOptions = Array.isArray(params.options) ? params.options : [];

    let allowed = options.permissionMode === "workspace" || READ_ONLY_ACP_KINDS.has(toolKind);

    // Block workspace edits if any explicit location targets a readonly or hidden zone path
    if (allowed && options.permissionMode === "workspace" && options.zoneResolver) {
      const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];
      const isMutationKind = !READ_ONLY_ACP_KINDS.has(toolKind);
      for (const loc of locations) {
        if (!loc || typeof loc !== "object") continue;
        const rawPath = (loc as Record<string, unknown>).path;
        if (typeof rawPath !== "string" || !rawPath.trim()) continue;
        const absLoc = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwdAbs, rawPath);
        const rel = path.relative(cwdAbs, absLoc);
        if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
          allowed = false;
          break;
        }
        const relPosix = (rel || ".").replaceAll("\\", "/");
        const zoneRes = options.zoneResolver.resolve(relPosix, false);
        if (zoneRes.zone === "hidden" || (isMutationKind && zoneRes.zone === "readonly")) {
          allowed = false;
          break;
        }
      }
    }

    let once = false;
    if (
      allowed &&
      options.requestApproval &&
      options.permissionMode === "workspace" &&
      !READ_ONLY_ACP_KINDS.has(toolKind)
    ) {
      const paths = (Array.isArray(toolCall.locations) ? toolCall.locations : []).flatMap((l) =>
        l && typeof l === "object" && typeof l.path === "string" ? [l.path] : [],
      );
      const signal = options.signal
        ? AbortSignal.any([options.signal, approvalLifetime.signal])
        : approvalLifetime.signal;
      if (signal.aborted) return;
      const canAllowOnce = rawOptions.some(
        (o) => o?.kind === "allow_once" && typeof o.optionId === "string",
      );
      const answer = await options
        .requestApproval(
          {
            toolCallId: String(toolCall.toolCallId ?? id ?? ""),
            kind: toolKind,
            title: String(toolCall.title ?? toolKind),
            paths,
            canAllowOnce,
          },
          signal,
        )
        .catch(() => "deny");
      if (signal.aborted) return;
      once = answer === "allow_once";
      allowed = answer !== "deny";
    }
    if (allowed) {
      const allowOpt = rawOptions.find((o) => {
        if (!o || typeof o !== "object") return false;
        const kind = String((o as Record<string, unknown>).kind ?? "");
        return kind === "allow_once" || (!once && kind === "allow_always");
      }) as Record<string, unknown> | undefined;

      if (allowOpt && typeof allowOpt.optionId === "string") {
        writeLine({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "selected", optionId: allowOpt.optionId } },
        });
        return;
      }
    }

    writeLine({
      jsonrpc: "2.0",
      id,
      result: { outcome: { outcome: "cancelled" } },
    });
  };

  const handleSessionUpdate = (params: Record<string, unknown>) => {
    const update =
      params.update && typeof params.update === "object"
        ? (params.update as Record<string, unknown>)
        : null;
    if (!update) return;

    const kind = String(update.sessionUpdate ?? "");
    if (kind === "agent_message_chunk") {
      const text = extractTextFromAcpContent(update.content);
      if (text) {
        assistantText += text;
        options.callbacks?.onTextDelta?.(text);
      }
    } else if (kind === "agent_thought_chunk") {
      const text = extractTextFromAcpContent(update.content);
      if (text) {
        thinkingText += text;
        options.callbacks?.onThinkingDelta?.(text);
      }
    } else if (kind === "tool_call") {
      const toolCallId = String(update.toolCallId ?? `acp-tc-${Date.now()}`);
      const toolName = String(update.title ?? update.kind ?? "acp_tool");
      options.callbacks?.onToolStart?.(toolCallId, toolName, update.rawInput ?? {});
    } else if (kind === "tool_call_update") {
      const st = String(update.status ?? "").toLowerCase();
      if (st === "completed" || st === "failed" || st === "error") {
        const toolCallId = String(update.toolCallId ?? "acp-tc");
        const toolName = String(update.title ?? update.kind ?? "acp_tool");
        options.callbacks?.onToolEnd?.({
          toolCallId,
          toolName,
          isError: st === "failed" || st === "error",
          resultPreview: extractToolPreview(update).slice(0, 600),
        });
      }
    } else if (kind === "usage_update") {
      const inp = Number(update.inputTokens ?? update.input_tokens ?? update.input ?? 0);
      const out = Number(update.outputTokens ?? update.output_tokens ?? update.output ?? 0);
      const cached = Number(
        update.cacheReadTokens ?? update.cache_read_tokens ?? update.cachedTokens ?? 0,
      );
      if (Number.isFinite(inp) && inp > 0) usage.inputTokens += inp;
      if (Number.isFinite(out) && out > 0) usage.outputTokens += out;
      if (Number.isFinite(cached) && cached > 0) usage.cacheReadTokens += cached;
    }
  };

  const rl = readline.createInterface({
    input: child.stdout!,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(trimmed) as JsonRpcResponse;
    } catch {
      return; // Ignore non-JSON stdout lines emitted before protocol traffic
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const idNum = Number(msg.id);
      const pending = pendingRequests.get(idNum);
      if (!pending) return;
      pendingRequests.delete(idNum);
      if (msg.error) {
        pending.reject(
          new Error(msg.error.message || `ACP error ${msg.error.code ?? "unknown"}`),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === "string") {
      const params = msg.params ?? {};
      if (msg.method === "session/request_permission") {
        void handlePermissionRequest(msg.id, params).catch(rejectAllPending);
      } else {
        writeLine({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      }
      return;
    }

    if (typeof msg.method === "string" && msg.method === "session/update") {
      handleSessionUpdate(msg.params ?? {});
    }
  });

  const triggerStop = (isTimeout: boolean) => {
    if (isTimeout) timedOut = true;
    else cancelled = true;
    if (sessionId) {
      sendNotify("session/cancel", { sessionId });
    }
    rejectAllPending(
      new Error(isTimeout ? "ACP execution timed out" : "Aborted by user"),
    );
    killProcessTree(child);
  };

  const onAbort = () => triggerStop(false);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => triggerStop(true), timeoutMs);

  let status: RunQAgentTurnResult["status"] = "completed";
  let errorMessage: string | undefined;

  try {
    await sendRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "QHarness", version: "0.1.0" },
    });

    const newSess = (await sendRequest("session/new", {
      cwd: cwdAbs,
      mcpServers: [],
    })) as Record<string, unknown> | null;

    if (!newSess || typeof newSess.sessionId !== "string" || !newSess.sessionId) {
      throw new Error("ACP agent returned session/new without a valid sessionId");
    }
    sessionId = newSess.sessionId;

    const cleanModel = options.modelId?.trim();
    if (cleanModel && cleanModel !== "default") {
      try {
        await sendRequest("session/set_config_option", {
          sessionId,
          configId: "model",
          value: cleanModel,
        });
      } catch {
        try {
          await sendRequest("session/set_model", {
            sessionId,
            modelId: cleanModel,
          });
        } catch {
          // Ignore if child CLI does not support programmatic model switching
        }
      }
    }

    const promptRes = (await sendRequest("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: options.prompt }],
    })) as { stopReason?: string } | null;

    const reason = promptRes?.stopReason ?? "end_turn";
    if (cancelled || reason === "cancelled") {
      status = "aborted";
      errorMessage = "ACP session cancelled";
    } else if (reason !== "end_turn") {
      status = "failed";
      errorMessage = `ACP stopped with reason: ${reason}`;
    }
  } catch (err) {
    status = cancelled ? "aborted" : "failed";
    errorMessage = err instanceof Error ? err.message : String(err);
  } finally {
    approvalLifetime.abort();
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    rl.close();
    await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(resolve, 400)),
    ]);
    killProcessTree(child);
  }

  const contentBlocks: AssistantMessage["content"] = [];
  if (thinkingText.trim()) {
    contentBlocks.push({ type: "thinking", thinking: thinkingText.trim() });
  }
  contentBlocks.push({
    type: "text",
    text: assistantText.trim() || errorMessage || "(empty ACP response)",
  });

  const assistantMsg: AssistantMessage = {
    role: "assistant",
    content: contentBlocks,
    api: "openai-completions",
    provider: "agy-acp",
    model: options.modelId?.trim() || command,
    usage: {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens,
      totalTokens: usage.inputTokens + usage.outputTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: status === "completed" ? "stop" : status === "aborted" ? "aborted" : "error",
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };

  const recorded: PersistedMessageDraft[] = [
    { role: "user", payload: userMsg },
    { role: "assistant", payload: assistantMsg },
  ];

  const summary = assistantText.trim()
    ? assistantText.trim().slice(0, 500)
    : `ACP ${status}: ${errorMessage ?? options.prompt.slice(0, 120)}`;
  const capsule: TurnCapsule = {
    summary,
    decisions: [`Executed via ACP (${command} ${args.join(" ")}, mode=${options.permissionMode})`],
    touchedFiles: [],
    estimatedTokens: Math.max(1, Math.ceil(summary.length / 3.5)),
  };

  return {
    status,
    errorMessage,
    messages: recorded,
    usage,
    capsule,
    readonlyViolations: [],
    hygieneWarnings: [],
  };
}

/**
 * Helper for using an ACP CLI (e.g. `agy acp`) as a read-only single-shot text synthesizer/arbiter.
 */
export async function completeTextViaAcp(
  options: Omit<RunAcpAgentTurnOptions, "permissionMode">,
): Promise<string> {
  const res = await runAcpAgentTurn({
    ...options,
    permissionMode: "read_only",
  });
  if (res.status !== "completed") {
    throw new Error(res.errorMessage || `ACP synthesis failed (${res.status})`);
  }
  const assistant = res.messages.find((m) => m.role === "assistant")?.payload as
    | AssistantMessage
    | undefined;
  const text = assistant?.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
  return text || res.capsule.summary;
}
