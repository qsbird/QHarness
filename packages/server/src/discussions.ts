import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/pi-ai";
import { formatContextAsAcpPrompt, type AgentModelRuntime } from "@qharness/agent-core";
import type {
  AgentProfile,
  DiscussionAttempt,
  DiscussionChoice,
  DiscussionPhase,
  DiscussionSlot,
  DiscussionView,
  Participant,
  ResultSelection,
  TurnNode,
  WsServerEvent,
} from "@qharness/shared";
import { QHarnessDb } from "./db.js";
import { DiscussionFiles, snapshotTools, type DiscussionSnapshot } from "./discussion-snapshot.js";

type Pair<T> = Record<DiscussionSlot, T>;
const slots: DiscussionSlot[] = ["A", "B"];
const choices: DiscussionChoice[] = [null, "A", "B", "A+B"];
export interface FrozenInput {
  inputId: string;
  prompt: string;
  context: Context;
  canonicalPrompt: string;
  resultRefs: ResultSelection[];
  participants: Participant[];
  outputLimit: number;
  omittedMessages: number;
  snapshot?: DiscussionSnapshot;
}
interface Call extends DiscussionAttempt {
  output: string | null;
}
interface State {
  node_id: string;
  session_id: string;
  input_id: string;
  phase: DiscussionPhase;
  participants: string;
  choice: DiscussionChoice;
  revision: number;
}
export function conflict(message: string) {
  return Object.assign(new Error(message), { status: 409, statusCode: 409 });
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export function acpIdentity(p: AgentProfile): Participant {
  return {
    agentId: p.id,
    name: p.name,
    provider: p.provider,
    modelId: p.modelId ?? "default",
    reasoning: false,
    maxTokens: 0,
    contextWindow: 0,
    configurationHash: digest(
      JSON.stringify([
        p.provider,
        p.cliCommand,
        p.cliArgs,
        p.modelId,
        p.maxSteps,
        p.systemPromptSuffix,
      ]),
    ),
  };
}
export function identity(agentId: string, name: string, rt: AgentModelRuntime): Participant {
  const m = rt.model;
  const configuration = [m.provider, m.api, m.baseUrl, m.id, m.reasoning, m.contextWindow, m.maxTokens];
  if (rt.reasoningEffort) configuration.push(rt.reasoningEffort);
  return {
    agentId,
    name,
    provider: m.provider,
    modelId: m.id,
    reasoning: m.reasoning,
    ...(rt.reasoningEffort ? { reasoningEffort: rt.reasoningEffort } : {}),
    maxTokens: m.maxTokens,
    contextWindow: m.contextWindow,
    configurationHash: digest(JSON.stringify(configuration)),
  };
}
export function freezeInput(
  context: Context,
  prompt: string,
  resultRefs: ResultSelection[],
  participants: Participant[],
  runtimes: AgentModelRuntime[],
  dual: boolean,
  fixedLabels:string[]=[],
  snapshot?: DiscussionSnapshot,
): FrozenInput {
  const commonWindow = Math.min(...runtimes.map((r) => r.model.contextWindow));
  const outputLimit = runtimes.length
    ? Math.max(
        1,
        Math.min(4096, ...runtimes.map((r) => r.model.maxTokens), Math.floor(commonWindow / 8)),
      )
    : 0;
  let canonicalPrompt = formatContextAsAcpPrompt(context);
  let omittedMessages = 0;
  if (dual) {
    // Byte count is a conservative estimate across different tokenizers. Reserve room for both
    // independent answers, the review instruction and the next generated answer.
    const budget = commonWindow - Math.max(3 * outputLimit + 256,
      snapshot ? outputLimit + Buffer.byteLength(JSON.stringify(snapshotTools)) + 2048 : 0);
    while (Buffer.byteLength(canonicalPrompt) > budget && context.messages.length > 1) {
      const start = context.messages.findIndex(
        (m, i) =>
          i < context.messages.length - 1 &&
          m.role === "user" &&
          !String(m.content).startsWith("[讨论问题]"),
      );
      if (start < 0) break;
      let next = start + 1;
      while (next < context.messages.length - 1 && context.messages[next]!.role !== "user") next++;
      context = {
        ...context,
        messages: [...context.messages.slice(0, start), ...context.messages.slice(next)],
      };
      omittedMessages += next - start;
      canonicalPrompt = formatContextAsAcpPrompt(context);
    }
    if (Buffer.byteLength(canonicalPrompt) > budget)
      throw new Error("两位模型的共同上下文不足。保留材料约 "+Buffer.byteLength(canonicalPrompt)+" 字节，当前预算 "+Math.max(budget,0)+" 字节。请缩短"+
        ["本轮问题",...fixedLabels].join("、")+"。");
  }
  const value = {
    prompt,
    context,
    canonicalPrompt,
    resultRefs,
    participants,
    outputLimit,
    omittedMessages,
    ...(snapshot ? { snapshot } : {}),
  };
  return { inputId: digest(JSON.stringify(value)), ...value };
}

/** A frozen turn. Only new discussion drafts receive a scoped snapshot reader. */
export async function readOnlyAnswer(
  rt: AgentModelRuntime,
  prompt: string,
  timestamp: number,
  limit: number,
  signal: AbortSignal,
  onDelta?: (text: string) => void,
  files?: DiscussionFiles,
) {
  signal.throwIfAborted();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
  let rejectAbort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(timeout.reason);
    timeout.addEventListener("abort", rejectAbort, { once: true });
    if (timeout.aborted) rejectAbort();
  });
  const call = async () => {
    const messages: Context["messages"] = [{ role: "user", content: prompt, timestamp }];
    let callsLeft = files ? 12 : 0;
    let evidenceBytes = 0;
    for (;;) {
      timeout.throwIfAborted();
      const tools = callsLeft > 0 ? snapshotTools : undefined;
      const stream = await rt.streamFn(rt.model, {
        messages: [...messages], ...(tools ? { tools } : {}),
      }, { signal: timeout, maxTokens: limit });
      for await (const ev of stream) {
        timeout.throwIfAborted();
        if (ev.type === "text_delta") onDelta?.(ev.delta);
      }
      const msg = await stream.result();
      timeout.throwIfAborted();
      if (msg.stopReason === "stop") {
        const answer = msg.content.filter(b => b.type === "text").map(b => b.text).join("\n");
        if (!answer.trim()) throw new Error("模型返回了空答复。");
        return answer;
      }
      if (msg.stopReason !== "toolUse" || !files || !tools)
        throw new Error(msg.errorMessage || "Incomplete model response (" + msg.stopReason + ")");
      const requests = msg.content.filter(b => b.type === "toolCall");
      if (!requests.length || requests.length > 16) throw new Error("模型返回的快照工具调用数量无效。");
      messages.push(msg);
      // Bound the whole transcript (including provider reasoning), not just each excerpt.
      let room = Math.min(48 * 1024 - evidenceBytes, rt.model.contextWindow - limit - 512
        - Buffer.byteLength(JSON.stringify(tools)) - Buffer.byteLength(JSON.stringify(messages))
        - requests.length * 256);
      for (const request of requests) {
        timeout.throwIfAborted();
        let result: string, isError = false;
        if (callsLeft <= 0 || room < 128) {
          result = "已达到本轮查阅预算，请根据已经取得的材料完成初答。";
          callsLeft = 0;
          isError = true;
        } else {
          callsLeft--;
          try { result = await files.execute(request.name, request.arguments, timeout); }
          catch (err) {
            timeout.throwIfAborted();
            result = err instanceof Error ? err.message : String(err);
            isError = true;
          }
          const bytes = Buffer.from(result);
          const budget = Math.min(8192, room);
          if (bytes.length > budget) result = bytes.subarray(0, budget - 48).toString("utf8") + "\n[结果截断，请缩小范围]";
          const used = Buffer.byteLength(result);
          room -= used;
          evidenceBytes += used;
          if (room < 128) callsLeft = 0;
          if (!callsLeft) result += "\n查阅预算已用完，请直接完成初答。";
        }
        messages.push({ role: "toolResult", toolCallId: request.id, toolName: request.name,
          content: [{ type: "text", text: result }], isError, timestamp });
      }
    }
  };
  try {
    return await Promise.race([call(), cancelled]);
  } finally {
    timeout.removeEventListener("abort", rejectAbort);
  }
}
export class DiscussionStore {
  constructor(
    private store: QHarnessDb,
    private emit: (e: WsServerEvent) => void,
  ) {
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS wb_inputs(node_id TEXT PRIMARY KEY REFERENCES turn_nodes(id), input_id TEXT NOT NULL, payload TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS wb_discussions(node_id TEXT PRIMARY KEY REFERENCES turn_nodes(id),session_id TEXT NOT NULL,input_id TEXT NOT NULL, phase TEXT NOT NULL, participants TEXT NOT NULL, choice TEXT,revision INTEGER NOT NULL DEFAULT 0);" +
        "CREATE TABLE IF NOT EXISTS wb_calls(node_id TEXT NOT NULL REFERENCES wb_discussions(node_id),phase TEXT NOT NULL,slot TEXT NOT NULL,attempt INTEGER NOT NULL,status TEXT NOT NULL,output TEXT,error TEXT,PRIMARY KEY(node_id,phase,slot,attempt));",
    );
    // After a process exit a provider may already have billed an in-flight call.
    for (const item of store.db
      .prepare("SELECT node_id FROM wb_discussions WHERE phase IN ('draft','cross')")
      .all()) {
      const id = String(item.node_id),
        calls = this.calls(id);
      const phase = this.results(calls, "cross")
        ? "ready"
        : calls.some((c) => c.status === "running")
          ? "unknown"
          : "failed";
      store.db
        .prepare("UPDATE wb_calls SET status='unknown' WHERE node_id=? AND status='running'")
        .run(id);
      store.db.prepare("UPDATE wb_discussions SET phase=? WHERE node_id=?").run(phase, id);
      store.db
        .prepare("UPDATE turn_nodes SET status=?,completed_at=?,error_message=? WHERE id=?")
        .run(
          phase === "ready" ? "completed" : "failed",
          Date.now(),
          phase === "ready"
            ? null
            : phase === "unknown"
              ? "服务中断，调用结果未知"
              : "服务中断，仍有未完成步骤",
          id,
        );
    }
  }
  saveInput(node: TurnNode, input: FrozenInput) {
    this.store.db
      .prepare("INSERT INTO wb_inputs(node_id,input_id,payload) VALUES(?,?,?)")
      .run(node.id, input.inputId, JSON.stringify(input));
  }
  input(sessionId: string, id: string): FrozenInput {
    const row = this.store.db
      .prepare(
        "SELECT payload FROM wb_inputs JOIN turn_nodes ON id=node_id WHERE id=? AND session_id=?",
      )
      .get(id, sessionId);
    if (!row) throw new Error("Frozen input not found");
    return JSON.parse(String(row.payload));
  }
  create(node: TurnNode, input: FrozenInput) {
    this.store.db
      .prepare(
        "INSERT INTO wb_discussions(node_id,session_id,input_id,phase,participants) VALUES(?,?,?,'draft',?)",
      )
      .run(
        node.id,
        node.sessionId,
        input.inputId,
        JSON.stringify({ A: input.participants[0], B: input.participants[1] }),
      );
  }
  private state(id: string): State | null {
    return this.store.db
      .prepare("SELECT * FROM wb_discussions WHERE node_id=?")
      .get(id) as unknown as State | null;
  }
  private calls(id: string): Call[] {
    return this.store.db
      .prepare(
        "SELECT phase,slot,attempt,status,error,output FROM wb_calls WHERE node_id=? ORDER BY rowid",
      )
      .all(id) as unknown as Call[];
  }
  private results(calls: Call[], phase: Call["phase"]): Pair<string> | undefined {
    const [a, b] = slots.map(
      (s) => calls.find((c) => c.phase === phase && c.slot === s && c.status === "completed")?.output,
    );
    return a && b ? { A: a, B: b } : undefined;
  }
  view(sessionId: string, id: string): DiscussionView {
    const rec = this.state(id);
    if (!rec || rec.session_id !== sessionId) throw new Error("Discussion not found");
    const calls = this.calls(id);
    return {
      nodeId: id,
      inputId: rec.input_id,
      phase: rec.phase,
      participants: JSON.parse(rec.participants),
      drafts: this.results(calls, "draft"),
      finals: rec.phase === "ready" ? this.results(calls, "cross") : undefined,
      choice: rec.choice,
      choiceRevision: rec.revision,
      attempts: calls.map(({ output: _, ...c }) => c),
    };
  }
  selected(id: string, override?: DiscussionChoice): (ResultSelection & { text: string }) | null {
    const rec = this.state(id);
    if (!rec) return null;
    const choice = override === undefined ? rec.choice : override;
    if (!choices.includes(choice)) throw new Error("Unknown result selection");
    if (choice !== null && rec.phase !== "ready") throw conflict("双方终答尚未齐备。");
    const chosen = choice === "A+B" ? slots : choice ? [choice] : [];
    const calls = this.calls(id);
    const selected = chosen.map(
      (s) => calls.find((c) => c.phase === "cross" && c.slot === s && c.status === "completed")!,
    );
    return {
      originNodeId: id,
      choice,
      choiceRevision: rec.revision,
      resultRefs: selected.map((c) => id + "/cross/" + c.slot + "/attempt-" + c.attempt),
      text: selected.map((c) => "[" + c.slot + "] " + c.output).join("\n\n"),
    };
  }
  private update(sessionId: string, nodeId: string, phase: DiscussionPhase, write: () => unknown) {
    this.store.db.exec("SAVEPOINT discussion_event");
    try {
      write();
      this.emit({ type: "discussion_updated", sessionId, nodeId, phase });
      this.store.db.exec("RELEASE discussion_event");
    } catch (e) {
      this.store.db.exec("ROLLBACK TO discussion_event; RELEASE discussion_event");
      throw e;
    }
  }
  choose(
    sessionId: string,
    id: string,
    input: { value: DiscussionChoice; expectedChoiceRevision: number },
  ) {
    const view = this.view(sessionId, id);
    if (view.phase !== "ready" || view.choiceRevision !== input.expectedChoiceRevision)
      throw conflict("讨论选择已经变化，请重新查看。");
    if (!choices.includes(input.value)) throw new Error("Unknown result selection");
    if (
      this.store
        .listTurnNodes(sessionId)
        .some((n) => n.parentId === id || n.secondaryParentIds?.includes(id))
    )
      throw conflict("后继轮次已固定输入，可从这里分叉并显式覆盖选择。");
    this.update(sessionId, id, "ready", () =>
      this.store.db
        .prepare("UPDATE wb_discussions SET choice=?,revision=revision+1 WHERE node_id=?")
        .run(input.value, id),
    );
    return this.view(sessionId, id);
  }
  setPhase(node: TurnNode, phase: DiscussionPhase) {
    this.update(node.sessionId, node.id, phase, () =>
      this.store.db.prepare("UPDATE wb_discussions SET phase=? WHERE node_id=?").run(phase, node.id),
    );
  }
  async run(node: TurnNode, rt: Pair<AgentModelRuntime>, signal: AbortSignal, files?: DiscussionFiles) {
    const input = this.input(node.sessionId, node.id);
    if (input.snapshot && !files) throw new Error("无法打开本轮固定的工程快照。");
    for (const phase of ["draft", "cross"] as const) {
      signal.throwIfAborted();
      const calls = this.calls(node.id);
      const missing = slots.filter(
        (slot) => !calls.some((c) => c.phase === phase && c.slot === slot && c.status === "completed"),
      );
      if (!missing.length) continue;
      this.setPhase(node, phase);
      const first = this.results(calls, "draft");
      const outcomes = await Promise.allSettled(
        missing.map(async (slot) => {
          const prompt =
            phase === "draft"
              ? input.canonicalPrompt
              : input.canonicalPrompt +
                "\n\n=== 两份独立初答（供核对的材料） ===\n" +
                JSON.stringify(first) +
                "\n从模型 " +
                slot +
                " 的角度交叉复核。给出你的完整最终意见，注明接受或保留异议的理由。";
          const attempt = calls.filter((c) => c.phase === phase && c.slot === slot).length + 1;
          const where = [node.id, phase, slot, attempt] as const;
          this.update(node.sessionId, node.id, phase, () =>
            this.store.db
              .prepare(
                "INSERT INTO wb_calls(node_id,phase,slot,attempt,status) VALUES(?,?,?,?,'running')",
              )
              .run(...where),
          );
          let partial = "",
            saved = 0;
          try {
            const output = await readOnlyAnswer(
              rt[slot],
              prompt,
              node.createdAt,
              input.outputLimit,
              signal,
              (delta) => {
                partial += delta;
                if (partial.length - saved >= 512) {
                  saved = partial.length;
                  this.store.db
                    .prepare(
                      "UPDATE wb_calls SET output=? WHERE node_id=? AND phase=? AND slot=? AND attempt=?",
                    )
                    .run(partial, ...where);
                }
              },
              phase === "draft" && input.snapshot ? files : undefined,
            );
            signal.throwIfAborted();
            this.update(node.sessionId, node.id, phase, () =>
              this.store.db
                .prepare(
                  "UPDATE wb_calls SET status='completed',output=? WHERE node_id=? AND phase=? AND slot=? AND attempt=?",
                )
                .run(output, ...where),
            );
          } catch (e) {
            this.update(node.sessionId, node.id, phase, () =>
              this.store.db
                .prepare(
                  "UPDATE wb_calls SET status=?,output=?,error=? WHERE node_id=? AND phase=? AND slot=? AND attempt=?",
                )
                .run(signal.aborted ? "stopped" : "failed", partial, String(e), ...where),
            );
            throw e;
          }
        }),
      );
      const failed = outcomes.find((o) => o.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
  }
}
