import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { LocalWindowsRuntime } from "@qharness/runtime-daemon";
import { SessionTreeService } from "../src/session-tree-service.js";
import { uuidv7 } from "../src/db.js";

it("materializes historical task trees, preserves manual edits across restart and recovers a missing legacy baseline explicitly", async () => {
  const temp = realpathSync(os.tmpdir());
  const dir = mkdtempSync(path.join(temp, "qh-isolation-"));
  const root = path.join(dir, "repo"),
    dataDir = path.join(dir, "data");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "code.cpp"), "int before;");
  let service = new SessionTreeService({ dataDir });
  try {
    const { project, session, nodes } = await service.createProject({ rootPath: root });
    const oldId = uuidv7(),
      nodeId = uuidv7();
    service.db.insertSession({ ...session, id: oldId, activeNodeId: null });
    const legacyRuntime = new LocalWindowsRuntime(root, { dataDir });
    await legacyRuntime.writeScratchArtifact("review.md", "Legacy review");
    await legacyRuntime.writeScratchArtifact("another-task.md", "Other work");
    service.db.insertTurnNode({
      ...nodes[0]!,
      id: nodeId,
      sessionId: oldId,
      contextManifest: { ...nodes[0]!.contextManifest, pinnedArtifacts: ["review.md"] },
    });
    service.db.updateSessionActive(oldId, nodeId, "main");
    writeFileSync(path.join(root, "src", "code.cpp"), "int after;");
    const old = await service.getTaskRuntime(oldId),
      fresh = await service.createSession(project.id, "New working copy");
    const current = await service.getTaskRuntime(fresh.session.id);
    expect((await old.readScratchArtifact("review.md")).content).toBe("Legacy review");
    expect((await old.listScratchArtifacts()).map((a) => a.name)).not.toContain("another-task.md");
    const file = (p: string) => path.join(p, "src", "code.cpp");
    expect(readFileSync(file(old.rootPath), "utf8")).toBe("int before;");
    expect(readFileSync(file(current.rootPath), "utf8")).toBe("int after;");
    writeFileSync(file(old.rootPath), "int userEdit;");
    const deadRun=uuidv7(),lostNode=uuidv7();
    service.db.db.prepare("INSERT INTO candidate_runs VALUES(?,?,'running','development','running',?,2147483647)").run(deadRun,oldId,lostNode);
    service.db.insertTurnNode({...nodes[0]!,kind:"agent_candidate",status:"running",id:lostNode,sessionId:oldId,parentId:nodeId,multiAgent:{
      runId:deadRun,stage:"development",quorumMode:"weighted",outcome:"needs_human",rationale:"Started"
    }});
    service.close();
    service = new SessionTreeService({ dataDir });
    expect(service.listCandidateRuns(oldId)[0]?.state).toBe("interrupted");
    expect(service.db.getTurnNode(lostNode)?.status).toBe("failed");
    expect(await service.waitForMultiAgentRun(deadRun)).toBeNull();
    expect(readFileSync(file((await service.getTaskRuntime(oldId)).rootPath), "utf8")).toBe(
      "int userEdit;",
    );
    expect((await service.checkoutNode(oldId, nodeId)).autoCapturedHumanNode?.kind).toBe("human_edit");
    expect(readFileSync(file(root), "utf8")).toBe("int after;");
    const brokenId = uuidv7(),
      brokenNode = uuidv7();
    service.db.insertSession({ ...session, id: brokenId, activeNodeId: null });
    service.db.insertTurnNode({
      ...nodes[0]!,
      id: brokenNode,
      sessionId: brokenId,
      codeState: { ...nodes[0]!.codeState!, postTreeHash: "0".repeat(40) },
    });
    service.db.updateSessionActive(brokenId, brokenNode, "main");
    expect(service.getSessionTree(brokenId).nodes).toHaveLength(1);
    await expect(service.getTaskRuntime(brokenId)).rejects.toThrow();
    const recovery = await service.useProjectBaseline(brokenId);
    expect(recovery.node.parentId).toBe(brokenNode);
    expect(readFileSync(file((await service.getTaskRuntime(brokenId)).rootPath), "utf8")).toBe(
      "int after;",
    );
  } finally {
    service.close();
    if (path.dirname(realpathSync(dir)) === temp && path.basename(dir).startsWith("qh-isolation-"))
      rmSync(dir, { recursive: true, force: true });
  }
});
