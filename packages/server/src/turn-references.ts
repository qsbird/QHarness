import type { TurnReference } from "@qharness/shared";
import type { ShadowGitEngine } from "@qharness/runtime-daemon";
import type { ZoneResolver } from "@qharness/zone-engine";
import { validateRelativePath } from "./operation-files.js";
import { issue } from "./workbench-store.js";

/** Resolve against the exact pre-turn tree, including human edits captured before submission. */
export async function resolveTurnReferences(
  references: TurnReference[] | undefined, git: ShadowGitEngine, tree: string, resolver: ZoneResolver,
): Promise<Array<{label: string; content: string}>> {
  if (references === undefined) return [];
  if (!Array.isArray(references)) throw issue(400, "本轮引用格式无效。");
  const materials = [];
  for (const ref of references) {
    if (ref?.kind === "text") {
      if (typeof ref.name !== "string" || !ref.name.trim() || typeof ref.content !== "string" || !ref.content.trim())
        throw issue(400, "文本引用需要名称和内容。");
      materials.push({label: ref.name.trim(), content: ref.content});
      continue;
    }
    if (ref?.kind !== "file") throw issue(400, "无法识别本轮引用。");
    validateRelativePath(ref.path);
    if (!resolver.isSnapshotTracked(ref.path)) throw issue(403, "该文件不在本轮可引用范围内。");
    const hash = await git.blobAt(tree, ref.path);
    if (!hash || hash !== ref.blobHash) throw issue(409, ref.path + " 已变化，请重新选择该文件。");
    const bytes = await git.readObject(hash);
    if (bytes.includes(0)) throw issue(400, ref.path + " 是二进制文件，请选择文本文件。");
    let content = bytes.toString("utf8"), label = ref.path;
    if (ref.startLine !== undefined || ref.endLine !== undefined) {
      const start = ref.startLine ?? 1, end = ref.endLine ?? start;
      const lines = content.split(/\r\n|\r|\n/);
      if (lines.at(-1) === "") lines.pop();
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > lines.length)
        throw issue(400, "引用的行段超出文件范围。");
      content = lines.slice(start - 1, end).join("\n");
      label += " L" + start + "–" + end;
    }
    materials.push({label: label + " blob=" + hash, content});
  }
  return materials;
}
