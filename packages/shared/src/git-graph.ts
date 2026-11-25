import type { TurnNode } from "./session.js";

export const GIT_GRAPH_PALETTE = [
  "#38bdf8",
  "#a78bfa",
  "#34d399",
  "#fbbf24",
  "#f472b6",
  "#fb923c",
  "#2dd4bf",
  "#60a5fa",
] as const;

export interface GitGraphEdge {
  fromLane: number;
  toLane: number;
  color: string;
}

export interface GitGraphPassThrough {
  lane: number;
  color: string;
}

export interface GitGraphRow {
  node: TurnNode;
  rowIndex: number;
  lane: number;
  color: string;
  passThrough: GitGraphPassThrough[];
  incomingEdges: GitGraphEdge[];
  outgoingEdges: GitGraphEdge[];
  isOnActiveChain: boolean;
}

export interface GitGraphLayout {
  rows: GitGraphRow[];
  maxLanes: number;
}

function laneColor(lane: number): string {
  return GIT_GRAPH_PALETTE[lane % GIT_GRAPH_PALETTE.length]!;
}

/**
 * Computes a Git-Graph-style visual lane layout ordered topologically newest-first
 * (children strictly above all their parents), keeping the active HEAD primary chain
 * prioritized cleanly toward lane 0 and routing multi-parent merges cleanly.
 */
export function computeGitGraphLayout(
  nodes: TurnNode[],
  activeNodeId: string | null,
): GitGraphLayout {
  if (nodes.length === 0) {
    return { rows: [], maxLanes: 1 };
  }

  const byId = new Map<string, TurnNode>(nodes.map((n) => [n.id, n]));

  // Mark nodes along activeNodeId -> root primary chain
  const activeChainSet = new Set<string>();
  let curActive: string | null = activeNodeId;
  while (curActive && !activeChainSet.has(curActive)) {
    const node = byId.get(curActive);
    if (!node) break;
    activeChainSet.add(curActive);
    curActive = node.parentId;
  }

  // Extract deduplicated valid parents [primary, ...secondary]
  const parentsOf = new Map<string, string[]>();
  const remainingChildrenCount = new Map<string, number>();
  for (const node of nodes) {
    remainingChildrenCount.set(node.id, 0);
  }

  for (const node of nodes) {
    const rawParents = [node.parentId, ...(node.secondaryParentIds ?? [])];
    const uniqueValid: string[] = [];
    const seen = new Set<string>();
    for (const p of rawParents) {
      if (p && p !== node.id && byId.has(p) && !seen.has(p)) {
        seen.add(p);
        uniqueValid.push(p);
        remainingChildrenCount.set(p, (remainingChildrenCount.get(p) ?? 0) + 1);
      }
    }
    parentsOf.set(node.id, uniqueValid);
  }

  // Topological sort newest-first (children before parents)
  const ready: TurnNode[] = [];
  for (const node of nodes) {
    if ((remainingChildrenCount.get(node.id) ?? 0) === 0) {
      ready.push(node);
    }
  }

  const pickCompare = (a: TurnNode, b: TurnNode): number => {
    const aActive = activeChainSet.has(a.id) ? 1 : 0;
    const bActive = activeChainSet.has(b.id) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    return b.id.localeCompare(a.id);
  };

  const sorted: TurnNode[] = [];
  const emitted = new Set<string>();
  while (ready.length > 0) {
    ready.sort(pickCompare);
    const next = ready.shift()!;
    if (emitted.has(next.id)) continue;
    emitted.add(next.id);
    sorted.push(next);

    for (const pId of parentsOf.get(next.id) ?? []) {
      const rem = (remainingChildrenCount.get(pId) ?? 1) - 1;
      remainingChildrenCount.set(pId, rem);
      if (rem === 0) {
        const parentNode = byId.get(pId);
        if (parentNode && !emitted.has(parentNode.id)) {
          ready.push(parentNode);
        }
      }
    }
  }

  // Defensive fallback for malformed cycles
  if (sorted.length < nodes.length) {
    const remaining = nodes.filter((n) => !emitted.has(n.id)).sort(pickCompare);
    sorted.push(...remaining);
  }

  // Lane allocation pass top-to-bottom
  const activeLanes: Array<string | null> = [];
  const rows: GitGraphRow[] = [];
  let maxLanes = 1;

  for (let rowIndex = 0; rowIndex < sorted.length; rowIndex++) {
    const node = sorted[rowIndex]!;
    const incomingLanes: number[] = [];
    for (let c = 0; c < activeLanes.length; c++) {
      if (activeLanes[c] === node.id) {
        incomingLanes.push(c);
      }
    }

    let lane: number;
    const incomingEdges: GitGraphEdge[] = [];
    const incomingSet = new Set<number>(incomingLanes);

    if (incomingLanes.length > 0) {
      lane = Math.min(...incomingLanes);
      for (const c of incomingLanes) {
        incomingEdges.push({ fromLane: c, toLane: lane, color: laneColor(c) });
        if (c !== lane) {
          activeLanes[c] = null;
        }
      }
    } else {
      const freeIdx = activeLanes.indexOf(null);
      if (freeIdx !== -1) {
        lane = freeIdx;
      } else {
        lane = activeLanes.length;
        activeLanes.push(null);
      }
    }

    const passThrough: GitGraphPassThrough[] = [];
    for (let c = 0; c < activeLanes.length; c++) {
      if (c !== lane && !incomingSet.has(c) && activeLanes[c] !== null) {
        passThrough.push({ lane: c, color: laneColor(c) });
      }
    }

    const validParents = parentsOf.get(node.id) ?? [];
    const outgoingEdges: GitGraphEdge[] = [];

    if (validParents.length === 0) {
      activeLanes[lane] = null;
    } else {
      const primaryParent = validParents[0]!;
      activeLanes[lane] = primaryParent;
      outgoingEdges.push({ fromLane: lane, toLane: lane, color: laneColor(lane) });

      for (let pi = 1; pi < validParents.length; pi++) {
        const secParent = validParents[pi]!;
        const existingCol = activeLanes.indexOf(secParent);
        if (existingCol !== -1) {
          outgoingEdges.push({
            fromLane: lane,
            toLane: existingCol,
            color: laneColor(existingCol),
          });
        } else {
          const freeSlot = activeLanes.indexOf(null);
          let secCol: number;
          if (freeSlot !== -1) {
            secCol = freeSlot;
          } else {
            secCol = activeLanes.length;
            activeLanes.push(null);
          }
          activeLanes[secCol] = secParent;
          outgoingEdges.push({
            fromLane: lane,
            toLane: secCol,
            color: laneColor(secCol),
          });
        }
      }
    }

    // Measure highest occupied or referenced lane for gutter width
    let highestUsed = lane;
    for (let c = 0; c < activeLanes.length; c++) {
      if (activeLanes[c] !== null) highestUsed = Math.max(highestUsed, c);
    }
    for (const e of incomingEdges) {
      highestUsed = Math.max(highestUsed, e.fromLane, e.toLane);
    }
    for (const e of outgoingEdges) {
      highestUsed = Math.max(highestUsed, e.fromLane, e.toLane);
    }
    maxLanes = Math.max(maxLanes, highestUsed + 1);

    rows.push({
      node,
      rowIndex,
      lane,
      color: laneColor(lane),
      passThrough,
      incomingEdges,
      outgoingEdges,
      isOnActiveChain: activeChainSet.has(node.id),
    });
  }

  return { rows, maxLanes };
}
