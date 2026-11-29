import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { link, rename, rm, lstat } from "node:fs/promises";
import path from "node:path";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import type { FileChangeStat, FileDiffEntry } from "@qharness/shared";
import type { ZoneResolver } from "@qharness/zone-engine";

const ARGUMENT_BUDGET = process.platform === "win32" ? 24_000 : 128 * 1024;
const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const SHADOW_GIT_CONFIG = `[core]
\tautocrlf = false
\tlongpaths = true
\tsymlinks = false
\tfsmonitor = false
\tuntrackedCache = true
\tquotepath = false
\tsplitIndex = false
[feature]
\tmanyFiles = true
[index]
\tversion = 4
\tthreads = true
`;

interface GitExecResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
}

export interface SnapshotEntry {
  path: string;
  hash: string;
  /** Null for symlinks and submodules. */
  size: number | null;
}

function splitNul(buf: Buffer): string[] {
  const text = buf.toString("utf8");
  if (!text) return [];
  const parts = text.split("\0");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.filter((p) => p.length > 0);
}

function literalPathspec(p: string): string {
  return `:(literal)${p}`;
}

export class ShadowGitEngine {
  private static readonly initializers = new Map<string,Promise<void>>();
  private readonly worktreeRoot: string;
  private readonly shadowGitDir: string;
  private initialized = false;
  private mutexTail: Promise<void> = Promise.resolve();

