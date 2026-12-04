import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Server } from 'node:net';
import { assertOutsideProject, type Snapshot } from './workspace.js';
import { WorkspaceClient } from './workspace-client.js';
import { PiDriver, type ModelSelection, type PiOptions } from './pi.js';
import { extractCandidates, type Candidate } from './merge.js';
import { Store, acquireProjectLock, type Position, type Branch, type Turn } from './store.js';
export type { Turn, Position, Branch } from './store.js';
export interface Draft {
  id: string;
  source: string;
  target: string;
  base: string;
  sourcePathId: string;
  targetPathId: string;
  targetTipAtReview: string;
  candidates: Candidate[];
  delivered?: string;
}
type Options = {
  dataDir?: string;
  watch?: boolean;
  pi?: PiOptions;
  fault?: (stage: 'after-ref' | 'during-restore' | 'after-navigate' | 'after-delivery') => void;
};
interface SwitchJob {
  from: Position;
  to: Position;
  branch: Branch;
}
interface Hold {
  reason: string;
  snapshot: string;
  ref: string | null;
}
interface RunJob {
  id: string;
  position: Position;
  kind: 'chat' | 'sync' | 'merge';
  text: string;
  marker: string;
  fixed: string;
  draft?: string;
  selections: Candidate[];
}
const key = () => randomUUID();
const exec = promisify(execFile);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const positionKey = (p: Pick<Position, 'pathId' | 'turnId'>) => p.pathId + '/' + p.turnId;
const canonical = (name: string) => (process.platform === 'win32' ? name.toLowerCase() : name);
const dbPos = (p: Branch, t: Turn): Position => ({
  pathId: p.id,
  ref: p.ref,
  turnId: t.id,
  snapshot: t.after,
  anchor: t.anchor,
});

type PendingInput = { pathId: string; text: string; queued: boolean };

