import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  FileChangeStat,
  FileDiffEntry,
  FileTreeEntry,
  GrepMatch,
  HygieneWarning,
  PostExecAudit,
  ReadFileResult,
  RepoPrescanResult,
  RuntimeDriver,
  ScratchArtifact,
  ShellExecRequest,
  ShellExecResult,
  WriteOrEditResult,
  ZonePolicy,
  ZoneRule,
} from "@qharness/shared";
import {
  PathEscapeError,
  ZoneResolver,
  normalizeRelPath,
  prescanCppRepo,
} from "@qharness/zone-engine";
import { auditPostExec, detectWorkspaceHygieneWarnings } from "./hygiene.js";
import { MsvcEnvLoader, mergeWindowsEnv } from "./msvc-env.js";
import { ShadowGitEngine } from "./shadow-git.js";

const MAX_TOOL_OUTPUT_BYTES = 32 * 1024;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 1024 * 1024;

export class ZoneAccessError extends Error {
  readonly zone: string;
  readonly ruleReason: string;

  constructor(relPath: string, zone: string, ruleReason: string, hint?: string) {
    super(
      `Access denied for "${relPath}" (zone=${zone}: ${ruleReason})${hint ? `. ${hint}` : ""}`,
    );
    this.name = "ZoneAccessError";
    this.zone = zone;
    this.ruleReason = ruleReason;
  }
}

export function getDefaultQHarnessDataDir(): string {
  if (process.env.QHARNESS_DATA_DIR) {
    return path.resolve(process.env.QHARNESS_DATA_DIR);
  }
  const base =
    process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? ".", "AppData", "Local");
  if (process.platform === "win32" && /[\\/]#!sandbox\.\{[a-f0-9-]+\}(?:[\\/]|$)/i.test(base)) {
    // Keep a source checkout's data in its writable workspace across Codex sandbox sessions.
    const checkout = fileURLToPath(new URL("../../../", import.meta.url));
    if (existsSync(path.join(checkout, "packages", "runtime-daemon", "package.json"))) {
      return path.join(checkout, ".qharness-data");
    }
  }
  return path.join(base, "QHarness", "data");
}

export function computeProjectHash(rootPath: string): string {
  const norm = path.resolve(rootPath).toLowerCase();
  return createHash("sha1").update(norm).digest("hex").slice(0, 12);
}

export interface LocalWindowsRuntimeOptions {
  dataDir?: string;
  sharedShadowGitDir?: string;
  workspaceDir?: string;
  sourceRoot?:string;
}

export class LocalWindowsRuntime implements RuntimeDriver {
  readonly sourceRoot:string;
  readonly driverType = "local-windows" as const;
  readonly rootPath: string;
  readonly realRootPath: string;
  readonly projectDataDir: string;
  readonly scratchDir: string;
  readonly scratchTmpDir: string;
  readonly scratchBuildDir: string;
  readonly scratchArtifactsDir: string;
  readonly scratchLogsDir: string;
  readonly shadowGit: ShadowGitEngine;
  private readonly msvcLoader: MsvcEnvLoader;

