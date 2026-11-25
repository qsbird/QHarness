import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { completeTextViaAcp, runAcpAgentTurn } from "../src/index.js";

const MOCK_ACP_SCRIPT = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let selectedModel = null;
let permResults = [];
let activeMode = "normal";

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "mock-sess-1" } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    selectedModel = msg.params?.value ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    return;
  }
  if (msg.method === "session/cancel") {
    if (activeMode === "hang") {
      send({ jsonrpc: "2.0", id: 9999, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const promptText = String(msg.params?.prompt?.[0]?.text ?? "");
    if (promptText.includes("HANG_TEST")) {
      activeMode = "hang";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "mock-sess-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial before cancel" } }
        }
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "mock-sess-1",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking codebase..." } }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "mock-sess-1",
        update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "read_src", kind: "read" }
      }
    });

    // Ask read permission
    send({
      jsonrpc: "2.0",
      id: 901,
      method: "session/request_permission",
      params: {
        sessionId: "mock-sess-1",
        toolCall: { toolCallId: "t1", kind: "read" },
        options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow" }]
      }
    });
    return;
  }

  // Permission replies from client
  if (msg.id === 901) {
    permResults.push({ id: 901, outcome: msg.result?.outcome?.outcome });
    // Now ask edit permission
    send({
      jsonrpc: "2.0",
      id: 902,
      method: "session/request_permission",
      params: {
        sessionId: "mock-sess-1",
        toolCall: { toolCallId: "t2", kind: "edit" },
        options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow" }]
      }
    });
    return;
  }

  if (msg.id === 902) {
    permResults.push({ id: 902, outcome: msg.result?.outcome?.outcome });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "mock-sess-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "read_src", status: "completed", rawOutput: "ok" }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "mock-sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: JSON.stringify({ model: selectedModel, perms: permResults })
          }
        }
      }
    });
    send({ jsonrpc: "2.0", id: 3, method: undefined, result: undefined }); // ignored stray
    // Note: prompt id was 4 (1=init, 2=session/new, 3=set_config_option, 4=prompt)
    send({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });
  }
});
`;

describe("ACP client (agy-acp / Gemini subscription bridge)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  function writeMockScript(): { dir: string; scriptPath: string } {
    const dir = mkdtempSync(path.join(os.tmpdir(), "qharness-acp-"));
    tempDirs.push(dir);
    const scriptPath = path.join(dir, "mock-acp.mjs");
    writeFileSync(scriptPath, MOCK_ACP_SCRIPT, "utf8");
    return { dir, scriptPath };
  }

  it("performs ACP handshake, streams updates, selects model, and blocks write permissions in read_only mode", async () => {
    const { dir, scriptPath } = writeMockScript();
    let thinking = "";
    let streamedText = "";
    const toolEvents: string[] = [];

    const res = await runAcpAgentTurn({
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      prompt: "Analyze codebase",
      modelId: "gemini-3-pro",
      permissionMode: "read_only",
      callbacks: {
        onThinkingDelta: (d) => {
          thinking += d;
        },
        onTextDelta: (d) => {
          streamedText += d;
        },
        onToolStart: (_id, name) => toolEvents.push(`start:${name}`),
        onToolEnd: (info) => toolEvents.push(`end:${info.toolName}`),
      },
    });

    expect(res.status).toBe("completed");
    expect(thinking).toBe("Checking codebase...");
    expect(toolEvents).toEqual(["start:read_src", "end:read_src"]);

    const parsed = JSON.parse(streamedText) as {
      model: string;
      perms: Array<{ id: number; outcome: string }>;
    };
    expect(parsed.model).toBe("gemini-3-pro");
    expect(parsed.perms).toEqual([
      { id: 901, outcome: "selected" },
      { id: 902, outcome: "cancelled" },
    ]);

    const synthText = await completeTextViaAcp({
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      prompt: "Synthesize",
      modelId: "gemini-3-pro",
    });
    expect(synthText).toContain("gemini-3-pro");
  });

  it("cancels and cleans up ACP subprocess on AbortSignal", async () => {
    const { dir, scriptPath } = writeMockScript();
    const ac = new AbortController();
    let sawPartial = false;

    const promise = runAcpAgentTurn({
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      prompt: "HANG_TEST",
      permissionMode: "workspace",
      signal: ac.signal,
      callbacks: {
        onTextDelta: (d) => {
          if (d.includes("Partial")) {
            sawPartial = true;
            ac.abort();
          }
        },
      },
    });

    const res = await promise;
    expect(sawPartial).toBe(true);
    expect(res.status).toBe("aborted");
  });
});
