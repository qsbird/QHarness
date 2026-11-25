import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AssistantMessageEventStream,
  type AssistantMessage,
  type Context,
} from "@earendil-works/pi-ai";
import type { DiscussionChoice, WsServerEvent } from "@qharness/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionTreeService } from "../src/session-tree-service.js";
import { DiscussionStore, freezeInput } from "../src/discussions.js";
import { replaceSelection } from "../src/selected-edit.js";

const model = {
  id: "test",
  name: "Recorder",
  provider: "openai",
  api: "openai-completions" as const,
  baseUrl: "http://localhost",
  reasoning: false,
  input: ["text" as const],
  contextWindow: 32000,
  maxTokens: 2048,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const usage = {
  input: 1,
  output: 1,
  totalTokens: 2,
  cacheWrite: 0,
  cacheRead: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const pair = { agentAId: "agent-analyst-arch", agentBId: "agent-dev-cpp" };
type Request = {
  slot: string;
  prompt: string;
  context: Context;
  finish: (text: string, failed?: boolean) => void;
  tool: (name: string, args: Record<string, string>) => void;
  delta: (text: string) => void;
};
const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "qh-discuss-"));
  const repo = path.join(dir, "repo");
  cpSync(path.resolve("fixtures/sample-cpp-cmake"), repo, { recursive: true });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const calls: Request[] = [],
    events: WsServerEvent[] = [];
  const factory = (slot: string) => ({
    model: { ...model, id: slot },
    completeText: async () => "unused",
    streamFn: (_model: unknown, context: Context) => {
      const stream = new AssistantMessageEventStream();
      const base: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: slot,
        stopReason: "stop",
        content: [],
        timestamp: Date.now(),
        usage,
      };
      calls.push({
        slot,
        delta: (text) =>
          stream.push({ type: "text_delta", delta: text, contentIndex: 0, partial: base }),
        tool: (name, args) => {
          const msg: AssistantMessage = {
            ...base,
            stopReason: "toolUse",
            content: [{ type: "toolCall", name, arguments: args, id: "tc-" + calls.length }],
          };
          stream.push({ type: "done", reason: "toolUse", message: msg });
          stream.end();
        },
        prompt: String(context.messages.at(-1)?.content),
        context,
        finish: (text, failed = false) => {
          const msg: AssistantMessage = {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: slot,
            stopReason: failed ? "error" : "stop",
            errorMessage: failed ? text : undefined,
            content: [{ type: "text", text }],
            timestamp: Date.now(),
            usage,
          };
          stream.push({ type: "start", partial: msg });
          if (failed) stream.push({ type: "error", reason: "error", error: msg });
          else stream.push({ type: "done", reason: "stop", message: msg });
          stream.end();
        },
      });
      return stream;
    },
  });
  const settings = {
    dataDir: path.join(dir, "data"),
    onEvent: (e: WsServerEvent) => events.push(e),
    modelFactory: {
      createRuntime: () => factory("single"),
      createAgentRuntime: (p: { id: string }) => factory(p.id === pair.agentAId ? "A" : "B"),
    },
  };
  const svc = new SessionTreeService(settings);
  cleanup.push(() => svc.close());
  const { session } = await svc.createProject({ rootPath: repo });
  const start = () =>
    svc.startTurn(session.id, {
      parentId: svc.db.getSession(session.id)!.activeNodeId,
      prompt: "Compare",
      mode: "discuss",
      discussion: pair,
    });
  return { svc, id: session.id, start, calls, events, repo, settings };
}
describe("frozen workbench turns", () => {
  it("publishes both finals together, reuses immutable calls on retry, supports every adoption and keeps sibling inputs", async () => {
    const { svc, id, start, calls, events } = await setup();
    const run = await start(),
      discussion = run.node.id;
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls[0]!.context).toEqual(calls[1]!.context);
    expect(calls[0]!.context.tools).toBeUndefined();
    calls[0]!.finish("first-alpha");
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    calls[1]!.finish("first-beta");
    await vi.waitFor(() => expect(calls.length).toBe(4));
    for (const c of calls.slice(2)) {
      expect(c.prompt).toContain("first-alpha");
      expect(c.prompt).toContain("first-beta");
    }
    calls[2]!.finish("final-alpha");
    await Promise.resolve();
    expect(svc.discussions.view(id, discussion).finals).toBeUndefined();
    calls[3]!.finish("provider timeout", true);
    expect((await run.completion).status).toBe("failed");
    const retry = await svc.retryDiscussion(id, discussion);
    await vi.waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4]!.slot).toBe("B");
    expect(calls[4]!.prompt).toBe(calls[3]!.prompt);
    calls[4]!.finish("final-beta");
    await retry.completion;
    expect(svc.discussions.view(id, discussion).finals).toEqual({ A: "final-alpha", B: "final-beta" });
    expect(events.filter((e) => e.type === "assistant_delta")).toHaveLength(0);
    const cases: DiscussionChoice[] = ["B", "A", "A+B", null];
    svc.discussions.choose(id, discussion, { value: "B", expectedChoiceRevision: 0 });
    expect(() =>
      svc.discussions.choose(id, discussion, { value: "A", expectedChoiceRevision: 0 }),
    ).toThrow();
    const childIds: string[] = [];
    for (const choice of cases) {
      if (childIds.length) await svc.checkoutNode(id, discussion);
      const count = calls.length;
      const child = await svc.startTurn(id, {
        parentId: discussion,
        prompt: "continue",
        expectedChoiceRevisions: { [discussion]: 1 },
        choiceOverrides: childIds.length ? { [discussion]: choice } : undefined,
      });
      await vi.waitFor(() => expect(calls).toHaveLength(count + 1));
      const sent = JSON.stringify(calls.at(-1)!.context);
      expect(sent.includes("final-alpha")).toBe(choice === "A" || choice === "A+B");
      expect(sent.includes("final-beta")).toBe(choice === "B" || choice === "A+B");
      expect(sent).not.toContain("first-alpha");
      expect(sent).not.toContain("first-beta");
      expect(sent).toContain("Compare");
      expect(calls.at(-1)!.slot).toBe("single");
      calls.at(-1)!.finish("ok");
      await child.completion;
      childIds.push(child.node.id);
    }
    expect(svc.discussions.input(id, childIds[0]!).resultRefs[0]!.choice).toBe("B");
    expect(svc.discussions.input(id, childIds[3]!).resultRefs[0]!.resultRefs).toEqual([]);
  }, 60000);
  it("stops without leaking late replies and recovers an uncertain call after restart", async () => {
    const { svc, id, start, calls } = await setup();
    const run = await start();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[0]!.finish("original-A");
    await vi.waitFor(() =>
      expect(svc.discussions.view(id, run.node.id).attempts[0]?.status).toBe("completed"),
    );
    svc.abortTurn(run.node.id);
    await run.completion;
    calls[1]!.finish("late B");
    expect(svc.discussions.view(id, run.node.id).phase).toBe("stopped");
    // Reproduce the exact durable boundary of a process exit after dispatch, before its provider receipt.
    svc.db.db.prepare("UPDATE wb_discussions SET phase='draft' WHERE node_id=?").run(run.node.id);
    svc.db.db
      .prepare("UPDATE wb_calls SET status='running' WHERE node_id=? AND slot='B'")
      .run(run.node.id);
    const reopened = new DiscussionStore(svc.db, () => {});
    expect(reopened.view(id, run.node.id).attempts.map((a) => a.status)).toEqual([
      "completed",
      "unknown",
    ]);
    const retry = await svc.retryDiscussion(id, run.node.id);
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    calls[2]!.finish("new-B");
    await vi.waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[3]!.prompt).not.toContain("late B");
    calls[3]!.finish("A1");
    calls[4]!.finish("B1");
    await retry.completion;
    expect(svc.discussions.view(id, run.node.id).drafts).toEqual({ A: "original-A", B: "new-B" });
  }, 60000);
  it("reviews a historical anchor without tools and generates an unapplied edit against that exact blob", async () => {
    const { svc, id, calls, repo } = await setup();
    const root = svc.db.getSession(id)!.activeNodeId!,
      file = "src/calculator.cpp";
    const original = await svc.operations.file(id, root, "new", file);
    const line = original.content.split(/\r?\n/).findIndex((s) => s.includes("return a - b;")) + 1;
    const anchor = {
      originNodeId: root,
      path: file,
      side: "new" as const,
      blobHash: original.blobHash,
      startLine: line,
      endLine: line,
    };
    const review = await svc.startTurn(id, { parentId: root, prompt: "Why?", mode: "review", anchor });
    await vi.waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.context.tools).toBeUndefined();
    expect(calls[0]!.prompt).toContain("return a - b;");
    calls[0]!.finish(
      JSON.stringify({
        summary: "review result",
        findings: [
          { path: file, side: "new", startLine: line, endLine: line, reason: "document subtraction" },
        ],
      }),
    );
    const reviewed = await review.completion;
    expect(reviewed.contextManifest.turn?.findings).toEqual([
      { anchor, reason: "document subtraction" },
    ]);
    const follow = await svc.startTurn(id, {
      parentId: review.node.id,
      prompt: "为什么要说明？",
      anchor,
    });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.context.tools).toBeUndefined();
    expect(calls[1]!.prompt).toContain("document subtraction");
    calls[1]!.finish("局部讨论说明");
    await follow.completion;
    const second = await svc.startTurn(id, {parentId:follow.node.id,prompt:"哪一行最合适？",anchor});
    await vi.waitFor(()=>expect(calls).toHaveLength(3));
    expect(calls[2]!.context.tools).toBeUndefined();
    expect(calls[2]!.prompt).toContain("局部讨论说明");
    calls[2]!.finish("在返回语句上方");
    expect((await second.completion).contextManifest.turn?.anchor).toEqual(anchor);
    const edit = await svc.startTurn(id, {
      parentId: second.node.id,
      prompt: "Add a comment",
      mode: "edit_proposal",
      anchor,
    });
    await vi.waitFor(() => expect(calls.length).toBe(4));
    calls[3]!.finish(
      JSON.stringify({ replacement: "  // subtraction\n  return a - b;", reason: "annotated" }),
    );
    const done = await edit.completion;
    expect(done.status, done.errorMessage).toBe("completed");
    expect(done.codeState?.postTreeHash).toBe(done.codeState?.preTreeHash);
    const op = svc.operations.list(id, done.id)[0]!;
    expect(op.diffs[0]?.patch).toContain("subtraction");
    await svc.operations.apply(id, op.operationId);
    expect((await svc.getNodeDiff(id, done.id))[0]?.patch).toContain("subtraction");
    expect(readFileSync(path.join(repo, file), "utf8")).toEqual(original.content);
    expect(() =>
      replaceSelection("a\na\n", "a\nx\n", { ...anchor, startLine: 1, endLine: 1 }, "x"),
    ).toThrow("唯一");
  }, 60000);
  it("checks the common context budget and rejects unavailable pinned material before acceptance", async () => {
    const ctx: Context = {
      messages: [
        { role: "user", content: "old".repeat(2000), timestamp: 1 },
        { role: "user", content: "[讨论问题] prior / selected", timestamp: 2 },
        { role: "user", content: "current question and fixed lines", timestamp: 3 },
      ],
    };
    const rt = { model: { ...model, contextWindow: 2048 }, streamFn: vi.fn(), completeText: vi.fn() };
    const frozen = freezeInput(ctx, "question", [], [], [rt, rt], true);
    expect(frozen.omittedMessages).toBe(1);
    expect(frozen.canonicalPrompt).toContain("current question and fixed lines");
    expect(frozen.canonicalPrompt).toContain("prior / selected");
    expect(() =>
      freezeInput({ messages: [ctx.messages[0]!] }, "oversized", [], [], [rt, rt], true),
    ).toThrow("共同上下文");
    const { svc, id, calls } = await setup(),
      parentId = svc.db.getSession(id)!.activeNodeId;
    await expect(
      svc.startTurn(id, {
        parentId,
        prompt: "missing",
        mode: "discuss",
        discussion: pair,
        contextManifest: {
          inheritedNodes: [],
          pinnedArtifacts: [],
          injectedFiles: [{ path: "missing.cpp" }],
        },
      }),
    ).rejects.toThrow("missing.cpp");
    expect(svc.db.getSession(id)!.activeNodeId).toBe(parentId);
    expect(calls).toHaveLength(0);
  });
  it("preserves streamed text and tool receipts through interruption, refuses duplicate writes and audits uncertain calls on restart", async () => {
    const { svc, id, calls, settings } = await setup(),
      parentId = svc.db.getSession(id)!.activeNodeId;
    const run = await svc.startTurn(id, { parentId, prompt: "注释减法实现" });
    const request = {
      path: "src/calculator.cpp",
      oldText: "return a - b;",
      newText: "return a - b; // note",
    };
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.tool("edit_file", request);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.delta("已收到的部分");
    await vi.waitFor(() => expect(svc.workbench.partial(id, run.node.id)).toContain("已收到的部分"));
    svc.abortTurn(run.node.id);
    expect((await run.completion).status).toBe("aborted");
    calls[1]!.finish("late answer");
    expect(JSON.stringify(svc.getNodeMessages(run.node.id))).toContain("已收到的部分");
    expect((await svc.getNodeDiff(id, run.node.id))[0]?.patch).toContain("// note");
    const retry = await svc.retryTurn(id, run.node.id);
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]!.prompt).toContain("actualChanges");
    calls[2]!.tool("edit_file", request);
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    expect(JSON.stringify(calls[3]!.context.messages.at(-1))).toContain("已核对上次执行回执");
    calls[3]!.finish("resume done");
    expect((await retry.completion).status).toBe("completed");
    const count = svc.db.listTurnNodes(id).length;
    // A process died between dispatch and the tool receipt. Reopen the actual SQLite file,
    // including the active private worktree, using the same recovery path as server startup.
    svc.db.db.prepare("UPDATE turn_nodes SET status='running' WHERE id=?").run(run.node.id);
    svc.workbench.event({
      type: "tool_start",
      sessionId: id,
      nodeId: run.node.id,
      toolCallId: "uncertain",
      toolName: "exec_shell",
      args: { command: "produced a side effect" },
    } as WsServerEvent);
    const reopened = new SessionTreeService(settings);
    cleanup.push(() => reopened.close());
    expect(reopened.db.getTurnNode(run.node.id)?.status).toBe("failed");
    const after = await reopened.retryTurn(id, run.node.id);
    await vi.waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4]!.prompt).toContain("结果未知");
    expect(calls[4]!.context.tools?.map((t) => t.name)).not.toContain("exec_shell");
    calls[4]!.finish("现场已核对");
    expect((await after.completion).status).toBe("completed");
    expect(reopened.db.listTurnNodes(id)).toHaveLength(count);
    expect(JSON.stringify(reopened.getNodeMessages(run.node.id))).toContain("已收到的部分");
  }, 60000);
});
