import type { FileDiffEntry, TurnNode } from "@qharness/shared";

export const sourcePath = "src/calculator.cpp";
export type Choice = "A" | "B" | "A+B";
export interface Preset {
  version?: number;
  stageIds?: string[];
  checks?: {name:string;command:string}[];
  id: string;
  name: string;
  stages: string[];
  guide: string;
}
export const presets: Preset[] = [
  {
    id: "feature",
    name: "指定需求开发",
    stages: ["明确需求", "实现", "评审", "验证"],
    guide: "确认接口约束和验收条件，再实现、评审并验证改动。",
  },
  {
    id: "explore",
    name: "开放性讨论",
    stages: ["梳理问题", "探索方案", "收敛结论"],
    guide: "记录假设与分歧，比较备选方案，并保留各方的依据。",
  },
  {
    id: "bug",
    name: "Bug 调试修复",
    stages: ["复现", "定位", "修复", "回归"],
    guide: "保留复现输入，定位原因后做最小修复，再核对原始场景。",
  },
];
export interface Anchor {
  nodeId: string;
  path: string;
  side: "old" | "new";
  start: number;
  end: number;
  text: string;
}
export interface Discussion {
  topic: "division" | "general";
  phase: "draft" | "cross" | "ready" | "stopped";
  choice?: Choice;
}
export interface StudioTurn extends TurnNode {
  title?: string;
  label?: string;
  body?: string;
  lines?: string[];
  patches?: FileDiffEntry[];
  anchor?: Anchor;
  discussion?: Discussion;
  inherited?: { nodeId: string; choice: Choice; text: string };
  proposal?: { lines: string[]; status: "pending" | "applied" | "discarded" };
  relation?: "note" | "code";
}
export interface Task {
  stageStatuses?: string[];
  stageHistory?: {at:number; stageId:string|null; action:string}[];
  id: string;
  title: string;
  preset: Preset;
  stage: number;
  head: string | null;
  turns: StudioTurn[];
}
export interface Library {
  version: 1;
  tasks: Task[];
  custom: Preset[];
  current: string;
}
export const libraryKey = "qharness.workbench.library.v1";

export function readLocal<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
}
export function saveLocal(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Storage may be unavailable in private browsing. */
  }
}
export function createTask(title: string, preset: Preset, id = crypto.randomUUID() as string): Task {
  return {
    id,
    title,
    preset: { ...preset, stages: [...preset.stages] },
    stage: 0,
    head: null,
    turns: [],
  };
}
export function chain(turns: StudioTurn[], id: string | null) {
  const byId = new Map(turns.map((n) => [n.id, n]));
  const result: StudioTurn[] = [],
    seen = new Set<string>();
  for (let n = byId.get(id ?? ""); n && !seen.has(n.id); n = byId.get(n.parentId ?? "")) {
    seen.add(n.id);
    result.unshift(n);
  }
  return result;
}
export function numberOf(turns: StudioTurn[], id: string) {
  return String(turns.findIndex((n) => n.id === id) + 1).padStart(2, "0");
}
export function titleOf(n: StudioTurn) {
  return (
    n.title ||
    (n.kind === "checkpoint"
      ? "工程基线"
      : n.userPrompt.split(/\r?\n/)[0]?.trim() || n.capsule?.summary || "会话轮次")
  );
}
export function kindOf(n: StudioTurn) {
  return (
    n.label ||
    {
      checkpoint: "基线",
      human_edit: "人工编辑",
      consensus_spec: "需求",
      agent_candidate: "候选实现",
      consensus_decision: "采纳",
      agent_turn: "对话",
    }[n.kind]
  );
}
export const emptyLines: string[] = [];
export function sourceAt(t: Task, id: string | null) {
  return t.turns.find((n) => n.id === id)?.lines ?? emptyLines;
}
export interface CodeRow {
  kind: " " | "+" | "-";
  text: string;
  old?: number;
  next?: number;
  hunk?: number;
}

