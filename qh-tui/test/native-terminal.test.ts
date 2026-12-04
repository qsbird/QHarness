import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import type { Terminal } from '@earendil-works/pi-tui';
import { Harness } from '../src/harness.js';
import { createNativeUI } from '../src/native-ui.js';

// Only the terminal transport is simulated. Keystrokes run through Pi's editor,
// autocomplete, command dispatch, model selector and real AgentSession.
class RecordingTerminal implements Terminal {
  columns = 110;
  rows = 38;
  kittyProtocolActive = false;
  output = '';
  key: (s: string) => void = () => {
    throw Error('terminal is not initialized');
  };
  start(onInput: (s: string) => void) {
    this.key = onInput;
  }
  write(s: string) {
    this.output += stripVTControlCharacters(s);
  }
  stop() {}
  async drainInput() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
  submit(s: string) {
    this.key('\x1b[200~' + s + '\x1b[201~');
    this.key('\r');
  }
  async until(condition: () => boolean, label: string, timeout = 20_000) {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > timeout) throw Error(label + '\n' + this.output.slice(-1600));
      await delay(25);
    }
  }
}

test('Pi editor opens the tree with Tab or either command, preserves its draft and sends once to A8', async (t) => {
  const parent = realpathSync(tmpdir());
  const home = mkdtempSync(path.join(parent, 'qh-ui-'));
  const root = path.join(home, 'repo');
  const agentDir = path.join(home, 'agent');
  const previous = { offline: process.env.PI_OFFLINE, agentDir: process.env.PI_CODING_AGENT_DIR };
  process.env.PI_OFFLINE = '1';
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let app: Harness | undefined;
  let stop: (() => void) | undefined;
  try {
    mkdirSync(root);
    mkdirSync(agentDir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'core.longpaths', 'true');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    const filename = path.join(root, 'state.txt');
    writeFileSync(filename, 'A3-FILES');
    git('add', 'state.txt');
    git('commit', '-qm', 'start');
    const runtime = await ModelRuntime.create({
      authPath: path.join(home, 'auth.json'),
      modelsPath: null,
      modelsStorePath: path.join(home, 'models.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const provider = fauxProvider({
      provider: 'qh-fixture',
      models: [{ id: 'first' }, { id: 'second' }],
      tokensPerSecond: 1_000_000,
    });
    runtime.registerNativeProvider(provider.provider);
    const ui = createNativeUI();
    let editorUI: ExtensionUIContext;
    app = await Harness.open(root, {
      watch: false,
      dataDir: path.join(home, 'db'),
      pi: {
        modelRuntime: runtime,
        model: provider.getModel('first'),
        agentDir,
        tools: ['read'],
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
        extensionFactories: [ui.extension, pi => {
          pi.on('session_start', (_event, ctx) => { editorUI = ctx.ui; });
        }],
      },
    });
    const hidden = 'SILENT-ASSISTANT-TEXT';
    provider.setResponses(
      Array.from({ length: 9 }, (_, i) => fauxAssistantMessage(i === 3 ? hidden : 'answer'))
    );
    for (let n = 1; n <= 8; n++) {
      if (n === 4) {
        writeFileSync(filename, 'A8-FILES');
        git('add', 'state.txt');
        git('commit', '-qm', 'A8 code');
      }
      await app.send('A-question-' + n);
    }
    const a8 = app.active();
    const terminal = new RecordingTerminal();
    const mode = ui.createMode(app, { terminal });
    stop = () => mode.stop();
    await mode.init();
    void mode.run();
    await terminal.until(() => terminal.output.includes('发送到'), 'Missing send target');
    assert.doesNotMatch(terminal.output, /SILENT-ASSISTANT-TEXT/);
    await t.test('the last edit paints while idle without another keystroke', async () => {
      terminal.output = '';
      terminal.key('中');
      await terminal.until(() => terminal.output.includes('中'), 'Typed character did not paint', 750);
      await delay(100);
      terminal.output = '';
      editorUI.pasteToEditor('文');
      await terminal.until(() => terminal.output.includes('中文'), 'Paste required another key to paint', 750);
      terminal.output = '';
      editorUI.setEditorText('回填的草稿');
      await terminal.until(() => terminal.output.includes('回填的草稿'), 'Restored draft required another key to paint', 750);
    });
    editorUI!.setEditorText('');
    terminal.submit('/model qh-fixture/second');
    await terminal.until(() => app!.nativeSession.model?.id === 'second', 'Native /model failed');
    const beforePreview = app.turns().length;
    terminal.output = '';
    terminal.key('\t');
    await terminal.until(() => terminal.output.includes('轮次树'), 'A single Tab in the empty editor did not open the tree');
    terminal.key('\t');
    await delay(80);
    terminal.output = '';
    terminal.submit('/gh');
    await terminal.until(() => terminal.output.includes('轮次树'), '/gh did not open the tree');
    terminal.key('\t');
    await delay(80);
    terminal.output = '';
    terminal.key('/');
    terminal.key('q');
    terminal.key('h');
    await terminal.until(() => terminal.output.includes('回看轮次'), 'Missing /qh in Pi autocomplete');
    terminal.key('\r');
    await terminal.until(() => terminal.output.includes('轮次树'), '/qh command did not open tree');
    const preceding = app
      .turns()
      .slice()
      .reverse()
      .findIndex((t) => t.text === 'A-question-3');
    assert.ok(preceding > 0);
    for (let n = 0; n < preceding; n++) terminal.key('\x1b[A');
    await terminal.until(() => /预览\s+A3\b/.test(terminal.output), 'A3 preview did not receive focus');
    assert.match(terminal.output, /发送到\s+A8\b/);
    terminal.key('\t');
    await delay(80);
    assert.deepEqual(app.active(), a8);
    assert.equal(app.turns().length, beforePreview);
    const calls: { model: string; last: string }[] = [];
    provider.setResponses([
      (ctx, _options, _state, model) => {
        calls.push({ model: model.id, last: JSON.stringify(ctx.messages.at(-1)) });
        assert.match(JSON.stringify(ctx.messages), /A-question-8/);
        return fauxAssistantMessage(fauxToolCall('read', { path: 'state.txt' }), { stopReason: 'toolUse' });
      },
      (ctx, _options, _state, model) => {
        calls.push({ model: model.id, last: JSON.stringify(ctx.messages.at(-1)) });
        return fauxAssistantMessage([fauxThinking('private reasoning'), {
          type: 'text', text: Array.from({ length: 60 }, (_, i) => 'FINAL-' + String(i).padStart(2, '0')).join('\n'),
        }]);
      },
    ]);
    terminal.output = '';
    terminal.key('\x1b[200~read current \x1b[201~');
    terminal.key('\x1b[17~');
    await terminal.until(() => terminal.output.includes('轮次树'), 'Could not open tree with a draft');
    terminal.key('\x1b');
    await delay(80);
    terminal.output = '';
    terminal.key('\t');
    await terminal.until(() => terminal.output.includes('轮次树'), 'A single Tab with a draft did not open the tree');
    terminal.output = '';
    terminal.key('\x1b[A');
    await terminal.until(() => /预览\s+A7\b/.test(terminal.output), 'Tree did not receive the preview key');
    terminal.key('\t');
    await delay(80);
    assert.deepEqual(app.active(), a8);
    terminal.kittyProtocolActive = true;
    terminal.output = '';
    terminal.key('\x1b[9;1:1u');
    await terminal.until(() => terminal.output.includes('轮次树'), 'Tab key-down did not open tree');
    terminal.key('\x1b[9;1:2u');
    terminal.key('\x1b[9;1:3u');
    terminal.key('\x1b[9;1:1u');
    terminal.key('\x1b[9;1:3u');
    await delay(80);
    terminal.kittyProtocolActive = false;
    terminal.submit('file');
    await terminal.until(() => app!.active().turnId !== a8.turnId, 'Native dispatch did not finish');
    const turn = app.preview(app.active().turnId).turn;
    assert.equal(turn.parent, a8.turnId);
    assert.equal(turn.text, 'read current file');
    assert.equal(app.turns().length, beforePreview + 1);
    assert.deepEqual(
      calls.map((c) => c.model),
      ['second', 'second']
    );
    assert.match(calls[0].last, /read current file/);
    assert.match(calls[1].last, /A8-FILES/);
    assert.ok(turn.answer.startsWith('FINAL-00'));
    assert.doesNotMatch(turn.answer, /private reasoning|A8-FILES/);
    await delay(80);
    terminal.output = '';
    terminal.key('\t');
    await terminal.until(() => terminal.output.includes('预览') && terminal.output.includes('FINAL-00'), 'Missing final answer in preview');
    terminal.output = '';
    terminal.key('\x1b[6~');
    await terminal.until(() => terminal.output.includes('FINAL-40'), 'Page Down did not page the native tree preview');
    terminal.output = '';
    terminal.key('\x1b[5~');
    await terminal.until(() => terminal.output.includes('FINAL-00'), 'Page Up did not return to the first answer line');
    terminal.key('t');
    terminal.key('t');
    await terminal.until(() => terminal.output.includes('[read] A8-FILES'), 'Tool evidence missing from the execution record');
    assert.equal(app.active().turnId, turn.id);
    terminal.key('\t');
    await delay(80);
    provider.setResponses([fauxAssistantMessage(hidden)]);
    writeFileSync(filename, 'manual edit');
    await app.syncWorkspace();
    assert.equal(app.preview(app.active().turnId).turn.kind, 'sync');
    await delay(80);
    assert.doesNotMatch(terminal.output, /SILENT-ASSISTANT-TEXT/);

    // Hold a real git add in its clean filter. Only a responsive Pi main thread
    // can render the next keystroke and release Git before the filter times out.
    const gitDir = path.join(root, '.git');
    const marker = (name: string) => path.join(gitDir, name);
    writeFileSync(marker('wait-for-editor.cjs'), `
      const fs = require('node:fs');
      const path = require('node:path');
      const phase = fs.readFileSync(path.join(__dirname, 'phase'), 'utf8');
      fs.writeFileSync(path.join(__dirname, phase + '.entered'), '');
      const end = Date.now() + 20000;
      while (!fs.existsSync(path.join(__dirname, phase + '.release'))) {
        if (Date.now() >= end) process.exit(1);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      process.stdout.write(fs.readFileSync(0));
    `);
    git('config', 'filter.qh-wait.clean', 'node .git/wait-for-editor.cjs');
    git('config', 'filter.qh-wait.required', 'true');
    writeFileSync(marker('info/attributes'), 'state.txt filter=qh-wait\n');
    const typeWhileGitWaits = async (phase: string) => {
      await terminal.until(() => existsSync(marker(phase + '.entered')), 'Git did not enter ' + phase);
      terminal.output = '';
      terminal.key('\x1b[200~' + phase + '-draft\x1b[201~');
      await terminal.until(() => terminal.output.includes(phase + '-draft'), 'Pi editor stalled during ' + phase);
      writeFileSync(marker(phase + '.release'), '');
    };
    const parentTurn = app.active().turnId;
    let deliveries = 0;
    provider.setResponses([() => {
      deliveries++;
      writeFileSync(marker('phase'), 'finish');
      return fauxAssistantMessage('done');
    }]);
    try {
      writeFileSync(marker('phase'), 'preflight');
      terminal.output = '';
      const submittedAt = performance.now();
      terminal.submit('check worker');
      await t.test('Enter acknowledges the actual prompt before Git releases it', async () => {
        await terminal.until(() => /待发送[^\n]*check worker/.test(terminal.output), 'No prompt visible during preflight', 750);
        assert.equal(deliveries, 0);
        assert.equal(app!.active().turnId, parentTurn);
        t.diagnostic('Enter to pending prompt in the terminal: ' + Math.round(performance.now() - submittedAt) + ' ms');
      });
      await typeWhileGitWaits('preflight');
      await typeWhileGitWaits('finish');
      assert.equal(app.active().turnId, parentTurn);
      await terminal.until(() => app!.active().turnId !== parentTurn, 'Final snapshot did not finish');
      assert.equal(deliveries, 1);
      assert.equal(app.preview(app.active().turnId).turn.parent, parentTurn);
      writeFileSync(marker('phase'), 'inspect');
      const checking = app.syncWorkspace();
      try { await typeWhileGitWaits('inspect'); }
      finally { writeFileSync(marker('inspect.release'), ''); await checking; }

      const finished = app.active();
      const callsBeforeStop = provider.state.callCount;
      writeFileSync(marker('phase'), 'cancel');
      const cancelled = assert.rejects(app.nativeSession.prompt('cancel during preflight'), /取消|停止/);
      await terminal.until(() => existsSync(marker('cancel.entered')), 'Cancellable preflight did not start');
      assert.ok(app.busy);
      const stopped = app.stop();
      writeFileSync(marker('cancel.release'), '');
      await Promise.all([cancelled, stopped]);
      assert.deepEqual(app.active(), finished);
      assert.equal(app.nativePendingInput(finished.pathId), undefined);
      assert.equal(provider.state.callCount, callsBeforeStop);

      writeFileSync(marker('phase'), 'shutdown');
      const lastCheck = app.syncWorkspace();
      await terminal.until(() => existsSync(marker('shutdown.entered')), 'Last Git check did not start');
      stop();
      stop = undefined;
      const closing = app.close();
      assert.equal(app.close(), closing);
      writeFileSync(marker('shutdown.release'), '');
      await Promise.all([closing, lastCheck]);
    } finally {
      for (const phase of ['preflight', 'finish', 'inspect', 'cancel', 'shutdown'])
        writeFileSync(marker(phase + '.release'), '');
    }
  } finally {
    stop?.();
    await app?.close();
    for (const [key, val] of [
      ['PI_OFFLINE', previous.offline],
      ['PI_CODING_AGENT_DIR', previous.agentDir],
    ] as const) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    assert.equal(path.dirname(realpathSync(home)), parent);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
