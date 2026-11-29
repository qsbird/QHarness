import { RichText } from "./MarkdownReply";
import { TurnMaterials } from "./TurnMaterials";
import {useEffect,useLayoutEffect,useRef,useState} from "react";
import type {TurnMessageRecord,TurnNode} from "@qharness/shared";
import {ArrowUpRight} from "lucide-react";
import {req} from "../api";
import {numberOf,titleOf,type Task} from "./model";
interface Page {turns:{node:TurnNode;messages:TurnMessageRecord[]}[];before:string|null;head:string}
function textOf(m:TurnMessageRecord){
  const content=(m.payload as {content?:unknown})?.content;
  if(typeof content==="string")return content;
  return Array.isArray(content)?content.filter(p=>p.type==="text").map(p=>p.text).join("\n"):"";
}
export function ToolLog({messages}:{messages:TurnMessageRecord[]}){
  const logs=messages.filter(m=>m.role==="toolResult");
  if(!logs.length)return null;
  return <details className="turn-tools"><summary>操作记录 · {logs.length}</summary>{logs.map(m=>{
    const p=m.payload as {toolName?:string;isError?:boolean};
    return <details key={m.id}><summary>{p.toolName??"工具"} · {p.isError?"失败":"完成"}</summary><pre>{textOf(m)||JSON.stringify(m.payload,null,2)}</pre></details>;
  })}</details>;
}
export function Transcript({task,head,onInspect,onReady}:{task:Task;head:string;onInspect:(id:string)=>void;onReady?:()=>void}){
  const [page,setPage]=useState<Page>(),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const generation=useRef(0), root=useRef<HTMLDivElement>(null);
  const notified = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (page?.head !== head || notified.current === head) return;
    notified.current = head;
    onReady?.();
  }, [page, head, onReady]);
  const route="/api/sessions/"+task.id+"/transcript?limit=16&head="+encodeURIComponent(head);
  useEffect(()=>{const ticket=++generation.current;setPage(undefined);setError("");
    void req<Page>(route+"&before="+encodeURIComponent(head)).then(p=>{if(ticket===generation.current)setPage(p);}).catch(e=>{if(ticket===generation.current)setError(e.message);});
    return()=>{generation.current++;};},[route,head]);
  async function older(){
    if(!page?.before||busy)return;setBusy(true);const ticket=generation.current;
    const viewport=root.current?.closest(".thread-scroll"),previous=viewport?.scrollHeight??0;
    try{const p=await req<Page>(route+"&before="+encodeURIComponent(page.before));
      if(ticket===generation.current){setPage({...p,turns:[...p.turns,...page.turns]});requestAnimationFrame(()=>{if(viewport)viewport.scrollTop+=viewport.scrollHeight-previous;});}}
    catch(e){if(ticket===generation.current)setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }
  return <div className="past-turns" ref={root}>{error&&<p role="alert">{error}</p>}
    {page?.before&&<button className="quiet-link" disabled={busy} onClick={older}>加载更早的对话</button>}
    {page?.turns.map(({node,messages})=><div key={node.id}><button className="past-title" onClick={()=>onInspect(node.id)}>#{numberOf(task.turns,node.id)}<span>{titleOf(node)}</span><ArrowUpRight size={12}/></button>
      <p>{node.userPrompt}</p><TurnMaterials meta={node.contextManifest.turn}/>
      <RichText text={messages.filter(m=>m.role==="assistant").map(textOf).filter(Boolean).join("\n")||node.capsule?.summary||""} /><ToolLog messages={messages}/></div>)}</div>;
}
