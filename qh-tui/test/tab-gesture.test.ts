import assert from 'node:assert/strict';
import test from 'node:test';
import { TabGesture } from '../src/tab-gesture.js';

test('released Tab completes once, and only a focused native editor can open the tree', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gesture = new TabGesture();
  const calls: string[] = [];
  let focused = true;
  const chat = {
    focused: () => focused, draft: () => '/mo',
    complete: () => { calls.push('complete'); }, open: (s: string) => { calls.push(s); },
  };
  const input = (s: string) => gesture.input(s, true, chat);
  assert.equal(input('\x1b[9u'), false, 'a CSI-u tap alone does not establish key-up support');
  t.mock.timers.tick(1000);
  assert.deepEqual(calls, []);
  assert.ok(input('\x1b[9;1:1u'));
  assert.ok(input('\x1b[9;1:3u'));
  assert.deepEqual(calls, ['complete']);
  assert.ok(input('\x1b[9u'));
  t.mock.timers.tick(500);
  assert.ok(input('\x1b[9;1:2u'));
  assert.ok(input('\x1b[9;1:3u'));
  assert.deepEqual(calls, ['complete', '/mo']);
  assert.ok(input('\x1b[9u'));
  focused = false;
  t.mock.timers.tick(500);
  assert.equal(input('\x1b[9;1:1u'), false);
  assert.equal(input('\x1b[Z'), false, 'Shift+Tab passes through');
  assert.equal(input('\x1b[200~\t\t\t\x1b[201~'), false, 'pasted tabs pass through');
  assert.deepEqual(calls, ['complete', '/mo']);
});

test('legacy repeat preserves the draft from before autocomplete and absorbs the rest of the hold', () => {
  const gesture = new TabGesture();
  const opened: string[] = [];
  let draft = '/mo';
  const chat = {
    focused: () => true, draft: () => draft, complete: () => assert.fail(),
    open: (s: string) => { opened.push(s); },
  };
  const tab = (ms: number) => gesture.input('\t', false, chat, ms);
  assert.equal(tab(0), false);
  draft = '/model ';
  assert.equal(tab(480), false);
  assert.ok(tab(520));
  assert.ok(tab(560));
  assert.ok(tab(600));
  assert.deepEqual(opened, ['/mo']);
  assert.equal(tab(900), false, 'next distinct tap reaches the tree');
  gesture.returning(900);
  for (let ms = 1400; ms <= 1880; ms += 40) tab(ms);
  assert.deepEqual(opened, ['/mo'], 'holding the return key cannot reopen the tree');
  assert.equal(tab(4000), false);
  assert.equal(tab(4800), false);
  assert.equal(tab(5200), false);
  assert.ok(tab(5600), 'slow OS repeat also opens the tree');
  assert.ok(tab(6000), 'subsequent slow repeats cannot close it');
});
