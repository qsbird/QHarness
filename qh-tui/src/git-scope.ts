import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

const objectName = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
const nulList = (value: string) => value.split("\0").filter(Boolean);

function tree(oid: string) {
  if (!objectName.test(oid)) throw Error("无效的 Git 对象名称");
  return oid;
}

interface Change {
  name: string;
  wasFile: boolean;
  mode: string;
  oid: string;
}

/** Native Git add, read-tree and write-tree against a disposable private index. */
export class GitWorktree {
  private readonly realIndex: string;
  private readonly links = new Map<string, { mark: string; isSymlink: boolean }>();
  private basis?: { id: string; listing: string; tracked: Set<string> };
  constructor(private root: string, private env: NodeJS.ProcessEnv, private scratch: string) {
    fs.mkdirSync(scratch, { recursive: true });
    this.realIndex = this.git(["rev-parse", "--path-format=absolute", "--git-path", "index"]).trimEnd();
  }

  private git(args: string[], index?: string, input?: string) {
    return this.gitBytes(args, index, input).toString("utf8");
  }

  private gitBytes(args: string[], index?: string, input?: string) {
    return execFileSync("git", ["-c", "core.hooksPath=" + path.join(this.scratch, "no-hooks"),
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.ignoreStat=false",
      "-c", "core.splitIndex=false", ...args], {
      cwd: this.root, env: { ...this.env, ...(index ? { GIT_INDEX_FILE: index } : {}) },
      input, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    });
  }

  private withIndex<T>(basis: string, run: (index: string) => T): T {
    const index = path.join(this.scratch, "index-" + randomUUID());
    try {
      // Reuse Git's stat cache for unchanged checked-in files on large working trees.
      if (fs.existsSync(this.realIndex)) fs.copyFileSync(this.realIndex, index, fs.constants.COPYFILE_EXCL);
      // One-tree merge preserves matching index stat entries; plain read-tree zeroes them.
      this.git(["read-tree", "-m", "-i", tree(basis)], index);
      return run(index);
    } finally {
      fs.rmSync(index + ".lock", { force: true });
      fs.rmSync(index, { force: true });
    }
  }

  private ignored(names: string[]): Set<string> {
    if (!names.length) return new Set();
    let result: string;
    try {
      // Prefix ./ so a filename starting with ':' is a filename, not Git pathspec magic.
      result = this.git(["check-ignore", "--no-index", "--stdin", "-z"], undefined,
        names.map(n => "./" + n + "\0").join(""));
    } catch (e) {
      if ((e as { status?: number }).status === 1) return new Set();
      throw e;
    }
    return new Set(nulList(result).map(n => n.replace(/^\.\//, "").replace(/\/$/, "")));
  }

  private supportsLink(name: string): boolean {
    const absolute = path.join(this.root, name);
    const stat = fs.lstatSync(absolute, { bigint: true });
    const mark = [stat.dev, stat.ino, stat.ctimeNs].join(":");
    let previous = this.links.get(name);
    if (previous?.mark !== mark) {
      // Node reports junctions and ordinary NTFS symbolic links with the same stat mode.
      const command = "$ErrorActionPreference='Stop'; (Get-Item -Force -LiteralPath $env:QH_LINK_PATH).LinkType";
      const type = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command],
        { encoding: "utf8", windowsHide: true, env: { ...this.env, QH_LINK_PATH: absolute } }).trim();
      previous = { mark, isSymlink: type === "SymbolicLink" };
      this.links.set(name, previous);
    }
    return previous.isSymlink;
  }

  private indexBasis(id: string) {
    if (this.basis?.id === id) return this.basis;
    // Standard ls-tree -z returns raw paths (a custom %(path) format quotes them).
    // Latin-1 maps bytes one-to-one for comparison, including non-UTF-8 Git paths.
    const entries = this.gitBytes(["ls-tree", "-r", "-z", tree(id)]);
    const listing = entries.toString("latin1").replace(/(^|\0)([0-7]{6}) (?:blob|commit) ([a-f0-9]+)\t/g, "$1H $2 $3 0\t");
    if (/(?:^|\0)H 160000 /.test(listing)) throw Error("工作目录含有嵌套 Git 仓库或子模块");
    const tracked = new Set<string>();
    for (const item of process.platform === "win32" ? nulList(entries.toString("utf8")) : []) {
      let name = item.slice(item.indexOf("\t") + 1).toLowerCase();
      while (name && !tracked.has(name)) {
        tracked.add(name);
        const slash = name.lastIndexOf("/");
        name = slash < 0 ? "" : name.slice(0, slash);
      }
    }
    return this.basis = { id, listing, tracked };
  }

  private guardDirectories(tracked: Set<string>) {
    // Git for Windows may treat a junction as a normal directory. Inspect directory
    // entries before handing the worktree to Git, pruning excluded directories first.
    if (process.platform !== "win32") return;
    let linksEnabled: boolean | undefined;
    let parents = [""];
    while (parents.length) {
      const dirs: { name: string; link: boolean; tracked: boolean }[] = [];
      for (const parent of parents) {
        const abs = path.join(this.root, parent);
        if (!fs.lstatSync(abs).isDirectory()) throw Error("采集期间目录被替换: " + parent);
        for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
          if (d.name.toLowerCase() === ".git") {
            if (parent) throw Error("暂不支持嵌套 Git 工作区: " + parent);
            continue;
          }
          if (!d.isDirectory() && !d.isSymbolicLink()) continue;
          const name = parent ? parent + "/" + d.name : d.name;
          const isTracked = tracked.has(name.toLowerCase());
          // Every tracked directory is lstat'ed immediately before descent. Only
          // untracked entries also need their type checked before ignore matching.
          const link = d.isSymbolicLink() || (!isTracked && !fs.lstatSync(path.join(this.root, name)).isDirectory());
          dirs.push({ name, link, tracked: isTracked });
        }
      }
      const excluded = this.ignored(dirs.filter(d => !d.tracked).map(d => d.link ? d.name : d.name + "/"));
      parents = [];
      for (const d of dirs) {
        if (!d.tracked && excluded.has(d.name)) continue;
        if (d.link) {
          linksEnabled ??= this.git(["config", "--default", "true", "--type=bool", "--get", "core.symlinks"]).trim() === "true";
          if (!linksEnabled || !this.supportsLink(d.name))
            throw Error("Git 快照无法安全还原此 Windows 链接或 junction，请将其移出 Git 快照范围: " + d.name);
        } else parents.push(d.name);
      }
    }
  }

