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

export type ReviewEvidence = ReviewHunk & {
  calls?: { side: 'old' | 'new'; line: number; target: string }[];
};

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

/** Inclusive, zero-based line indexes in the original unified hunk (both sides). */
export interface ReviewDescription {
  file: string;
  hunk: number;
  first: number;
  last: number;
  subject?: string;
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
  confirmed: boolean;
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
  short: string;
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

export interface FileReading {
  row: number;
  column: number;
  /** Wrapped line or annotation padding relative to the source row. */
  subrow?: number;
}

export interface ReviewReading {
  positions?: Record<string, FileReading>;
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
  return { text, short: Array.from(phrase(raw.short) || text.split(/[。！？\n]/)[0] || text).slice(0, 24).join(''), category: review ? '代码Review' : category === '讨论' || category === '代码修改' || category === '测试' ? category : '其他' };
}

export function parseReviewResult(
  kind: 'structure' | 'analysis',
  answer: string,
  evidence: ReadonlyMap<string, ReviewEvidence>,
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
    const notes: ReviewDescription[] = [];
    const invalid = new Map<string, { first: number; last: number }[]>();
    const ranges = new Map<string, ReviewDescription[]>();
    for (const item of raw.notes) {
      const { file, hunk, first, last, text: value } = record(item);
      if (typeof file !== 'string' || typeof hunk !== 'number' ||
          typeof first !== 'number' || typeof last !== 'number') continue;
      const key = JSON.stringify([file, hunk]), body = evidence.get(key);
      const text = phrase(value);
      if (!body || !text || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)) continue;
      if (first < 0 || last < first || last >= body.lines.length) {
        if (!invalid.has(key)) invalid.set(key, []);
        invalid.get(key)!.push({ first: Math.min(first, last), last: Math.max(first, last) });
        continue;
      }
      if (!ranges.has(key)) ranges.set(key, []);
      ranges.get(key)!.push({ file, hunk, first, last, text, subject: phrase(record(item).subject) || undefined });
    }
    for (const { file, hunk } of coverage.included) {
      const key = JSON.stringify([file, hunk]), body = evidence.get(key);
      if (!body) continue;
      // Identical spans describe one section. Reject ambiguous overlaps, keeping
      // unrelated changes in the same hunk usable.
      const candidates = [...new Map((ranges.get(key) ?? []).map(note =>
        [note.first + '/' + note.last, note])).values()].sort((a, b) => a.first - b.first || a.last - b.last);
      let row = 0;
      const gap = (end: number, reason: string) => {
        while (row < end) {
          if (!/^[+-]/.test(body.lines[row]!.text)) { row++; continue; }
          const outside = (i: number) => invalid.get(key)?.some(range => range.first <= i && range.last >= i) ?? false;
          const first = row++, bad = outside(first);
          while (row < end && /^[+-]/.test(body.lines[row]!.text) && outside(row) === bad) row++;
          notes.push({ file, hunk, first, last: row - 1, text: bad ? '模型说明范围越界，无法核对此处修改' : reason });
        }
      };
      for (let i = 0; i < candidates.length; i++) {
        const note = candidates[i]!;
        gap(note.first, '该处修改缺少可核对的说明');
        let last = note.last;
        let j = i;
        while (candidates[j + 1] && candidates[j + 1]!.first <= last)
          last = Math.max(last, candidates[++j]!.last);
        if (j > i) gap(last + 1, '模型说明范围重叠，无法对应此处修改');
        else {
          if (body.lines.slice(note.first, last + 1).some(line => /^[+-]/.test(line.text))) notes.push(note);
          row = last + 1;
        }
        i = j;
      }
      gap(body.lines.length, '该处修改缺少可核对的说明');
    }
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
    if (anchor && ids.has(from) && ids.has(to) && kind) {
      const source = symbols.find(symbol => symbol.id === from)!;
      const target = symbols.find(symbol => symbol.id === to)!;
      const quote = phrase(row.quote);
      const body = evidence.get(JSON.stringify([anchor.file, anchor.hunk]))!;
      const lines = body.lines;
      const witness = lines.filter(line => line[anchor.side] !== undefined &&
        line[anchor.side]! >= anchor.start && line[anchor.side]! <= anchor.end).map(line => line.text.slice(1)).join('\n');
      const memberName = (symbol: ReviewSymbol) => symbol.name.split('(')[0]!.trim().split(/\s+|::/).pop();
      const targetName = target.group + '::' + memberName(target);
      const confirmed = !!quote && witness.includes(quote) && source.anchor.file === anchor.file &&
        source.anchor.hunk === anchor.hunk && source.anchor.side === anchor.side &&
        source.anchor.start <= anchor.start && source.anchor.end >= anchor.end &&
        symbols.filter(s => s.group === target.group && memberName(s) === memberName(target)).length === 1 &&
        !!body.calls?.some(call => call.side === anchor.side && call.line >= anchor.start &&
          call.line <= anchor.end && call.target === targetName);
      relations.push({ from, to, anchor, kind, detail, confirmed });
    }
    else if (from || to) unresolved.push(from + ' → ' + to + ' · 关系位置或端点无法核对');
  }
  return { symbols, relations, unresolved, coverage };
}
