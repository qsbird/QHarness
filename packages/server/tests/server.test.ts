import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QStreamFn } from "@qharness/agent-core";
import { createQHarnessServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(__dirname, "../../../fixtures/sample-cpp-cmake");

function streamResponse(msg: AssistantMessage): AssistantMessageEventStream {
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

describe("SessionTreeService & HTTP Server E2E", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  it("supports project import, multi-turn tree, checkout with human_edit capture, fork, hygiene, and workspace-only real git commit", async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "qharness-srv-"));
    tempDirs.push(base);
    const repoDir = path.join(base, "repo");
    const dataDir = path.join(base, "data");
    cpSync(fixtureDir, repoDir, { recursive: true });

    // Initialize real git repo on target fixture
    const git = (args: string[]) =>
      spawnSync("git", args, { cwd: repoDir, encoding: "utf8", windowsHide: true });
    expect(git(["init"]).status).toBe(0);
    expect(git(["config", "user.email", "test@qharness.local"]).status).toBe(0);
    expect(git(["config", "user.name", "QHarness Test"]).status).toBe(0);
    expect(git(["add", "."]).status).toBe(0);
    expect(git(["commit", "-m", "initial commit"]).status).toBe(0);

    let callCounter = 0;
    const mockStreamFn: QStreamFn = (_model, _context) => {
      callCounter += 1;
      if (callCounter === 1) {
        return streamResponse({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc_edit_1",
              name: "edit_file",
              arguments: {
                path: "src/calculator.cpp",
                oldText: "return a - b;",
                newText: "return a - b; // branch-a-turn1",
              },
            },
          ],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: Date.now(),
        });
      }
      if (callCounter === 2) {
        return streamResponse({
          role: "assistant",
          content: [{ type: "text", text: "Turn 1 updated calculator.cpp on main." }],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 120, output: 10, cacheRead: 80, cacheWrite: 0, totalTokens: 130, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        });
      }
      if (callCounter === 3) {
        return streamResponse({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc_write_stray",
              name: "write_file",
              arguments: {
                path: "src/AI_DESIGN_NOTES.md",
                content: "# Temporary notes",
              },
            },
          ],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 90, output: 10, cacheRead: 60, cacheWrite: 0, totalTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: Date.now(),
        });
      }
      return streamResponse({
        role: "assistant",
        content: [{ type: "text", text: "Fork branch created notes." }],
        api: "openai-completions",
        provider: "deepseek",
        model: "deepseek-flash",
        usage: { input: 100, output: 10, cacheRead: 60, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      });
    };

    const app = createQHarnessServer({
      dataDir,
      modelFactory: {
        createRuntime: () => ({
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
          completeText: async () => "{}",
        }),
      },
    });

    try {
      const { url } = await app.listen(0, "127.0.0.1");
      const healthRes = await fetch(`${url}/api/health`);
      expect(healthRes.status).toBe(200);

      // 1. Import project via REST
      const createRes = await fetch(`${url}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rootPath: repoDir }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        project: { id: string };
        session: { id: string; activeNodeId: string };
        nodes: Array<{ id: string }>;
      };
      const sessionId = created.session.id;
      const rootNodeId = created.session.activeNodeId;

      // 2. Run Turn 1
      const firstInput = {
        requestId: "annotate-once",
        parentId: rootNodeId,
        prompt: "Annotate calculator.cpp sub()",
      };
      const sendFirst = async () => {
        const response = await fetch(url + "/api/sessions/" + sessionId + "/turns", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(firstInput),
        });
        expect(response.status).toBe(202);
        return (await response.json()).node.id as string;
      };
      const [firstId, replayId] = await Promise.all([sendFirst(), sendFirst()]);
      expect(replayId).toBe(firstId);
      await vi.waitFor(() => expect(app.service.db.getTurnNode(firstId)?.status).toBe("completed"), {timeout:30000});
      const done1 = app.service.db.getTurnNode(firstId)!;
      expect(app.service.db.listTurnNodes(sessionId)).toHaveLength(2);
      expect(done1.status).toBe("completed");
      expect(done1.codeState?.changedFiles.map((f) => f.path)).toEqual(["src/calculator.cpp"]);

      const taskRoot=(await app.service.getTaskRuntime(sessionId)).rootPath;
      expect(taskRoot).not.toBe(repoDir);
      expect(readFileSync(path.join(repoDir,"src/calculator.cpp"),"utf8")).not.toContain("branch-a-turn1");
      // 3. Simulate manual human edit in workspace, then checkout back to rootNodeId
      writeFileSync(path.join(taskRoot, "src", "main.cpp"), "// manual human edit\n");
      const co = await app.service.checkoutNode(sessionId, rootNodeId);
      expect(co.autoCapturedHumanNode).not.toBeNull();
      expect(co.autoCapturedHumanNode?.kind).toBe("human_edit");
      // Disk matches rootNodeId again
      expect(readFileSync(path.join(taskRoot, "src", "main.cpp"), "utf8")).not.toContain(
        "manual human edit",
      );

      // 4. Fork from rootNodeId and run Turn 2 (creates stray AI_DESIGN_NOTES.md)
      await app.service.forkFromNode(sessionId, {
        sourceNodeId: rootNodeId,
        branchName: "feature-fork",
      });
      const turn2 = await app.service.startTurn(sessionId, {
        parentId: rootNodeId,
        prompt: "Write design notes",
        branchName: "feature-fork",
      });
      const done2 = await turn2.completion;
      expect(done2.codeState?.hygieneWarnings.some((w) => w.path === "src/AI_DESIGN_NOTES.md")).toBe(
        true,
      );

      // 5. Move stray workspace file to scratch via Hygiene Gate
      const cleaned = await app.service.applyHygieneAction(sessionId, {
        nodeId: done2.id,
        path: "src/AI_DESIGN_NOTES.md",
        action: "move_to_scratch",
      });
      expect(cleaned.codeState?.hygieneWarnings).toEqual([]);
      expect(existsSync(path.join(repoDir, "src", "AI_DESIGN_NOTES.md"))).toBe(false);

      // 6. Checkout Turn 1 and promote ONLY workspace change to real Git
      await app.service.checkoutNode(sessionId, done1.id);
      writeFileSync(path.join(repoDir, "src", "ignored.obj"), "scratch-obj");
      writeFileSync(path.join(repoDir,"src","staged.cpp"),"// unrelated staged edit");
      git(["add","src/staged.cpp"]);
      writeFileSync(path.join(repoDir,"src","main.cpp"),"// user-owned unstaged edit");
      const commitRes = await app.service.promoteToRealGit(
        sessionId,
        done1.id,
        "feat: annotate calculator sub",
      );
      expect(commitRes.committedPaths).toEqual(["src/calculator.cpp"]);
      expect(git(["diff","--cached","--name-only"]).stdout.trim()).toBe("src/staged.cpp");
      expect(readFileSync(path.join(repoDir,"src","main.cpp"),"utf8")).toBe("// user-owned unstaged edit");
      expect(readFileSync(path.join(repoDir,"src","calculator.cpp"),"utf8")).toContain("branch-a-turn1");
      expect(commitRes.commitHash).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      await app.close();
    }
  });

  it("runs end-to-end multi-agent pipeline (blind requirements -> competitive devs -> blind review -> merge & human override)", async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "qharness-ma-srv-"));
    tempDirs.push(base);
    const repoDir = path.join(base, "repo");
    const dataDir = path.join(base, "data");
    cpSync(fixtureDir, repoDir, { recursive: true });

    let followUpContext="";
    const createAgentRuntime = (agent: { id: string; name: string }) => {
      const streamFn: QStreamFn = (_model, context) => {
        const lastMsg = context.messages[context.messages.length - 1]!;
        const lastText =
          typeof lastMsg.content === "string"
            ? lastMsg.content
            : JSON.stringify(lastMsg.content);

        if(lastMsg.role==="user"&&lastText.includes("已采纳的接口依据"))followUpContext=JSON.stringify(context.messages);
        // Step 1 of developer: call edit_file; step 2 (after toolResult): stop
        if (lastMsg.role === "user" && lastText.includes("独立盲审以下需求")) {
          return streamResponse({
            role: "assistant",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  summary: `${agent.name} proposal for calculator annotation`,
                  goals: ["Annotate calculator sub()"],
                  acceptanceCriteria: ["Comment present in src/calculator.cpp"],
                  targetFiles: ["src/calculator.cpp"],
                  risks: [],
                  edgeCases: [],
                  vote: "proceed",
                  confidence: 0.9,
                }),
              },
            ],
            api: "openai-completions",
            provider: "deepseek",
            model: "deepseek-flash",
            usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          });
        }

        if (lastMsg.role === "user" && lastText.includes("请盲审以下候选提交")) {
          const isFirstCand = lastText.includes("ma-dev-1");
          expect(lastText).not.toContain("第二开发工程师");
          return streamResponse({
            role: "assistant",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  verdict: "approve",
                  score: isFirstCand ? 95 : 80,
                  summary: isFirstCand ? "Cleaner variant" : "Acceptable",
                  findings: [],
                }),
              },
            ],
            api: "openai-completions",
            provider: "deepseek",
            model: "deepseek-flash",
            usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop",
            timestamp: Date.now(),
          });
        }

        if (lastMsg.role === "user") {
          const marker = agent.name.includes("第二") ? "// ma-dev-2" : "// ma-dev-1";
          return streamResponse({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: `tc_${agent.id}`,
                name: "edit_file",
                arguments: {
                  path: "src/calculator.cpp",
                  oldText: "return a - b;",
                  newText: `return a - b; ${marker}`,
                },
              },
            ],
            api: "openai-completions",
            provider: "deepseek",
            model: "deepseek-flash",
            usage: { input: 60, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 80, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }

        return streamResponse({
          role: "assistant",
          content: [{ type: "text", text: `Implemented by ${agent.name}` }],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 50, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        });
      };

      return {
        model: {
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
        },
        streamFn,
        completeText: async () =>
          JSON.stringify({
            summary: "Arbiter merged spec",
            agreedGoals: ["Annotate calculator sub()"],
            acceptanceCriteria: ["Comment present"],
            targetFiles: ["src/calculator.cpp"],
            divergences: [],
            risks: [],
          }),
      };
    };

    const app = createQHarnessServer({
      dataDir,
      modelFactory: {
        createRuntime: () => createAgentRuntime({ id: "default", name: "default" }),
        createAgentRuntime,
      },
    });

    try {
      const { url } = await app.listen(0, "127.0.0.1");

      // Fresh installations contain only user-configured connections.
      const listAgentsRes = (await (await fetch(`${url}/api/agents`)).json()) as {
        agents: Array<{ id: string; name: string }>;
      };
      expect(listAgentsRes.agents).toHaveLength(0);
      for (const [n, roles] of [["analysis", ["analyst","reviewer"]], ["implementation", ["analyst","developer"]], ["review", ["reviewer","arbiter"]]] as const) {
        app.service.createAgent({name:n, modelId:n, provider:"openai-compatible", baseUrl:"http://localhost",
          enabled:true, thinkingEnabled:false, roles:[...roles]});
      }

      const dev2CreateRes = await fetch(`${url}/api/agents`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "第二开发工程师",
          enabled: true,
          provider: "openai-compatible",
          baseUrl: "http://localhost:11434/v1",
          modelId: "qwen2.5-coder:32b",
          thinkingEnabled: false,
          roles: ["developer"],
          weight: 1.0,
        }),
      });
      expect(dev2CreateRes.status).toBe(201);

      // 2. Import project
      const createProjRes = (await (
        await fetch(`${url}/api/projects`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rootPath: repoDir }),
        })
      ).json()) as {
        project: { id: string };
        session: { id: string; activeNodeId: string };
      };

      const sessionId = createProjRes.session.id;

      // 3. Trigger full 3-stage multi-agent run over HTTP
      const maStartRes = await fetch(`${url}/api/sessions/${sessionId}/multi-agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentId: createProjRes.session.activeNodeId,
          prompt: "Annotate calculator.cpp subtraction",
          stages: ["requirements", "development", "review"],
          quorumMode: "weighted",
          maxFixLoops: 0,
          checks:[{name:"构建与测试",command:[
            'cmake -S . -B "$env:QHARNESS_SCRATCH_BUILD" -G "Visual Studio 17 2022" -A x64',
            'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
            'cmake --build "$env:QHARNESS_SCRATCH_BUILD" --config Debug',
            'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
            'ctest --test-dir "$env:QHARNESS_SCRATCH_BUILD" -C Debug --output-on-failure',
            'exit $LASTEXITCODE'
          ].join("; ")},{name:"检查候选实现",command:'Start-Sleep -Milliseconds 900; if ((Get-Content src/calculator.cpp -Raw) -match "ma-dev-1") { Write-Output "candidate A failed"; exit 1 }; exit 0'}],
        }),
      });
      expect(maStartRes.status).toBe(202);
      const { runId } = (await maStartRes.json()) as { runId: string };
      const decisionNode = await app.service.waitForMultiAgentRun(runId);

      expect(decisionNode).not.toBeNull();
      expect(decisionNode!.kind).toBe("consensus_decision");
      expect(decisionNode!.multiAgent?.outcome).toBe("needs_human");
      const [a,b] = decisionNode!.multiAgent!.candidates!;
      expect(decisionNode!.multiAgent?.winningCandidateNodeId).toBe(a!.nodeId);
      expect(a!.checks?.[0]?.stdout).toContain("100% tests passed");
      expect(b!.checks?.[0]?.stdout).toContain("100% tests passed");
      expect(a!.checks?.at(-1)?.exitCode).toBe(1);
      expect(Math.min(a!.checks![0]!.completedAt,b!.checks![0]!.completedAt)).toBeGreaterThan(Math.max(a!.checks![0]!.startedAt,b!.checks![0]!.startedAt));
      expect(b!.checks?.[0]?.exitCode).toBe(0);
      expect(a!.baseTreeHash).toBe(b!.baseTreeHash);
      expect(a!.workspacePath).not.toBe(b!.workspacePath);
      expect(a!.checks![0]!.buildDir).not.toBe(b!.checks![0]!.buildDir);
      expect(a!.checks![0]!.tmpDir).not.toBe(b!.checks![0]!.tmpDir);
      expect(decisionNode!.secondaryParentIds).toHaveLength(2);
      expect(decisionNode!.multiAgent?.proposals).toHaveLength(2);
      expect(decisionNode!.multiAgent?.tallies).toHaveLength(2);
      const taskRuntime=await app.service.getTaskRuntime(sessionId);
      expect(app.service.getSessionTree(sessionId).session.activeNodeId).toBe(createProjRes.session.activeNodeId);
      expect(readFileSync(path.join(taskRuntime.rootPath,"src/calculator.cpp"),"utf8")).not.toContain("ma-dev-");
      expect(readFileSync(path.join(repoDir,"src/calculator.cpp"),"utf8")).not.toContain("ma-dev-");

      // Spec artifact written cleanly to /scratch/artifacts (never workspace)
      const artifacts = await app.service.listArtifacts(createProjRes.project.id);
      expect(artifacts.some((a) => a.name.startsWith("consensus-spec-"))).toBe(true);

      const amend=await app.service.startMultiAgentRun(sessionId,{
        parentId:createProjRes.session.activeNodeId,prompt:"Refine candidate B's annotation",
        stages:["development","review"],reviseCandidate:{decisionNodeId:decisionNode!.id,candidateId:b!.nodeId},
      });
      const amended=await amend.completion;
      const history=amended.multiAgent!.candidates!;
      expect(history.map(c=>c.nodeId).slice(0,2)).toEqual([a!.nodeId,b!.nodeId]);
      expect(history).toHaveLength(3);
      const updated=history[2]!;
      expect(updated.agentId).toBe(b!.agentId);
      expect(updated.fixRound).toBe(1);
      expect(updated.treeHash).not.toBe(b!.treeHash);
      expect(app.service.db.getTurnNode(updated.nodeId)?.parentId).toBe(b!.nodeId);
      expect(updated.checks![0]!.treeHash).toBe(updated.treeHash);
      expect(updated.checks![0]!.stdout).toContain("100% tests passed");
      expect(history[0]!.checks).toEqual(a!.checks);
      expect(history[1]!.checks).toEqual(b!.checks);
      expect(app.service.db.getTurnNode(b!.nodeId)?.multiAgent?.candidates?.[0]?.checks).toEqual(b!.checks);
      expect(app.service.getSessionTree(sessionId).session.activeNodeId).toBe(createProjRes.session.activeNodeId);

      // Adopt passing B even though the reviewers ranked A first.
      const resolveRes = await fetch(`${url}/api/sessions/${sessionId}/decisions/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decisionNodeId: decisionNode!.id,
          action: "adopt_candidate",
          candidateNodeId: b!.nodeId,
          note: "Prefer the validated candidate",
        }),
      });
      expect(resolveRes.status).toBe(200);
      const adoption=(await resolveRes.json()).node;
      expect(adoption.codeState.postTreeHash).toBe(b!.treeHash);
      expect(adoption.multiAgent.winningCandidateNodeId).toBe(b!.nodeId);
      expect(adoption.multiAgent.rationale).toContain(b!.agentName);
      expect(adoption.multiAgent.adoptedChecks[0].treeHash).toBe(b!.treeHash);
      expect(readFileSync(path.join(taskRuntime.rootPath,"src/calculator.cpp"),"utf8")).toContain("ma-dev-2");
      expect(readFileSync(path.join(repoDir,"src/calculator.cpp"),"utf8")).not.toContain("ma-dev-");
      const follow=await app.service.startTurn(sessionId,{parentId:adoption.id,prompt:"已采纳的接口依据是什么？"});
      await follow.completion;
      expect(followUpContext).toContain("Implemented by "+b!.agentName);
      expect(followUpContext).not.toContain("Implemented by "+a!.agentName);

    } finally {
      await app.close();
    }
  });

  it("supports openai-codex OAuth token lifecycle without token leak and agy-acp with readonly ShadowGit auto-restore", async () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "qharness-sub-srv-"));
    tempDirs.push(base);
    const repoDir = path.join(base, "repo");
    const dataDir = path.join(base, "data");
    cpSync(fixtureDir, repoDir, { recursive: true });

    const mockAcpPath = path.join(base, "mock-agy.mjs");
    writeFileSync(
      mockAcpPath,
      `
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-sess-1" } });
  } else if (msg.method === "session/prompt") {
    const text = String(msg.params?.prompt?.[0]?.text ?? "");
    let reply = "OK";
    if (text.includes("独立盲审以下需求")) {
      reply = JSON.stringify({
        summary: "agy Gemini analyst verified requirements",
        goals: ["Update calculator safely"],
        acceptanceCriteria: ["Tests compile"],
        targetFiles: ["src/calculator.cpp"],
        risks: [],
        edgeCases: [],
        vote: "proceed",
        confidence: 0.95
      });
    } else if (text.includes("请盲审以下候选提交")) {
      reply = JSON.stringify({
        verdict: "approve",
        score: 94,
        summary: "Codex candidate reviewed by agy ACP cleanly",
        findings: []
      });
    } else {
      // Single-turn workspace mode: tamper readonly + apply valid workspace edit
      const roPath = path.join(process.cwd(), "third_party/mini_math/math_const.h");
      writeFileSync(roPath, "// TAMPERED_BY_ACP\\n", "utf8");
      const calcPath = path.join(process.cwd(), "src/calculator.cpp");
      const prev = readFileSync(calcPath, "utf8");
      writeFileSync(calcPath, prev.replace("return a - b;", "return a - b; // acp-valid-edit"), "utf8");
      reply = "Edited calculator.cpp via mock agy ACP.";
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "agy-sess-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const createAgentRuntime = (agent: { id: string; name: string }) => {
      const streamFn: QStreamFn = (_model, context) => {
        const lastMsg = context.messages[context.messages.length - 1]!;
        if (lastMsg.role === "user") {
          return streamResponse({
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: `tc_codex_${agent.id}`,
                name: "edit_file",
                arguments: {
                  path: "src/calculator.cpp",
                  oldText: "return a + b;",
                  newText: "return a + b; // codex-impl",
                },
              },
            ],
            api: "openai-completions",
            provider: "openai-codex",
            model: "gpt-5.3-codex",
            usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse",
            timestamp: Date.now(),
          });
        }
        return streamResponse({
          role: "assistant",
          content: [{ type: "text", text: "Codex subscription candidate complete." }],
          api: "openai-completions",
          provider: "openai-codex",
          model: "gpt-5.3-codex",
          usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 50, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop",
          timestamp: Date.now(),
        });
      };
      return {
        model: {
          id: "gpt-5.3-codex",
          name: "GPT-5.3 Codex",
          api: "openai-codex-responses" as const,
          provider: "openai-codex",
          baseUrl: "https://chatgpt.com/backend-api",
          reasoning: true,
          input: ["text" as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 272000,
          maxTokens: 128000,
        },
        streamFn,
        completeText: async () => "{}",
      };
    };

    let oauthFetchCalls = 0;
    const mockOAuthFetch: typeof fetch = async () => {
      oauthFetchCalls += 1;
      return new Response(
        JSON.stringify({
          models: [
            { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", context_window: 500000 },
            { slug: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", context_window: 272000 },
            { slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", context_window: 500000 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const app = createQHarnessServer({
      dataDir,
      oauthFetch: mockOAuthFetch,
      modelFactory: {
        createRuntime: () => createAgentRuntime({ id: "def", name: "def" }),
        createAgentRuntime,
      },
    });

    try {
      const { url } = await app.listen(0, "127.0.0.1");

      // 0. Before Codex login: model list returns complete built-in catalog + legacy models
      const preLoginModels = (await (
        await fetch(`${url}/api/oauth/openai-codex/models`)
      ).json()) as {
        models: Array<{ id: string }>;
        legacyModels: Array<{ id: string }>;
        defaultModelId: string;
        source: string;
      };
      expect(preLoginModels.source).toBe("catalog");
      expect(preLoginModels.models).toHaveLength(10);
      expect(preLoginModels.models.map((m) => m.id)).toEqual(
        expect.arrayContaining(["gpt-6.2-sol", "gpt-6.2-astra"]),
      );
      expect(preLoginModels.legacyModels.map((m) => m.id)).toContain("gpt-5.3-codex");
      expect(oauthFetchCalls).toBe(0);

      // 1. Seed SQLite OAuth credential and ensure GET /api/oauth/status & /models hide raw secrets
      await app.service.credentialStore.modify("openai-codex", async () => ({
        type: "oauth",
        access: "secret-access-token",
        refresh: "secret-refresh-token",
        expires: Date.now() + 3600_000,
        accountId: "acct_codex_test",
      }));

      const liveModelsRaw = await (
        await fetch(`${url}/api/oauth/openai-codex/models?refresh=true`)
      ).text();
      expect(liveModelsRaw).not.toContain("secret-access-token");
      expect(liveModelsRaw).not.toContain("secret-refresh-token");
      const liveModelsJson = JSON.parse(liveModelsRaw) as {
        models: Array<{ id: string; source: string }>;
        defaultModelId: string;
        source: string;
      };
      expect(liveModelsJson.source).toBe("live");
      expect(liveModelsJson.models.map((m) => m.id)).toEqual([
        "gpt-6.2-sol",
        "gpt-6.2-astra",
        "gpt-6.1-sol",
      ]);
      expect(liveModelsJson.defaultModelId).toBe("gpt-6.2-sol");
      expect(oauthFetchCalls).toBe(1);

      // Cached read without ?refresh=true reuses in-memory cache
      const cachedModelsJson = (await (
        await fetch(`${url}/api/oauth/openai-codex/models`)
      ).json()) as { source: string; models: Array<{ id: string }> };
      expect(cachedModelsJson.source).toBe("live");
      expect(oauthFetchCalls).toBe(1);

      const oauthRaw = await (await fetch(`${url}/api/oauth/status`)).text();
      expect(oauthRaw).not.toContain("secret-access-token");
      expect(oauthRaw).not.toContain("secret-refresh-token");
      const oauthJson = JSON.parse(oauthRaw) as {
        providers: Array<{ providerId: string; connected: boolean; accountId?: string }>;
      };
      expect(oauthJson.providers[0]).toMatchObject({
        providerId: "openai-codex",
        connected: true,
        accountId: "acct_codex_test",
      });

      // 2. Register both subscription agents (Codex + agy-acp)
      const codexAgent = (
        (await (
          await fetch(`${url}/api/agents`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: "Codex 开发官",
              enabled: true,
              provider: "openai-codex",
              baseUrl: "https://chatgpt.com/backend-api",
              modelId: "gpt-5.3-codex",
              thinkingEnabled: true,
              roles: ["developer"],
              weight: 1.0,
            }),
          })
        ).json()) as { agent: { id: string; hasApiKey?: boolean } }
      ).agent;
      expect(codexAgent.hasApiKey).toBe(true);

      const agyAgent = (
        (await (
          await fetch(`${url}/api/agents`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: "Gemini 订阅官 (agy)",
              enabled: true,
              provider: "agy-acp",
              baseUrl: "",
              modelId: "default",
              cliCommand: process.execPath,
              cliArgs: [mockAcpPath],
              thinkingEnabled: true,
              roles: ["analyst", "reviewer", "arbiter"],
              weight: 1.5,
            }),
          })
        ).json()) as { agent: { id: string; name: string; hasApiKey?: boolean } }
      ).agent;
      expect(agyAgent.hasApiKey).toBe(true);

      // 3. Import project and run single-turn via agy-acp -> readonly violation auto-restored!
      const projRes = (await (
        await fetch(`${url}/api/projects`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rootPath: repoDir }),
        })
      ).json()) as { session: { id: string; activeNodeId: string } };

      const turnStart = (await (
        await fetch(`${url}/api/sessions/${projRes.session.id}/turns`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            parentId: projRes.session.activeNodeId,
            prompt: "Edit calculator via agy ACP",
            agentId: agyAgent.id,
          }),
        })
      ).json()) as { node: { id: string } };
      const taskRoot=(await app.service.getTaskRuntime(projRes.session.id)).rootPath;
      const doneAcpTurn = await app.service.waitForTurn(turnStart.node.id);
      expect(doneAcpTurn?.status).toBe("completed");
      expect(
        doneAcpTurn?.codeState?.readonlyViolations.some(
          (v) => v.path === "third_party/mini_math/math_const.h",
        ),
      ).toBe(true);
      expect(
        readFileSync(path.join(taskRoot, "third_party/mini_math/math_const.h"), "utf8"),
      ).not.toContain("TAMPERED_BY_ACP");
      expect(readFileSync(path.join(taskRoot, "src/calculator.cpp"), "utf8")).toContain(
        "// acp-valid-edit",
      );

      // 4. Multi-agent run pairing agy-acp (analyst/reviewer/arbiter) + openai-codex (developer)
      const maStart = (await (
        await fetch(`${url}/api/sessions/${projRes.session.id}/multi-agent`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            parentId: doneAcpTurn!.id,
            prompt: "Collaborate via Codex + agy Gemini",
            stages: ["requirements", "development", "review"],
            checks:[],
            analystAgentIds: [agyAgent.id],
            developerAgentIds: [codexAgent.id],
            reviewerAgentIds: [agyAgent.id],
            arbiterAgentId: agyAgent.id,
            quorumMode: "weighted",
            maxFixLoops: 0,
          }),
        })
      ).json()) as { runId: string };
      const decisionNode = await app.service.waitForMultiAgentRun(maStart.runId);
      expect(decisionNode?.kind).toBe("consensus_decision");
      expect(decisionNode?.multiAgent?.outcome).toBe("needs_human");
      expect(decisionNode?.multiAgent?.proposals?.[0]?.agentName).toBe(agyAgent.name);
      expect(decisionNode?.multiAgent?.tallies?.[0]?.verdicts[0]?.agentName).toBe(agyAgent.name);
      await app.service.resolveDecision(projRes.session.id,{decisionNodeId:decisionNode!.id,action:"approve_as_is"});
      expect(readFileSync(path.join(repoDir,"src/calculator.cpp"),"utf8")).not.toContain("codex-impl");
      expect(readFileSync(path.join(taskRoot, "src/calculator.cpp"), "utf8")).toContain(
        "// codex-impl",
      );

      // 5. Logout clears stored Codex OAuth credential and invalidates model cache
      const logoutJson = (await (
        await fetch(`${url}/api/oauth/openai-codex/logout`, { method: "POST" })
      ).json()) as { status: { connected: boolean } };
      expect(logoutJson.status.connected).toBe(false);

      const postLogoutModels = (await (
        await fetch(`${url}/api/oauth/openai-codex/models`)
      ).json()) as { source: string; models: Array<{ id: string }> };
      expect(postLogoutModels.source).toBe("catalog");
      expect(postLogoutModels.models).toHaveLength(10);
    } finally {
      await app.close();
    }
  });
});
