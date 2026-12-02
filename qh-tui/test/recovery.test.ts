import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Harness } from "../src/harness.js";

for (const point of ["after-ref", "during-restore", "after-navigate"] as const) {
  test("interrupted activation at " + point + " preserves later IDE edits on restart", async () => {
    const parent = fs.realpathSync(os.tmpdir());
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(parent, "qh-recover-")));
    const root = path.join(dir, "repo");
    const state = path.join(root, "state");
    const note = path.join(root, "offline-note");
    fs.mkdirSync(root);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    let app: Harness | undefined;
    try {
      git("init", "-q", "-b", "A");
      git("config", "user.name", "fixture"); git("config", "user.email", "fixture@example.invalid");
      git("config", "commit.gpgsign", "false");
      fs.writeFileSync(state, "old bytes");
      git("add", "state"); git("commit", "-qm", "c3");
      const c3 = git("rev-parse", "HEAD");
      const runtime = await ModelRuntime.create({
        authPath: path.join(dir, "auth.json"), modelsPath: null, modelsStorePath: path.join(dir, "models.json"),
        allowModelNetwork: false, refreshOnCreate: false,
      });
      const fake = fauxProvider({ tokensPerSecond: 100000 });
      runtime.registerNativeProvider(fake.provider);
      fake.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("fixture")));
      let armed = false;
      const options = {
        dataDir: path.join(dir, "state"), watch: false,
        pi: { modelRuntime: runtime, model: fake.getModel(), agentDir: path.join(dir, "pi"), tools: ["read"],
          settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }) },
        fault(stage: string) { if (armed && stage === point) { armed = false; throw new Error("injected " + point); } },
      };
      app = await Harness.open(root, options);
      await app.send("first");
      const old = app.active();
      fs.writeFileSync(state, "new bytes");
      git("add", "state"); git("commit", "-qm", "c8");
      const c8 = git("rev-parse", "HEAD");
      for (const file of ["saved-on-a1", "saved-on-a2", "saved-on-a3"]) fs.writeFileSync(path.join(root, file), file);
      await app.send("second");
      const newer = app.active();
      armed = true;
      await assert.rejects(app.activate(old.turnId, "after", { forceFork: true }), new RegExp("injected " + point));
      const bRef = git("symbolic-ref", "--short", "HEAD");
      assert.notEqual(bRef, "A");
      await app.close();
      app = undefined;
      // This write happened outside QHarness, after the failed cutover.
      fs.writeFileSync(note, "new work " + point);
      app = await Harness.open(root, options);
      assert.ok(app.issue());
      assert.equal(fs.readFileSync(note, "utf8"), "new work " + point);
      const choice = point === "after-ref" ? "original" : "target";
      await app.recover(choice);
      assert.equal(app.issue(), null);
      assert.equal(app.active().turnId, choice === "original" ? newer.turnId : old.turnId);
      assert.equal(git("rev-parse", "HEAD"), choice === "original" ? c8 : c3);
      assert.equal(git("symbolic-ref", "--short", "HEAD"), choice === "original" ? "A" : bRef);
      assert.equal(fs.readFileSync(state, "utf8"), choice === "original" ? "new bytes" : "old bytes");
      assert.equal(fs.existsSync(note), false);
      const preserved = app.turns().find(t => t.kind === "aborted" && t.text.includes("保全"));
      assert.ok(preserved, "new disk state is a selectable recovery turn");
      await app.activate(preserved.id, "after");
      assert.equal(fs.readFileSync(note, "utf8"), "new work " + point);
      assert.equal(git("rev-parse", "A"), c8);
    } finally {
      await app?.close();
      assert.equal(path.dirname(fs.realpathSync(dir)), parent);
      assert.ok(path.basename(dir).startsWith("qh-recover-"));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}
