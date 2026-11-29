import {
  type Api,
  type Context,
  type CredentialStore,
  type Model,
  type ModelsSimpleStreamOptions,
  type Provider,
  type ProviderStreams,
  createModels,
  createProvider,
  envApiKeyAuth,
} from "@earendil-works/pi-ai";
import {
  stream as openaiCompletionsStream,
  streamSimple as openaiCompletionsStreamSimple,
} from "@earendil-works/pi-ai/api/openai-completions";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { CODEX_REASONING_EFFORTS, isCodexReasoningEffort, type AgentProfile, type CodexModelOption, type CodexReasoningEffort, type DeepSeekSettings } from "@qharness/shared";
import { type QStreamFn, createDeepSeekRuntime } from "./deepseek.js";

export const DEFAULT_CODEX_MODEL_ID = "gpt-6.2-sol";
export const DEFAULT_CODEX_CLIENT_VERSION = "0.162.1";

export const CODEX_PRESET_MODELS = [
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
] as const;

const CODEX_VARIANT_ORDER = ["sol", "astra", "terra", "luna"] as const;

function parseCodexVersionRank(id: string): { major: number; minor: number; variantRank: number } {
  const m = /^gpt-(\d+)(?:\.(\d+))?(?:-([a-z0-9-]+))?/i.exec(id.trim());
  const major = m?.[1] ? Number(m[1]) : 0;
  const minor = m?.[2] ? Number(m[2]) : 0;
  const suffix = m?.[3]?.toLowerCase() ?? "";
  const idx = CODEX_VARIANT_ORDER.findIndex((v) => suffix === v || suffix.startsWith(`${v}-`));
  return {
    major: Number.isFinite(major) ? major : 0,
    minor: Number.isFinite(minor) ? minor : 0,
    variantRank: idx >= 0 ? idx : 99,
  };
}

export function getCodexCatalogModels(): CodexModelOption[] {
  const seen = new Set<string>();
  const items: CodexModelOption[] = [];
  for (const model of openaiCodexProvider().getModels()) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    items.push({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      reasoningEfforts: model.reasoning
        ? CODEX_REASONING_EFFORTS.filter(effort => !model.thinkingLevelMap || model.thinkingLevelMap[effort] === effort)
        : [],
      source: "catalog",
    });
  }
  return items.sort((a, b) => {
    const ra = parseCodexVersionRank(a.id);
    const rb = parseCodexVersionRank(b.id);
    if (ra.major !== rb.major) return rb.major - ra.major;
    if (ra.minor !== rb.minor) return rb.minor - ra.minor;
    if (ra.variantRank !== rb.variantRank) return ra.variantRank - rb.variantRank;
    return a.id.localeCompare(b.id);
  });
}

export function getCodexCatalogModelIds(): string[] {
  return getCodexCatalogModels().map((m) => m.id);
}

