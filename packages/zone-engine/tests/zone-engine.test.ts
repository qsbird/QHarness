import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ZonePolicy } from "@qharness/shared";
import {
  PathEscapeError,
  ZoneResolver,
  parseZoneScanProposal,
  prescanCppRepo,
  runAiZoneScan,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(__dirname, "../../../fixtures/sample-cpp-cmake");

describe("ZoneResolver interleaved fine-grained rules", () => {
  const policy: ZonePolicy = {
    version: 1,
    defaultZone: "readonly",
    rules: [
      { id: "r1", pattern: "src/**", zone: "workspace", source: "ai_scan", reason: "Source dir" },
      { id: "r2", pattern: "src/b.h", zone: "readonly", source: "user", reason: "Locked header" },
      { id: "r3", pattern: "**/*.obj", zone: "scratch", category: "build", source: "system" },
      { id: "r4", pattern: "**/.env*", zone: "hidden", source: "system" },
      { id: "r5", pattern: "src/legacy_core/**", zone: "readonly", source: "user" },
      { id: "r6", pattern: "src/legacy_core/hotfix.cpp", zone: "workspace", source: "user" },
    ],
  };

  it("resolves workspace, readonly, scratch, and hidden inside the same src/ folder", () => {
    const resolver = new ZoneResolver(policy, undefined, { caseInsensitive: true });

    expect(resolver.resolve("src/a.cpp").zone).toBe("workspace");
    expect(resolver.resolve("src\\a.cpp").zone).toBe("workspace");
    expect(resolver.resolve("src/B.H").zone).toBe("readonly");
    expect(resolver.resolve("src/a.obj").zone).toBe("scratch");
    expect(resolver.resolve("src/.env").zone).toBe("hidden");
    expect(resolver.resolve("src/.env.local").zone).toBe("hidden");
    expect(resolver.resolve("src/legacy_core/engine.cpp").zone).toBe("readonly");
    expect(resolver.resolve("src/legacy_core/hotfix.cpp").zone).toBe("workspace");
    expect(resolver.resolve("unmatched/readme.txt").zone).toBe("readonly");

    expect(resolver.isCommitEligible("src/a.cpp")).toBe(true);
    expect(resolver.isCommitEligible("src/b.h")).toBe(false);
    expect(resolver.isCommitEligible("src/a.obj")).toBe(false);
    expect(resolver.isSnapshotTracked("src/b.h")).toBe(true);
    expect(resolver.isSnapshotTracked("src/a.obj")).toBe(false);
    expect(resolver.isReadable("src/.env")).toBe(false);
  });

  it("prioritizes branch overrides over baseline rules", () => {
    const resolver = new ZoneResolver(policy, [
      { id: "br1", pattern: "src/**", zone: "readonly", source: "branch_override" },
      { id: "br2", pattern: "src/feature/**", zone: "workspace", source: "branch_override" },
    ]);

    expect(resolver.resolve("src/a.cpp").zone).toBe("readonly");
    expect(resolver.resolve("src/feature/new.cpp").zone).toBe("workspace");
  });

  it("rejects path traversal and absolute paths", () => {
    const resolver = new ZoneResolver(policy);
    expect(() => resolver.resolve("../outside.txt")).toThrow(PathEscapeError);
    expect(() => resolver.resolve("C:\\Windows\\system.ini")).toThrow(PathEscapeError);
  });
});

describe("prescanCppRepo & AI zone scan", () => {
  it("prescans sample-cpp-cmake and detects third_party, include/abi, src, tests", () => {
    const prescan = prescanCppRepo(fixtureDir);
    expect(prescan.hasCMakeLists).toBe(true);
    expect(prescan.hasCMakePresets).toBe(true);

    const patterns = prescan.candidateRules.map((r) => r.pattern);
    expect(patterns).toContain("third_party/**");
    expect(patterns).toContain("src/**");
    expect(patterns).toContain("tests/**");
    expect(patterns).toContain("include/abi/**");
  });

  it("parses fenced AI JSON output and keeps system hidden/scratch rules", async () => {
    const prescan = prescanCppRepo(fixtureDir);
    const proposal = await runAiZoneScan(prescan, async () => {
      return [
        "```json",
        JSON.stringify({
          summary: "C++ 计算器项目推荐分区",
          defaultZone: "readonly",
          rules: [
            { pattern: "src/**", zone: "workspace", reason: "核心源码" },
            { pattern: "third_party/**", zone: "readonly", reason: "第三方头文件" },
            { pattern: "include/abi/version.h", zone: "readonly", reason: "ABI 版本头文件" },
          ],
          cmakePresets: {
            configureCommand: "cmake -S . -B build",
          },
        }),
        "```",
      ].join("\n");
    });

    expect(proposal.usedAi).toBe(true);
    expect(proposal.rules.some((r) => r.pattern === "include/abi/version.h" && r.zone === "readonly")).toBe(true);
    expect(proposal.rules.some((r) => r.pattern === "**/.env*" && r.zone === "hidden")).toBe(true);

    const bad = parseZoneScanProposal("not valid json", prescan);
    expect(bad.warning).toBeTruthy();
    expect(bad.rules.length).toBeGreaterThan(0);
  });
});