// The sample uses small in-memory files. Live projects receive unified diffs from ShadowGit.
export function lineChanges(before: string[], after: string[]): CodeRow[] {
  const lengths = Array.from({ length: before.length + 1 }, () => new Uint16Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lengths[i]![j] =
        before[i] === after[j]
          ? 1 + lengths[i + 1]![j + 1]!
          : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const rows: CodeRow[] = [];
  let i = 0,
    j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      rows.push({ kind: " ", text: before[i]!, old: ++i, next: ++j });
    } else if (
      i < before.length &&
      (j === after.length || lengths[i + 1]![j]! >= lengths[i]![j + 1]!)
    ) {
      rows.push({ kind: "-", text: before[i]!, old: ++i });
    } else {
      rows.push({ kind: "+", text: after[j]!, next: ++j });
    }
  }
  return rows;
}
export function patchFor(before: string[], after: string[]): FileDiffEntry[] {
  const rows = lineChanges(before, after);
  const additions = rows.filter((r) => r.kind === "+").length,
    deletions = rows.filter((r) => r.kind === "-").length;
  if (!additions && !deletions) return [];
  return [
    {
      path: sourcePath,
      status: !before.length ? "added" : !after.length ? "deleted" : "modified",
      binary: false,
      additions,
      deletions,
      patch: [
        "@@ -" +
          (before.length ? 1 : 0) +
          "," +
          before.length +
          " +" +
          (after.length ? 1 : 0) +
          "," +
          after.length +
          " @@",
        ...rows.map((r) => r.kind + r.text),
      ].join("\n"),
    },
  ];
}
export function parsePatch(patch: string): CodeRow[] {
  const rows: CodeRow[] = [];
  let old = 0,
    next = 0,
    hunk = 0;
  for (const line of patch.split(/\r?\n/)) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) {
      old = Number(h[1]);
      next = Number(h[2]);
      hunk++;
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith("+")) rows.push({ kind: "+", text: line.slice(1), next: next++, hunk });
    else if (line.startsWith("-")) rows.push({ kind: "-", text: line.slice(1), old: old++, hunk });
    else if (line.startsWith(" "))
      rows.push({ kind: " ", text: line.slice(1), old: old++, next: next++, hunk });
  }
  return rows;
}
export function rangeFrom(
  rows: CodeRow[],
  origin: Anchor | null,
  nodeId: string,
  path: string,
  index: number,
  extend: boolean,
): Anchor {
  const row = rows[index]!;
  const side = row.kind === "-" ? "old" : "new";
  const num = side === "old" ? row.old! : row.next!;
  const start =
    extend &&
    origin?.nodeId === nodeId &&
    origin.path === path &&
    origin.side === side &&
    rows.some((r) => r.hunk === row.hunk && (side === "old" ? r.old : r.next) === origin.start)
      ? origin.start
      : num;
  const low = Math.min(start, num),
    high = Math.max(start, num);
  const text = rows
    .filter((r) => {
      const n = side === "old" ? r.old : r.next;
      return n !== undefined && n >= low && n <= high;
    })
    .map((r) => r.text)
    .join("\n");
  return { nodeId, path, side, start: low, end: high, text };
}
export function anchorName(a: Anchor) {
  return a.path.split("/").at(-1) + " · L" + a.start + (a.end !== a.start ? "–" + a.end : "");
}

