import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Snapshot } from './workspace.js';

type LegacyEntry = { path: string; mode: number } & (
  | { kind: 'directory' }
  | { kind: 'file'; hash: string }
  | { kind: 'link'; target: string; linkType: 'file' | 'dir' | 'junction' }
);

export interface LegacySnapshot {
  id: string;
  head: string;
  indexTree: string;
  entries: LegacyEntry[];
}

const sha256 = /^[0-9a-f]{64}$/;
const gitOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function validateLegacySnapshot(id: string, value: unknown): LegacySnapshot {
  const s = value as LegacySnapshot | null;
  const invalid = () => new Error('旧快照清单无效: ' + id);
  if (!s || !sha256.test(id) || s.id !== id || !gitOid.test(s.head) || !gitOid.test(s.indexTree) ||
      !Array.isArray(s.entries) || createHash('sha256').update(JSON.stringify([s.head, s.indexTree, s.entries])).digest('hex') !== id) throw invalid();
  const paths = new Map<string, LegacyEntry['kind']>();
  for (const e of s.entries) {
    if (typeof e?.path !== 'string' || e.path.includes('\0') ||
        (process.platform === 'win32' && /[:\\]/.test(e.path)) || !Number.isInteger(e.mode)) throw invalid();
    const parts = e.path.split('/');
    if (parts.some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git') || paths.has(e.path)) throw invalid();
    const parent = path.posix.dirname(e.path);
    if (parent !== '.' && paths.get(parent) !== 'directory') throw invalid();
    if (e.kind === 'file' ? !sha256.test(e.hash) :
        e.kind === 'link' ? (typeof e.target !== 'string' || !['file', 'dir', 'junction'].includes(e.linkType)) :
        e.kind !== 'directory') throw invalid();
    paths.set(e.path, e.kind);
  }
  return s;
}

function runGit(cwd: string, env: NodeJS.ProcessEnv, args: string[], input?: Buffer, allowOne = false): string {
  const r = spawnSync('git', args, { cwd, env, input, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0 && !(allowOne && r.status === 1)) throw new Error('旧快照转换失败: ' + (r.stderr || args[0]).trim());
  return r.stdout;
}

function verifyFile(blob: string, hash: string) {
  const fd = fs.openSync(blob, 'r');
  try {
    const actual = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buffer);
      if (!n) break;
      actual.update(buffer.subarray(0, n));
    }
    if (actual.digest('hex') !== hash) throw Error('旧快照文件内容损坏: ' + hash);
  } finally { fs.closeSync(fd); }
}