  constructor(rootPath: string, options?: LocalWindowsRuntimeOptions) {
    this.rootPath = path.resolve(rootPath);
    if (!existsSync(this.rootPath)) {
      throw new Error(`Project root path does not exist: ${this.rootPath}`);
    }
    this.realRootPath = realpathSync(this.rootPath);
    this.sourceRoot=options?.sourceRoot??this.realRootPath;
    const dataDir = options?.dataDir ? path.resolve(options.dataDir) : getDefaultQHarnessDataDir();
    const projectHash = computeProjectHash(this.realRootPath);
    this.projectDataDir = options?.workspaceDir ?? path.join(dataDir, "projects", projectHash);
    this.scratchDir = path.join(this.projectDataDir, "scratch");
    this.scratchTmpDir = path.join(this.scratchDir, "tmp");
    this.scratchBuildDir = path.join(this.scratchDir, "build");
    this.scratchArtifactsDir = path.join(this.scratchDir, "artifacts");
    this.scratchLogsDir = path.join(this.scratchDir, "logs");

    for (const dir of [
      this.projectDataDir,
      this.scratchDir,
      this.scratchTmpDir,
      this.scratchBuildDir,
      this.scratchArtifactsDir,
      this.scratchLogsDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    this.shadowGit = new ShadowGitEngine(this.realRootPath, options?.sharedShadowGitDir ?? path.join(this.projectDataDir, "shadow.git"),
      options?.workspaceDir ? path.join(options.workspaceDir, "index") : undefined, dataDir);
    this.msvcLoader = new MsvcEnvLoader();
  }

  private resolveSafePath(rawRelPath: string): { relPath: string; absPath: string } {
    const relPath = normalizeRelPath(rawRelPath);
    if (relPath === ".") {
      return { relPath: ".", absPath: this.realRootPath };
    }
    const candidate = path.resolve(this.realRootPath, relPath);
    if (!this.isInsideRoot(candidate)) {
      throw new PathEscapeError(rawRelPath);
    }

    // Verify symlink/junction safety against the nearest existing ancestor
    let probe = candidate;
    while (!existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      if (!this.isInsideRoot(realProbe)) {
        throw new PathEscapeError(rawRelPath);
      }
    }

    return { relPath, absPath: candidate };
  }

  private isInsideRoot(absTarget: string): boolean {
    const rootLower = this.realRootPath.toLowerCase();
    const targetLower = absTarget.toLowerCase();
    return targetLower === rootLower || targetLower.startsWith(rootLower + path.sep);
  }

  private resolveScratchSafePath(baseDir: string, name: string): { safeName: string; absPath: string } {
    const clean = normalizeRelPath(name);
    if (clean === ".") {
      throw new PathEscapeError(name);
    }
    const absPath = path.resolve(baseDir, clean);
    const baseLower = path.resolve(baseDir).toLowerCase();
    if (!absPath.toLowerCase().startsWith(baseLower + path.sep)) {
      throw new PathEscapeError(name);
    }
    return { safeName: clean, absPath };
  }

  async inspectRepo(): Promise<RepoPrescanResult> {
    return prescanCppRepo(this.realRootPath);
  }

  async listTree(
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
    includeHidden = false,
  ): Promise<FileTreeEntry[]> {
    const resolver = new ZoneResolver(policy, branchOverrides);

    const buildDir = (absDir: string, relDir: string, depth: number): FileTreeEntry[] => {
      if (depth > 8) return [];
      let dirents;
      try {
        dirents = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return [];
      }

      const dirs: FileTreeEntry[] = [];
      const files: FileTreeEntry[] = [];

      for (const entry of dirents) {
        if (entry.name === ".git") continue;
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        const absPath = path.join(absDir, entry.name);
        const isDir = entry.isDirectory();
        const res = resolver.resolve(relPath, isDir);
        if (!includeHidden && res.zone === "hidden") continue;

        if (isDir) {
          dirs.push({
            name: entry.name,
            path: relPath,
            kind: "dir",
            zone: res.zone,
            reason: res.reason,
            matchedPattern: res.matchedRule?.pattern,
            children: buildDir(absPath, relPath, depth + 1),
          });
        } else if (entry.isFile()) {
          files.push({
            name: entry.name,
            path: relPath,
            kind: "file",
            zone: res.zone,
            reason: res.reason,
            matchedPattern: res.matchedRule?.pattern,
          });
        }
      }

      dirs.sort((a, b) => a.name.localeCompare(b.name));
      files.sort((a, b) => a.name.localeCompare(b.name));
      return [...dirs, ...files];
    };

    return buildDir(this.realRootPath, "", 0);
  }

  async listFlatFiles(
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
    prefix?: string,
  ): Promise<string[]> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    const normPrefix = prefix ? normalizeRelPath(prefix) : null;
    const out: string[] = [];

    const walk = (absDir: string, relDir: string) => {
      let dirents;
      try {
        dirents = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of dirents) {
        if (entry.name === ".git") continue;
        const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (resolver.resolve(relPath, true).zone === "hidden") continue;
          walk(path.join(absDir, entry.name), relPath);
        } else if (entry.isFile()) {
          const res = resolver.resolve(relPath, false);
          if (res.zone === "hidden" || res.zone === "scratch") continue;
          if (normPrefix && normPrefix !== "." && !relPath.startsWith(normPrefix)) continue;
          out.push(relPath);
        }
      }
    };

    walk(this.realRootPath, "");
    return out.sort();
  }

