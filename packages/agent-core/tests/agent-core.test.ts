import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AssistantMessage,
  AssistantMessageEventStream,
  type Context,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnMessageRecord, TurnNode, ZonePolicy } from "@qharness/shared";
import { LocalWindowsRuntime } from "@qharness/runtime-daemon";
import {
  ContextAssembler,
  createRuntimeTools,
  runQAgentTurn,
  type QStreamFn,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(__dirname, "../../../fixtures/sample-cpp-cmake");

const TEST_POLICY: ZonePolicy = {
  version: 1,
  defaultZone: "readonly",
  rules: [
    { id: "r1", pattern: "third_party/**", zone: "readonly", source: "user" },
    { id: "r2", pattern: "src/**", zone: "workspace", source: "user" },
  ],
};

function makeAssistantStream(msg: AssistantMessage): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream();
  queueMicrotask(() => {
    stream.push({ type: "start", partial: msg });
    stream.push({
      type: "done",
      reason: msg.stopReason === "toolUse" ? "toolUse" : "stop",
      message: msg,
    });
    stream.end();
  });
  return stream;
}

describe("ContextAssembler & runQAgentTurn", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  function setupRuntime() {
    const base = mkdtempSync(path.join(os.tmpdir(), "qharness-ac-"));
    tempDirs.push(base);
    const repoDir = path.join(base, "repo");
    const dataDir = path.join(base, "data");
    cpSync(fixtureDir, repoDir, { recursive: true });
    return new LocalWindowsRuntime(repoDir, { dataDir });
  }

  it("pages large file listings and returns a cursor for the remaining entries", async () => {
    const runtime = setupRuntime();
    vi.spyOn(runtime, "listFlatFiles").mockResolvedValue(
      Array.from({length: 202}, (_, index) => `src/file-${index}.cpp`),
    );
    const tools = createRuntimeTools(runtime, () => ({ policy: TEST_POLICY }));
    const list = tools.find(tool => tool.declaration.name === "list_files")!;
    const first = await list.execute({prefix: "src"});
    expect(first.text).toContain("Next offset: 200");
    expect(first.text).not.toContain("src/file-200.cpp");
    expect((await list.execute({prefix: "src", offset: 200})).text)
      .toBe("src/file-200.cpp\nsrc/file-201.cpp");
  });

  it("folds stale read_file results in pure projection while keeping static prefix hash stable", async () => {
    const runtime = setupRuntime();
    const tools = createRuntimeTools(runtime, () => ({ policy: TEST_POLICY }));
    const declarations = tools.map((t) => t.declaration);
    const readTool = tools.find((t) => t.declaration.name === "read_file")!;

    const readRes1 = await readTool.execute({ path: "src/calculator.cpp" });

    const node1: TurnNode = {
      id: "node-1",
      sessionId: "sess-1",
      parentId: null,
      branchName: "main",
      kind: "agent_turn",
      status: "completed",
      userPrompt: "Inspect calculator.cpp",
      contextManifest: { inheritedNodes: [], pinnedArtifacts: [], injectedFiles: [] },
      capsule: {
        summary: "Read calculator.cpp",
        decisions: ["Inspected add/sub"],
        touchedFiles: [],
        estimatedTokens: 20,
      },
      createdAt: 1000,
      completedAt: 1005,
    };

    const node1Msgs: TurnMessageRecord[] = [
      {
        id: "m1",
        nodeId: "node-1",
        seq: 1,
        role: "user",
        payload: { role: "user", content: "Inspect calculator.cpp", timestamp: 1000 },
        createdAt: 1000,
      },
      {
        id: "m2",
        nodeId: "node-1",
        seq: 2,
        role: "assistant",
        payload: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc1", name: "read_file", arguments: { path: "src/calculator.cpp" } }],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: 1001,
        },
        createdAt: 1001,
      },
      {
        id: "m3",
        nodeId: "node-1",
        seq: 3,
        role: "toolResult",
        payload: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "read_file",
          content: [{ type: "text", text: readRes1.text }],
          details: readRes1.details,
          isError: false,
          timestamp: 1002,
        },
        fileHashes: { "src/calculator.cpp": readRes1.fileHash!.blobHash },
        createdAt: 1002,
      },
      {
        id: "m4",
        nodeId: "node-1",
        seq: 4,
        role: "assistant",
        payload: {
          role: "assistant",
          content: [{ type: "text", text: "Done inspecting." }],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: 1003,
        },
        createdAt: 1003,
      },
    ];

    const assembler = new ContextAssembler();
    const map = new Map([["node-1", node1Msgs]]);

    // Before edit: not stale
    const before = await assembler.assemble({
      policy: TEST_POLICY,
      tools: declarations,
      ancestorNodes: [node1],
      messagesByNodeId: map,
      manifest: { inheritedNodes: [{ nodeId: "node-1", mode: "full" }], pinnedArtifacts: [], injectedFiles: [] },
      currentPrompt: "Next step",
      driver: runtime,
    });
    expect(before.preview.staleFiles).toEqual([]);

    // Edit file on disk -> now read_file toolResult in node-1 must project as STALE
    await runtime.editFile("src/calculator.cpp", "return a + b;", "return a + b + 0;", TEST_POLICY);

    const after = await assembler.assemble({
      policy: TEST_POLICY,
      tools: declarations,
      ancestorNodes: [node1],
      messagesByNodeId: map,
      manifest: { inheritedNodes: [{ nodeId: "node-1", mode: "full" }], pinnedArtifacts: [], injectedFiles: [] },
      currentPrompt: "Next step",
      driver: runtime,
    });
    expect(after.preview.staleFiles).toEqual(["src/calculator.cpp"]);
    expect(after.preview.staticPrefixHash).toBe(before.preview.staticPrefixHash);

    const projectedToolMsg = after.context.messages.find((m) => m.role === "toolResult");
    expect(JSON.stringify(projectedToolMsg)).toContain("STALE FILE");
    // Original stored record remains untouched
    expect(JSON.stringify(node1Msgs[2]!.payload)).not.toContain("STALE FILE");

    // Compact mode projection
    const compacted = await assembler.assemble({
      policy: TEST_POLICY,
      tools: declarations,
      ancestorNodes: [node1],
      messagesByNodeId: map,
      manifest: { inheritedNodes: [{ nodeId: "node-1", mode: "compact" }], pinnedArtifacts: [], injectedFiles: [] },
      currentPrompt: "Next step",
      driver: runtime,
    });
    expect(compacted.context.messages).toHaveLength(3); // compact user+assistant + current user
  });

  it("executes multi-step tool loop, enforces readonly refusal, and supports mid-turn steering", async () => {
    const runtime = setupRuntime();
    const tools = createRuntimeTools(runtime, () => ({ policy: TEST_POLICY }));
    const capturedContexts: Context[] = [];
    let step = 0;

    const mockStreamFn: QStreamFn = (_model, context) => {
      capturedContexts.push(structuredClone(context));
      step += 1;
      if (step === 1) {
        return makeAssistantStream({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call_ro",
              name: "write_file",
              arguments: { path: "third_party/mini_math/math_const.h", content: "hacked" },
            },
          ],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 100, output: 20, cacheRead: 80, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: Date.now(),
        });
      }
      return makeAssistantStream({
        role: "assistant",
        content: [{ type: "text", text: "Understood, readonly was blocked and steering received." }],
        api: "openai-completions",
        provider: "deepseek",
        model: "deepseek-flash",
        usage: { input: 120, output: 15, cacheRead: 100, cacheWrite: 0, totalTokens: 135, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      });
    };

    let steerDelivered = false;
    const res = await runQAgentTurn({
      model: {
        id: "deepseek-flash",
        name: "DeepSeek Flash",
        api: "openai-completions",
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
      streamFn: mockStreamFn,
      initialContext: {
        systemPrompt: "Test",
        tools: tools.map((t) => t.declaration),
        messages: [{ role: "user", content: "Try editing math_const.h", timestamp: Date.now() }],
      },
      tools,
      pullSteeringMessages: () => {
        if (step === 1 && !steerDelivered) {
          steerDelivered = true;
          return ["Use scratch artifact instead."];
        }
        return [];
      },
    });

    expect(res.status).toBe("completed");
    expect(res.usage.cacheReadTokens).toBe(180);
    expect(res.messages.some((m) => m.role === "toolResult" && (m.payload as { isError: boolean }).isError)).toBe(true);
    expect(JSON.stringify(capturedContexts[1])).toContain("Use scratch artifact instead.");
  });

  it("allows unlimited steps by default and when maxSteps is 0 (>25 steps)", async () => {
    const runtime = setupRuntime();
    const tools = createRuntimeTools(runtime, () => ({ policy: TEST_POLICY }));
    const model = {
      id: "deepseek-flash",
      name: "DeepSeek Flash",
      api: "openai-completions" as const,
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      reasoning: true,
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
    };

    for (const configuredMaxSteps of [undefined, 0]) {
      let stepCounter = 0;
      const seenSteps: Array<{ step: number; maxSteps: number }> = [];
      const streamFn: QStreamFn = () => {
        stepCounter += 1;
        if (stepCounter <= 30) {
          return makeAssistantStream({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: `tc_${stepCounter}`,
                name: "list_files",
                arguments: {},
              },
            ],
            api: "openai-completions",
            provider: "deepseek",
            model: "deepseek-flash",
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return makeAssistantStream({
          role: "assistant",
          content: [{ type: "text", text: "Finished 30+ steps cleanly." }],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        });
      };

      const res = await runQAgentTurn({
        model,
        streamFn,
        maxSteps: configuredMaxSteps,
        initialContext: {
          systemPrompt: "Test",
          tools: tools.map((t) => t.declaration),
          messages: [{ role: "user", content: "Run 30 steps", timestamp: Date.now() }],
        },
        tools,
        callbacks: {
          onStepStart: (step, maxSteps) => seenSteps.push({ step, maxSteps }),
        },
      });

      expect(res.status).toBe("completed");
      expect(seenSteps).toHaveLength(31);
      expect(seenSteps[0]).toEqual({ step: 1, maxSteps: 0 });
      expect(seenSteps[30]).toEqual({ step: 31, maxSteps: 0 });
      expect(res.capsule.summary).toContain("Finished 30+ steps cleanly.");
    }
  });

  it("wraps up gracefully on finite maxSteps limit without leaving orphaned toolCalls", async () => {
    const runtime = setupRuntime();
    const tools = createRuntimeTools(runtime, () => ({ policy: TEST_POLICY }));
    const capturedContexts: Context[] = [];
    let callNum = 0;
    const executedToolIds: string[] = [];

    const streamFn: QStreamFn = (_model, context) => {
      capturedContexts.push(structuredClone(context));
      callNum += 1;
      if (callNum <= 2) {
        return makeAssistantStream({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: `tc_step_${callNum}`,
              name: "list_files",
              arguments: {},
            },
          ],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: Date.now(),
        });
      }
      // Wrap-up call returns summary text PLUS a stray toolCall to test the guard
      return makeAssistantStream({
        role: "assistant",
        content: [
          { type: "text", text: "Completed step 1 and step 2; remaining work is verification." },
          {
            type: "toolCall",
            id: "tc_stray_wrapup",
            name: "write_file",
            arguments: { path: "src/should_not_run.cpp", content: "// blocked" },
          },
        ],
        api: "openai-completions",
        provider: "deepseek",
        model: "deepseek-flash",
        usage: { input: 30, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 45, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: Date.now(),
      });
    };

    const res = await runQAgentTurn({
      model: {
        id: "deepseek-flash",
        name: "DeepSeek Flash",
        api: "openai-completions",
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
      streamFn,
      maxSteps: 2,
      initialContext: {
        systemPrompt: "Test",
        tools: tools.map((t) => t.declaration),
        messages: [{ role: "user", content: "Do multi-step work", timestamp: Date.now() }],
      },
      tools,
      callbacks: {
        onToolEnd: (info) => executedToolIds.push(info.toolCallId),
      },
    });

    expect(res.status).toBe("completed");
    expect(callNum).toBe(3); // 2 regular steps + 1 wrap-up step
    expect(executedToolIds).toEqual(["tc_step_1", "tc_step_2"]); // stray wrap-up tool was NOT executed
    expect(JSON.stringify(capturedContexts[2])).toContain("Tools are disabled for this final response");
    expect(capturedContexts[2]!.tools).toEqual([]);
    expect(res.capsule.summary).toContain("Completed step 1 and step 2");
    expect(res.capsule.decisions.some((d) => d.includes("Reached configured maxSteps limit (2)"))).toBe(true);

    // Every assistant toolCall must have a matching toolResult
    const toolCallIds = res.messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) =>
        (m.payload as AssistantMessage).content
          .filter((b): b is { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> } => b.type === "toolCall")
          .map((b) => b.id),
      );
    const toolResultIds = res.messages
      .filter((m) => m.role === "toolResult")
      .map((m) => (m.payload as { toolCallId: string }).toolCallId);
    expect(toolResultIds).toEqual(toolCallIds);
  });
});
