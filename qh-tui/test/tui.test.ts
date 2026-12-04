import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor, ProcessTerminal, TuiAltScreen, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { nativeStopActions, visibleHistory } from '../src/native-ui.js';
import { Store } from '../src/store.js';
import { Workbench, destinationLine, editorTheme, type WorkbenchPort } from '../src/tui.js';

function setup() {
  const make = (id: string, parent: string | null, pathId: string) => ({
    id,
    parent,
    pathId,
    kind: parent ? ('chat' as const) : ('root' as const),
    text: 'question-' + id,
    answer: 'answer-' + id,
    before: 'pre',
    after: 'post',
    preAnchor: null,
    anchor: id,
  });
  const turns = [make('base', null, 'A'), make('a2', 'base', 'A'), make('b2', 'base', 'B')];
  let active = { pathId: 'A', turnId: 'a2', ref: 'main', snapshot: 'post', anchor: 'a2' };
  const paths = [
    { id: 'A', ref: 'main', tip: 'a2' },
    { id: 'B', ref: 'qharness/B', tip: 'b2' },
  ];
  const calls: string[] = [];
  const app: WorkbenchPort = {
    active: () => active,
    turns: () => turns,
    paths: () => paths,
    busy: false,
    preview: (id) => ({ turn: turns.find((t) => t.id === id)!, transcript: 'evidence-' + id, sources: [] }),
    activate: async (id, boundary, options) => {
      calls.push(`activate ${id} ${boundary} ${!!options?.stop}`);
      const pathId = turns.find((t) => t.id === id)!.pathId;
      active = { ...active, turnId: id, pathId, ref: paths.find((p) => p.id === pathId)!.ref };
      return { prefill: boundary === 'before' ? 'rewrite-me' : '' };
    },
    prepareMerge: async (s, t) => ({
      id: 'draft',
      source: s,
      target: t,
      sourcePathId: 'B',
      targetPathId: 'A',
      targetTipAtReview: 'a2',
      candidates: [
        { id: 'x', state: 'new', text: 'known result', sources: ['b2'] },
        { id: 'y', state: 'adopted', text: 'older judgment', sources: ['b2'] },
      ],
    }),
    sendReviewedMerge: async (id, t, items, stale) => {
      calls.push([id, t, items.join(','), stale].join('|'));
    },
    recover: async () => {},
    issue: () => null,
    recoveryChoices: () => [],
    watchError: () => null,
    readyDrafts: () => [],
  };
  const tui = new TuiAltScreen(new ProcessTerminal());
  const editor = new Editor(tui, editorTheme);
  const exits: Array<{ prefill: string } | undefined> = [];
  const view = new Workbench(
    app,
    editor,
    () => 20,
    () => {},
    (result) => exits.push(result)
  );
  const screen = () => stripTerminalSequences(view.render(110).join('\n'));
  return { view, app, calls, screen, editor, paths, exits };
}

test('tree returns to the native editor without changing the send target or draft', async () => {
  const { view, screen, exits, calls, app } = setup();
  await view.key('\x1b[B');
  assert.match(screen(), /answer-b2/);
  assert.doesNotMatch(screen(), /evidence-b2/);
  assert.equal(app.active().turnId, 'a2');
  await view.key('\x1b');
  assert.deepEqual(exits, [undefined]);
  assert.deepEqual(calls, []);
});

test('tree separates category, short progress and current location and remembers the preview mode', async () => {
  const { app, screen, view, exits } = setup();
  let requests = 0;
  app.cachedIntroduction = id => ({ pending: false, value: {
    category: id === 'a2' ? '测试' : '讨论', short: '验证空模型', text: '模型执行结果已经汇总',
  } });
  app.nodeIntroduction = () => { requests++; return undefined; };
  const selectedLine = () => screen().split('\n').find(row => row.startsWith('›'))!.split(' │ ')[0]!;
  assert.match(selectedLine(), /◉ .*▲ A1 .*验证空模型/);
  assert.match(screen(), /模型执行结果已经汇总/);
  await view.key('t');
  await view.key('\x1b[B');
  assert.match(selectedLine(), /○ B1 .*验证空模型/);
  assert.match(screen(), /\[原文\].*\n[^\n]*回答/);
  assert.doesNotMatch(screen(), /模型执行结果已经汇总/);
  await view.key('\x14');
  assert.match(screen(), /evidence-b2/);
  await view.key('\x1b');
  assert.match(screen(), /\[原文\]/);
  assert.equal(exits.length, 0);
  assert.equal(requests, 0);
});

