import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { Workspace } from "../src/workspace.js";

function fixture(t: { after(fn: () => void): void }) {
  const base = fs.realpathSync(os.tmpdir());
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(base, "qh-workspace-")));
  assert.equal(path.dirname(tmp), base);
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(tmp)), base);
    assert.ok(path.basename(tmp).startsWith("qh-workspace-"));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(tmp, "repo");
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const put = (name: string, bytes: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), bytes);
  };
  git("init", "-q", "-b", "A");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  put(".gitignore", "/build/\n");
  put("src", "c3");
  git("add", ".gitignore", "src");
  git("commit", "-qm", "c3");
  const workspace = new Workspace(root, path.join(tmp, "store"));
  return { workspace, root, tmp, git, put };
}

test("full staged and unstaged state roundtrips through a normal commit on B and git gc", t => {
  const { workspace: w, git, root, tmp, put } = fixture(t);
  put("src", "index-only");
  git("add", "src");
  put("src", "worktree-only");
  put("new test", "untracked");
  put("build/cache", Buffer.from([0, 8, 255, 128]));
  fs.mkdirSync(path.join(root, "empty"));
  const a3 = w.capture();
  assert.equal(git("show", a3.id + ":src"), "worktree-only");
  assert.equal(git("show", a3.id + "^2:src"), "index-only");
  assert.equal(git("rev-parse", a3.id + "^1"), a3.head);
  assert.equal(git("ls-tree", "-r", "--name-only", a3.id, "--", "build"), "");
  assert.equal(fs.existsSync(path.join(tmp, "store", "objects")), false);
  assert.equal(fs.existsSync(path.join(tmp, "store", "manifests")), false);
  put("build/cache", "new local build");
  assert.equal(w.capture().id, a3.id);
  put("src", "c8");
  git("add", "src");
  git("commit", "-qm", "c8");
  put("new test", "different");
  put("only-on-A", "A");
  const a8 = w.capture();
  git("gc", "--prune=now");
  w.checkout("qharness/B", a3, true);
  w.restore(w.load(a3.id));
  assert.equal(git("show", ":src"), "index-only");
  assert.equal(w.read(a3, "src"), "worktree-only");
  assert.equal(w.capture().id, a3.id);
  assert.equal(fs.existsSync(path.join(root, "only-on-A")), false);
  assert.equal(fs.readFileSync(path.join(root, "build/cache"), "utf8"), "new local build");
  git("commit", "-qm", "normal B commit");
  assert.equal(git("rev-parse", "HEAD^"), a3.head);
  assert.equal(git("rev-parse", "A"), a8.head);
  assert.throws(() => w.checkout("qharness/B", a3, false));
  w.checkout("A", a8, false);
  w.restore(a8);
  assert.equal(w.capture().id, a8.id);
  assert.ok(w.changes(a3, a8).includes("only-on-A"));
  assert.throws(() => w.read(a3, "../elsewhere"));
});

test("a fork with identical files checks for a late IDE edit before accepting the checkout", t => {
  const { workspace, put, root } = fixture(t);
  const source = workspace.capture();
  workspace.checkout("qharness/B", source, true);
  assert.equal(workspace.restore(source, undefined, source).id, source.id);
  put("src", "late IDE edit");
  assert.throws(() => workspace.restore(source, undefined, source), /外部修改/);
  assert.equal(fs.readFileSync(path.join(root, "src"), "utf8"), "late IDE edit");
});

test("a failed restore can snapshot mixed state and restore later", t => {
  const { workspace: w, put } = fixture(t);
  const start = w.capture();
  put("src", "different");
  put("new1", "one"); put("new2", "two");
  const end = w.capture();
  assert.throws(() => w.restore(start, () => { throw Error("power cut"); }), /power cut/);
  put("new third party", "manual");
  const mixed = w.capture();
  assert.notEqual(mixed.id, start.id);
  assert.notEqual(mixed.id, end.id);
  w.restore(start);
  w.restore(mixed);
  assert.equal(w.read(mixed, "new third party"), "manual");
});

