import { replaceControlCharacters, sliceByColumn, stripTerminalSequences, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { AnalysisResult, ReviewLine, ReviewPatch } from './code-review.js';

export type DiffRow = ReviewLine & { hunk?: number; index?: number };
export interface DisplayRow {
  source: number;
  subrow: number;
  code: string;
  note: string;
  continuation?: string;
}

export function plain(text: string) {
  return stripTerminalSequences(text).split(/\r?\n/).map(replaceControlCharacters).join('\n');
}

export function patchRows(patch: ReviewPatch): DiffRow[] {
  return [
    ...patch.headers.map(text => ({ text })),
    ...patch.hunks.flatMap((hunk, number) => [
      { text: hunk.header, hunk: number },
      ...hunk.lines.map((line, index) => ({ ...line, hunk: number, index })),
      ...(hunk.followingHeaders ?? []).map(text => ({ text })),
    ]),
  ];
}

export function codeLines(row: DiffRow, width: number, column: number, wrap: boolean) {
  const text = plain(row.text).replaceAll('\t', '    ');
  const numbered = row.index !== undefined;
  const number = (n?: number) => (n?.toString() ?? '').padStart(4);
  const prefix = numbered ? number(row.old) + ' ' + number(row.new) + ' ' : '';
  const room = Math.max(1, width - prefix.length);
  const clipped = sliceByColumn(text, column, wrap ? Math.max(room, text.length * 2) : room);
  const lines = wrap ? wrapTextWithAnsi(clipped, room) : [clipped];
  const color = row.index === undefined ? 36 : row.text.startsWith('+') ? 32 : row.text.startsWith('-') ? 31 : 39;
  return lines.map((line, i) => (i ? ' '.repeat(prefix.length) : prefix) + '\x1b[' + color + 'm' + line + '\x1b[39m');
}

/** Lay out one file once per width/result. Every screen line retains its source
 * row, including wrapped explanations and padding after a one-line change. */
export function annotatedRows(rows: DiffRow[], file: string, data: AnalysisResult, left: number,
  right: number, column: number, inline: boolean): DisplayRow[] {
  const starts = new Map(data.notes.filter(note => note.file === file).map(note =>
    [note.hunk + '/' + note.first, note]));
  const omitted = new Map(data.coverage.omitted.filter(item => item.file === file).map(item => [item.hunk, item.reason]));
  const result: DisplayRow[] = [];
  const hasHunks = rows.some(row => row.hunk !== undefined);
  for (let first = 0; first < rows.length;) {
    const row = rows[first]!;
    const span = starts.get(row.hunk + '/' + row.index);
    let end = span ? first + span.last - span.first : first;
    let reason = '';
    if (!span && row.index !== undefined && /^[+-]/.test(row.text)) {
      reason = omitted.get(row.hunk) ?? omitted.get(undefined) ?? '该处修改缺少可核对的说明';
      while (end + 1 < rows.length) {
        const next = rows[end + 1]!;
        if (next.hunk !== row.hunk || next.index === undefined || !/^[+-]/.test(next.text) ||
            starts.has(next.hunk + '/' + next.index)) break;
        end++;
      }
    }
    if (!hasHunks && first === 0) {
      const header = rows.map(item => item.text).join('\n');
      const type = /Binary files |GIT binary patch/.test(header) ? '二进制内容变更'
        : /old mode .*\nnew mode /.test(header) ? '文件权限或类型变更'
        : /new file mode /.test(header) ? '新增文件，无文本变更块'
        : /deleted file mode /.test(header) ? '删除文件，无文本变更块' : '无文本变更块';
      reason = '文件级变化 · ' + type;
    }
    const explanation = plain(span?.text ?? reason);
    const notes = explanation ? wrapTextWithAnsi('▏' + explanation, Math.max(1, right)) : [];
    const start = result.length;
    for (let i = first; i <= end; i++) {
      for (const [subrow, code] of codeLines(rows[i]!, left, column, true).entries())
        result.push({ source: i, subrow, code, note: '' });
    }
    for (const [i, note] of notes.entries()) {
      if (!inline && start + i < result.length) result[start + i]!.note = note;
      else {
        const prev = result.at(-1)!;
        result.push({ source: end, subrow: prev.subrow + 1, code: inline ? note : '', note: inline ? '' : note });
      }
    }
    if (explanation && !inline) {
      const label = '续 · ' + (span?.subject ? plain(span.subject) + ' · ' : '') + explanation.replace(/\s+/g, ' ');
      for (let i = start + notes.length; i < result.length; i++) result[i]!.continuation = label;
    }
    first = end + 1;
  }
  return result;
}

export function displayIndex(rows: DisplayRow[], source: number, subrow: number) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1, line = rows[mid]!;
    if (line.source < source || (line.source === source && line.subrow <= subrow)) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}
