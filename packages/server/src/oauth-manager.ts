import { spawnSync } from "node:child_process";
import {
  type AuthInteraction,
  type CredentialStore,
  createModels,
} from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import {
  DEFAULT_CODEX_CLIENT_VERSION,
  DEFAULT_CODEX_MODEL_ID,
  fetchLiveCodexModels,
  getCodexCatalogModels,
  getCodexLegacyModels,
} from "@qharness/agent-core";
import type {
  CliToolAvailability,
  CodexModelListResponse,
  OAuthLoginProgress,
  OAuthProviderId,
  OAuthProviderStatus,
} from "@qharness/shared";
import { uuidv7 } from "./db.js";

const CODEX_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

export interface OAuthManagerOptions {
  fetchImpl?: typeof fetch;
  codexClientVersion?: string;
}

interface CodexModelsCacheEntry {
  accountId?: string;
  expiresAt: number;
  data: CodexModelListResponse;
}

interface ActiveOAuthFlow {
  abortController: AbortController;
  progress: OAuthLoginProgress;
  manualResolve?: (input: string) => void;
}

export function detectCliTools(): CliToolAvailability[] {
  const names: Array<CliToolAvailability["name"]> = ["agy", "codex", "gemini"];
  const locator = process.platform === "win32" ? "where.exe" : "which";

  return names.map((name) => {
    try {
      const res = spawnSync(locator, [name], {
        encoding: "utf8",
        timeout: 2000,
        windowsHide: true,
      });
      if (res.status === 0 && res.stdout.trim()) {
        const lines = res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const preferred =
          lines.find((l) => /\.(exe|cmd)$/i.test(l)) ?? lines[0];
        return {
          name,
          installed: Boolean(preferred),
          ...(preferred ? { resolvedPath: preferred } : {}),
        };
      }
    } catch {
      // ignore missing locator or timeout
    }
    return { name, installed: false };
  });
}

export class OAuthManager {
  private readonly activeFlows = new Map<OAuthProviderId, ActiveOAuthFlow>();
  private codexModelsCache?: CodexModelsCacheEntry;
  private resolvedCodexClientVersion?: string;

  constructor(
    private readonly credentials: CredentialStore,
    private readonly options?: OAuthManagerOptions,
  ) {}

  private buildModels() {
    const models = createModels({ credentials: this.credentials });
    models.setProvider(openaiCodexProvider());
    return models;
  }

  private resolveCodexClientVersion(): string {
    if (this.options?.codexClientVersion?.trim()) {
      return this.options.codexClientVersion.trim();
    }
    if (this.resolvedCodexClientVersion) {
      return this.resolvedCodexClientVersion;
    }
    try {
      const res = spawnSync("codex", ["--version"], {
        encoding: "utf8",
        timeout: 1500,
        windowsHide: true,
      });
      const text = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
      const match = /\b(\d+\.\d+\.\d+)\b/.exec(text);
      if (match?.[1]) {
        this.resolvedCodexClientVersion = match[1];
        return match[1];
      }
    } catch {
      // ignore missing local codex CLI
    }
    this.resolvedCodexClientVersion = DEFAULT_CODEX_CLIENT_VERSION;
    return this.resolvedCodexClientVersion;
  }

