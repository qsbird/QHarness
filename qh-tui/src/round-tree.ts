import type { Branch, Turn } from './store.js';

export interface RoundRow {
  turn: Turn;
  pathId: string;
  round: number;
  prefix: string;
  /** Vertical rails between the preceding visible row and this node. */
  connector: string;
  alias: boolean;
  fork: boolean;
  hasChildren: boolean;
}

type Connection = 'root' | 'spine' | 'sibling' | 'lastSibling';
interface Visit {
  turn: Turn;
  parentRound: number;
  rails: string;
  connection: Connection;
}

/** A straight run occupies one rail. A fork opens a rail for each child subtree. */
export function layoutRounds(
  turns: readonly Turn[],
  paths: readonly Pick<Branch, 'id' | 'tip'>[],
  folded: ReadonlySet<string> = new Set()
): RoundRow[] {
  const children = new Map<string | null, Turn[]>();
  const tips = new Map<string, string[]>();
  for (const turn of turns) {
    const group = children.get(turn.parent);
    if (group) group.push(turn);
    else children.set(turn.parent, [turn]);
  }
  for (const path of paths) {
    const group = tips.get(path.tip);
    if (group) group.push(path.id);
    else tips.set(path.tip, [path.id]);
  }

  const rows: RoundRow[] = [];
  const stack: Visit[] = (children.get(null) ?? []).map(turn => ({
    turn, parentRound: 0, rails: '', connection: 'root' as const,
  })).reverse();
  while (stack.length) {
    const { turn, parentRound, rails, connection } = stack.pop()!;
    const next = children.get(turn.id) ?? [];
    const here = tips.get(turn.id) ?? [];
    const aliases = here.filter(pathId => pathId !== turn.pathId);
    // A path can still receive new turns at this node after a different path
    // has already grown from it. Its ordinary row represents that direction.
    const fork = next.length + here.length > 1;
    const hasChildren = next.length + aliases.length > 0;
    const extendsBelow = hasChildren && !folded.has(turn.id);
    const round = parentRound + (turn.kind === 'root' || turn.kind === 'sync' || turn.kind === 'review' ? 0 : 1);
    // A single child sits directly below its parent. Only siblings get an elbow.
    const sibling = connection === 'sibling';
    const prefix = rails + (sibling ? '├─' : connection === 'lastSibling' ? '╰─' : '');
    const childRails = rails + (sibling ? '│ ' : connection === 'lastSibling' ? '  ' : '');
    const connector = connection === 'root' ? '' : rails + '│';
    rows.push({ turn, round, prefix, connector, pathId: turn.pathId, alias: false, fork, hasChildren });
    if (!extendsBelow) continue;

    // Empty forks share the parent's actual turn and round. Keep them before
    // physical children so both the displayed order and keyboard targets are stable.
    for (const [index, pathId] of aliases.entries()) {
      const last = index === aliases.length - 1 && next.length === 0;
      rows.push({
        turn, round, prefix: childRails + (last ? '╰─' : '├─'), connector: childRails + '│', pathId,
        alias: true, fork: false, hasChildren: false,
      });
    }
    for (let index = next.length - 1; index >= 0; index--) {
      stack.push({
        turn: next[index]!,
        parentRound: round,
        rails: childRails,
        connection: fork ? (index === next.length - 1 ? 'lastSibling' : 'sibling') : 'spine',
      });
    }
  }
  return rows;
}