const LEGACY_CODEX_MODELS: ReadonlyArray<Omit<CodexModelOption, "source">> = [
  { id: "gpt-5.4", name: "GPT-5.4", contextWindow: 272_000, maxTokens: 128_000, reasoning: true },
  { id: "gpt-5.4-mini", name: "GPT-5.4 Mini", contextWindow: 272_000, maxTokens: 128_000, reasoning: true },
  { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", contextWindow: 272_000, maxTokens: 128_000, reasoning: true },
  { id: "gpt-5.2-codex", name: "GPT-5.2 Codex", contextWindow: 272_000, maxTokens: 128_000, reasoning: true },
  { id: "gpt-5.1-codex-max", name: "GPT-5.1 Codex Max", contextWindow: 272_000, maxTokens: 128_000, reasoning: true },
  { id: "gpt-5.1-codex", name: "GPT-5.1 Codex", contextWindow: 272_000, maxTokens: 128_000, reasoning: true },
  { id: "gpt-5.1-codex-mini", name: "GPT-5.1 Codex Mini", contextWindow: 272_000, maxTokens: 128_000, reasoning: true },
];

export function getCodexLegacyModels(): CodexModelOption[] {
  const catalogIds = new Set(getCodexCatalogModels().map((m) => m.id));
  return LEGACY_CODEX_MODELS.filter((m) => !catalogIds.has(m.id)).map((m) => ({
    ...m,
    source: "legacy",
  }));
}

export function extractCodexAccountIdFromJwt(accessToken: string): string | undefined {
  try {
    const parts = accessToken.split(".");
    if (parts.length !== 3 || !parts[1]) return undefined;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const authClaim = payload["https://api.openai.com/auth"];
    if (!authClaim || typeof authClaim !== "object") return undefined;
    const accountId = (authClaim as Record<string, unknown>).chatgpt_account_id;
    return typeof accountId === "string" && accountId.trim().length > 0
      ? accountId.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function parseLiveCodexModelsPayload(
  payload: unknown,
  catalogLookup?: Map<string, CodexModelOption>,
): CodexModelOption[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  const rawList = Array.isArray(record.models)
    ? record.models
    : Array.isArray(record.data)
      ? record.data
      : null;
  if (!rawList) return [];

  const lookup =
    catalogLookup ?? new Map(getCodexCatalogModels().map((item) => [item.id, item]));
  const seen = new Set<string>();
  const parsed: Array<{ option: CodexModelOption; hidden: boolean }> = [];

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const rawId =
      typeof entry.slug === "string"
        ? entry.slug
        : typeof entry.id === "string"
          ? entry.id
          : "";
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const catalogMatch = lookup.get(id);
    const rawName =
      typeof entry.display_name === "string" && entry.display_name.trim()
        ? entry.display_name.trim()
        : typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim()
          : catalogMatch?.name ?? id;
    const contextWindow =
      positiveFiniteNumber(entry.context_window) ??
      positiveFiniteNumber(entry.max_context_window) ??
      catalogMatch?.contextWindow;
    const maxTokens =
      positiveFiniteNumber(entry.max_output_tokens) ??
      positiveFiniteNumber(entry.max_tokens) ??
      catalogMatch?.maxTokens;
    const advertisedEfforts = entry.supported_reasoning_levels;
    const reasoningEfforts = Array.isArray(advertisedEfforts)
      ? CODEX_REASONING_EFFORTS.filter(effort => advertisedEfforts.some((level: unknown) =>
          level === effort || (level && typeof level === "object" && "effort" in level && level.effort === effort),
        ))
      : catalogMatch?.reasoningEfforts;
    const reasoning = Array.isArray(entry.supported_reasoning_levels)
      ? entry.supported_reasoning_levels.length > 0
      : typeof entry.reasoning === "boolean"
        ? entry.reasoning
        : catalogMatch?.reasoning;
    const description =
      typeof entry.description === "string" && entry.description.trim()
        ? entry.description.trim()
        : undefined;
    const hidden =
      typeof entry.visibility === "string" && entry.visibility.trim().toLowerCase() === "hide";

    const option: CodexModelOption = {
      id,
      name: rawName,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      ...(description !== undefined ? { description } : {}),
      source: "live",
    };
    parsed.push({ option, hidden });
  }

  const visible = parsed.filter((item) => !item.hidden);
  const chosen = visible.length > 0 ? visible : parsed;
  return chosen.map((item) => item.option);
}

export interface FetchLiveCodexModelsOptions {
  accessToken: string;
  accountId?: string;
  baseUrl?: string;
  clientVersion?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function fetchLiveCodexModels(
  options: FetchLiveCodexModelsOptions,
): Promise<CodexModelOption[]> {
  if (options.signal?.aborted) {
    throw new Error("Codex models request aborted");
  }

  const cleanBaseUrl = (options.baseUrl || "https://chatgpt.com/backend-api")
    .trim()
    .replace(/\/+$/, "");
  const clientVersion = options.clientVersion?.trim() || DEFAULT_CODEX_CLIENT_VERSION;
  const endpoint = `${cleanBaseUrl}/codex/models?client_version=${encodeURIComponent(clientVersion)}`;
  const resolvedAccountId =
    options.accountId?.trim() || extractCodexAccountIdFromJwt(options.accessToken);
  const timeoutMs = options.timeoutMs ?? 8000;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.accessToken}`,
    Accept: "application/json",
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    "User-Agent": `codex_cli_rs/${clientVersion}`,
  };
  if (resolvedAccountId) {
    headers["chatgpt-account-id"] = resolvedAccountId;
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          controller.abort();
        }, timeoutMs)
      : undefined;

  try {
    const fetcher = options.fetchImpl ?? fetch;
    const response = await fetcher(endpoint, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Codex models endpoint returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as unknown;
    const models = parseLiveCodexModelsPayload(payload);
    if (models.length === 0) {
      throw new Error("Codex models endpoint returned an empty model list");
    }
    return models;
  } catch (err) {
    if (options.signal?.aborted) {
      throw new Error("Codex models request aborted");
    }
    if (controller.signal.aborted) {
      throw new Error(`Codex models request timed out after ${timeoutMs}ms`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    const sanitized = options.accessToken
      ? msg.split(options.accessToken).join("[REDACTED]")
      : msg;
    throw new Error(sanitized || "Failed to fetch live Codex models");
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

export interface AgentModelRuntime {
  reasoningEffort?: CodexReasoningEffort;
  model: Model<Api>;
  streamFn: QStreamFn;
  completeText: (prompt: string, signal?: AbortSignal) => Promise<string>;
}

function makeCompleteText(
  model: Model<Api>,
  streamFn: QStreamFn,
): (prompt: string, signal?: AbortSignal) => Promise<string> {
  return async (prompt: string, signal?: AbortSignal): Promise<string> => {
    const context: Context = {
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    };
    const stream = await streamFn(model, context, { signal });
    const msg = await stream.result();
    if (msg.stopReason === "error" || msg.stopReason === "aborted") {
      throw new Error(msg.errorMessage || `Model call stopped with reason: ${msg.stopReason}`);
    }
    return msg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  };
}

interface CatalogAdapterSpec {
  providerId: string;
  api: "openai-responses" | "anthropic-messages" | "google-generative-ai";
  defaultBaseUrl: string;
  envApiKeys: string[];
  createProvider: () => Provider;
}

const CATALOG_PROVIDERS: Record<"openai" | "anthropic" | "google", CatalogAdapterSpec> = {
  openai: {
    providerId: "openai",
    api: "openai-responses",
    defaultBaseUrl: "https://api.openai.com/v1",
    envApiKeys: ["OPENAI_API_KEY"],
    createProvider: () => openaiProvider(),
  },
  anthropic: {
    providerId: "anthropic",
    api: "anthropic-messages",
    defaultBaseUrl: "https://api.anthropic.com",
    envApiKeys: ["ANTHROPIC_API_KEY"],
    createProvider: () => anthropicProvider(),
  },
  google: {
    providerId: "google",
    api: "google-generative-ai",
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    envApiKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    createProvider: () => googleProvider(),
  },
};

function firstEnvValue(keys: string[]): string {
  for (const key of keys) {
    const val = process.env[key];
    if (val && val.trim().length > 0) return val.trim();
  }
  return "";
}

export function createAgentRuntime(
  profile: AgentProfile,
  fallbackDeepSeek?: DeepSeekSettings,
  credentials?: CredentialStore,
): AgentModelRuntime {
  if (profile.provider === "agy-acp") {
    throw new Error(
      `Agent "${profile.name}" uses provider="agy-acp" and must run via runAcpAgentTurn instead of createAgentRuntime.`,
    );
  }

  if (profile.provider === "deepseek") {
    return createDeepSeekRuntime({
      apiKey: profile.apiKey || fallbackDeepSeek?.apiKey || process.env.DEEPSEEK_API_KEY || "",
      baseUrl: profile.baseUrl || fallbackDeepSeek?.baseUrl || "https://api.deepseek.com",
      modelId: profile.modelId || fallbackDeepSeek?.modelId || "deepseek-flash",
      thinkingEnabled: profile.thinkingEnabled,
      maxSteps: profile.maxSteps ?? 0,
    });
  }

  const cleanBaseUrl = profile.baseUrl.trim().replace(/\/+$/, "");

  if (profile.provider === "openai-codex") {
    const models = createModels({ credentials });
    models.setProvider(openaiCodexProvider());

    const catalogModel = models.getModel("openai-codex", profile.modelId);
    const templateModel =
      catalogModel ??
      models.getModel("openai-codex", "gpt-5.6-sol") ??
      models.getModels("openai-codex")[0];
    const resolvedBaseUrl = cleanBaseUrl || catalogModel?.baseUrl || "https://chatgpt.com/backend-api";

    const model: Model<"openai-codex-responses"> = {
      ...(templateModel
        ? (structuredClone(templateModel) as Model<"openai-codex-responses">)
        : {
            id: profile.modelId,
            name: profile.modelId,
            api: "openai-codex-responses" as const,
            provider: "openai-codex",
            baseUrl: resolvedBaseUrl,
            reasoning: true,
            input: ["text" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 272_000,
            maxTokens: 128_000,
          }),
      id: profile.modelId,
      name: catalogModel?.name ?? profile.modelId,
      api: "openai-codex-responses",
      provider: "openai-codex",
      baseUrl: resolvedBaseUrl,
      reasoning: profile.thinkingEnabled && (catalogModel?.reasoning ?? true),
    };

    const explicitAgentKey = profile.apiKey.trim() || undefined;
    const reasoningEffort = isCodexReasoningEffort(profile.reasoningEffort) && model.reasoning
      ? profile.reasoningEffort
      : undefined;
    const streamFn: QStreamFn = (reqModel, context, options?: ModelsSimpleStreamOptions) => {
      // Only forward apiKey when explicitly supplied so pi-ai falls back to CredentialStore OAuth auto-refresh
      const overrideKey = options?.apiKey || explicitAgentKey;
      const callOptions: ModelsSimpleStreamOptions = {
        ...options,
        reasoning:
          options?.reasoning ?? (reqModel.reasoning ? reasoningEffort ?? "high" : undefined),
      };
      if (overrideKey !== undefined) {
        callOptions.apiKey = overrideKey;
      } else {
        delete callOptions.apiKey;
      }
      return models.streamSimple(reqModel, context, callOptions);
    };

    return {
      model,
      reasoningEffort,
      streamFn,
      completeText: makeCompleteText(model, streamFn),
    };
  }

  if (profile.provider === "openai-compatible") {
    const effectiveBaseUrl = cleanBaseUrl || "https://api.openai.com/v1";
    const apiKey = profile.apiKey || process.env.OPENAI_API_KEY || "";
    const model: Model<"openai-completions"> = {
      id: profile.modelId,
      name: profile.modelId,
      api: "openai-completions",
      provider: "openai-compatible",
      baseUrl: effectiveBaseUrl,
      reasoning: profile.thinkingEnabled,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 16_384,
      compat: {
        supportsStore: false,
        maxTokensField: "max_tokens",
        supportsStrictMode: false,
      },
    };

    const models = createModels();
    models.setProvider(
      createProvider<"openai-completions">({
        id: "openai-compatible",
        name: "OpenAI Compatible",
        baseUrl: effectiveBaseUrl,
        auth: { apiKey: envApiKeyAuth("OpenAI Compatible API key", ["OPENAI_API_KEY"]) },
        models: [model],
        api: {
          stream: openaiCompletionsStream as unknown as ProviderStreams["stream"],
          streamSimple: openaiCompletionsStreamSimple as unknown as ProviderStreams["streamSimple"],
        },
      }),
    );

    const streamFn: QStreamFn = (reqModel, context, options?: ModelsSimpleStreamOptions) =>
      models.streamSimple(reqModel, context, {
        ...options,
        apiKey: options?.apiKey ?? apiKey,
        reasoning: options?.reasoning ?? (profile.thinkingEnabled ? "medium" : undefined),
      });

    return {
      model,
      streamFn,
      completeText: makeCompleteText(model, streamFn),
    };
  }

  const spec = CATALOG_PROVIDERS[profile.provider];
  const models = createModels();
  const baseProvider = spec.createProvider();
  models.setProvider(baseProvider);

  const catalogModel = models.getModel(spec.providerId, profile.modelId);
  const templateModel = catalogModel ?? models.getModels(spec.providerId)[0];
  const resolvedBaseUrl = cleanBaseUrl || catalogModel?.baseUrl || spec.defaultBaseUrl;
  const apiKey = profile.apiKey || firstEnvValue(spec.envApiKeys);

  const model: Model<Api> = {
    ...(templateModel ? structuredClone(templateModel) : {}),
    id: profile.modelId,
    name: catalogModel?.name ?? profile.modelId,
    api: catalogModel?.api ?? spec.api,
    provider: spec.providerId,
    baseUrl: resolvedBaseUrl,
    reasoning: profile.thinkingEnabled && (catalogModel?.reasoning ?? true),
    input: catalogModel?.input ?? ["text"],
    cost: catalogModel?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: catalogModel?.contextWindow ?? 128_000,
    maxTokens: catalogModel?.maxTokens ?? 16_384,
  };

  const streamFn: QStreamFn = (reqModel, context, options?: ModelsSimpleStreamOptions) =>
    models.streamSimple(reqModel, context, {
      ...options,
      apiKey: options?.apiKey ?? apiKey,
      reasoning:
        options?.reasoning ?? (profile.thinkingEnabled && reqModel.reasoning ? "high" : undefined),
    });

  return {
    model,
    streamFn,
    completeText: makeCompleteText(model, streamFn),
  };
}
