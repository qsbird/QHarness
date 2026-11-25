import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type {
  CmakePresetSuggestion,
  PrescanDirectorySummary,
  RepoPrescanResult,
  ZoneRule,
} from "@qharness/shared";

const MAX_READ_BYTES = 16 * 1024;
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", ".vs"]);

const READONLY_DIR_NAMES = new Set([
  "third_party",
  "3rdparty",
  "external",
  "externals",
  "vendor",
  "deps",
  "vcpkg_installed",
  "submodules",
]);

const SCRATCH_DIR_NAMES = new Set([
  "build",
  "out",
  "dist",
  "bin",
  "obj",
  "x64",
  "x86",
  "debug",
  "release",
  "relwithdebinfo",
  "scratch-build",
]);

const WORKSPACE_DIR_NAMES = new Set([
  "src",
  "source",
  "sources",
  "include",
  "inc",
  "tests",
  "test",
  "app",
  "apps",
  "lib",
  "libs",
  "core",
  "cmake",
]);

function readTextSafe(filePath: string, maxChars = 4000): string {
  try {
    if (!existsSync(filePath)) return "";
    const stat = statSync(filePath);
    if (!stat.isFile()) return "";
    const raw = readFileSync(filePath, "utf8");
    return raw.length > maxChars ? raw.slice(0, maxChars) + "\n...[truncated]" : raw;
  } catch {
    return "";
  }
}

function parseGitmodules(rootPath: string): string[] {
  const raw = readTextSafe(path.join(rootPath, ".gitmodules"), MAX_READ_BYTES);
  if (!raw) return [];
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*path\s*=\s*(.+)$/.exec(line);
    if (match?.[1]) {
      out.push(match[1].trim().replaceAll("\\", "/").replace(/\/+$/, ""));
    }
  }
  return out;
}

