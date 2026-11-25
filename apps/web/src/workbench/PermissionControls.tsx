import { useEffect, useState } from "react";
import { ShieldQuestion } from "lucide-react";
import { req } from "../api";

interface Permission {
  id: string;
  nodeId: string;
  kind: string;
  title: string;
  paths: string[];
}
export function PermissionRequests({
  sessionId,
  cursor,
  inspect,
}: {
  sessionId: string;
  cursor: number;
  inspect: (id: string) => void;
}) {
  const [rows, setRows] = useState<Permission[]>([]),
    [busy, setBusy] = useState(""),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void req<{ requests: Permission[] }>(
      "/api/permissions?sessionId=" + encodeURIComponent(sessionId) + "&status=pending",
    )
      .then((r) => {
        if (active) {
          setRows(r.requests);
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [sessionId, cursor]);
  const decide = async (id: string, decision: string) => {
    setBusy(id);
    try {
      await req("/api/permissions/" + id + "/decision", {
        method: "POST",
        body: JSON.stringify({ decision }),
      });
      setRows((old) => old.filter((r) => r.id !== id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  return (
    <>
      {rows.map((row) => (
        <section className="op-approval" key={row.id}>
          <strong>
            <ShieldQuestion size={16} /> 工具请求授权
          </strong>
          <p>{row.title}</p>
          {row.paths.length > 0 && <pre>{row.paths.join("\n")}</pre>}
          <div>
            <button className="quiet-link" onClick={() => inspect(row.nodeId)}>
              查看轮次
            </button>
            <button
              className="outline"
              disabled={busy === row.id}
              onClick={() => void decide(row.id, "deny")}
            >
              拒绝
            </button>
            <button
              className="primary"
              disabled={busy === row.id}
              onClick={() => void decide(row.id, "allow_once")}
            >
              仅允许这一次
            </button>
          </div>
        </section>
      ))}
      {error && <p role="alert">工具授权 · {error}</p>}
    </>
  );
}
export function ApprovalSetting({ projectId }: { projectId: string }) {
  const [approval, setApproval] = useState(""),
    [saving, setSaving] = useState(false),
    [error, setError] = useState("");
  const route = "/api/projects/" + encodeURIComponent(projectId) + "/settings";
  useEffect(() => {
    let active = true;
    setApproval("");
    setError("");
    void req<{ approval: string }>(route)
      .then((r) => {
        if (active) setApproval(r.approval);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [route]);
  const save = async (value: string) => {
    setSaving(true);
    try {
      const r = await req<{ approval: string }>(route, {
        method: "PUT",
        body: JSON.stringify({ approval: value, requestId: crypto.randomUUID() }),
      });
      setApproval(r.approval);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <label className="op-setting">
        ACP 写入授权
        <select
          disabled={!approval || saving}
          value={approval}
          onChange={(e) => void save(e.target.value)}
        >
          {!approval && <option value="">读取中…</option>}
          <option value="policy">按工程策略</option>
          <option value="ask">逐次确认</option>
        </select>
      </label>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
