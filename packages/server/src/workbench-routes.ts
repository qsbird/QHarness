import type { IncomingMessage } from "node:http";
import type { RunTurnInput, RunMultiAgentInput, ResolveDecisionInput, WorkflowPreset } from "@qharness/shared";
import type { SessionTreeService } from "./session-tree-service.js";
import { issue, WorkbenchStore } from "./workbench-store.js";
import { handleOperationRoute } from "./operation-routes.js";
import { managementRoute } from "./management-routes.js";
type Payload = Record<string,any>;
type Result = {status:number;body:unknown};
export async function workbenchRoute(service:SessionTreeService,store:WorkbenchStore,req:IncomingMessage,url:URL,readBody:()=>Promise<Payload>):Promise<Result|undefined> {
  const method=req.method??"GET",parts=url.pathname.split("/").slice(1).map(decodeURIComponent);
  const [api,resource,id,...path]=parts;
  const management=await managementRoute(service,store,method,url,parts,readBody);
  if(management)return management;
  if(api!=="api"||!id)return;
  const action=path.join("/"),result=(body:unknown,status=200)=>({status,body});
  if (resource === "projects" && action === "active-session" && method === "PUT") {
    const {sessionId} = await readBody();
    const opened = typeof sessionId === "string" && service.db.getSession(sessionId);
    if (!opened || opened.projectId !== id) throw issue(404, "工程中找不到这个任务");
    service.db.updateProjectActiveSession(id, opened.id);
    service.db.db.prepare("UPDATE sessions SET last_opened_at=? WHERE id=?").run(Date.now(), opened.id);
    return result({sessionId: opened.id});
  }
  if (method === "GET" && resource === "projects" && action === "task-summaries") {
    service.getProjectOrThrow(id);
    return result({sessions: store.taskSummaries(id)});
  }
  if(method==="GET" && (resource==="runs"||resource==="operations")){
    const sql=resource==="runs"?"SELECT session_id FROM candidate_runs WHERE id=?":"SELECT session_id FROM workspace_operations WHERE id=?";
    const r=service.db.db.prepare(sql).get(id);if(!r)throw issue(404,"未找到该记录");
    return result({sessionId:r.session_id});
  }
  if(resource==="projects"&&(action==="presets"||action==="sessions")){
    service.getProjectOrThrow(id);
    if(method==="GET")return result(action==="presets"?{presets:store.presets(id)}:{sessions:service.db.listSessions(id)});
    if(method!=="POST"&&!(action==="presets"&&method==="PUT"))return;
    const body=await readBody();
    return store.mutate(id,method+" "+action,body,async()=>{
      if(action==="presets")return result({preset:store.savePreset(id,body.preset as WorkflowPreset,body.expectedVersion)},201);
      const workflow=store.initialize(id,body.presetId??"feature",body.presetVersion,body.overrides);
      const created=await service.createSession(id,body.title,workflow);
      return result({...created,session:service.db.getSession(created.session.id)},201);
    });
  }
  if(resource!=="sessions")return;
  const session=service.db.getSession(id);
  if (!session) throw issue(404, "找不到这个任务");
  const node=(nodeId:string)=>{
    const n=service.db.getTurnNode(nodeId);
    if(!n||n.sessionId!==id)throw issue(404,"任务中不存在该轮次");return n;
  };
  if(method==="GET"){
    if(action==="reference-files")return result({paths:await service.searchReferenceFiles(id,url.searchParams.get("node")??"",url.searchParams.get("q")??"")});
    if(action==="materials")return result({materials:store.materials(id)});
    if(action==="materials/content"){
      const item=service.db.db.prepare("SELECT contents FROM wb_attachments WHERE session_id=? AND name=? AND hash=?").get(id,url.searchParams.get("name"),url.searchParams.get("hash"));
      if(!item)throw issue(404,"找不到该版本的任务资料。");
      return result({content:item.contents});
    }
    if(action==="attachments")return result({attachments:service.db.db.prepare("SELECT name,hash,added_at FROM wb_attachments WHERE session_id=? ORDER BY added_at").all(id)});
    if(action==="candidate-runs")return result({runs:service.listCandidateRuns(id)});
    if(action==="events"){
      const after=Number(url.searchParams.get("after")??0);
      if(!Number.isSafeInteger(after)||after<0)throw issue(400,"事件游标无效");
      const events=store.events(id,after);return result({events,cursor:events.at(-1)?.eventSeq??after,latest:store.cursor(id)});
    }
    if(action==="tree"){
      const snapshot=service.getSessionTree(id);
      const streams=Object.fromEntries(snapshot.nodes.filter(n=>n.status==="running").map(n=>[n.id,store.partial(id,n.id)]));
      const running = snapshot.nodes.find(node => node.status === "running");
      const activity = running ? store.turnActivity(id, running.id) : undefined;
      return result({...snapshot,eventSeq:store.cursor(id),streams,activity,canSteer:!!running && service.canSteer(running.id)});
    }
    if(action==="transcript"){
      const limit=Math.min(100,Number(url.searchParams.get("limit")??30));
      if(!Number.isInteger(limit)||limit<1)throw issue(400,"分页大小无效");
      const head=url.searchParams.get("head")||session.activeNodeId, before=url.searchParams.get("before");
      let current=head?node(head):null;
      if(before){while(current&&current.id!==before)current=current.parentId?node(current.parentId):null;if(!current)throw issue(400,"分页节点不在当前父链");current=current.parentId?node(current.parentId):null;}
      const turns=[];while(current&&turns.length<limit){turns.unshift({node:current,messages:service.getNodeMessages(current.id)});current=current.parentId?node(current.parentId):null;}
      return result({turns,before:current?turns[0]?.node.id:null,head});
    }
    if(path[0]==="turns"&&path[1]){
      node(path[1]);
      if(path[2]==="discussion")return result(service.discussions.view(id,path[1]));
      if(path[2]==="input")return result(service.discussions.input(id,path[1]));
    }
    if(path[0]==="nodes"&&path[1])node(path[1]);
    if(path[0]==="operations"||path[2]==="file")return handleOperationRoute(service.operations,id,action,method,url,{});
    return;
  }
  if(!["turns","checkout","fork","workflow","operations","baseline","multi-agent","decisions","attachments","reply-model"].includes(path[0]??""))return;
  const body=await readBody();
  return store.mutate(id,method+" "+action,body,async()=>{
    if(method==="PUT" && action==="reply-model"){
      const connection = body.agentId;
      if (connection !== null && (typeof connection !== "string" || !service.db.listAgentProfiles().some(a => a.id === connection && a.enabled)))
        throw issue(400, "请选择已启用的模型连接。");
      return result({session:service.db.setReplyModel(id,connection)});
    }
    const interrupted=service.operations.interrupted(id);
    if(interrupted && action!=="operations/"+interrupted+"/apply")throw issue(409,"需要先恢复未完成的操作 "+interrupted);
    if(method==="PATCH"&&action==="workflow")return result({session:store.workflow(id,body)});
    if(method==="POST"&&action==="attachments")return result(store.attach(id,body.name,body.content),201);
    if(method==="DELETE"&&action==="attachments")return result(store.detach(id,body.name,body.hash));
    if(method==="POST"&&(action==="turns"||action==="multi-agent")){
      const latest=service.db.getSession(id)!;
      if("parentId" in body && body.parentId!==latest.activeNodeId)throw issue(409,"发送起点已变化，请切换或分叉");
      if(service.isTaskBusy(id))throw issue(409,"任务正在执行");
      if(action==="turns"){const {node}=await service.startTurn(id,body as RunTurnInput);return result({node},202);}
      const {runId}=await service.startMultiAgentRun(id,body as RunMultiAgentInput);return result({runId},202);
    }
    if(path[0]==="turns"&&path[1]){
      node(path[1]);
      if(method==="PUT"&&path.slice(2).join("/")==="discussion/choice")return result(await service.discussions.choose(id,path[1],body as Parameters<typeof service.discussions.choose>[2]));
      if(method==="POST"&&path[2]==="retry"){const {node}=await service.retryTurn(id,path[1]);return result({node},202);}
      if(method==="POST"&&path[2]==="abort")return result({aborted:service.abortTurn(path[1])});
      if(method==="POST"&&path[2]==="steer")return result({queued:service.steerTurn(path[1],body.message??"")});
    }
    if(method==="POST"&&action==="baseline")return result(await service.useProjectBaseline(id));
    if(method==="POST"&&action==="checkout")return result(await service.checkoutNode(id,body.targetNodeId));
    if(method==="POST"&&action==="fork")return result(await service.forkFromNode(id,{sourceNodeId:body.sourceNodeId,branchName:body.branchName}));
    if(method==="POST"&&action==="decisions/resolve")return result(await service.resolveDecision(id,body as ResolveDecisionInput));
    if(method==="POST"&&path[0]==="multi-agent"&&path[2]==="abort")return result({aborted:service.abortMultiAgentRun(path[1]!)});
    if(path[0]==="operations"){
      if(path[2]==="apply"&&service.isTaskBusy(id))throw issue(409,"等待任务写入结束后再应用");
      const response=await handleOperationRoute(service.operations,id,action,method,url,body);
      if(response)return response;
    }
    throw issue(404,"未找到工作台动作");
  }, () => service.notifyWorkspaceChanged(id));
}