test('the cursor, send destination and Chinese question remain readable across the split-pane breakpoint', async () => {
  const { app, view, paths, calls } = setup();
  paths[1]!.ref = 'qharness/7eac39bc-94f8-432d-b989-78ded027add3';
  const [a, b] = app.turns().slice(1);
  a!.text = '检索原文';
  b!.text = '比较索引🔍';
  b!.answer = '正文证据';
  await view.key('\x1b[B');
  for (const width of [48, 80, 87, 88, 110, 150]) {
    const rows = view.render(width).map(stripTerminalSequences);
    const screen = rows.join('\n');
    assert.ok(rows.every(row => visibleWidth(row) <= width), 'terminal width ' + width);
    assert.match(screen, /发送到\s+A1\b/);
    assert.match(screen, /正文证据/);
    const source = rows.find(row => /◉ .*○ A1\b/.test(row));
    const cursor = rows.find(row => /› .*B1\b/.test(row));
    assert.ok(source && cursor && source !== cursor, 'independent markers at width ' + width);
    assert.doesNotMatch(cursor.split(' │ ').at(0)!, /qharness\/|7eac39bc/);
    assert.match(cursor.split(' │ ')[0]!, /○ B1.*比较索引/);
    const first = rows.findIndex(row => /预览\s+B1\b/.test(row));
    assert.ok(first >= 0, screen);
    const header = rows[first]!;
    const column = visibleWidth(header.slice(0, header.indexOf('预览')));
    if (width >= 88) assert.ok(column > width / 4, 'right-hand preview header at width ' + width);
    else assert.ok(first > rows.indexOf(cursor), 'stacked preview below the selected row at width ' + width);
  }
  assert.deepEqual(calls, []);
  assert.equal(app.active().turnId, 'a2');
});

test('folds hide descendants without moving the send target and evidence jumps reopen its ancestors', async () => {
  const { app, view, screen, paths, calls } = setup();
  const turns = [...app.turns()];
  const b = { ...turns[2]!, id: 'b3', parent: 'b2', text: '隐藏的来源', answer: '来自隐藏轮次的结果' };
  app.turns = () => [...turns, b];
  paths[1]!.tip = b.id;
  const preview = app.preview;
  app.preview = id => id === b.id
    ? { turn: b, transcript: '来自隐藏轮次的结果', sources: [] }
    : { ...preview(id), sources: id === 'a2' ? [b.id] : [] };

  await view.key('\x1b[H');
  await view.key(' ');
  assert.match(screen(), /发送到\s+A1\b/);
  assert.doesNotMatch(screen(), /◉ .*○ A1\b|○ B2\b/);
  await view.key(' ');
  assert.match(screen(), /○ B2\b/);

  await view.key('\x1b[B');
  await view.key('\x1b[B');
  await view.key(' ');
  assert.doesNotMatch(screen(), /○ B2\b/);
  await view.key('\x1b[A');
  await view.key('e');
  await view.key('\r');
  assert.match(screen(), /预览\s+B2\b/);
  assert.match(screen(), /来自隐藏轮次的结果/);
  assert.match(screen(), /发送到\s+A1\b/);
  assert.equal(app.active().turnId, 'a2');
  assert.deepEqual(calls, []);
});

