import { Worker } from 'node:worker_threads';
import type { Workspace, Snapshot } from './workspace.js';

type Operation = Exclude<keyof Workspace, 'root' | 'storage'>;
export interface WorkspaceRequest {
  id: number;
  method: Operation;
  args: unknown[];
  checkpoint?: Int32Array<SharedArrayBuffer>;
}
type Reply =
  | { id: number; value: unknown }
  | { id: number; error: Error }
  | { id: number; checkpoint: true };

/** One worker owns the project's Git processes, temporary indices and snapshot caches. */
export class WorkspaceClient {
  private worker: Worker;
  private nextId = 0;
  private pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    checkpoint?: () => void;
  }>();
  private failure?: Error;

  constructor(readonly root: string, storage: string) {
    this.worker = new Worker(new URL('./workspace-worker.js', import.meta.url), { workerData: { root, storage } });
    this.worker.on('message', (reply: Reply) => {
      const request = this.pending.get(reply.id);
      if (!request) return;
      if ('checkpoint' in reply) {
        request.checkpoint?.();
        return;
      }
      this.pending.delete(reply.id);
      if ('error' in reply) request.reject(reply.error);
      else request.resolve(reply.value);
    });
    this.worker.on('error', error => this.fail(error));
    this.worker.on('exit', code => this.fail(Error('Git 工作线程已退出 (' + code + ')')));
  }

  private fail(error: Error) {
    this.failure ??= error;
    for (const request of this.pending.values()) request.reject(this.failure);
    this.pending.clear();
  }

  private request<T>(method: Operation, args: unknown[], midpoint?: () => void): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      // Only fault-injection runs pause the worker at the actual half-restored filesystem.
      const signal = midpoint && new Int32Array(new SharedArrayBuffer(4));
      let checkpointError: Error | undefined;
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject: error => reject(checkpointError ?? error),
        checkpoint: signal && (() => {
          try { midpoint!(); }
          catch (error) { checkpointError = error instanceof Error ? error : Error(String(error)); }
          Atomics.store(signal, 0, checkpointError ? -1 : 1);
          Atomics.notify(signal, 0);
        }),
      });
      try {
        this.worker.postMessage({ id, method, args, checkpoint: signal } satisfies WorkspaceRequest);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  call<K extends Exclude<Operation, 'restore'>>(method: K, ...args: Parameters<Workspace[K]>) {
    return this.request<ReturnType<Workspace[K]>>(method, args);
  }

  restore(target: Snapshot, source: Snapshot, midpoint?: () => void) {
    return this.request<Snapshot>('restore', [target, undefined, source], midpoint);
  }

  async close() {
    this.fail(Error('Git 工作线程已关闭'));
    await this.worker.terminate();
  }
}
