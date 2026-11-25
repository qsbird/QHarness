import { useState } from "react";
import { computeGitGraphLayout, GIT_GRAPH_PALETTE } from "@qharness/shared";
import { GitFork, MoreHorizontal } from "lucide-react";
import { kindOf, numberOf, titleOf, type Task } from "./model";

const colors = ["#1c8062", "#6083b9", "#b47294", "#aa813d", "#7367a7", "#428e9f"];
const color = (c: string) =>
  colors[
    Math.max(
      0,
      GIT_GRAPH_PALETTE.findIndex((v) => v === c),
    ) % colors.length
  ]!;
const rowHeight = 57;
const middle = rowHeight / 2;
const x = (lane: number) => 11 + lane * 11;
function curve(from: number, to: number, y1: number, y2: number) {
  const mid = (y1 + y2) / 2;
  return (
    "M" +
    x(from) +
    " " +
    y1 +
    " C" +
    x(from) +
    " " +
    mid +
    ", " +
    x(to) +
    " " +
    mid +
    ", " +
    x(to) +
    " " +
    y2
  );
}
interface Props {
  task: Task;
  selected: string | null;
  onInspect: (id: string) => void;
  onCheckout: (id: string) => void;
  onMenu: (id: string, left: number, top: number) => void;
  onMerge: (from: string, into: string) => void;
}
export function ConversationTree({ task, selected, onInspect, onCheckout, onMenu, onMerge }: Props) {
  const { rows, maxLanes } = computeGitGraphLayout(task.turns, task.head);
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const byId = new Map(task.turns.map((n) => [n.id, n]));
  const branches = [...new Set(["main", ...task.turns.map((n) => n.branchName)])];
  const forBranch = (branch: string) => colors[branches.indexOf(branch) % colors.length]!;
  const laneColors = new Map<number, string>();
  const gutter = 24 + (maxLanes - 1) * 11;
  if (!rows.length)
    return (
      <div className="tree-empty">
        <GitFork size={18} />
        <span>第一轮对话将出现在这里</span>
      </div>
    );
  return (
    <div className="tree-list" aria-label="会话树节点">
      {rows.map((row) => {
        const n = byId.get(row.node.id)!;
        const head = n.id === task.head;
        const hasCode = !!(n.patches?.length || n.codeState?.changedFiles.length);
        const parents = [n.parentId, ...(n.secondaryParentIds ?? [])].filter(Boolean);
        const branchColor = forBranch(n.branchName);
        const incomingColors = new Map(laneColors);
        for (const edge of row.incomingEdges) laneColors.delete(edge.fromLane);
        const outColors = row.outgoingEdges.map((edge, i) => {
          const parent = byId.get(parents[i] ?? "");
          const stroke =
            i === 0 ? branchColor : parent ? forBranch(parent.branchName) : color(edge.color);
          laneColors.set(edge.toLane, stroke);
          return stroke;
        });
        const openMenu = (el: HTMLElement) => {
          const box = el.getBoundingClientRect();
          onMenu(n.id, box.right - 10, box.bottom - 4);
        };
        return (
          <div
            key={n.id}
            data-node={n.id}
            className={["tree-row", n.id === selected && "selected", over === n.id && "drag-over"]
              .filter(Boolean)
              .join(" ")}
            onContextMenu={(e) => {
              e.preventDefault();
              onMenu(n.id, e.clientX, e.clientY);
            }}
            onDragOver={(e) => {
              if (drag && drag !== n.id) {
                e.preventDefault();
                e.dataTransfer.dropEffect = "link";
                setOver(n.id);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (drag && drag !== n.id) onMerge(drag, n.id);
              setDrag(null);
              setOver(null);
            }}
          >
            <button
              className="node-hit"
              aria-label={"第 " + numberOf(task.turns, n.id) + " 轮 " + titleOf(n)}
              aria-current={n.id === selected ? "step" : undefined}
              draggable
              onDragStart={(e) => {
                setDrag(n.id);
                e.dataTransfer.setData("text/plain", n.id);
                e.dataTransfer.effectAllowed = "link";
              }}
              onDragEnd={() => {
                setDrag(null);
                setOver(null);
              }}
              onClick={() => onInspect(n.id)}
              onDoubleClick={() => onCheckout(n.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onCheckout(n.id);
                }
                if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                  e.preventDefault();
                  openMenu(e.currentTarget);
                }
              }}
            >
              <svg
                className="lanes"
                width={gutter}
                height={rowHeight}
                viewBox={"0 0 " + gutter + " " + rowHeight}
                aria-hidden="true"
              >
                {row.passThrough.map((edge) => (
                  <path
                    key={edge.lane}
                    d={curve(edge.lane, edge.lane, 0, rowHeight)}
                    stroke={incomingColors.get(edge.lane) ?? color(edge.color)}
                  />
                ))}
                {row.incomingEdges.map((edge, i) => (
                  <path
                    key={"in" + i}
                    d={curve(edge.fromLane, edge.toLane, 0, middle)}
                    stroke={incomingColors.get(edge.fromLane) ?? branchColor}
                  />
                ))}
                {row.outgoingEdges.map((edge, i) => {
                  const parent = byId.get(parents[i] ?? "");
                  const tip = parent
                    ? (i === 0 ? "继承自" : n.relation === "code" ? "合入代码自" : "引用结论自") +
                      "第 " +
                      numberOf(task.turns, parent.id) +
                      " 轮 · " +
                      titleOf(parent)
                    : n.branchName;
                  return (
                    <g key={"out" + i}>
                      <path
                        d={curve(edge.fromLane, edge.toLane, middle, rowHeight)}
                        stroke={outColors[i]}
                      />
                      <path
                        className="edge-hit"
                        d={curve(edge.fromLane, edge.toLane, middle, rowHeight)}
                      >
                        <title>{tip}</title>
                      </path>
                    </g>
                  );
                })}
                {head && (
                  <circle
                    cx={x(row.lane)}
                    cy={middle}
                    r={8}
                    fill="var(--surface)"
                    stroke={branchColor}
                    strokeWidth="1.5"
                  />
                )}
                {hasCode ? (
                  <rect
                    x={x(row.lane) - 3.7}
                    y={middle - 3.7}
                    width="7.4"
                    height="7.4"
                    rx="1.5"
                    fill={branchColor}
                  />
                ) : (
                  <circle cx={x(row.lane)} cy={middle} r="4" fill={branchColor} />
                )}
              </svg>
              <span className="tree-copy">
                <strong>{titleOf(n)}</strong>
                <small>
                  <span className="mono">{numberOf(task.turns, n.id)}</span>
                  <i>·</i>
                  {kindOf(n)}
                  {head && <em>当前</em>}
                </small>
              </span>
            </button>
            <button
              className="node-menu icon"
              aria-label={"第 " + numberOf(task.turns, n.id) + " 轮操作"}
              onClick={(e) => openMenu(e.currentTarget)}
            >
              <MoreHorizontal size={15} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
