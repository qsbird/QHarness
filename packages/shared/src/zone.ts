export type ZoneKind = "readonly" | "workspace" | "scratch" | "hidden";

export type ScratchCategory = "build" | "temp" | "artifact" | "log";

export type ZoneRuleSource = "ai_scan" | "user" | "branch_override" | "system";

export interface ZoneRule {
  id: string;
  /** POSIX-style repo-relative path or glob, e.g. "src/app/abi.h" or "third_party/**" */
  pattern: string;
  zone: ZoneKind;
  category?: ScratchCategory;
  reason?: string;
  source: ZoneRuleSource;
}

export interface CmakePresetSuggestion {
  configureCommand?: string;
  buildCommand?: string;
  testCommand?: string;
  externalBuildDir?: string;
}

export interface ZonePolicy {
  version: 1;
  defaultZone: "readonly" | "workspace";
  rules: ZoneRule[];
  cmakePresets?: CmakePresetSuggestion;
}

export interface ZoneResolution {
  path: string;
  zone: ZoneKind;
  category?: ScratchCategory;
  matchedRule: ZoneRule | null;
  reason: string;
}

export interface PrescanDirectorySummary {
  path: string;
  fileCount: number;
  extensions: Record<string, number>;
  sampleFiles: string[];
}

export interface RepoPrescanResult {
  rootPath: string;
  isGitRepo: boolean;
  submodules: string[];
  gitignorePatterns: string[];
  hasCMakeLists: boolean;
  hasCMakePresets: boolean;
  cmakeExcerpt: string;
  cmakePresetsExcerpt: string;
  readmeExcerpt: string;
  topLevelEntries: Array<{ name: string; kind: "file" | "dir" }>;
  directories: PrescanDirectorySummary[];
  candidateRules: ZoneRule[];
  suggestedCmake: CmakePresetSuggestion;
}

export interface AiZoneScanProposal {
  usedAi: boolean;
  summary: string;
  defaultZone: "readonly" | "workspace";
  rules: ZoneRule[];
  cmakePresets: CmakePresetSuggestion;
  rawModelText?: string;
  warning?: string;
}
