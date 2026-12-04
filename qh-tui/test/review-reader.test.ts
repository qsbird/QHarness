import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor, ProcessTerminal, TuiAltScreen, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { qualifiedCalls } from '../src/workspace.js';
import { editorTheme } from '../src/tui.js';
import { CodeReviewView, type CodeReviewPort } from '../src/code-review-view.js';
import { parsePatch, parseReviewResult, type AnalysisResult, type ReviewReading, type StructureResult } from '../src/code-review.js';
import { annotatedRows, patchRows } from '../src/review-diff.js';
import { classCards, graphLines } from '../src/review-graph.js';

const patch = parsePatch(['@@ -1,5 +1,3 @@', '-CONST', ' unchanged', '-oldFn()', '+newFn()', ' divider', '-removedFn()',
  '@@ -90 +91 @@', '-oldTail', '+newTail'].join('\n'));
const file = 'src/part05.ts';
const note = (first: number, last: number, text: string) => ({ file, hunk: 0, first, last, text });
function analysis(notes: unknown[], path = file) {
  const evidence = new Map(patch.hunks.map((hunk, i) => [JSON.stringify([path, i]), hunk]));
  const coverage = { included: [{ file: path, hunk: 0 }], omitted: [{ file: path, hunk: 1, reason: '超出模型输入范围' }], fileCount: 14 };
  return parseReviewResult('analysis', JSON.stringify({ overview: '本轮概要', notes }), evidence, coverage) as AnalysisResult;
}

test('mixed-side segments align at their first display row and leave room for a longer note', () => {
  const result = analysis([note(0, 0, '移除常量。'.repeat(6)), note(2, 3, '替换函数'), note(5, 5, '删除旧函数')]);
  const rows = annotatedRows(patchRows(patch), file, result, 40, 16, 0, false);
  const at = (source: string) => rows.findIndex(row => row.code.includes(source));
  assert.match(rows[at('CONST')]!.note, /移除常量/);
  assert.ok(at('unchanged') - at('CONST') > 1);
  assert.match(rows[at('oldFn')]!.note, /替换函数/);
  assert.match(rows[at('newFn')]!.continuation!, /续 · 替换函数/);
  assert.match(rows[at('removedFn')]!.note, /删除旧函数/);
  assert.match(rows[at('oldTail')]!.note, /超出模型/);
  const inline = annotatedRows(patchRows(patch), file, result, 50, 50, 0, true).map(row => row.code);
  const line = (text: string) => inline.findIndex(row => row.includes(text));
  assert.ok(line('newFn') < line('替换函数') && line('替换函数') < line('removedFn'));
});

test('duplicates, overlap, missing rows and out-of-range replies leave each changed line explained once', () => {
  const result = analysis([note(0, 0, '常量'), note(0, 0, '常量'), note(2, 3, '函数'),
    note(3, 4, '重叠'), note(5, 99, '越界')]);
  for (const i of [0, 2, 3, 5]) assert.equal(result.notes.filter(n => n.first <= i && n.last >= i).length, 1);
  assert.match(result.notes.find(n => n.first === 2)!.text, /重叠/);
  assert.match(result.notes.find(n => n.first === 5)!.text, /越界/);
});

test('F5 source evidence excludes strings and comments that begin before the excerpt', () => {
  const source = [
    '/*', 'Widget::make();', '*/', 'log("Widget::make()");', '// Widget::make();',
    'auto raw = R"tag(', 'Widget::make();', ')tag";', '  return ns::Widget::make();',
  ].join('\n');
  assert.deepEqual(qualifiedCalls(source, 2, 8), [{ line: 9, target: 'ns::Widget::make' }]);
});

test('file-level explanations distinguish binary and permission diffs', () => {
  for (const [headers, reason] of [
    ['Binary files a/a and b/a differ', '二进制内容变更'],
    ['old mode 100644\nnew mode 100755', '文件权限或类型变更'],
  ]) {
    const rows = patchRows(parsePatch(headers));
    assert.match(annotatedRows(rows, 'a', analysis([]), 48, 48, 0, false)[0]!.note, new RegExp(reason));
  }
});

