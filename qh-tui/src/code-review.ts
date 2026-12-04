export interface ReviewFile {
  path: string;
  oldMode: string;
  mode: string;
  oldOid: string;
  oid: string;
}

export interface ReviewLine {
  text: string;
  old?: number;
  new?: number;
}

export interface ReviewHunk {
  header: string;
  lines: ReviewLine[];
  followingHeaders?: string[];
}

export interface ReviewPatch {
  headers: string[];
  hunks: ReviewHunk[];
}

export interface CodeAnchor {
  file: string;
  hunk: number;
  side: 'old' | 'new';
  start: number;
  end: number;
}

export function parsePatch(patch: string): ReviewPatch {
  const result: ReviewPatch = { headers: [], hunks: [] };
  let headers = result.headers;
  let hunk: ReviewHunk | undefined;
  let old = 0, next = 0;
  for (const line of patch ? patch.split('\n') : []) {
    if (line.startsWith('diff --git ') && hunk) {
      headers = hunk.followingHeaders = [];
      hunk = undefined;
    }
    const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (range) {
      old = Number(range[1]);
      next = Number(range[2]);
      hunk = { header: line, lines: [] };
      result.hunks.push(hunk);
    } else if (!hunk) headers.push(line);
    else if (line.startsWith('+')) hunk.lines.push({ text: line, new: next++ });
    else if (line.startsWith('-')) hunk.lines.push({ text: line, old: old++ });
    else if (line.startsWith(' ')) hunk.lines.push({ text: line, old: old++, new: next++ });
    else hunk.lines.push({ text: line });
  }
  return result;
}

export interface ReviewDescription {
  anchor: CodeAnchor;
  text: string;
}

export interface ReviewSymbol {
  id: string;
  group: string;
  name: string;
  change: 'A' | 'M' | 'D';
  purpose: string;
  anchor: CodeAnchor;
}

export interface ReviewRelation {
  from: string;
  to: string;
  kind: string;
  detail: string;
  anchor: CodeAnchor;
}

export interface Coverage {
  included: { file: string; hunk: number }[];
  omitted: { file: string; hunk?: number; reason: string }[];
  fileCount: number;
}

export interface StructureResult {
  symbols: ReviewSymbol[];
  relations: ReviewRelation[];
  unresolved: string[];
  coverage: Coverage;
}

export interface AnalysisResult {
  overview: string;
  notes: ReviewDescription[];
  coverage: Coverage;
}

export interface NodeIntroduction {
  category: '讨论' | '代码修改' | '测试' | '其他' | '代码Review';
  text: string;
}

export interface BackgroundResult<T> {
  value?: T;
  pending: boolean;
  error?: string;
}

export interface CodeReview {
  originalId: string;
  nodeId: string;
  pathId: string;
  files: ReviewFile[];
}

export interface ReviewReading {
  file: string;
  anchor?: CodeAnchor;
  draft: string;
  row?: number;
  column?: number;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const items = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const phrase = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 1500) : '';

export function modelJson(answer: string) {
  const data: unknown = JSON.parse(answer.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ''));
  const result = record(data);
  if (!Object.keys(result).length) throw Error('模型未返回结构化结果');
  return result;
}

export function parseIntroduction(answer: string, review: boolean): NodeIntroduction {
  const raw = modelJson(answer);
  const text = phrase(raw.text);
  if (!text) throw Error('模型未返回简介');
  const category = raw.category;
  return { text, category: review ? '代码Review' : category === '讨论' || category === '代码修改' || category === '测试' ? category : '其他' };
}

export function parseReviewResult(
  kind: 'structure' | 'analysis',
  answer: string,
  evidence: ReadonlyMap<string, ReviewHunk>,
  coverage: Coverage
): StructureResult | AnalysisResult {
  const raw = modelJson(answer);
  const point = (value: unknown): CodeAnchor | undefined => {
    const { file, hunk, side, start, end } = record(value);
    if (typeof file !== 'string' || typeof hunk !== 'number' || (side !== 'old' && side !== 'new') ||
        typeof start !== 'number' || typeof end !== 'number' ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return;
    const anchor = evidence.get(JSON.stringify([file, hunk]));
    const lines = anchor?.lines.map(line => line[side]).filter((line): line is number => line !== undefined);
    if (lines?.length && start >= lines[0]! && end <= lines.at(-1)!) return { file, hunk, side, start, end };
  };
  if (kind === 'analysis') {
    const overview = phrase(raw.overview);
    if (!overview || !Array.isArray(raw.notes)) throw Error('模型未返回概要或代码说明');
    const notes = items(raw.notes).flatMap(item => {
      const row = record(item), anchor = point(row.anchor), text = phrase(row.text);
      return anchor && text ? [{ anchor, text }] : [];
    });
    if (raw.notes.length && !notes.length) throw Error('模型说明的代码位置均无法核对');
    return { overview, notes, coverage };
  }
  if (!Array.isArray(raw.symbols) || !Array.isArray(raw.relations)) throw Error('模型未返回符号清单或关系');
  const ids = new Set<string>();
  const unresolved = items(raw.unresolved).map(phrase).filter(Boolean);
  const symbols: ReviewSymbol[] = [];
  for (const item of raw.symbols) {
    const row = record(item), anchor = point(row.anchor);
    const id = phrase(row.id), name = phrase(row.name), purpose = phrase(row.purpose);
    const change = row.change;
    if (!anchor || !id || ids.has(id) || !name || !purpose || (change !== 'A' && change !== 'M' && change !== 'D')) {
      unresolved.push(name ? name + ' · 符号位置或标识无法核对' : '一个符号缺少可核对的位置或标识');
      continue;
    }
    ids.add(id);
    symbols.push({ id, anchor, name, purpose, change, group: phrase(row.group) || anchor.file });
  }
  const relations: ReviewRelation[] = [];
  for (const item of raw.relations) {
    const row = record(item), from = phrase(row.from), to = phrase(row.to);
    const anchor = point(row.anchor), kind = phrase(row.kind), detail = phrase(row.detail);
    if (anchor && ids.has(from) && ids.has(to) && kind) relations.push({ from, to, anchor, kind, detail });
    else if (from || to) unresolved.push(from + ' → ' + to + ' · 关系位置或端点无法核对');
  }
  return { symbols, relations, unresolved, coverage };
}