  constructor(worktreeRoot: string, shadowGitDir: string, private readonly indexFile = path.join(shadowGitDir,"index"), private readonly excludeDirectory?:string) {
    this.worktreeRoot = path.resolve(worktreeRoot);
    this.shadowGitDir = path.resolve(shadowGitDir);
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutexTail.then(fn, fn);
    this.mutexTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runGit(
    args: string[],
    options?: { stdin?: string | Buffer; indexFile?: string; withWorktree?: boolean; signal?: AbortSignal },
  ): Promise<GitExecResult> {
    const fullArgs =
      options?.withWorktree === false
        ? ["--git-dir", this.shadowGitDir, ...args]
        : ["--git-dir", this.shadowGitDir, "--work-tree", this.worktreeRoot, ...args];

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (options?.indexFile) {
      env.GIT_INDEX_FILE = options.indexFile;
    }

    return new Promise((resolve, reject) => {
      const child = spawn("git", fullArgs, {
        cwd: this.worktreeRoot,
        env,
        windowsHide: true,
        signal: options?.signal,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdinError: Error | undefined;
      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.stdin.on("error", (error) => { stdinError = error; });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0 && stdinError) {
          reject(stdinError);
          return;
        }
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });

      if (options?.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();
    });
  }

  private async runGitChecked(
    args: string[],
    options?: { stdin?: string | Buffer; indexFile?: string; withWorktree?: boolean },
  ): Promise<Buffer> {
    const res = await this.runGit(args, options);
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
    return res.stdout;
  }

  private async retryLooseObjectWrite<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        if (process.platform !== "win32" || attempt === 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    throw lastError;
  }

  private async resolveRealGitCommonObjects(): Promise<string | null> {
    const dotGit = path.join(this.worktreeRoot, ".git");
    if (!existsSync(dotGit)) return null;
    try {
      const st = statSync(dotGit);
      let gitDir = dotGit;
      if (st.isFile()) {
        const content = readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (!match?.[1]) return null;
        gitDir = path.resolve(this.worktreeRoot, match[1].trim());
      }
      const commonFile = path.join(gitDir, "commondir");
      const commonDir = existsSync(commonFile)
        ? path.resolve(gitDir, readFileSync(commonFile, "utf8").trim())
        : gitDir;
      const objectsDir = path.join(commonDir, "objects");
      return existsSync(objectsDir) ? objectsDir : null;
    } catch {
      return null;
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized && existsSync(path.join(this.shadowGitDir, "HEAD"))) return;
    const inProgress=ShadowGitEngine.initializers.get(this.shadowGitDir);
    if(inProgress)await inProgress;
    else {
      const init=this.initializeRepository();
      ShadowGitEngine.initializers.set(this.shadowGitDir,init);
      try { await init; } finally { ShadowGitEngine.initializers.delete(this.shadowGitDir); }
    }
    this.initialized=true;
  }

  private async initializeRepository():Promise<void> {
    mkdirSync(this.shadowGitDir, { recursive: true });
    const mainCfgPath = path.join(this.shadowGitDir, "config");
    if (!existsSync(path.join(this.shadowGitDir, "HEAD")) || !existsSync(mainCfgPath)) {
      await this.runGitChecked(["init"], { withWorktree: false });
    }

    const customCfgPath = path.join(this.shadowGitDir, "qharness.gitconfig");
    if(!existsSync(customCfgPath)||readFileSync(customCfgPath,"utf8")!==SHADOW_GIT_CONFIG)
      writeFileSync(customCfgPath, SHADOW_GIT_CONFIG, "utf8");
    const currentCfg = existsSync(mainCfgPath) ? readFileSync(mainCfgPath, "utf8") : "";
    if (!currentCfg.includes("qharness.gitconfig")) {
      const addition = `\n[include]\n\tpath = qharness.gitconfig\n`;
      writeFileSync(mainCfgPath, currentCfg + addition, "utf8");
    }

    const realObjects = await this.resolveRealGitCommonObjects();
    if (realObjects) {
      const infoDir = path.join(this.shadowGitDir, "objects", "info");
      mkdirSync(infoDir, { recursive: true });
      const alternatesPath = path.join(infoDir, "alternates");
      writeFileSync(alternatesPath, `${realObjects}\n`, "utf8");
    }
  }

  private async withTempIndex<T>(fn: (tempIndexPath: string) => Promise<T>, commitIndex = false): Promise<T> {
    const mainIndex = this.indexFile;
    const tempIndex = path.join(
      path.dirname(mainIndex),
      `index.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );

    if (existsSync(mainIndex)) {
      try {
        await link(mainIndex, tempIndex);
      } catch {
        writeFileSync(tempIndex, readFileSync(mainIndex));
      }
    }

    try {
      const value = await fn(tempIndex);
      if (commitIndex && existsSync(tempIndex)) {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await rename(tempIndex, mainIndex);
            break;
          } catch (err) {
            if (attempt === 2) throw err;
            await new Promise((r) => setTimeout(r, 20));
          }
        }
      }
      return value;
    } finally {
      if (existsSync(tempIndex)) {
        await rm(tempIndex, { force: true }).catch(() => undefined);
      }
    }
  }

  async capture(resolver: ZoneResolver): Promise<string> {
    return this.withLock(async () => {
      await this.ensureInitialized();

      return this.withTempIndex(async (indexFile) => {
        const hasIndex = existsSync(indexFile);
        const trackedSet = new Set<string>();
        const changedTracked: string[] = [];

        if (hasIndex) {
          const [trackedBuf, diffBuf] = await Promise.all([
            this.runGitChecked(["ls-files", "-z"], { indexFile }),
            this.runGitChecked(["diff-files", "--name-only", "-z"], { indexFile }),
          ]);
          for (const p of splitNul(trackedBuf)) trackedSet.add(p);
          for (const p of splitNul(diffBuf)) changedTracked.push(p);
        }

        const excludes: string[] = [];
        if (this.excludeDirectory) {
          const rel = path.relative(this.worktreeRoot,this.excludeDirectory).replaceAll("\\","/");
          if (rel && !rel.startsWith("../") && !path.isAbsolute(rel)) excludes.push("--exclude=/"+rel+"/");
        }
        const untrackedBuf = await this.runGitChecked(["ls-files", "--others", "-z", ...excludes], { indexFile });
        const untracked = splitNul(untrackedBuf);

        const toRemove: string[] = [];
        const toAdd: string[] = [];

        // Drop previously tracked paths that are now excluded by zone rules
        for (const p of trackedSet) {
          if (!resolver.isSnapshotTracked(p, false)) {
            toRemove.push(p);
          }
        }

        for (const p of changedTracked) {
          if (!resolver.isSnapshotTracked(p, false)) {
            if (!toRemove.includes(p)) toRemove.push(p);
            continue;
          }
          const abs = path.join(this.worktreeRoot, p);
          if (!existsSync(abs)) {
            toRemove.push(p);
          } else {
            toAdd.push(p);
          }
        }

        for (const p of untracked) {
          if (!resolver.isSnapshotTracked(p, false)) continue;
          const abs = path.join(this.worktreeRoot, p);
          try {
            const st = await lstat(abs);
            if (!st.isFile()) continue;
            toAdd.push(p);
          } catch {
            continue;
          }
        }

        if (toRemove.length > 0) {
          await this.runGitChecked(["update-index", "--force-remove", "-z", "--stdin"], {
            indexFile,
            stdin: toRemove.join("\0") + "\0",
          });
        }

        if (toAdd.length > 0) {
          await this.retryLooseObjectWrite(() =>
            this.runGitChecked(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], {
              indexFile,
              stdin: toAdd.join("\0") + "\0",
            }),
          );
        }

        const treeHash = existsSync(indexFile)
          ? (await this.retryLooseObjectWrite(() => this.runGitChecked(["write-tree"], { indexFile })))
              .toString("utf8")
              .trim()
          : EMPTY_TREE_HASH;

        // Pin snapshot tree so git gc cannot drop it
        await this.runGit(["update-ref", `refs/qharness/trees/${treeHash}`, treeHash], {
          withWorktree: false,
        });

        return treeHash;
      }, true);
    });
  }

  /** Read snapshot objects without checking out the inspected revision. */
  async trackedPaths(tree: string): Promise<string[]> {
    this.checkObjectId(tree);
    const output = await this.runGitChecked(["ls-tree", "-r", "--name-only", "-z", tree], {withWorktree:false});
    return splitNul(output);
  }

  /** Read the tree's object IDs and sizes without inflating files or walking the checkout. */
  async snapshotFileObjects(tree: string): Promise<SnapshotEntry[]> {
    this.checkObjectId(tree);
    const output = await this.runGitChecked(["ls-tree", "-r", "-l", "-z", tree], { withWorktree: false });
    const entries: SnapshotEntry[] = [];
    for (const record of splitNul(output)) {
      const match = /^(\d+) \w+ ([a-f0-9]{40}) +([\d-]+)\t([\s\S]+)$/.exec(record);
      if (!match) throw new Error("Invalid snapshot tree entry");
      entries.push({ path: match[4]!, hash: match[2]!, size: /^100(?:644|755)$/.test(match[1]!) ? Number(match[3]) : null });
    }
    return entries;
  }

  /** Search immutable Git blobs, with a literal pathspec whitelist or its exact complement. */
  async grepSnapshot(tree: string, query: string, allowed: string[], excluded: string[], signal: AbortSignal) {
    this.checkObjectId(tree);
    signal.throwIfAborted();
    if (!allowed.length) return [];
    const excludeLength = excluded.reduce((n, p) => n + p.length + 25, 0);
    const useExclusions = excludeLength < ARGUMENT_BUDGET && excluded.length < allowed.length;
    const groups = useExclusions ? [excluded.map(p => ":(top,exclude,literal)" + p)]
      : this.chunkPaths(allowed.map(literalPathspec));
    const matched: string[] = [];
    for (const specs of groups) {
      signal.throwIfAborted();
      // -l emits only filenames; --no-textconv prevents configured document converters from executing.
      const res = await this.runGit(["grep", "--threads=2", "--no-textconv", "--no-recurse-submodules", "-I", "-l", "-z", "-i", "-F", "-e", query, tree, "--", ...specs],
        { withWorktree: false, signal });
      if (res.exitCode === 1) continue;
      if (res.exitCode !== 0) throw new Error("无法检索固定工程快照：" + res.stderr.trim().slice(0, 240));
      for (const path of splitNul(res.stdout)) {
        if (!path.startsWith(tree + ":")) throw new Error("Unexpected Git search result");
        matched.push(path.slice(tree.length + 1));
      }
    }
    return matched;
  }

  /** Check size before inflation, then read immutable blobs in a single bounded batch. */
  async readSnapshotPage(hashes: string[], maxFileBytes: number, maxPageBytes: number) {
    const blobs = new Map<string, Buffer>();
    if (!hashes.length) return { blobs, consumed: 0 };
    hashes.forEach(hash => this.checkObjectId(hash));
    const sizes = (await this.runGitChecked(["cat-file", "--batch-check=%(objectsize)"], {
      stdin: hashes.join("\n") + "\n", withWorktree: false,
    })).toString().trim().split("\n");
    const selected = new Map<string, number>();
    let budget = maxPageBytes, consumed = 0;
    for (const [i, hash] of hashes.entries()) {
      const size = Number(sizes[i]);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("Snapshot blob metadata unavailable");
      if (!selected.has(hash) && size <= maxFileBytes) {
        if (size > budget) break;
        selected.set(hash, size);
        budget -= size;
      }
      consumed++;
    }
    if (selected.size) {
      const data = await this.runGitChecked(["cat-file", "--batch"], {
        stdin: Array.from(selected.keys()).join("\n") + "\n", withWorktree: false,
      });
      let pos = 0;
      for (const [hash, size] of selected) {
        const nl = data.indexOf(10, pos);
        if (nl < pos || data.toString("ascii", pos, nl) !== hash + " blob " + size || data[nl + size + 1] !== 10)
          throw new Error("Invalid snapshot blob batch");
        blobs.set(hash, data.subarray(nl + 1, nl + 1 + size));
        pos = nl + size + 2;
      }
    }
    return { blobs, consumed };
  }

  async blobAt(tree: string, relative: string): Promise<string | null> {
    this.checkObjectId(tree);
    await this.ensureInitialized();
    const output = await this.runGitChecked(["--literal-pathspecs", "ls-tree", "-z", tree, "--", relative], {withWorktree:false});
    const record = splitNul(output).find(entry => entry.slice(entry.indexOf("\t")+1) === relative);
    if (!record) return null;
    const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(record);
    if (!match) throw new Error("Snapshot entry is not a regular file: " + relative);
    return match[1]!;
  }

  private checkObjectId(hash: string): void {
    if (!/^[a-f0-9]{40}$/.test(hash)) throw new Error("Invalid snapshot object ID");
  }

  async readObject(hash: string): Promise<Buffer> {
    this.checkObjectId(hash);
    await this.ensureInitialized();
    return this.runGitChecked(["cat-file", "blob", hash], {withWorktree:false});
  }

  async storeBlob(bytes: Buffer): Promise<string> {
    await this.ensureInitialized();
    return (await this.runGitChecked(["hash-object", "-w", "--stdin"], {stdin:bytes, withWorktree:false})).toString().trim();
  }

  /** Derive and pin a tree without modifying the worktree or its active index. */
  async withBlobs(tree: string, files: Record<string,string|null>): Promise<string> {
    this.checkObjectId(tree);
    if (!Object.keys(files).length) return tree;
    return this.withLock(async () => {
      await this.ensureInitialized();
      return this.withTempIndex(async indexFile => {
        await this.runGitChecked(["read-tree", tree], {indexFile});
        const changes = Object.entries(files).map(([name,hash]) => {
          if (hash) this.checkObjectId(hash);
          if (!name || name.includes("\0")) throw new Error("Invalid snapshot filename");
          return (hash ? "100644 " + hash : "0 " + "0".repeat(40)) + "\t" + name + "\0";
        });
        await this.runGitChecked(["update-index", "-z", "--index-info"], {indexFile,stdin:changes.join("")});
        const result = (await this.runGitChecked(["write-tree"], {indexFile})).toString().trim();
        await this.runGitChecked(["update-ref", "refs/qharness/trees/" + result,result],{withWorktree:false});
        return result;
      });
    });
  }

  /** Three-way merge of source into target. Preserve target content on conflicting paths. */
  async mergeTrees(base: string,target: string,source: string,tmpDir: string): Promise<{tree:string;conflicts:string[]}> {
    for (const hash of [base,target,source]) this.checkObjectId(hash);
    if (base === target) return {tree:source, conflicts:[]};
    if (target === source || base === source) return {tree:target,conflicts:[]};
    const changes = Object.create(null) as Record<string,string|null>;
    const conflicts: string[] = [];
    for (const change of await this.diffFiles(base,source)) {
      const name = change.path;
      const [before,ours,theirs] = await Promise.all([base,target,source].map(t=>this.blobAt(t,name)));
      if (ours === theirs) continue;
      if (ours === before) { changes[name]=theirs??null; continue; }
      if (!before || !ours || !theirs) { conflicts.push(name); continue; }
      const bytes = await Promise.all([ours,before,theirs].map(hash=>this.readObject(hash)));
      if (bytes.some(b=>b.includes(0))) { conflicts.push(name); continue; }
      const tmp = await mkdtemp(path.join(tmpDir,"merge-"));
      const paths = ["ours","base","theirs"].map(n=>path.join(tmp,n));
      try {
        await Promise.all(paths.map((p,i)=>writeFile(p,bytes[i]!)));
        const merged = await this.runGit(["merge-file","-p","--",...paths],{withWorktree:false});
        if (merged.exitCode === 0) changes[name]=await this.storeBlob(merged.stdout);
        else if (merged.exitCode>0 && merged.exitCode<128) conflicts.push(name);
        else throw new Error("git merge-file failed: "+merged.stderr);
      } finally {
        await Promise.all(paths.map(p=>unlink(p).catch(err=>{if(err.code!=="ENOENT") throw err;})));
        await rmdir(tmp);
      }
    }
    return {tree:await this.withBlobs(target,changes),conflicts};
  }

  async diffFiles(fromTree: string, toTree: string): Promise<FileChangeStat[]> {
    if (fromTree === toTree) return [];
    await this.ensureInitialized();

    const [statusBuf, numstatBuf] = await Promise.all([
      this.runGitChecked(["diff", "--name-status", "--no-renames", "-z", fromTree, toTree], {
        withWorktree: false,
      }),
      this.runGitChecked(["diff", "--numstat", "--no-renames", "-z", fromTree, toTree], {
        withWorktree: false,
      }),
    ]);

    const statusTokens = splitNul(statusBuf);
    const statMap = new Map<string, { additions: number; deletions: number }>();

    for (const line of splitNul(numstatBuf)) {
      const [addRaw, delRaw, ...rest] = line.split("\t");
      const file = rest.join("\t");
      if (!file) continue;
      statMap.set(file, {
        additions: addRaw === "-" ? 0 : Number(addRaw) || 0,
        deletions: delRaw === "-" ? 0 : Number(delRaw) || 0,
      });
    }

    const out: FileChangeStat[] = [];
    for (let i = 0; i + 1 < statusTokens.length; i += 2) {
      const code = statusTokens[i]!;
      const file = statusTokens[i + 1]!;
      const stats = statMap.get(file) ?? { additions: 0, deletions: 0 };
      out.push({
        path: file,
        status: code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified",
        additions: stats.additions,
        deletions: stats.deletions,
      });
    }
    return out;
  }

  async hasTree(tree:string):Promise<boolean> {
    if(!/^[a-f0-9]{40}$/.test(tree))return false;
    await this.ensureInitialized();
    const result=await this.runGit(["cat-file","-t",tree],{withWorktree:false});
    return result.exitCode===0 && result.stdout.toString("utf8").trim()==="tree";
  }

  async diff(fromTree: string, toTree: string, paths?: string[]): Promise<FileDiffEntry[]> {
    if (fromTree === toTree) return [];
    await this.ensureInitialized();

    const files = await this.diffFiles(fromTree, toTree);
    const filtered = paths ? files.filter((f) => paths.includes(f.path)) : files;
    if (filtered.length === 0) return [];

    const patchByFile = new Map<string, string>();
    const batches = this.chunkPaths(filtered.map((f) => f.path));

    for (const batch of batches) {
      const patchBuf = await this.runGitChecked(
        [
          "--literal-pathspecs",
          "-c",
          "core.quotepath=false",
          "diff",
          "--no-ext-diff",
          "--no-renames",
          "--unified=3",
          fromTree,
          toTree,
          "--",
          ...batch,
        ],
        { withWorktree: false },
      );
      const rawPatch = patchBuf.toString("utf8");
      const chunks = rawPatch.split(/(?=^diff --git )/m).filter((c) => c.trim().length > 0);
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        const headerMatch = /^diff --git a\/(.+?) b\/(.+?)\r?\n/.exec(chunk);
        const targetPath = headerMatch?.[2] ?? batch[i];
        if (targetPath) {
          patchByFile.set(targetPath, chunk);
        }
      }
    }

    return filtered.map((entry) => {
      const patch = patchByFile.get(entry.path) ?? "";
      const binary = patch.includes("Binary files ") && !patch.includes("@@");
      return {
        ...entry,
        binary,
        patch: binary ? "" : patch,
      };
    });
  }

  private chunkPaths(paths: string[]): string[][] {
    const groups: string[][] = [];
    let current: string[] = [];
    let len = 0;
    for (const p of paths) {
      if (current.length > 0 && len + p.length + 4 > ARGUMENT_BUDGET) {
        groups.push(current);
        current = [];
        len = 0;
      }
      current.push(p);
      len += p.length + 4;
    }
    if (current.length > 0) groups.push(current);
    return groups;
  }

  /**
   * Restores ONLY files whose content actually changed between the current worktree snapshot
   * and targetTree, leaving unchanged files untouched so C++ header mtimes stay intact.
   */
  async restoreSelective(targetTree: string, resolver: ZoneResolver): Promise<void> {
    const currentTree = await this.capture(resolver);
    if (currentTree === targetTree) return;

    const changes = await this.diffFiles(currentTree, targetTree);
    const toCheckout: string[] = [];
    const toDelete: string[] = [];

    for (const ch of changes) {
      if (!resolver.isSnapshotTracked(ch.path, false)) continue;
      if (ch.status === "deleted") {
        toDelete.push(ch.path);
      } else {
        toCheckout.push(ch.path);
      }
    }

    await this.withLock(async () => {
      await this.ensureInitialized();
      if (toCheckout.length > 0) {
        await this.withTempIndex(async (indexFile) => {
          await this.runGitChecked(
            ["checkout", targetTree, "--pathspec-from-file=-", "--pathspec-file-nul"],
            {
              indexFile,
              stdin: toCheckout.map(literalPathspec).join("\0") + "\0",
            },
          );
        }, false);
      }

      for (const rel of toDelete) {
        const abs = path.join(this.worktreeRoot, rel);
        if (existsSync(abs)) {
          rmSync(abs, { force: true });
          this.pruneEmptyParents(path.dirname(abs));
        }
      }
    });

    // Re-sync shadow index with restored disk state
    await this.capture(resolver);
  }

  /**
   * Restores specific paths back to their state in `treeHash` (deletes them if absent in `treeHash`).
   */
  async restorePaths(treeHash: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.withLock(async () => {
      await this.ensureInitialized();
      const present = new Set<string>();
      for (const batch of this.chunkPaths(paths)) {
        const lsBuf = await this.runGitChecked(
          ["ls-tree", "-z", treeHash, "--", ...batch.map(literalPathspec)],
          { withWorktree: false },
        );
        for (const rec of splitNul(lsBuf)) {
          const match = /^\d+\s+\w+\s+[0-9a-f]+\t(.+)$/s.exec(rec);
          if (match?.[1]) present.add(match[1]);
        }
      }

      const toCheckout = paths.filter((p) => present.has(p));
      const toDelete = paths.filter((p) => !present.has(p));

      if (toCheckout.length > 0) {
        await this.withTempIndex(async (indexFile) => {
          await this.runGitChecked(
            ["checkout", treeHash, "--pathspec-from-file=-", "--pathspec-file-nul"],
            {
              indexFile,
              stdin: toCheckout.map(literalPathspec).join("\0") + "\0",
            },
          );
        }, false);
      }

      for (const rel of toDelete) {
        const abs = path.join(this.worktreeRoot, rel);
        if (existsSync(abs)) {
          rmSync(abs, { force: true });
          this.pruneEmptyParents(path.dirname(abs));
        }
      }
    });
  }

  private pruneEmptyParents(dir: string): void {
    let cur = path.resolve(dir);
    while (cur !== this.worktreeRoot && cur.startsWith(this.worktreeRoot + path.sep)) {
      try {
        const entries = readdirSync(cur);
        if (entries.length > 0) break;
        rmSync(cur, { recursive: true, force: true });
        cur = path.dirname(cur);
      } catch {
        break;
      }
    }
  }

  static computeBlobHash(content: Buffer): string {
    const header = Buffer.from(`blob ${content.length}\0`, "utf8");
    return createHash("sha1").update(header).update(content).digest("hex");
  }

  async getRealGitHead(source=this.worktreeRoot): Promise<string | null> {
    if (!existsSync(path.join(source, ".git"))) return null;
    return new Promise((resolve) => {
      const child = spawn("git", ["rev-parse", "HEAD"], {
        cwd: source,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.on("close", (code) => {
        if (code !== 0) return resolve(null);
        const head = Buffer.concat(chunks).toString("utf8").trim();
        resolve(head || null);
      });
      child.on("error", () => resolve(null));
    });
  }
}
