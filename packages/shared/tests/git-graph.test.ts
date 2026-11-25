import { describe, expect, it } from "vitest";
import { computeGitGraphLayout, type TurnNode } from "../src/index.js";

function makeNode(
  id: string,
  parentId: string | null,
  createdAt: number,
  extra?: Partial<TurnNode>,
): TurnNode {
  return {
    id,
    sessionId: "s1",
    parentId,
    branchName: "main",
    kind: parentId === null ? "checkpoint" : "agent_turn",
    status: "completed",
    userPrompt: id,
    contextManifest: { inheritedNodes: [], pinnedArtifacts: [], injectedFiles: [] },
    createdAt,
    ...extra,
  };
}

describe("computeGitGraphLayout", () => {
  it("keeps linear history strictly on lane 0 with newest node first", () => {
    const n1 = makeNode("n1", null, 100);
    const n2 = makeNode("n2", "n1", 200);
    const n3 = makeNode("n3", "n2", 300);

    const layout = computeGitGraphLayout([n1, n2, n3], "n3");
    expect(layout.rows.map((r) => r.node.id)).toEqual(["n3", "n2", "n1"]);
    expect(layout.maxLanes).toBe(1);
    for (const row of layout.rows) {
      expect(row.lane).toBe(0);
      expect(row.isOnActiveChain).toBe(true);
    }
    expect(layout.rows[0]!.incomingEdges).toEqual([]);
    expect(layout.rows[0]!.outgoingEdges).toEqual([{ fromLane: 0, toLane: 0, color: layout.rows[0]!.color }]);
    expect(layout.rows[2]!.outgoingEdges).toEqual([]);
  });

  it("places active HEAD branch on lane 0 and converges forked sibling cleanly", () => {
    const root = makeNode("root", null, 100);
    const mainTurn = makeNode("main-1", "root", 200, { branchName: "main" });
    const forkTurn = makeNode("fork-1", "root", 300, { branchName: "feat-x" });

    const layout = computeGitGraphLayout([root, mainTurn, forkTurn], "main-1");
    expect(layout.maxLanes).toBe(2);

    const mainRow = layout.rows.find((r) => r.node.id === "main-1")!;
    const forkRow = layout.rows.find((r) => r.node.id === "fork-1")!;
    const rootRow = layout.rows.find((r) => r.node.id === "root")!;

    expect(mainRow.lane).toBe(0);
    expect(mainRow.isOnActiveChain).toBe(true);
    expect(forkRow.lane).toBe(1);
    expect(forkRow.isOnActiveChain).toBe(false);
    expect(rootRow.lane).toBe(0);
    expect(rootRow.incomingEdges.map((e) => [e.fromLane, e.toLane])).toEqual([
      [0, 0],
      [1, 0],
    ]);
  });

  it("routes multi-agent merge node secondaryParentIds and closes secondary lane at common parent", () => {
    const spec = makeNode("spec", null, 100, { kind: "consensus_spec" });
    const candA = makeNode("candA", "spec", 200, {
      kind: "agent_candidate",
      branchName: "main/cand-1",
    });
    const candB = makeNode("candB", "spec", 250, {
      kind: "agent_candidate",
      branchName: "main/cand-2",
    });
    const decision = makeNode("decision", "candA", 300, {
      kind: "consensus_decision",
      secondaryParentIds: ["candB"],
    });

    const layout = computeGitGraphLayout([spec, candA, candB, decision], "decision");
    expect(layout.rows.map((r) => r.node.id)).toEqual(["decision", "candA", "candB", "spec"]);
    expect(layout.maxLanes).toBe(2);

    const decRow = layout.rows[0]!;
    expect(decRow.lane).toBe(0);
    expect(decRow.outgoingEdges.map((e) => [e.fromLane, e.toLane])).toEqual([
      [0, 0],
      [0, 1],
    ]);

    const candARow = layout.rows[1]!;
    expect(candARow.lane).toBe(0);
    expect(candARow.passThrough.map((p) => p.lane)).toEqual([1]);

    const candBRow = layout.rows[2]!;
    expect(candBRow.lane).toBe(1);
    expect(candBRow.passThrough.map((p) => p.lane)).toEqual([0]);

    const specRow = layout.rows[3]!;
    expect(specRow.lane).toBe(0);
    expect(specRow.passThrough).toEqual([]);
    expect(specRow.incomingEdges.map((e) => [e.fromLane, e.toLane])).toEqual([
      [0, 0],
      [1, 0],
    ]);
  });
});
