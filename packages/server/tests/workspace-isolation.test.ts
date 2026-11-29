import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { LocalWindowsRuntime } from "@qharness/runtime-daemon";
import { SessionTreeService } from "../src/session-tree-service.js";
import { uuidv7 } from "../src/db.js";

it("retries failed project imports without leaving records or duplicating baselines", async () => {
  const temp = realpathSync(os.tmpdir());
  const dir = mkdtempSync(path.join(temp, "qh-isolation-"));
  const root = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "code.cpp"), "int source;\n");

  const service = new SessionTreeService({ dataDir });
  try {
    const runtime = new LocalWindowsRuntime(root, { dataDir });
    const shadowDir = path.join(runtime.projectDataDir, "shadow.git");
    const lockFile = path.join(shadowDir, "config.lock");
    mkdirSync(shadowDir);
    writeFileSync(lockFile, "");
    await expect(service.createProject({ rootPath: root })).rejects.toThrow("git init failed");
    expect(service.listProjects()).toHaveLength(0);
    rmSync(lockFile);

    const [first, second] = await Promise.all([
      service.createProject({ rootPath: root }),
      service.createProject({ rootPath: root }),
    ]);
    expect(first.project.id).toBe(second.project.id);
    expect(first.nodes).toHaveLength(1);
    expect(first.session.activeNodeId).toBe(second.session.activeNodeId);
    expect(service.db.listSessions(first.project.id)).toHaveLength(1);

    const legacySession = { ...first.session, id: uuidv7(), activeNodeId: null };
    service.db.insertSession(legacySession);
    service.db.updateProjectActiveSession(first.project.id, legacySession.id);
    const recovered = await service.createProject({ rootPath: root });
    expect(recovered.session.id).toBe(legacySession.id);
    expect(recovered.nodes).toHaveLength(1);
    expect(recovered.session.activeNodeId).toBe(recovered.nodes[0]!.id);
    expect(service.getSessionTree(legacySession.id).nodes).toHaveLength(1);
  } finally {
    service.close();
    if (path.dirname(realpathSync(dir)) === temp && path.basename(dir).startsWith("qh-isolation-"))
      rmSync(dir, { recursive: true, force: true });
  }
});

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
