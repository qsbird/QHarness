import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import {
  AgentSessionRuntime,
  ModelRuntime,
  SettingsManager,
  type ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { Harness } from '../src/harness.js';
import { registerNativeNavigation, resolveRoundEntry } from '../src/native-navigation.js';

test('Pi tree, fork and resume selections restore code via the same managed session', async (t) => {
  const temp = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'qh-native-nav-'));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const state = path.join(repo, 'state.txt');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  let app: Harness | undefined;
  t.after(async () => {
    await app?.close();
    assert.equal(path.dirname(fs.realpathSync(home)), temp);
    assert.ok(path.basename(home).startsWith('qh-native-nav-'));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  git('init', '-q', '-b', 'A');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(state, 'earlier');
  git('add', 'state.txt');
  git('commit', '-qm', 'base');
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(home, 'auth'),
    modelsPath: null,
    modelsStorePath: path.join(home, 'models'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const provider = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(provider.provider);
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path: 'state.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('first answer'),
    fauxAssistantMessage('workspace sync'),
    fauxAssistantMessage('second answer'),
    fauxAssistantMessage('external commit sync'),
  ]);
  let restored: (() => void) | undefined;
  let prefill = '';
  const extension: ExtensionFactory = (pi) => {
    registerNativeNavigation(
      pi,
      () => app,
      (_ctx, text) => {
        prefill = text;
        restored?.();
      }
    );
  };
  app = await Harness.open(repo, {
    dataDir: path.join(home, 'data'),
    watch: false,
    pi: {
      agentDir: path.join(home, 'pi'),
      extensionFactories: [extension],
      modelRuntime,
      model: provider.getModel(),
      tools: ['read'],
      settingsManager: SettingsManager.inMemory({
        retry: { enabled: false },
        compaction: { enabled: false },
      }),
    },
  });
  const session = app.nativeSession;
  const manager = session.sessionManager;
  const notices: string[] = [],
    choices: string[] = [];
  const host = new AgentSessionRuntime(session, app.nativeServices, async () => {
    throw Error('unexpected native session replacement');
  });
  await session.bindExtensions({
    mode: 'tui',
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      select: async (_title, options) => {
        const prefix = choices.shift();
        return prefix === undefined ? undefined : options.find((s) => s.startsWith(prefix));
      },
      notify: (text) => notices.push(text),
    },
  });
  await app.send('first question');
  const first = app.active();
  fs.writeFileSync(state, 'newer');
  git('add', 'state.txt');
  git('commit', '-qm', 'newer');
  await app.send('second question');
  const latest = app.active(),
    newestHead = git('rev-parse', 'HEAD');
  const tool = manager.getEntries().find((e) => e.type === 'message' && e.message.role === 'toolResult')!;
  const firstUser = manager.getEntries().find((e) => e.type === 'message' && e.message.role === 'user')!;
  assert.equal(resolveRoundEntry(manager, app.turns(), tool.id)?.boundary, 'choose');
  assert.equal(resolveRoundEntry(manager, app.turns(), firstUser.id)?.boundary, 'before');
  const completion = new Promise<void>((r) => {
    restored = r;
  });
  choices.push('恢复到该轮结束后');
  const result = await session.navigateTree(tool.id, { summarize: true });
  assert.ok(result.cancelled);
  // The public native tree API cancels before resumption. Wait for the recovery callback.
  const signal = AbortSignal.timeout(45000);
  await Promise.race([
    completion,
    new Promise<never>((_, reject) =>
      signal.addEventListener(
        'abort',
        () => reject(Error('tree navigation timed out: ' + notices.join('; '))),
        { once: true }
      )
    ),
  ]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(app.active().turnId, first.turnId);
  assert.notEqual(app.active().ref, latest.ref);
  assert.equal(fs.readFileSync(state, 'utf8'), 'earlier');
  const bRef = app.active().ref;
  fs.writeFileSync(state, 'native fork bytes');
  git('add', 'state.txt');
  git('commit', '-qm', 'native B');
  const bHead = git('rev-parse', bRef);
  choices.push('A · ');
  assert.equal((await host.switchSession(manager.getSessionFile()!)).cancelled, true);
  assert.equal(app.active().pathId, latest.pathId, notices.join('\n'));
  assert.equal(git('rev-parse', 'HEAD'), newestHead);
  assert.equal(git('rev-parse', bRef), bHead);
  assert.equal(fs.readFileSync(state, 'utf8'), 'newer');
  assert.equal((await host.fork(firstUser.id)).cancelled, true);
  assert.equal(prefill, 'first question');
  assert.equal(fs.readFileSync(state, 'utf8'), 'earlier');
  const fork = app.active();
  assert.deepEqual(await host.switchSession(path.join(home, 'ordinary.jsonl')), { cancelled: true });
  assert.deepEqual(await host.newSession(), { cancelled: true });
  assert.equal(app.active().pathId, fork.pathId);
  assert.equal(host.session, session);
  assert.ok(notices.some((n) => n.includes('没有这份 Pi 会话的代码记录')));
});
