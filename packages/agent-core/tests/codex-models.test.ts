import { describe, expect, it } from "vitest";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  CODEX_PRESET_MODELS,
  createAgentRuntime,
  DEFAULT_CODEX_MODEL_ID,
  extractCodexAccountIdFromJwt,
  fetchLiveCodexModels,
  getCodexCatalogModels,
  getCodexLegacyModels,
  parseLiveCodexModelsPayload,
} from "../src/index.js";

function makeFakeJwt(payloadObj: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("Codex subscription model catalog & live discovery", () => {
  it("exposes all 10 pi-ai catalog models sorted newest-first without duplicates", () => {
    const models = getCodexCatalogModels();
    const ids = models.map((m) => m.id);
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
    expect(ids[0]).toBe(DEFAULT_CODEX_MODEL_ID);
    expect(ids[0]).toBe("gpt-6.2-sol");
    expect(ids[1]).toBe("gpt-6.2-astra");
    expect(ids).toEqual([...CODEX_PRESET_MODELS]);
    expect(ids).toEqual(
      expect.arrayContaining([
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
      ]),
    );
    expect(models.every((m) => m.source === "catalog")).toBe(true);
  });

  it("provides legacy Codex slugs that do not overlap with catalog models", () => {
    const catalogIds = new Set(getCodexCatalogModels().map((m) => m.id));
    const legacy = getCodexLegacyModels();
    expect(legacy.map((m) => m.id)).toEqual(
      expect.arrayContaining(["gpt-5.4", "gpt-5.3-codex", "gpt-5.2-codex", "gpt-5.1-codex-max"]),
    );
    for (const item of legacy) {
      expect(item.source).toBe("legacy");
      expect(catalogIds.has(item.id)).toBe(false);
    }
  });

  it("parses live /backend-api/codex/models payloads, filters hidden items, deduplicates, and enriches catalog fields", () => {
    const parsed = parseLiveCodexModelsPayload({
      models: [
        {
          slug: "gpt-6.2-sol",
          display_name: "GPT-6.2 Sol (Live)",
          context_window: 500000,
          description: "Live flagship coding model",
          supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }],
          visibility: "list",
        },
        {
          slug: "gpt-6.2-sol",
          display_name: "Duplicate Should Drop",
          visibility: "list",
        },
        {
          slug: "gpt-6.1-terra",
          visibility: "list",
        },
        {
          slug: "internal-hidden-preview",
          display_name: "Hidden",
          visibility: "hide",
        },
      ],
    });

    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol (Live)",
      contextWindow: 500000,
      maxTokens: 128000,
      reasoning: true,
      reasoningEfforts: ["medium", "high"],
      description: "Live flagship coding model",
      source: "live",
    });
    expect(parsed[1]).toMatchObject({
      id: "gpt-6.1-terra",
      name: "GPT-6.1 Terra",
      contextWindow: 500000,
      maxTokens: 128000,
      reasoning: true,
      source: "live",
    });
  });

  it("sends the selected Codex effort in the Responses request", async () => {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("openai-codex", async () => ({
      type: "oauth",
      access: makeFakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }),
      refresh: "fixture",
      expires: Date.now() + 3600_000,
    }));
    for (const effort of ["low", "xhigh"] as const) {
      const rt = createAgentRuntime({
        id: "codex-test", name: "Codex test", provider: "openai-codex", enabled: true,
        modelId: "gpt-6.2-sol", baseUrl: "https://chatgpt.com/backend-api", thinkingEnabled: true,
        reasoningEffort: effort, roles: [], weight: 1, createdAt: 0,
        apiKey: "",
      }, undefined, credentials);
      let captured: unknown;
      const stream = await rt.streamFn(rt.model, {
        messages: [{ role: "user", content: "Short fixture prompt", timestamp: 0 }],
      }, {
        onPayload: payload => {
          captured = payload;
          throw new Error("Captured locally before sending");
        },
      });
      expect((await stream.result()).errorMessage).toContain("Captured locally before sending");
      expect(captured).toMatchObject({ input: expect.arrayContaining([
        { type: "configuration_update", reasoning: { effort } },
      ]) });
    }
  });

  it("fetches live Codex models with expected headers/query and sanitizes errors without leaking tokens", async () => {
    const jwt = makeFakeJwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_jwt_999" },
    });
    expect(extractCodexAccountIdFromJwt(jwt)).toBe("acct_jwt_999");

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          models: [
            { slug: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", context_window: 272000 },
            { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", context_window: 500000 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const models = await fetchLiveCodexModels({
      accessToken: jwt,
      clientVersion: "0.162.1",
      fetchImpl: mockFetch,
    });

    expect(capturedUrl).toBe(
      "https://chatgpt.com/backend-api/codex/models?client_version=0.162.1",
    );
    expect(capturedHeaders.Authorization).toBe(`Bearer ${jwt}`);
    expect(capturedHeaders["chatgpt-account-id"]).toBe("acct_jwt_999");
    expect(capturedHeaders.originator).toBe("codex_cli_rs");
    expect(capturedHeaders["OpenAI-Beta"]).toBe("responses=experimental");
    expect(models.map((m) => m.id)).toEqual(["gpt-6.2-astra", "gpt-6.2-sol"]);

    const secretToken = "super-secret-oauth-access-token";
    await expect(
      fetchLiveCodexModels({
        accessToken: secretToken,
        accountId: "acct_explicit",
        fetchImpl: async () => {
          throw new Error(`network failure while sending ${secretToken}`);
        },
      }),
    ).rejects.toThrow(/\[REDACTED\]/);
  });
});
