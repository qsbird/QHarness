import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { GitFiles } from "../src/git-files.js";

for (const format of ["sha1", "sha256"] as const) {
  test("read raw, bounded pages from packed Git blobs in a " + format + " repository", t => {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "qh-gitfiles-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
    const root = path.join(temp, "repo");
    fs.mkdirSync(root);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
    git("init", "--quiet", "--object-format=" + format);
    git("config", "core.autocrlf", "true");
    fs.writeFileSync(path.join(root, ".gitattributes"), "work* text eol=lf\n");
    const name = process.platform === "win32" ? "work - 文件.txt" : 'work\n\t"文件.txt';
    const bytes = Buffer.from("既有行\r\n新增行\r\n");
    fs.writeFileSync(path.join(root, name), bytes);
    const large = Buffer.alloc(2 * 1024 * 1024 + 17, 0xff);
    large.write("page across a boundary", 65530);
    fs.writeFileSync(path.join(root, "large.bin"), large);
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("add", "--", name, "large.bin");
    git("commit", "-qm", "checkpoint");
    const oid = git("rev-parse", "HEAD:" + name);
    const bin = git("rev-parse", "HEAD:large.bin");
    fs.unlinkSync(path.join(root, name));
    fs.unlinkSync(path.join(root, "large.bin"));
    git("gc", "--prune=now");
    const store = new GitFiles(root, env);
    const canonicalBytes = Buffer.from("既有行\n新增行\n");
    assert.deepEqual(store.readPage(oid, 0, 40), { bytes: canonicalBytes, size: canonicalBytes.length });
    assert.deepEqual(store.readPage(bin, 65530, 22), { bytes: large.subarray(65530, 65552), size: large.length });
    assert.equal(store.readPage(bin, large.length, 22).bytes.length, 0);
    assert.throws(() => store.readPage(bin, large.length + 1, 22));
    assert.throws(() => store.readPage("HEAD:.gitattributes", 0, 10));
  });
}
