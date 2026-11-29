import {
  type Api,
  type AssistantMessage,
  type Context,
  type Message,
  type Model,
  type ToolResultMessage,
  type UserMessage,
  validateToolArguments,
} from "@earendil-works/pi-ai";
import type {
  HygieneWarning,
  ReadonlyViolation,
  TurnCapsule,
  TurnUsage,
} from "@qharness/shared";
import type { QStreamFn } from "./deepseek.js";
import type { QToolDefinition } from "./tools.js";

export interface LoopCallbacks {
  onRecorded?: (message: PersistedMessageDraft) => void;
  onStepStart?: (step: number, maxSteps: number) => void;
  onThinkingDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
  onToolStart?: (toolCallId: string, toolName: string, args: unknown) => void;
  onToolEnd?: (info: {
    toolCallId: string;
    toolName: string;
    isError: boolean;
    resultPreview: string;
    readonlyViolations?: ReadonlyViolation[];
    hygieneWarnings?: HygieneWarning[];
  }) => void;
  onReadonlyViolation?: (violations: ReadonlyViolation[]) => void;
  onHygieneWarning?: (warnings: HygieneWarning[]) => void;
}

export interface PersistedMessageDraft {
  role: "user" | "assistant" | "toolResult";
  payload: Message;
  fileHashes?: Record<string, string>;
}

export interface RunQAgentTurnOptions {
  model: Model<Api>;
  streamFn: QStreamFn;
  initialContext: Context;
  tools: QToolDefinition[];
  signal?: AbortSignal;
  maxSteps?: number;
  pullSteeringMessages?: () => string[];
  closeSteering?: () => void;
  callbacks?: LoopCallbacks;
}

export interface RunQAgentTurnResult {
  status: "completed" | "failed" | "aborted";
  errorMessage?: string;
  messages: PersistedMessageDraft[];
  usage: TurnUsage;
  capsule: TurnCapsule;
  readonlyViolations: ReadonlyViolation[];
  hygieneWarnings: HygieneWarning[];
}