/** Convert a v1 image lazily. The old database, manifest, payloads and user's index remain intact. */
export function upgradeLegacySnapshot(root: string, storage: string, legacy: LegacySnapshot,
  save: (image: { head: string; indexTree: string; worktree: string }) => Snapshot,
  loadCurrent: (id: string) => Snapshot): Snapshot {
  const aliases = path.join(storage, 'upgrades');
  fs.mkdirSync(aliases, { recursive: true });
  const alias = path.join(aliases, legacy.id);
  if (fs.existsSync(alias)) {
    const id = fs.readFileSync(alias, 'utf8').trim();
    if (!gitOid.test(id) || id === legacy.id) throw Error('旧快照映射无效: ' + alias);
    return loadCurrent(id);
  }
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
  const gitDir = runGit(root, cleanEnv, ['rev-parse', '--absolute-git-dir']).trimEnd();
  const scratch = fs.mkdtempSync(path.join(storage, 'upgrade-'));
  const work = path.join(scratch, 'tree');
  const env = { ...cleanEnv, GIT_DIR: gitDir, GIT_WORK_TREE: work, GIT_INDEX_FILE: path.join(scratch, 'index'), GIT_TERMINAL_PROMPT: '0' };
  const git = (args: string[], input?: Buffer, allowOne = false) =>
    runGit(work, env, ['-c', 'core.hooksPath=' + path.join(scratch, 'no-hooks'),
      '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false', ...args], input, allowOne);
  const list = (names: string[]) => Buffer.from(names.join('\0') + '\0', 'utf8');
  const ignored = (names: string[]) => new Set(names.length
    ? git(['check-ignore', '--no-index', '--stdin', '-z'], list(names.map(n => './' + n)), true)
        .split('\0').filter(Boolean).map(n => n.replace(/^\.\//, '')) : []);
  const verified = new Set<string>();
  const materialize = (e: LegacyEntry & { kind: 'file' }) => {
    const blob = path.join(storage, 'objects', e.hash.slice(0, 2), e.hash.slice(2));
    if (!verified.has(e.hash)) { verifyFile(blob, e.hash); verified.add(e.hash); }
    const dst = path.join(work, e.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    // Both paths are on the snapshot store's volume. Never chmod, rewrite, or stage changes back through this link.
    try { fs.linkSync(blob, dst); }
    catch (err) {
      if (!['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'EMLINK'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      fs.copyFileSync(blob, dst, fs.constants.COPYFILE_EXCL);
    }
  };
  try {
    fs.mkdirSync(work);
    git(['read-tree', legacy.indexTree]);
    const tracked = new Map<string,string>();
    for (const record of git(['ls-files', '--stage', '-z']).split('\0').filter(Boolean)) {
      const sep = record.indexOf('\t');
      tracked.set(record.slice(sep + 1), record.slice(0, 6));
    }
    // Git consults ignore files in ancestors even if the ignore file itself is ignored.
    // Hydrate from the historical image in depth order; never visit excluded build subtrees.
    const ignoreFiles = legacy.entries.filter((e): e is LegacyEntry & {kind: 'file'} => {
      const name = path.posix.basename(e.path);
      return e.kind === 'file' && (process.platform === 'win32' ? name.toLowerCase() : name) === '.gitignore';
    });
    const levels = new Map<number, typeof ignoreFiles>();
    for (const e of ignoreFiles) {
      const depth = e.path.split('/').length;
      if (!levels.has(depth)) levels.set(depth, []);
      levels.get(depth)!.push(e);
    }
    const present = new Set<string>();
    for (const depth of [...levels.keys()].sort((a, b) => a - b)) {
      const files = levels.get(depth)!;
      const parents = (e: LegacyEntry) => path.posix.dirname(e.path) + '/';
      const excluded = depth > 1 ? ignored([...new Set(files.map(parents))]) : new Set<string>();
      for (const e of files) {
        if (excluded.has(parents(e))) continue;
        materialize(e); present.add(e.path);
      }
    }
    const files = legacy.entries.filter(e => e.kind !== 'directory');
    const excluded = ignored(files.filter(e => !tracked.has(e.path)).map(e => e.path));
    const special: string[] = [];
    const executable: string[] = [];
    const ordinary: string[] = [];
    const fileMode = git(['config', '--default', 'true', '--type=bool', '--get', 'core.filemode']).trim() === 'true';
    for (const e of files) {
      if (excluded.has(e.path)) continue;
      if (e.kind === 'file') {
        if (!present.has(e.path)) materialize(e);
        if (fileMode) ((e.mode & 0o100) ? executable : ordinary).push(e.path);
      } else if (e.linkType === 'junction') {
        if (tracked.has(e.path)) throw Error('旧快照包含 Git 无法还原的已跟踪 junction: ' + e.path);
      } else {
        // Git stores the target bytes and 120000 mode. Do not create a link into the live filesystem.
        const oid = git(['hash-object', '-w', '--stdin'], Buffer.from(e.target)).trim();
        special.push('120000 ' + oid + '\t' + e.path);
      }
    }
    // Files have a private working tree and index; use the snapshot's attributes, including EOL/clean rules.
    git(['-c', 'core.filemode=false', 'add', '-A', '--', '.']);
    if (special.length) git(['update-index', '-z', '--index-info'], list(special));
    if (executable.length) git(['update-index', '--chmod=+x', '-z', '--stdin'], list(executable));
    if (ordinary.length) git(['update-index', '--chmod=-x', '-z', '--stdin'], list(ordinary));
    const worktree = git(['write-tree']).trim();
    const snapshot = save({ head: legacy.head, indexTree: legacy.indexTree, worktree });
    const tmp = alias + '.' + randomUUID();
    try {
      fs.writeFileSync(tmp, snapshot.id, { flag: 'wx', flush: true });
      fs.renameSync(tmp, alias);
    } finally { fs.rmSync(tmp, { force: true }); }
    return snapshot;
  } finally {
    if (path.dirname(scratch) !== storage || !path.basename(scratch).startsWith('upgrade-')) throw Error('临时转换路径无效');
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 2 });
  }
}