  capture(indexTree: string): string {
    const basis = this.indexBasis(indexTree);
    this.guardDirectories(basis.tracked);
    // An unstaged change or an untracked file produces an extra record. Staging
    // changes since the caller read the index also change the listing itself.
    const current = this.gitBytes(["ls-files", "--stage", "--cached", "--modified", "--others",
      "--exclude-standard", "--directory", "--no-empty-directory", "-v", "-z"]).toString("latin1");
    if (current === basis.listing) return indexTree;
    const hidden = /(?:^|\0)[hSs] [0-7]{6} [a-f0-9]+ [0-3]\t([^\0]*)/.exec(current);
    if (hidden) throw Error("特殊暂存标志: " + Buffer.from(hidden[1]!, "latin1").toString("utf8"));
    return this.withIndex(indexTree, index => {
      this.git(["add", "-A", "--", "."], index);
      // Recheck the index result for nested repositories appearing during capture.
      if (/(?:^|\0)160000 /.test(this.git(["ls-files", "--stage", "-z"], index)))
        throw Error("工作目录含有嵌套 Git 仓库或子模块");
      return this.git(["write-tree"], index).trim();
    });
  }

  private diff(from: string, to: string): Change[] {
    const rows = nulList(this.git(["diff-tree", "--no-commit-id", "--raw", "--no-abbrev", "--no-renames", "-r", "-z", tree(from), tree(to)]));
    const changes: Change[] = [];
    for (let i = 0; i < rows.length; i += 2) {
      const [oldMode, mode, , oid] = rows[i]!.slice(1).split(" ");
      changes.push({ name: rows[i + 1]!, wasFile: oldMode !== "000000", mode: mode!, oid: oid! });
    }
    return changes;
  }

  private protectUnmanaged(changes: Change[]) {
    const removed = new Set(changes.filter(c => c.mode === "000000").map(c => c.name));
    const formerDirectories = new Set<string>();
    for (const name of removed) {
      for (let end = name.lastIndexOf("/"); end > 0; end = name.lastIndexOf("/", end - 1))
        formerDirectories.add(name.slice(0, end));
    }
    const checked = new Set<string>();
    const verifyDirectory = (name: string) => {
      if (!formerDirectories.has(name)) throw Error("目标路径与本地保留目录冲突: " + name);
      for (const entry of fs.readdirSync(path.join(this.root, name), { withFileTypes: true })) {
        const child = name + "/" + entry.name;
        if (removed.has(child)) continue;
        if (entry.isDirectory() && !entry.isSymbolicLink() && fs.lstatSync(path.join(this.root, child)).isDirectory()) verifyDirectory(child);
        else throw Error("目标路径与本地保留文件冲突: " + child);
      }
    };
    for (const c of changes) {
      const parts = c.name.split("/");
      for (let i = 1; i <= parts.length; i++) {
        const name = parts.slice(0, i).join("/");
        if (i !== parts.length && checked.has(name)) continue;
        const stat = fs.lstatSync(path.join(this.root, name), { throwIfNoEntry: false });
        if (i < parts.length) {
          if (!stat || !stat.isDirectory()) {
            if (stat && !removed.has(name)) throw Error("目标父路径与本地保留文件冲突: " + name);
            break;
          }
          checked.add(name);
        } else if (!c.wasFile && c.mode !== "000000" && stat) {
          if (stat.isDirectory()) verifyDirectory(name);
          else throw Error("目标路径与本地保留文件冲突: " + name);
        }
      }
    }
  }

  checkRestorePaths(fromTree: string, toTree: string): void {
    this.protectUnmanaged(this.diff(fromTree, toTree));
  }

  restore(fromTree: string, toTree: string, midpoint?: () => void): void {
    const changes = this.diff(fromTree, toTree);
    this.withIndex(fromTree, index => {
      this.git(["update-index", "--really-refresh"], index);
      const apply = (from: string, to: string) => this.git(["read-tree", "-m", "-u", from, to], index);
      if (midpoint && changes.length > 1) {
        // Split only between independent top-level paths, keeping directory/file replacements together.
        const roots = [...new Set(changes.map(c => c.name.split("/")[0]!))];
        const first = new Set(roots.slice(0, Math.ceil(roots.length / 2)));
        const subset = changes.filter(c => first.has(c.name.split("/")[0]!));
        const middle = this.withIndex(fromTree, temporary => {
          const ordered = subset.slice().sort((a,b) => Number(b.mode === "000000") - Number(a.mode === "000000"));
          this.git(["update-index", "-z", "--index-info"], temporary, ordered.map(c => c.mode + " " + c.oid + "\t" + c.name + "\0").join(""));
          return this.git(["write-tree"], temporary).trim();
        });
        this.protectUnmanaged(changes);
        apply(fromTree, middle);
        midpoint();
        this.protectUnmanaged(this.diff(middle, toTree));
        apply(middle, toTree);
      } else {
        this.protectUnmanaged(changes);
        apply(fromTree, toTree);
        midpoint?.();
      }
    });
  }
}
