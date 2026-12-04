import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Editor, ProcessTerminal, TuiAltScreen, stripTerminalSequences } from '@earendil-works/pi-tui';
import { Harness } from '../src/harness.js';
import { PiDriver } from '../src/pi.js';
import { parsePatch } from '../src/code-review.js';
import { resolveRoundEntry } from '../src/native-navigation.js';
import { Workbench, editorTheme } from '../src/tui.js';

test('code Review freezes the source diff, keeps one leaf through edits, and restores its conversation', async t => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), 'qh-r-'));
  const cwd = path.join(home, 'project');
  const file = path.join(cwd, 'sample.ts');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(file, 'export const number = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'start');
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(home, 'auth.json'), modelsPath: null, modelsStorePath: path.join(home, 'models.json'),
    allowModelNetwork: false, refreshOnCreate: false,
  });
  const fixture = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(fixture.provider);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  let interrupt = false;
  const options = {
    dataDir: path.join(home, 'data'), watch: false, nodeSummaries: true,
    fault: (stage: string) => {
      if (interrupt && stage === 'after-ref') {
        interrupt = false;
        throw Error('切换已中断');
      }
    },
    pi: { modelRuntime, model: fixture.getModel(), settingsManager, agentDir: path.join(home, 'pi'), tools: ['write'] },
  };
  const diffAnchor = { file: 'sample.ts', hunk: 0, side: 'new', start: 1, end: 1 } as const;
  let introPhase: 'initial' | 'interrupt' | 'resume' = 'initial';
  let releaseAnalysis!: (value: string) => void;
  const analysisGate = new Promise<string>(resolve => { releaseAnalysis = resolve; });
  const extraction = t.mock.method(PiDriver.prototype, 'completeExtraction', async (prompt: string, input: string, signal: AbortSignal) => {
    if (prompt.includes('提取代码结构')) return JSON.stringify({
      symbols: [{ id: 'number', group: 'sample.ts', name: 'number', purpose: '提供默认数量', change: 'M', anchor: diffAnchor }],
      relations: [], unresolved: [],
    });
    if (prompt.includes('解释这一次')) return analysisGate;
    if (input.includes('代码Review') && introPhase === 'interrupt') {
      signal.throwIfAborted();
      return new Promise<string>((_, reject) => signal.addEventListener('abort', () => reject(Error('interrupted')), { once: true }));
    }
    const progress = introPhase === 'resume' ? '恢复生成的审查进展' : '审查进展';
    return JSON.stringify({ category: '代码修改', short: '调整默认数量', text: input.includes('代码Review') ? progress : '本轮简介' });
  });
  const appendWrite = (value: number, answer: string) => fixture.appendResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'sample.ts', content: 'export const number = ' + value + ';\n' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(answer),
  ]);
  let app: Harness | undefined;
  try {
    app = await Harness.open(cwd, options);
    appendWrite(2, '原始修改完成');
    const original = await app.send('修改默认数量');
    appendWrite(3, '后继修改完成');
    const successor = await app.send('继续调整数量');
    await until(() => !!app!.nodeIntroduction(original.id)?.value);

    const terminal = new TuiAltScreen(new ProcessTerminal());
    const editor = new Editor(terminal, editorTheme);
    const view = new Workbench(app, editor, () => 24, () => {}, () => {});
    const off = app.onChange(() => view.change());
    const draw = () => stripTerminalSequences(view.render(120).join('\n'));
    await view.key('\x1b[A');
    assert.match(draw(), /预览 A1 · 代码修改/);
    assert.match(draw().split('\n').find(line => /› .*A1\b/.test(line))!.split(' │ ')[0]!, /◆ A1 .*调整默认数量/);
    await view.key(' ');
    assert.match(draw(), /A1 ▸/);
    await view.key('\x12');
    assert.match(draw(), /审查 A1.*工作位置 A1-R/);
    assert.match(draw(), /\[F6 对话\]/);
    assert.equal(readFileSync(file, 'utf8'), 'export const number = 2;\n');
    const review = await app.openCodeReview(original.id);
    assert.equal(git('branch', '--show-current'), app.active().ref);
    assert.equal(app.turns().filter(turn => turn.kind === 'review').length, 1);

    await until(() => !!app!.reviewStructure(review).value);
    await view.key('\x1b[15~');
    assert.match(draw(), /\[F5 结构图\]/);
    await view.key('\x1b[18~');
    assert.match(draw(), /\[F5 结构图\]/);
    releaseAnalysis(JSON.stringify({ overview: '数量调整', notes: [{ text: '默认数量现在为 2', file: 'sample.ts', hunk: 0, first: 0, last: 1 }] }));
    await until(() => !!app!.reviewAnalysis(review).value);
    await view.key('\x1b[18~');
    assert.match(draw(), /\[F7 AI 分析\]/);
    await view.key('\x1b[19~');
    await view.key('\x1b[17~');
    fixture.appendResponses([fauxAssistantMessage('需要修正默认值')]);
    for (const letter of 'Review?') await view.key(letter);
    await view.key('\r');
    await until(() => app!.reviewHistory(review.nodeId).length === 1);

    appendWrite(4, '审查修复完成');
    await app.sendCodeReview(review, '修复默认值', diffAnchor);
    writeFileSync(path.join(cwd, '.gitattributes'), 'sample.ts -diff\n');
    writeFileSync(file, 'export const number = 5;\n');
    fixture.appendResponses([fauxAssistantMessage('手工修改已同步')]);
    introPhase = 'interrupt';
    await app.syncWorkspace();
    assert.equal(app.reviewHistory(review.nodeId).length, 3);
    assert.equal(app.active().turnId, review.nodeId);
    assert.equal(app.paths().find(branch => branch.id === review.pathId)?.tip, review.nodeId);
    const patch = await app.reviewPatch(original.id, 'sample.ts');
    assert.deepEqual(patch.hunks[0]!.lines.map(line => line.text), ['-export const number = 1;', '+export const number = 2;']);
    assert.ok(app.turns().every(turn => turn.parent !== review.nodeId));
    assert.equal(app.preview(review.nodeId).transcript.includes('手工修改已同步'), true);
    const manager = app.nativeSession.sessionManager;
    const operation = manager.getBranch().find(entry => entry.type === 'custom' && entry.customType === 'qh.operation' &&
      (entry.data as { reviewNodeId?: string } | undefined)?.reviewNodeId === review.nodeId);
    assert.equal(resolveRoundEntry(manager, app.turns(), operation!.id)?.turn.id, review.nodeId);
    await assert.rejects(app.activate(review.nodeId, 'after', { forceFork: true }), /只有一个工作位置/);
    await view.key('\x1b');
    assert.match(draw(), /发送到 A1-R/);
    assert.match(draw(), /预览 A1-R · 代码Review/);
    await app.activate(successor.id, 'after');
    assert.equal(readFileSync(file, 'utf8'), 'export const number = 3;\n');
    off();
    await app.close();
    introPhase = 'resume';
    app = await Harness.open(cwd, options);
    await until(() => app!.cachedIntroduction(review.nodeId)?.value?.text === '恢复生成的审查进展');
    const reopened = await app.openCodeReview(review.nodeId, review.pathId);
    assert.deepEqual(reopened, review);
    assert.equal(readFileSync(file, 'utf8'), 'export const number = 5;\n');
    assert.equal(app.reviewHistory(review.nodeId).length, 3);
    assert.ok(app.reviewAnalysis(review).value);
    assert.equal(extraction.mock.calls.filter(call => String(call.arguments[0]).includes('解释这一次')).length, 1);

    interrupt = true;
    await assert.rejects(app.openCodeReview(successor.id), /切换已中断/);
    assert.ok(app.recoveryChoices().includes('target'));
    await app.recover('target');
    const recovered = await app.openCodeReview(successor.id);
    assert.equal(app.active().turnId, recovered.nodeId);
    assert.equal(app.turns().filter(turn => turn.kind === 'review' && turn.parent === successor.id).length, 1);
  } finally {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a multi-section patch preserves headers without decoding them as changed lines', () => {
  const patch = parsePatch([
    'diff --git a/file b/file', 'deleted file mode 100644', '@@ -1 +0,0 @@', '-old',
    'diff --git a/file b/file', 'new file mode 120000', '--- /dev/null', '+++ b/file',
    '@@ -0,0 +1 @@', '+target',
  ].join('\n'));
  assert.deepEqual(patch.hunks.map(hunk => hunk.lines), [[{ text: '-old', old: 1 }], [{ text: '+target', new: 1 }]]);
  assert.deepEqual(patch.hunks[0]!.followingHeaders?.at(-1), '+++ b/file');
});

async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('timed out waiting for Review');
}
