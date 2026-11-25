import type { TurnAnchor } from "@qharness/shared";

export function anchoredLines(content: string, a: TurnAnchor) {
  const lines = content.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop();
  if (
    !Number.isInteger(a.startLine) ||
    !Number.isInteger(a.endLine) ||
    a.startLine < 1 ||
    a.endLine < a.startLine ||
    a.endLine > lines.length
  )
    throw new Error("选区超出历史文件范围。");
  return lines.slice(a.startLine - 1, a.endLine);
}
/** Keep every byte (including newline style and BOM) outside the selected lines. */
export function replaceSelection(
  current: string,
  origin: string,
  anchor: TurnAnchor,
  replacement: string,
) {
  const matches = [...current.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)].filter((m) => m[0].length);
  const quote = anchoredLines(origin, anchor);
  const hits = matches.flatMap((_, i) =>
    quote.every((line, j) => matches[i + j]?.[1] === line) ? [i] : [],
  );
  const index = origin === current ? anchor.startLine - 1 : hits.length === 1 ? hits[0]! : -1;
  if (index < 0 || !hits.includes(index)) throw new Error("选区已被删除或无法唯一匹配，请重新选择。");
  const first = matches[index]!,
    last = matches[index + quote.length - 1]!;
  const newline = first[2] || current.match(/\r\n|\n|\r/)?.[0] || "\n";
  const text = replacement
    .replace(/\r\n|\r/g, "\n")
    .split("\n")
    .join(newline);
  return (
    current.slice(0, first.index) +
    text +
    (text ? last[2] : "") +
    current.slice(last.index + last[0].length)
  );
}
export function parseAnswerJson(answer: string): unknown {
  return JSON.parse(
    answer
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, ""),
  );
}
export function parseProposedEdit(answer: string): { replacement: string; reason: string } {
  let obj: unknown;
  try {
    obj = parseAnswerJson(answer);
  } catch {
    throw new Error("模型没有返回可预览的 JSON 小改。");
  }
  if (!obj || typeof obj !== "object" || !("replacement" in obj) || typeof obj.replacement !== "string")
    throw new Error("模型的小改缺少 replacement 字段。");
  return {
    replacement: obj.replacement,
    reason: "reason" in obj && typeof obj.reason === "string" ? obj.reason : "已生成所选代码的小改。",
  };
}