  async grepFiles(
    pattern: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
    subpath?: string,
  ): Promise<GrepMatch[]> {
    const files = await this.listFlatFiles(policy, branchOverrides, subpath);
    const regex = new RegExp(pattern, "i");
    const matches: GrepMatch[] = [];

    for (const relPath of files) {
      if (matches.length >= MAX_GREP_MATCHES) break;
      const absPath = path.join(this.realRootPath, relPath);
      try {
        const st = statSync(absPath);
        if (!st.isFile() || st.size > MAX_GREP_FILE_BYTES) continue;
        const buf = readFileSync(absPath);
        if (buf.includes(0)) continue; // Skip binary files
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          if (regex.test(lines[idx]!)) {
            matches.push({ path: relPath, line: idx + 1, text: lines[idx]!.slice(0, 300) });
            if (matches.length >= MAX_GREP_MATCHES) break;
          }
        }
      } catch {
        continue;
      }
    }
    return matches;
  }

  async readFile(
    rawRelPath: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
    range?: { startLine?: number; endLine?: number },
  ): Promise<ReadFileResult> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    const { relPath, absPath } = this.resolveSafePath(rawRelPath);
    const res = resolver.resolve(relPath, false);
    if (res.zone === "hidden") {
      throw new ZoneAccessError(relPath, res.zone, res.reason);
    }
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`File not found: ${relPath}`);
    }
    const buf = readFileSync(absPath);
    const blobHash = ShadowGitEngine.computeBlobHash(buf);
    const lines = buf.toString("utf8").split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.max(1, range?.startLine ?? 1);
    const endLine = Math.min(totalLines, range?.endLine ?? Math.min(totalLines, startLine + 799));
    const slice = lines.slice(startLine - 1, endLine).join("\n");
    return {
      path: relPath,
      content: slice,
      blobHash,
      totalLines,
      startLine,
      endLine,
    };
  }

  async writeFile(
    rawRelPath: string,
    content: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<WriteOrEditResult> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    const { relPath, absPath } = this.resolveSafePath(rawRelPath);
    const res = resolver.resolve(relPath, false);
    if (res.zone === "readonly" || res.zone === "hidden") {
      throw new ZoneAccessError(
        relPath,
        res.zone,
        res.reason,
        "If writing notes or design docs, use write_scratch_artifact instead.",
      );
    }
    mkdirSync(path.dirname(absPath), { recursive: true });
    const buf = Buffer.from(content, "utf8");
    writeFileSync(absPath, buf);
    return {
      path: relPath,
      blobHash: ShadowGitEngine.computeBlobHash(buf),
    };
  }

  async editFile(
    rawRelPath: string,
    oldText: string,
    newText: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<WriteOrEditResult> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    const { relPath, absPath } = this.resolveSafePath(rawRelPath);
    const res = resolver.resolve(relPath, false);
    if (res.zone === "readonly" || res.zone === "hidden") {
      throw new ZoneAccessError(relPath, res.zone, res.reason);
    }
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`File not found: ${relPath}`);
    }
    const existing = readFileSync(absPath, "utf8");
    const firstIdx = existing.indexOf(oldText);
    if (firstIdx === -1) {
      throw new Error(`Target text not found in ${relPath}`);
    }
    if (existing.indexOf(oldText, firstIdx + 1) !== -1) {
      throw new Error(`Target text matched multiple places in ${relPath}; provide more context.`);
    }
    const updated = existing.slice(0, firstIdx) + newText + existing.slice(firstIdx + oldText.length);
    const buf = Buffer.from(updated, "utf8");
    writeFileSync(absPath, buf);
    return {
      path: relPath,
      blobHash: ShadowGitEngine.computeBlobHash(buf),
    };
  }

  async deleteFile(
    rawRelPath: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<void> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    const { relPath, absPath } = this.resolveSafePath(rawRelPath);
    const res = resolver.resolve(relPath, false);
    if (res.zone === "readonly" || res.zone === "hidden") {
      throw new ZoneAccessError(relPath, res.zone, res.reason);
    }
    if (!existsSync(absPath)) {
      throw new Error(`File not found: ${relPath}`);
    }
    rmSync(absPath, { force: true });
  }

  async readBlobHash(rawRelPath: string): Promise<string | null> {
    try {
      const { absPath } = this.resolveSafePath(rawRelPath);
      if (!existsSync(absPath) || !statSync(absPath).isFile()) return null;
      return ShadowGitEngine.computeBlobHash(readFileSync(absPath));
    } catch {
      return null;
    }
  }

  async writeScratchArtifact(name: string, content: string): Promise<ScratchArtifact> {
    const { safeName, absPath } = this.resolveScratchSafePath(this.scratchArtifactsDir, name);
    mkdirSync(path.dirname(absPath), { recursive: true });
    const buf = Buffer.from(content, "utf8");
    writeFileSync(absPath, buf);
    const st = statSync(absPath);
    return {
      name: safeName,
      kind: "artifact",
      sizeBytes: st.size,
      updatedAt: st.mtimeMs,
    };
  }

  async readScratchArtifact(name: string): Promise<{ name: string; content: string }> {
    const safeFromArtifacts = (() => {
      const candidate = this.resolveScratchSafePath(this.scratchArtifactsDir, name);
      if (existsSync(candidate.absPath)) return candidate;
      const logCandidate = this.resolveScratchSafePath(this.scratchLogsDir, name);
      if (existsSync(logCandidate.absPath)) return logCandidate;
      return candidate;
    })();
    if (!existsSync(safeFromArtifacts.absPath)) {
      throw new Error(`Scratch artifact not found: ${name}`);
    }
    return {
      name: safeFromArtifacts.safeName,
      content: readFileSync(safeFromArtifacts.absPath, "utf8"),
    };
  }

  async listScratchArtifacts(): Promise<ScratchArtifact[]> {
    const out: ScratchArtifact[] = [];
    const scan = (baseDir: string, kind: ScratchArtifact["kind"], relPrefix = "") => {
      if (!existsSync(baseDir)) return;
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const abs = path.join(baseDir, entry.name);
        if (entry.isDirectory()) {
          scan(abs, kind, rel);
        } else if (entry.isFile()) {
          const st = statSync(abs);
          out.push({ name: rel, kind, sizeBytes: st.size, updatedAt: st.mtimeMs });
        }
      }
    };
    scan(this.scratchArtifactsDir, "artifact");
    scan(this.scratchLogsDir, "log");
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async promoteArtifact(
    artifactName: string,
    targetRelPath: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<WriteOrEditResult> {
    const { content } = await this.readScratchArtifact(artifactName);
    return this.writeFile(targetRelPath, content, policy, branchOverrides);
  }

  async moveWorkspaceFileToScratch(rawRelPath: string): Promise<ScratchArtifact> {
    const { relPath, absPath } = this.resolveSafePath(rawRelPath);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`File not found in workspace: ${relPath}`);
    }
    const { safeName, absPath: destPath } = this.resolveScratchSafePath(
      this.scratchArtifactsDir,
      relPath,
    );
    mkdirSync(path.dirname(destPath), { recursive: true });
    copyFileSync(absPath, destPath);
    rmSync(absPath, { force: true });
    const st = statSync(destPath);
    return {
      name: safeName,
      kind: "artifact",
      sizeBytes: st.size,
      updatedAt: st.mtimeMs,
    };
  }

  async execShell(
    req: ShellExecRequest,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<ShellExecResult> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    const preTree = await this.shadowGit.capture(resolver);

    const { absPath: cwd } = req.cwd ? this.resolveSafePath(req.cwd) : { absPath: this.realRootPath };

    let baseEnv: Record<string, string | undefined> = process.env;
    if (req.useMsvcEnv) {
      const msvcEnv = await this.msvcLoader.getMsvcEnv();
      if (msvcEnv) baseEnv = msvcEnv;
    }

    const env = mergeWindowsEnv(baseEnv, {
      ...(req.env ?? {}),
      TEMP: this.scratchTmpDir,
      TMP: this.scratchTmpDir,
      QHARNESS_SCRATCH_DIR: this.scratchDir,
      QHARNESS_SCRATCH_BUILD: this.scratchBuildDir,
      QHARNESS_SCRATCH_ARTIFACTS: this.scratchArtifactsDir,
    });

    const timeoutMs = req.timeoutMs ?? 120_000;
    let timedOut = false;
    let aborted = false;

    const { exitCode, stdoutBuf, stderrBuf } = await new Promise<{
      exitCode: number;
      stdoutBuf: Buffer;
      stderrBuf: Buffer;
    }>((resolve, reject) => {
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", req.command],
        {
          cwd,
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => outChunks.push(d));
      child.stderr.on("data", (d: Buffer) => errChunks.push(d));

      const killTree = () => {
        if (!child.pid) return;
        if (process.platform === "win32") {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        killTree();
      };
      if (req.signal) {
        if (req.signal.aborted) {
          onAbort();
        } else {
          req.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      child.on("error", (err) => {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode: code ?? 1,
          stdoutBuf: Buffer.concat(outChunks),
          stderrBuf: Buffer.concat(errChunks),
        });
      });
    });

    let stdout = stdoutBuf.toString("utf8");
    let stderr = stderrBuf.toString("utf8");
    let spillLogPath: string | undefined;

    if (stdoutBuf.length + stderrBuf.length > MAX_TOOL_OUTPUT_BYTES) {
      const logName = `shell-${Date.now()}.log`;
      const absLog = path.join(this.scratchLogsDir, logName);
      writeFileSync(
        absLog,
        `COMMAND: ${req.command}\nEXIT: ${exitCode}\n\n=== STDOUT ===\n${stdout}\n\n=== STDERR ===\n${stderr}\n`,
        "utf8",
      );
      spillLogPath = logName;
      stdout = truncateMiddle(stdout, 12_000);
      stderr = truncateMiddle(stderr, 8_000);
    }

    const audit = await auditPostExec(preTree, this.shadowGit, resolver);

    return {
      exitCode,
      stdout,
      stderr,
      timedOut,
      aborted,
      spillLogPath,
      audit,
    };
  }

  async snapshotCapture(policy: ZonePolicy, branchOverrides?: ZoneRule[]): Promise<string> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    return this.shadowGit.capture(resolver);
  }

  async snapshotFiles(fromTree: string, toTree: string): Promise<FileChangeStat[]> {
    return this.shadowGit.diffFiles(fromTree, toTree);
  }

  async snapshotDiff(fromTree: string, toTree: string, paths?: string[]): Promise<FileDiffEntry[]> {
    return this.shadowGit.diff(fromTree, toTree, paths);
  }

  async snapshotRestore(
    targetTree: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<void> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    await this.shadowGit.restoreSelective(targetTree, resolver);
  }

  async auditWorkspaceChanges(
    preTreeHash: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<PostExecAudit> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    return auditPostExec(preTreeHash, this.shadowGit, resolver);
  }

  async hygieneCheck(
    preTree: string,
    postTree: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<HygieneWarning[]> {
    const resolver = new ZoneResolver(policy, branchOverrides);
    const changes = await this.shadowGit.diffFiles(preTree, postTree);
    const addedWorkspace = changes.filter((c) => c.status === "added").map((c) => c.path);
    return detectWorkspaceHygieneWarnings(addedWorkspace, resolver);
  }

  async getRealGitHead(): Promise<string | null> {
    return this.shadowGit.getRealGitHead(this.sourceRoot);
  }

  async promoteToRealGit(
    commitMessage: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
    onlyPaths?: string[],
  ): Promise<{ commitHash: string; committedPaths: string[] }> {
    if (!existsSync(path.join(this.realRootPath, ".git"))) {
      throw new Error("Target project is not a Git repository; cannot promote commit.");
    }
    const resolver = new ZoneResolver(policy, branchOverrides);

    const statusOut = await this.execRealGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const entries = statusOut.toString("utf8").split("\0").filter(Boolean);
    const candidatePaths: string[] = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const xy = entry.slice(0, 2);
      const rel = entry.slice(3).replaceAll("\\", "/");
      if (xy.includes("R") || xy.includes("C")) {
        // Skip extra NUL path for rename source
        i += 1;
      }
      if (rel && (!onlyPaths || onlyPaths.includes(rel)) && resolver.isCommitEligible(rel, false)) {
        candidatePaths.push(rel);
      }
    }

    if (candidatePaths.length === 0) {
      throw new Error("No workspace-zone changes found to commit.");
    }

    await this.execRealGit(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      stdin: candidatePaths.map(p=>":(literal)"+p).join("\0") + "\0",
    });

    await this.execRealGit(["commit", "--only", "-m", commitMessage, "--pathspec-from-file=-", "--pathspec-file-nul"],{
      stdin:candidatePaths.map(p=>":(literal)"+p).join("\0")+"\0",
    });
    const head = (await this.execRealGit(["rev-parse", "HEAD"])).toString("utf8").trim();
    return { commitHash: head, committedPaths: candidatePaths };
  }

  async assertRealIndexUntouched(paths: string[]) {
    const staged = await this.execRealGit(["diff","--cached","--name-only","--no-renames","-z"]);
    const blocked=staged.toString("utf8").split("\0").filter(p=>paths.includes(p));
    if(blocked.length)throw new Error("候选文件已有暂存修改："+blocked.join(", "));
  }

  private execRealGit(args: string[], options?: { stdin?: string }): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, {
        cwd: this.realRootPath,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.on("data", (d: Buffer) => err.push(d));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`git ${args.join(" ")} failed: ${Buffer.concat(err).toString("utf8")}`));
        } else {
          resolve(Buffer.concat(out));
        }
      });
      if (options?.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();
    });
  }
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n\n...[truncated; full log saved in scratch/logs]...\n\n${text.slice(-half)}`;
}
