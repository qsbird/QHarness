import { randomUUID } from "node:crypto";
import type { AcpApprovalTool } from "@qharness/agent-core";
import type { WsServerEvent } from "@qharness/shared";
import type { QHarnessDb } from "./db.js";
import { issue } from "./workbench-store.js";

type Grant = "allow_once" | "deny";
type Status = "pending" | "allowed" | "denied" | "interrupted";
interface Request extends AcpApprovalTool {
  id: string;
  projectId: string;
  sessionId: string;
  nodeId: string;
  runId: string | null;
  createdAt: number;
  resolvedAt: number | null;
  status: Status;
}
type Filter = Partial<Pick<Request, "sessionId" | "runId" | "projectId" | "status">>;

export class ManagementControls {
  private pending = new Map<string, (decision: Grant | "interrupted") => void>();
  constructor(
    private store: QHarnessDb,
    private emit: (e: WsServerEvent) => void,
  ) {
    this.store.db
      .exec(`CREATE TABLE IF NOT EXISTS wb_project_settings(project_id TEXT PRIMARY KEY REFERENCES projects(id),approval TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wb_permissions(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL, node_id TEXT NOT NULL, run_id TEXT, status TEXT NOT NULL, pid INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS wb_permissions_session ON wb_permissions(session_id,status);`);
    for (const row of this.store.db
      .prepare("SELECT id,pid FROM wb_permissions WHERE status='pending'")
      .all()) {
      try {
        process.kill(Number(row.pid), 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH")
          this.finish(String(row.id), "interrupted");
      }
    }
  }
  approval(projectId: string): "policy" | "ask" {
    return this.store.db
      .prepare("SELECT approval FROM wb_project_settings WHERE project_id=?")
      .get(projectId)?.approval === "ask"
      ? "ask"
      : "policy";
  }
  settings(projectId: string, value: unknown) {
    if (value !== "policy" && value !== "ask") throw issue(422, "approval 需要 policy 或 ask");
    this.store.db
      .prepare(
        "INSERT INTO wb_project_settings VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET approval=excluded.approval",
      )
      .run(projectId, value);
  }
  private find(id: string): Request {
    const row = this.store.db.prepare("SELECT body FROM wb_permissions WHERE id=?").get(id);
    if (!row) throw issue(404, "找不到工具授权请求");
    return JSON.parse(String(row.body)) as Request;
  }
  private record(row: Request) {
    const db = this.store.db,
      creating = row.status === "pending";
    db.exec("SAVEPOINT permission_transition");
    try {
      const updated = creating
        ? db
            .prepare("INSERT INTO wb_permissions VALUES(?,?,?,?,?,?,?,?)")
            .run(
              row.id,
              row.projectId,
              row.sessionId,
              row.nodeId,
              row.runId,
              row.status,
              process.pid,
              JSON.stringify(row),
            )
        : db
            .prepare("UPDATE wb_permissions SET status=?,body=? WHERE id=? AND status='pending'")
            .run(row.status, JSON.stringify(row), row.id);
      if (updated.changes)
        this.emit({
          type: "workspace_updated",
          sessionId: row.sessionId,
          reason: creating ? "permission_requested" : "permission_resolved",
        });
      db.exec("RELEASE permission_transition");
      return !!updated.changes;
    } catch (error) {
      db.exec("ROLLBACK TO permission_transition; RELEASE permission_transition");
      throw error;
    }
  }
  list(filter: Filter = {}): Request[] {
    const columns = {
      sessionId: "session_id",
      projectId: "project_id",
      runId: "run_id",
      status: "status",
    } as const;
    const terms: string[] = [],
      values: string[] = [];
    for (const key of Object.keys(columns) as (keyof Filter)[]) {
      const value = filter[key];
      if (!value) continue;
      terms.push(key === "runId" ? "(run_id=? OR (run_id IS NULL AND node_id=?))" : columns[key] + "=?");
      values.push(value);
      if (key === "runId") values.push(value);
    }
    return this.store.db
      .prepare(
        "SELECT body FROM wb_permissions" +
          (terms.length ? " WHERE " + terms.join(" AND ") : "") +
          " ORDER BY rowid DESC",
      )
      .all(...values)
      .map((r) => JSON.parse(String(r.body)) as Request);
  }
  request(
    projectId: string,
    sessionId: string,
    nodeId: string,
    runId: string | null,
    tool: AcpApprovalTool,
    signal: AbortSignal,
  ): Promise<Grant | "policy"> {
    if (signal.aborted) return Promise.resolve("deny");
    if (this.approval(projectId) === "policy") return Promise.resolve("policy");
    if (!tool.canAllowOnce) return Promise.resolve("deny");
    const row: Request = {
      id: randomUUID(),
      projectId,
      sessionId,
      nodeId,
      runId,
      ...tool,
      createdAt: Date.now(),
      resolvedAt: null,
      status: "pending",
    };
    return new Promise((resolve, reject) => {
      const abort = () => this.finish(row.id, "interrupted");
      this.pending.set(row.id, (answer) => {
        signal.removeEventListener("abort", abort);
        this.pending.delete(row.id);
        resolve(answer === "interrupted" ? "deny" : answer);
      });
      signal.addEventListener("abort", abort, { once: true });
      try {
        this.record(row);
      } catch (error) {
        signal.removeEventListener("abort", abort);
        this.pending.delete(row.id);
        reject(error);
      }
    });
  }
  private finish(id: string, status: Exclude<Status, "pending">) {
    const row = this.find(id);
    if (row.status !== "pending") return row;
    row.status = status;
    row.resolvedAt = Date.now();
    if (!this.record(row)) return this.find(id);
    this.pending.get(id)?.(
      status === "allowed" ? "allow_once" : status === "denied" ? "deny" : "interrupted",
    );
    return row;
  }
  decide(id: string, choice: unknown) {
    if (choice !== "allow_once" && choice !== "deny") throw issue(422, "只能单次允许或拒绝工具请求");
    const row = this.find(id),
      status = choice === "allow_once" ? "allowed" : "denied";
    if (row.status === status) return row;
    if (row.status !== "pending" || !this.pending.has(id))
      throw issue(409, "该工具请求已结束或由另一个服务处理");
    return this.finish(id, status);
  }
  close() {
    for (const id of [...this.pending.keys()]) this.finish(id, "interrupted");
  }
}
