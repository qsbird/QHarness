import {
  mkdtempSync,
  cpSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { SessionTreeService } from "../src/session-tree-service.js";
import { uuidv7 } from "../src/db.js";
import type { TurnNode } from "@qharness/shared";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const filename = "src/calculator.cpp";
it("relocates shifted proposal lines without consuming the original preview or overlooking ambiguity", async () => {
  const { ops, edit, root, id, original, rt } = await fixture();
  const proposal = await edit(root, {}, "replace line 2", true);
  const file = await ops.file(id, root.id, "new", filename);
  const anchor = {
    originNodeId: root.id,
    path: filename,
    side: "new" as const,
    blobHash: file.blobHash,
    startLine: 2,
    endLine: 2,
  };
  const nextTree = await rt.shadowGit.withBlobs(proposal.codeState!.postTreeHash, {
    [filename]: await rt.shadowGit.storeBlob(Buffer.from(original.replace("line 2\n", "updated\n"))),
  });
  const first = await ops.proposeEdit(id, proposal.id, nextTree, anchor, "updated");
  const abs = path.join(rt.realRootPath, filename);
  writeFileSync(abs, "line 2\n" + original);
  await expect(ops.refreshEdit(id, first.operationId)).rejects.toThrow(/唯一/);
  expect(ops.get(id, first.operationId).status).toBe("preview");
  writeFileSync(abs, "extra\n" + original);
  const next = await ops.refreshEdit(id, first.operationId);
  expect(next.diffs[0]?.patch).not.toContain("+extra");
  expect(ops.get(id, first.operationId).status).toBe("discarded");
  expect((await ops.apply(id, next.operationId)).nodeId).toBe(proposal.id);
  expect(readFileSync(abs, "utf8")).toBe("extra\n" + original.replace("line 2\n", "updated\n"));
}, 90000);
async function fixture() {
  const temporary = realpathSync(tmpdir()),
    dir = mkdtempSync(path.join(temporary, "qh-op-"));
  cleanups.push(() => {
    if (path.dirname(realpathSync(dir)) !== temporary || !path.basename(dir).startsWith("qh-op-"))
      throw Error("Unexpected test path");
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = path.join(dir, "repo"),
    dataDir = path.join(dir, "data");
  cpSync(path.resolve("fixtures/sample-cpp-cmake"), repo, { recursive: true });
  const original = Array.from({ length: 12 }, (_, i) => "line " + (i + 1)).join("\n") + "\n";
  writeFileSync(path.join(repo, filename), original);
  const service = new SessionTreeService({ dataDir });
  cleanups.push(() => service.close());
  const { session, project, nodes } = await service.createProject({ rootPath: repo });
  const id = session.id,
    root = nodes[0]!,
    rt = await service.getTaskRuntime(id),
    ops = service.operations;
  const edit = async (
    parent: TurnNode,
    contents: Record<string, string | null>,
    name: string,
    active: boolean,
  ) => {
    const base = parent.codeState!.postTreeHash,
      files: Record<string, string | null> = {};
    for (const [p, text] of Object.entries(contents))
      files[p] = text === null ? null : await rt.shadowGit.storeBlob(Buffer.from(text));
    const tree = await rt.shadowGit.withBlobs(base, files);
    const n: TurnNode = {
      ...parent,
      id: uuidv7(),
      parentId: parent.id,
      kind: "agent_turn",
      userPrompt: name,
      createdAt: Date.now(),
      codeState: {
        ...parent.codeState!,
        preTreeHash: base,
        postTreeHash: tree,
        changedFiles: await rt.snapshotFiles(base, tree),
      },
      capsule: {
        summary: name,
        decisions: [name],
        touchedFiles: Object.keys(contents),
        estimatedTokens: 8,
      },
    };
    service.db.insertTurnNode(n);
    if (active) {
      await rt.snapshotRestore(tree, project.zonePolicy);
      service.db.updateSessionActive(id, n.id, n.branchName);
    }
    return n;
  };
  return { service, ops, root, edit, id, original, repo, rt, dataDir };
}

it("references conclusions first, then merges code, undoes only the inherited source, and applies explicitly", async () => {
  const { service, ops, root, edit, id, original, repo, rt } = await fixture();
  const a = await edit(
    root,
    { [filename]: original.replace("line 2\n", "from A\n") },
    "A rationale",
    false,
  );
  const b = await edit(
    root,
    { [filename]: original.replace("line 10\n", "from B\n") },
    "B rationale",
    true,
  );
  const note = await ops.preview(id, {
    kind: "merge",
    sourceNodeId: a.id,
    targetNodeId: b.id,
    includeCode: false,
  });
  expect(note.diffs).toEqual([]);
  expect(note.conclusion).toBe("A rationale");
  const written = await ops.apply(id, note.operationId);
  expect(service.db.getTurnNode(written.nodeId!)?.codeState?.postTreeHash).toBe(
    b.codeState!.postTreeHash,
  );
  const merged = await ops.preview(id, {
    kind: "merge",
    sourceNodeId: a.id,
    targetNodeId: written.nodeId!,
    includeCode: true,
  });
  expect(merged.conflicts).toEqual([]);
  expect(merged.diffs[0]?.patch).toContain("+from A");
  const applied = await ops.apply(id, merged.operationId);
  expect(await ops.apply(id, merged.operationId)).toEqual(applied);
  const node = service.db.getTurnNode(applied.nodeId!)!;
  expect(node.parentId).toBe(written.nodeId);
  expect(node.secondaryParentIds).toEqual([a.id]);
  const mergedText = readFileSync(path.join(rt.realRootPath, filename), "utf8");
  expect(mergedText).toContain("from A");
  expect(mergedText).toContain("from B");
  const undo = await ops.preview(id, { kind: "undo", sourceNodeId: a.id });
  expect(undo.resultTree).toBe(b.codeState!.postTreeHash);
  await ops.apply(id, undo.operationId);
  expect(readFileSync(path.join(repo, filename), "utf8")).toBe(original);
  spawnSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
  spawnSync("git", ["add", "--", "src/main.cpp"], { cwd: repo, windowsHide: true });
  const index = readFileSync(path.join(repo, ".git/index"));
  writeFileSync(path.join(repo, "src/main.cpp"), "unrelated after staging");
  const disk = await ops.preview(id, { kind: "apply_to_project", sourceNodeId: node.id });
  const localContext = await rt.shadowGit.blobAt(disk.resultTree, "src/main.cpp");
  expect((await rt.shadowGit.readObject(localContext!)).toString()).toBe("unrelated after staging");
  expect(disk.diffs.map((d) => d.path)).not.toContain("src/main.cpp");
  await ops.apply(id, disk.operationId);
  expect(readFileSync(path.join(repo, filename), "utf8")).toBe(mergedText);
  expect(readFileSync(path.join(repo, "src/main.cpp"), "utf8")).toBe("unrelated after staging");
  expect(readFileSync(path.join(repo, ".git/index"))).toEqual(index);
}, 90000);

it("opens deleted historical bytes and leaves both sides intact on conflicts or stale previews", async () => {
  const { ops, root, id, original, rt, edit } = await fixture();
  const removed = await edit(root, { [filename]: null }, "delete", false);
  expect((await ops.file(id, removed.id, "old", filename)).content).toBe(original);
  await expect(ops.file(id, removed.id, "new", filename)).rejects.toMatchObject({ statusCode: 404 });
  await expect(ops.file(id, removed.id, "old", "../outside")).rejects.toMatchObject({ statusCode: 400 });
  const a = await edit(root, { [filename]: "A\n" }, "A", false);
  const b = await edit(root, { [filename]: "B\n" }, "B", true);
  const merge = await ops.preview(id, { kind: "merge", sourceNodeId: a.id, includeCode: true });
  expect(merge.conflicts).toEqual([filename]);
  expect(merge.conflictDetails[0]?.sourceBlob).toBe(
    (await ops.file(id, a.id, "new", filename)).blobHash,
  );
  await expect(ops.apply(id, merge.operationId)).rejects.toThrow();
  expect((await ops.conflictContents(id, merge.operationId, filename)).target?.content).toBe("B\n");
  const resolution = await ops.resolve(id, merge.operationId, { [filename]: { text: "both\n" } });
  expect(resolution.conflicts).toEqual([]);
  expect(resolution.diffs[0]?.patch).toContain("+both");
  await ops.discard(id, merge.operationId);
  const undo = await ops.preview(id, { kind: "undo", sourceNodeId: b.id });
  writeFileSync(path.join(rt.realRootPath, filename), "third-party\n");
  await expect(ops.apply(id, undo.operationId)).rejects.toThrow(/changed/);
  expect(readFileSync(path.join(rt.realRootPath, filename), "utf8")).toBe("third-party\n");
  expect((await ops.file(id, b.id, "new", filename)).content).toBe("B\n");
}, 90000);

it("recovers a partly written proposal on the same node after reopening the database", async () => {
  const { service, ops, root, id, rt, edit, dataDir } = await fixture();
  const n = await edit(root, {}, "propose two changes", true);
  const files = {
    [filename]: await rt.shadowGit.storeBlob(Buffer.from("first")),
    "src/main.cpp": await rt.shadowGit.storeBlob(Buffer.from("second")),
  };
  const tree = await rt.shadowGit.withBlobs(n.codeState!.postTreeHash, files);
  const preview = await ops.proposeEdit(id, n.id, tree);
  const file = path.join(rt.realRootPath, filename);
  writeFileSync(file, "first");
  const mtime = statSync(file).mtimeMs;
  service.db.db
    .prepare(
      "UPDATE workspace_operations SET status='applying',journal=json_set(journal,'$.view.status','applying') WHERE id=?",
    )
    .run(preview.operationId);
  cleanups.pop()!();
  const reopened = new SessionTreeService({ dataDir });
  cleanups.push(() => reopened.close());
  await reopened.operations.recover();
  const done = reopened.operations.get(id, preview.operationId);
  expect(done.status).toBe("applied");
  expect(done.nodeId).toBe(n.id);
  expect(reopened.db.getTurnNode(n.id)?.codeState?.postTreeHash).toBe(tree);
  expect(statSync(file).mtimeMs).toBe(mtime);
  expect(readFileSync(path.join(rt.realRootPath, "src/main.cpp"), "utf8")).toBe("second");
  expect(reopened.db.listTurnNodes(id)).toHaveLength(2);
}, 90000);
