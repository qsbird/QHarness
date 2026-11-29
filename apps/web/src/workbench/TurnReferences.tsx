import { useEffect, useState, type ReactNode } from "react";
import { Paperclip, Search, X } from "lucide-react";
import type { TurnReference } from "@qharness/shared";
import { req } from "../api";
import "./turn-references.css";

interface Props {
  sessionId: string;
  projectId?: string;
  nodeId: string | null;
  text: string;
  references: TurnReference[];
  onChange: (references: TurnReference[], text?: string) => void;
  children?: ReactNode;
}
interface SnapshotFile {path: string; blobHash: string; binary: boolean; content: string}
interface Material {name: string; hash: string}
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const label = (ref: TurnReference) => ref.kind === "text" ? ref.name :
  ref.path + (ref.startLine ? " L" + ref.startLine + "–" + (ref.endLine ?? ref.startLine) : "");

export function TurnReferences(props: Props) {
  return <Editor key={props.sessionId + "/" + props.nodeId} {...props}/>;
}

function Editor({sessionId, nodeId, text, references, onChange, children}: Props) {
  const [tab, setTab] = useState<"files" | "text" | "task" | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const mention = text.match(/(?:^|[\s\p{Script=Han}，。！？：（【])@([^\s@]*)$/u);
  const open = tab ?? (mention && text !== dismissed ? "files" : null);
  const base = "/api/sessions/" + encodeURIComponent(sessionId);
  const [filter, setFilter] = useState(""), [paths, setPaths] = useState<string[]>([]);
  const query = tab ? filter : mention?.[1] ?? "";
  const [path, setPath] = useState(""), [file, setFile] = useState<SnapshotFile>();
  const [start, setStart] = useState(""), [end, setEnd] = useState("");
  const [name, setName] = useState(""), [content, setContent] = useState("");
  const [materials, setMaterials] = useState<Material[]>([]), [revision, setRevision] = useState(0);
  const [detail, setDetail] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void req<{materials: Material[]}>(base + "/materials").then(r => {if (active) setMaterials(r.materials);})
      .catch(e => {if (active) setError(message(e));});
    return () => {active = false;};
  }, [base, revision, open]);
  useEffect(() => {
    if (open !== "files" || !nodeId || path) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void req<{paths: string[]}>(base + "/reference-files?" + new URLSearchParams({node:nodeId, q:query}),
        {signal:controller.signal}).then(r => setPaths(r.paths)).catch(e => {
          if (!controller.signal.aborted) setError(message(e));
        });
    }, 150);
    return () => {clearTimeout(timer); controller.abort();};
  }, [base, nodeId, open, query, path]);
  useEffect(() => {
    if (!path || !nodeId) return;
    const controller = new AbortController();
    void req<SnapshotFile>(base + "/nodes/" + encodeURIComponent(nodeId) + "/file?" + new URLSearchParams({side:"new",path}),
      {signal:controller.signal}).then(r => {
        if (r.binary) throw new Error("该文件是二进制文件，请选择文本文件。");
        setFile(r);
      }).catch(e => {if (!controller.signal.aborted) setError(message(e));});
    return () => controller.abort();
  }, [base,nodeId,path]);

  function close() {
    setTab(null); setDismissed(text); setPath(""); setFile(undefined); setFilter(""); setDetail(""); setError("");
  }
  function selectFile(p: string, from = "", to = "") {
    setTab("files"); setPath(p);
    if (p !== path) setFile(undefined);
    setStart(from); setEnd(to); setError("");
  }
  function add(ref: TurnReference) {
    const filtered = references.filter(r => !(r.kind === ref.kind && label(r) === label(ref)));
    const nextText = mention ? text.slice(0, text.lastIndexOf("@")) : undefined;
    onChange([...filtered, ref], nextText);
    close(); setName(""); setContent("");
  }
  const allLines = file?.content.split(/\r\n|\r|\n/) ?? [];
  if (allLines.at(-1) === "") allLines.pop();
  const ranged = start !== "" || end !== "", first = Number(start || "1"), last = Number(end || start || "1");
  const valid = !ranged || Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && last >= first && last <= allLines.length;
  const excerpt = file && valid ? (ranged ? allLines.slice(first-1,last).join("\n") : file.content) : "";
  async function changeMaterial(method: "POST" | "DELETE", material?: Material) {
    setBusy(true); setError("");
    try {
      await req(base + "/attachments", {method, body: JSON.stringify({requestId:crypto.randomUUID(),
        ...(material ?? {name:name.trim(), content})})});
      setRevision(n => n + 1); setDetail(""); setName(""); setContent("");
    } catch(e) {setError(message(e));}
    finally {setBusy(false);}
  }
  return <div className="turn-references">
    <button type="button" className="ref-launch" aria-expanded={!!open} onClick={() => {
      if (open) close(); else {setTab("files");setError("");}
    }}><Paperclip size={13}/>引用{materials.length > 0 && <small>任务资料 {materials.length}</small>}</button>
    {references.map((r,i) => <span className="ref-chip" key={i}>
      <button type="button" title="预览本轮引用" onClick={() => {
        if (r.kind === "file") selectFile(r.path, r.startLine?.toString(), r.endLine?.toString());
        else {setTab("text");setName(r.name);setContent(r.content);}
      }}>{label(r)}</button><button type="button" aria-label={"移除引用 " + label(r)} onClick={() => onChange(references.filter((_,j) => j !== i))}><X size={12}/></button>
    </span>)}
    {children}
    {open && <section className="ref-panel" aria-label="引用材料">
      <header>{(["files","text","task"] as const).map((t,i) => <button type="button" key={t} aria-pressed={t===open} onClick={() => {
        setTab(t); setError(""); setDetail("");
      }}>{["工程文件","本轮文本","任务资料"][i]}</button>)}
        <button type="button" className="ref-close" onClick={close} aria-label="关闭引用面板"><X size={14}/></button>
      </header>
      {open === "files" && (!nodeId ? <p>建立工程基线后即可引用文件。</p> : path ? <>
        <button type="button" className="quiet-link" onClick={() => {setFile(undefined);setPath("");setError("");}}>返回文件列表</button>
        <strong>{path}</strong>
        {file && <><div className="ref-range"><label>起始行<input type="number" min="1" placeholder="全文" value={start} onChange={e=>setStart(e.target.value)}/></label>
          <label>结束行<input type="number" min="1" placeholder="全文" value={end} onChange={e=>setEnd(e.target.value)}/></label><small>{allLines.length} 行 · {file.blobHash.slice(0,8)}</small></div>
          {valid ? <pre>{excerpt.slice(0,4000)}{excerpt.length > 4000 ? "\n…（预览截取）" : ""}</pre> : <small role="alert">请输入文件范围内的起止行。</small>}
          <button className="outline" type="button" disabled={!valid} onClick={() => add({kind:"file",path,blobHash:file.blobHash,
            ...(ranged ? {startLine:first,endLine:last} : {})})}>添加到本轮</button></>}
      </> : <>
        <label className="ref-search"><Search size={14}/><input aria-label="搜索工程文件" value={query} placeholder="输入文件名或路径" onChange={e => {setFilter(e.target.value);setTab("files");}}/></label>
        <div className="ref-files">{paths.map(p => <button type="button" key={p} onClick={() => selectFile(p)}>{p}</button>)}</div>
        {!paths.length && <small>没有匹配的文件</small>}
      </>)}
      {open === "task" && <>
        <small>任务资料随这个任务的后续消息发送。</small>
        {materials.map(m => <div className="ref-material" key={m.name}>
          <button type="button" onClick={async () => {
            try {const data = await req<{content:string}>(base + "/materials/content?" + new URLSearchParams({...m}));
              setDetail(data.content);} catch(e){setError(message(e));}
          }}>{m.name} · {m.hash.slice(0,8)}</button>
          <button type="button" disabled={busy} onClick={() => void changeMaterial("DELETE",m)} aria-label={"移除任务资料 "+m.name}><X size={13}/></button>
        </div>)}
        {detail && <pre>{detail.slice(0,4000)}{detail.length > 4000 ? "\n…" : ""}</pre>}
      </>}
      {open !== "files" && <>
        <input aria-label="资料名称" value={name} onChange={e=>setName(e.target.value)} placeholder="资料名称"/>
        <textarea className="ref-text" aria-label="资料文本" value={content} onChange={e=>setContent(e.target.value)} placeholder="粘贴日志或说明" rows={3}/>
        <label>读取文本文件 <input type="file" onChange={async e=>{
          const chosen=e.target.files?.[0];if (!chosen) return;
          try {const body=await chosen.text();if (body.includes("\0")) throw new Error("请选择文本文件。");
            setName(chosen.name);setContent(body);setError("");} catch(err){setError(message(err));}
        }}/></label>
        <button className="outline" type="button" disabled={busy || !name.trim() || !content.trim()} onClick={() => {
          if(open === "task")void changeMaterial("POST");else add({kind:"text",name:name.trim(),content});
        }}>{open==="task" ? "保存为任务资料" : "添加到本轮"}</button>
      </>}
      {error && <small role="alert">{error}</small>}
    </section>}
  </div>;
}
