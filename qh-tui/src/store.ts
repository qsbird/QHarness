import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export interface Branch {
  id: string;
  ref: string;
  tip: string;
  materialized: boolean;
  reviewOf?: string;
}
export interface Turn {
  id: string;
  parent: string | null;
  pathId: string;
  kind: 'root' | 'chat' | 'sync' | 'merge' | 'aborted' | 'review';
  text: string;
  answer: string;
  before: string;
  after: string;
  preAnchor: string | null;
  anchor: string | null;
}
export interface Position {
  pathId: string;
  turnId: string;
  ref: string;
  snapshot: string;
  anchor: string | null;
}

export class Store {
  private db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(
      'PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS records (collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(collection,id))'
    );
  }
  get<T>(collection: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM records WHERE collection=? AND id=?').get(collection, id);
    return row ? (JSON.parse(String(row.value)) as T) : undefined;
  }
  list<T>(collection: string): T[] {
    return this.db
      .prepare('SELECT value FROM records WHERE collection=? ORDER BY rowid')
      .all(collection)
      .map((row) => JSON.parse(String(row.value)) as T);
  }
  roundNumber(turnId: string): number {
    const row = this.db.prepare(`
      WITH RECURSIVE lineage(id, parent, kind) AS (
        SELECT id, json_extract(value, '$.parent'), json_extract(value, '$.kind')
        FROM records WHERE collection = 'turns' AND id = ?
        UNION
        SELECT r.id, json_extract(r.value, '$.parent'), json_extract(r.value, '$.kind')
        FROM lineage JOIN records r ON r.collection = 'turns' AND r.id = lineage.parent
      )
      SELECT count(*) AS round FROM lineage WHERE kind NOT IN ('root', 'sync', 'review')
    `).get(turnId)!;
    return Number(row.round);
  }
  put(collection: string, id: string, value: unknown) {
    this.db
      .prepare(
        'INSERT INTO records VALUES (?,?,?) ON CONFLICT(collection,id) DO UPDATE SET value=excluded.value'
      )
      .run(collection, id, JSON.stringify(value));
  }
  del(collection: string, id: string) {
    this.db.prepare('DELETE FROM records WHERE collection=? AND id=?').run(collection, id);
  }
  atomic(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  close() {
    this.db.close();
  }
}

// A listening pipe is owned by the process; the OS releases it even after abrupt exit.
export async function acquireProjectLock(projectKey: string): Promise<Server> {
  const endpoint =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\qharness-tui-' + projectKey
      : process.platform === 'linux'
        ? '\0qharness-tui-' + projectKey
        : join(tmpdir(), 'qh-' + projectKey.slice(0, 24) + '.sock');
  const server = createServer((socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once('error', (error) =>
      reject(new Error('工作目录已被占用，无法取得项目写锁：' + error.message))
    );
    server.listen(endpoint, () => resolve(server));
  });
}
