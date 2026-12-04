import * as fs from "node:fs";
import * as path from "node:path";
import { GitFiles } from "./git-files.js";
import { GitRounds } from "./git-rounds.js";
import { GitWorktree } from "./git-scope.js";
import { upgradeLegacySnapshot, validateLegacySnapshot } from "./legacy-snapshots.js";
import { execFileSync } from "node:child_process";
import { parsePatch } from "./code-review.js";

export interface Snapshot {
  id: string;
  head: string;
  indexTree: string;
  worktree: string;
}
type Trees = Omit<Snapshot, "id">;
const gitOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function within(dir: string, item: string) {
  const rel = path.relative(dir, item);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
function eventualRealPath(name: string): string {
  if (fs.existsSync(name)) return fs.realpathSync.native(name);
  const parent = path.dirname(name);
  if (parent === name) throw new Error("无法访问存储卷: " + name);
  return path.join(eventualRealPath(parent), path.basename(name));
}
export function assertOutsideProject(root: string, storage: string): string {
  const project = fs.realpathSync.native(path.resolve(root));
  const target = eventualRealPath(path.resolve(storage));
  if (within(project, target)) throw new Error("快照存储必须在项目工作目录之外");
  return target;
}
function validName(rel: string) {
  const parts = rel.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git") ||
      rel.includes("\0") || (process.platform === "win32" && /[:\\]/.test(rel))) {
    throw new Error("非法的快照路径: " + rel);
  }
}
const evidenceFileLimit = 64 * 1024;
const evidenceTurnLimit = 512 * 1024;
function changedLines(oldText: string, newText: string): string {
  const before = oldText ? oldText.split("\n") : [];
  const after = newText ? newText.split("\n") : [];
  let start = 0;
  const overlap = Math.min(before.length, after.length);
  while (start < overlap && before[start] === after[start]) start++;
  let end = 0;
  while (end < overlap - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return [
    "变更起始行 " + (start + 1),
    ...before.slice(start, before.length - end).map(line => "-" + line),
    ...after.slice(start, after.length - end).map(line => "+" + line),
  ].join("\n");
}
// The working tree and the real index are independently reachable in Git.
export class Workspace {
  readonly root: string;
  readonly storage: string;
  private readonly gitDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly rounds: GitRounds;
  private readonly work: GitWorktree;
  private readonly blobs: GitFiles;
  private readonly images = new Map<string, Snapshot>();
  private readonly states = new Map<string, Snapshot>();

  constructor(root: string, storage: string) {
    this.root = fs.realpathSync.native(path.resolve(root));
    this.storage = assertOutsideProject(this.root, storage);
    if (within(this.storage, this.root)) {
      throw new Error("快照存储和项目工作目录必须彼此独立");
    }
    this.env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
    this.env.GIT_TERMINAL_PROMPT = "0";
    this.env.GIT_OPTIONAL_LOCKS = "0";
    const top = fs.realpathSync.native(this.git("rev-parse", "--show-toplevel"));
    if (path.relative(top, this.root) !== "") throw new Error("请选择 Git 工作区根目录: " + top);
    this.gitDir = this.git("rev-parse", "--absolute-git-dir");
    fs.mkdirSync(this.storage, { recursive: true });
    this.rounds = new GitRounds((args, input) => this.runGit(args, input));
    this.work = new GitWorktree(this.root, this.env, this.storage);
    this.blobs = new GitFiles(this.root, this.env);
  }
  private git(...args: string[]): string {
    return this.runGit(args);
  }
  private runGit(args: string[], input?: string, raw = false): string {
    const output = execFileSync("git", ["-c", "core.hooksPath=" + path.join(this.storage, "no-hooks"), ...args], {
      cwd: this.root, env: this.env, encoding: "utf8", windowsHide: true, input, stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    });
    return raw ? output.replace(/\n$/, "") : output.replace(/[\r\n]+$/, "");
  }
  branch(): string | null {
    try {
      const ref = this.git("symbolic-ref", "--quiet", "HEAD");
      if (!ref.startsWith("refs/heads/")) throw new Error("HEAD 没有指向本地分支: " + ref);
      return ref.slice("refs/heads/".length);
    }
    catch (error) { if ((error as { status?: number }).status === 1) return null; throw error; }
  }
  headAndBranch(): { head: string; ref: string | null } {
    // One Git process can resolve both HEAD and its symbolic name in a linked worktree.
    const [head, fullRef] = this.git("rev-parse", "HEAD", "--symbolic-full-name", "HEAD").split(/\r?\n/);
    if (!gitOid.test(head) || !(fullRef === "HEAD" || fullRef?.startsWith("refs/heads/")))
      throw new Error("无法识别 Git HEAD");
    return { head, ref: fullRef === "HEAD" ? null : fullRef.slice("refs/heads/".length) };
  }
  refHead(ref: string): string | null {
    const fullRef = ref.startsWith("refs/heads/") ? ref : "refs/heads/" + ref;
    this.git("check-ref-format", fullRef);
    try { return this.git("rev-parse", "--verify", "--quiet", fullRef); }
    catch (error) { if ((error as { status?: number }).status === 1) return null; throw error; }
  }
  blockers(): string[] {
    const errors: string[] = [];
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-apply", "rebase-merge", "sequencer", "index.lock"]) {
      if (fs.existsSync(path.join(this.gitDir, marker))) errors.push("Git 操作进行中: " + marker);
    }
    try { this.git("rev-parse", "--verify", "HEAD^{commit}"); }
    catch { errors.push("需要已有首个提交的 Git 仓库"); }
    // Detached HEAD can be preserved by crash/external-change recovery. It cannot be edited as a bound path.
    if (this.git("config", "--default", "false", "--type=bool", "--get", "core.sparseCheckout") === "true") errors.push("稀疏检出");
    const indexed = this.git("ls-files", "--stage", "--debug", "-z");
    for (const m of indexed.matchAll(/(?:^|(?<=\n))([0-7]{6}) [a-f0-9]+ ([0-3])\t([^\0]*)\0[^\0]*?\tflags: ([a-f0-9]+)(?=\r?\n|$)/gi)) {
      if (m[1] === "160000") errors.push("子模块: " + m[3]);
      if (m[2] !== "0") errors.push("暂存区存在未解决的冲突: " + m[3]);
      if ((Number.parseInt(m[4]!, 16) & 0x60008000) !== 0) errors.push("特殊暂存标志: " + m[3]);
      if (errors.length >= 8) break;
    }
    return errors;
  }
  private guard() {
    const reasons = this.blockers();
    if (reasons.length) throw new Error(reasons.join(" / "));
  }
  private save(trees: Trees): Snapshot {
    const { head, indexTree, worktree } = trees;
    const key = [head, indexTree, worktree].join("/");
    const cached = this.states.get(key);
    if (cached) return cached;
    const s = this.rounds.save(trees);
    this.states.set(key, s);
    this.images.set(s.id, s);
    return s;
  }
  inspect(): { blockers: string[] } | { snapshot: Snapshot; ref: string | null } {
    const blockers = this.blockers();
    if (blockers.length) return { blockers };
    this.rounds.upgrade();
    const { head, ref } = this.headAndBranch();
    const indexTree = this.git("write-tree");
    const worktree = this.work.capture(indexTree);
    const end = this.headAndBranch();
    if (end.head !== head || end.ref !== ref || this.git("write-tree") !== indexTree)
      throw new Error("采集期间 Git 状态已变化");
    return { snapshot: this.save({ head, indexTree, worktree }), ref };
  }
  captureState() {
    const state = this.inspect();
    if ("blockers" in state) throw new Error(state.blockers.join(" / "));
    return state;
  }
  capture(): Snapshot { return this.captureState().snapshot; }
  load(id: string): Snapshot {
    if (!gitOid.test(id)) throw new Error("无效的 Git 轮次标识");
    const cached = this.images.get(id);
    if (cached) return cached;
    const manifest = path.join(this.storage, "manifests", id + ".json");
    if (id.length === 64 && fs.existsSync(manifest)) {
      const legacy = validateLegacySnapshot(id, JSON.parse(fs.readFileSync(manifest, "utf8")));
      const s = upgradeLegacySnapshot(this.root, this.storage, legacy, trees => this.save(trees), oid => this.load(oid));
      this.images.set(id, s);
      return s;
    }
    const s = this.rounds.load(id);
    this.images.set(id, s);
    this.images.set(s.id, s);
    this.states.set([s.head, s.indexTree, s.worktree].join("/"), s);
    return s;
  }
  checkRestorePaths(from: Snapshot, to: Snapshot): void {
    if (from.worktree !== to.worktree) this.work.checkRestorePaths(from.worktree, to.worktree);
  }
  checkout(ref: string, requested: Snapshot, create: boolean): void {
    this.guard();
    const { head } = this.load(requested.id);
    const fullRef = ref.startsWith("refs/heads/") ? ref : "refs/heads/" + ref;
    this.git("check-ref-format", fullRef);
    // Two registered worktrees must never both have the same checked-out branch.
    const records = this.git("worktree", "list", "--porcelain", "-z").split("\0\0");
    for (const record of records) {
      const fields = record.split("\0");
      if (fields.includes("branch " + fullRef)) {
        const other = fields.find(line => line.startsWith("worktree "))?.slice(9);
        if (other && path.relative(this.root, eventualRealPath(path.resolve(other))) !== "") throw new Error("目标分支已被其他工作区检出: " + ref);
      }
    }
    const current = this.refHead(fullRef);
    if (!current && create) this.git("update-ref", fullRef, head, "0".repeat(head.length));
    else if (current !== head) throw new Error("目标分支已经移动或不存在: " + ref);
    const previous = this.headAndBranch();
    const next = fullRef.slice("refs/heads/".length);
    if (previous.ref !== next)
      this.git("symbolic-ref", "-m", "checkout: moving from " + (previous.ref ?? previous.head) + " to " + next, "HEAD", fullRef);
    if (this.git("rev-parse", "HEAD") !== head) throw new Error("切换期间 Git 分支已变化");
  }
  restore(requested: Snapshot, midpoint?: () => void, expectedWorktree?: Snapshot): Snapshot {
    const target = this.load(requested.id);
    // Conversational forks often share identical files and stage. After switching
    // HEAD, one fresh inspection verifies the target and detects late IDE edits.
    if (!midpoint && expectedWorktree?.worktree === target.worktree && expectedWorktree.indexTree === target.indexTree) {
      const current = this.capture();
      if (current.id !== target.id) throw new Error("切换后有外部修改，已保留现场并暂停恢复");
      return current;
    }
    this.guard();
    if (this.git("rev-parse", "HEAD") !== target.head) throw new Error("恢复文件前需要激活目标 Git 提交");
    const index = this.git("write-tree");
    const current = this.work.capture(index);
    if (expectedWorktree && (current !== expectedWorktree.worktree || index !== expectedWorktree.indexTree))
      throw new Error("切换后有外部修改，已保留现场并暂停恢复");
    if (current !== target.worktree) this.work.restore(current, target.worktree, midpoint);
    else midpoint?.();
    if (this.git("rev-parse", "HEAD") !== target.head || this.git("write-tree") !== index)
      throw new Error("恢复期间 Git 状态已变化");
    if (index !== target.indexTree) this.git("read-tree", "-m", "-i", target.indexTree);
    const restored = this.capture();
    if (restored.id !== target.id) throw new Error("恢复校验失败，请检查磁盘和 Git 状态");
    return restored;
  }
  private fileBlob(s: Snapshot, name: string): string {
    const result = this.git("ls-tree", "-z", s.worktree, "--", ":(literal)" + name);
    const end = result.indexOf("\t");
    const [mode, type, oid] = result.slice(0, end).split(" ");
    if (end < 0 || result.slice(end + 1) !== name + "\0" || !/^100(644|755)$/.test(mode) || type !== "blob" || !gitOid.test(oid))
      throw new Error("该轮次没有这个普通文件: " + name);
    return oid;
  }
  read(snapshot: Snapshot, rel: string, offset = 0, limit = 48 * 1024): string {
    const name = rel.split(path.sep).join("/");
    validName(name);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit <= 0 || limit > 256 * 1024)
      throw new Error("offset 需要为非负字节位置，limit 为 1 至 262144 字节");
    const oid = this.fileBlob(snapshot, name);
    const { bytes, size } = this.blobs.readPage(oid, offset, limit + 4);
    if (offset > size) throw new Error("offset 超出文件长度");
    if (bytes.includes(0)) throw new Error("二进制文件: " + name);
    let end = Math.min(limit, bytes.length);
    while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    if (!end && bytes.length) {
      end = 1;
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++;
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, end));
    return offset + end < size ? text + "\n[下一页 offset=" + (offset + end) + "，总字节=" + size + "]" : text;
  }
  private differences(before: string, after: string) {
    const records: { path: string; oldMode: string; mode: string; oldOid: string; oid: string }[] = [];
    if (before === after) return records;
    const diff = this.git("diff-tree", "--no-commit-id", "--no-renames", "--no-abbrev", "-r", "--raw", "-z", before, after).split("\0");
    for (let i = 0; i + 1 < diff.length && diff[i]; i += 2) {
      const [oldMode, mode, oldOid, oid] = diff[i].slice(1).split(" ");
      records.push({ path: diff[i + 1], oldMode, mode, oldOid, oid });
    }
    return records;
  }
  changes(before: Snapshot, after: Snapshot): string[] {
    return this.differences(before.worktree, after.worktree).map(e => e.path);
  }
  reviewFiles(before: Snapshot, after: Snapshot) {
    return this.differences(before.worktree, after.worktree);
  }
  reviewPatch(before: Snapshot, after: Snapshot, name: string) {
    validName(name);
    const patch = this.runGit(["--attr-source=" + after.worktree, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
      "--no-indent-heuristic", "--diff-algorithm=myers", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/",
      "--submodule=short", before.worktree, after.worktree, "--", ":(literal)" + name], undefined, true);
    return parsePatch(patch);
  }
  reviewContext(before: Snapshot, after: Snapshot, file: import("./code-review.js").ReviewFile, old: number, next: number) {
    const excerpt = (snapshot: Snapshot, mode: string, oid: string, line: number) => {
      if (!line || !mode.startsWith("100") || this.blobs.size(oid) > evidenceFileLimit) return undefined;
      // The path and OID came from the same pinned file inventory.
      const text = this.smallText(mode, this.fileBlob(snapshot, file.path));
      const start = Math.max(1, line - 12);
      if (text === null) return undefined;
      const lines = text.split("\n").slice(start - 1, line + 12);
      const calls = /\.(?:c|cc|cpp|cxx|h|hpp|hh|hxx)$/i.test(file.path)
        ? qualifiedCalls(text, start, lines.length) : [];
      return { start, lines, calls };
    };
    return { old: excerpt(before, file.oldMode, file.oldOid, old), new: excerpt(after, file.mode, file.oid, next) };
  }
  private smallText(mode: string, oid: string): string | null {
    if (mode === "000000") return "";
    if (!mode.startsWith("100") || this.blobs.size(oid) > evidenceFileLimit) return null;
    const { bytes } = this.blobs.readPage(oid, 0, evidenceFileLimit);
    if (bytes.includes(0)) return null;
    try { return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { return null; }
  }
  describeChanges(before: Snapshot, after: Snapshot): string {
    const lines = ["Git 轮次 " + before.id + " → " + after.id];
    if (before.head !== after.head) lines.push("Git HEAD " + before.head + " → " + after.head);
    if (before.indexTree !== after.indexTree) {
      lines.push("暂存树 " + before.indexTree + " → " + after.indexTree);
      for (const e of this.differences(before.indexTree, after.indexTree))
        lines.push("暂存变化 " + JSON.stringify(e.path) + " " + e.oldOid + " → " + e.oid);
    }
    let budget = evidenceTurnLimit;
    for (const e of this.differences(before.worktree, after.worktree)) {
      lines.push("路径 " + JSON.stringify(e.path) + " " + e.oldMode + " " + e.oldOid + " → " + e.mode + " " + e.oid);
      if (e.oldOid === e.oid) continue;
      if (!budget) { lines.push("[文本见对应轮次，本轮摘录已达上限]"); continue; }
      const old = this.smallText(e.oldMode, e.oldOid), next = this.smallText(e.mode, e.oid);
      if (old === null || next === null) { lines.push("[链接、二进制或大文件，内容见对应 Git 对象]"); continue; }
      const excerpt = changedLines(old, next), size = Buffer.byteLength(excerpt);
      if (size > budget) { lines.push("[文本见对应轮次，本轮摘录已达上限]"); budget = 0; }
      else { lines.push(excerpt); budget -= size; }
    }
    return lines.join("\n");
  }
}

/** Conservative C++ source witnesses for standalone qualified calls. The whole
 * snapshot is scanned so a comment or raw string can begin before the excerpt. */
export function qualifiedCalls(source: string, first: number, count: number) {
  const calls: { line: number; target: string }[] = [];
  // Backslash-newline splicing changes token boundaries before comment removal.
  if (/\\\r?\n/.test(source)) return calls;
  const literals = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|R"([^ ()\\\t\r\n]{0,16})\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
  const code = source.replace(literals, token => token.replace(/[^\n]/g, ' '));
  const lines = code.split('\n', first + count - 1);
  for (let i = first - 1; i < lines.length; i++) {
    const call = /^\s*(?:return\s+)?(?:::)?([A-Za-z_]\w*(?:::[A-Za-z_]\w*)+)\s*\([^;]*\)\s*;\s*$/.exec(lines[i]!);
    if (call) calls.push({ line: i + 1, target: call[1]! });
  }
  return calls;
}
