/** Opt-in desktop, narrow-screen and cross-client acceptance on a throwaway local task. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createQHarnessServer } from "../dist/index.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const pwModule = process.env.QHARNESS_PLAYWRIGHT_MODULE;
const { chromium } = await import(pwModule ? pathToFileURL(path.resolve(pwModule)).href : "playwright");
const dir = await mkdtemp(path.join(os.tmpdir(), "qh-clients-"));
const repo = path.join(dir, "project");
const executeFile = promisify(execFile);
function runtime(profile) {
  const id = profile.modelId ?? profile.id;
  const markdownFixture = "## Result\n\n- Checked\n\n" + "```python\n" + "if True:\n    pass\n" + "```";
  const model = {
    id,
    name: id,
    api: "openai-completions",
    provider: "deepseek",
    input: ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8000,
    maxTokens: 512,
  };
  return {
    model,
    completeText: async () => markdownFixture,
    streamFn: () => {
      const stream = new AssistantMessageEventStream();
      const message = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: id,
        timestamp: Date.now(),
        stopReason: "stop",
        content: [{ type: "text", text: "Acceptance response from " + id + "\n\n" + markdownFixture }],
        usage: {
          input: 1,
          output: 4,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 5,
          cost: { ...model.cost, total: 0 },
        },
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      });
      return stream;
    },
  };
}
const app = createQHarnessServer({
  dataDir: path.join(dir, "data"),
  webDistDir: path.join(root, "apps/web/dist"),
  modelFactory: { createRuntime: () => runtime({ id: "test" }), createAgentRuntime: runtime },
  oauthFetch: async () => Response.json({
    models: [
      { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol" },
      { slug: "gpt-6.2-astra", display_name: "GPT-6.2 Astra" },
    ],
  }),
});
let browser;
try {
  await cp(path.join(root, "fixtures/sample-cpp-cmake"), repo, { recursive: true });
  const { session, nodes } = await app.service.createProject({ rootPath: repo });
  const { url } = await app.listen(0);
  const cli = async (...args) => {
    const result = await executeFile(
      process.execPath,
      [
        path.join(root, "packages/cli/bin/qh.mjs"),
        ...args,
        "--task",
        session.id,
        "--json",
        "--no-input",
      ],
      {
        cwd: repo,
        env: { ...process.env, QHARNESS_URL: url },
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    return JSON.parse(result.stdout);
  };
  const initial = nodes[0],
    main = new Map([[1, initial.id]]);
  let parent = initial.id,
    stamp = initial.createdAt;
  function insert(id, prompt, parentId, branchName = "main", mode = "agent") {
    app.service.db.insertTurnNode({
      ...initial,
      id,
      kind: "agent_turn",
      userPrompt: prompt,
      parentId,
      branchName,
      createdAt: ++stamp,
      completedAt: stamp,
      contextManifest: {
        inheritedNodes: [],
        injectedFiles: [],
        pinnedArtifacts: [],
        turn: { mode, readOnly: mode === "review", inputId: id, resultRefs: [] },
      },
      capsule: { summary: prompt, decisions: [], touchedFiles: [], estimatedTokens: 4 },
    });
  }
  app.service.db.db.exec("BEGIN");
  try {
    for (let i = 2; i <= 1000; i++) {
      const id = "main-" + i;
      insert(id, "Main turn " + i, parent);
      main.set(i, id);
      parent = id;
      if (i % 100 === 0) {
        insert("review-" + i, "Review at " + i, id, "review-" + i, "review");
        insert("line-" + i, "Review follow-up at " + i, "review-" + i, "review-" + i);
      }
    }
    app.service.db.updateSessionActive(session.id, parent, "main");
    app.service.db.db.exec("COMMIT");
  } catch (error) {
    app.service.db.db.exec("ROLLBACK");
    throw error;
  }
  await cli("rewind", "#12");
  const web = await cli("web", "--no-open");
  assert.equal(new URL(web.url).searchParams.get("session"), session.id);
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.QHARNESS_BROWSER_EXECUTABLE || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(12000);
  await page.goto(web.url);
  const search = page.getByRole("textbox", { name: "定位轮次" });
  await search.waitFor().catch(async (error) => {
    throw new Error(
      [error.message, ...errors, (await page.locator("body").innerText()).slice(0, 1000)].join("\n"),
    );
  });
  const row = (id) => page.locator('[data-node="' + id + '"] .node-hit');
  const count = await cli("tree");
  assert.equal(count.nodes.length, 1020);
  await page.getByRole("button", { name: "展开折叠的 1005 轮" }).waitFor();
  await search.fill("#08");
  await row(main.get(8)).click();
  const settings = page.getByRole("dialog", { name: "工程与模型" });
  await page.getByRole("button", { name: "工程与模型" }).click();
  await settings.getByRole("tab", { name: "模型" }).click();
  await settings.getByRole("tabpanel", { name: "模型" }).waitFor();
  await settings.getByText("尚未添加模型连接。").waitFor();
  await settings.getByRole("button", { name: "关闭弹窗" }).click();
  await app.service.credentialStore.modify("openai-codex", async () => ({
    type: "oauth",
    access: "fixture-codex-access",
    refresh: "fixture-codex-refresh",
    expires: Date.now() + 3600_000,
    accountId: "fixture-codex-account",
  }));
  await page.getByRole("button", { name: "工程与模型" }).click();
  await settings.getByRole("tab", { name: "模型" }).click();
  const codexPicker = settings.getByRole("combobox", { name: "Codex 订阅模型" });
  await codexPicker.selectOption("gpt-6.2-astra");
  await settings.getByRole("button", { name: "添加所选模型" }).click();
  await settings.getByRole("button", { name: "已添加" }).waitFor();
  const savedCodex = app.service.listAgents().find(agent => agent.provider === "openai-codex");
  assert.equal(savedCodex?.modelId, "gpt-6.2-astra");
  await settings.getByRole("button", { name: "关闭弹窗" }).click();
  assert.equal(page.url(), web.url);
  assert.equal(await search.inputValue(), "#08");
  assert.equal(await row(main.get(8)).getAttribute("aria-current"), "step");
  assert.equal((await cli("tree")).session.activeNodeId, main.get(12));
  await row(main.get(8)).dblclick();
  await page.getByRole("button", { name: "切换到此轮" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal((await cli("tree")).session.activeNodeId, main.get(8));
  await page.getByRole("combobox", { name: "回复模型" }).selectOption(savedCodex.id);
  const effortPicker = page.getByRole("combobox", { name: "本轮 effort" });
  await effortPicker.selectOption("low");
  assert.equal(await effortPicker.inputValue(), "low");
  app.service.deleteAgent(savedCodex.id);
  await app.service.credentialStore.delete("openai-codex");
  // A fresh CLI process creates a child at the Web-selected point.
  const follow = await cli("task", "continue", "--text", "Continue from eight");
  assert.equal(follow.node.parentId, main.get(8));
  const after = await cli("tree");
  assert.equal(after.nodes.length, 1021);
  for (const i of [9, 10, 11, 12]) {
    assert.ok(after.nodes.some((n) => n.id === main.get(i) && n.parentId === main.get(i - 1)));
  }
  await search.fill("Continue from eight");
  await row(follow.node.id).waitFor();
  await search.fill("");
  await page.getByRole("button", { name: /展开折叠的/ }).click();
  const list = page.getByLabel("会话树节点");
  const mounted = await list.locator(".tree-row").count();
  assert.ok(mounted > 0 && mounted < 65);
  const first = await list.locator(".tree-row").first().getAttribute("data-node");
  await list.locator(".node-hit").first().focus();
  await page.keyboard.press("End");
  await page
    .waitForFunction(
      (id) => document.activeElement?.closest("[data-node]")?.getAttribute("data-node") === id,
      initial.id,
    )
    .catch(async (error) => {
      throw new Error(
        error.message +
          " " +
          JSON.stringify(
            await list.evaluate((el) => ({
              scroll: el.scrollTop,
              height: el.clientHeight,
              range: el.scrollHeight,
              first: el.querySelector(".tree-row")?.dataset.node,
              last: [...el.querySelectorAll(".tree-row")].at(-1)?.dataset.node,
              selection: el.querySelector(".selected")?.dataset.node,
              focus: document.activeElement?.outerHTML.slice(0, 170),
            })),
          ),
      );
    });
  await page.keyboard.press("Home");
  await page.waitForFunction(
    (id) => document.activeElement?.closest("[data-node]")?.getAttribute("data-node") === id,
    first,
  );
  await page.getByRole("button", { name: "折叠中间轮次" }).click();
  await search.fill("Review follow-up at 500");
  await search.press("Enter");
  await page.waitForFunction(
    () => document.activeElement?.closest("[data-node]")?.dataset.node === "line-500",
  );
  assert.equal((await cli("tree")).session.activeNodeId, follow.node.id);

  // Traverse to controls using real Tab/Enter keystrokes at a mobile viewport.
  await page.setViewportSize({ width: 390, height: 844 });
  async function tabTo(locator, max = 80) {
    await locator.waitFor();
    for (let i = 0; i < max; i++) {
      if (await locator.evaluate((el) => el === document.activeElement)) return;
      await page.keyboard.press("Tab");
    }
    throw new Error("Keyboard cannot reach " + (await locator.getAttribute("aria-label")));
  }
  await page.keyboard.press("Control+b");
  await tabTo(search);
  await page.keyboard.press("Control+a");
  await page.keyboard.type("#08");
  await page.keyboard.press("Enter");
  await page
    .waitForFunction(() => document.activeElement?.closest("[data-node]")?.dataset.node === "main-8")
    .catch(async (error) => {
      throw new Error(
        error.message +
          " " +
          JSON.stringify(
            await page.evaluate(() => ({
              query: document.querySelector(".tree-search input")?.value,
              focus: document.activeElement?.outerHTML.slice(0, 150),
              drawer: document.querySelector(".qh-app")?.className,
              matches: [...document.querySelectorAll(".tree-row")]
                .map((x) => x.getAttribute("data-node"))
                .slice(0, 10),
            })),
          ),
      );
    });
  await page.keyboard.press("Enter");
  await tabTo(page.getByRole("button", { name: "切换到此轮" }));
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal((await cli("tree")).session.activeNodeId, main.get(8));
  const participants = ["fixture-one", "fixture-two"].map(modelId => app.service.createAgent({
    name: modelId, modelId, provider: "openai-compatible", baseUrl: "http://localhost",
    enabled: true, thinkingEnabled: false,
  }));
  const discussed = await cli(
    "discuss",
    "run",
    "--models",
    participants.map((p) => p.id).join(","),
    "--text",
    "Choose a result in the browser",
  );
  assert.equal(discussed.phase, "ready");
  const chosen = page.getByRole("button", { name: "B", exact: true });
  await tabTo(chosen);
  await page.keyboard.press("Enter");
  await page.getByText("已采纳 B · fixture-two", { exact: true }).waitFor();
  assert.equal((await cli("discuss", "show", session.id, discussed.nodeId)).choice, "B");
  const dimensions = await page.evaluate(() => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth,
  }));
  assert.ok(dimensions.document <= dimensions.viewport);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.reload();
  const replyPicker = page.getByRole("combobox", { name: "回复模型" });
  await replyPicker.selectOption(participants[1].id);
  await page.getByText("发送给 fixture-two", { exact: true }).waitFor();
  const prompt = "Confirm the browser routes to fixture-two";
  await page.getByRole("textbox", { name: "对话输入框" }).fill(prompt);
  await page.getByRole("button", { name: "发送消息" }).click();
  await page.waitForFunction(() => !document.querySelector('[aria-label="对话输入框"]')?.value);
  const routed = (await cli("tree")).nodes.find(n => n.userPrompt === prompt);
  assert.equal(routed?.agentName, "fixture-two");
  assert.equal(await replyPicker.inputValue(), participants[1].id);
  const renderedReply = page.locator(".reply-text .reply-markdown").last();
  await renderedReply.getByRole("heading", {name:"Result"}).waitFor();
  assert.equal(await renderedReply.locator("pre code").innerText(), "if True:\n    pass");
  await page.context().grantPermissions(["clipboard-read","clipboard-write"], {origin:url});
  await renderedReply.getByRole("button", {name:"复制代码"}).click();
  const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(clipboardText.replace(/\r\n/g, "\n"), "if True:\n    pass");
  await page.getByRole("button", {name:"切换任务", exact:true}).click();
  const tasks = page.getByRole("dialog", {name:"切换工程任务"});
  await tasks.getByRole("searchbox", {name:"搜索工程任务"}).fill("missing-fixture-title");
  await tasks.getByText("没有匹配的任务。").waitFor();
  await tasks.getByRole("searchbox").fill(session.title);
  await tasks.getByRole("link", {name:new RegExp(session.title)}).waitFor();
  await tasks.getByRole("button",{name:"关闭弹窗"}).click();
  await search.fill("#08");
  await row(main.get(8)).press("Shift+F10");
  await page.getByRole("button",{name:"从此轮独立实现"}).click();
  const candidate = page.getByRole("dialog",{name:"独立候选实现"});
  await candidate.getByRole("button",{name:"切换工作位置并开始"}).waitFor();
  assert.equal(await candidate.getByRole("group",{name:"本次独立实现的模型"}).getByRole("checkbox",{checked:true}).count(), 2);
  await candidate.getByRole("button",{name:"关闭弹窗"}).click();
  assert.equal((await cli("tree")).session.activeNodeId, routed.id);
  await search.fill("");

  await page.getByRole("switch", { name: "本轮双模型讨论" }).click();
  assert.equal(await page.getByRole("combobox", { name: "讨论模型 A" }).inputValue(), participants[0].id);
  assert.equal(await page.getByRole("combobox", { name: "讨论模型 B" }).inputValue(), participants[1].id);
  assert.equal(await replyPicker.count(), 0);
  await page.goto(new URL("/?demo=1", url).href);
  await page.getByRole("button", {name:"进入真实开发"}).waitFor();
  assert.equal(await replyPicker.count(), 0);
  const editor = page.getByRole("textbox", {name:"对话输入框"});
  await editor.fill("carry the demo draft without sending");
  await page.getByRole("button", {name:"进入真实开发"}).click();
  await page.getByRole("button", {name:/Main Session/}).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="对话输入框"]')?.value.includes("carry the demo draft"));
  const restoredDual = page.getByRole("switch", {name:"本轮双模型讨论"});
  assert.equal(await restoredDual.getAttribute("aria-checked"), "true");
  await restoredDual.click();
  assert.equal(await replyPicker.inputValue(), participants[1].id);
  await editor.fill("/mo");
  await editor.press("Enter");
  const modelDialog = page.getByRole("dialog", {name:"选择回复模型"});
  await modelDialog.getByRole("button", {name:/fixture-one/}).click();
  await page.getByText("发送给 fixture-one", {exact:true}).waitFor();
  await editor.fill("/");
  await page.getByRole("button",{name:/\/diff/}).click();
  assert.equal(await page.getByRole("button",{name:/本轮变更/}).getAttribute("aria-current"),"page");
  await page.route("**/api/projects", route => route.fulfill({status:503,json:{error:"fixture offline"}}));
  await page.goto(url);
  await page.getByRole("heading", {name:"无法连接工程服务"}).waitFor();
  assert.equal(await editor.count(), 0);
  await page.unroute("**/api/projects");
  await page.getByRole("button",{name:"重试连接"}).click();
  await page.waitForURL("**/?session=" + session.id);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      seeded: 1020,
      main: 1000,
      reviewBranches: 10,
      mountedRows: mounted,
      narrowWidth: dimensions.viewport,
      webClickLeavesCliAt: 12,
      webCheckoutSeenByCli: 8,
      cliFollowupParent: 8,
      keyboardSelection: "B",
      pageErrors: errors,
    }),
  );
} finally {
  await browser?.close();
  await app.close();
  if (path.dirname(dir) === os.tmpdir() && path.basename(dir).startsWith("qh-clients-"))
    await rm(dir, { recursive: true, force: true });
}
