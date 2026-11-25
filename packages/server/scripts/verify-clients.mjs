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
  const id = profile.id;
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
    completeText: async () => "Acceptance response",
    streamFn: () => {
      const stream = new AssistantMessageEventStream();
      const message = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: id,
        timestamp: Date.now(),
        stopReason: "stop",
        content: [{ type: "text", text: "Acceptance response from " + id }],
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
  assert.equal((await cli("tree")).session.activeNodeId, main.get(12));
  await row(main.get(8)).dblclick();
  await page.getByRole("button", { name: "切换到此轮" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal((await cli("tree")).session.activeNodeId, main.get(8));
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
  const participants = app.service
    .listAgents()
    .filter((x) => x.enabled)
    .slice(0, 2);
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
  await page.getByText("已采纳 B", { exact: true }).waitFor();
  assert.equal((await cli("discuss", "show", session.id, discussed.nodeId)).choice, "B");
  const dimensions = await page.evaluate(() => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth,
  }));
  assert.ok(dimensions.document <= dimensions.viewport);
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
