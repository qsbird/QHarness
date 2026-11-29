import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { DiscussionFiles } from "../src/discussion-snapshot.js";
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
type Request = {
  slot: string;
  prompt: string;
  context: Context;
  finish: (text: string, failed?: boolean) => void;
  tool: (name: string, args: Record<string, string | number>) => void;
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
  const pair = {agentAId:"", agentBId:""};
  const settings = {
    dataDir: path.join(dir, "data"),
    onEvent: (e: WsServerEvent) => events.push(e),
    modelFactory: {
      createRuntime: () => factory("single"),
      createAgentRuntime: (p: { id: string }) => factory(p.id === pair.agentAId ? "A" : "B"),
    },
  };
  const svc = new SessionTreeService(settings);
  const modelConnection = (id: string) => svc.createAgent({name:id, modelId:id, provider:"openai-compatible",
    baseUrl:"http://localhost", enabled:true, thinkingEnabled:false}).id;
  pair.agentAId=modelConnection("fixture-A");
  pair.agentBId=modelConnection("fixture-B");
  cleanup.push(() => svc.close());
  const { session } = await svc.createProject({ rootPath: repo });
  const start = () =>
    svc.startTurn(session.id, {
      parentId: svc.db.getSession(session.id)!.activeNodeId,
      prompt: "Compare",
      mode: "discuss",
      discussion: pair,
    });
  return { svc, id: session.id, start, calls, events, repo, settings, pair };
}
describe("frozen workbench turns", () => {
  it("pins referenced file lines to the submission tree and keeps one-turn material out of later inputs", async () => {
    const {svc,id,calls,pair} = await setup();
    const parentId = svc.db.getSession(id)!.activeNodeId!;
    const path = "src/calculator.cpp";
    expect(await svc.searchReferenceFiles(id,parentId,"calculator.cpp")).toContain(path);
    const file = await svc.operations.file(id,parentId,"new",path);
    const ref = {kind:"file" as const,path,blobHash:file.blobHash,startLine:1,endLine:1};
    await expect(svc.startTurn(id,{parentId,prompt:"stale",references:[{...ref,blobHash:"outdated"}]})).rejects.toThrow("已变化");
    await expect(svc.startTurn(id,{parentId,prompt:"hidden",references:[{...ref,path:".git/config"}]})).rejects.toThrow();
    expect(calls).toHaveLength(0);
    const material = svc.workbench.attach(id,"persistent.log","task-wide-log-marker");
    const run = await svc.startTurn(id,{parentId,prompt:"read the supplied log",references:[
      ref,{kind:"text",name:"trace",content:"only-this-turn-marker"},
    ]});
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const original = svc.discussions.input(id,run.node.id).canonicalPrompt;
    expect(original).toContain(path + " L1–1 blob=" + file.blobHash);
    expect(original).toContain("task-wide-log-marker");
    expect(original).toContain("only-this-turn-marker");
    calls[0]!.finish("acknowledged");
    await run.completion;
    svc.workbench.detach(id,material.name,material.hash);
    const dual = await svc.startTurn(id,{parentId:run.node.id,prompt:"compare",mode:"discuss",discussion:pair,
      references:[{kind:"text",name:"new note",content:"dual-only-marker"}]});
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[1]!.context).toEqual(calls[2]!.context);
    const following = svc.discussions.input(id,dual.node.id).canonicalPrompt;
    expect(following).toContain("dual-only-marker");
    expect(following).not.toContain("only-this-turn-marker");
    expect(following).not.toContain("task-wide-log-marker");
    expect(svc.discussions.input(id,run.node.id).canonicalPrompt).toBe(original);
    svc.abortTurn(dual.node.id);
    await dual.completion;
  },60000);
  it("limits ordinary questions and retries to inspection tools, including unadvertised calls", async () => {
    const { svc, id, calls, pair } = await setup();
    const acp = svc.createAgent({name:"fixture-acp",modelId:"fixture",provider:"agy-acp",enabled:true,baseUrl:"",thinkingEnabled:false});
    const head = svc.db.getSession(id)!.activeNodeId;
    await expect(svc.startTurn(id,{parentId:head,prompt:"Inspect",readOnly:true,agentId:acp.id})).rejects.toThrow("不支持本轮只读");
    expect(svc.db.getSession(id)!.activeNodeId).toBe(head);
    svc.db.setReplyModel(id, pair.agentBId);
    const run = await svc.startTurn(id, {parentId: svc.db.getSession(id)!.activeNodeId, prompt:"Inspect", readOnly:true});
    expect(run.node.contextManifest.turn?.readOnly).toBe(true);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.slot).toBe("B");
    const tools = calls[0]!.context.tools!.map(t => t.name).sort();
    expect(tools).toEqual(["grep_files","list_files","read_file","read_scratch_artifact"]);
    calls[0]!.tool("write_file", {path:"src/denied.cpp",contents:"unexpected"});
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.context.messages.at(-1)).toMatchObject({role:"toolResult",isError:true});
    calls[1]!.tool("read_file", {path:"CMakeLists.txt"});
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    const read = calls[2]!.context.messages.at(-1);
    expect(read).toMatchObject({role:"toolResult",isError:false});
    expect(JSON.stringify(read)).toContain("cmake_minimum_required");
    calls[2]!.finish("offline", true);
    expect((await run.completion).status).toBe("failed");
    svc.db.setReplyModel(id, pair.agentAId);
    const retry = await svc.retryTurn(id,run.node.id);
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3]!.slot).toBe("B");
    expect(calls[3]!.context.tools!.map(t=>t.name).sort()).toEqual(tools);
    expect(svc.steerTurn(run.node.id,"also summarize tests")).toBe(true);
    calls[3]!.finish("first answer");
    await vi.waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4]!.prompt).toContain("also summarize tests");
    calls[4]!.finish("final answer");
    expect((await retry.completion).codeState?.changedFiles).toEqual([]);
    expect(() => svc.steerTurn(run.node.id,"too late")).toThrow();
    const writable = await svc.startTurn(id,{parentId:run.node.id,prompt:"Implement"});
    await vi.waitFor(() => expect(calls).toHaveLength(6));
    expect(calls[5]!.slot).toBe("A");
    expect(calls[5]!.context.tools?.map(t=>t.name)).toContain("write_file");
    calls[5]!.finish("ready");
    await writable.completion;
  });
  it("publishes both finals together, reuses immutable calls on retry, supports every adoption and keeps sibling inputs", async () => {
    const { svc, id, start, calls, events } = await setup();
    const run = await start(),
      discussion = run.node.id;
    expect(() => svc.steerTurn(discussion,"late edit")).toThrow();
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls[0]!.context).toEqual(calls[1]!.context);
    expect(calls[0]!.context.tools?.map(t => t.name).sort()).toEqual(["grep_files","list_files","read_file"]);
    calls[0]!.finish("first-alpha");
    await Promise.resolve();
    expect(calls).toHaveLength(2);
    calls[1]!.finish("first-beta");
    await vi.waitFor(() => expect(calls.length).toBe(4));
    for (const c of calls.slice(2)) {
      expect(c.context.tools).toBeUndefined();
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
  it("lets independent drafts search and read the frozen tree, including on retry after a live edit", async () => {
    const { svc, id, calls, start } = await setup();
    const rt = await svc.getTaskRuntime(id);
    const project = svc.db.getProject(svc.db.getSession(id)!.projectId)!;
    svc.updateZonePolicy(project.id, { ...project.zonePolicy, rules: [
      ...project.zonePolicy.rules,
      { id: "hide", source: "user", zone: "hidden", pattern: "src/main.cpp" },
      { id: "scratch", source: "user", zone: "scratch", pattern: "tests/**" },
    ] });
    const run = await start();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    const source = path.join(rt.realRootPath, "src/calculator.cpp");
    writeFileSync(source, "external-live-edit");
    calls[0]!.tool("list_files", { query: ".cpp" });
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    const listed = JSON.stringify(calls[2]!.context.messages.at(-1));
    expect(listed).toContain("src/calculator.cpp");
    expect(listed).not.toContain("main.cpp");
    expect(listed).not.toContain("test_calculator");
    calls[2]!.tool("grep_files", { path: "src", query: "return a - b;" });
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    expect(JSON.stringify(calls[3]!.context.messages.at(-1))).toContain("return a - b;");
    calls[3]!.tool("read_file", { path: "src/main.cpp" });
    await vi.waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4]!.context.messages.at(-1)).toMatchObject({ isError: true });
    calls[4]!.tool("exec_shell", { command: "echo denied" });
    await vi.waitFor(() => expect(calls).toHaveLength(6));
    expect(calls[5]!.context.messages.at(-1)).toMatchObject({ isError: true });
    calls[5]!.finish("Draft A with sources.");
    calls[1]!.finish("disconnected", true);
    expect((await run.completion).status).toBe("failed");
    const retry = await svc.retryDiscussion(id, run.node.id);
    await vi.waitFor(() => expect(calls).toHaveLength(7));
    expect(calls[6]!.context).toEqual(calls[1]!.context);
    calls[6]!.tool("read_file", { path: "src/calculator.cpp", startLine: 1, endLine: 50 });
    await vi.waitFor(() => expect(calls).toHaveLength(8));
    const read = JSON.stringify(calls[7]!.context.messages.at(-1));
    expect(read).toContain("return a - b;");
    expect(read).not.toContain("external-live-edit");
    calls[7]!.finish("Draft B with sources.");
    await vi.waitFor(() => expect(calls).toHaveLength(10));
    for (const call of calls.slice(8)) {
      expect(call.context.tools).toBeUndefined();
      expect(call.prompt).toContain("Draft A with sources.");
      expect(call.prompt).toContain("Draft B with sources.");
      call.finish("final");
    }
    expect((await retry.completion).status).toBe("completed");
    expect(readFileSync(source,"utf8")).toBe("external-live-edit");
  }, 60000);
  it("retries legacy drafts with their original tool-free request", async () => {
    const { svc, id, calls, start } = await setup();
    const run = await start();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    svc.abortTurn(run.node.id);
    await run.completion;
    const legacy = svc.discussions.input(id, run.node.id);
    delete legacy.snapshot;
    legacy.canonicalPrompt = "original tool-free context";
    svc.db.db.prepare("UPDATE wb_inputs SET payload=? WHERE node_id=?").run(JSON.stringify(legacy), run.node.id);
    const retry = await svc.retryDiscussion(id, run.node.id);
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    for (const call of calls.slice(2)) {
      expect(call.context.tools).toBeUndefined();
      expect(call.prompt).toBe(legacy.canonicalPrompt);
    }
    svc.abortTurn(run.node.id);
    await retry.completion;
  }, 60000);
  it("searches the entire eligible snapshot on the first call and paginates matches only", async () => {
    const { svc, id } = await setup();
    const git = (await svc.getTaskRuntime(id)).shadowGit;
    const base = svc.db.getTurnNode(svc.db.getSession(id)!.activeNodeId!)!.codeState!.postTreeHash;
    const ordinary = await git.storeBlob(Buffer.from("irrelevant\n"));
    const match = await git.storeBlob(Buffer.from("prefix\nunique-[needle]\n"));
    const oversized = await git.storeBlob(Buffer.from("unique-[needle]" + "x".repeat(2 * 1024 * 1024)));
    const files: Record<string, string> = { "a-private.txt": match, "a-large.txt": oversized };
    for (let i = 0; i < 1650; i++) files["before/" + i + ".txt"] = ordinary;
    for (let i = 0; i < 16; i++) files["zzhit/" + i + ".txt"] = match;
    const reader = new DiscussionFiles(git, {
      version: 1, tree: await git.withBlobs(base, files),
      policy: { version: 1, defaultZone: "readonly", rules: [{ id: "hidden", source: "user", pattern: "a-private.txt", zone: "hidden" }] },
      overrides: [],
    });
    const signal = new AbortController().signal;
    const first = JSON.parse(await reader.execute("grep_files", { query: "UNIQUE-[NEEDLE]" }, signal));
    expect(first).toMatchObject({ matchedFiles: 16, nextOffset: 12 });
    expect(first.matches).toHaveLength(12);
    expect(first.matches.every((m: {path:string;line:number}) => m.path.startsWith("zzhit/") && m.line === 2)).toBe(true);
    const next = JSON.parse(await reader.execute("grep_files", {query: "UNIQUE-[NEEDLE]", offset: 12}, signal));
    expect(next.matches).toHaveLength(4);
    expect(next.nextOffset).toBeNull();
    expect(JSON.parse(await reader.execute("grep_files", {path:"zzhit/8.txt",query:"unique-[needle]"},signal))).toMatchObject({ matchedFiles:1 });
    await expect(reader.execute("read_file", {path:"a-large.txt"}, signal)).rejects.toThrow("2 MiB");
    await expect(reader.execute("read_file", {path:"../src/file"}, signal)).rejects.toThrow();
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
    const { svc, id, calls, pair } = await setup(),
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
