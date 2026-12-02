import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { PiDriver } from '../src/pi.js';
import { extractCandidates } from '../src/merge.js';

async function setup(t: import('node:test').TestContext) {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'qh-merge-test-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), parent);
    rmSync(dir, { recursive: true, force: true });
  });
  const fake = fauxProvider({ tokensPerSecond: 100000 });
  const runtime = await ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsStorePath: join(dir, 'models.json'),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const opts = {
    agentDir: dir,
    model: fake.getModel(),
    modelRuntime: runtime,
    tools: ['read', 'write'],
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
  };
  const reopen = (file?: string) => PiDriver.open(dir, join(dir, 'sessions'), file, opts);
  const driver = await reopen();
  t.after(() => driver.dispose());
  return { driver, fake, reopen, dir };
}

test('extractor has no live session context or tools, confirms references and preserves adoption', async (t) => {
  const { driver, fake } = await setup(t);
  fake.setResponses([fauxAssistantMessage('A private answer')]);
  const marker = driver.mark('delivery', { id: 'test' });
  await driver.prompt('A private question\n/command');
  assert.equal(driver.receipt(marker, 'A private question\n/command'), true);
  assert.equal(driver.receipt(marker, 'A private question'), false);
  const response = JSON.stringify({ candidates: [{ text: 'Retry exceeded deadline', sources: ['B5'] }] });
  fake.setResponses([
    (context) => {
      assert.doesNotMatch(JSON.stringify(context.messages), /A private/);
      assert.match(JSON.stringify(context.messages), /B5/);
      return fauxAssistantMessage(response);
    },
  ]);
  const input = [{ id: 'B5', body: 'Deadline exceeded when retrying.' }];
  const first = await extractCandidates(driver, input, []);
  assert.equal(first[0]?.state, 'new');
  fake.setResponses([fauxAssistantMessage(response)]);
  const second = await extractCandidates(driver, input, first);
  assert.equal(second[0]?.state, 'adopted');
  fake.setResponses([fauxAssistantMessage(response)]);
  const edited = await extractCandidates(driver, input, [{ ...first[0]!, text: 'Retry met the deadline' }]);
  assert.equal(edited[0]?.state, 'new', 'the reviewer adopted a different claim from the same evidence');
  fake.setResponses([
    fauxAssistantMessage('{"candidates":[{"text":"fabricated","sources":["other-branch"]}]}'),
  ]);
  await assert.rejects(extractCandidates(driver, input, []), /来源/);
});

test('a new empty session has a durable root; reopening recovers receipts across sibling paths', async (t) => {
  const { driver, fake, reopen } = await setup(t);
  const file = driver.file;
  assert.ok(existsSync(file));
  const initial = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(initial[0].type, 'session');
  const root = initial.find((row) => row.customType === 'qh.root');
  assert.ok(root?.id);
  const second = await reopen(file);
  t.after(() => second.dispose());
  await second.navigate(null);
  assert.equal(second.leaf(), null);
  const marker = second.mark('operation', { id: 'A' });
  const prompt = '/literal-command\nkeep punctuation and whitespace  ';
  fake.setResponses([fauxAssistantMessage('received')]);
  await second.prompt(prompt);
  const aEnd = second.mark('turn-end', {});
  await second.navigate(null);
  const bMarker = second.mark('operation', { id: 'B' });
  fake.setResponses([fauxAssistantMessage('different')]);
  await second.prompt('other');
  const bEnd = second.mark('turn-end', {});
  const reopened = await reopen(file);
  t.after(() => reopened.dispose());
  assert.equal(reopened.receipt(marker, prompt), true);
  assert.equal(reopened.receipt(bMarker, prompt), false);
  assert.equal(reopened.receipt(marker, 'other'), false);
  await reopened.navigate(aEnd);
  assert.equal(reopened.leaf(), aEnd);
  assert.match(reopened.transcript(null, bEnd), /different/);
  assert.doesNotMatch(reopened.transcript(null, aEnd), /different/);
  await assert.rejects(reopen(file + 'missing'), /不存在/);
});

