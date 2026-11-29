import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TurnActivity } from "@qharness/shared";
import { builtinPresets, startWorkflow, type TaskWorkflow, type WorkflowPreset } from "@qharness/shared";
import type { QHarnessDb } from "./db.js";

export function issue(statusCode:number,message:string) {return Object.assign(new Error(message),{statusCode});}
export function migrateWorkbench(db:DatabaseSync) {
  const has=(table:string,column:string)=>db.prepare("PRAGMA table_info("+table+")").all().some(r=>r.name===column);
  db.exec("BEGIN IMMEDIATE");
  try{
    if(!has("sessions","revision"))db.exec("ALTER TABLE sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    if(!has("sessions","preferred_agent_id"))db.exec("ALTER TABLE sessions ADD COLUMN preferred_agent_id TEXT");
    if(!has("sessions","last_opened_at"))db.exec("ALTER TABLE sessions ADD COLUMN last_opened_at INTEGER");
    if(!has("sessions","workflow_json"))db.exec("ALTER TABLE sessions ADD COLUMN workflow_json TEXT");
    if(!has("turn_nodes","stage_at_start"))db.exec("ALTER TABLE turn_nodes ADD COLUMN stage_at_start TEXT");
    db.exec([
      "CREATE TABLE IF NOT EXISTS wb_presets(project_id TEXT NOT NULL REFERENCES projects(id),id TEXT NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(project_id,id,version))",
      "CREATE TABLE IF NOT EXISTS wb_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,body TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS wb_events_session ON wb_events(session_id,seq)",
      "CREATE TABLE IF NOT EXISTS wb_attachments(session_id TEXT NOT NULL REFERENCES sessions(id),name TEXT NOT NULL,hash TEXT NOT NULL,contents TEXT NOT NULL,added_at INTEGER NOT NULL,PRIMARY KEY(session_id,name,hash))",
      "CREATE TABLE IF NOT EXISTS wb_requests(scope TEXT NOT NULL,id TEXT NOT NULL,action TEXT NOT NULL,hash TEXT NOT NULL,response TEXT,entity TEXT,PRIMARY KEY(scope,id))",
      "CREATE TRIGGER IF NOT EXISTS wb_head AFTER UPDATE OF active_node_id,active_branch_name,workflow_json ON sessions WHEN NEW.active_node_id IS NOT OLD.active_node_id OR NEW.active_branch_name IS NOT OLD.active_branch_name OR NEW.workflow_json IS NOT OLD.workflow_json BEGIN UPDATE sessions SET revision=revision+1 WHERE id=NEW.id; INSERT INTO wb_events(session_id,body) VALUES(NEW.id,json_object('type','workspace_updated','sessionId',NEW.id,'reason','session')); END",
      "CREATE TRIGGER IF NOT EXISTS wb_node AFTER INSERT ON turn_nodes BEGIN UPDATE turn_nodes SET stage_at_start=(SELECT json_extract(workflow_json,'$.preset.stages['||coalesce(json_extract(workflow_json,'$.stageIndex'),0)||'].id') FROM sessions WHERE id=NEW.session_id) WHERE id=NEW.id; INSERT INTO wb_events(session_id,body) VALUES(NEW.session_id,json_object('type','workspace_updated','sessionId',NEW.session_id,'reason','node')); UPDATE wb_requests SET entity=NEW.id WHERE scope=NEW.session_id AND action='POST turns' AND response IS NULL AND entity IS NULL AND NEW.kind NOT IN ('human_edit','checkpoint'); END",
      "CREATE TRIGGER IF NOT EXISTS wb_status AFTER UPDATE OF status ON turn_nodes WHEN NEW.status IS NOT OLD.status BEGIN INSERT INTO wb_events(session_id,body) VALUES(NEW.session_id,json_object('type','workspace_updated','sessionId',NEW.session_id,'reason','status')); END",
    ].join(";\n"));
    db.exec("COMMIT");
  }catch(e){db.exec("ROLLBACK");throw e;}
}
function validate(p:WorkflowPreset) {
  if(!p.name?.trim() || !Array.isArray(p.stages)||!p.stages.length || p.stages.some(s=>!s?.id || !s.name?.trim()) || new Set(p.stages.map(s=>s.id)).size!==p.stages.length || typeof p.guide!=="string")throw issue(400,"预设需要名称、工作指引和具有唯一 ID 的阶段");
  if(p.checks?.some(c=>!c.name?.trim()||!c.command?.trim()))throw issue(400,"每项检查需要名称和命令");
}
function canonical(value:unknown):unknown {
  if(Array.isArray(value))return value.map(canonical);
  if(value && typeof value==="object")return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)]));
  return value;
}
export class WorkbenchStore {
  private readonly tails=new Map<string,Promise<void>>();
  constructor(private readonly store:QHarnessDb){}
  private get db(){return this.store.db;}
  presets(project:string):WorkflowPreset[]{
    const custom=this.db.prepare("SELECT body FROM wb_presets p WHERE project_id=? AND version=(SELECT MAX(version) FROM wb_presets WHERE id=p.id AND project_id=p.project_id)").all(project).map(r=>JSON.parse(String(r.body)) as WorkflowPreset);
    return [...builtinPresets,...custom];
  }
  preset(project:string,id:string,version?:number){
    if(version!==undefined){
      const row=this.db.prepare("SELECT body FROM wb_presets WHERE project_id=? AND id=? AND version=?").get(project,id,version);
      if(row)return JSON.parse(String(row.body)) as WorkflowPreset;
    }
    const p=this.presets(project).find(p=>p.id===id && (version===undefined||p.version===version));
    if(!p)throw issue(404,"找不到该预设版本");return p;
  }
  savePreset(project:string,input:WorkflowPreset,expected?:number) {
    if(builtinPresets.some(p=>p.id===input.id))throw issue(400,"请为自定义预设指定独立的 ID");
    const id=input.id||randomUUID(), previous=this.presets(project).find(p=>p.id===id)?.version??0;
    if(expected!==undefined && expected!==previous)throw issue(409,"模板版本已变化");
    const p={...input,id,version:previous+1};validate(p);
    this.db.prepare("INSERT INTO wb_presets VALUES(?,?,?,?)").run(project,id,p.version,JSON.stringify(p));return p;
  }
  initialize(project:string,id:string,version?:number,overrides?:Partial<WorkflowPreset>) {
    const base=this.preset(project,id,version);
    const p={...base,...overrides,id:base.id,version:base.version};validate(p);return startWorkflow(p);
  }
  workflow(sessionId:string,input:{presetId?:string;stageIndex?:number;action?:string}) {
    const s=this.store.getSession(sessionId);if(!s)throw issue(404,"任务不存在");
    let w=s.workflow;
    if(input.presetId)w=this.initialize(s.projectId,input.presetId);
    if(!w)throw issue(400,"先选择工作流预设");
    if(input.stageIndex!==undefined||input.action){
      const next=input.stageIndex??Math.min(w.stageIndex+1,w.statuses.length);
      if(!Number.isInteger(next)||next<0||next>w.statuses.length)throw issue(400,"阶段不存在");
      if(input.action&&!["skip","complete","reopen","set"].includes(input.action))throw issue(400,"未知阶段操作");
      const previous=w.stageIndex;
      const statuses:TaskWorkflow["statuses"]=w.statuses.map((s,i)=>i===next?"current":i>next?"pending":s==="skipped" || (i===previous&&input.action==="skip")?"skipped":"completed");
      w={...w,statuses,stageIndex:next,history:[...w.history,{at:Date.now(),stageId:w.preset.stages[w.stageIndex]?.id??null,action:input.action??"set:"+next}]};
    }
    this.db.prepare("UPDATE sessions SET workflow_json=? WHERE id=?").run(JSON.stringify(w),sessionId);
    return this.store.getSession(sessionId)!;
  }
  cursor(id:string){return Number(this.db.prepare("SELECT coalesce(max(seq),0) AS seq FROM wb_events WHERE session_id=?").get(id)!.seq);}
  materials(id:string) {
    return this.db.prepare("SELECT name,hash FROM wb_attachments WHERE session_id=? AND rowid IN(SELECT max(rowid) FROM wb_attachments WHERE session_id=? GROUP BY name) ORDER BY name").all(id,id);
  }
  detach(id:string,name:string,expected:string) {
    const active=this.db.prepare("SELECT hash FROM wb_attachments WHERE session_id=? AND name=? ORDER BY rowid DESC LIMIT 1").get(id,name);
    if(active?.hash!==expected)throw issue(409,"任务资料版本已变化，请重新打开。");
    this.db.prepare("DELETE FROM wb_attachments WHERE session_id=? AND name=?").run(id,name);
    return {name};
  }
  attach(id:string,name:string,contents:string){
    if(typeof name!=="string"||!name.trim()||typeof contents!=="string")throw issue(400,"附件需要名称和文本");
    const hash=createHash("sha256").update(contents).digest("hex");
    this.db.prepare("INSERT OR REPLACE INTO wb_attachments VALUES(?,?,?,?,?)").run(id,name,hash,contents,Date.now());
    return {name,hash};
  }
  taskSummaries(projectId: string) {
    return this.db.prepare(`SELECT s.id, s.title, s.active_node_id AS activeNodeId,
        MAX(COALESCE(s.last_opened_at, 0), COALESCE(latest.created_at, s.created_at)) AS recentAt,
        CASE WHEN permission.node_id IS NOT NULL THEN 'waiting'
             WHEN running.id IS NOT NULL OR job.id IS NOT NULL THEN 'running'
             WHEN head.status = 'failed' THEN 'failed' ELSE 'idle' END AS status,
        COALESCE(permission.node_id, running.id, job.node_id, head.id) AS statusNodeId
      FROM sessions s
      LEFT JOIN turn_nodes head ON head.id = s.active_node_id
      LEFT JOIN turn_nodes latest ON latest.id = (
        SELECT n.id FROM turn_nodes n WHERE n.session_id=s.id ORDER BY n.created_at DESC LIMIT 1)
      LEFT JOIN turn_nodes running ON running.id = (
        SELECT n.id FROM turn_nodes n WHERE n.session_id=s.id AND n.status='running' ORDER BY n.created_at DESC LIMIT 1)
      LEFT JOIN wb_permissions permission ON permission.rowid = (
        SELECT p.rowid FROM wb_permissions p WHERE p.session_id=s.id AND p.status='pending' ORDER BY p.rowid DESC LIMIT 1)
      LEFT JOIN candidate_runs job ON job.rowid = (
        SELECT j.rowid FROM candidate_runs j WHERE j.session_id=s.id AND j.state='running' ORDER BY j.rowid DESC LIMIT 1)
      WHERE s.project_id=? ORDER BY recentAt DESC, s.id`).all(projectId);
  }
  partial(sessionId:string,nodeId:string){
    return this.db.prepare("SELECT json_extract(body,'$.delta') AS delta FROM wb_events WHERE session_id=? AND json_extract(body,'$.type')='assistant_delta' AND json_extract(body,'$.nodeId')=? ORDER BY seq").all(sessionId,nodeId).map(r=>r.delta).join("");
  }
  turnActivity(sessionId: string, nodeId: string): TurnActivity | undefined {
    const row = this.db.prepare(`SELECT json_extract(body, '$.type') AS type,
      json_extract(body, '$.step') AS step, json_extract(body, '$.maxSteps') AS maxSteps,
      json_extract(body, '$.toolName') AS toolName, json_extract(body, '$.isError') AS isError
      FROM wb_events WHERE session_id = ?
      AND json_extract(body, '$.nodeId') = ?
      AND json_extract(body, '$.type') IN ('step_started', 'tool_start', 'tool_end')
      ORDER BY seq DESC LIMIT 1`).get(sessionId, nodeId);
    if (!row) return undefined;
    if (row.type === "step_started") {
      return { nodeId, type: row.type, step: Number(row.step), maxSteps: Number(row.maxSteps) };
    }
    const toolName = String(row.toolName);
    return row.type === "tool_start"
      ? { nodeId, type: row.type, toolName }
      : { nodeId, type: "tool_end", toolName, isError: Boolean(row.isError) };
  }
  events(id:string,after:number,limit=256){return this.db.prepare("SELECT seq,body FROM wb_events WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?").all(id,after,limit).map(r=>({...JSON.parse(String(r.body)),eventSeq:Number(r.seq)}));}
  event(event:{type:string;sessionId:string}) {
    const stored=event.type==="tree_updated"?{type:"workspace_updated",sessionId:event.sessionId,reason:"tree"}:event;
    return Number(this.db.prepare("INSERT INTO wb_events(session_id,body) VALUES(?,?)").run(event.sessionId,JSON.stringify(stored)).lastInsertRowid);
  }
  async mutate<T>(scope:string,action:string,body:{requestId?:string;expectedSessionRevision?:number},fn:()=>Promise<T>,onApplied?:()=>void):Promise<T>{
    const prior=this.tails.get(scope)??Promise.resolve();
    let release!:()=>void;
    const tail=new Promise<void>(r=>release=r);this.tails.set(scope,tail);
    await prior;
    try{
      const key=body.requestId;
      const hash=createHash("sha256").update(JSON.stringify(canonical(body))).digest("hex");
      if(key!==undefined && (typeof key!=="string"||!key.trim()))throw issue(400,"requestId 无效");
      if(key){
        const row=this.db.prepare("SELECT * FROM wb_requests WHERE scope=? AND id=?").get(scope,key);
        if(row){
          if(row.hash!==hash||row.action!==action)throw issue(409,"同一 requestId 的内容不同");
          if(row.response)return JSON.parse(String(row.response)) as T;
          if(row.entity && action==="POST turns")return {status:202,body:{node:this.store.getTurnNode(String(row.entity))}} as T;
          if(/^POST operations\/[^/]+\/apply$/.test(action)){
            const recovered=await fn();
            this.db.prepare("UPDATE wb_requests SET response=? WHERE scope=? AND id=?").run(JSON.stringify(recovered),scope,key);
            onApplied?.();
            return recovered;
          }
          throw issue(409,"上一次请求的结果尚待核对，请刷新任务");
        }
      }
      const session=this.store.getSession(scope);
      if(body.expectedSessionRevision!==undefined&&session?.revision!==body.expectedSessionRevision)throw issue(409,"任务位置已变化，请刷新后重试");
      if(key)this.db.prepare("INSERT INTO wb_requests(scope,id,action,hash) VALUES(?,?,?,?)").run(scope,key,action,hash);
      try{
        const result=await fn();
        if(key)this.db.prepare("UPDATE wb_requests SET response=? WHERE scope=? AND id=?").run(JSON.stringify(result),scope,key);
        onApplied?.();
        return result;
      }catch(e){if(key)this.db.prepare("DELETE FROM wb_requests WHERE scope=? AND id=? AND entity IS NULL").run(scope,key);throw e;}
    }finally{release();if(this.tails.get(scope)===tail)this.tails.delete(scope);}
  }
}
