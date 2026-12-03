import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Harness } from '../src/harness.js';

test('B evidence is selected by ancestry and a reviewed delivery survives interruption exactly once', async () => {
  const parent = realpathSync(tmpdir()),
    home = mkdtempSync(join(parent, 'qh-delivery-'));
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  let app: Harness | undefined;
  try {
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'commit.gpgsign=false',
          '-c',
          'user.name=fixture',
          '-c',
          'user.email=test@example.invalid',
          ...args,
        ],
        { cwd }
      );
    git('init', '-q', '-b', 'A');
    writeFileSync(join(cwd, 'file.txt'), 'base');
    git('add', 'file.txt');
    git('commit', '-qm', 'base');
    const modelRuntime = await ModelRuntime.create({
      authPath: join(home, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(home, 'models.json'),
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    const model = fauxProvider({ tokensPerSecond: 100000 });
    modelRuntime.registerNativeProvider(model.provider);
    let interrupt = false;
    const options = {
      dataDir: join(home, 'data'),
      watch: false,
      pi: {
        modelRuntime,
        model: model.getModel(),
        agentDir: join(home, 'pi'),
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
        tools: ['read'],
      },
      fault: (stage: string) => {
        if (interrupt && stage === 'after-delivery') throw Error('interrupted-after-send');
      },
    };
    app = await Harness.open(cwd, options);
    app.attachNativeInput();
    const chat = async (text: string, reply: string) => {
      model.setResponses([fauxAssistantMessage(reply)]);
      await app!.nativeSession.prompt(text);
      return app!.active().turnId;
    };
    const common = await chat('ROOT-MESSAGE', 'Common answer');
    const target = await chat('A-ONLY-QUESTION', 'A-only answer');
    await app.activate(common, 'after', { forceFork: true });
    model.setResponses([
      fauxAssistantMessage(fauxToolCall('read', { path: 'missing-proof.txt' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('B-private result: requested file missing.'),
    ]);
    await app.send('B-ONLY-QUESTION');
    const evidence = app.active().turnId;
    const tip = await chat('Second experiment', 'B-second result');
    await app.activate(evidence, 'after', { forceFork: true });
    await chat('OTHER-PATH-QUESTION', 'Excluded discovery');

    const xy = [
      { text: 'X', sources: [evidence] },
      { text: 'Y', sources: [tip] },
    ];
    model.setResponses([
      (context) => {
        const messages = JSON.stringify(context.messages);
        assert.match(messages, /missing-proof.txt/);
        assert.match(messages, /B-second result/);
        assert.doesNotMatch(messages, /OTHER-PATH-QUESTION|Excluded discovery|ROOT-MESSAGE|A-ONLY-QUESTION/);
        return fauxAssistantMessage(JSON.stringify({ candidates: xy }));
      },
    ]);
    const draft = await app.prepareMerge(tip, target);
    assert.equal(draft.base, common);
    const reviewed = '/exact-reviewed-text\n Only the accepted finding.  ';
    model.setResponses([
      (context) => {
        const messages = JSON.stringify(context.messages);
        assert.match(messages, /A-ONLY-QUESTION/);
        assert.doesNotMatch(messages, /B-ONLY-QUESTION|B-second result|OTHER-PATH-QUESTION/);
        const sent = context.messages.at(-1)!;
        assert.equal(sent.role, 'user');
        assert.equal(
          sent.role === 'user' &&
            (typeof sent.content === 'string'
              ? sent.content
              : sent.content.map((c) => (c.type === 'text' ? c.text : '')).join('')),
          reviewed
        );
        return fauxAssistantMessage('accepted');
      },
    ]);
    interrupt = true;
    await assert.rejects(
      app.sendReviewedMerge(draft.id, reviewed, [draft.candidates[0].id]),
      /interrupted-after-send/
    );
    const count = model.state.callCount;
    await app.close();
    app = undefined;
    interrupt = false;
    app = await Harness.open(cwd, options);
    app.attachNativeInput();
    const delivered = await app.sendReviewedMerge(draft.id, reviewed, [draft.candidates[0].id]);
    assert.equal(model.state.callCount, count);
    assert.equal(delivered.parent, target);
    assert.deepEqual(app.preview(delivered.id).sources, [evidence]);
    assert.equal(app.active().turnId, delivered.id);
    await app.activate(tip, 'after');
    const next = await chat('New experiment', 'New third result');
    model.setResponses([
      (ctx) => {
        assert.match(JSON.stringify(ctx.messages), new RegExp(draft.candidates[0].id));
        return fauxAssistantMessage(
          JSON.stringify({
            candidates: [
              xy[0],
              { text: 'Z', sources: [next] },
              { text: 'Correction of X', sources: [next], revises: draft.candidates[0].id },
            ],
          })
        );
      },
    ]);
    const second = await app.prepareMerge(next, delivered.id);
    assert.equal(second.candidates.find((c) => c.text === 'Y')?.seenBefore, true);
    assert.ok(!second.candidates.find((c) => c.text === 'Z')?.seenBefore);
    assert.deepEqual(
      Object.fromEntries(second.candidates.map((c) => [c.text, c.state])),
      { X: 'adopted', Y: 'new', Z: 'new', 'Correction of X': 'revision' }
    );
  } finally {
    await app?.close();
    assert.equal(dirname(realpathSync(home)), parent);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
