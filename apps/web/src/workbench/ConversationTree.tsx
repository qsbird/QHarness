import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { computeGitGraphLayout, GIT_GRAPH_PALETTE } from "@qharness/shared";
import { GitFork, MoreHorizontal } from "lucide-react";
import { kindOf, titleOf, type Task } from "./model";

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
  onInspect: (id: string, keepDrawer?: boolean) => void;
  onCheckout: (id: string) => void;
  onMenu: (id: string, left: number, top: number) => void;
  onMerge: (from: string, into: string) => void;
}
export function ConversationTree({ task, selected, onInspect, onCheckout, onMenu, onMerge }: Props) {
  const { rows, maxLanes } = useMemo(
    () => computeGitGraphLayout(task.turns, task.head),
    [task.turns, task.head],
  );
  const numbers = useMemo(
    () => new Map(task.turns.map((n, i) => [n.id, String(i + 1).padStart(2, "0")])),
    [task.turns],
  );
  const scroll = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<{ id: string; top: number } | null>(null);
  const [offset, setOffset] = useState(0),
    [expanded, setExpanded] = useState(false),
    [query, setQuery] = useState("");
  const long = rows.length > 80;
  const folded = long && !expanded && !query;
  const ordered = query
    ? rows.filter(
        (r) =>
          titleOf(r.node).toLowerCase().includes(query.toLowerCase()) ||
          numbers.get(r.node.id) === query.replace(/^#/, "").padStart(2, "0"),
      )
    : folded
      ? [...rows.slice(0, 12), ...rows.slice(-3)]
      : rows;
  const start = long
    ? Math.max(0, Math.min(ordered.length - 1, Math.floor(offset / rowHeight) - 5))
    : 0;
  const end = long
    ? Math.min(
        ordered.length,
        start + Math.ceil((scroll.current?.clientHeight ?? 720) / rowHeight) + 12,
      )
    : ordered.length;
  function finishFocus() {
    const target = pendingFocus.current,
      el = scroll.current;
    if (!target || !el) return;
    const button = el.querySelector<HTMLElement>(
      '[data-node="' + CSS.escape(target.id) + '"] .node-hit',
    );
    if (!button) return;
    el.scrollTop = target.top;
    button.focus({ preventScroll: true });
    pendingFocus.current = null;
  }
  useLayoutEffect(finishFocus, [offset, selected, query, expanded, ordered.length]);
  function focusRow(index: number) {
    const position = Math.max(0, Math.min(ordered.length - 1, index));
    const row = ordered[position],
      el = scroll.current;
    if (!row || !el) return;
    const y = position * rowHeight;
    const top = y < el.scrollTop ? y : Math.max(el.scrollTop, y + rowHeight - el.clientHeight);
    pendingFocus.current = { id: row.node.id, top };
    setOffset(top);
    onInspect(row.node.id, true);
    finishFocus();
  }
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
    <>
      {long && (
        <div className="tree-search">
          <input
            aria-label="定位轮次"
            placeholder="搜索标题或轮次…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (scroll.current) scroll.current.scrollTop = 0;
              setOffset(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                focusRow(0);
              }
            }}
          />
          {!query && (
            <button
              onClick={() => {
                setExpanded(!expanded);
                if (scroll.current) scroll.current.scrollTop = 0;
                setOffset(0);
              }}
            >
              {folded ? "展开折叠的 " + (rows.length - 15) + " 轮" : "折叠中间轮次"}
            </button>
          )}
        </div>
      )}
      <div
        className="tree-list"
        aria-label="会话树节点"
        ref={scroll}
        onScroll={(e) => {
          if (long) setOffset(e.currentTarget.scrollTop);
        }}
      >
        {start > 0 && <div aria-hidden="true" style={{ height: start * rowHeight }} />}
        {ordered.slice(start, end).map((row, index) => {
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
                aria-label={"第 " + numbers.get(n.id) + " 轮 " + titleOf(n)}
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
                  if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
                    e.preventDefault();
                    focusRow(
                      e.key === "Home"
                        ? 0
                        : e.key === "End"
                          ? ordered.length - 1
                          : start + index + (e.key === "ArrowDown" ? 1 : -1),
                    );
                    return;
                  }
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
                      ? (i === 0
                          ? "继承自"
                          : n.relation === "code"
                            ? "合入代码自"
                            : n.relation === "note"
                              ? "引用结论自"
                              : "历史关联") +
                        "第 " +
                        numbers.get(parent.id) +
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
                    <span className="mono">{numbers.get(n.id)}</span>
                    <i>·</i>
                    {kindOf(n)}
                    {head && <em>当前</em>}
                  </small>
                </span>
              </button>
              <button
                className="node-menu icon"
                aria-label={"第 " + numbers.get(n.id) + " 轮操作"}
                onClick={(e) => openMenu(e.currentTarget)}
              >
                <MoreHorizontal size={15} />
              </button>
            </div>
          );
        })}
        {end < ordered.length && (
          <div aria-hidden="true" style={{ height: (ordered.length - end) * rowHeight }} />
        )}
      </div>
    </>
  );
}
