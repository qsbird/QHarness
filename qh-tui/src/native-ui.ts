import { AgentSessionRuntime, CustomEditor, InteractiveMode } from './pi-sdk.js';
import type {
  AgentSession,
  ExtensionContext,
  ExtensionFactory,
  InteractiveModeOptions,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Editor, setKeybindings, setKittyProtocolActive } from '@earendil-works/pi-tui';
import type { Harness } from './harness.js';
import { registerNativeNavigation } from './native-navigation.js';
import { destinationLine, editorTheme, Workbench } from './tui.js';
import { TabGesture } from './tab-gesture.js';

type Location = { pathId: string; turnId: string };
const key = (pos: Location) => pos.pathId + '/' + pos.turnId;

// The transcript can start after compaction; classify entries using their full parent chain.
export function visibleHistory(entries: SessionEntry[], branch: SessionEntry[]): SessionEntry[] {
  const hidden = new Set<string>();
  let silent = false;
  for (const entry of branch) {
    if (entry.type === 'custom' && entry.customType === 'qh.operation') {
      silent = (entry.data as { kind?: string } | undefined)?.kind === 'sync';
    } else if (
      (entry.type === 'custom' && entry.customType === 'qh.external') ||
      (entry.type === 'custom_message' && entry.customType === 'qh.workspace-sync')
    ) {
      silent = true;
    }
    if (silent) hidden.add(entry.id);
    if (entry.type === 'custom' && entry.customType === 'qh.turn-end') silent = false;
  }
  return entries.filter((e) => !hidden.has(e.id));
}

