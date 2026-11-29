import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { QHarnessDb } from "../src/db.js";
import { configurationKey, recordTest, testFailure, withLastTest } from "../src/model-diagnostics.js";

it("keeps sanitized model diagnostics only for the tested configuration", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(),"qh-model-diagnostics-"));
  const db = new QHarnessDb(dir);
  try {
    const p = db.createAgentProfile({name:"local", modelId:"fixture", provider:"openai-compatible",
      enabled:true,baseUrl:"http://localhost",thinkingEnabled:false,apiKey:"fixture-token"});
    const result = {startedAt:1,testedAt:7,elapsedMs:6,ok:false,detail:testFailure(new Error("401 fixture-token"),false)};
    expect(result.detail).toContain("认证失败");
    expect(result.detail).not.toContain("fixture-token");
    recordTest(db,p.id,configurationKey(db,p),result);
    expect(withLastTest(db,db.getAgentProfile(p.id)!).lastTest).toEqual(result);
    expect(withLastTest(db,db.updateAgentProfile(p.id,{name:"renamed"})).lastTest).toEqual(result);
    expect(withLastTest(db,db.updateAgentProfile(p.id,{apiKey:"different"})).lastTest).toBeUndefined();
    expect(testFailure(new Error("429"),false)).toContain("配额");
    expect(testFailure(new Error("404 model_not_found"),false)).toContain("模型 ID");
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

it("consolidates equivalent factory presets, preserves custom endpoints and historical profile IDs", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "qh-connections-"));
  let db = new QHarnessDb(dir);
  try {
    expect(db.listAgentProfiles()).toEqual([]);
    db.db.exec("DROP TABLE archived_model_presets");
    const presets = [
      ["agent-analyst-arch", "架构与需求分析师", "one"],
      ["agent-dev-cpp", "主力开发工程师", "one"],
      ["agent-reviewer-sec", "质量与安全审查官", "two"],
    ];
    for (const [id, name, host] of presets) {
      const {id: generated} = db.createAgentProfile({ name: name!, modelId: "sample-model", provider: "deepseek",
        baseUrl: "https://" + host + ".invalid", enabled: true, thinkingEnabled: false,
        apiKey: "fixture-" + host, systemPromptSuffix: "legacy fixture" });
      db.db.prepare("UPDATE agent_profiles SET id=? WHERE id=?").run(id!, generated);
    }
    db.close();
    db = new QHarnessDb(dir);
    const connections = db.listAgentProfiles();
    expect(connections).toHaveLength(2);
    expect(connections.map(c => c.apiKey).sort()).toEqual(["fixture-one","fixture-two"]);
    expect(connections.every(c => c.name === c.modelId && !c.systemPromptSuffix)).toBe(true);
    expect(db.getAgentProfile("agent-dev-cpp")?.systemPromptSuffix).toBe("legacy fixture");
    for (const c of connections) db.deleteAgentProfile(c.id);
    db.close();
    db = new QHarnessDb(dir);
    expect(db.listAgentProfiles()).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, {recursive:true, force:true});
  }
});
