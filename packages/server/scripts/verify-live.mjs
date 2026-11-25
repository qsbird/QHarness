/** Opt-in M3 acceptance. Only the disposable fixture is supplied to the participants. */
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {createQHarnessServer,QHarnessDb} from "../dist/index.js";
import {SqliteCredentialStore} from "../dist/oauth-store.js";
import {createAgentRuntime} from "@qharness/agent-core";
const connections=new QHarnessDb(process.env.QHARNESS_CONNECTIONS_DIR);
const credentials=new SqliteCredentialStore(connections);
const settings=connections.getDeepSeekSettings();
const profiles=connections.listAgentProfiles().filter(a=>a.enabled);
const ids=(process.env.QHARNESS_LIVE_MODELS??"").split(",").filter(Boolean);
const pair=ids.length?ids.map(id=>profiles.find(p=>p.id===id)):["deepseek","openai-codex"].map(provider=>profiles.find(p=>p.provider===provider));
// A second model on an existing connection can be selected without updating the user's profile.
if(process.env.QHARNESS_LIVE_SECOND_DEEPSEEK_MODEL && pair[0]?.provider==="deepseek"){
  const modelId=process.env.QHARNESS_LIVE_SECOND_DEEPSEEK_MODEL;
  pair[1]={...pair[0],id:"acceptance-second-model",modelId,name:modelId};
}
if(pair.length!==2||pair.some(p=>!p)||pair[0].id===pair[1].id)throw new Error("Configure two enabled QHarness profiles and set QHARNESS_LIVE_MODELS to their IDs");
const root=await mkdtemp(path.join(os.tmpdir(),"qh-live-"));
const app=createQHarnessServer({dataDir:path.join(root,"data"),modelFactory:{
  createRuntime(){throw new Error("The live acceptance fixture requires two selected participants");},
  createAgentRuntime(profile){return createAgentRuntime(pair.find(p=>p.name===profile.name),settings,credentials);}
}});
try{
  const dir=path.join(root,"example");await mkdir(dir);await writeFile(path.join(dir,"example.txt"),"A toy project for the QHarness discussion acceptance test.\n");
  const localPair=pair.map(p=>app.service.createAgent({...p,apiKey:""}));
  const {session}=await app.service.createProject({rootPath:dir});
  const {node,completion}=await app.service.startTurn(session.id,{parentId:session.activeNodeId,prompt:"数字 3 和 1，较大的数字是什么？请用一句话回答。",mode:"discuss",discussion:{agentAId:localPair[0].id,agentBId:localPair[1].id}});
  const watchdog=setTimeout(()=>app.service.abortTurn(node.id),180_000);
  try{await completion;}finally{clearTimeout(watchdog);}
  const d=app.service.discussions.view(session.id,node.id);
  const steps=d.attempts.map(a=>({slot:a.slot,phase:a.phase,status:a.status}));
  console.log(JSON.stringify({date:new Date().toISOString(),models:pair.map(p=>({provider:p.provider,modelId:p.modelId})),phase:d.phase,steps}));
  if(d.phase!=="ready")throw new Error("Model calls incomplete: "+d.attempts.filter(a=>a.error).map(a=>a.slot+" "+a.phase+" "+String(a.error).replace(/Bearer \S+|sk-[A-Za-z0-9_-]+/gi,"[redacted]").slice(0,180)).join(", "));
  assert.equal(d.attempts.length,4);assert.ok(d.finals.A.trim()&&d.finals.B.trim());
  await app.service.discussions.choose(session.id,node.id,{value:"B",expectedChoiceRevision:0});
  assert.equal(app.service.discussions.view(session.id,node.id).choice,"B");
}finally{
  app.service.close();connections.close();
  if(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith("qh-live-"))await rm(root,{recursive:true,force:true});
}