// Pi uses the session manager's history for display and the agent's context for inference.
// Filter only the native display subscriber and its history reader. All operations, including
// prompt, model selection, navigation and tools, run on the single harness-owned session.
function presentation(app: Harness, confirmStop: () => Promise<boolean>): AgentSession {
  const session = app.nativeSession,
    manager = session.sessionManager;
  let closed = false;
  const history = new Proxy(manager, {
    get(target, property) {
      // Pi's /resume uses getSessionDir for the project list and this flag for its
      // "all" list. Keep the real active path for selection and deletion protection.
      if (property === 'usesDefaultSessionDir') return () => true;
      if (closed && property === 'isPersisted') return () => false; // Skip Pi's standalone resume hint.
      if (property === 'buildContextEntries')
        return () => visibleHistory(target.buildContextEntries(), target.getBranch());
      const member = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  const subscribe: AgentSession['subscribe'] = (listener) =>
    session.subscribe((event) => {
      if (!app.nativeSilent) return listener(event);
    });
  let submissions = 0;
  const prompt: AgentSession['prompt'] = async (text, options) => {
    submissions++;
    try {
      await session.prompt(text, options);
    } finally {
      submissions--;
    }
  };
  const { abort, navigateTree } = nativeStopActions(app, session, confirmStop);
  return new Proxy(session, {
    get(target, property) {
      if (property === 'sessionManager') return history;
      if (property === 'dispose')
        return () => {
          closed = true;
          target.dispose();
        };
      if (property === 'subscribe') return subscribe;
      if (property === 'prompt') return prompt;
      if (property === 'abort') return abort;
      if (property === 'navigateTree') return navigateTree;
      // During preflight and finalization the agent may be idle while its submitted
      // prompt is still running. Route follow-ups immediately so QHarness can bind
      // them to the submitting path before any tree action changes the target.
      if (property === 'isStreaming') return submissions > 0 || app.busy || target.isStreaming;
      const member = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

export function nativeStopActions(
  app: Pick<Harness, 'busy' | 'nativeQueued' | 'stop'>,
  session: Pick<AgentSession, 'abort' | 'navigateTree'>,
  confirmStop: () => Promise<boolean>
): Pick<AgentSession, 'abort' | 'navigateTree'> {
  let cancelled = false;
  return {
    async abort() {
      if (!app.busy && !app.nativeQueued) return session.abort();
      if (await confirmStop()) {
        await app.stop();
        return;
      }
      // InteractiveMode 1.6 also calls abort for Escape. Only veto the navigateTree
      // continuation of this same key action. A later explicit selection is independent.
      cancelled = true;
      setImmediate(() => {
        cancelled = false;
      });
    },
    async navigateTree(id, options) {
      if (!cancelled) return session.navigateTree(id, options);
      cancelled = false;
      return { cancelled: true };
    },
  };
}

class ManagedRuntime extends AgentSessionRuntime {
  private binding?: (session: AgentSession) => Promise<void>;
  constructor(
    private app: Harness,
    private disconnect: () => void,
    confirmStop: () => Promise<boolean>
  ) {
    super(presentation(app, confirmStop), app.nativeServices, async () => {
      throw Error('此会话由 QHarness 管理，请从 /qh 选择轮次');
    });
  }
  override setRebindSession(fn?: (session: AgentSession) => Promise<void>) {
    super.setRebindSession(fn);
    this.binding = fn;
  }
  async refresh() {
    // InteractiveMode supplies this public runtime callback to repaint the transcript and
    // resubscribe its normal tool/stream renderer after a change of active context.
    await this.binding?.(this.session);
  }
  override async dispose() {
    this.disconnect();
    try {
      await this.app.stop();
      await super.dispose();
    } finally {
      await this.app.close();
    }
  }
}

/** Register before constructing AgentSession so Pi includes /qh in its native autocomplete. */
export function createNativeUI() {
  let app: Harness | undefined, runtime: ManagedRuntime | undefined, ui: ExtensionContext['ui'] | undefined;
  let disconnect: (() => void) | undefined, view: Workbench | undefined;
  let rendered: Location | undefined,
    pending: NodeJS.Immediate | undefined,
    widgetKey = '';
  let refreshing = false;
  const drafts = new Map<string, string>();
  const tab = new TabGesture();
  let offInput: (() => void) | undefined;

  function updateWidget() {
    if (!app || !ui) return;
    const active = app.active(),
      notice = app.issue() || app.watchError() || '';
    const queued = app.nativeQueued;
    const signature = key(active) + '\n' + queued + '\n' + notice;
    if (signature === widgetKey) return;
    widgetKey = signature;
    const lines = [destinationLine(app) + (queued ? ' · 等待发送 ' + queued + ' 条' : '')];
    if (notice) lines.push(notice.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ') + ' · /qh 查看');
    ui.setWidget('qh-destination', lines, { placement: 'aboveEditor' });
  }
  async function restored(ctx: ExtensionContext, prefill: string, previous: Location, draft: string) {
    if (!app || !runtime) return;
    if (pending) {
      clearImmediate(pending);
      pending = undefined;
    }
    const next = app.active();
    drafts.set(key(previous), draft);
    rendered = next;
    refreshing = true;
    try {
      await runtime.refresh();
      (ui ?? ctx.ui).setEditorText(prefill || drafts.get(key(next)) || '');
    } finally {
      refreshing = false;
    }
    updateWidget();
  }
  async function tree(ctx: ExtensionContext, originalDraft?: string) {
    if (!app || view || !ctx.hasUI) return;
    const previous = app.active(),
      draft = originalDraft ?? ctx.ui.getEditorText();
    const result = await ctx.ui
      .custom<{ prefill: string } | undefined>(
        (tui, theme, keys, done) => {
          // The extension editor uses pi-tui directly. Share the native runtime's
          // configured shortcuts and negotiated input protocol on every opening.
          setKeybindings(keys);
          setKittyProtocolActive(tui.terminal.kittyProtocolActive);
          view = new Workbench(
            app!,
            new Editor(tui, editorTheme),
            () => tui.terminal.rows,
            () => tui.requestRender(),
            done,
            theme,
            () => tab.returning()
          );
          return view;
        },
        { overlay: true, overlayOptions: { width: '100%', maxHeight: '100%', anchor: 'center' } }
      )
      .finally(() => {
        view = undefined;
      });
    if (result || key(previous) !== key(app.active())) {
      await restored(ctx, result?.prefill ?? '', previous, draft);
    } else if (ctx.ui.getEditorText() !== draft) {
      ctx.ui.setEditorText(draft);
    }
  }
  const extension: ExtensionFactory = (pi) => {
    pi.on('session_start', (_event, ctx) => {
      if (!app || !ctx.hasUI) return;
      ui = ctx.ui;
      offInput?.();
      tab.reset();
      ctx.ui.setEditorComponent((tui, theme, keys) => {
        const editor = new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
        const chat = {
          focused: () => editor.focused && !view,
          draft: () => editor.getExpandedText(),
          complete: () => { editor.handleInput('\t'); tui.requestRender(); },
          open: (draft: string) => {
            void tree(ctx, draft).catch(error => ctx.ui.notify(String(error), 'error'));
          },
        };
        offInput = ctx.ui.onTerminalInput(data =>
          tab.input(data, tui.terminal.kittyProtocolActive, chat) ? { consume: true } : undefined
        );
        return editor;
      });
      widgetKey = '';
      updateWidget();
    });
    pi.registerCommand('qh', {
      description: '回看轮次、分叉、比较与恢复代码',
      handler: (_args, ctx) => tree(ctx),
    });
    pi.registerShortcut('f6', { description: '打开 QHarness 轮次树并保留草稿', handler: ctx => tree(ctx) });
    registerNativeNavigation(pi, () => app, restored);
  };
  function createMode(harness: Harness, options: InteractiveModeOptions = {}) {
    app = harness;
    rendered = app.active();
    const detach = harness.attachNativeInput();
    const off = app.onChange(() => {
      updateWidget();
      view?.change();
      // A Git checkout in the IDE can select another bound branch without a command.
      // Let a pending explicit navigation supply its editor draft before handling it here.
      if (rendered && rendered.pathId !== harness.active().pathId && !view && !pending && !refreshing) {
        const previous = rendered;
        pending = setImmediate(() => {
          pending = undefined;
          if (!ui || !runtime || view || previous.pathId === harness.active().pathId) return;
          drafts.set(key(previous), ui.getEditorText());
          rendered = harness.active();
          refreshing = true;
          void runtime
            .refresh()
            .then(() => ui?.setEditorText(drafts.get(key(harness.active())) || ''))
            .catch((error) => ui?.notify(String(error), 'error'))
            .finally(() => {
              refreshing = false;
            });
        });
      } else if (!view && !refreshing && rendered?.pathId === harness.active().pathId) {
        rendered = harness.active();
      }
    });
    disconnect = () => {
      offInput?.();
      offInput = undefined;
      tab.reset();
      off();
      detach();
      if (pending) clearImmediate(pending);
      pending = undefined;
      ui = undefined;
    };
    runtime = new ManagedRuntime(
      harness,
      disconnect,
      async () =>
        (await ui?.confirm(
          '停止当前任务？',
          harness.nativeQueued
            ? '已完成的修改会保留，当前路径等待发送的 ' + harness.nativeQueued + ' 条消息会取消。'
            : '已完成的修改会保留。选择否可继续当前任务并留在本轮。'
        )) ?? false
    );
    return new InteractiveMode(runtime, options);
  }
  return {
    extension,
    createMode,
    async run(harness: Harness, options: InteractiveModeOptions = {}) {
      try {
        await createMode(harness, options).run();
      } finally {
        disconnect?.();
      }
    },
  };
}
