import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { Harness } from '../src/harness.js';

test('native prompts preserve a settings-only cursor across restart, and queued submissions stay on their path', async () => {
  const temp = realpathSync(tmpdir());
  const home = mkdtempSync(path.join(temp, 'qhi-'));
  const root = path.join(home, 'project');
  mkdirSync(root);
  let app: Harness | undefined;
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git(
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '--allow-empty',
      '-qm',
      'base'
    );
    const runtime = await ModelRuntime.create({
      authPath: path.join(home, 'auth.json'),
      modelsPath: null,
      modelsStorePath: path.join(home, 'catalog.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const fake = fauxProvider({
      models: [{ id: 'one' }, { id: 'two', reasoning: true }],
      tokensPerSecond: 100000,
    });
    runtime.registerNativeProvider(fake.provider);
    const opts = {
      watch: false,
      dataDir: path.join(home, 'data'),
      pi: {
        modelRuntime: runtime,
        model: fake.getModel('one'),
        agentDir: path.join(home, 'pi'),
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
      },
    };
    app = await Harness.open(root, opts);
    const start = app.active();
    await app.nativeSession.setModel(fake.getModel('two')!);
    app.nativeSession.setThinkingLevel('high');
    const selection = app.nativeSession.sessionManager.getLeafId();
    await app.close();
    app = await Harness.open(root, opts);
    app.attachNativeInput();
    assert.deepEqual(app.active(), start);
    assert.equal(app.nativeSession.sessionManager.getLeafId(), selection);
    assert.equal(app.nativeSession.model?.id, 'two');
    assert.equal(app.nativeSession.thinkingLevel, 'high');

    let entered!: () => void, release!: () => void;
    const streaming = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: string[] = [];
    fake.setResponses([
      async (_ctx, _o, _state, model) => {
        requests.push(model.id);
        entered();
        await pause;
        return fauxAssistantMessage('first answer');
      },
      (_ctx, _o, _state, model) => {
        requests.push(model.id);
        return fauxAssistantMessage('queued answer');
      },
    ]);
    const first = app.nativeSession.prompt('first message');
    assert.equal(app.nativePendingInput(start.pathId)?.text, 'first message');
    await streaming;
    assert.equal(app.nativePendingInput(start.pathId), undefined);
    assert.equal(await app.nativeSession.followUp('second message'), 'queued');
    assert.equal(app.nativeQueued, 1);
    assert.deepEqual(app.nativePendingInput(start.pathId), { pathId: start.pathId, text: 'second message', queued: true });
    release();
    await first;
    // Join the serial queue after the follow-up to inspect the durable result.
    await app.syncWorkspace();
    assert.deepEqual(requests, ['two', 'two']);
    assert.equal(app.nativePendingInput(start.pathId), undefined);
    const chats = app.turns().filter((t) => t.kind === 'chat');
    assert.deepEqual(
      chats.map((t) => t.text),
      ['first message', 'second message']
    );
    assert.equal(chats[1].parent, chats[0].id);

    let available!: () => void, complete!: () => void;
    const running = new Promise<void>((ok) => {
      available = ok;
    });
    const blocked = new Promise<void>((ok) => {
      complete = ok;
    });
    fake.setResponses([
      async () => {
        available();
        await blocked;
        return fauxAssistantMessage('partial');
      },
    ]);
    const active = app.nativeSession.prompt('interrupt me').catch(() => {});
    await running;
    await app.nativeSession.prompt('stay on A', { streamingBehavior: 'steer' });
    const switchToB = app.activate(chats[0].id, 'after', { stop: true, forceFork: true });
    complete();
    await Promise.all([active, switchToB]);
    assert.notEqual(app.active().pathId, start.pathId);
    assert.equal(app.nativeQueued, 0);
    assert.equal(app.nativePendingInput(start.pathId), undefined);
    assert.equal(app.nativePendingInput(app.active().pathId), undefined);
    assert.equal(
      app.turns().some((t) => t.text === 'stay on A'),
      false
    );
    assert.equal(fake.state.callCount, 3);
    let commands = 0;
    const shell = {
      operations: {
        exec: async () => {
          commands++;
          return { exitCode: 0 };
        },
      },
    };
    await app.nativeSession.executeBash('fixture shell', undefined, shell);
    git('switch', '-q', '-c', 'foreign');
    await assert.rejects(app.nativeSession.executeBash('wrong workspace', undefined, shell), /分支/);
    assert.equal(commands, 1);
  } finally {
    await app?.close();
    assert.equal(path.dirname(realpathSync(home)), temp);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
