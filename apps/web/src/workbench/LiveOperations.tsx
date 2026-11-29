import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, FileOutput, GitMerge, LoaderCircle, RefreshCcw, Undo2 } from "lucide-react";
import type { OperationInput, OperationPreview } from "@qharness/shared";
import { Dialog } from "./Dialogs";
import { Diffs } from "./TurnContent";
import "./operations.css";

async function request<T>(url: string, body?: object): Promise<T> {
  const response = await fetch(
    url,
    body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : undefined,
  );
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "工程服务暂时不可用。");
  return result as T;
}
type Versions = Record<"base" | "target" | "source", { binary: boolean; content: string } | null>;
type Resolution = "target" | "source" | { text: string };
function Conflict({
  url,
  name,
  choice,
  onChange,
}: {
  url: string;
  name: string;
  choice?: Resolution;
  onChange: (choice: Resolution) => void;
}) {
  const [versions, setVersions] = useState<Versions | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void request<Versions>(url + "/conflicts?path=" + encodeURIComponent(name))
      .then((result) => {
        if (current) setVersions(result);
      })
      .catch((e) => {
        if (current) setError(e.message);
      });
    return () => {
      current = false;
    };
  }, [url, name]);
  return (
    <div className="op-conflict">
      <strong>{name}</strong>
      {versions && (
        <div>
          {(["base", "target", "source"] as const).map((key, i) => (
            <details key={key}>
              <summary>{["共同基线", "目标版本", "来源版本"][i]}</summary>
              <pre>
                {versions[key]?.binary ? "二进制文件" : (versions[key]?.content ?? "文件不存在")}
              </pre>
            </details>
          ))}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <label>
        解决方式
        <select
          aria-label={name + " 解决方式"}
          value={typeof choice === "object" ? "manual" : (choice ?? "")}
          onChange={(e) => {
            const next = e.target.value;
            if (next === "manual") onChange({ text: versions?.target?.content ?? "" });
            else if (next === "target" || next === "source") onChange(next);
          }}
        >
          <option value="" disabled>
            请选择
          </option>
          <option value="target">保留目标</option>
          <option value="source">采用来源</option>
          {versions && !versions.target?.binary && !versions.source?.binary && (
            <option value="manual">编辑合并文本</option>
          )}
        </select>
      </label>
      {typeof choice === "object" && (
        <textarea
          aria-label={name + " 合并文本"}
          value={choice.text}
          onChange={(e) => onChange({ text: e.target.value })}
        />
      )}
    </div>
  );
}

interface Props {
  sessionId: string;
  kind: "undo" | "merge" | "apply_to_project";
  sourceId: string;
  targetId: string;
  sourceLabel: string;
  targetLabel: string;
  revision?: number;
  projectPath: string;
  onClose: () => void;
  onDone: (v: OperationPreview) => void;
}
export function LiveOperations({
  sessionId,
  kind,
  sourceId,
  targetId,
  sourceLabel,
  targetLabel,
  revision,
  projectPath,
  onClose,
  onDone,
}: Props) {
  const [code, setCode] = useState(false),
    [attempt, setAttempt] = useState(0),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true);
  const [view, setView] = useState<OperationPreview | null>(null),
    [error, setError] = useState(""),
    [resolutions, setResolutions] = useState<Record<string, Resolution>>({});
  const root = "/api/sessions/" + encodeURIComponent(sessionId) + "/operations";
  const initial = useMemo<OperationInput>(
    () => ({
      kind,
      sourceNodeId: sourceId,
      targetNodeId: targetId,
      includeCode: kind !== "merge" || code,
      expectedSessionRevision: revision,
      requestId: crypto.randomUUID(),
    }),
    [sourceId, targetId, kind, code, revision, attempt],
  );
  const applyId = useMemo(() => crypto.randomUUID(), [view?.operationId]);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setView(null);
    setError("");
    setResolutions({});
    void request<OperationPreview>(root + "/preview", initial)
      .then((v) => {
        if (current) setView(v);
      })
      .catch((e) => {
        if (current) setError(e.message);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [root, initial]);
  const action = async (path: string, fields: object = {}, finish = false) => {
    if (!view || busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await request<OperationPreview>(root + "/" + view.operationId + "/" + path, {
        requestId: finish ? applyId : crypto.randomUUID(),
        ...fields,
      });
      if (finish) onDone(next);
      else setView(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    if (busy) return;
    if (view && ["preview", "conflict"].includes(view.status))
      void request(root + "/" + view.operationId + "/discard", { requestId: crypto.randomUUID() }).catch(
        () => {},
      );
    onClose();
  };
  const title = { undo: "撤销本轮改动", merge: "合并会话节点", apply_to_project: "应用到工程" }[kind];
  return (
    <Dialog
      title={title}
      icon={kind === "merge" ? <GitMerge /> : kind === "undo" ? <Undo2 /> : <FileOutput />}
      close={close}
    >
      <div className="dialog-body live-operation">
        <div className="merge-route">
          <strong>{sourceLabel}</strong>
          <span>→</span>
          <strong>{kind === "apply_to_project" ? projectPath : targetLabel}</strong>
        </div>
        {kind === "apply_to_project" && <p>以下是从任务基线到所选轮次的累计改动。确认后将写入上方工程目录。</p>}
        {kind === "merge" && (
          <div className="preset-list merge-options">
            <button disabled={busy} className={!code ? "selected" : ""} onClick={() => setCode(false)}>
              只引用结论
            </button>
            <button disabled={busy} className={code ? "selected" : ""} onClick={() => setCode(true)}>
              合入代码与结论
            </button>
          </div>
        )}
        {loading && (
          <small>
            <LoaderCircle size={13} className="spin" /> 正在计算差异…
          </small>
        )}
        {error && (
          <div role="alert">
            {error}{" "}
            <button className="quiet-link" disabled={busy} onClick={() => setAttempt((a) => a + 1)}>
              重新预览
            </button>
          </div>
        )}
        {view && (
          <>
            {kind === "merge" && (
              <p className="preset-detail">{view.conclusion || "此来源没有已采纳的结论。"}</p>
            )}
            {view.conflictDetails.map((c) => (
              <Conflict
                key={view.operationId + c.path}
                url={root + "/" + view.operationId}
                name={c.path}
                choice={resolutions[c.path]}
                onChange={(resolution) => setResolutions((r) => ({ ...r, [c.path]: resolution }))}
              />
            ))}
            {view.conflictDetails.length > 0 && (
              <button
                className="outline"
                disabled={busy || Object.keys(resolutions).length !== view.conflictDetails.length}
                onClick={() => void action("resolve", { resolutions })}
              >
                重新生成合并预览
              </button>
            )}
            {view.conflicts
              .filter((c) => !view.conflictDetails.some((d) => d.path === c))
              .map((c) => (
                <p key={c} role="alert">
                  {c}
                </p>
              ))}
            {kind === "apply_to_project" &&
              view.conflicts.length > 0 &&
              !view.conflictDetails.length && (
                <button className="outline" disabled={busy} onClick={() => void action("verify")}>
                  在私有副本运行预设检查
                </button>
              )}
            {view.checks?.map((c, i) => (
              <details key={i}>
                <summary>
                  {c.name} · {c.exitCode === 0 && !c.validationError ? "通过" : "失败"}
                </summary>
                <pre>
                  {c.command}
                  {"\n"}
                  {c.stdout}
                  {"\n"}
                  {c.stderr}
                  {c.validationError && "\n" + c.validationError}
                </pre>
              </details>
            ))}
            {view.diffs.length ? (
              <Diffs nodeId={targetId} patches={view.diffs} anchor={null} heading="预计文件改动" />
            ) : (
              <p>目标文件内容保持当前版本。</p>
            )}
          </>
        )}
        <footer>
          <button className="outline" disabled={busy} onClick={close}>
            取消
          </button>
          <button
            className="primary"
            disabled={busy || loading || view?.status !== "preview"}
            onClick={() => void action("apply", {}, true)}
          >
            <Check size={14} />
            {busy ? "处理中…" : "确认" + (kind === "apply_to_project" ? "应用" : "")}
          </button>
        </footer>
      </div>
    </Dialog>
  );
}

export function BaselineMenuItem({ sessionId, open }: { sessionId: string; open: () => void }) {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let active = true;
    void request<{ available: boolean }>(
      "/api/sessions/" + encodeURIComponent(sessionId) + "/operations/baseline-status",
    )
      .then((s) => {
        if (active) setMissing(!s.available);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [sessionId]);
  return missing ? (
    <button onClick={open}>
      <RefreshCcw />
      从工程恢复基线…
    </button>
  ) : null;
}
export function RecoverBaseline({
  sessionId,
  close,
  done,
}: {
  sessionId: string;
  close: () => void;
  done: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [id] = useState(() => crypto.randomUUID());
  const recover = useCallback(async () => {
    setBusy(true);
    try {
      await request("/api/sessions/" + encodeURIComponent(sessionId) + "/baseline", { requestId: id });
      done();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [sessionId, id, done]);
  return (
    <Dialog
      title="恢复任务基线"
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="dialog-body">
        <p>历史记录仍可阅读。确认后从当前工程文件生成新基线，再在私有副本继续工作。</p>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button className="outline" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="primary" disabled={busy} onClick={recover}>
            创建新基线
          </button>
        </footer>
      </div>
    </Dialog>
  );
}