test('browsing reuses the tree until a project change and keeps linear history readable', async () => {
  const { view, app, screen } = setup();
  const turns = [...app.turns()];
  const paths = [...app.paths()];
  const append = (id: string) => {
    turns.push({ ...turns[1]!, id, parent: paths[0]!.tip, text: 'question-' + id, answer: 'answer-' + id });
    paths[0] = { ...paths[0]!, tip: id };
  };
  for (let i = 3; i <= 200; i++) append('a' + i);
  let turnReads = 0;
  let pathReads = 0;
  app.turns = () => {
    turnReads++;
    return turns;
  };
  app.paths = () => {
    pathReads++;
    return paths;
  };
  app.preview = (id) => ({ turn: turns.find((t) => t.id === id)!, transcript: 'evidence-' + id, sources: [] });
  screen();
  await view.key('\x1b[F'); // B is the last sibling following A's history.
  await view.key('\x1b[A');
  const tip = screen();
  assert.match(tip, /question-a200/);
  assert.match(tip, /answer-a200/);
  view.invalidate(); // A terminal resize does not change the stored history.
  screen();
  assert.deepEqual([turnReads, pathReads], [1, 1]);
  append('a201');
  view.change();
  await view.key('\x1b[B');
  assert.match(screen(), /answer-a201/);
  assert.deepEqual([turnReads, pathReads], [2, 2]);
  assert.equal(app.active().turnId, 'a2');
});

test('switching during a task requires explicit stop and switch', async () => {
  const { view, app, calls, screen, exits } = setup();
  await view.key('\x1b[B');
  app.busy = true;
  await view.key('\r');
  assert.match(screen(), /停止并切换/);
  await view.key('\x1b');
  assert.deepEqual(calls, []);
  await view.key('r');
  await view.key('y');
  assert.deepEqual(calls, ['activate b2 before true']);
  assert.deepEqual(exits, [{ prefill: 'rewrite-me' }]);
});

test('Review shows actual final text and requires a choice when target advances', async () => {
  const { view, screen, editor, calls, paths } = setup();
  await view.key('\x1b[B');
  await view.key('m');
  await view.key('\x1b[A');
  await view.key('m');
  assert.match(screen(), /known result/);
  assert.doesNotMatch(screen(), /older judgment/);
  await view.key('c');
  assert.match(screen(), /分支对照/);
  assert.match(screen(), /evidence-b2/);
  assert.match(screen(), /evidence-a2/);
  await view.key('\x1b');
  await view.key('e');
  await view.key('\r');
  assert.match(screen(), /answer-b2/);
  await view.key('\x14');
  assert.match(screen(), /evidence-b2/);
  assert.deepEqual(calls, []);
  await view.key('\x1b');
  await view.key('\x1b');
  await view.key('\x1b');
  await view.key(' ');
  await view.key('\r');
  editor.setText('我的原文\n第二行');
  paths[0]!.tip = 'a3';
  await view.key('\r');
  assert.deepEqual(calls, []);
  assert.match(screen(), /最新/);
  await view.key('1');
  assert.deepEqual(calls, ['draft|我的原文\n第二行|x|latest']);
});

test('narrow display pages the answer to its end and back without moving either position', async () => {
  const { view, app } = setup();
  app.turns()[1]!.answer = Array.from({ length: 45 }, (_, i) => 'answer-line-' + i).join('\n');
  const narrow = () => stripTerminalSequences(view.render(22).join('\n'));
  assert.match(narrow(), /F1 键位/);
  assert.match(narrow(), /answer-line-0/);
  await view.key('\x1b[6~');
  assert.doesNotMatch(narrow(), /answer-line-0/);
  for (let n = 0; n < 10; n++) { await view.key(']'); narrow(); }
  assert.match(narrow(), /answer-line-44/);
  for (let n = 0; n < 10; n++) { await view.key('['); narrow(); }
  assert.match(narrow(), /answer-line-0/);
  assert.equal(app.active().turnId, 'a2');
  await view.key('\x1bOP');
  assert.match(narrow(), /←→ 平移/);
  await view.key('\x1b');
  assert.match(narrow(), /轮次树/);
});

