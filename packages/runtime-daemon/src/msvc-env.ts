import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const STRIPPED_SECRET_ENV_KEYS = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AZURE_OPENAI_API_KEY",
];

const VSWHERE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe",
  "C:\\Program Files\\Microsoft Visual Studio\\Installer\\vswhere.exe",
];

/**
 * Merges environment maps case-insensitively on Windows so PATH/Path collisions
 * do not leave stale PATH values active.
 */
export function mergeWindowsEnv(
  base: Record<string, string | undefined>,
  overrides: Record<string, string | undefined>,
): Record<string, string> {
  const result = new Map<string, { key: string; value: string }>();

  const put = (k: string, v: string | undefined) => {
    if (v === undefined) return;
    result.set(k.toLowerCase(), { key: k, value: v });
  };

  for (const [k, v] of Object.entries(base)) put(k, v);
  for (const [k, v] of Object.entries(overrides)) put(k, v);

  for (const secretKey of STRIPPED_SECRET_ENV_KEYS) {
    result.delete(secretKey.toLowerCase());
  }

  const out: Record<string, string> = {};
  for (const { key, value } of result.values()) {
    out[key] = value;
  }
  return out;
}

export class MsvcEnvLoader {
  private cachedMsvcEnv: Record<string, string> | null = null;
  private loadingPromise: Promise<Record<string, string> | null> | null = null;
  private cachedVsInstallPath: string | null = null;

  async findVsInstallPath(): Promise<string | null> {
    if (this.cachedVsInstallPath !== null) {
      return this.cachedVsInstallPath || null;
    }

    const vswhere = VSWHERE_CANDIDATES.find((p) => existsSync(p));
    if (!vswhere) {
      this.cachedVsInstallPath = "";
      return null;
    }

    try {
      const { stdout } = await execFileAsync(
        vswhere,
        ["-latest", "-products", "*", "-property", "installationPath"],
        { windowsHide: true, timeout: 10_000 },
      );
      const found = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      this.cachedVsInstallPath = found ?? "";
      return found ?? null;
    } catch {
      this.cachedVsInstallPath = "";
      return null;
    }
  }

  async getMsvcEnv(): Promise<Record<string, string> | null> {
    if (this.cachedMsvcEnv) return this.cachedMsvcEnv;
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = this.loadInternal().finally(() => {
      this.loadingPromise = null;
    });
    return this.loadingPromise;
  }

  private async loadInternal(): Promise<Record<string, string> | null> {
    if (process.platform !== "win32") return null;

    const installPath = await this.findVsInstallPath();
    if (!installPath) return null;

    const vcvarsPath = path.join(installPath, "VC", "Auxiliary", "Build", "vcvars64.bat");
    if (!existsSync(vcvarsPath)) return null;

    try {
      const { stdout } = await execFileAsync(
        "cmd.exe",
        ["/d", "/s", "/c", `"call "${vcvarsPath}" >nul 2>&1 && set"`],
        {
          windowsHide: true,
          windowsVerbatimArguments: true,
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
          env: mergeWindowsEnv(process.env, {}),
        },
      );

      const parsed: Record<string, string> = {};
      for (const rawLine of stdout.split(/\r?\n/)) {
        const eqIdx = rawLine.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = rawLine.slice(0, eqIdx);
        const value = rawLine.slice(eqIdx + 1);
        if (!key.startsWith("=")) {
          parsed[key] = value;
        }
      }

      if (Object.keys(parsed).length === 0) return null;
      this.cachedMsvcEnv = parsed;
      return parsed;
    } catch {
      return null;
    }
  }
}
