import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fauxProvider } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Harness } from '../src/harness.js';
import { Store } from '../src/store.js';

test('native selection survives an empty fork, an offline edit on restart and a new project', async () => {
  const temp = realpathSync(tmpdir());
  const base = mkdtempSync(path.join(temp, 'qhp-'));
  const project = (name: string) => {
    const cwd = path.join(base, name);
    mkdirSync(cwd);
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=test', '-c', 'user.email=test@invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'base');
    return cwd;
  };
  let app: Harness | undefined;
  try {
    const runtime = await ModelRuntime.create({ authPath: path.join(base, 'auth'), modelsPath: null,
      modelsStorePath: path.join(base, 'catalog'), allowModelNetwork: false, refreshOnCreate: false });
    const provider = fauxProvider({ provider: 'qh-preferences', models: [{ id: 'one' }, { id: 'two', reasoning: true }] });
    runtime.registerNativeProvider(provider.provider);
    const options = { watch: false, dataDir: path.join(base, 'data'), pi: {
      modelRuntime: runtime, agentDir: path.join(base, 'agent'), extensionFactories: [() => {}],
      settingsManager: SettingsManager.inMemory({ defaultProvider: 'qh-preferences', defaultModel: 'one' }),
    } };
    const first = project('first');
    app = await Harness.open(first, options);
    const original = app.active();
    await app.nativeSession.setModel(provider.getModel('two')!, { persist: false });
    app.nativeSession.setThinkingLevel('high');
    const state = () => [app!.nativeSession.model?.id, app!.nativeSession.thinkingLevel];
    await app.close();
    // Old installations can have just the model/level entries in the JSONL,
    // with no per-position cursor in SQLite and no assistant message yet.
    const projectKey = readdirSync(options.dataDir).find(n => /^[0-9a-f]{64}$/.test(n))!;
    const db = new Store(path.join(options.dataDir, projectKey, 'tree.sqlite'));
    try {
      const key = original.pathId + '/' + original.turnId;
      db.del('pi-cursors', key);
      db.del('pi-selections', key);
    } finally { db.close(); }
    app = await Harness.open(first, options);
    assert.deepEqual(state(), ['two', 'high'], 'old settings-only JSONL wins over Pi startup defaults');
    await app.activate(original.turnId, 'after', { forceFork: true });
    assert.deepEqual(state(), ['two', 'high'], 'fork inherits settings chosen at its root');
    app.nativeSession.setThinkingLevel('low');
    await app.activate(original.turnId, 'after', { pathId: original.pathId });
    assert.deepEqual(state(), ['two', 'high'], 'original path retains its choice');
    await app.close();
    writeFileSync(path.join(first, 'offline-edit'), 'keep me');
    app = await Harness.open(first, options);
    assert.ok(app.issue(), 'offline changes require reconciliation');
    assert.deepEqual(state(), ['two', 'high'], 'startup restores the active selection while writes are blocked');
    await app.close();
    app = await Harness.open(project('second'), options);
    assert.deepEqual(state(), ['two', 'low'], 'new projects use the last explicit selection');
    await app.close();
    app = await Harness.open(project('explicit'), { ...options, pi: { ...options.pi, model: provider.getModel('one') } });
    assert.equal(app.nativeSession.model?.id, 'one', 'an explicit SDK model takes precedence on a new project');
    assert.equal(provider.state.callCount, 0);
  } finally {
    await app?.close();
    assert.equal(path.dirname(realpathSync(base)), temp);
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
});