test('class cards keep members inside frames, reveal directional routes and fit narrow terminals', () => {
  const anchor = { file, hunk: 0, side: 'old' as const, start: 1, end: 1 };
  const data: StructureResult = {
    coverage: { included: [], omitted: [], fileCount: 1 }, unresolved: [],
    symbols: ['源类', '目标'].map((group, i) => ({ group, id: String(i), name: 'method' + i + '()',
      change: 'M', purpose: '用途', anchor })),
    relations: [{ from: '0', to: '1', kind: '调用', detail: '', anchor, confirmed: false }],
  };
  const cards = classCards(data.symbols);
  const initial = graphLines(data, cards, 0, 0, false, 72, 12).join('\n');
  assert.match(initial, /┌─.*┐.*┌─.*┐/);
  assert.match(initial, /│.*M method.*│/);
  assert.doesNotMatch(initial, /调用|[▶◀]/);
  const routes = graphLines(data, cards, 0, 0, true, 72, 12);
  assert.match(routes.join('\n'), /推断 调用/);
  assert.match(routes.join('\n'), /[▶◀]/);
  assert.ok(routes.every(line => visibleWidth(line) <= 72));
  assert.match(graphLines(data, cards, 1, 0, false, 26, 9).join('\n'), new RegExp(cards[1]!.name));
  assert.match(graphLines(data, cards, 1, 0, true, 26, 9).join('\n'), /屏外/);
});

test('keyboard reader restores per-file positions, F6 draft, F7 alignment and half-page scrolling', async () => {
  const files = Array.from({ length: 14 }, (_, i) => ({ path: 'src/part' + String(i + 1).padStart(2, '0') + '.ts',
    oldMode: '100644', mode: '100644', oldOid: 'a', oid: 'b' }));
  const review = { originalId: 'original', pathId: 'branch', nodeId: 'review', files };
  const data = analysis([note(0, 0, '去除常量'), note(2, 3, '替换函数'), note(5, 5, '删除函数')]);
  let saved: ReviewReading | undefined;
  let analyses = 0;
  const app: CodeReviewPort = {
    active: () => ({ pathId: 'branch', turnId: 'review' }), busy: false, openCodeReview: async () => review,
    reviewPatch: async () => patch, reviewStructure: () => ({ pending: true }),
    reviewAnalysis: (_review, retry, path) => {
      if (retry && path) analyses++;
      return { pending: false, value: path ? undefined : data };
    },
    reviewHistory: () => [], preview: () => ({ transcript: '' }), reviewReading: () => saved,
    saveReviewReading: (_, value) => { saved = value; }, sendCodeReview: async () => {}, stop: async () => {},
  };
  const create = () => new CodeReviewView(app, review, new Editor(new TuiAltScreen(new ProcessTerminal()), editorTheme), () => {}, () => {});
  let view = create();
  const draw = (w = 128, h = 12) => stripTerminalSequences(view.render(w, h).join('\n'));
  const keys = async (...inputs: string[]) => { for (const input of inputs) await view.key(input); };
  const f2 = '\x1bOQ', f6 = '\x1b[17~', f7 = '\x1b[18~', f8 = '\x1b[19~';
  await keys('j', '[', 'n', ']', f2, 'part12', '\x1b');
  assert.ok(view.editing);
  await keys(f2, 'part05', '\r', f7);
  const initial = draw();
  for (const [code, note] of [['CONST', '去除常量'], ['oldFn', '替换函数'], ['removedFn', '删除函数']])
    assert.ok(initial.split('\n').some(line => line.includes(code!) && line.includes(note!)));
  await keys('j'); assert.match(draw().split('\n')[1]!, /newFn.*续/);
  await keys(f8, f2, 'src\\part12', '\r');
  assert.match(draw(), /12\/14.*part12/);
  await keys(f2, '05', '\r'); assert.match(draw().split('\n')[1]!, /newFn.*续/);
  draw(128, 7);
  await keys('\x1b[6~'); assert.match(draw(128, 7).split('\n')[1]!, /@@ -90/);
  await keys('p'); assert.match(draw().split('\n')[1]!, /@@ -1,/);
  await keys('n'); assert.match(draw().split('\n')[1]!, /@@ -90/);
  await keys('c', '\r', '\x1b'); assert.equal(analyses, 1);
  await keys(f6); assert.match(draw(), /j\[n\]/);
  view.dispose(); view = create(); await keys(f7); assert.match(draw().split('\n')[1]!, /@@ -90/);
  assert.ok(draw(60).includes('超出模型'));
  view.dispose();
});
