import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GitWorktree } from "../src/git-scope.js";

function project(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qh-gitscope-"));
  t.after(() => {
    assert.equal(path.dirname(dir), os.tmpdir());
    assert.ok(path.basename(dir).startsWith("qh-gitscope-"));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const put = (name: string, content: string) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  put(".gitignore", "build/\n*.tmp\n");
  put("src/main", "base");
  git("add", ".");
  const scope = new GitWorktree(root, process.env, path.join(dir, "scratch"));
  return { root, dir, git, put, scope };
}

test("native snapshots preserve the real index and leave ignored build products in place", t => {
  const { git, root, put, scope } = project(t);
  put("src/main", "staged");
  git("add", "src/main");
  const index = git("write-tree");
  put("src/main", "unstaged");
  put("build/binary.dat", "build one");
  put("new 工具", "untracked");
  fs.mkdirSync(path.join(root, "empty"));
  const a = scope.capture(index);
  assert.equal(git("show", a + ":src/main"), "unstaged");
  assert.equal(git("show", ":src/main"), "staged");
  assert.equal(git("write-tree"), index);
  assert.deepEqual(git("ls-tree", "--name-only", a).split("\n").length, 3);
  put("build/binary.dat", "build two");
  assert.equal(scope.capture(index), a);
  fs.unlinkSync(path.join(root, "new 工具"));
  put("src/main", "branch B");
  const b = scope.capture(index);
  scope.restore(b, a);
  assert.equal(fs.readFileSync(path.join(root, "new 工具"), "utf8"), "untracked");
  assert.equal(fs.readFileSync(path.join(root, "build/binary.dat"), "utf8"), "build two");
  assert.equal(git("write-tree"), index);
  assert.equal(scope.capture(index), a);
});

test("restore refuses an ignored file or file/directory collision before changing siblings", t => {
  const { git, root, put, scope } = project(t);
  const index = git("write-tree");
  const plain = scope.capture(index);
  put("out.tmp", "version in history");
  git("add", "-f", "out.tmp");
  put("src/main", "changed");
  const target = scope.capture(git("write-tree"));
  git("read-tree", index);
  put("src/main", "base");
  put("out.tmp", "private asset");
  assert.equal(scope.capture(index), plain);
  assert.throws(() => scope.restore(plain, target), /冲突/);
  assert.equal(fs.readFileSync(path.join(root, "out.tmp"), "utf8"), "private asset");
  assert.equal(fs.readFileSync(path.join(root, "src/main"), "utf8"), "base");
  fs.unlinkSync(path.join(root, "out.tmp"));
  put("out.tmp/private.tmp", "keep");
  assert.throws(() => scope.restore(plain, target), /冲突/);
  assert.equal(fs.readFileSync(path.join(root, "out.tmp/private.tmp"), "utf8"), "keep");
});

test("native two-tree restore checks external edits before overwriting tracked files", t => {
  const { git, root, put, scope } = project(t);
  const index = git("write-tree");
  const base = scope.capture(index);
  put("src/main", "updated");
  const changed = scope.capture(index);
  put("src/main", "changed again before restore");
  assert.throws(() => scope.restore(changed, base));
  assert.equal(fs.readFileSync(path.join(root, "src/main"), "utf8"), "changed again before restore");
});

test("file/directory changes restore through Git while unrelated ignored directories survive", t => {
  const { git, root, put, scope } = project(t);
  const index = git("write-tree");
  put("variant", "single");
  const single = scope.capture(index);
  fs.unlinkSync(path.join(root, "variant"));
  put("variant/first", "content");
  put("variant/second", "more");
  const dir = scope.capture(index);
  put("variant/build/output", "leave");
  assert.throws(() => scope.restore(dir, single), /冲突/);
  assert.equal(fs.readFileSync(path.join(root, "variant/build/output"), "utf8"), "leave");
  fs.unlinkSync(path.join(root, "variant/build/output"));
  fs.rmdirSync(path.join(root, "variant/build"));
  scope.restore(dir, single);
  assert.equal(fs.readFileSync(path.join(root, "variant"), "utf8"), "single");
  scope.restore(single, dir);
  assert.equal(fs.readFileSync(path.join(root, "variant/first"), "utf8"), "content");
});

test("a changed ignore rule drops formerly captured untracked files from the next Git tree", t => {
  const { git, root, put, scope } = project(t);
  const index = git("write-tree");
  put("generated [1].dat", "outside history after the rule");
  const first = scope.capture(index);
  assert.ok(git("ls-tree", "-r", "--name-only", first).includes("generated"));
  put(".gitignore", "build/\n*generated*\n");
  const excluded = scope.capture(index);
  assert.ok(!git("ls-tree", "-r", "--name-only", excluded).includes("generated"));
  assert.throws(() => scope.restore(excluded, first), /冲突/);
  assert.equal(fs.readFileSync(path.join(root, "generated [1].dat"), "utf8"), "outside history after the rule");
});