  private sanitizeWarning(err: unknown, secrets: Array<string | undefined>): string {
    let msg = err instanceof Error ? err.message : String(err);
    for (const secret of secrets) {
      if (secret && secret.length > 0) {
        msg = msg.split(secret).join("[REDACTED]");
      }
    }
    msg = msg.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, "[REDACTED_JWT]");
    return msg || "Live Codex model list unavailable";
  }

  async listCodexModels(options?: { refresh?: boolean }): Promise<CodexModelListResponse> {
    const catalogModels = getCodexCatalogModels();
    const legacyModels = getCodexLegacyModels();
    const cred = await this.credentials.read("openai-codex");
    const connected = Boolean(
      cred && cred.type === "oauth" && typeof cred.access === "string" && cred.access.length > 0,
    );
    const rec = cred as Record<string, unknown> | undefined;
    const accountId = typeof rec?.accountId === "string" ? rec.accountId : undefined;
    const rawAccess = typeof rec?.access === "string" ? rec.access : undefined;
    const rawRefresh = typeof rec?.refresh === "string" ? rec.refresh : undefined;

    if (!connected) {
      this.codexModelsCache = undefined;
      return {
        models: catalogModels,
        legacyModels,
        defaultModelId: catalogModels[0]?.id ?? DEFAULT_CODEX_MODEL_ID,
        source: "catalog",
        fetchedAt: Date.now(),
      };
    }

    const now = Date.now();
    if (
      !options?.refresh &&
      this.codexModelsCache &&
      this.codexModelsCache.expiresAt > now &&
      this.codexModelsCache.accountId === accountId
    ) {
      return this.codexModelsCache.data;
    }

    let resolvedAccessToken: string | undefined;
    try {
      const models = this.buildModels();
      const authResult = await models.getAuth("openai-codex");
      resolvedAccessToken = authResult?.auth.apiKey;
      if (!resolvedAccessToken) {
        throw new Error("Codex OAuth credential has no active access token");
      }

      const refreshedCred = await this.credentials.read("openai-codex");
      const refreshedRec = refreshedCred as Record<string, unknown> | undefined;
      const refreshedAccountId =
        typeof refreshedRec?.accountId === "string" ? refreshedRec.accountId : accountId;

      const liveModels = await fetchLiveCodexModels({
        accessToken: resolvedAccessToken,
        accountId: refreshedAccountId,
        clientVersion: this.resolveCodexClientVersion(),
        fetchImpl: this.options?.fetchImpl,
      });

      const liveIds = new Set(liveModels.map((m) => m.id));
      const filteredLegacy = legacyModels.filter((m) => !liveIds.has(m.id));
      const defaultModelId = liveModels.some((m) => m.id === DEFAULT_CODEX_MODEL_ID)
        ? DEFAULT_CODEX_MODEL_ID
        : liveModels[0]?.id ?? DEFAULT_CODEX_MODEL_ID;

      const response: CodexModelListResponse = {
        models: liveModels,
        legacyModels: filteredLegacy,
        defaultModelId,
        source: "live",
        fetchedAt: Date.now(),
      };
      this.codexModelsCache = {
        accountId: refreshedAccountId,
        expiresAt: Date.now() + CODEX_MODELS_CACHE_TTL_MS,
        data: response,
      };
      return response;
    } catch (err) {
      const warning = this.sanitizeWarning(err, [resolvedAccessToken, rawAccess, rawRefresh]);
      return {
        models: catalogModels,
        legacyModels,
        defaultModelId: catalogModels[0]?.id ?? DEFAULT_CODEX_MODEL_ID,
        source: "catalog",
        fetchedAt: Date.now(),
        warning,
      };
    }
  }

  async getStatus(providerId: OAuthProviderId): Promise<OAuthProviderStatus> {
    const cred = await this.credentials.read(providerId);
    const active = this.activeFlows.get(providerId);
    const connected = Boolean(
      cred && cred.type === "oauth" && typeof cred.access === "string" && cred.access.length > 0,
    );
    const rec = cred as Record<string, unknown> | undefined;
    return {
      providerId,
      connected,
      accountId: typeof rec?.accountId === "string" ? rec.accountId : undefined,
      expiresAt: typeof rec?.expires === "number" ? rec.expires : undefined,
      ...(active ? { activeLogin: { ...active.progress } } : {}),
    };
  }

  async listStatuses(): Promise<OAuthProviderStatus[]> {
    return [await this.getStatus("openai-codex")];
  }

  async startLogin(
    providerId: OAuthProviderId,
    method: "browser" | "device_code",
  ): Promise<OAuthProviderStatus> {
    const prior = this.activeFlows.get(providerId);
    if (prior) {
      prior.abortController.abort();
      this.activeFlows.delete(providerId);
    }

    const abortController = new AbortController();
    const loginId = uuidv7();
    const flow: ActiveOAuthFlow = {
      abortController,
      progress: {
        loginId,
        method,
        status: "starting",
      },
    };
    this.activeFlows.set(providerId, flow);

    let settledReady = false;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = () => {
        if (!settledReady) {
          settledReady = true;
          resolve();
        }
      };
    });

    const interaction: AuthInteraction = {
      signal: abortController.signal,
      prompt: async (p) => {
        if (p.type === "select") {
          return method;
        }
        if (p.type === "manual_code") {
          flow.progress.needsManualCode = true;
          resolveReady();
          return await new Promise<string>((resolve, reject) => {
            const onAbort = () => reject(new Error("OAuth manual prompt cancelled"));
            if (p.signal?.aborted || abortController.signal.aborted) {
              onAbort();
              return;
            }
            p.signal?.addEventListener("abort", onAbort, { once: true });
            abortController.signal.addEventListener("abort", onAbort, { once: true });
            flow.manualResolve = (input: string) => {
              p.signal?.removeEventListener("abort", onAbort);
              abortController.signal.removeEventListener("abort", onAbort);
              resolve(input);
            };
          });
        }
        throw new Error(`Unsupported auth prompt type: ${p.type}`);
      },
      notify: (ev) => {
        if (ev.type === "auth_url") {
          flow.progress.status = "waiting_auth";
          flow.progress.authUrl = ev.url;
          flow.progress.instructions = ev.instructions;
          flow.progress.needsManualCode = true;
          resolveReady();
        } else if (ev.type === "device_code") {
          flow.progress.status = "waiting_auth";
          flow.progress.userCode = ev.userCode;
          flow.progress.verificationUri = ev.verificationUri;
          resolveReady();
        } else if (ev.type === "info" || ev.type === "progress") {
          flow.progress.instructions = ev.message;
        }
      },
    };

    const models = this.buildModels();
    void models
      .login(providerId, "oauth", interaction, { agentName: "QHarness" })
      .then(() => {
        if (providerId === "openai-codex") {
          this.codexModelsCache = undefined;
        }
        if (this.activeFlows.get(providerId)?.progress.loginId === loginId) {
          flow.progress.status = "completed";
          flow.progress.needsManualCode = false;
        }
        resolveReady();
      })
      .catch((err) => {
        if (this.activeFlows.get(providerId)?.progress.loginId === loginId) {
          const cancelled = abortController.signal.aborted;
          flow.progress.status = cancelled ? "cancelled" : "failed";
          flow.progress.error = err instanceof Error ? err.message : String(err);
          flow.progress.needsManualCode = false;
        }
        resolveReady();
      });

    await Promise.race([
      readyPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 4000)),
    ]);

    return this.getStatus(providerId);
  }

  submitManualCode(providerId: OAuthProviderId, input: string): boolean {
    const flow = this.activeFlows.get(providerId);
    if (!flow?.manualResolve || !input.trim()) return false;
    const fn = flow.manualResolve;
    flow.manualResolve = undefined;
    fn(input.trim());
    return true;
  }

  cancelLogin(providerId: OAuthProviderId): boolean {
    const flow = this.activeFlows.get(providerId);
    if (!flow) return false;
    flow.abortController.abort();
    flow.progress.status = "cancelled";
    flow.progress.needsManualCode = false;
    this.activeFlows.delete(providerId);
    return true;
  }

  async logout(providerId: OAuthProviderId): Promise<OAuthProviderStatus> {
    this.cancelLogin(providerId);
    if (providerId === "openai-codex") {
      this.codexModelsCache = undefined;
    }
    const models = this.buildModels();
    await models.logout(providerId);
    return this.getStatus(providerId);
  }
}
