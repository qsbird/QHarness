import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { createQHarnessServer } from "../src/app.js";

const run = promisify(execFile);
const cli = path.resolve("packages/cli/bin/qh.mjs");
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

it("keeps workflow versions, request receipts, active tasks and replay cursors consistent across clients", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qh-http-"));
  cleanup.push(() => rm(dir, {recursive:true, force:true}));
  const repo = path.join(dir, "repo");
  await cp(path.resolve("fixtures/sample-cpp-cmake"), repo, {recursive:true});
  const app = createQHarnessServer({dataDir:path.join(dir,"data")});
  const {url} = await app.listen(0);
  cleanup.push(() => app.close());
  const command = async (...args:string[]) => {
    const {stdout} = await run(process.execPath,[cli,...args,"--json"], {cwd:repo, env:{...process.env,QHARNESS_URL:url}});
    return JSON.parse(stdout);
  };
  const request = async (route:string, method="GET", data?:unknown) => {
    const res = await fetch(url+"/api/"+route, {method,headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});
    return {status:res.status, body:await res.json()};
  };
  const {project,session:legacy} = await command("init",".");
  expect((await command("task","show",legacy.id)).session.workflow).toBeFalsy();
  const projectBase = "projects/"+project.id;
  const template = {id:"custom",name:"排查",stages:[{id:"read",name:"了解现象"},{id:"test",name:"验证"}],guide:"保留输入。"};
  expect((await request(projectBase+"/presets","POST",{preset:template,expectedVersion:0})).status).toBe(201);
  const {session} = await command("task","new","测试工作流","--preset","custom");
  const base = "sessions/"+session.id+"/";
  const connection = app.service.createAgent({
    name:"Local test", modelId:"fixture-chat", provider:"openai-compatible", baseUrl:"http://localhost",
    enabled:true, thinkingEnabled:false,
  });
  expect((await command("resume",session.id)).session.id).toBe(session.id);
  expect((await command("model","current")).model).toBe("fixture-chat");
  expect((await command("model","use","fixture-chat")).agentId).toBe(connection.id);
  expect((await request(base+"tree")).body.session.preferredAgentId).toBe(connection.id);
  expect((await request(base+"reply-model","PUT",{agentId:"missing"})).status).toBe(400);
  expect((await request(base+"reply-model","PUT",{agentId:null})).body.session.preferredAgentId).toBe(null);
  expect((await command("model","current")).agentId).toBe(null);
  const before = (await request(base+"tree")).body;
  expect(before.session.workflow.preset.version).toBe(1);
  expect(before.nodes[0].stageAtStart).toBe("read");
  const nextTemplate = {...template,guide:"加入新的回归样例。"};
  expect((await request(projectBase+"/presets","POST",{preset:nextTemplate,expectedVersion:1})).body.preset.version).toBe(2);
  const newer = await command("task","new","新版","--preset","custom");
  expect(newer.session.workflow.preset.guide).toBe(nextTemplate.guide);
  await request(projectBase+"/active-session","PUT",{sessionId:session.id});
  expect((await command("tree")).session.id).toBe(session.id);
  const summaries = await request(projectBase + "/task-summaries");
  expect(summaries.status).toBe(200);
  expect(summaries.body.sessions[0]).toMatchObject({
    id: session.id, title: session.title, status: "idle", statusNodeId: before.session.activeNodeId,
  });
  const mutation = {action:"skip",expectedSessionRevision:before.session.revision,requestId:"stage-once"};
  const first = await Promise.all([request(base+"workflow","PATCH",mutation),request(base+"workflow","PATCH",mutation)]);
  expect(first[0]).toEqual(first[1]);
  expect(first[0].body.session.workflow.statuses).toEqual(["skipped","current"]);
  const current = await command("tree");
  expect(current.session.workflow.preset.guide).toBe(template.guide);
  expect(current.session.workflow.history).toHaveLength(1);
  await request(base+"workflow","PATCH",mutation);
  expect((await request(base+"tree")).body.eventSeq).toBe(current.eventSeq);
  expect((await request(base+"workflow","PATCH",{...mutation,action:"complete"})).status).toBe(409);
  expect((await request(base+"workflow","PATCH",{...mutation,requestId:"stale"})).status).toBe(409);
  const replay = (await request(base+"events?after="+before.eventSeq)).body;
  const received:number[] = [];
  const socket = new WebSocket(url.replace("http","ws")+"/ws?sessionId="+session.id+"&after="+before.eventSeq);
  cleanup.push(async () => { socket.terminate(); });
  socket.on("message", data => received.push(JSON.parse(data.toString()).eventSeq));
  await vi.waitFor(() => expect(received).toEqual(replay.events.map((e:{eventSeq:number})=>e.eventSeq)));
  await command("stage","complete");
  await vi.waitFor(() => expect(received.at(-1)).toBe(app.service.workbench.cursor(session.id)));
  expect((await request("sessions/missing/tree")).status).toBe(404);
  const nodeId = before.session.activeNodeId;
  const summary = async () => (await request(projectBase + "/task-summaries")).body.sessions
    .find((s: {id:string}) => s.id === session.id);
  app.service.db.db.prepare("UPDATE turn_nodes SET status='running' WHERE id=?").run(nodeId);
  expect(await summary()).toMatchObject({status:"running", statusNodeId:nodeId});
  app.service.db.db.prepare("INSERT INTO wb_permissions VALUES(?,?,?,?,?,?,?,?)")
    .run("picker-test", project.id, session.id, nodeId, null, "pending", process.pid, "{}");
  expect(await summary()).toMatchObject({status:"waiting", statusNodeId:nodeId});
  app.service.db.db.prepare("DELETE FROM wb_permissions WHERE id='picker-test'").run();
  app.service.db.db.prepare("UPDATE turn_nodes SET status='failed' WHERE id=?").run(nodeId);
  expect(await summary()).toMatchObject({status:"failed", statusNodeId:nodeId});
},45000);
