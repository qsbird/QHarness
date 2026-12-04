import path from 'node:path';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Harness, Position, Turn } from './harness.js';

type NavigationHarness = Pick<
  Harness,
  'turns' | 'paths' | 'active' | 'activate' | 'busy' | 'nativeQueued' | 'isInternalPiTarget'
>;
type Boundary = 'before' | 'after';
type EntryTarget = { turn: Turn; boundary: Boundary | 'choose' };
type EntryReader = Pick<ExtensionContext['sessionManager'], 'getBranch' | 'getEntry'>;

function isMarker(entry: SessionEntry, name: string) {
  return entry.type === 'custom' && entry.customType === 'qh.' + name;
}

function turnForMarker(entry: SessionEntry, turns: Turn[]): Turn | undefined {
  if (entry.type !== 'custom') return undefined;
  if (entry.customType === 'qh.root') return turns.find((t) => t.kind === 'root');
  if (entry.customType !== 'qh.turn-end') return undefined;
  return turns.find((t) => t.id === (entry.data as { turnId?: string } | undefined)?.turnId);
}

/** Pi entries are finer grained than recoverable code states. Only the first user
 * message and the last completed answer have an implicit code boundary. */
export function resolveRoundEntry(manager: EntryReader, turns: Turn[], id: string): EntryTarget | undefined {
  const entry = manager.getEntry(id);
  if (!entry) return undefined;
  const direct = turnForMarker(entry, turns);
  if (direct) return { turn: direct, boundary: 'after' };
  const chain = manager.getBranch(id);
  for (let i = chain.length - 1; i >= 0; i--) {
    const ancestor = chain[i];
    if (isMarker(ancestor, 'operation') || isMarker(ancestor, 'external')) {
      const data = ancestor.type === 'custom' ? ancestor.data as { id?: string; reviewNodeId?: string } | undefined : undefined;
      if (data?.reviewNodeId) {
        const review = turns.find(t => t.id === data.reviewNodeId && t.kind === 'review');
        return review?.anchor && manager.getBranch(review.anchor).some(e => e.id === id)
          ? { turn: review, boundary: 'after' } : undefined;
      }
      const opId =
        ancestor.type === 'custom' ? (ancestor.data as { id?: string } | undefined)?.id : undefined;
      const turn = opId
        ? turns.find((t) => t.id === opId)
        : turns.find((t) => t.anchor && manager.getBranch(t.anchor).some((e) => e.id === ancestor.id));
      if (!turn?.anchor) return undefined;
      const endChain = manager.getBranch(turn.anchor);
      const start = endChain.findIndex((e) => e.id === ancestor.id);
      if (start < 0) return undefined;
      const messages = endChain.slice(start + 1).filter((e) => e.type === 'message');
      if (!endChain.some((e) => e.id === id)) return undefined;
      if (messages.find((e) => e.message.role === 'user')?.id === id) return { turn, boundary: 'before' };
      if (
        entry.type === 'message' &&
        entry.message.role === 'assistant' &&
        entry.message.stopReason !== 'toolUse' &&
        messages.at(-1)?.id === id
      )
        return { turn, boundary: 'after' };
      return { turn, boundary: 'choose' };
    }
    const turn = turnForMarker(ancestor, turns);
    if (turn) {
      // Model/think/label changes can sit between operations. Independent Pi
      // messages without a completed QHarness operation have no code evidence.
      return entry.type === 'message' || entry.type === 'custom_message'
        ? undefined
        : { turn, boundary: 'after' };
    }
  }
  return undefined;
}

type Restored = (
  ctx: ExtensionContext,
  prefill: string,
  previous: Position,
  draft: string
) => void | Promise<void>;

function sameFile(a?: string, b?: string) {
  if (!a || !b) return false;
  const canonical = (s: string) =>
    process.platform === 'win32' ? path.resolve(s).toLowerCase() : path.resolve(s);
  return canonical(a) === canonical(b);
}