export async function runQAgentTurn(options: RunQAgentTurnOptions): Promise<RunQAgentTurnResult> {
  // 0 means unlimited steps per turn
  const maxSteps =
    typeof options.maxSteps === "number" && Number.isFinite(options.maxSteps) && options.maxSteps > 0
      ? Math.floor(options.maxSteps)
      : 0;
  const toolMap = new Map(options.tools.map((t) => [t.declaration.name, t]));
  const declarations = options.tools.map((t) => t.declaration);

  // Separate inherited transcript from the current user message so we record ONLY this turn's new messages
  const workingMessages: Message[] = [...options.initialContext.messages];
  const recorded: PersistedMessageDraft[] = [];
  const record = (message:PersistedMessageDraft) => { recorded.push(message); options.callbacks?.onRecorded?.(message); };

  const lastInitial = workingMessages[workingMessages.length - 1];
  if (lastInitial && lastInitial.role === "user") {
    record({ role: "user", payload: lastInitial });
  }

  const usage: TurnUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };

  const touchedFilesSet = new Set<string>();
  const allReadonlyViolations: ReadonlyViolation[] = [];
  const allHygieneWarnings: HygieneWarning[] = [];
  let lastAssistantText = "";

  let status: RunQAgentTurnResult["status"] = "completed";
  let errorMessage: string | undefined;
  let reachedMaxSteps = false;

  const invokeAssistantStep = async (allowTools = true): Promise<AssistantMessage> => {
    const reqContext: Context = {
      systemPrompt: options.initialContext.systemPrompt,
      tools: allowTools ? declarations : [],
      messages: workingMessages,
    };

    const signal=options.signal;
    signal?.throwIfAborted();
    let rejectAborted:()=>void=()=>{};
    const cancelled=new Promise<never>((_,reject)=>{
      rejectAborted=()=>reject(signal?.reason);
      signal?.addEventListener("abort",rejectAborted,{once:true});
      if(signal?.aborted)rejectAborted();
    });
    const read=async()=>{
      const stream=await options.streamFn(options.model,reqContext,{signal});
      for await(const event of stream){
        signal?.throwIfAborted();
        if(event.type==="thinking_delta")options.callbacks?.onThinkingDelta?.(event.delta);
        if(event.type==="text_delta")options.callbacks?.onTextDelta?.(event.delta);
      }
      return stream.result();
    };
    let assistantMsg:AssistantMessage;
    try{assistantMsg=await Promise.race([read(),cancelled]);}
    finally{signal?.removeEventListener("abort",rejectAborted);}
    workingMessages.push(assistantMsg);
    record({ role: "assistant", payload: assistantMsg });

    usage.inputTokens += assistantMsg.usage?.input ?? 0;
    usage.outputTokens += assistantMsg.usage?.output ?? 0;
    usage.cacheReadTokens += assistantMsg.usage?.cacheRead ?? 0;
    usage.cacheWriteTokens += assistantMsg.usage?.cacheWrite ?? 0;
    usage.costUsd += assistantMsg.usage?.cost?.total ?? 0;

    const textParts = assistantMsg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);
    if (textParts.length > 0) {
      lastAssistantText = textParts.join("\n");
    }

    return assistantMsg;
  };

  const includeSteering = () => {
    const steering = options.pullSteeringMessages?.() ?? [];
    for (const steerText of steering) {
      const steerMsg: UserMessage = {
        role: "user",
        content: `[Steering]: ${steerText}`,
        timestamp: Date.now(),
      };
      workingMessages.push(steerMsg);
      record({ role: "user", payload: steerMsg });
    }
    return steering.length;
  };
  for (let step = 0; maxSteps === 0 || step < maxSteps; step++) {
    if (options.signal?.aborted) {
      status = "aborted";
      errorMessage = "Aborted by user";
      break;
    }
    options.callbacks?.onStepStart?.(step + 1, maxSteps);
    includeSteering();

    const assistantMsg = await invokeAssistantStep();

    if (assistantMsg.stopReason === "aborted" || options.signal?.aborted) {
      status = "aborted";
      errorMessage = assistantMsg.errorMessage || "Turn aborted";
      break;
    }

    if (assistantMsg.stopReason === "error") {
      status = "failed";
      errorMessage = assistantMsg.errorMessage || "Model returned error stopReason";
      break;
    }

    const toolCalls = assistantMsg.content.filter((b) => b.type === "toolCall");
    // A user can add a request while the model is writing its final answer.
    if (toolCalls.length === 0 && includeSteering() === 0) {
      options.closeSteering?.();
      break;
    }

    for (const tc of toolCalls) {
      if (options.signal?.aborted) {
        status = "aborted";
        errorMessage = "Aborted before tool execution";
        break;
      }

      options.callbacks?.onToolStart?.(tc.id, tc.name, tc.arguments);

      let toolOutputText = "";
      let isError = false;
      let details: ToolResultMessage["details"];
      let fileHashes: Record<string, string> | undefined;
      let stepViolations: ReadonlyViolation[] | undefined;
      let stepWarnings: HygieneWarning[] | undefined;

      try {
        const tool = toolMap.get(tc.name);
        if (!tool) {
          throw new Error(`Unknown tool: ${tc.name}`);
        }
        const validatedArgs = validateToolArguments(tool.declaration, tc) as Record<
          string,
          unknown
        >;
        const execRes = await tool.execute(validatedArgs, options.signal);
        toolOutputText = execRes.text;
        isError = execRes.isError;
        details = execRes.details;
        if (execRes.touchedPath) touchedFilesSet.add(execRes.touchedPath);
        if (execRes.fileHash) {
          fileHashes = { [execRes.fileHash.path]: execRes.fileHash.blobHash };
        }
        if (execRes.readonlyViolations?.length) {
          stepViolations = execRes.readonlyViolations;
          allReadonlyViolations.push(...execRes.readonlyViolations);
          options.callbacks?.onReadonlyViolation?.(execRes.readonlyViolations);
        }
        if (execRes.hygieneWarnings?.length) {
          stepWarnings = execRes.hygieneWarnings;
          allHygieneWarnings.push(...execRes.hygieneWarnings);
          options.callbacks?.onHygieneWarning?.(execRes.hygieneWarnings);
        }
      } catch (err) {
        isError = true;
        toolOutputText = `Tool error (${tc.name}): ${err instanceof Error ? err.message : String(err)}`;
      }

      const toolResultMsg: ToolResultMessage = {
        role: "toolResult",
        toolCallId: tc.id,
        toolName: tc.name,
        content: [{ type: "text", text: toolOutputText }],
        ...(details !== undefined ? { details } : {}),
        isError,
        timestamp: Date.now(),
      };

      workingMessages.push(toolResultMsg);
      record({
        role: "toolResult",
        payload: toolResultMsg,
        ...(fileHashes ? { fileHashes } : {}),
      });

      options.callbacks?.onToolEnd?.({
        toolCallId: tc.id,
        toolName: tc.name,
        isError,
        resultPreview: toolOutputText.slice(0, 600),
        readonlyViolations: stepViolations,
        hygieneWarnings: stepWarnings,
      });
    }

    if (status !== "completed") break;

    if (maxSteps > 0 && step === maxSteps - 1) {
      if (options.signal?.aborted) {
        status = "aborted";
        errorMessage = "Aborted by user";
        break;
      }

      options.closeSteering?.();
      includeSteering();
      const wrapUpNotice: UserMessage = {
        role: "user",
        content: `[System Notice]: Reached the configured maxSteps limit (${maxSteps}). Tools are disabled for this final response. Do NOT call any tools; briefly summarize what was completed, current status, and next steps.`,
        timestamp: Date.now(),
      };
      workingMessages.push(wrapUpNotice);
      record({ role: "user", payload: wrapUpNotice });

      options.callbacks?.onStepStart?.(step + 2, maxSteps);
      const wrapUpMsg = await invokeAssistantStep(false);
      if (wrapUpMsg.stopReason === "aborted" || options.signal?.aborted) {
        status = "aborted";
        errorMessage = wrapUpMsg.errorMessage || "Turn aborted";
        break;
      }
      if (wrapUpMsg.stopReason === "error") {
        status = "failed";
        errorMessage = wrapUpMsg.errorMessage || "Model returned error stopReason";
        break;
      }

      // Guard against models still emitting tool calls during wrap-up so no orphaned toolCall breaks later replay
      const strayToolCalls = wrapUpMsg.content.filter((b) => b.type === "toolCall");
      for (const strayTc of strayToolCalls) {
        const skippedResult: ToolResultMessage = {
          role: "toolResult",
          toolCallId: strayTc.id,
          toolName: strayTc.name,
          content: [{ type: "text", text: "Tool execution skipped: reached maxSteps limit." }],
          isError: true,
          timestamp: Date.now(),
        };
        workingMessages.push(skippedResult);
        record({ role: "toolResult", payload: skippedResult });
      }

      reachedMaxSteps = true;
    }
  }

  options.closeSteering?.();
  if (status === "completed" && !lastAssistantText.trim()) {
    status = "failed";
    errorMessage = "模型已结束本轮，但未返回文字答复。";
  }

  const userPromptRaw =
    lastInitial && lastInitial.role === "user" && typeof lastInitial.content === "string"
      ? lastInitial.content
      : "";

  const capsuleSummary = lastAssistantText
    ? lastAssistantText.slice(0, 500)
    : status === "completed"
      ? `Completed turn for: ${userPromptRaw.slice(0, 140)}`
      : `Turn ${status}: ${errorMessage ?? ""}`;

  const decisions: string[] = [];
  if (reachedMaxSteps) {
    decisions.push(`Reached configured maxSteps limit (${maxSteps}); wrapped up gracefully.`);
  }
  if (allReadonlyViolations.length > 0) {
    decisions.push(
      `Auto-restored ${allReadonlyViolations.length} readonly file violation(s): ${allReadonlyViolations.map((v) => v.path).join(", ")}`,
    );
  }
  if (touchedFilesSet.size > 0) {
    decisions.push(`Modified/created files: ${[...touchedFilesSet].join(", ")}`);
  }

  const capsule: TurnCapsule = {
    summary: capsuleSummary,
    decisions,
    touchedFiles: [...touchedFilesSet],
    estimatedTokens: Math.max(1, Math.ceil((capsuleSummary.length + decisions.join(" ").length) / 3.5)),
  };

  return {
    status,
    errorMessage,
    messages: recorded,
    usage,
    capsule,
    readonlyViolations: allReadonlyViolations,
    hygieneWarnings: allHygieneWarnings,
  };
}