test('wheel over the preview scrolls wrapped answer lines independently of the tree', () => {
  const { view, app, screen } = setup();
  app.turns()[1]!.answer = Array.from({ length: 80 }, (_, i) => 'body-' + i).join('\n');
  assert.match(screen(), /body-0\b/);
  const wheel = { type: 'wheel', button: 'none', x: 80, y: 5, screenX: 80, screenY: 5,
    width: 110, height: 20, shift: false, alt: false, ctrl: false, wheelDelta: 10 } as const;
  assert.equal(view.handleMouse({ ...wheel, x: 3 }), undefined);
  assert.ok(view.handleMouse(wheel)?.handled);
  assert.doesNotMatch(screen(), /body-0\b/);
  view.handleMouse({ ...wheel, wheelDelta: -10 });
  assert.match(screen(), /body-0\b/);
  assert.equal(app.active().turnId, 'a2');
});

test('a long question and tool transcript cannot displace the final answer on the first page', async () => {
  const { view, app, screen } = setup();
  app.turns()[1]!.text = '背景材料\n'.repeat(150);
  let reads = 0;
  const preview = app.preview;
  app.preview = id => { reads++; return preview(id); };
  assert.match(screen(), /answer-a2/);
  assert.equal(reads, 0);
  await view.key('\x14');
  assert.match(screen(), /evidence-a2/);
  assert.equal(reads, 1);
  await view.key('\x1b[B');
  assert.match(screen(), /answer-b2/);
  assert.equal(reads, 1);
  assert.equal(app.active().turnId, 'a2');
});

test('the native destination widget counts only visible turns along the receiving lineage', (t) => {
  const { app } = setup();
  const db = new Store(':memory:');
  t.after(() => db.close());
  db.atomic(() => {
    for (const turn of app.turns()) db.put('turns', turn.id, turn);
    for (let i = 0; i < 1500; i++)
      db.put('turns', 'side' + i, { parent: i ? 'side' + (i - 1) : 'b2', kind: 'chat' });
    db.put('turns', 'edit', { parent: 'a2', kind: 'sync' });
    db.put('turns', 'merged', { parent: 'edit', kind: 'merge' });
    db.put('turns', 'halted', { parent: 'merged', kind: 'aborted' });
  });
  const widget = { active: app.active, paths: app.paths, roundNumber: (id: string) => db.roundNumber(id) };
  assert.equal(destinationLine(widget), '发送到 A · 第 1 轮 · main');
  assert.equal(db.roundNumber('base'), 0);
  assert.equal(db.roundNumber('edit'), 1);
  assert.equal(db.roundNumber('side1499'), 1501);
  assert.equal(
    destinationLine({ ...widget, active: () => ({ pathId: 'B', ref: 'qharness/B', turnId: 'halted' }) }),
    '发送到 B · 第 3 轮 · qharness/B'
  );
});

test('declining native tree abort vetoes its pending navigation even if the task finishes in the dialog', async () => {
  const calls: string[] = [];
  const app = {
    busy: true,
    nativeQueued: 0,
    stop: async () => {
      calls.push('stop');
    },
  };
  const session = {
    abort: async () => {
      calls.push('abort');
    },
    navigateTree: async () => {
      calls.push('navigate');
      return { cancelled: false };
    },
  };
  const view = nativeStopActions(app, session, async () => {
    calls.push('confirm');
    app.busy = false;
    return false;
  });
  await view.abort();
  assert.deepEqual(await view.navigateTree('earlier'), { cancelled: true });
  assert.deepEqual(calls, ['confirm']);
  await view.navigateTree('another');
  await view.abort();
  assert.deepEqual(calls, ['confirm', 'navigate', 'abort']);
});

test('native replay hides only silent input, assistant and tool entries, including a compacted prefix', () => {
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry('qh.operation', { kind: 'sync' });
  manager.appendCustomMessageEntry('qh.workspace-sync', 'sync evidence', false);
  const hidden = manager.appendMessage({ role: 'user', content: 'internal result', timestamp: 10 });
  manager.appendCustomEntry('qh.turn-end', { status: 'complete' });
  const visible = manager.appendMessage({ role: 'user', content: 'next question', timestamp: 11 });
  const branch = manager.getBranch();
  const afterCompaction = branch.filter((entry) => entry.id === visible || entry.id === hidden);
  assert.deepEqual(
    visibleHistory(afterCompaction, branch).map((e) => e.id),
    [visible]
  );
  assert.equal(manager.buildSessionContext().messages.length, 3);
});
