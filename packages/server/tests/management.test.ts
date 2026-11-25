import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { createQHarnessServer } from "../src/app.js";

const fixture = String.raw`
import readline from "node:readline";
const rl=readline.createInterface({input:process.stdin}),send=data=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...data})+"\n");
let promptId;
rl.on("line",line=>{
  const m=JSON.parse(line);
  if(m.method==="initialize")return send({id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});
  if(m.method==="session/new")return send({id:m.id,result:{sessionId:"fixture"}});
  if(m.method==="session/set_config_option")return send({id:m.id,result:{configOptions:[]}});
  if(m.method==="session/prompt"){
    promptId=m.id;
    if(m.params.prompt[0].text==="Reply only with OK.")return answer("OK");
    ask(101,"read","./src/calculator.cpp");
  }
  if(m.id===101)ask(102,"edit","../outside.cpp");
  if(m.id===102)ask(103,"edit","./src/calculator.cpp");
  if(m.id===103)answer("tool outcome "+JSON.stringify(m.result.outcome));
});
function ask(id,kind,path){
  send({id,method:"session/request_permission",params:{sessionId:"fixture",toolCall:{toolCallId:"tool-"+id,title:"inspect "+path,kind,locations:[{path}]},options:[{optionId:"always",kind:"allow_always"},{optionId:"once",kind:"allow_once"}]}});
}
function answer(text){
  send({method:"session/update",params:{sessionId:"fixture",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
  send({id:promptId,result:{stopReason:"end_turn"}});
}
`;
it("drives actual ACP permission requests through the CLI and HTTP, including interrupted turns", async () => {
  const temp = realpathSync(tmpdir()),
    dir = mkdtempSync(path.join(temp, "qh-management-")),
    repo = path.join(dir, "repo");
  const dataDir = path.join(dir, "data"),
    script = path.join(dir, "fixture.mjs");
  cpSync(path.resolve("fixtures/sample-cpp-cmake"), repo, { recursive: true });
  writeFileSync(script, fixture);
  const app = createQHarnessServer({ dataDir });
  try {
    const { url } = await app.listen(0);
    const cli = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [path.resolve("packages/cli/bin/qh.mjs"), ...args, "--json", "--no-input"],
        { cwd: repo, env: { ...process.env, QHARNESS_URL: url } },
      );
      return JSON.parse(stdout);
    };
    const { project, session } = await app.service.createProject({ rootPath: repo });
    const profile = app.service.db.createAgentProfile({
      name: "fixture ACP",
      modelId: "fixture",
      enabled: true,
      provider: "agy-acp",
      cliCommand: process.execPath,
      cliArgs: [script],
      baseUrl: "",
      thinkingEnabled: false,
      roles: ["developer"],
      weight: 1,
    });
    expect(await cli("model", "test", profile.name)).toMatchObject({ ok: true, agentId: profile.id });
    expect((await cli("project", "settings")).approval).toBe("policy");
    const run = () =>
      app.service.startTurn(session.id, {
        agentId: profile.id,
        parentId: app.service.db.getSession(session.id)!.activeNodeId,
        prompt: "local fixture",
      });
    const result = await run();
    expect((await result.completion).status).toBe("completed");
    expect((await cli("permission", "list")).requests).toHaveLength(0);
    expect((await cli("project", "settings", "--approval", "ask")).approval).toBe("ask");
    for (const answer of ["allow", "deny", "abort"]) {
      const running = await run();
      const find = () => app.service.management.list({ sessionId: session.id, status: "pending" });
      for (let n = 0; n < 100 && !find().length; n++) await delay(50);
      const requests = (await cli("permission", "list", running.node.id)).requests;
      expect(requests).toHaveLength(1);
      expect(
        (await cli("task", "list", "--needs-me")).sessions.map((s: { id: string }) => s.id),
      ).toContain(session.id);
      const [request] = requests;
      expect(request).toMatchObject({
        projectId: project.id,
        toolCallId: "tool-103",
        kind: "edit",
        paths: ["./src/calculator.cpp"],
        status: "pending",
      });
      if (answer === "abort") {
        expect(app.service.abortTurn(running.node.id)).toBe(true);
        expect((await running.completion).status).toBe("aborted");
        expect((await cli("permission", "list", running.node.id)).requests[0].status).toBe(
          "interrupted",
        );
      } else {
        const args =
          answer === "allow"
            ? ["permission", "allow", request.id, "--once"]
            : ["permission", "deny", request.id];
        expect((await cli(...args)).request.status).toBe(answer === "allow" ? "allowed" : "denied");
        expect((await running.completion).status).toBe("completed");
        const records = app.service.getNodeMessages(running.node.id);
        const assistant = records.findLast((m) => m.role === "assistant")?.payload as {
          content: { text: string }[];
        };
        const outcome = JSON.parse(assistant.content[0]!.text.replace("tool outcome ", ""));
        expect(outcome).toEqual(
          answer === "allow" ? { outcome: "selected", optionId: "once" } : { outcome: "cancelled" },
        );
        expect((await cli(...args)).request.id).toBe(request.id);
        const opposite = await fetch(url + "/api/permissions/" + request.id + "/decision", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision: answer === "allow" ? "deny" : "allow_once" }),
        });
        expect(opposite.status).toBe(409);
      }
    }
    expect(await cli("permission", "list", "unknown")).toEqual({ requests: [] });
  } finally {
    await app.close();
    if (path.dirname(realpathSync(dir)) !== temp || !path.basename(dir).startsWith("qh-management-"))
      throw Error("Unexpected test root");
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);