export function registerNativeNavigation(
  pi: ExtensionAPI,
  getHarness: () => NavigationHarness | undefined,
  onRestored?: Restored
) {
  let reserved = false;
  function report(ctx: ExtensionContext, message: string, level: 'info' | 'warning' | 'error') {
    // A failing extension handler is swallowed by Pi. In particular, notification
    // failures must not turn a rejected switch into an unguarded session change.
    try {
      ctx.ui.notify(message, level);
    } catch {
      /* terminal is closing */
    }
  }
  type Activate = (id: string, boundary: Boundary, fork?: boolean, pathId?: string) => Promise<void>;
  type Action = (app: NavigationHarness, activate: Activate) => Promise<void>;
  function route(ctx: ExtensionContext, action: Action, defer = false) {
    if (reserved) {
      report(ctx, '正在切换轮次，请稍候', 'info');
      return;
    }
    const app = getHarness();
    if (!app) return;
    reserved = true;
    let previous: Position;
    let draft: string;
    try {
      previous = app.active();
      draft = ctx.ui.getEditorText();
    } catch (e) {
      reserved = false;
      report(ctx, String(e), 'error');
      return;
    }
    const run = async () => {
      try {
        await action(app, async (id, boundary, forceFork = false, pathId) => {
          const stop = app.busy;
          const queued = app.nativeQueued ? '取消此路径的 ' + app.nativeQueued + ' 条排队消息，' : '';
          if (
            stop &&
            !(await ctx.ui.confirm(
              '停止并切换',
              '停止当前任务，' + queued + '保存已落盘的修改并切换到所选轮次？'
            ))
          )
            return;
          const current = app.active();
          if (current.pathId !== previous.pathId || current.turnId !== previous.turnId) {
            report(ctx, '审阅期间发送目标已推进，请重新选择轮次', 'warning');
            return;
          }
          const result = await app.activate(id, boundary, { forceFork, pathId, stop });
          if (onRestored) await onRestored(ctx, result.prefill, previous, draft);
          else if (result.prefill) ctx.ui.setEditorText(result.prefill);
        });
      } catch (e) {
        report(ctx, e instanceof Error ? e.message : String(e), 'error');
      } finally {
        reserved = false;
      }
    };
    // A before_tree listener runs while AgentSession.isCompacting is true.
    // Let Pi unwind its cancelled navigation before entering the recovery kernel.
    if (defer) {
      setImmediate(() => {
        void run();
      });
      return;
    }
    return run();
  }
  async function restoreEntry(
    ctx: ExtensionContext,
    app: NavigationHarness,
    activate: Activate,
    id: string,
    fork: boolean
  ) {
    const target = resolveRoundEntry(ctx.sessionManager, app.turns(), id);
    if (!target) {
      report(ctx, '这个 Pi 条目缺少已完成的代码记录。请在 /qh 选择可恢复的轮次。', 'warning');
      return;
    }
    let boundary: Boundary;
    if (target.boundary === 'choose') {
      const choices = ['恢复到该轮开始前', '恢复到该轮结束后'];
      const answer = await ctx.ui.select('这个条目位于轮次执行过程中，选择对应的代码状态', choices);
      if (!answer) return;
      boundary = answer === choices[0] ? 'before' : 'after';
    } else boundary = target.boundary;
    await activate(target.turn.id, boundary, fork);
  }
  pi.on('session_before_tree', (e, ctx) => {
    const app = getHarness();
    if (!app || app.isInternalPiTarget(e.preparation.targetId)) return;
    if (e.preparation.userWantsSummary)
      report(ctx, '将恢复所选轮次的代码与对话。需要带回结论时，可在 /qh 中比较并审阅来源。', 'info');
    route(ctx, (h, activate) => restoreEntry(ctx, h, activate, e.preparation.targetId, false), true);
    return { cancel: true };
  });
  pi.on('session_before_fork', async (e, ctx) => {
    await route(ctx, (app, activate) => restoreEntry(ctx, app, activate, e.entryId, true));
    return { cancel: true };
  });
  pi.on('session_before_switch', async (e, ctx) => {
    if (e.reason === 'new') {
      report(ctx, '请在 /qh 从项目起点开新路径，新路径会绑定独立的 Git 分支。', 'info');
    } else if (!sameFile(e.targetSessionFile, ctx.sessionManager.getSessionFile())) {
      report(ctx, '本项目没有这份 Pi 会话的代码记录，当前发送目标已保留。', 'warning');
    } else {
      await route(ctx, async (app, activate) => {
        const paths = app.paths();
        const labels = paths.map((p) => p.ref + ' · ' + p.tip);
        const chosen =
          labels.length === 1 ? labels[0] : await ctx.ui.select('恢复已记录的 QHarness 路径', labels);
        const branch = paths[labels.indexOf(chosen ?? '')];
        if (branch) await activate(branch.tip, 'after', false, branch.id);
      });
    }
    return { cancel: true };
  });
}
