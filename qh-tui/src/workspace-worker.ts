import { parentPort, workerData } from 'node:worker_threads';
import { Workspace } from './workspace.js';
import type { WorkspaceRequest } from './workspace-client.js';

const port = parentPort!;
const workspace = new Workspace(workerData.root, workerData.storage);

// Workspace operations are synchronous here, so requests execute in mailbox order.
port.on('message', ({ id, method, args, checkpoint }: WorkspaceRequest) => {
  try {
    if (method === 'restore' && checkpoint) {
      args[1] = () => {
        port.postMessage({ id, checkpoint: true });
        Atomics.wait(checkpoint, 0, 0);
        if (Atomics.load(checkpoint, 0) < 0) throw Error('轮次恢复在检查点中断');
      };
    }
    const value = Reflect.apply(workspace[method], workspace, args);
    port.postMessage({ id, value });
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error : Error(String(error)) });
  }
});
