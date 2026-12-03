import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Harness } from '../src/harness.js';
import { Workspace } from '../src/workspace.js';
import { WorkspaceClient } from '../src/workspace-client.js';

test('preview A3, branch in the same repository, resume A8 after reopen, then send exact reviewed text', async t => {
  const tmp = realpathSync(tmpdir());
  const home = mkdtempSync(path.join(tmp, 'qh-roundtrip-'));
  const cwd = path.join(home, 'project');
  mkdirSync(cwd);
  const state = path.join(cwd, 'state.txt');
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  let app: Harness | undefined;
  try {
    git('init', '-q', '-b', 'A');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(state, 'ROUND-THREE');
    git('add', 'state.txt');
    git('commit', '-qm', 'third');
    const c3 = git('rev-parse', 'HEAD');
    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(home, 'auth.json'),
      modelsPath: null,
      modelsStorePath: path.join(home, 'catalog.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const fixture = fauxProvider({ tokensPerSecond: 100000 });
    modelRuntime.registerNativeProvider(fixture.provider);
    const seen: string[] = [];
    // Keep recording the actual requests at the provider boundary, including Pi tool results.
    function enqueue() {
      fixture.appendResponses([
        (ctx) => {
          enqueue();
          const last = ctx.messages.at(-1)!;
          seen.push(JSON.stringify(ctx.messages));
          if (last.role === 'user' && JSON.stringify(last.content).includes('READ-FILE')) {
            return fauxAssistantMessage(fauxToolCall('read', { path: 'state.txt' }), {
              stopReason: 'toolUse',
            });
          }
          return fauxAssistantMessage('fixture reply');
        },
      ]);
    }
    enqueue();
    const options = {
      dataDir: path.join(home, 'db'),
      watch: false,
      pi: {
        modelRuntime,
        model: fixture.getModel(),
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
        agentDir: path.join(home, 'pi'),
        tools: ['read'],
      },
    };
    t.mock.method(Workspace.prototype, 'inspect', () => { throw Error('Git inspection on the UI thread'); });
    const requests = t.mock.method(WorkspaceClient.prototype, 'call');
    const restores = t.mock.method(WorkspaceClient.prototype, 'restore');
    // restore includes its own final inspection inside the worker.
    const inspections = () => restores.mock.callCount() + requests.mock.calls.filter(
      call => ['inspect', 'capture', 'captureState'].includes(call.arguments[0])
    ).length;
    app = await Harness.open(cwd, options);
    assert.equal(inspections(), 1, 'first open inspects the checkout once');
    const turns: string[] = [];
    for (let n = 1; n <= 8; n++) {
      if (n === 4) {
        writeFileSync(state, 'ROUND-EIGHT');
        git('add', 'state.txt');
        git('commit', '-qm', 'eighth');
      }
      await app.send('A-QUESTION-' + n);
      if (n === 1) assert.equal(inspections(), 3, 'one preflight and one final snapshot per clean send');
      turns.push(app.active().turnId);
    }
    const c8 = git('rev-parse', 'HEAD');
    const beforePreview = inspections();
    app.preview(turns[2]);
    assert.equal(inspections(), beforePreview, 'preview never inspects Git');
    assert.equal(app.active().turnId, turns[7]);
    assert.equal(git('rev-parse', 'HEAD'), c8);
    await app.activate(turns[2], 'after', { forceFork: true });
    assert.equal(inspections() - beforePreview, 3, 'check departure, restored files and post-navigation state');
    const b = app.active().ref;
    assert.notEqual(b, 'A');
    assert.equal(git('rev-parse', 'HEAD'), c3);
    await app.send('B-PRIVATE READ-FILE');
    assert.match(seen.at(-1)!, /A-QUESTION-3/);
    assert.doesNotMatch(seen.at(-1)!, /A-QUESTION-[4-8]/);
    assert.match(seen.at(-1)!, /ROUND-THREE/);
    writeFileSync(state, 'B-COMMIT');
    git('add', 'state.txt');
    git('commit', '-qm', 'B work');
    assert.equal(git('rev-parse', 'HEAD^'), c3);
    const bHead = git('rev-parse', 'HEAD');
    await app.activate(turns[7], 'after');
    await app.close();
    app = undefined;
    app = await Harness.open(cwd, options);
    assert.equal(app.active().turnId, turns[7]);
    assert.equal(git('rev-parse', 'HEAD'), c8);
    assert.equal(git('rev-parse', b), bHead);
    assert.equal(readFileSync(state, 'utf8'), 'ROUND-EIGHT');
    await app.send('Reviewed verbatim.\nREAD-FILE');
    assert.match(seen.at(-1)!, /A-QUESTION-8/);
    assert.match(seen.at(-1)!, /ROUND-EIGHT/);
    assert.doesNotMatch(seen.at(-1)!, /B-PRIVATE/);
  } finally {
    await app?.close();
    assert.equal(path.dirname(realpathSync(home)), tmp);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