function parseGitignore(rootPath: string): string[] {
  const raw = readTextSafe(path.join(rootPath, ".gitignore"), MAX_READ_BYTES);
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function prescanCppRepo(rootPath: string): RepoPrescanResult {
  const absRoot = path.resolve(rootPath);
  const isGitRepo = existsSync(path.join(absRoot, ".git"));
  const submodules = parseGitmodules(absRoot);
  const gitignorePatterns = parseGitignore(absRoot);

  const cmakeExcerpt = readTextSafe(path.join(absRoot, "CMakeLists.txt"), 4000);
  const cmakePresetsExcerpt = readTextSafe(path.join(absRoot, "CMakePresets.json"), 3000);
  const readmeExcerpt = readTextSafe(path.join(absRoot, "README.md"), 2500);

  const topLevelEntries: Array<{ name: string; kind: "file" | "dir" }> = [];
  const directories: PrescanDirectorySummary[] = [];

  let dirVisitCount = 0;
  const maxDirs = 80;

  function walk(absDir: string, relDir: string, depth: number): void {
    if (dirVisitCount >= maxDirs || depth > 4) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    const extensions: Record<string, number> = {};
    const sampleFiles: string[] = [];
    let fileCount = 0;
    const childDirs: Array<{ abs: string; rel: string; name: string }> = [];

    for (const entry of entries) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (depth === 0) {
        topLevelEntries.push({
          name: entry.name,
          kind: entry.isDirectory() ? "dir" : "file",
        });
      }
      if (entry.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(entry.name.toLowerCase())) continue;
        childDirs.push({ abs: path.join(absDir, entry.name), rel: relPath, name: entry.name });
      } else if (entry.isFile()) {
        fileCount += 1;
        const ext = path.extname(entry.name).toLowerCase() || "(noext)";
        extensions[ext] = (extensions[ext] ?? 0) + 1;
        if (sampleFiles.length < 8) {
          sampleFiles.push(entry.name);
        }
      }
    }

    if (relDir) {
      dirVisitCount += 1;
      directories.push({ path: relDir, fileCount, extensions, sampleFiles });
    }

    for (const child of childDirs) {
      const lower = child.name.toLowerCase();
      // Do not descend deeply into giant build or external dependency directories
      if (SCRATCH_DIR_NAMES.has(lower) || lower.startsWith("cmake-build-")) {
        dirVisitCount += 1;
        directories.push({ path: child.rel, fileCount: 0, extensions: {}, sampleFiles: [] });
        continue;
      }
      walk(child.abs, child.rel, depth + 1);
    }
  }

  walk(absRoot, "", 0);

  const candidateRules: ZoneRule[] = [
    {
      id: "sys-hidden-env",
      pattern: "**/.env*",
      zone: "hidden",
      reason: "环境变量与密钥文件对 Agent 隐藏",
      source: "system",
    },
    {
      id: "sys-hidden-vs",
      pattern: ".vs/**",
      zone: "hidden",
      reason: "Visual Studio 本地 IDE 缓存目录",
      source: "system",
    },
    {
      id: "sys-hidden-secrets",
      pattern: "**/secrets/**",
      zone: "hidden",
      reason: "敏感凭据目录对 Agent 隐藏",
      source: "system",
    },
    {
      id: "sys-scratch-obj",
      pattern: "**/*.obj",
      zone: "scratch",
      category: "build",
      reason: "MSVC 编译中间目标文件",
      source: "system",
    },
    {
      id: "sys-scratch-pdb",
      pattern: "**/*.pdb",
      zone: "scratch",
      category: "build",
      reason: "MSVC 调试符号文件",
      source: "system",
    },
    {
      id: "sys-scratch-ilk",
      pattern: "**/*.ilk",
      zone: "scratch",
      category: "build",
      reason: "MSVC 增量链接中间文件",
      source: "system",
    },
    {
      id: "sys-scratch-exe",
      pattern: "**/*.exe",
      zone: "scratch",
      category: "build",
      reason: "编译生成的 Windows 可执行文件",
      source: "system",
    },
    {
      id: "sys-scratch-log",
      pattern: "**/*.log",
      zone: "scratch",
      category: "log",
      reason: "构建/运行日志文件",
      source: "system",
    },
  ];

  let ruleSeq = 1;
  const seenPatterns = new Set(candidateRules.map((r) => r.pattern.toLowerCase()));
  const pushRule = (rule: Omit<ZoneRule, "id">) => {
    const key = rule.pattern.toLowerCase();
    if (seenPatterns.has(key)) return;
    seenPatterns.add(key);
    candidateRules.push({ id: `prescan-${ruleSeq++}`, ...rule });
  };

  for (const sub of submodules) {
    pushRule({
      pattern: `${sub}/**`,
      zone: "readonly",
      reason: "Git submodule 外部依赖默认设为只读",
      source: "ai_scan",
    });
  }

  for (const entry of topLevelEntries) {
    const lower = entry.name.toLowerCase();
    if (entry.kind === "dir") {
      if (READONLY_DIR_NAMES.has(lower)) {
        pushRule({
          pattern: `${entry.name}/**`,
          zone: "readonly",
          reason: "第三方/外部依赖目录建议只读保护",
          source: "ai_scan",
        });
      } else if (SCRATCH_DIR_NAMES.has(lower) || lower.startsWith("cmake-build-")) {
        pushRule({
          pattern: `${entry.name}/**`,
          zone: "scratch",
          category: "build",
          reason: "构建输出或临时目录归入临时区",
          source: "ai_scan",
        });
      } else if (WORKSPACE_DIR_NAMES.has(lower)) {
        pushRule({
          pattern: `${entry.name}/**`,
          zone: "workspace",
          reason: "核心源码/头文件/测试目录归入工作区",
          source: "ai_scan",
        });
      } else if (lower === "docs" || lower === "doc") {
        pushRule({
          pattern: `${entry.name}/**`,
          zone: "readonly",
          reason: "项目参考文档目录默认只读",
          source: "ai_scan",
        });
      }
    } else if (entry.kind === "file") {
      if (entry.name === "CMakeLists.txt" || entry.name === "CMakePresets.json") {
        pushRule({
          pattern: entry.name,
          zone: "workspace",
          reason: "CMake 构建配置纳入工作区",
          source: "ai_scan",
        });
      }
    }
  }

  // If include/abi or similar ABI headers exist, mark as readonly candidate if present
  if (existsSync(path.join(absRoot, "include", "abi"))) {
    pushRule({
      pattern: "include/abi/**",
      zone: "readonly",
      reason: "公共 ABI 头文件建议只读锁定",
      source: "ai_scan",
    });
  }

  const suggestedCmake: CmakePresetSuggestion = cmakeExcerpt
    ? {
        configureCommand: 'cmake -S . -B "$env:QHARNESS_SCRATCH_BUILD" -G "Visual Studio 17 2022" -A x64',
        buildCommand: 'cmake --build "$env:QHARNESS_SCRATCH_BUILD" --config Debug',
        testCommand: 'ctest --test-dir "$env:QHARNESS_SCRATCH_BUILD" -C Debug --output-on-failure',
        externalBuildDir: "$env:QHARNESS_SCRATCH_BUILD",
      }
    : {};

  return {
    rootPath: absRoot,
    isGitRepo,
    submodules,
    gitignorePatterns,
    hasCMakeLists: Boolean(cmakeExcerpt),
    hasCMakePresets: Boolean(cmakePresetsExcerpt),
    cmakeExcerpt,
    cmakePresetsExcerpt,
    readmeExcerpt,
    topLevelEntries,
    directories,
    candidateRules,
    suggestedCmake,
  };
}