test("an ignored junction is left in place when restoring code", t => {
  const { workspace: w, tmp, root, put } = fixture(t);
  const outer = path.join(tmp, "other");
  fs.mkdirSync(outer);
  fs.writeFileSync(path.join(outer, "secret"), "keep");
  put(".gitignore", "/dir/\n");
  try { fs.symlinkSync(outer, path.join(root, "dir"), process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.skip("The current sandbox does not permit creating junctions or symlinks");
    return;
  }
  const linked = w.capture();
  put("src", "new code");
  w.restore(linked);
  assert.equal(fs.lstatSync(path.join(root, "dir")).isSymbolicLink(), true);
  assert.throws(() => w.read(linked, "dir/secret"));
  assert.equal(fs.readFileSync(path.join(outer, "secret"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(root, "src"), "utf8"), "c3");
});

test("an IDE write between checkout and restore is preserved", t => {
  const { workspace: w, put, root } = fixture(t);
  const old = w.capture();
  put("src", "original A draft");
  const a = w.capture();
  w.checkout("B", old, true);
  put("src", "fresh external edit");
  assert.throws(() => w.restore(old, undefined, a), /外部修改/);
  assert.equal(fs.readFileSync(path.join(root, "src"), "utf8"), "fresh external edit");
});

test("Git checkout honors attributes while historical reads use canonical Git blobs", t => {
  const { workspace: w, root, put } = fixture(t);
  const file = path.join(root, "source.txt");
  put(".gitattributes", "*.txt text eol=crlf\n");
  put("source.txt", "first\r\n");
  const first = w.capture();
  put("source.txt", "second\r\n");
  w.restore(first);
  assert.equal(fs.readFileSync(file, "utf8"), "first\r\n");
  assert.equal(w.read(first, "source.txt"), "first\n");
});

test("snapshot reads bound memory and preserve multi-byte characters across pages", t => {
  const { workspace: w, put } = fixture(t);
  put("notes", "试ab");
  const s = w.capture();
  assert.equal(w.read(s, "notes", 0, 1), "试\n[下一页 offset=3，总字节=5]");
  assert.equal(w.read(s, "notes", 3, 2), "ab");
});

test("merge evidence includes fixed code hunks, stage-only changes and binary references", t => {
  const { workspace: w, put, git } = fixture(t);
  put("src", "header\nretry=1\nfooter\n");
  const a = w.capture();
  put("src", "header\nretry=3\nfooter\n");
  git("add", "src");
  put("build/cache", Buffer.from([0, 255, 128, 10]));
  put("data.bin", Buffer.from([0, 255, 128, 10]));
  const b = w.capture();
  put("src", "live edits must never leak into the review");
  const description = w.describeChanges(a, b);
  assert.match(description, /-retry=1\n\+retry=3/);
  assert.match(description, /暂存变化 "src"/);
  assert.match(description, /"data\.bin".*100644 [a-f0-9]{40,64}/);
  assert.doesNotMatch(description, /build\/cache/);
  assert.doesNotMatch(description, /live edits|header|footer/);
});

test("special Git states block mutation without touching files", t => {
  const { workspace: w, git, put, root } = fixture(t);
  git("tag", "A"); // The tag and branch can share a short name.
  assert.equal(w.branch(), "A");
  const snapshot = w.capture();
  put("intent", "in progress"); git("add", "-N", "intent");
  assert.ok(w.blockers().length);
  assert.throws(() => w.restore(snapshot));
  assert.equal(fs.readFileSync(path.join(root, "intent"), "utf8"), "in progress");
  git("reset", "--", "intent");
  fs.writeFileSync(path.join(root, ".git", "MERGE_HEAD"), snapshot.head + "\n");
  assert.ok(w.blockers().length);
  assert.throws(() => w.checkout("other", snapshot, true));
});
