import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import type { QHarnessDb } from "./db.js";

/**
 * Persistent SQLite-backed CredentialStore for OAuth subscription tokens (e.g., openai-codex).
 * Serializes mutations per providerId so concurrent refreshes never collide on rotated refresh tokens.
 */
export class SqliteCredentialStore implements CredentialStore {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly db: QHarnessDb) {}

  private enqueue<T>(providerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(providerId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.catch(() => undefined);
    this.queues.set(providerId, tail);
    void tail.then(() => {
      if (this.queues.get(providerId) === tail) {
        this.queues.delete(providerId);
      }
    });
    return next;
  }

  async read(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const raw = this.db.getOAuthCredential(providerId);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as Credential;
    } catch {
      return undefined;
    }
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const rows = this.db.listOAuthCredentials();
    const out: CredentialInfo[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.credentialJson) as Partial<Credential>;
        if (parsed.type === "oauth" || parsed.type === "api_key") {
          out.push({ providerId: row.providerId, type: parsed.type });
        }
      } catch {
        // skip corrupted row
      }
    }
    return out;
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(providerId, async () => {
      options?.signal?.throwIfAborted();
      const current = await this.read(providerId, options);
      const next = await fn(current);
      if (next !== undefined) {
        this.db.setOAuthCredential(providerId, JSON.stringify(next));
      }
      return next;
    });
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.enqueue(providerId, async () => {
      options?.signal?.throwIfAborted();
      this.db.deleteOAuthCredential(providerId);
    });
  }
}
