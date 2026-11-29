import { useRef, useState } from "react";
import { FileUp } from "lucide-react";
import type { TurnReference } from "@qharness/shared";
import { req } from "../api";
import { documentKey } from "./document-paths";

type Source = {path: string} | {file: File};
type ImportFailure = {name: string; error: string; fromPicker: boolean};
interface Props {
  sessionId: string;
  pending: string[];
  pathsAsText: string[];
  importing: boolean;
  onBusy: (busy: boolean) => void;
  onImported: (refs: TurnReference[]) => void;
  onPathsAsText: (paths: string[]) => void;
}

function fileBase64(file: File): Promise<string> {
  if (file.size > 16 * 1024 * 1024) throw new Error("单个文件上限为 16 MiB。");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("浏览器无法读取这个文件。"));
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
}

export function DocumentImports({sessionId, pending, pathsAsText, importing, onBusy, onImported, onPathsAsText}: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const [failures, setFailures] = useState<ImportFailure[]>([]);
  const [progress, setProgress] = useState("");
  const endpoint = "/api/sessions/" + encodeURIComponent(sessionId) + "/import-document";
  async function read(sources: Source[]) {
    if (importing || !sources.length) return;
    onBusy(true);
    const failed: ImportFailure[] = [];
    try {
      for (const source of sources) {
        const name = "path" in source ? source.path : source.file.name;
        setProgress("正在读取 " + name);
        try {
          const body = "path" in source ? {path:source.path} : {name, dataBase64:await fileBase64(source.file)};
          const result = await req<{name:string;content:string}>(endpoint, {method:"POST", body:JSON.stringify(body)});
          if (!result.content?.trim()) throw new Error("没有提取到可引用的文字。");
          onImported([{kind:"text", name, content:result.content}]);
        } catch (error) {
          failed.push({name, error:error instanceof Error ? error.message : String(error), fromPicker:"file" in source});
        }
      }
      setFailures(previous => [...previous.filter(item => !sources.some(source => documentKey(item.name) ===
        documentKey("path" in source ? source.path : source.file.name))), ...failed]);
    } finally {setProgress(""); onBusy(false);}
  }
  return <>
    <button type="button" className="ref-launch" disabled={importing} onClick={() => picker.current?.click()}>
      <FileUp size={13}/>导入本机文档
    </button>
    <input ref={picker} type="file" aria-label="选择本机文档" accept=".doc,.docx,.md,.txt,.log" multiple hidden
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        void read(files.map(file => ({file})));
      }}/>
    {pending.length > 0 && <section className="document-confirm" aria-label="本轮文档确认">
      <strong>是否把文档正文发给模型？</strong>
      <ul>{pending.map(path => <li key={path}>{path}</li>)}</ul>
      <div>
        <button type="button" className="outline" disabled={importing}
          onClick={() => void read(pending.map(path => ({path})))}>读取文件并加入本轮</button>
        <button type="button" className="quiet-link" disabled={importing}
          onClick={() => onPathsAsText([...pathsAsText, ...pending])}>仅发送路径文字</button>
      </div>
    </section>}
    {pathsAsText.length > 0 && <div className="document-text-only">
      <small>仅发送路径文字 · {pathsAsText.length} 个文档</small>
      <button type="button" className="quiet-link" onClick={() => onPathsAsText([])}>重新选择</button>
    </div>}
    {progress && <small className="document-status" role="status">{progress}</small>}
    {failures.filter(item => item.fromPicker || pending.includes(item.name)).map(item =>
      <small className="document-status" role="alert" key={item.name}>{item.name} · {item.error}
        <button type="button" className="quiet-link" onClick={() => setFailures(all => all.filter(f => f !== item))}>关闭</button>
      </small>)}
  </>;
}
