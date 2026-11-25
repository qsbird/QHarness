import {
  type Api,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
  type OpenAICompletionsCompat,
  createModels,
} from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import type { DeepSeekSettings } from "@qharness/shared";

export type QStreamFn = (
  model: Model<Api>,
  context: Context,
  options?: ModelsSimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

export const DEFAULT_DEEPSEEK_SETTINGS: DeepSeekSettings = {
  apiKey: "",
  baseUrl: "https://api.deepseek.com",
  modelId: "deepseek-flash",
  thinkingEnabled: true,
  maxSteps: 0,
};

const DEEPSEEK_COMPAT_PRESET: OpenAICompletionsCompat = {
  supportsStore: false,
  maxTokensField: "max_tokens",
  requiresReasoningContentOnAssistantMessages: true,
  thinkingFormat: "deepseek",
  supportsStrictMode: true,
};

export const KNOWN_DEEPSEEK_MODELS: Array<{
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}> = [
  {
    id: "deepseek-flash",
    name: "DeepSeek V4.1 Flash",
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 64_000,
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 64_000,
  },
  {
    id: "deepseek-chat",
    name: "DeepSeek Chat",
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 8_192,
  },
  {
    id: "deepseek-reasoner",
    name: "DeepSeek Reasoner",
    reasoning: true,
    contextWindow: 128_000,
    maxTokens: 32_768,
  },
];

export function createDeepSeekRuntime(settings: DeepSeekSettings): {
  model: Model<"openai-completions">;
  streamFn: QStreamFn;
  completeText: (prompt: string, signal?: AbortSignal) => Promise<string>;
} {
  const models = createModels();
  const baseProvider = deepseekProvider();
  models.setProvider(baseProvider);

  const catalogModel = models.getModel("deepseek", settings.modelId) as
    | Model<"openai-completions">
    | undefined;
  const fallbackCatalog = models.getModel("deepseek", "deepseek-flash") as
    | Model<"openai-completions">
    | undefined;
  const knownPreset = KNOWN_DEEPSEEK_MODELS.find((m) => m.id === settings.modelId);

  const cleanBaseUrl = (settings.baseUrl || "https://api.deepseek.com").replace(/\/+$/, "");

  const model: Model<"openai-completions"> = {
    ...(fallbackCatalog ?? {
      id: settings.modelId,
      name: settings.modelId,
      api: "openai-completions",
      provider: "deepseek",
      baseUrl: cleanBaseUrl,
      reasoning: settings.thinkingEnabled,
      input: ["text"],
      cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 16_384,
    }),
    ...(catalogModel ? structuredClone(catalogModel) : {}),
    id: settings.modelId,
    name: catalogModel?.name ?? knownPreset?.name ?? settings.modelId,
    api: "openai-completions",
    provider: "deepseek",
    baseUrl: cleanBaseUrl,
    reasoning:
      settings.thinkingEnabled &&
      (catalogModel?.reasoning ?? knownPreset?.reasoning ?? true),
    contextWindow: catalogModel?.contextWindow ?? knownPreset?.contextWindow ?? 128_000,
    maxTokens: catalogModel?.maxTokens ?? knownPreset?.maxTokens ?? 16_384,
    compat: {
      ...(catalogModel?.compat ?? {}),
      ...DEEPSEEK_COMPAT_PRESET,
    },
  };

  const apiKey = settings.apiKey || process.env.DEEPSEEK_API_KEY || "";

  const streamFn: QStreamFn = (reqModel, context, options) => {
    return models.streamSimple(reqModel, context, {
      ...options,
      apiKey: options?.apiKey ?? apiKey,
      reasoning:
        options?.reasoning ??
        (settings.thinkingEnabled && reqModel.reasoning ? "high" : undefined),
    });
  };

  const completeText = async (prompt: string, signal?: AbortSignal): Promise<string> => {
    const stream = models.streamSimple(
      model,
      {
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      },
      {
        apiKey,
        reasoning: settings.thinkingEnabled && model.reasoning ? "low" : undefined,
        signal,
      },
    );
    const msg = await stream.result();
    if (msg.stopReason === "error" || msg.stopReason === "aborted") {
      throw new Error(msg.errorMessage || `Model call stopped with reason: ${msg.stopReason}`);
    }
    return msg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  };

  return { model, streamFn, completeText };
}