const division = {
  A: {
    first: "先测除零和最小整数除以 −1，再选一个有效输入验证返回值。",
    title: "先补齐三个边界用例",
    answer: "分别验证除零、最小整数除以 −1 和 −7 / 2。最后一例应返回 −3。",
    note: "吸收了 B 关于负商向零截断的意见。",
  },
  B: {
    first: "把正负号组合整理成一组参数化测试，验证截断方向。",
    title: "把符号组合作为一组回归",
    answer: "将非法输入与有效除法分组，对正负、负正、负负三种组合做参数化验证。",
    note: "采纳了 A 提出的两种失败路径，并单独断言空值。",
  },
};
const general = {
  A: {
    first: "先确定一个可验证的最小目标，再选一处试验。",
    title: "从最小试验开始",
    answer: "先做一个可逆的改动，并记录可以决定下一步的结果。",
    note: "采纳了 B 对比较标准的建议。",
  },
  B: {
    first: "先选两个可行方向，用相同的输入比较取舍。",
    title: "先比较两种路线",
    answer: "为两种方案列出代价、适用条件和最小验证，再选择先做哪一种。",
    note: "采用 A 的小步验证方式，分别检验两条路线。",
  },
};
export const answersFor = (d: Discussion) => (d.topic === "division" ? division : general);
export function chosenAnswer(d: Discussion) {
  if (!d.choice) return "";
  const sides: ("A" | "B")[] = d.choice === "A+B" ? ["A", "B"] : [d.choice];
  return sides
    .map((s) => {
      const a = answersFor(d)[s];
      return s + " · " + a.title + "\n" + a.answer + "\n" + a.note;
    })
    .join("\n\n");
}
export function append(
  t: Task,
  parentId: string | null,
  values: Partial<StudioTurn> & { userPrompt: string; body: string },
  namedBranch?: string,
): Task {
  const parent = t.turns.find((n) => n.id === parentId),
    lines = values.lines ?? parent?.lines ?? emptyLines;
  const patches = patchFor(parent?.lines ?? emptyLines, lines);
  const branchName =
    namedBranch ||
    (t.turns.some((n) => n.parentId === parentId && n.branchName === parent?.branchName)
      ? "分支 " + (t.turns.length + 1)
      : (parent?.branchName ?? "main"));
  const id = values.id ?? crypto.randomUUID();
  const inherited = parent?.discussion?.choice
    ? { nodeId: parent.id, choice: parent.discussion.choice, text: chosenAnswer(parent.discussion) }
    : parent?.inherited;
  const n: StudioTurn = {
    id,
    sessionId: t.id,
    parentId,
    branchName,
    kind: "agent_turn",
    status: "completed",
    createdAt: Date.now(),
    agentName: "示例模型 A",
    contextManifest: { inheritedNodes: [], pinnedArtifacts: [], injectedFiles: [] },
    lines,
    patches,
    inherited,
    ...values,
  };
  return { ...t, head: id, turns: [...t.turns, n] };
}
export function updateTurn(t: Task, id: string, update: (n: StudioTurn) => StudioTurn): Task {
  return { ...t, turns: t.turns.map((n) => (n.id === id ? update(n) : n)) };
}
export function makeProposal(t: Task, parentId: string, a: Anchor, prompt: string): string[] {
  const lines = sourceAt(t, parentId),
    quote = a.text.split("\n");
  const hits = lines.flatMap((_, i) => (quote.every((s, j) => s === lines[i + j]) ? [i] : []));
  const original = a.side === "new" && quote.every((line, i) => lines[a.start - 1 + i] === line);
  const at = original ? a.start - 1 : hits.length === 1 ? hits[0]! : -1;
  if (at < 0) throw new Error("这段代码已经变化，请在当前版本重选。");
  const next = [...lines],
    replacement = /^(?:替换为|换成)\s*[：:]\s*([\s\S]+)$/u.exec(prompt);
  if (replacement) next.splice(at, quote.length, ...replacement[1]!.split(/\r?\n/));
  else if (/注释|说明|原因/.test(prompt)) {
    const exact = /^(?:注释|加注释)\s*[：:]\s*(.+)$/u.exec(prompt)?.[1];
    const reason = /min\(\)|-1/.test(a.text)
      ? "最小整数除以 -1 会超出 int 的表示范围。"
      : "在执行除法前处理无效输入。";
    next.splice(at, 0, (lines[at]?.match(/^\s*/)?.[0] ?? "") + "// " + (exact || reason));
  } else throw new Error("示例支持“给这段判断加一句注释”或“替换为：新代码”。");
  return next;
}
// Conservative three-way application for the local sample; overlapping edits stay in the preview.
export function mergeLines(base: string[], target: string[], source: string[]): string[] | null {
  function edits(next: string[]) {
    type Edit = { from: number; to: number; lines: string[] };
    const list: Edit[] = [];
    let pos = 0,
      edit: Edit | undefined;
    for (const row of lineChanges(base, next)) {
      if (row.kind === " ") {
        edit = undefined;
        pos++;
        continue;
      }
      if (!edit) {
        edit = { from: pos, to: pos, lines: [] };
        list.push(edit);
      }
      if (row.kind === "-") edit.to = ++pos;
      else edit.lines.push(row.text);
    }
    return list;
  }
  const merged = edits(target);
  for (const b of edits(source)) {
    if (merged.some((a) => JSON.stringify(a) === JSON.stringify(b))) continue;
    if (merged.some((a) => a.from === b.from || (a.from < b.to && b.from < a.to))) return null;
    merged.push(b);
  }
  const result = [...base];
  for (const e of merged.sort((a, b) => b.from - a.from))
    result.splice(e.from, e.to - e.from, ...e.lines);
  return result;
}
export function ancestors(t: Task, id: string, codeOnly: boolean) {
  const result = new Set<string>(),
    next = [id],
    byId = new Map(t.turns.map((n) => [n.id, n]));
  while (next.length) {
    const n = byId.get(next.pop()!);
    if (!n || result.has(n.id)) continue;
    result.add(n.id);
    if (n.parentId) next.push(n.parentId);
    if (!codeOnly || n.relation === "code") next.push(...(n.secondaryParentIds ?? []));
  }
  return result;
}
function sampleTask() {
  let task = createTask("为计算器增加安全整数除法", presets[0]!, "sample");
  const basic = [
    "#include <optional>",
    "",
    "std::optional<int> checked_div(int lhs, int rhs) {",
    "    if (rhs == 0) {",
    "        return std::nullopt;",
    "    }",
    "    return lhs / rhs;",
    "}",
  ];
  const guarded = [
    "#include <limits>",
    ...basic.slice(0, 6),
    "    if (lhs == std::numeric_limits<int>::min() && rhs == -1) {",
    "        return std::nullopt;",
    "    }",
    ...basic.slice(6),
  ];
  const time = new Date(2026, 10, 25, 10, 10).getTime();
  function add(
    id: string,
    parent: string | null,
    branch: string,
    label: string,
    title: string,
    prompt: string,
    body: string,
    extra: Partial<StudioTurn> = {},
  ) {
    task = append(
      task,
      parent,
      {
        id,
        label,
        title,
        userPrompt: prompt,
        body,
        createdAt: time + task.turns.length * 120000,
        ...extra,
      },
      branch,
    );
  }
  add(
    "s1",
    null,
    "main",
    "分析",
    "明确失败时的返回约定",
    "无效输入时，调用方应该怎样处理？",
    "使用 std::optional<int> 表达失败。实现和评审都沿用这一约定。",
  );
  add(
    "s2",
    "s1",
    "main",
    "实现",
    "实现安全整数除法",
    "先把 checked_div 接口实现出来。",
    "加入了整数除法与除零保护。",
    { lines: basic },
  );
  add(
    "s3",
    "s1",
    "候选 B",
    "候选实现",
    "尝试显式错误码",
    "从相同起点独立试一下错误码接口。",
    "用 DivError 区分除零和溢出，代价是需要修改调用方。",
    {
      agentName: "示例模型 B",
      lines: [
        "enum class DivError { none, zero, overflow };",
        "",
        "DivError checked_div(int lhs, int rhs, int& result);",
      ],
    },
  );
  add(
    "s4",
    "s2",
    "评审支线",
    "评审",
    "评审整数边界",
    "评审这轮实现，重点看边界条件。",
    "除零已处理。最小有符号整数除以 −1 的商无法用 int 表示，需要在除法之前检查。",
    { agentName: "示例模型 B" },
  );
  add(
    "s5",
    "s4",
    "评审支线",
    "双模型讨论",
    "讨论边界与回归用例",
    "两个模型分别看看，应该测试哪些边界？",
    "",
    { discussion: { topic: "division", phase: "ready", choice: "B" }, agentName: "模型 A ↔ B" },
  );
  add(
    "s6",
    "s2",
    "main",
    "实现",
    "补齐整数溢出保护",
    "把评审里提到的溢出保护补上，保留现有接口。",
    "已在除法前补上溢出检查。最小整数除以 −1 时返回空值，其他有效输入仍使用原来的整数除法。",
    {
      lines: guarded,
      secondaryParentIds: ["s5"],
      relation: "note",
      inherited: { nodeId: "s5", choice: "B", text: chosenAnswer(task.turns[4]!.discussion!) },
    },
  );
  return { ...task, stage: 2 };
}
export function loadLibrary(): Library {
  const saved = readLocal<Library | null>(libraryKey, null);
  if (
    saved?.version === 1 &&
    Array.isArray(saved.tasks) &&
    saved.tasks.some((t) => t.id === saved.current) &&
    Array.isArray(saved.custom)
  )
    return saved;
  return { version: 1, current: "sample", tasks: [sampleTask()], custom: [] };
}
