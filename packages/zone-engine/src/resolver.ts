import type { ZonePolicy, ZoneResolution, ZoneRule } from "@qharness/shared";

export class PathEscapeError extends Error {
  constructor(path: string) {
    super(`Path escapes project root: ${path}`);
    this.name = "PathEscapeError";
  }
}

export function normalizeRelPath(rawPath: string): string {
  const replaced = rawPath.replaceAll("\\", "/").trim();
  if (/^[a-zA-Z]:/.test(replaced) || replaced.startsWith("//")) {
    throw new PathEscapeError(rawPath);
  }
  const trimmed = replaced.replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!trimmed || trimmed === ".") return ".";
  const parts = trimmed.split("/");
  const out: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) {
        throw new PathEscapeError(rawPath);
      }
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.length === 0 ? "." : out.join("/");
}

export function normalizePattern(rawPattern: string): string {
  return rawPattern
    .replaceAll("\\", "/")
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileGlobRegex(pattern: string, caseInsensitive: boolean): RegExp {
  const norm = normalizePattern(pattern);
  let regex = "^";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        const prevSlash = i === 0 || norm[i - 1] === "/";
        const nextSlash = i + 2 === norm.length || norm[i + 2] === "/";
        if (prevSlash && nextSlash) {
          if (i + 2 === norm.length) {
            // Trailing `**`: when preceded by `/`, handled with previous `/` or matches anything
            regex += ".*";
            i += 2;
            continue;
          }
          // `**/` matches zero or more path segments
          regex += "(?:.+/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "/" && norm.slice(i, i + 4) === "/**" && i + 3 === norm.length) {
      // `dir/**` matches everything under `dir/`
      regex += "/.+";
      i += 3;
      continue;
    }
    regex += escapeRegexChar(ch);
    i += 1;
  }
  regex += "$";
  return new RegExp(regex, caseInsensitive ? "i" : "");
}

interface CompiledRule {
  rule: ZoneRule;
  normPattern: string;
  regex: RegExp;
  tier: number;
  fixedSegments: number;
  literalChars: number;
  order: number;
  isSubtreeGlob: boolean;
  subtreeBase: string | null;
}

function analyzePattern(normPattern: string): {
  tier: number;
  fixedSegments: number;
  literalChars: number;
  isSubtreeGlob: boolean;
  subtreeBase: string | null;
} {
  const hasWildcard = normPattern.includes("*") || normPattern.includes("?");
  const segments = normPattern.split("/").filter(Boolean);
  const literalChars = normPattern.replaceAll("*", "").replaceAll("?", "").length;

  if (!hasWildcard) {
    return {
      tier: 4,
      fixedSegments: segments.length,
      literalChars,
      isSubtreeGlob: false,
      subtreeBase: normPattern,
    };
  }

  if (normPattern.endsWith("/**")) {
    const base = normPattern.slice(0, -3);
    if (!base.includes("*") && !base.includes("?")) {
      return {
        tier: 1,
        fixedSegments: base ? base.split("/").filter(Boolean).length : 0,
        literalChars,
        isSubtreeGlob: true,
        subtreeBase: base,
      };
    }
  }

  const lastSegment = segments[segments.length - 1] ?? "";
  const isCatchAll = normPattern === "**" || normPattern === "*";
  if (isCatchAll) {
    return {
      tier: 0,
      fixedSegments: 0,
      literalChars: 0,
      isSubtreeGlob: false,
      subtreeBase: null,
    };
  }

  let fixedPrefixSegments = 0;
  for (const seg of segments) {
    if (seg.includes("*") || seg.includes("?")) break;
    fixedPrefixSegments += 1;
  }

  const leafHasConstrainedName = lastSegment !== "*" && lastSegment !== "**";
  const tier = fixedPrefixSegments > 0 && leafHasConstrainedName ? 3 : leafHasConstrainedName ? 2 : 1;

  return {
    tier,
    fixedSegments: fixedPrefixSegments,
    literalChars,
    isSubtreeGlob: false,
    subtreeBase: null,
  };
}

function compileRuleList(rules: ZoneRule[], caseInsensitive: boolean): CompiledRule[] {
  return rules.map((rule, order) => {
    const normPattern = normalizePattern(rule.pattern);
    const analysis = analyzePattern(normPattern);
    return {
      rule,
      normPattern,
      regex: compileGlobRegex(normPattern, caseInsensitive),
      tier: analysis.tier,
      fixedSegments: analysis.fixedSegments,
      literalChars: analysis.literalChars,
      order,
      isSubtreeGlob: analysis.isSubtreeGlob,
      subtreeBase: analysis.subtreeBase,
    };
  });
}

function compareRulePrecedence(a: CompiledRule, b: CompiledRule): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.fixedSegments !== b.fixedSegments) return a.fixedSegments - b.fixedSegments;
  if (a.literalChars !== b.literalChars) return a.literalChars - b.literalChars;
  return a.order - b.order;
}

export interface ZoneResolverOptions {
  caseInsensitive?: boolean;
}

export class ZoneResolver {
  private readonly policy: ZonePolicy;
  private readonly caseInsensitive: boolean;
  private readonly baselineRules: CompiledRule[];
  private readonly branchRules: CompiledRule[];

  constructor(policy: ZonePolicy, branchOverrides?: ZoneRule[], options?: ZoneResolverOptions) {
    this.policy = policy;
    this.caseInsensitive = options?.caseInsensitive ?? process.platform === "win32";
    const baseline = policy.rules.filter((r) => r.source !== "branch_override");
    const policyBranch = policy.rules.filter((r) => r.source === "branch_override");
    const combinedBranch = [...policyBranch, ...(branchOverrides ?? [])];
    this.baselineRules = compileRuleList(baseline, this.caseInsensitive);
    this.branchRules = compileRuleList(combinedBranch, this.caseInsensitive);
  }

  private matches(compiled: CompiledRule, relPath: string, isDir: boolean): boolean {
    if (relPath === ".") {
      return compiled.normPattern === "." || compiled.normPattern === "**";
    }
    if (compiled.regex.test(relPath)) return true;
    if (isDir && compiled.isSubtreeGlob && compiled.subtreeBase) {
      if (this.caseInsensitive) {
        return compiled.subtreeBase.toLowerCase() === relPath.toLowerCase();
      }
      return compiled.subtreeBase === relPath;
    }
    if (!compiled.normPattern.includes("*") && !compiled.normPattern.includes("?")) {
      const prefix = compiled.normPattern + "/";
      if (this.caseInsensitive) {
        return relPath.toLowerCase().startsWith(prefix.toLowerCase());
      }
      return relPath.startsWith(prefix);
    }
    return false;
  }

  private pickBest(rules: CompiledRule[], relPath: string, isDir: boolean): CompiledRule | null {
    let best: CompiledRule | null = null;
    for (const item of rules) {
      if (!this.matches(item, relPath, isDir)) continue;
      if (!best || compareRulePrecedence(item, best) > 0) {
        best = item;
      }
    }
    return best;
  }

  resolve(rawPath: string, isDir = false): ZoneResolution {
    const relPath = normalizeRelPath(rawPath);
    if (relPath === ".git" || relPath.startsWith(".git/")) {
      return {
        path: relPath,
        zone: "hidden",
        matchedRule: null,
        reason: "Internal Git repository directory is hidden from agent.",
      };
    }

    const branchMatch = this.pickBest(this.branchRules, relPath, isDir);
    if (branchMatch) {
      return {
        path: relPath,
        zone: branchMatch.rule.zone,
        category: branchMatch.rule.category,
        matchedRule: branchMatch.rule,
        reason: branchMatch.rule.reason ?? `Branch override matched ${branchMatch.rule.pattern}`,
      };
    }

    const baseMatch = this.pickBest(this.baselineRules, relPath, isDir);
    if (baseMatch) {
      return {
        path: relPath,
        zone: baseMatch.rule.zone,
        category: baseMatch.rule.category,
        matchedRule: baseMatch.rule,
        reason: baseMatch.rule.reason ?? `Matched rule ${baseMatch.rule.pattern}`,
      };
    }

    return {
      path: relPath,
      zone: this.policy.defaultZone,
      matchedRule: null,
      reason: `Default project zone (${this.policy.defaultZone})`,
    };
  }

  isReadable(relPath: string, isDir = false): boolean {
    return this.resolve(relPath, isDir).zone !== "hidden";
  }

  isWritable(relPath: string, isDir = false): boolean {
    const zone = this.resolve(relPath, isDir).zone;
    return zone === "workspace" || zone === "scratch";
  }

  isSnapshotTracked(relPath: string, isDir = false): boolean {
    const zone = this.resolve(relPath, isDir).zone;
    return zone === "workspace" || zone === "readonly";
  }

  isCommitEligible(relPath: string, isDir = false): boolean {
    return this.resolve(relPath, isDir).zone === "workspace";
  }

  isHidden(relPath: string, isDir = false): boolean {
    return this.resolve(relPath, isDir).zone === "hidden";
  }
}
