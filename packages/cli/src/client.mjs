import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
export class Failure extends Error {
  constructor(code,message,details){super(message);this.code=code;this.details=details;}
}
export const endpoint=new URL(process.env.QHARNESS_URL||"http://127.0.0.1:3840").origin;
export async function http(method,route,body){
  const r=await fetch(endpoint+"/api/"+route,{method,headers:{"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
  const data=await r.json();
  if(!r.ok)throw new Failure(r.status===409?4:r.status===404||r.status===422?2:1,data.error??"HTTP "+r.status);
  return data;
}
export const get=route=>http("GET",route);
export const post=(route,body={})=>http("POST",route,body);
export async function connect(){
  const healthy=async()=>{try{return (await (await fetch(endpoint+"/api/health",{signal:AbortSignal.timeout(900)})).json()).ok===true;}catch{return false;}};
  if(await healthy())return;
  const u=new URL(endpoint);
  if(!["127.0.0.1","localhost","[::1]"].includes(u.hostname)||u.protocol!=="http:")throw new Failure(1,"无法连接 "+endpoint);
  const packaged=fileURLToPath(new URL("../server/index.mjs",import.meta.url));
  const entry=existsSync(packaged)?packaged:createRequire(import.meta.url).resolve("@qharness/server");
  const child=spawn(process.execPath,[entry],{detached:true,stdio:"ignore",windowsHide:true,env:{...process.env,PORT:u.port||"80",HOST:u.hostname}});
  child.unref();
  for(let i=0;i<60;i++){await delay(200);if(await healthy())return;}
  throw new Failure(1,"服务启动失败，请检查 Node 版本和端口 "+endpoint);
}
export async function project(root=process.cwd()){
  const here=path.resolve(root),{projects}=await get("projects");
  const within=p=>{const rel=path.relative(p.rootPath,here);return !rel||(!rel.startsWith(".."+path.sep)&&rel!==".."&&!path.isAbsolute(rel));};
  const found=projects.filter(within).sort((a,b)=>b.rootPath.length-a.rootPath.length)[0]??projects.find(p=>p.id===root);
  if(!found)throw new Failure(2,"未找到工程，先运行 qh init .");return found;
}
export function nodeId(tree,reference){
  if(!reference)return tree.session.activeNodeId;
  const byId=tree.nodes.find(n=>n.id===reference);
  const numbered=/^#?\d+$/.test(reference)?tree.nodes[Number(reference.replace("#",""))-1]:null;
  if(!byId&&!numbered)throw new Failure(2,"找不到轮次 "+reference);
  return (byId??numbered).id;
}
export async function waitTurn(base,id){
  for(;;){
    const tree=await get(base+"tree");
    const node=tree.nodes.find(n=>n.id===id);
    if(!node)throw new Failure(2,"找不到轮次 "+id);
    if(node.status!=="running"){
      const {messages}=await get(base+"nodes/"+id+"/messages");
      return {node,messages};
    }
    await delay(350);
  }
}
export function parse(argv){
  const flags={},args=[],standalone=new Set(["json","no-input","detach","no-open","help","code","once","needs-me","preview","yes"]);
  for(let i=0;i<argv.length;i++){
    const token=argv[i];
    if(!token.startsWith("--")){args.push(token);continue;}
    const [k,inline]=token.slice(2).split(/=(.*)/s);
    if(standalone.has(k)){flags[k]=true;continue;}
    const value=inline??argv[++i];if(value===undefined||value.startsWith("--"))throw new Failure(2,"缺少参数 --"+k);
    flags[k]=value;
  }return {args,flags};
}
export function show(data,json){
  if(data===undefined)return;
  if(json){console.log(JSON.stringify(data));return;}
  if(typeof data==="string"){console.log(data);return;}
  if(data.finals){for(const key of ["A","B"])console.log(key+"\n"+data.finals[key]+"\n");console.log("采纳",data.choice??"待选择");return;}
  if(data.messages){console.log(data.node?.id??"");for(const m of data.messages.filter(m=>m.role==="assistant")){
    const c=m.payload?.content;console.log(Array.isArray(c)?c.filter(b=>b.type==="text").map(b=>b.text).join(""):c??"");
  }return;}
  if(data.diffs){for(const f of data.diffs)console.log(f.path+" (+"+f.additions+" -"+f.deletions+")\n"+f.patch);
    if(data.operationId)console.log("操作",data.operationId,data.status);if(data.conflicts?.length)console.log("冲突",data.conflicts.join(", "));return;}
  console.log(JSON.stringify(data,null,2));
}
