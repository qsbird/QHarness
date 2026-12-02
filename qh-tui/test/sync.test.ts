import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Harness } from '../src/harness.js';

test('manual saves coalesce and read a fixed snapshot; external switch follows only matching known tips', async () => {
  const tmp = realpathSync(tmpdir()),
    home = mkdtempSync(path.join(tmp, 'qh-sync-'));
  const cwd = path.join(home, 'repo');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  let app: Harness | undefined;
  try {
    git('init', '-q', '-b', 'A');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    const file = path.join(cwd, 'counter.txt');
    writeFileSync(file, 'initial');
    writeFileSync(path.join(cwd, '.gitignore'), '/build/\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    const runtime = await ModelRuntime.create({
      authPath: path.join(home, 'auth'),
      modelsPath: null,
      modelsStorePath: path.join(home, 'models'),
      refreshOnCreate: false,
    });
    const fake = fauxProvider({ tokensPerSecond: 100000 });
    runtime.registerNativeProvider(fake.provider);
    let actualToolOutput = '';
    const respond = () =>
      fake.appendResponses([
        (ctx) => {
          respond();
          const last = ctx.messages.at(-1)!;
          if (last.role === 'user' && JSON.stringify(last).includes('counter.txt'))
            return fauxAssistantMessage(fauxToolCall('snapshot_read', { path: 'counter.txt' }), {
              stopReason: 'toolUse',
            });
          if (last.role === 'toolResult') actualToolOutput = JSON.stringify(last.content);
          return fauxAssistantMessage('done');
        },
      ]);
    respond();
    const options = {
      dataDir: path.join(home, 'data'),
      watch: false,
      pi: {
        agentDir: path.join(home, 'agent'),
        modelRuntime: runtime,
        model: fake.getModel(),
        settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
      },
    };
    app = await Harness.open(cwd, options);
    await assert.rejects(Harness.open(cwd, options), /写锁/);
    const initial = app.active();
    mkdirSync(path.join(cwd, 'build'));
    writeFileSync(path.join(cwd, 'build', 'result.bin'), 'local build');
    await app.syncWorkspace();
    assert.deepEqual(app.active(), initial);
    assert.equal(app.turns().length, 1);
    await app.send('original question');
    const a = app.active();
    await app.activate(a.turnId, 'after', { forceFork: true });
    const b = app.active();
    writeFileSync(file, 'edit one');
    writeFileSync(file, 'edit two');
    await app.syncWorkspace();
    await app.syncWorkspace();
    const synced = app.turns().filter((t) => t.kind === 'sync');
    assert.equal(synced.length, 1);
    assert.equal(synced[0].pathId, b.pathId);
    assert.match(actualToolOutput, /edit two/);
    // Returning from B with uncommitted files manually via Git carries edits across;
    // block sending rather than treating dirty A as the formerly saved A.
    git('switch', '-q', 'A');
    await app.syncWorkspace();
    assert.ok(app.issue());
    await assert.rejects(app.send('must not run'));
    await app.recover('original');
    assert.equal(app.active().ref, b.ref);
    await app.activate(a.turnId, 'after', { pathId: a.pathId });
    assert.equal(app.active().ref, 'A');
    assert.equal(app.issue(), null);
    // Known B tip can be matched by an external Git switch once its files also match.
    git('switch', '-q', b.ref);
    writeFileSync(file, 'edit two');
    await app.syncWorkspace();
    assert.equal(app.active().turnId, synced[0].id);
    assert.equal(app.issue(), null);
    const { prefill } = await app.activate(a.turnId, 'before', { forceFork: true });
    assert.equal(prefill, 'original question');
    assert.equal(app.preview(app.active().turnId).turn.kind, 'root');
    await app.send('alternative question');
    assert.equal(app.preview(app.active().turnId).turn.parent, app.preview(a.turnId).turn.parent);
  } finally {
    await app?.close();
    assert.equal(path.dirname(realpathSync(home)), tmp);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
test('real directory events settle into one silent turn; stopping a running Pi turn preserves partial code before switching', async () => {
  const tmp = realpathSync(tmpdir()),
    home = mkdtempSync(path.join(tmp, 'qh-stop-'));
  const cwd = path.join(home, 'repo');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  let app: Harness | undefined;
  try {
    git('init', '-q', '-b', 'A');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('commit', '--allow-empty', '-qm', 'baseline');
    const runtime = await ModelRuntime.create({
      authPath: path.join(home, 'auth'),
      modelsPath: null,
      modelsStorePath: path.join(home, 'models'),
      refreshOnCreate: false,
    });
    const fake = fauxProvider({ tokensPerSecond: 100000 });
    runtime.registerNativeProvider(fake.provider);
    app = await Harness.open(cwd, {
      dataDir: path.join(home, 'data'),
      pi: {
        agentDir: path.join(home, 'agent'),
        modelRuntime: runtime,
        model: fake.getModel(),
        settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
        tools: ['write', 'read'],
      },
    });
    const root = app.active();
    fake.setResponses([fauxAssistantMessage('noted')]);
    const synced = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(Error('watch did not create a sync turn'));
      }, 25000);
      const off = app!.onChange(() => {
        if (app!.turns().some((t) => t.kind === 'sync')) {
          clearTimeout(timer);
          off();
          resolve();
        }
      });
    });
    writeFileSync(path.join(cwd, 'file.txt'), 'one');
    writeFileSync(path.join(cwd, 'file.txt'), 'two');
    await synced;
    assert.equal(app.turns().filter((t) => t.kind === 'sync').length, 1);
    let entered!: () => void;
    const waiting = new Promise<void>((r) => {
      entered = r;
    });
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall('write', { path: 'partial.txt', content: 'partial work' }), {
        stopReason: 'toolUse',
      }),
      async (_ctx, opts) => {
        entered();
        await new Promise<void>((r) => {
          if (opts?.signal?.aborted) r();
          else opts?.signal?.addEventListener('abort', () => r(), { once: true });
        });
        return fauxAssistantMessage('stopped', { stopReason: 'aborted' });
      },
    ]);
    const running = app.send('work until interrupted').then(
      () => undefined,
      (e) => e
    );
    await waiting;
    await assert.rejects(app.activate(root.turnId, 'after'), /停止并切换/);
    await app.activate(root.turnId, 'after', { stop: true, forceFork: true });
    assert.ok(await running);
    assert.equal(app.active().turnId, root.turnId);
    const partial = app.turns().find((t) => t.kind === 'aborted' && t.text === 'work until interrupted')!;
    assert.ok(partial);
    await app.activate(partial.id, 'after');
    assert.equal(
      (await import('node:fs')).readFileSync(path.join(cwd, 'partial.txt'), 'utf8'),
      'partial work'
    );
  } finally {
    await app?.close();
    assert.equal(path.dirname(realpathSync(home)), tmp);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
