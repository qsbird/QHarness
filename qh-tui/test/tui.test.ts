import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor, ProcessTerminal, TuiAltScreen, stripTerminalSequences } from '@earendil-works/pi-tui';
import { Workbench, editorTheme, type WorkbenchPort } from '../src/tui.js';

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
    send: async (t) => {
      calls.push(t);
    },
    syncWorkspace: async () => {},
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
    stop: async () => {},
    recover: async () => {},
    issue: () => null,
    recoveryChoices: () => [],
    watchError: () => null,
    readyDrafts: () => [],
  };
  const tui = new TuiAltScreen(new ProcessTerminal());
  const editor = new Editor(tui, editorTheme);
  const view = new Workbench(
    app,
    editor,
    () => 20,
    () => {},
    () => {}
  );
  const screen = () => stripTerminalSequences(view.render(110).join('\n'));
  return { view, app, calls, screen, editor, paths };
}

test('history preview leaves the send target and draft alone', async () => {
  const { view, screen, editor, calls } = setup();
  editor.setText('draft for A');
  await view.key('\t');
  await view.key('\x1b[B');
  assert.match(screen(), /evidence-b2/);
  assert.doesNotMatch(screen(), /draft for A/);
  assert.deepEqual(calls, []);
  await view.key('\t');
  assert.match(screen(), /draft for A/);
  assert.doesNotMatch(screen(), /evidence-b2/);
  await view.key('\r');
  assert.deepEqual(calls, ['draft for A']);
});

test('switching during a task requires explicit stop and switch', async () => {
  const { view, app, calls, screen } = setup();
  await view.key('\t');
  await view.key('\x1b[B');
  app.busy = true;
  await view.key('\r');
  assert.match(screen(), /停止并切换/);
  await view.key('\x1b');
  assert.deepEqual(calls, []);
  await view.key('r');
  await view.key('y');
  assert.deepEqual(calls, ['activate b2 before true']);
  assert.match(screen(), /rewrite-me/);
});

test('Review shows actual final text and requires a choice when target advances', async () => {
  const { view, screen, editor, calls, paths } = setup();
  await view.key('\t');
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
  assert.match(screen(), /evidence-b2/);
  assert.deepEqual(calls, []);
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

test('narrow display keeps discoverable key help and preview text scrollable', async () => {
  const { view, app } = setup();
  const original = app.preview;
  app.preview = (id) => ({
    ...original(id),
    transcript: Array.from({ length: 45 }, (_, i) => 'evidence-line-' + i).join('\n'),
  });
  await view.key('\t');
  const narrow = () => stripTerminalSequences(view.render(22).join('\n'));
  assert.match(narrow(), /F1 键位/);
  assert.match(narrow(), /evidence-line-0/);
  await view.key('\x1b[6~');
  assert.doesNotMatch(narrow(), /evidence-line-0/);
  await view.key('\x1bOP');
  assert.match(narrow(), /←→ 平移/);
  await view.key('\x1b');
  assert.match(narrow(), /轮次树/);
});