export class Harness {
  private queue: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private watchers: fs.FSWatcher[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private checkingInput = false;
  private stopping = false;
  private closing?: Promise<void>;
  private warning: string | null = null;
  private unsupported: string | null = null;
  private closed = false;
  private inputEpoch = 0;
  private readonly pendingInputs = new Set<PendingInput>();
  private constructor(
    private db: Store,
    private preferences: Store,
    private ws: WorkspaceClient,
    private pi: PiDriver,
    private lock: Server,
    private opts: Options
  ) {}

  static async open(project: string, opts: Options = {}): Promise<Harness> {
    const root = fs.realpathSync.native(
      (await exec('git', ['-C', project, 'rev-parse', '--show-toplevel'], { windowsHide: true })).stdout.trim()
    );
    const hash = createHash('sha256').update(canonical(root)).digest('hex');
    const base = path.resolve(
      opts.dataDir ??
        process.env.QHARNESS_DATA_DIR ??
        path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.local', 'share'), 'QHarness-TUI')
    );
    const dir = assertOutsideProject(root, path.join(base, hash));
    const lock = await acquireProjectLock(hash);
    let db: Store | undefined;
    let preferences: Store | undefined;
    let pi: PiDriver | undefined;
    let worker: WorkspaceClient | undefined;
    try {
      fs.mkdirSync(dir, { recursive: true });
      db = new Store(path.join(dir, 'tree.sqlite'));
      preferences = new Store(path.join(base, 'preferences.sqlite'));
      const ws = worker = new WorkspaceClient(root, path.join(dir, 'snapshots'));
      let app: Harness;
      const options = opts.pi?.extensionFactories?.length
        ? {
            ...opts.pi,
            extensionFactories: [
              ...opts.pi.extensionFactories,
              (api: import('@earendil-works/pi-coding-agent').ExtensionAPI) => {
                api.on('model_select', event => {
                  if (event.source === 'set' || event.source === 'cycle') app?.rememberSelection();
                });
                api.on('thinking_level_select', () => {
                  app?.rememberSelection();
                });
                api.on('session_compact', () => {
                  app?.rememberCursor();
                });
              },
            ],
          }
        : opts.pi;
      pi = await PiDriver.open(root, path.join(dir, 'pi'), db.get<string>('meta', 'piFile'), options);
      app = new Harness(db, preferences, ws, pi, lock, opts);
      pi.setToolGuard(async () => {
        const expected = app.active().ref;
        if (await ws.call('branch') !== expected || app.stopping)
          throw Error('工具已停止：Git 分支与本轮发送目标不一致或本轮已被中止');
      });
      await app.startup();
      if (app.issue()) {
        // Navigation and workspace writes must wait for recovery. Model settings
        // can already be shown for the active position rather than Pi's last leaf.
        const a = app.active();
        pi.restoreSelection(app.savedSelection(a), app.openingTail(a) ?? a.anchor);
      }
      if (opts.watch !== false) await app.watch(root);
      return app;
    } catch (e) {
      pi?.dispose();
      db?.close();
      preferences?.close();
      await worker?.close();
      await new Promise<void>((r) => lock.close(() => r()));
      throw e;
    }
  }

  private value<T>(name: string) {
    return this.db.get<T>('meta', name);
  }
  private set(name: string, value: unknown) {
    this.db.put('meta', name, value);
  }
  private clear(name: string) {
    this.db.del('meta', name);
  }
  private branch(id: string): Branch {
    const p = this.db.get<Branch>('paths', id);
    if (!p) throw Error('路径不存在');
    return p;
  }
  private turn(id: string): Turn {
    const t = this.db.get<Turn>('turns', id);
    if (!t) throw Error('轮次不存在');
    return t;
  }
  private draft(id: string): Draft {
    const d = this.db.get<Draft>('drafts', id);
    if (!d) throw Error('审阅草稿不存在');
    return d;
  }
  active(): Position {
    const a = this.value<Position>('active');
    if (!a) throw Error('尚未激活');
    return a;
  }
  get nativeSession() {
    return this.pi.session;
  }
  get nativeServices() {
    return this.pi.services;
  }
  get nativeSilent() {
    return this.pi.silent;
  }
  get nativeQueued() {
    let count = 0;
    for (const input of this.pendingInputs) if (input.queued) count++;
    return count;
  }
  nativePendingInput(pathId: string): Readonly<PendingInput> | undefined {
    let latest: PendingInput | undefined;
    for (const input of this.pendingInputs) if (input.pathId === pathId) latest = input;
    return latest;
  }
  isInternalPiTarget(id: string) {
    return this.pi.isInternalTarget(id);
  }

  private savedSelection(a: Position) {
    return this.db.get<ModelSelection>('pi-selections', positionKey(a));
  }
  private rememberSelection() {
    if (this.closed || this.closing || this.pi.navigating || this.value('switch')) return;
    const choice = this.pi.selection();
    if (!choice) return;
    this.preferences.put('settings', 'selection', choice);
    const a = this.value<Position>('active');
    if (a) this.db.put('pi-selections', positionKey(a), choice);
    this.rememberCursor();
  }
  private rememberCursor() {
    if (this.running || this.closed || this.pi.navigating || this.issue()) return;
    const a = this.value<Position>('active'),
      tip = this.pi.leaf();
    if (a && this.pi.extendsTurn(a.anchor)) {
      const choice = this.pi.selection();
      if (choice) this.db.put('pi-selections', positionKey(a), choice);
      if (tip && tip !== a.anchor) this.db.put('pi-cursors', positionKey(a), tip);
    }
  }

  private async restoreCursor(a: Position) {
    const tail = this.db.get<string>('pi-cursors', positionKey(a));
    await this.pi.navigate(tail && this.pi.extendsTurn(a.anchor, tail) ? tail : a.anchor);
    this.pi.restoreSelection(this.savedSelection(a));
  }

  private openingTail(a: Position) {
    const saved = this.db.get<string>('pi-cursors', positionKey(a));
    return [saved, this.pi.previousLeaf].find(tip => tip && this.pi.extendsTurn(a.anchor, tip));
  }
  private async restoreOpeningCursor() {
    const a = this.active();
    const tail = this.openingTail(a);
    if (tail ? tail !== this.pi.leaf() : !this.pi.extendsTurn(a.anchor)) await this.pi.navigate(tail ?? a.anchor);
    this.pi.restoreSelection(this.savedSelection(a));
  }

  private checkNativeWork() {
    if (this.pi.session.isBashRunning || this.pi.session.isCompacting)
      throw Error('请先完成或取消 Pi 的终端命令或压缩，再切换轮次');
  }

  attachNativeInput(): () => void {
    const session = this.pi.session;
    const detach = this.pi.attachInput(async (text, dispatch, queued) => {
      const intended = this.active().pathId;
      const epoch = this.inputEpoch;
      const input = { pathId: intended, text, queued };
      this.pendingInputs.add(input);
      this.changed();
      const removePending = () => {
        if (this.pendingInputs.delete(input)) this.changed();
      };
      const submission = this.serial(async () => {
        // Pi announces compaction_end just before releasing its compaction controller.
        if (queued && this.pi.session.isCompacting) await this.pi.session.waitForIdle();
        if (epoch !== this.inputEpoch) return;
        if (input.queued) {
          input.queued = false;
          this.changed();
        }
        this.checkNativeWork();
        await this.sendChat(text, intended, epoch, async () => {
          // Start listening after any silent sync. Pi displays this submission in
          // its transcript on message_start, even when a template rewrites it.
          const off = session.subscribe(event => {
            if (event.type === 'message_start' && event.message.role === 'user') removePending();
          });
          try { await dispatch(); } finally { off(); }
        });
      }).finally(removePending);
      if (queued) {
        // Pi's editor expects a queue submission to complete immediately.
        void submission.catch((e) => {
          this.warning = errorText(e);
          this.changed();
        });
      } else await submission;
    });
    const execute = session.executeBash.bind(session);
    session.executeBash = async (...args) => {
      const a = this.active();
      if (this.busy || this.stopping || this.pi.navigating || session.isCompacting)
        throw Error('请等待当前任务结束后再执行终端命令');
      return this.serial(async () => {
        await this.guard();
        this.checkNativeWork();
        const now = this.active();
        if (a.pathId !== now.pathId || a.turnId !== now.turnId || await this.ws.call('branch') !== a.ref)
          throw Error('终端命令的 Git 分支或发送位置已经改变');
        const result = await execute(...args);
        this.rememberCursor();
        return result;
      });
    };
    return () => {
      detach();
      session.executeBash = execute;
    };
  }
  paths() {
    return this.db.list<Branch>('paths');
  }
  turns() {
    return this.db.list<Turn>('turns');
  }
  roundNumber(turnId: string) {
    return this.db.roundNumber(turnId);
  }
  readyDrafts() {
    return this.db.list<Draft>('drafts').filter((d) => !d.delivered);
  }
  get busy() {
    return this.running || this.checkingInput;
  }
  watchError() {
    return this.warning;
  }
  issue(): string | null {
    if (this.unsupported) return this.unsupported;
    const hold = this.value<Hold>('hold');
    if (hold) return hold.reason;
    if (this.value('switch')) return '切换中断，需恢复原端或完成目标切换';
    if (this.value('run') && !this.running) return '上次对话尚待恢复，请重新打开项目';
    return null;
  }
  recoveryChoices(): ('original' | 'target' | 'attach')[] {
    if (this.unsupported) return [];
    if (this.value('switch')) return ['original', 'target', 'attach'];
    if (this.value('hold')) return ['original', 'attach'];
    return [];
  }
  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  private changed() {
    for (const fn of this.listeners) fn();
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(Error('工作台正在关闭'));
    const p = this.queue.then(() => {
      if (this.closing) throw Error('工作台正在关闭');
      return fn();
    });
    this.queue = p.then(
      () => {},
      () => {}
    );
    return p.finally(() => this.changed());
  }
  private assertReady() {
    const reason = this.issue();
    if (reason) throw Error(reason);
  }
  private async guard() {
    this.unsupported = (await this.ws.call('blockers')).join('，') || null;
    this.assertReady();
  }

  private async startup() {
    if (!this.value('active')) {
      const initial = await this.ws.call('inspect');
      if ('blockers' in initial) throw Error(initial.blockers.join('，'));
      const { ref, snapshot: snap } = initial;
      if (!ref) throw Error('首次打开请检出本地 Git 分支');
      const id = key(),
        pathId = key();
      const root: Turn = {
        id,
        parent: null,
        pathId,
        kind: 'root',
        text: '项目起点',
        answer: '',
        before: snap.id,
        after: snap.id,
        preAnchor: null,
        anchor: null,
      };
      const p: Branch = { id: pathId, ref, tip: id, materialized: true };
      this.db.atomic(() => {
        this.set('project', { root: this.ws.root, schema: 1 });
        this.set('piFile', this.pi.file);
        this.db.put('paths', pathId, p);
        this.db.put('turns', id, root);
        this.set('active', dbPos(p, root));
      });
      await this.restoreOpeningCursor();
      const preferred = this.preferences.get<ModelSelection>('settings', 'selection');
      if (preferred && !this.opts.pi?.model) {
        const runtime = this.pi.session.modelRuntime;
        // Native providers can resolve credentials without appearing in Pi's cached provider list.
        if (runtime.getModel(preferred.provider, preferred.modelId) &&
            (runtime.hasConfiguredAuth(preferred.provider) || await runtime.checkAuth(preferred.provider).catch(() => undefined)))
          this.pi.applySelection(preferred, true);
      }
      this.rememberCursor();
      return;
    }
    const switched = this.value<SwitchJob>('switch');
    const pending = this.value<RunJob>('run');
    if (switched || pending || this.value('hold')) {
      this.unsupported = (await this.ws.call('blockers')).join('，') || null;
      if (this.unsupported) return;
    }
    if (switched) {
      const { snapshot: snap, ref } = await this.ws.call('captureState');
      if (await this.matches(switched.to, snap)) {
        await this.finishSwitch(switched);
        return;
      }
      if (await this.matches(switched.from, snap))
        this.db.atomic(() => {
          this.clear('switch');
          this.clear('hold');
        });
      else {
        this.hold('恢复中断，当前文件已保全，请选择原端、目标端或归属当前位置', snap, ref);
        return;
      }
    }
    if (pending) {
      const state = await this.ws.call('captureState');
      if (state.ref === pending.position.ref) {
        await this.pi.recoverRun(pending.marker, pending.position.anchor);
        this.finishRun(pending, state.snapshot, '上次进程在本轮完成前退出');
      } else {
        this.hold('中断的运行期间 Git 分支发生变化，请选择当前现场的归属', state.snapshot, state.ref);
        return;
      }
    }
    if (this.value('hold')) return;
    await this.reconcile(true);
    if (!this.issue()) await this.restoreOpeningCursor();
  }
  private async matches(pos: Position, s: Snapshot) {
    const expected = await this.ws.call('load', pos.snapshot);
    const { head, ref } = await this.ws.call('headAndBranch');
    return ref === pos.ref && head === s.head && expected.id === s.id;
  }
  private hold(reason: string, snapshot: Snapshot, ref: string | null) {
    this.set('hold', { reason, snapshot: snapshot.id, ref } satisfies Hold);
  }
  private async reconcile(opening: boolean, inputEpoch?: number) {
    if (this.value('hold') || this.value('switch') || this.value('run')) await this.guard();
    const active = this.active();
    const state = await this.ws.call('inspect');
    if ('blockers' in state) {
      this.unsupported = state.blockers.join('，');
      if (opening) return;
      throw Error(this.unsupported);
    }
    this.unsupported = null;
    const { snapshot: s, ref } = state;
    if (ref === active.ref && (active.snapshot === s.id || (await this.ws.call('load', active.snapshot)).id === s.id)) return s;
    if (ref !== active.ref) {
      const other = this.paths().find((p) => p.materialized && p.ref === ref);
      if (other) {
        const target = dbPos(other, this.turn(other.tip));
        if (await this.matches(target, s)) {
          const job: SwitchJob = { from: active, to: target, branch: other };
          this.set('switch', job);
          await this.finishSwitch(job);
          return;
        }
      }
    }
    if (ref !== active.ref || opening) {
      this.hold('外部 Git 或离线文件与激活快照不一致。现场已保全，请选择归属或恢复原端', s, ref);
      return;
    }
    const before = await this.ws.call('load', active.snapshot);
    const changes = await this.ws.call('changes', before, s);
    const note = ['工作区变更', ...changes];
    if (before.head !== s.head) note.push('Git HEAD ' + before.head + ' → ' + s.head);
    if (before.indexTree !== s.indexTree) note.push('Git 暂存树 ' + before.indexTree + ' → ' + s.indexTree);
    if (inputEpoch !== undefined && inputEpoch !== this.inputEpoch) throw Error('发送已取消');
    await this.run('sync', note.join('\n'), s);
  }

  private async watch(root: string) {
    let checkingWriter = false;
    let writerChanged = false;
    const checkWriter = async () => {
      if ((!this.running && !this.pi.session.isBashRunning) || this.stopping || this.closing) return;
      writerChanged = true;
      if (checkingWriter) return;
      checkingWriter = true;
      try {
        while (writerChanged && !this.closing && !this.stopping) {
          writerChanged = false;
          const position = this.active();
          let branch: string | null | undefined;
          try { branch = await this.ws.call('branch'); }
          catch (e) { this.warning = errorText(e); }
          if (this.closing || this.stopping) break;
          if (branch === position.ref || positionKey(this.active()) !== positionKey(position)) continue;
          if (this.pi.session.isBashRunning) this.pi.session.abortBash();
          if (this.running) {
            this.stopping = true;
            await this.pi.abort();
          }
        }
      } catch (e) {
        this.warning = errorText(e);
        this.changed();
      } finally { checkingWriter = false; }
    };
    let pendingCheck = false;
    let changedWhilePending = false;
    const schedule = () => {
      if (this.closing || this.closed) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (this.closing) return;
        if (pendingCheck) {
          changedWhilePending = true;
          return;
        }
        pendingCheck = true;
        void this.syncWorkspace()
          .then(
            () => {
              this.warning = null;
            },
            (e) => {
              this.warning = errorText(e);
              this.changed();
            }
          )
          .finally(() => {
            pendingCheck = false;
            if (changedWhilePending) {
              changedWhilePending = false;
              schedule();
            }
          });
      }, 1000);
      this.timer.unref();
    };
    try {
      const listener = fs.watch(root, { recursive: true }, (_event, filename) => {
        const name = (filename ?? '').toString().replaceAll('\\', '/');
        if (name.startsWith('.git/') && !/^\.git\/(HEAD$|index$|refs\/heads\/)/.test(name)) return;
        if (!name || name === '.git/HEAD') checkWriter();
        schedule();
      });
      listener.on('error', (e) => {
        this.warning = '文件监测：' + e.message;
        this.changed();
      });
      this.watchers.push(listener);
      if (fs.statSync(path.join(root, '.git')).isFile()) {
        const gitDir = (await exec('git', ['-C', root, 'rev-parse', '--absolute-git-dir'], { windowsHide: true })).stdout.trim();
        this.watchers.push(
          fs
            .watch(gitDir, (_event, file) => {
              if (file === 'HEAD') checkWriter();
              if (file === 'HEAD' || file === 'index') schedule();
            })
            .on('error', schedule)
        );
      }
    } catch (e) {
      this.warning = '文件监测未启动，发送与切换时仍会核对磁盘：' + errorText(e);
    }
  }
  async syncWorkspace() {
    return this.serial(async () => {
      if (this.pi.session.isBashRunning || this.pi.session.isCompacting) return;
      await this.reconcile(false);
    });
  }
  preview(id: string) {
    const turn = this.turn(id);
    return {
      turn,
      transcript: this.pi.transcript(turn.preAnchor, turn.anchor),
      sources: [...new Set(this.adoptions(id).flatMap((c) => c.sources))],
    };
  }
  private lineage(id: string) {
    const nodes: Turn[] = [];
    let node: Turn | undefined = this.turn(id);
    while (node) {
      nodes.push(node);
      node = node.parent ? this.turn(node.parent) : undefined;
    }
    return nodes.reverse();
  }
  private pathAt(turn: Turn, pathId?: string) {
    const branch = this.branch(pathId ?? turn.pathId);
    if (pathId && !this.lineage(branch.tip).some((node) => node.id === turn.id))
      throw Error('选定的轮次不在该会话路径上');
    return branch;
  }

  async send(text: string) {
    if (!text.trim()) throw Error('请输入提示词');
    const intended = this.active().pathId;
    const epoch = this.inputEpoch;
    return this.serial(() => this.sendChat(text, intended, epoch));
  }
  private async sendChat(text: string, pathId: string, epoch: number, dispatch?: () => Promise<void>) {
    this.checkingInput = true;
    try {
      if (epoch !== this.inputEpoch) throw Error('发送已取消');
      const verified = await this.reconcile(false, epoch);
      this.assertReady();
      if (this.active().pathId !== pathId || epoch !== this.inputEpoch)
        throw Error('发送位置已变化或消息已取消');
      const fixed = verified ?? await this.ws.call('load', this.active().snapshot);
      if (epoch !== this.inputEpoch) throw Error('发送已取消');
      return await this.run('chat', text, fixed, undefined, [], dispatch, verified?.id === this.active().snapshot);
    } finally {
      this.checkingInput = false;
    }
  }
  async stop() {
    this.inputEpoch++;
    if (this.pi.session.isBashRunning) this.pi.session.abortBash();
    if (this.pi.session.isCompacting) {
      this.pi.session.abortCompaction();
      this.pi.session.abortBranchSummary();
    }
    if (this.running) {
      this.stopping = true;
      await this.pi.abort();
    }
    await this.queue;
  }
  private async run(
    kind: RunJob['kind'],
    text: string,
    fixed: Snapshot,
    draft?: string,
    selections: Candidate[] = [],
    nativeDispatch?: () => Promise<void>,
    verified = false
  ) {
    const a = this.active();
    const job: RunJob = {
      id: key(),
      position: a,
      kind,
      text,
      fixed: fixed.id,
      marker: '',
      draft,
      selections,
    };
    this.running = true;
    this.stopping = false;
    try {
      // A direct send can use the immediately preceding inspection. A Pi navigation
      // or a silent sync creates an intervening boundary and needs a fresh check.
      if (!this.pi.extendsTurn(a.anchor)) {
        await this.restoreCursor(a);
        verified = false;
      }
      if (!verified) {
        const state = await this.ws.call('captureState');
        if (state.ref !== a.ref || state.snapshot.id !== fixed.id)
          throw Error('输入目标的工作区又有变化，请等待同步后再次发送');
      }
      if (this.stopping || this.closing) throw Error('已停止');
      this.set('run', job);
      job.marker = this.pi.mark('operation', { id: job.id, kind });
      this.set('run', job);
      this.changed();
      let failure = '';
      try {
        if (this.stopping) throw Error('已停止');
        if (kind === 'sync')
          await this.pi.sync(text, (name, offset, limit) => this.ws.call('read', fixed, name, offset, limit));
        else if (nativeDispatch) await nativeDispatch();
        else await this.pi.prompt(text);
      } catch (e) {
        failure = errorText(e);
      }
      if (this.stopping && !failure) failure = '用户已停止';
      this.opts.fault?.('after-delivery');
      const now = await this.ws.call('captureState');
      if (now.ref !== a.ref) {
        this.hold('运行期间 Git 分支发生变化，当前现场已保全', now.snapshot, now.ref);
        throw Error(this.issue()!);
      }
      const t = this.finishRun(job, kind === 'sync' ? fixed : now.snapshot, failure);
      if (failure) throw Error(failure);
      return t;
    } finally {
      this.running = false;
      this.stopping = false;
      this.changed();
    }
  }
  private finishRun(job: RunJob, s: Snapshot, failure: string) {
    const a = job.position;
    const received = job.marker && job.kind === 'merge' && this.pi.receipt(job.marker, job.text);
    const anchor = this.pi.mark('turn-end', { turnId: job.id, status: failure ? 'aborted' : 'complete' });
    const t: Turn = {
      id: job.id,
      parent: a.turnId,
      pathId: a.pathId,
      kind: failure ? 'aborted' : job.kind,
      text: job.text,
      answer: failure || this.pi.answer(),
      before: a.snapshot,
      after: s.id,
      preAnchor: a.anchor,
      anchor,
    };
    const p = this.branch(a.pathId);
    p.tip = t.id;
    this.db.atomic(() => {
      this.db.put('turns', t.id, t);
      this.db.put('paths', p.id, p);
      const position = dbPos(p, t);
      this.set('active', position);
      const selection = this.running ? this.pi.selection() : undefined;
      if (selection) this.db.put('pi-selections', positionKey(position), selection);
      if (job.draft && received) {
        const d = this.draft(job.draft);
        d.delivered = t.id;
        this.db.put('drafts', d.id, d);
        this.db.put('adoptions', t.id, job.selections);
      }
      this.clear('run');
    });
    return t;
  }
  private adoptions(turnId: string): Candidate[] {
    return this.db.get<Candidate[]>('adoptions', turnId) ?? [];
  }
  private async finishSwitch(job: SwitchJob) {
    await this.restoreCursor(job.to);
    this.opts.fault?.('after-navigate');
    if (!await this.matches(job.to, await this.ws.call('capture'))) throw Error('恢复期间工作区再次变化，已保全两端快照');
    this.db.atomic(() => {
      this.db.put('paths', job.branch.id, { ...job.branch, materialized: true });
      this.set('active', job.to);
      this.clear('switch');
      this.clear('hold');
    });
  }
  private async changeTo(node: Turn, branch: Branch, source: Snapshot, origin: Branch) {
    const to = dbPos(branch, node),
      from = this.active();
    if (from.turnId === to.turnId && from.pathId === to.pathId && await this.matches(to, source)) return;
    this.checkNativeWork();
    this.rememberCursor();
    const job: SwitchJob = { from, to, branch };
    const target = await this.ws.call('load', to.snapshot);
    await this.ws.call('checkRestorePaths', source, target);
    this.db.atomic(() => {
      if (!branch.materialized) {
        const prior = positionKey({ pathId: origin.id, turnId: node.id });
        const cursor = this.db.get<string>('pi-cursors', prior);
        const choice = this.db.get<ModelSelection>('pi-selections', prior);
        if (cursor) this.db.put('pi-cursors', positionKey(to), cursor);
        if (choice) this.db.put('pi-selections', positionKey(to), choice);
      }
      this.set('switch', job);
    });
    await this.ws.call('checkout', branch.ref, target, !branch.materialized);
    this.opts.fault?.('after-ref');
    const restored = await this.ws.restore(target, source, this.opts.fault && (() => this.opts.fault!('during-restore')));
    if (!await this.matches(to, restored)) throw Error('代码与 Git 状态校验失败，请恢复切换操作');
    await this.finishSwitch(job);
  }
  private newBranch(node: Turn): Branch {
    const id = key();
    return { id, ref: 'qharness/' + id, tip: node.id, materialized: false };
  }
  private async select(id: string, boundary: 'before' | 'after', forceFork: boolean, pathId?: string, verified?: Snapshot) {
    const selected = this.turn(id);
    const rewriting = boundary === 'before' && selected.parent !== null;
    const target = rewriting ? this.turn(selected.parent!) : selected;
    const branch = this.pathAt(selected, pathId);
    const branchToUse =
      !forceFork && !rewriting && branch.tip === target.id ? branch : this.newBranch(target);
    const current = verified ?? await this.ws.call('capture');
    if (!await this.matches(this.active(), current)) throw Error('激活之前工作区又有变化，请重新选择');
    await this.changeTo(target, branchToUse, current, branch);
    return { prefill: rewriting ? selected.text : '' };
  }
  async activate(
    id: string,
    boundary: 'before' | 'after',
    options: { stop?: boolean; forceFork?: boolean; pathId?: string } = {}
  ) {
    this.checkNativeWork();
    if (this.busy) {
      if (!options.stop) throw Error('任务正在运行。请选择停止并切换');
      await this.stop();
    }
    return this.serial(async () => {
      const verified = await this.reconcile(false);
      if (!verified) await this.guard();
      return this.select(id, boundary, !!options.forceFork, options.pathId, verified);
    });
  }

  /** Give a mixed/foreign working tree a permanent, selectable recovery point before replacing it. */
  private async preserve(snapshot: Snapshot, parent: Turn) {
    if (snapshot.id === (await this.ws.call('load', parent.after)).id) return;
    const id =
      'saved-' +
      createHash('sha256')
        .update(parent.id + snapshot.id)
        .digest('hex')
        .slice(0, 24);
    if (this.db.get('turns', id)) return;
    const b = this.newBranch(parent);
    b.tip = id;
    const turn: Turn = {
      id,
      parent: parent.id,
      pathId: b.id,
      kind: 'aborted',
      text: '恢复前保全的工作区',
      answer: '可从此处恢复被保全的文件。',
      before: parent.after,
      after: snapshot.id,
      preAnchor: parent.anchor,
      anchor: parent.anchor,
    };
    this.db.atomic(() => {
      this.db.put('paths', b.id, b);
      this.db.put('turns', id, turn);
    });
  }
  async recover(choice: 'original' | 'target' | 'attach', parentId?: string) {
    return this.serial(async () => {
      this.checkNativeWork();
      const blocked = await this.ws.call('blockers');
      this.unsupported = blocked.join('，') || null;
      if (this.unsupported) throw Error(this.unsupported);
      let active = this.active();
      const job = this.value<SwitchJob>('switch'),
        hold = this.value<Hold>('hold');
      if (!job && !hold) return;
      const current = await this.ws.call('capture');
      const parent = this.turn(active.turnId);
      if (hold) await this.preserve(await this.ws.call('load', hold.snapshot), parent);
      await this.preserve(current, parent);
      const run = this.value<RunJob>('run');
      if (run) {
        await this.pi.recoverRun(run.marker, run.position.anchor);
        this.finishRun(run, await this.ws.call('load', run.position.snapshot), '运行中分支被外部切换，文件另行保全');
        active = this.active();
      }
      if (choice === 'attach') {
        const ref = await this.ws.call('branch');
        if (!ref) throw Error('归属前请先检出具名 Git 分支');
        const bound = this.paths().find((p) => p.ref === ref && p.materialized);
        const selected = this.turn(parentId ?? bound?.tip ?? active.turnId);
        if (bound && selected.id !== bound.tip)
          throw Error('该 Git 分支已绑定路径，请选其末端归属，或恢复后从历史轮另开');
        const b: Branch = bound ?? { id: key(), ref, tip: selected.id, materialized: true };
        const from = dbPos(b, selected);
        // Keep a recovery journal until the new externally edited state is represented by a turn.
        await this.pi.navigate(selected.anchor);
        const attach: RunJob = {
          id: key(),
          position: from,
          kind: 'sync',
          text: '接入外部工作区\n' + (await this.ws.call('changes', await this.ws.call('load', selected.after), current)).join('\n'),
          fixed: current.id,
          marker: this.pi.mark('external', { ref }),
          selections: [],
        };
        this.db.atomic(() => {
          this.db.put('paths', b.id, b);
          this.set('active', from);
          this.set('run', attach);
          this.clear('switch');
          this.clear('hold');
        });
        this.running = true;
        this.changed();
        let failure = '';
        try {
          await this.pi.sync(attach.text, (name, offset, limit) =>
            this.ws.call('read', current, name, offset, limit)
          );
        } catch (e) {
          failure = errorText(e);
        } finally {
          this.running = false;
        }
        if (await this.ws.call('branch') !== ref) {
          const state = await this.ws.call('captureState');
          this.hold('同步期间 Git 分支已切换，请确认归属', state.snapshot, state.ref);
          throw Error(this.issue()!);
        }
        this.finishRun(attach, current, failure);
        if (failure) throw Error(failure);
        return;
      }
      if (choice === 'target' && !job) throw Error('没有待完成的目标切换');
      const target = choice === 'target' ? job!.to : (job?.from ?? active);
      let b = choice === 'target' ? job!.branch : this.branch(target.pathId);
      // A real branch may have advanced externally. Keep its commits and use a fresh ref for the historical state.
      const snap = await this.ws.call('load', target.snapshot);
      const actualHead = await this.ws.call('refHead', b.ref);
      if ((actualHead && actualHead !== snap.head) || (!actualHead && b.materialized))
        b = this.newBranch(this.turn(target.turnId));
      const repair: SwitchJob = { from: active, to: { ...target, pathId: b.id, ref: b.ref }, branch: b };
      await this.ws.call('checkRestorePaths', current, snap);
      this.set('switch', repair);
      await this.ws.call('checkout', b.ref, snap, !b.materialized);
      const restored = await this.ws.restore(snap, current);
      if (!await this.matches(repair.to, restored)) throw Error('恢复校验失败，现场已保全');
      await this.finishSwitch(repair);
    });
  }

  async prepareMerge(
    sourceTip: string,
    targetTurn: string,
    options: { sourcePathId?: string; targetPathId?: string } = {}
  ): Promise<Draft> {
    return this.serial(async () => {
      const source = this.lineage(sourceTip),
        target = this.lineage(targetTurn);
      let n = 0;
      while (n < Math.min(source.length, target.length) && source[n].id === target[n].id) n++;
      if (!n) throw Error('来源和目标没有公共轮次');
      if (n === source.length) throw Error('所选来源在公共点之后没有独立轮次');
      const branch = this.pathAt(this.turn(targetTurn), options.targetPathId);
      const sourcePath = this.pathAt(this.turn(sourceTip), options.sourcePathId);
      const adopted = new Map<string, Candidate>();
      for (const node of target) for (const item of this.adoptions(node.id)) adopted.set(item.id, item);
      const evidence = [];
      for (const turn of source.slice(n)) {
        const before = await this.ws.call('load', turn.before);
        const after = await this.ws.call('load', turn.after);
        const changes = await this.ws.call('describeChanges', before, after);
        evidence.push({ id: turn.id, body: [turn.text, this.preview(turn.id).transcript, turn.answer, changes].join('\n') });
      }
      const candidates = await extractCandidates(this.pi, evidence, [...adopted.values()]);
      const targetAncestors = new Set(target.map((t) => t.id));
      const evidenceIds = new Set(evidence.map((t) => t.id));
      const proposals = new Map(candidates.map((item) => [item.id, item]));
      // A stateless extraction may omit a finding on a later pass. The user's unselected
      // findings remain available if both their original evidence and review are on these paths.
      for (const previous of this.db.list<Draft>('drafts')) {
        if (
          !previous.delivered ||
          !targetAncestors.has(previous.delivered) ||
          !evidenceIds.has(previous.source)
        )
          continue;
        for (const old of previous.candidates) {
          if (!old.sources.every((id) => evidenceIds.has(id))) continue;
          const fresh = proposals.get(old.id);
          if (fresh) fresh.seenBefore = true;
          else {
            const retained: Candidate = {
              ...old,
              seenBefore: true,
              state: adopted.get(old.id)?.text === old.text ? 'adopted' : old.revises ? 'revision' : 'new',
            };
            candidates.push(retained);
            proposals.set(retained.id, retained);
          }
        }
      }
      const draft: Draft = {
        id: key(),
        source: sourceTip,
        target: targetTurn,
        base: source[n - 1].id,
        sourcePathId: sourcePath.id,
        targetPathId: branch.id,
        targetTipAtReview: branch.tip,
        candidates,
      };
      this.db.put('drafts', draft.id, draft);
      return draft;
    });
  }
  async sendReviewedMerge(
    id: string,
    reviewedText: string,
    selected: string[],
    stale?: 'latest' | 'original',
    itemTexts: Record<string, string> = {}
  ) {
    return this.serial(async () => {
      this.checkNativeWork();
      const draft = this.draft(id);
      if (draft.delivered) return this.turn(draft.delivered);
      if (!reviewedText.trim()) throw Error('请输入审核后的完整提示词');
      const selections = [...new Set(selected)].map((id) => {
        const item = draft.candidates.find((c) => c.id === id);
        if (!item) throw Error('草稿不包含所选结论');
        return { ...item, text: itemTexts[id] ?? item.text };
      });
      if (!selections.length) throw Error('请至少选择一项结论');
      const verified = await this.reconcile(false);
      if (!verified) await this.guard();
      const target = this.branch(draft.targetPathId);
      const moved = target.tip !== draft.targetTipAtReview;
      if (moved && !stale) throw Error('STALE_TARGET 目标已推进，请选择最新轮或从原轮次分叉');
      const destination = moved && stale === 'latest' ? target.tip : draft.target;
      await this.select(destination, 'after', false, target.id, verified);
      this.assertReady();
      return this.run('merge', reviewedText, await this.ws.call('load', this.active().snapshot), draft.id, selections);
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.rememberCursor();
    clearTimeout(this.timer);
    for (const w of this.watchers) w.close();
    this.closing = Promise.resolve().then(() => this.shutdown());
    return this.closing;
  }
  private async shutdown() {
    try {
      await this.stop();
    } finally {
      this.closed = true;
      this.listeners.clear();
      try {
        this.pi.dispose();
      } finally {
        this.db.close();
        this.preferences.close();
        await this.ws.close();
        await new Promise<void>((r) => this.lock.close(() => r()));
      }
    }
  }
}
