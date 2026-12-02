import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Workspace } from '../src/workspace.js';
import { type LegacySnapshot, validateLegacySnapshot } from '../src/legacy-snapshots.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('v1 upgrades with saved ignore/attribute rules, retains staged content, and never opens ignored build blobs', t => {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'qh-legacy-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(dir)), base);
    assert.ok(path.basename(dir).startsWith('qh-legacy-'));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const repo = path.join(dir, 'repo'), storage = path.join(dir, 'snapshots');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(storage, 'manifests'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trimEnd();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'developer');
  git('config', 'user.email', 'dev@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'source'), 'base');
  git('add', 'source');
  git('commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'source'), 'historical index');
  git('add', 'source');
  const indexTree = git('write-tree');
  fs.writeFileSync(path.join(repo, 'source'), 'live staged');
  git('add', 'source');
  const liveIndex = git('write-tree');
  fs.writeFileSync(path.join(repo, '.gitignore'), '/extra\n');
  const entries: LegacySnapshot['entries'] = [];
  const file = (name: string, text: string, haveObject = true) => {
    const hash = sha(text);
    if (haveObject) {
      const objects = path.join(storage, 'objects', hash.slice(0, 2));
      fs.mkdirSync(objects, { recursive: true });
      fs.writeFileSync(path.join(objects, hash.slice(2)), text);
    }
    entries.push({ kind: 'file', path: name, mode: 0o644, hash });
  };
  file('.gitattributes', 'source text eol=lf\n');
  file('.gitignore', '/build/\n');
  entries.push({ kind: 'directory', path: 'build', mode: 0o755 });
  file('build/.gitignore', 'not backed up', false);
  file('build/generated', 'unavailable ignored content', false);
  file('extra', 'untracked document');
  entries.push({ kind: 'link', path: 'link', mode: 0o755, target: '../historical-target', linkType: 'file' });
  file('source', 'historical working tree\r\n');
  const id = sha(JSON.stringify([head, indexTree, entries]));
  const legacy = { id, head, indexTree, entries };
  const manifest = path.join(storage, 'manifests', id + '.json');
  fs.writeFileSync(manifest, JSON.stringify(legacy));
  const ws = new Workspace(repo, storage);
  const migrated = ws.load(id);
  assert.notEqual(migrated.id, id);
  assert.equal(migrated.indexTree, indexTree);
  assert.equal(migrated.head, head);
  assert.equal(git('ls-tree', '-r', '--name-only', migrated.worktree).split('\n').some(p => p.startsWith('build/')), false);
  assert.equal(git('show', migrated.worktree + ':extra'), 'untracked document');
  assert.equal(execFileSync('git', ['show', migrated.worktree + ':source'], { cwd: repo, encoding: 'utf8' }), 'historical working tree\n');
  assert.match(git('ls-tree', migrated.worktree, 'link'), /^120000 blob /);
  assert.equal(git('show', migrated.worktree + ':link'), '../historical-target');
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), '/extra\n');
  assert.equal(git('write-tree'), liveIndex);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), legacy);
  assert.ok(!fs.readdirSync(storage).some(n => n.startsWith('upgrade-')));
  // A new process reuses the alias without reading payloads again.
  const sourceHash = sha('historical working tree\r\n');
  fs.unlinkSync(path.join(storage, 'objects', sourceHash.slice(0, 2), sourceHash.slice(2)));
  assert.equal(new Workspace(repo, storage).load(id).id, migrated.id);
});

test('v1 rejects an invalid path even with a matching manifest fingerprint', () => {
  const head = 'a'.repeat(40), indexTree = 'b'.repeat(40);
  const entries = [{ kind: 'file', path: '../escape', mode: 0o644, hash: sha('untrusted') }];
  const id = sha(JSON.stringify([head, indexTree, entries]));
  assert.throws(() => validateLegacySnapshot(id, { id, head, indexTree, entries }), /清单无效/);
});
