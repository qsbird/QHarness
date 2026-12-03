import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutRounds, type RoundRow } from '../src/round-tree.js';
import type { Turn } from '../src/store.js';

function turn(id: string, parent: string | null, pathId: string, text: string, kind: Turn['kind'] = 'chat'): Turn {
  return { id, parent, pathId, kind, text, answer: '', before: '', after: '', preAnchor: null, anchor: null };
}

const nested = [
  turn('r', null, 'A', '起点', 'root'),
  turn('a1', 'r', 'A', '先定存储层'),
  turn('a2', 'a1', 'A', '使用 Git'),
  turn('a3', 'a2', 'A', '验证暂存区'),
  turn('c3', 'a2', 'C', '手改记录', 'sync'),
  turn('c4', 'c3', 'C', '比较两次读取'),
  turn('b2', 'a1', 'B', '拷贝工作区'),
  turn('b3', 'b2', 'B', '中止复制', 'aborted'),
];
const tips = [{ id: 'A', tip: 'a3' }, { id: 'B', tip: 'b3' }, { id: 'C', tip: 'c4' }];

const frame = (rows: RoundRow[]) => rows.flatMap(row => [
  ...(row.connector ? [row.connector] : []), row.prefix + (row.fork ? '◆ ' : '○ ') + row.turn.text,
]);

test('A0 to A3 is a single chain and only A3 splits into A4 and B4', () => {
  const turns = Array.from({ length: 9 }, (_, i) =>
    turn('A' + i, i ? 'A' + (i - 1) : null, 'A', 'A' + i, i ? 'chat' : 'root'));
  turns.push(turn('B4', 'A3', 'B', 'B4'));
  const rows = layoutRounds(turns, [{ id: 'A', tip: 'A8' }, { id: 'B', tip: 'B4' }]);
  assert.deepEqual(frame(rows), [
    '○ A0', '│', '○ A1', '│', '○ A2', '│', '◆ A3',
    '│', '├─○ A4', '│ │', '│ ○ A5', '│ │', '│ ○ A6', '│ │', '│ ○ A7', '│ │', '│ ○ A8',
    '│', '╰─○ B4',
  ]);
});

test('nested forks keep the open ancestor rails connected until their final child', () => {
  const rows = layoutRounds(nested, tips);
  assert.deepEqual(frame(rows), [
    '○ 起点', '│', '◆ 先定存储层', '│', '├─◆ 使用 Git',
    '│ │', '│ ├─○ 验证暂存区', '│ │', '│ ╰─○ 手改记录',
    '│   │', '│   ○ 比较两次读取', '│', '╰─○ 拷贝工作区', '  │', '  ○ 中止复制',
  ]);
  assert.deepEqual(rows.map(row => row.round), [0, 1, 2, 3, 2, 3, 2, 3]);
});

test('empty paths remain separate selectable tips on the same turn, before its first real child', () => {
  const turns = nested.slice(0, 3);
  const rows = layoutRounds(turns, [{ id: 'A', tip: 'a2' }, { id: 'B', tip: 'a1' }, { id: 'C', tip: 'a1' }]);
  assert.deepEqual(rows.map(r => [r.turn.id, r.pathId, r.prefix]), [
    ['r', 'A', ''], ['a1', 'A', ''], ['a1', 'B', '├─'], ['a1', 'C', '├─'], ['a2', 'A', '╰─'],
  ]);
  assert.equal(rows[1]!.fork, true);
  for (const row of rows.slice(2, 4)) {
    assert.equal(row.alias, true);
    assert.equal(row.round, 1);
    assert.equal(row.turn, turns[1]);
    assert.equal(row.hasChildren, false);
  }
  const folded = layoutRounds(turns, [{ id: 'A', tip: 'a2' }, { id: 'B', tip: 'a1' }], new Set(['a1']));
  assert.deepEqual(folded.map(r => r.turn.id), ['r', 'a1']);
  assert.equal(folded[1]!.hasChildren, true);
});

test('folding a subtree preserves its fork and the following sibling with no dangling rail', () => {
  const rows = layoutRounds(nested, tips, new Set(['a2']));
  assert.deepEqual(frame(rows), [
    '○ 起点', '│', '◆ 先定存储层', '│', '├─◆ 使用 Git',
    '│', '╰─○ 拷贝工作区', '  │', '  ○ 中止复制',
  ]);
  assert.equal(rows[2]!.hasChildren, true);
});

test('a path still parked on the parent counts as a fork even with a single child', () => {
  const turns = [nested[0]!, nested[1]!, nested[6]!];
  const rows = layoutRounds(turns, [{ id: 'A', tip: 'a1' }, { id: 'B', tip: 'b2' }]);
  assert.deepEqual(frame(rows), ['○ 起点', '│', '◆ 先定存储层', '│', '╰─○ 拷贝工作区']);
});

test('deep linear history uses a fixed width spine without recursive calls', () => {
  const turns = Array.from({ length: 12000 }, (_, i) =>
    turn(String(i), i ? String(i - 1) : null, 'A', '轮次', i ? 'chat' : 'root'));
  const rows = layoutRounds(turns, [{ id: 'A', tip: '11999' }]);
  assert.equal(rows.length, 12000);
  assert.ok(rows.every(r => r.prefix === '' && !r.fork));
  assert.equal(rows.at(-1)!.round, 11999);
  assert.equal(rows.at(-1)!.connector, '│');
});
