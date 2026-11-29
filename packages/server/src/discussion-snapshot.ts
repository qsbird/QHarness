import type { Tool } from "@earendil-works/pi-ai";
import type { ShadowGitEngine, SnapshotEntry } from "@qharness/runtime-daemon";
import type { ZonePolicy, ZoneRule } from "@qharness/shared";
import { ZoneResolver } from "@qharness/zone-engine";
import { validateRelativePath } from "./operation-files.js";

export interface DiscussionSnapshot {
  version: 1;
  tree: string;
  policy: ZonePolicy;
  overrides: ZoneRule[];
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SEARCH_PAGE_BYTES = 4 * 1024 * 1024;
const pathFilter = { type: "string", description: "可选，文件或目录的工程相对路径；用 / 分隔。" };
const cursor = { type: "integer", minimum: 0, description: "上一次结果的 nextOffset，首次为 0。" };
const filter = { type: "string", description: "可选，不区分大小写的路径子串，如文件名或扩展名。" };
export const snapshotTools: Tool[] = [
  {
    name: "list_files", description: "分页查找当前固定工程快照内的文件。用 query 搜索路径或名称。",
    parameters: { type: "object", properties: { path: pathFilter, query: filter, offset: cursor }, additionalProperties: false },
  },
  {
    name: "grep_files", description: "在固定快照的文本文件中按字面值查找内容。每个文件展示第一处匹配，可用路径或文件名筛选缩小范围。根据 nextOffset 继续。",
    parameters: { type: "object", properties: { query: { type: "string" }, path: pathFilter, fileFilter: filter, offset: cursor }, required: ["query"], additionalProperties: false },
  },
  {
    name: "read_file", description: "按行读取固定快照中的 UTF-8 文本。startLine 和 endLine 均从 1 开始，含末行，每次最多 120 行。",
    parameters: { type: "object", properties: { path: { type: "string" }, startLine: { type: "integer", minimum: 1 }, endLine: { type: "integer", minimum: 1 } }, required: ["path"], additionalProperties: false },
  },
];

function numberArg(value: unknown, fallback: number, min: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error("行号或分页位置无效。");
  return value;
}

function keyword(value: unknown) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > 1024 || /[\0\r\n]/.test(value)) throw new Error("搜索条件无效。");
  return value.toLowerCase();
}

function decodeText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return undefined; }
}

export class DiscussionFiles {
  private readonly zones: ZoneResolver;
  private index?: Promise<{ visible: SnapshotEntry[]; excluded: string[] }>;
  private cachedSearches = new Map<string, SnapshotEntry[]>();

  constructor(private git: ShadowGitEngine, private snapshot: DiscussionSnapshot) {
    this.zones = new ZoneResolver(snapshot.policy, snapshot.overrides);
  }

  private entries() {
    return this.index ??= this.git.snapshotFileObjects(this.snapshot.tree).then(entries => {
      const visible: SnapshotEntry[] = [], excluded: string[] = [];
      for (const entry of entries) {
        if (entry.size !== null && this.zones.isSnapshotTracked(entry.path)) visible.push(entry);
        else excluded.push(entry.path);
      }
      return { visible, excluded };
    });
  }

  async execute(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (name === "read_file") {
      if (typeof args.path !== "string") throw new Error("请提供工程相对路径。");
      validateRelativePath(args.path);
      if (!this.zones.isSnapshotTracked(args.path)) throw new Error("该文件不在本轮可查阅范围内。");
      const hash = await this.git.blobAt(this.snapshot.tree, args.path);
      if (!hash) throw new Error("当前快照没有该文件。");
      const { blobs } = await this.git.readSnapshotPage([hash], MAX_FILE_BYTES, MAX_FILE_BYTES);
      const bytes = blobs.get(hash);
      if (!bytes) throw new Error("文件超过 2 MiB 的读取上限。");
      const content = decodeText(bytes);
      if (content === undefined) throw new Error("该文件不是 UTF-8 纯文本。");
      const lines = content.split(/\r\n|\n|\r/);
      const start = numberArg(args.startLine, 1, 1);
      const end = Math.min(numberArg(args.endLine, start + 119, 1), start + 119, lines.length);
      if (end < start) throw new Error("行号超出范围。");
      return args.path + " L" + start + "–" + end + " / " + lines.length + "\n" +
        lines.slice(start - 1, end).map((line, i) => (start + i) + ": " + line.slice(0, 1200) + (line.length > 1200 ? " […]" : "")).join("\n");
    }
    if (name !== "list_files" && name !== "grep_files") throw new Error("该轮不支持此工具。");
    const searching = name === "grep_files";
    const query = keyword(args.query);
    if (searching && !query) throw new Error("查找内容需要非空 query。");
    const fileFilter = searching ? keyword(args.fileFilter) : query;
    const prefix = args.path ?? "";
    if (typeof prefix !== "string") throw new Error("路径无效。");
    if (prefix && prefix !== ".") validateRelativePath(prefix);
    const offset = numberArg(args.offset, 0, 0);
    const { visible, excluded } = await this.entries();
    const isInScope = (entry: SnapshotEntry) =>
      (!prefix || prefix === "." || entry.path === prefix || entry.path.startsWith(prefix + "/")) &&
      (!fileFilter || entry.path.toLowerCase().includes(fileFilter));
    signal.throwIfAborted();
    if (!searching) {
      const files = visible.filter(isInScope), page = files.slice(offset, offset + 60);
      return JSON.stringify({ paths: page.map(f => f.path), nextOffset: files.length > offset + page.length ? offset + page.length : null });
    }
    const cacheKey = JSON.stringify([query, fileFilter, prefix]);
    let found = this.cachedSearches.get(cacheKey);
    if (!found) {
      const allowed: SnapshotEntry[] = [], denied = [...excluded];
      for (const entry of visible) {
        if (entry.size! <= MAX_FILE_BYTES && isInScope(entry)) allowed.push(entry);
        else denied.push(entry.path);
      }
      const matched = new Set(await this.git.grepSnapshot(this.snapshot.tree, query, allowed.map(f => f.path), denied, signal));
      found = allowed.filter(entry => matched.has(entry.path));
      if (this.cachedSearches.size >= 8) this.cachedSearches.delete(this.cachedSearches.keys().next().value!);
      this.cachedSearches.set(cacheKey, found);
    }
    const page = found.slice(offset, offset + 12);
    const { blobs, consumed } = await this.git.readSnapshotPage(page.map(f => f.hash), MAX_FILE_BYTES, SEARCH_PAGE_BYTES);
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let skipped = 0;
    for (const {path, hash} of page.slice(0, consumed)) {
      signal.throwIfAborted();
      const bytes = blobs.get(hash);
      const content = bytes && decodeText(bytes);
      if (content === undefined) { skipped++; continue; }
      const lines = content.split(/\r\n|\n|\r/);
      const line = lines.findIndex(value => value.toLowerCase().includes(query));
      if (line >= 0) {
        const value = lines[line]!;
        const start = Math.max(0, value.toLowerCase().indexOf(query) - 80);
        matches.push({ path, line: line + 1, text: value.slice(start, start + 240) });
      }
    }
    return JSON.stringify({ matches, matchedFiles: found.length, skipped, nextOffset: found.length > offset + consumed ? offset + consumed : null });
  }
}
