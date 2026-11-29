import path from "node:path";
import {readFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {spawn} from "node:child_process";
import {setTimeout as delay} from "node:timers/promises";
import {Failure,get,post,http,project,endpoint,nodeId,waitTurn} from "./client.mjs";
import {management} from "./management.mjs";
export const help="qh init . | doctor | web [--task ID]\nqh task list | new TITLE --preset feature | show ID | continue ID --text TEXT\nqh tree | diff [NODE] | review [NODE] | rewind NODE | fork NODE [NAME]\nqh discuss run TASK --models A,B --text TEXT | show TASK NODE | choose TASK NODE A|B|A+B | retry TASK NODE\nqh undo NODE | merge SOURCE TARGET [--code] | apply-to-project [NODE] | apply OPERATION\nqh stage [complete|skip|set INDEX] | preset list|edit [ID] --file JSON\nqh run start TASK | compare RUN | candidate diff RUN NODE | decision preview RUN NODE\nqh ask TEXT [--model NAME] (只读) | qh task continue --text TEXT [--model NAME] (允许修改)\nqh resume [TASK] | qh model current|use NAME|use default|list|test NAME | project settings [--approval policy|ask]\nqh permission list [RUN] | permission allow ID --once | permission deny ID\n全局参数 --project 路径 --task ID --json --no-input --request-id ID。交互输入 /help 查看命令。";
const required=(v,msg)=>{if(!v)throw new Failure(2,msg);return v;};
const eligible = a => a.enabled && (a.hasApiKey || a.provider === "openai-compatible");
function findConnection(agents, name) {
  const enabled = agents.filter(a => a.enabled);
  const exact = enabled.find(a => a.id === name);
  if (exact) return exact;
  const matches = enabled.filter(a => a.name === name || a.modelId === name);
  if (matches.length > 1) throw new Failure(2, "多条连接同名，请通过 qh model list 查看并指定连接 ID");
  return required(matches[0], "找不到已启用的模型 " + name);
}
const wait=async(base,id,detach)=>{if(detach)return {nodeId:id};const r=await waitTurn(base,id);if(r.node.status!=="completed")throw new Failure(1,r.node.errorMessage??r.node.status);return r;};
export async function execute(args,f){
  const [cmd,sub,a,b,c]=args, rid=f["request-id"]??randomUUID();
  if(cmd==="help"||f.help)return help;
  const controls=await management(args,f);
  if(controls!==undefined)return controls;
  if(cmd==="init"){
    const rootPath=path.resolve(sub??f.project??".");
    const existing=(await get("projects")).projects.find(p=>path.relative(p.rootPath,rootPath)==="");
    return existing?{project:existing,sessionId:existing.activeSessionId}:post("projects",{rootPath,name:f.name});
  }
  if(cmd==="doctor"){const [health,agents,cli]=await Promise.all([get("health"),get("agents"),get("cli-status")]);return {...health,url:endpoint,models:agents.agents.map(v=>({id:v.id,name:v.name,model:v.modelId,provider:v.provider,configured:v.hasApiKey})),tools:cli.tools};}
  if(cmd==="model"){
    if(sub==="list")return get("agents");
    if(sub==="add"){const profile=JSON.parse(await readFile(required(f.file,"--file 需要配置文件"),"utf8"));return post("agents",{...profile,name:a??profile.name});}
  }
  let selected=(cmd==="resume"?sub:undefined)??f.task??(["show","continue","attach"].includes(sub)&&cmd==="task"?a:cmd==="discuss"||cmd==="run"&&sub==="start"?a:undefined);
  const runArg=cmd==="compare"?sub:a;
  const runCommand=cmd==="compare"||cmd==="candidate"||cmd==="check"||cmd==="spec"||cmd==="review"&&sub==="list"||cmd==="decision"&&!["apply","undo"].includes(sub)||cmd==="run"&&sub!=="start";
  if(runCommand&&runArg)selected=(await get("runs/"+encodeURIComponent(runArg))).sessionId;
  if(cmd==="decision"&&sub==="apply"&&a)selected=(await get("operations/"+encodeURIComponent(a))).sessionId;
  const proj=selected?(await get("sessions/"+encodeURIComponent(selected)+"/tree")).project:await project(f.project);
  const projectBase="projects/"+proj.id+"/";
  if(cmd==="preset"&&sub==="list")return get(projectBase+"presets");
  if(cmd==="preset"&&sub==="edit"){
    const preset=JSON.parse(await readFile(required(f.file,"--file 需要预设 JSON"),"utf8"));
    return post(projectBase+"presets",{preset:{...preset,id:a??preset.id},expectedVersion:preset.version??0,requestId:rid});
  }
  if(cmd==="task"&&sub==="new"){
    const title=required(args.slice(2).join(" "),"需要任务标题");
    const brief=f.brief?await readFile(f.brief,"utf8"):undefined;
    const presetId=f.preset??"feature";
    let overrides;if(brief){const p=(await get(projectBase+"presets")).presets.find(p=>p.id===presetId);overrides={guide:(p?.guide??"")+"\n\n"+brief};}
    return post(projectBase+"sessions",{title,presetId,overrides,requestId:rid});
  }
  if(cmd==="task"&&sub==="list"){
    const result=await get(projectBase+"sessions");if(!f["needs-me"])return result;
    const {requests}=await get("permissions?projectId="+encodeURIComponent(proj.id)+"&status=pending");
    const waiting=new Set(requests.map(r=>r.sessionId));
    const pending=await Promise.all(result.sessions.map(async s=>{
      if(waiting.has(s.id))return s;
      const t=await get("sessions/"+s.id+"/tree");
      const open=t.nodes.some(n=>["consensus_decision","consensus_spec"].includes(n.kind)&&n.multiAgent?.outcome==="needs_human"&&!t.nodes.some(child=>child.multiAgent?.runId===n.multiAgent.runId&&child.multiAgent?.humanOverride));
      if(open)return s;
      const {operations}=await get("sessions/"+s.id+"/operations");
      if(operations.some(op=>op.kind==="edit_proposal" && ["preview","conflict"].includes(op.status)))return s;
      const parents=new Set(t.nodes.map(n=>n.parentId));
      for(const n of t.nodes.filter(n=>n.contextManifest.turn?.mode==="discuss"&&!parents.has(n.id))){
        const d=await get("sessions/"+s.id+"/turns/"+n.id+"/discussion");
        if(d.phase==="ready"&&!d.choice&&!d.choiceRevision)return s;
      }
      return null;
    }));return {sessions:pending.filter(Boolean)};
  }
  selected??=proj.activeSessionId;
  required(selected,"没有当前任务，请先用 qh task new 创建");
  const base="sessions/"+encodeURIComponent(selected)+"/";
  const tree=await get(base+"tree"), head=tree.session.activeNodeId;
  const mutate=(action,data,method="POST")=>http(method,base+action,{expectedSessionRevision:tree.session.revision,requestId:rid,...data});
  const send=async data=>(await mutate("turns",{parentId:head,...data})).node.id;
  const lookup=async id=>findConnection((await get("agents")).agents,id).id;
  async function replyConnection() {
    const agents = (await get("agents")).agents.filter(eligible);
    const preference = tree.session.preferredAgentId;
    return preference === null ? undefined : agents.find(a => a.id === preference) ?? agents[0];
  }
  if(cmd==="resume") {
    await http("PUT", projectBase+"active-session", {sessionId:selected});
    return {session:tree.session,project:proj.name};
  }
  if(cmd==="model"){
    if(!sub || sub==="current"){
      const agent = await replyConnection();
      return {model:agent?.modelId ?? (await get("settings")).modelId, agentId:agent?.id ?? null, task:selected};
    }
    if(sub==="use"){
      const name=required(a,"请提供连接名、ID 或 default");
      const connection = name==="default" ? null : findConnection((await get("agents")).agents,name);
      if (connection && !eligible(connection)) throw new Failure(2,"此连接尚未配置凭据，请在工程与模型中完成配置。");
      const agentId = connection?.id ?? null;
      await mutate("reply-model",{agentId},"PUT");
      return {model:connection?.modelId ?? (await get("settings")).modelId, agentId, task:selected};
    }
    throw new Failure(2,"使用 qh model list、current、use 或 test");
  }
  if(cmd==="web"){const url=endpoint+"/?session="+encodeURIComponent(selected);if(!f["no-open"]&&!f.json){
    const [exe,...prefix]=process.platform==="win32"?["rundll32.exe","url.dll,FileProtocolHandler"]:process.platform==="darwin"?["open"]:["xdg-open"];
    const child=spawn(exe,[...prefix,url],{detached:true,stdio:"ignore",windowsHide:true});child.unref();
  }return {url};}
  if(cmd==="tree"||(cmd==="task"&&sub==="show"))return tree;
  if(cmd==="task"&&sub==="attach")return mutate("attachments",{name:path.basename(required(b,"需要附件路径")),content:await readFile(b,"utf8")});
  if(cmd==="diff")return get(base+"nodes/"+nodeId(tree,sub)+"/diff");
  if(cmd==="file")return get(base+"nodes/"+nodeId(tree,sub)+"/file?side="+(f.side??"new")+"&path="+encodeURIComponent(required(f.path,"需要 --path")));
  if(cmd==="rewind")return mutate("checkout",{targetNodeId:nodeId(tree,required(sub,"需要目标轮次"))});
  if(cmd==="fork")return mutate("fork",{sourceNodeId:nodeId(tree,sub),branchName:a??"fork-"+Date.now()});
  if(cmd==="stage"){
    if(!sub)return tree.session.workflow??{status:"未设置工作流"};
    return mutate("workflow",sub==="set"?{stageIndex:Number(a)}:{action:sub},"PATCH");
  }
  if(cmd==="preset")return tree.session.workflow?.preset??{status:"未设置工作流"};
  if(cmd==="task"&&sub==="continue"||cmd==="ask"||cmd==="review"&&sub!=="list"||cmd==="edit"){
    const target=cmd==="review"?nodeId(tree,sub):head;
    const prompt=f.text??(cmd==="review"?"评审本轮代码改动":cmd==="ask"?args.slice(1).join(" "):"");
    const agentId = f.model ? await lookup(f.model) : (await replyConnection())?.id ?? null;
    const id=await send({prompt:required(prompt,"需要问题或 --text"),mode:cmd==="review"?"review":cmd==="edit"?"edit_proposal":"agent",readOnly:cmd==="ask",agentId,reviewNodeId:cmd==="review"?target:undefined,anchor:f.anchor?JSON.parse(f.anchor):undefined});
    return wait(base,id,f.detach);
  }
  if(cmd==="discuss"){
    if(sub==="run"){
      const names=(f.models??"").split(",").filter(Boolean);if(names.length!==2)throw new Failure(3,"用 --models A,B 选择两个模型");
      const [agentAId,agentBId]=await Promise.all(names.map(lookup));
      const id=await send({mode:"discuss",prompt:required(f.text,"需要 --text"),discussion:{agentAId,agentBId},anchor:f.anchor?JSON.parse(f.anchor):undefined});
      if(f.detach)return {nodeId:id};
      await waitTurn(base,id);
      const discussion=await get(base+"turns/"+id+"/discussion");
      if(discussion.phase!=="ready")throw new Failure(1,"讨论已停止或有步骤需要重试",discussion);
      return discussion;
    }
    const id=nodeId(tree,b),route="turns/"+id+"/discussion";
    if(sub==="show")return get(base+route);
    if(sub==="choose"){if(!["A","B","A+B","none"].includes(c))throw new Failure(2,"选择 A、B、A+B 或 none");
      const d=await get(base+route);return mutate(route+"/choice",{value:c==="none"?null:c,expectedChoiceRevision:d.choiceRevision},"PUT");}
    if(sub==="retry"){await mutate("turns/"+id+"/retry",{});if(!f.detach)await waitTurn(base,id);return get(base+route);}
  }
  if(cmd==="undo"||cmd==="merge"||cmd==="apply-to-project"){
    return mutate("operations/preview",{kind:cmd==="apply-to-project"?"apply_to_project":cmd,sourceNodeId:nodeId(tree,sub),targetNodeId:cmd==="merge"?nodeId(tree,a):head,includeCode:!!f.code});
  }
  if(cmd==="apply"||cmd==="discard")return mutate("operations/"+encodeURIComponent(required(sub,"需要操作 ID"))+"/"+cmd,{});
  if(cmd==="decision"&&sub==="apply")return mutate("operations/"+encodeURIComponent(required(a,"需要预览 ID"))+"/apply",{});
  if(cmd==="decision"&&sub==="undo")return mutate("operations/preview",{kind:"undo",sourceNodeId:nodeId(tree,a),targetNodeId:head});
  if(cmd==="events")return get(base+"events?after="+(Number(f.after)||0));
  if(cmd==="stop")return mutate("turns/"+nodeId(tree,sub)+"/abort",{});
  if(cmd==="retry") {
    const id=nodeId(tree,sub);
    await mutate("turns/"+id+"/retry",{});
    return wait(base,id,f.detach);
  }
  if(cmd==="steer")return mutate("turns/"+nodeId(tree,sub)+"/steer",{message:required(f.text,"需要 --text")});
  if(cmd==="run"&&sub==="start")return mutate("multi-agent",{parentId:head,prompt:f.text??tree.session.title,stages:(f.stages??"requirements,development,review").split(","),developerAgentIds:f.models?await Promise.all(f.models.split(",").map(lookup)):undefined,checks:tree.session.workflow?.preset.checks});
  if(runArg&&["run","compare","candidate","check","review","decision","spec","permission"].includes(cmd)){
    const nodes=()=>get(base+"tree").then(t=>t.nodes.filter(n=>n.multiAgent?.runId===runArg));
    const latest=async()=>(await nodes()).at(-1);
    let n=await latest();
    if(cmd==="run"&&sub==="stop")return mutate("multi-agent/"+encodeURIComponent(runArg)+"/abort",{});
    const status=async()=>required((await get(base+"candidate-runs")).runs.find(r=>r.runId===runArg),"找不到运行");
    if(cmd==="run"&&sub==="status")return status();
    if(cmd==="run"&&sub==="watch"){
      let s=await status();while(s.state==="running"){await delay(500);s=await status();}
      if(["failed","aborted","interrupted"].includes(s.state))throw new Failure(1,s.message||s.state);
      const node=await latest();
      if(f["no-input"] && node?.multiAgent?.outcome==="needs_human" && !node.multiAgent.humanOverride)
        throw new Failure(3,"运行等待人工决定",{run:s,node});
      return {run:s,node};
    }
    if(!n)throw new Failure(2,"找不到运行 "+runArg);
    const decision=n.multiAgent;
    if(cmd==="compare"||cmd==="run"&&sub==="status")return {nodeId:n.id,...decision};
    const candidates=decision.candidates??[];
    const authors=[...new Set(candidates.map(candidate=>candidate.agentId))];
    const alias=/^([A-Z])(?:@(\d+))?$/.exec(b??"");
    const revisions=alias?candidates.filter(candidate=>candidate.agentId===authors[alias[1].charCodeAt(0)-65]):[];
    const cand=candidates.find(candidate=>candidate.nodeId===b||candidate.agentName===b)
      ?? (alias?.[2]?revisions.find(candidate=>candidate.fixRound+1===Number(alias[2])):revisions.at(-1));
    if(cmd==="review"&&sub==="list")return {verdicts:decision.tallies?.find(t=>t.candidateNodeId===cand?.nodeId)?.verdicts??[]};
    if(cmd==="candidate"&&sub==="revise")return mutate("multi-agent",{parentId:head,prompt:required(f.note,"需要 --note"),reviseCandidate:{decisionNodeId:n.id,candidateId:required(cand?.nodeId,"找不到候选")},stages:["development","review"]});
    if(cmd==="spec"&&(sub==="answer"||sub==="approve"))return mutate("multi-agent",{parentId:head,prompt:tree.session.title,clarification:sub==="answer"?required(f.text,"需要 --text"):"确认当前规格 "+(f.version??n.id),stages:["development","review"]});
    if(cmd==="check"&&sub==="log")return required(cand?.checks?.find(x=>x.name===c),"找不到检查记录");
    if(cmd==="candidate"&&sub==="diff")return get(base+"nodes/"+required(cand?.nodeId,"找不到候选")+"/diff");
    if(cmd==="decision"&&sub==="reject")return mutate("decisions/resolve",{decisionNodeId:n.id,action:"reject",note:f.note});
    if(cmd==="decision"&&sub==="preview")return mutate("operations/preview",{kind:"adopt_candidate",sourceNodeId:required(cand?.nodeId,"找不到候选"),decisionNodeId:n.id,targetNodeId:head});
  }
  throw new Failure(2,"未知命令。使用 qh help 查看用法。");
}