test('long evidence is read to the last segment before cross-segment synthesis', async () => {
  const observed: string[] = [];
  let synthesis = 0;
  const result = await extractCandidates(
    {
      extractionBudget: () => 1700,
      async completeExtraction(_system, input) {
        const data = JSON.parse(input);
        if (data.summaries) {
          synthesis++;
          return JSON.stringify({ candidates: data.summaries });
        }
        for (const t of data.source) observed.push(t.body);
        return JSON.stringify({
          candidates: [{ text: 'Evidence ' + observed.length, sources: [data.source[0].id] }],
        });
      },
    },
    [{ id: 'B', body: 'a\\b中文'.repeat(850) + 'END' }],
    []
  );
  assert.equal(observed.join(''), 'a\\b中文'.repeat(850) + 'END');
  assert.ok(synthesis > 0 && result.length > 1);
});

test('interrupted delivery restores the correct JSONL chain even when only the user entry survived', async (t) => {
  const { driver, fake, reopen, dir } = await setup(t);
  const a = driver.mark('turn-end', { branch: 'A' });
  const marker = driver.mark('operation', { id: 'interrupted' });
  const manager = SessionManager.open(driver.file, dirname(driver.file), dir);
  manager.appendMessage({ role: 'user', content: 'already sent exactly once', timestamp: Date.now() });
  manager.branch(a);
  const syncMarker = manager.appendCustomEntry('qh.operation', { id: 'manual' });
  manager.appendCustomMessageEntry('qh.workspace-sync', 'fixed edition', false);
  manager.branch(a);
  manager.appendMessage({ role: 'user', content: 'unrelated B4', timestamp: Date.now() });
  manager.appendCustomEntry('qh.turn-end', {});
  const reopened = await reopen(driver.file);
  t.after(() => reopened.dispose());
  await reopened.recoverRun('', a);
  assert.equal(reopened.leaf(), a);
  await reopened.recoverRun(syncMarker, a);
  assert.match(reopened.transcript(a, reopened.leaf()), /fixed edition/);
  await reopened.recoverRun(marker, a);
  const recovered = reopened.leaf();
  assert.ok(recovered);
  assert.equal(reopened.receipt(marker, 'already sent exactly once'), true);
  assert.doesNotMatch(reopened.transcript(a, recovered), /unrelated B4|fixed edition/);
  fake.setResponses([
    (ctx) => {
      assert.match(JSON.stringify(ctx.messages), /already sent exactly once/);
      assert.doesNotMatch(JSON.stringify(ctx.messages), /unrelated B4|fixed edition/);
      return fauxAssistantMessage('resumed');
    },
  ]);
  await reopened.prompt('resume');
  assert.equal(fake.state.callCount, 1);
});

test('ordinary tool guard blocks native writes before file creation', async (t) => {
  const { dir, driver, fake } = await setup(t);
  const path = 'guarded.txt';
  driver.setToolGuard(() => {
    throw new Error('Git 路径已切换');
  });
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path, content: 'unexpected' }), { stopReason: 'toolUse' }),
  ]);
  await assert.rejects(driver.prompt('write the file'), /Git 路径已切换/);
  assert.equal(existsSync(join(dir, path)), false);
  assert.equal(fake.state.callCount, 1);
});

test('silent turn tool receives pinned data, ends at recoverable marker and restores normal tools', async (t) => {
  const { driver, fake } = await setup(t);
  const anchor = driver.mark('before-sync', {});
  let reads = 0;
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall('snapshot_read', { path: 'a.txt', offset: 12, limit: 32 }), {
      stopReason: 'toolUse',
    }),
    (context) => {
      assert.match(JSON.stringify(context.messages.at(-1)), /pinned bytes/);
      return fauxAssistantMessage('Silent read completed');
    },
  ]);
  driver.setToolGuard(() => {
    throw Error('live filesystem blocked');
  });
  await driver.sync('Changed a.txt', (file, offset, limit) => {
    assert.equal(file, 'a.txt');
    assert.equal(offset, 12);
    assert.equal(limit, 32);
    reads++;
    return 'pinned bytes';
  });
  const end = driver.mark('end', {});
  assert.equal(reads, 1);
  assert.match(driver.transcript(anchor, end), /pinned bytes/);
  await driver.navigate(null);
  assert.equal(driver.leaf(), null);
  await driver.navigate(end);
  assert.equal(driver.leaf(), end);
});
