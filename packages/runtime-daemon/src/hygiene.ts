import type { HygieneWarning, PostExecAudit, ReadonlyViolation } from "@qharness/shared";
import type { ZoneResolver } from "@qharness/zone-engine";
import type { ShadowGitEngine } from "./shadow-git.js";

const SUSPICIOUS_WORKSPACE_PATTERNS: Array<{ test: (relPath: string) => boolean; reason: string; suggestedAction: HygieneWarning["suggestedAction"] }> = [
  {
    test: (p) => /(^|\/)([^/]*notes?[^/]*|[^/]*design[^/]*|[^/]*plan[^/]*|[^/]*analysis[^/]*|[^/]*review[^/]*|[^/]*walkthrough[^/]*)\.(md|txt)$/i.test(p),
    reason: "疑似 AI 过程笔记或设计草稿误落在工作区，建议移入 /scratch/artifacts/",
    suggestedAction: "move_to_scratch",
  },
  {
    test: (p) => /(^|\/)(tmp[^/]*|repro[^/]*|debug_[^/]*|scratch[^/]*)\.[^/]+$/i.test(p),
    reason: "疑似临时测试或复现脚本误落在工作区，建议移入临时区",
    suggestedAction: "move_to_scratch",
  },
  {
    test: (p) => /\.(tmp|bak|orig|dmp)$/i.test(p),
    reason: "疑似临时/备份/转储文件误落在工作区",
    suggestedAction: "add_scratch_rule",
  },
];

export function detectWorkspaceHygieneWarnings(
  addedWorkspacePaths: string[],
  resolver: ZoneResolver,
): HygieneWarning[] {
  const warnings: HygieneWarning[] = [];
  for (const relPath of addedWorkspacePaths) {
    const res = resolver.resolve(relPath, false);
    if (res.zone !== "workspace") continue;
    // Skip paths explicitly targeted as a single exact workspace rule by user
    if (res.matchedRule && !res.matchedRule.pattern.includes("*") && res.matchedRule.source === "user") {
      continue;
    }
    for (const rule of SUSPICIOUS_WORKSPACE_PATTERNS) {
      if (rule.test(relPath)) {
        warnings.push({
          path: relPath,
          reason: rule.reason,
          suggestedAction: rule.suggestedAction,
        });
        break;
      }
    }
  }
  return warnings;
}

export async function auditPostExec(
  preTree: string,
  shadowGit: ShadowGitEngine,
  resolver: ZoneResolver,
): Promise<PostExecAudit> {
  let postTree = await shadowGit.capture(resolver);
  const diffEntries = await shadowGit.diffFiles(preTree, postTree);

  const violatedPaths: string[] = [];
  const addedWorkspacePaths: string[] = [];

  for (const entry of diffEntries) {
    const res = resolver.resolve(entry.path, false);
    if (res.zone === "readonly") {
      violatedPaths.push(entry.path);
    } else if (res.zone === "workspace" && entry.status === "added") {
      addedWorkspacePaths.push(entry.path);
    }
  }

  const readonlyViolations: ReadonlyViolation[] = [];
  if (violatedPaths.length > 0) {
    await shadowGit.restorePaths(preTree, violatedPaths);
    postTree = await shadowGit.capture(resolver);
    for (const p of violatedPaths) {
      readonlyViolations.push({
        path: p,
        action: "restored",
        detail: `Shell 命令修改了只读区文件 "${p}"，Harness 已自动从执行前快照还原。`,
      });
    }
  }

  const hygieneWarnings = detectWorkspaceHygieneWarnings(addedWorkspacePaths, resolver);

  return {
    preTreeHash: preTree,
    postTreeHash: postTree,
    readonlyViolations,
    hygieneWarnings,
  };
}
