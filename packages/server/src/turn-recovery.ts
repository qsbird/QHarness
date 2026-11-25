import { READ_ONLY_TOOL_NAMES, type QToolDefinition } from "@qharness/agent-core";
import type { TurnMessageRecord, TurnNode, WsServerEvent } from "@qharness/shared";
import type { QHarnessDb } from "./db.js";

type Started = Extract<WsServerEvent, { type: "tool_start" }>;
type Ended = Extract<WsServerEvent, { type: "tool_end" }>;
type Receipt = { start: Started; end?: Ended };
function signature(name: string, args: unknown) {
  const entries = Object.entries((args ?? {}) as object).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([name, entries]);
}

export class TurnRecovery {
  constructor(private db: QHarnessDb) {
    db.db.exec(
      "CREATE TABLE IF NOT EXISTS wb_interrupted(node_id TEXT PRIMARY KEY REFERENCES turn_nodes(id))",
    );
    // DiscussionStore has already recovered the individual discussion calls. Candidate
    // rounds have a different executor and do not carry a workbench turn input.
    db.db.exec(`INSERT OR IGNORE INTO wb_interrupted SELECT id FROM turn_nodes
      WHERE status='running' AND json_extract(context_manifest_json,'$.turn.mode') IS NOT NULL;
      UPDATE turn_nodes SET status='failed',completed_at=unixepoch()*1000,error_message='服务中断，需要核对执行现场'
      WHERE id IN (SELECT node_id FROM wb_interrupted) AND status='running'`);
  }
  needsSnapshot(id: string) {
    return !!this.db.db.prepare("SELECT 1 FROM wb_interrupted WHERE node_id=?").get(id);
  }
  savedSnapshot(id: string) {
    this.db.db.prepare("DELETE FROM wb_interrupted WHERE node_id=?").run(id);
  }
  private events(node: TurnNode) {
    return this.db.db
      .prepare(
        `SELECT body FROM wb_events WHERE session_id=? AND json_extract(body,'$.nodeId')=?
      AND json_extract(body,'$.type') IN ('step_started','assistant_delta','tool_start','tool_end') ORDER BY seq`,
      )
      .all(node.sessionId, node.id)
      .map((row) => JSON.parse(String(row.body)) as WsServerEvent);
  }
  receipts(node: TurnNode) {
    const receipts: Receipt[] = [];
    for (const event of this.events(node)) {
      if (event.type === "tool_start") receipts.push({ start: event });
      if (event.type === "tool_end") {
        const pair = [...receipts]
          .reverse()
          .find((r) => r.start.toolCallId === event.toolCallId && !r.end);
        if (pair) pair.end = event;
      }
    }
    return receipts;
  }
  partial(node: TurnNode, records: TurnMessageRecord[]): TurnMessageRecord | undefined {
    if (node.status !== "failed" && node.status !== "aborted") return;
    let text = "";
    for (const event of this.events(node)) {
      if (event.type === "step_started") text = "";
      if (event.type === "assistant_delta") text += event.delta;
    }
    if (
      !text ||
      records.some((record) => {
        const payload = record.payload as { content?: { type: string; text?: string }[] };
        return (
          record.role === "assistant" &&
          Array.isArray(payload.content) &&
          payload.content.map((b) => b.text ?? "").join("") === text
        );
      })
    )
      return;
    return {
      id: node.id + "-partial-" + (records.at(-1)?.seq ?? 0),
      nodeId: node.id,
      seq: (records.at(-1)?.seq ?? 0) + 1,
      role: "assistant",
      payload: {
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-completions",
        provider: "qharness",
        model: "interrupted-output",
        stopReason: "aborted",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: node.completedAt ?? Date.now(),
      },
      createdAt: node.completedAt ?? Date.now(),
    };
  }
}

export function toolsForRetry(tools: QToolDefinition[], receipts: Receipt[], unknown: boolean) {
  if (unknown) return tools.filter((t) => READ_ONLY_TOOL_NAMES.has(t.declaration.name));
  const completed = new Map(
    receipts
      .filter((r) => r.end && !r.end.isError)
      .map((r) => [signature(r.start.toolName, r.start.args), r.end!]),
  );
  return tools.map((tool) => {
    if (READ_ONLY_TOOL_NAMES.has(tool.declaration.name)) return tool;
    return {
      ...tool,
      execute: async (args: Record<string, unknown>, signal?: AbortSignal) => {
        const receipt = completed.get(signature(tool.declaration.name, args));
        if (receipt) return { text: "已核对上次执行回执。" + receipt.resultPreview, isError: false };
        return await tool.execute(args, signal);
      },
    };
  });
}
export function hasUnknownWrite(receipts: Receipt[]) {
  // An unsuccessful shell command may have written files before its nonzero exit.
  return receipts.some((r) => (!r.end || r.end.isError) && !READ_ONLY_TOOL_NAMES.has(r.start.toolName));
}
