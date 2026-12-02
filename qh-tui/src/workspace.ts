import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

type LinkType = "file" | "dir" | "junction";
type BaseEntry = { path: string; mode: number };
export type SnapshotEntry =
  | (BaseEntry & { kind: "directory" })
  | (BaseEntry & { kind: "file"; hash: string })
  | (BaseEntry & { kind: "link"; target: string; linkType: LinkType });
export interface Snapshot {
  id: string;
  head: string;
  indexTree: string;
  entries: SnapshotEntry[];
}
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const validHash = /^[a-f0-9]{64}$/;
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
function stableMark(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(":");
}
function winLinkType(filename: string): LinkType {
  if (process.platform !== "win32") return "file"; // POSIX symlinks do not distinguish file from directory.
  const script = "$ErrorActionPreference='Stop'; $i=Get-Item -Force -LiteralPath $env:QH_LINK_PATH; " +
    "if($i.LinkType -eq 'Junction'){'junction'} elseif($i.LinkType -ne 'SymbolicLink'){throw 'Unsupported reparse point'} " +
    "elseif($i.Attributes -band [IO.FileAttributes]::Directory){'dir'} else {'file'}";
  const type = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, QH_LINK_PATH: filename },
  }).trim();
  if (type !== "file" && type !== "dir" && type !== "junction") throw new Error("无法识别链接: " + filename);
  return type;
}
function writeAll(fd: number, chunk: Buffer) {
  let offset = 0;
  while (offset < chunk.length) offset += fs.writeSync(fd, chunk, offset, chunk.length - offset, null);
}
function streamBytes(fd: number, receive: (bytes: Buffer) => void) {
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (;;) {
    const length = fs.readSync(fd, buffer, 0, buffer.length, null);
    if (!length) return;
    receive(buffer.subarray(0, length));
  }
}
function fingerprint(s: Omit<Snapshot, "id">) {
  return digest(JSON.stringify([s.head, s.indexTree, s.entries]));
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
function closeFileSafely(tmp: string, write: (fd: number) => void) {
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { write(fd); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Git owns HEAD and the ordinary index. The external content store owns the exact working bytes. */
export class Workspace {
  readonly root: string;
  readonly storage: string;
  private readonly gitDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly files = new Map<string, { mark: string; hash: string }>();
  private readonly links = new Map<string, { mark: string; type: LinkType }>();
  private readonly pinned = new Set<string>();
  private readonly verifiedObjects = new Map<string, string>();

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
    for (const name of ["objects", "manifests", "no-hooks"]) fs.mkdirSync(path.join(this.storage, name), { recursive: true });
  }
  private git(...args: string[]): string {
    return execFileSync("git", ["-c", "core.hooksPath=" + path.join(this.storage, "no-hooks"), ...args], {
      cwd: this.root, env: this.env, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
    }).replace(/[\r\n]+$/, "");
  }
  branch(): string | null {
    try {
      const ref = this.git("symbolic-ref", "--quiet", "HEAD");
      if (!ref.startsWith("refs/heads/")) throw new Error("HEAD 没有指向本地分支: " + ref);
      return ref.slice("refs/heads/".length);
    }
    catch (error) { if ((error as { status?: number }).status === 1) return null; throw error; }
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
  private object(hash: string) {
    if (!validHash.test(hash)) throw new Error("无效内容标识");
    return path.join(this.storage, "objects", hash.slice(0, 2), hash.slice(2));
  }
  private storeFile(filename: string, stat: fs.BigIntStats): string {
    const mark = stableMark(stat);
    const cached = this.files.get(filename);
    if (cached?.mark === mark && fs.existsSync(this.object(cached.hash))) return cached.hash;
    const tmp = path.join(this.storage, "objects", "." + randomUUID());
    try {
      const hash = createHash("sha256");
      closeFileSafely(tmp, output => {
        const input = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
          if (stableMark(fs.fstatSync(input, { bigint: true })) !== mark) throw new Error("快照采集中发生修改: " + filename);
          streamBytes(input, bytes => { hash.update(bytes); writeAll(output, bytes); });
          if (stableMark(fs.lstatSync(filename, { bigint: true })) !== mark) throw new Error("快照采集中发生修改: " + filename);
        } finally { fs.closeSync(input); }
      });
      const result = hash.digest("hex");
      const dest = this.object(result);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) fs.renameSync(tmp, dest);
      this.files.set(filename, { mark, hash: result });
      return result;
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
  private collect(): SnapshotEntry[] {
    const entries: SnapshotEntry[] = [];
    const visit = (dir: string) => {
      const absolute = path.join(this.root, dir);
      if (!fs.lstatSync(absolute).isDirectory()) throw new Error("快照目录已改变: " + dir);
      const before = fs.lstatSync(absolute, { bigint: true });
      for (const name of fs.readdirSync(absolute).sort()) {
        const rel = dir ? dir + "/" + name : name;
        if (name.toLowerCase() === ".git") {
          if (dir) throw new Error("项目包含嵌套 Git 工作区: " + dir);
          continue;
        }
        validName(rel);
        const full = path.join(this.root, rel);
        const st = fs.lstatSync(full, { bigint: true });
        const mode = Number(st.mode) & 0o777;
        if (st.isSymbolicLink()) {
          const mark = stableMark(st);
          const cached = this.links.get(full);
          const type = cached?.mark === mark ? cached.type : winLinkType(full);
          this.links.set(full, { mark, type });
          entries.push({ path: rel, mode, kind: "link", target: fs.readlinkSync(full), linkType: type });
        } else if (st.isDirectory()) {
          entries.push({ path: rel, mode, kind: "directory" });
          visit(rel);
        } else if (st.isFile()) {
          entries.push({ path: rel, mode, kind: "file", hash: this.storeFile(full, st) });
        } else throw new Error("不支持此文件类型: " + rel);
      }
      const after = fs.lstatSync(absolute, { bigint: true });
      if (before.mtimeNs !== after.mtimeNs || before.ino !== after.ino || !after.isDirectory()) throw new Error("采集期间目录已改变: " + absolute);
    };
    visit("");
    return entries;
  }
  private pin(kind: string, oid: string) {
    const ref = "refs/qharness/" + kind + "/" + oid;
    if (!this.pinned.has(ref)) {
      this.git("update-ref", ref, oid);
      this.pinned.add(ref);
    }
  }
  capture(): Snapshot {
    this.guard();
    const ref = this.branch();
    const head = this.git("rev-parse", "HEAD");
    const indexTree = this.git("write-tree");
    const entries = this.collect();
    if (this.branch() !== ref || this.git("rev-parse", "HEAD") !== head || this.git("write-tree") !== indexTree) throw new Error("采集期间 Git 状态已变化");
    const id = fingerprint({ head, indexTree, entries });
    const snapshot = { id, head, indexTree, entries };
    this.pin("commits", head);
    this.pin("indexes", indexTree);
    const dest = path.join(this.storage, "manifests", id + ".json");
    if (!fs.existsSync(dest)) {
      const tmp = dest + "." + randomUUID();
      try {
        closeFileSafely(tmp, fd => fs.writeFileSync(fd, JSON.stringify(snapshot)));
        fs.renameSync(tmp, dest);
      } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
    }
    return snapshot;
  }
  load(id: string): Snapshot {
    if (!validHash.test(id)) throw new Error("无效快照标识");
    const s: Snapshot = JSON.parse(fs.readFileSync(path.join(this.storage, "manifests", id + ".json"), "utf8"));
    if (s.id !== id || !gitOid.test(s.head) || !gitOid.test(s.indexTree) || fingerprint(s) !== id) throw new Error("快照清单已损坏: " + id);
    for (const entry of s.entries) validName(entry.path);
    return s;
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
    this.git("symbolic-ref", "-m", "qharness: activate " + ref, "HEAD", fullRef);
    if (this.git("rev-parse", "HEAD") !== head) throw new Error("切换期间 Git 分支已变化");
  }
  private target(rel: string): string {
    validName(rel);
    if (!fs.lstatSync(this.root).isDirectory()) throw new Error("项目根目录已改变");
    const absolute = path.resolve(this.root, rel);
    if (!within(this.root, absolute) || absolute === this.root) throw new Error("项目路径越界: " + rel);
    for (let parent = path.dirname(absolute); parent !== this.root; parent = path.dirname(parent)) {
      if (!fs.lstatSync(parent).isDirectory()) throw new Error("目录变为链接或文件: " + parent);
    }
    return absolute;
  }
  private verifyEntry(dst: string, expected: SnapshotEntry | undefined) {
    const st = fs.lstatSync(dst, { bigint: true, throwIfNoEntry: false });
    if (!expected && !st) return;
    const changed = () => new Error("恢复期间检测到新的外部改动，已暂停: " + dst);
    if (!st || !expected || (Number(st.mode) & 0o777) !== expected.mode) throw changed();
    if (expected.kind === "file" && (!st.isFile() || this.storeFile(dst, st) !== expected.hash)) throw changed();
    if (expected.kind === "directory" && !st.isDirectory()) throw changed();
    if (expected.kind === "link" && (!st.isSymbolicLink() || fs.readlinkSync(dst) !== expected.target)) throw changed();
  }
  private install(e: SnapshotEntry, previous: SnapshotEntry | undefined) {
    const dst = this.target(e.path);
    if (e.kind === "directory") {
      this.verifyEntry(dst, previous);
      if (!previous) fs.mkdirSync(dst);
      return;
    }
    if (e.kind === "link") {
      this.verifyEntry(dst, previous);
      fs.symlinkSync(e.target, dst, e.linkType);
      return;
    }
    // Replace directory entries atomically so restoring one hard link cannot change data outside the project.
    const tmp = path.join(path.dirname(dst), ".qh-write-" + randomUUID());
    try {
      closeFileSafely(tmp, out => {
        const hash = createHash("sha256");
        const input = fs.openSync(this.object(e.hash), "r");
        try { streamBytes(input, bytes => { hash.update(bytes); writeAll(out, bytes); }); }
        finally { fs.closeSync(input); }
        if (hash.digest("hex") !== e.hash) throw new Error("快照文件内容损坏: " + e.path);
      });
      fs.chmodSync(tmp, e.mode);
      this.verifyEntry(dst, previous);
      if (process.platform === "win32" && previous?.kind === "file" && (previous.mode & 0o200) === 0) {
        // MoveFileEx cannot replace a read-only destination. Remove this verified directory
        // entry first and refuse to overwrite any editor file created during that short gap.
        fs.unlinkSync(dst);
        fs.copyFileSync(tmp, dst, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(dst, e.mode);
      } else {
        fs.renameSync(tmp, dst);
      }
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  }
  restore(requested: Snapshot, midpoint?: () => void, expectedWorktree?: Snapshot): void {
    this.guard();
    const s = this.load(requested.id);
    if (this.git("rev-parse", "HEAD") !== s.head) throw new Error("恢复文件前需要激活目标 Git 提交");
    const current = this.collect();
    const initialIndex = this.git("write-tree");
    // checkout changes only the symbolic HEAD; at this boundary the old files and index must still match.
    if (expectedWorktree && (initialIndex !== expectedWorktree.indexTree || JSON.stringify(current) !== JSON.stringify(expectedWorktree.entries))) {
      throw new Error("切换后有外部修改，已保留现场并暂停恢复");
    }
    for (const e of s.entries) {
      if (e.kind === "file" && !fs.existsSync(this.object(e.hash))) throw new Error("缺少快照文件: " + e.path);
    }
    const from = new Map(current.map(e => [e.path, e]));
    const to = new Map(s.entries.map(e => [e.path, e]));
    const ops: Array<() => void> = [];
    for (const old of current.slice().reverse()) {
      const e = to.get(old.path);
      if (e && old.kind === e.kind && (old.kind !== "link" || JSON.stringify(e) === JSON.stringify(old))) continue;
      ops.push(() => {
        const dst = this.target(old.path);
        this.verifyEntry(dst, old);
        if (old.kind === "directory") fs.rmdirSync(dst);
        else fs.unlinkSync(dst);
      });
      from.delete(old.path);
    }
    for (const e of s.entries) {
      const old = from.get(e.path);
      if (!old || JSON.stringify(old) !== JSON.stringify(e)) ops.push(() => this.install(e, old));
    }
    ops.push(() => {
      if (this.git("rev-parse", "HEAD") !== s.head || this.git("write-tree") !== initialIndex) throw new Error("恢复期间 Git 状态已变化");
      this.git("read-tree", s.indexTree);
    });
    for (let i = 0; i < ops.length; i++) {
      ops[i]!();
      if (i === Math.floor((ops.length - 1) / 2)) midpoint?.();
    }
    for (const e of s.entries.slice().reverse()) {
      if (e.kind === "directory" && from.get(e.path)?.mode !== e.mode) fs.chmodSync(this.target(e.path), e.mode);
    }
    if (this.capture().id !== s.id) throw new Error("恢复校验失败，请检查磁盘和 Git 状态");
  }
  read(snapshot: Snapshot, rel: string, offset = 0, limit = 48 * 1024): string {
    const name = rel.split(path.sep).join("/");
    validName(name);
    const e = snapshot.entries.find(item => item.path === name);
    if (e?.kind !== "file") throw new Error("该快照没有这个普通文件: " + name);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit <= 0 || limit > 256 * 1024) {
      throw new Error("offset 需要为非负字节位置，limit 为 1 至 262144 字节");
    }
    const input = fs.openSync(this.object(e.hash), "r");
    try {
      const stat = fs.fstatSync(input, { bigint: true });
      const size = Number(stat.size);
      if (offset > size) throw new Error("offset 超出文件长度");
      const page = Buffer.allocUnsafe(Math.min(size - offset, limit + 4));
      let read = 0;
      while (read < page.length) {
        const count = fs.readSync(input, page, read, page.length - read, offset + read);
        if (!count) throw new Error("快照文件读取中断: " + name);
        read += count;
      }
      if (page.includes(0)) throw new Error("二进制文件: " + name);
      let end = Math.min(limit, read);
      // Leave a complete UTF-8 character for the next page, even when the limit is one byte.
      while (end > 0 && end < read && (page[end]! & 0xc0) === 0x80) end--;
      if (!end && read) {
        end = 1;
        while (end < read && (page[end]! & 0xc0) === 0x80) end++;
      }
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(page.subarray(0, end));
      const mark = stableMark(stat);
      if (this.verifiedObjects.get(e.hash) !== mark) {
        const hash = createHash("sha256");
        streamBytes(input, chunk => hash.update(chunk));
        if (hash.digest("hex") !== e.hash) throw new Error("快照文件已损坏: " + name);
        this.verifiedObjects.set(e.hash, mark);
      }
      return offset + end < size ? text + "\n[下一页 offset=" + (offset + end) + "，总字节=" + size + "]" : text;
    } finally { fs.closeSync(input); }
  }
  changes(before: Snapshot, after: Snapshot): string[] {
    const old = new Map(before.entries.map(e => [e.path, JSON.stringify(e)]));
    const changed: string[] = [];
    for (const e of after.entries) {
      if (old.get(e.path) !== JSON.stringify(e)) changed.push(e.path);
      old.delete(e.path);
    }
    return [...changed, ...old.keys()].sort();
  }
  /** Emit every changed path and object ID. Bound source excerpts, never load a large binary to classify it. */
  describeChanges(before: Snapshot, after: Snapshot): string {
    const lines = ["快照 " + before.id + " → " + after.id];
    if (before.head !== after.head) lines.push("Git HEAD " + before.head + " → " + after.head);
    if (before.indexTree !== after.indexTree) {
      lines.push("暂存树 " + before.indexTree + " → " + after.indexTree);
      const diff = this.git("diff-tree", "--no-commit-id", "--no-renames", "--no-abbrev", "-r", "--raw", "-z", before.indexTree, after.indexTree).split("\0");
      for (let i = 0; i + 1 < diff.length && diff[i]; i += 2) {
        lines.push("暂存变化 " + JSON.stringify(diff[i + 1]) + " " + diff[i]);
      }
    }
    const old = new Map(before.entries.map(e => [e.path, e]));
    const updated = new Map(after.entries.map(e => [e.path, e]));
    let budget = evidenceTurnLimit;
    const description = (e: SnapshotEntry | undefined) => {
      if (!e) return "不存在";
      if (e.kind === "directory") return "目录 " + e.mode.toString(8);
      if (e.kind === "link") return e.linkType + " 链接 " + JSON.stringify(e.target);
      return "文件 " + e.mode.toString(8) + " sha256:" + e.hash;
    };
    const smallText = (e: SnapshotEntry | undefined): string | null => {
      if (!e || e.kind !== "file") return "";
      const object = this.object(e.hash);
      if (fs.statSync(object).size > evidenceFileLimit) return null;
      const data = fs.readFileSync(object);
      if (digest(data) !== e.hash) throw new Error("快照文件已损坏: " + e.path);
      if (data.includes(0)) return null;
      try { return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(data); }
      catch { return null; }
    };
    for (const name of this.changes(before, after)) {
      const a = old.get(name), b = updated.get(name);
      lines.push("路径 " + JSON.stringify(name) + " " + description(a) + " → " + description(b));
      if (a?.kind !== "file" && b?.kind !== "file") continue;
      if (a?.kind === "file" && b?.kind === "file" && a.hash === b.hash) continue;
      if (!budget) { lines.push("[文本见对应快照，本轮摘录已达上限]"); continue; }
      const prior = smallText(a), next = smallText(b);
      if (prior === null || next === null) { lines.push("[二进制或大文件，内容见对应快照]"); continue; }
      const excerpt = changedLines(prior, next);
      const size = Buffer.byteLength(excerpt);
      if (size > budget) { lines.push("[文本见对应快照，本轮摘录已达上限]"); budget = 0; }
      else { lines.push(excerpt); budget -= size; }
    }
    return lines.join("\n");
  }
}
