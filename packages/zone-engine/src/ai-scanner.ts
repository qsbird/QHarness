import type {
  AiZoneScanProposal,
  CmakePresetSuggestion,
  RepoPrescanResult,
  ZoneKind,
  ZoneRule,
} from "@qharness/shared";

export type AiTextCompleteFn = (prompt: string) => Promise<string>;

const VALID_ZONES = new Set<ZoneKind>(["readonly", "workspace", "scratch", "hidden"]);

export function buildZoneScanPrompt(prescan: RepoPrescanResult): string {
  const dirLines = prescan.directories
    .slice(0, 60)
    .map((d) => `- ${d.path}/ (files=${d.fileCount}, samples=${d.sampleFiles.join(", ")})`)
    .join("\n");

  return [
    "你是一个 C++/CMake/MSVC 工程权限规划专家。现在请分析以下项目预扫描摘要，",
    "将项目中交错的目录和关键文件划分为四类虚拟分区：",
    "- readonly: 第三方依赖、git submodule、公共 ABI 头文件、参考文档等禁止 AI 误改的路径",
    "- workspace: 允许 AI 编辑并进入代码快照/Git 提交的业务源码、测试与构建脚本",
    "- scratch: 编译输出、缓存、日志、临时文件（不进入快照与 Git）",
    "- hidden: 密钥、.env、IDE 私有缓存等对 Agent 隐藏的路径",
    "",
    "请严格只输出一个 JSON 对象，不要包含额外解释，结构如下：",
    "{",
    '  "summary": "中文整体说明（1-2句话）",',
    '  "defaultZone": "readonly",',
    '  "rules": [',
    '    { "pattern": "src/**", "zone": "workspace", "reason": "中文理由" }',
    "  ],",
    '  "cmakePresets": {',
    '    "configureCommand": "...",',
    '    "buildCommand": "...",',
    '    "testCommand": "..."',
    "  }",
    "}",
    "",
    `项目根目录: ${prescan.rootPath}`,
    `Git Submodules: ${prescan.submodules.join(", ") || "无"}`,
    `顶层条目: ${prescan.topLevelEntries.map((e) => `${e.name}${e.kind === "dir" ? "/" : ""}`).join(", ")}`,
    "",
    "目录摘要:",
    dirLines || "(无子目录)",
    "",
    prescan.cmakeExcerpt ? `CMakeLists.txt 片段:\n${prescan.cmakeExcerpt}` : "",
    prescan.cmakePresetsExcerpt ? `CMakePresets.json 片段:\n${prescan.cmakePresetsExcerpt}` : "",
    prescan.readmeExcerpt ? `README.md 片段:\n${prescan.readmeExcerpt}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function extractJsonObject(raw: string): string | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced?.[1]?.trim() ?? raw.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  return candidate.slice(start, end + 1);
}

export function parseZoneScanProposal(
  rawText: string,
  fallbackPrescan: RepoPrescanResult,
): AiZoneScanProposal {
  const jsonSlice = extractJsonObject(rawText);
  if (!jsonSlice) {
    return {
      usedAi: true,
      summary: "AI 响应未能解析为 JSON，已回退到确定性预扫规则。",
      defaultZone: "readonly",
      rules: fallbackPrescan.candidateRules,
      cmakePresets: fallbackPrescan.suggestedCmake,
      rawModelText: rawText,
      warning: "Failed to parse AI JSON output; using prescan fallback.",
    };
  }

  try {
    const parsed = JSON.parse(jsonSlice) as {
      summary?: unknown;
      defaultZone?: unknown;
      rules?: Array<{ pattern?: unknown; zone?: unknown; category?: unknown; reason?: unknown }>;
      cmakePresets?: CmakePresetSuggestion;
    };

    const defaultZone: "readonly" | "workspace" =
      parsed.defaultZone === "workspace" ? "workspace" : "readonly";

    const systemRules = fallbackPrescan.candidateRules.filter((r) => r.source === "system");
    const aiRules: ZoneRule[] = [];
    const seen = new Set(systemRules.map((r) => r.pattern.toLowerCase()));

    let idx = 1;
    for (const item of parsed.rules ?? []) {
      if (typeof item.pattern !== "string" || !item.pattern.trim()) continue;
      if (typeof item.zone !== "string" || !VALID_ZONES.has(item.zone as ZoneKind)) continue;
      const pattern = item.pattern.trim().replaceAll("\\", "/").replace(/^\/+/, "");
      if (seen.has(pattern.toLowerCase())) continue;
      seen.add(pattern.toLowerCase());
      aiRules.push({
        id: `ai-${idx++}`,
        pattern,
        zone: item.zone as ZoneKind,
        category:
          item.zone === "scratch" &&
          (item.category === "build" ||
            item.category === "temp" ||
            item.category === "artifact" ||
            item.category === "log")
            ? item.category
            : item.zone === "scratch"
              ? "build"
              : undefined,
        reason: typeof item.reason === "string" ? item.reason : "AI 扫描推荐",
        source: "ai_scan",
      });
    }

    if (aiRules.length === 0) {
      return {
        usedAi: true,
        summary: "AI 返回规则为空，已保留确定性预扫候选规则。",
        defaultZone,
        rules: fallbackPrescan.candidateRules,
        cmakePresets: fallbackPrescan.suggestedCmake,
        rawModelText: rawText,
        warning: "AI returned empty rule list; using prescan fallback.",
      };
    }

    return {
      usedAi: true,
      summary: typeof parsed.summary === "string" ? parsed.summary : "AI 扫描完成，请核对分区规则后锁定。",
      defaultZone,
      rules: [...systemRules, ...aiRules],
      cmakePresets: {
        ...fallbackPrescan.suggestedCmake,
        ...(parsed.cmakePresets ?? {}),
      },
      rawModelText: rawText,
    };
  } catch {
    return {
      usedAi: true,
      summary: "AI JSON 解析异常，已回退到确定性预扫规则。",
      defaultZone: "readonly",
      rules: fallbackPrescan.candidateRules,
      cmakePresets: fallbackPrescan.suggestedCmake,
      rawModelText: rawText,
      warning: "JSON parse threw an error; using prescan fallback.",
    };
  }
}

export async function runAiZoneScan(
  prescan: RepoPrescanResult,
  completeFn?: AiTextCompleteFn,
): Promise<AiZoneScanProposal> {
  if (!completeFn) {
    return {
      usedAi: false,
      summary: "已完成确定性预扫（未配置 DeepSeek API Key，直接基于 C++/CMake 结构生成候选分区）。",
      defaultZone: "readonly",
      rules: prescan.candidateRules,
      cmakePresets: prescan.suggestedCmake,
    };
  }

  const prompt = buildZoneScanPrompt(prescan);
  const raw = await completeFn(prompt);
  return parseZoneScanProposal(raw, prescan);
}
