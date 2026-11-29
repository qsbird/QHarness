import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ZonePolicy } from "@qharness/shared";
import { getDefaultQHarnessDataDir, LocalWindowsRuntime, ZoneAccessError } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(__dirname, "../../../fixtures/sample-cpp-cmake");

it.skipIf(process.platform !== "win32")("uses checkout data when Codex redirects local app data", () => {
  const local = path.join(path.parse(__dirname).root, "local-app-data");
  vi.stubEnv("QHARNESS_DATA_DIR", undefined);
  try {
    vi.stubEnv("LOCALAPPDATA", local);
    expect(getDefaultQHarnessDataDir()).toBe(path.join(local, "QHarness", "data"));
    vi.stubEnv("LOCALAPPDATA", path.join(local, "AC", "#!sandbox.{01234567-89ab-cdef-0123-456789abcdef}"));
    expect(getDefaultQHarnessDataDir()).toBe(path.resolve(__dirname, "../../../.qharness-data"));
    const override = path.join(local, "explicit-data");
    vi.stubEnv("QHARNESS_DATA_DIR", override);
    expect(getDefaultQHarnessDataDir()).toBe(override);
  } finally {
    vi.unstubAllEnvs();
  }
});

const TEST_POLICY: ZonePolicy = {
  version: 1,
  defaultZone: "readonly",
  rules: [
    { id: "r-third-party", pattern: "third_party/**", zone: "readonly", source: "user" },
    { id: "r-abi", pattern: "include/abi/version.h", zone: "readonly", source: "user" },
    { id: "r-src", pattern: "src/**", zone: "workspace", source: "user" },
    { id: "r-tests", pattern: "tests/**", zone: "workspace", source: "user" },
    { id: "r-cmake", pattern: "CMakeLists.txt", zone: "workspace", source: "user" },
    { id: "r-obj", pattern: "**/*.obj", zone: "scratch", category: "build", source: "system" },
    { id: "r-log", pattern: "**/*.log", zone: "scratch", category: "log", source: "system" },
    { id: "r-env", pattern: "**/.env*", zone: "hidden", source: "system" },
  ],
};

describe("LocalWindowsRuntime + ShadowGitEngine + C++/MSVC", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const dir of tempRoots) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempRoots.length = 0;
  });

  function makeTempHarnessProject(): { repoDir: string; dataDir: string; runtime: LocalWindowsRuntime } {
    const base = mkdtempSync(path.join(os.tmpdir(), "qharness-rt-"));
    tempRoots.push(base);
    const repoDir = path.join(base, "repo");
    const dataDir = path.join(base, "data");
    cpSync(fixtureDir, repoDir, { recursive: true });
    const runtime = new LocalWindowsRuntime(repoDir, { dataDir });
    return { repoDir, dataDir, runtime };
  }

  it("enforces zone permissions in FS tools and captures/restores snapshots while preserving unchanged mtime", async () => {
    const { repoDir, runtime } = makeTempHarnessProject();

    await expect(
      runtime.writeFile("third_party/mini_math/math_const.h", "tamper", TEST_POLICY),
    ).rejects.toThrow(ZoneAccessError);
    await expect(
      runtime.writeFile("include/abi/version.h", "tamper", TEST_POLICY),
    ).rejects.toThrow(ZoneAccessError);

    // Scratch & hidden are excluded from Shadow Git snapshots
    writeFileSync(path.join(repoDir, "src", "temp.obj"), "binary-obj");
    writeFileSync(path.join(repoDir, "src", ".env"), "SECRET=123");
    await expect(runtime.readFile("src/.env", TEST_POLICY)).rejects.toThrow(ZoneAccessError);

    const tree1 = await runtime.snapshotCapture(TEST_POLICY);

    // Record mtime of unchanged headers before modifying calculator.cpp
    const headerPath = path.join(repoDir, "src", "calculator.h");
    const readonlyPath = path.join(repoDir, "third_party", "mini_math", "math_const.h");
    const headerMtimeBefore = statSync(headerPath).mtimeMs;
    const readonlyMtimeBefore = statSync(readonlyPath).mtimeMs;

    await new Promise((r) => setTimeout(r, 30));
    await runtime.editFile(
      "src/calculator.cpp",
      "return a + b;",
      "return a + b; // modified in turn 1",
      TEST_POLICY,
    );
    const tree2 = await runtime.snapshotCapture(TEST_POLICY);

    const diff = await runtime.snapshotDiff(tree1, tree2);
    expect(diff.map((d) => d.path)).toEqual(["src/calculator.cpp"]);

    // Restore back to tree1: only calculator.cpp should be touched, headers keep exact mtime!
    await runtime.snapshotRestore(tree1, TEST_POLICY);
    expect(readFileSync(path.join(repoDir, "src", "calculator.cpp"), "utf8")).not.toContain(
      "modified in turn 1",
    );
    expect(statSync(headerPath).mtimeMs).toBe(headerMtimeBefore);
    expect(statSync(readonlyPath).mtimeMs).toBe(readonlyMtimeBefore);
    // Scratch & hidden files were NOT deleted by selective restore
    expect(existsSync(path.join(repoDir, "src", "temp.obj"))).toBe(true);
    expect(existsSync(path.join(repoDir, "src", ".env"))).toBe(true);
  });

  it("auto-restores readonly files tampered by shell commands and flags workspace hygiene warnings", async () => {
    const { repoDir, runtime } = makeTempHarnessProject();
    const readonlyFile = path.join(repoDir, "third_party", "mini_math", "math_const.h");
    const originalContent = readFileSync(readonlyFile, "utf8");

    const shellRes = await runtime.execShell(
      {
        command:
          "Set-Content -Path 'third_party/mini_math/math_const.h' -Value '// HACKED'; Set-Content -Path 'src/AI_DESIGN_NOTES.md' -Value '# Draft'",
      },
      TEST_POLICY,
    );

    expect(shellRes.exitCode).toBe(0);
    expect(shellRes.audit.readonlyViolations).toHaveLength(1);
    expect(shellRes.audit.readonlyViolations[0]?.path).toBe("third_party/mini_math/math_const.h");
    // File on disk is automatically restored to pre-exec content!
    expect(readFileSync(readonlyFile, "utf8")).toBe(originalContent);

    // Stray design markdown in workspace triggers Hygiene Warning
    expect(shellRes.audit.hygieneWarnings).toHaveLength(1);
    expect(shellRes.audit.hygieneWarnings[0]?.path).toBe("src/AI_DESIGN_NOTES.md");

    // Moving workspace file to scratch moves it out cleanly
    const moved = await runtime.moveWorkspaceFileToScratch("src/AI_DESIGN_NOTES.md");
    expect(moved.name).toBe("src/AI_DESIGN_NOTES.md");
    expect(existsSync(path.join(repoDir, "src", "AI_DESIGN_NOTES.md"))).toBe(false);
  });

  it("compiles and runs CTest on sample-cpp-cmake using real MSVC + CMake with zero workspace build residue", async () => {
    const { repoDir, runtime } = makeTempHarnessProject();
    const treeBefore = await runtime.snapshotCapture(TEST_POLICY);

    const buildRes = await runtime.execShell(
      {
        command: [
          'cmake -S . -B "$env:QHARNESS_SCRATCH_BUILD" -G "Visual Studio 17 2022" -A x64',
          'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
          'cmake --build "$env:QHARNESS_SCRATCH_BUILD" --config Debug',
          'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
          'ctest --test-dir "$env:QHARNESS_SCRATCH_BUILD" -C Debug --output-on-failure --verbose',
          'exit $LASTEXITCODE',
        ].join("; "),
        useMsvcEnv: true,
        timeoutMs: 120_000,
      },
      TEST_POLICY,
    );

    expect(buildRes.exitCode).toBe(0);
    expect(buildRes.stdout + buildRes.stderr).toContain("100% tests passed");
    expect(buildRes.stdout + buildRes.stderr).toContain("All calculator tests passed");

    // Zero build residue inside repoDir!
    const treeAfter = await runtime.snapshotCapture(TEST_POLICY);
    expect(treeAfter).toBe(treeBefore);
    expect(existsSync(path.join(repoDir, "build"))).toBe(false);
    expect(existsSync(path.join(repoDir, "out"))).toBe(false);
    expect(existsSync(path.join(runtime.scratchBuildDir, "Debug", "test_calculator.exe"))).toBe(true);
  });
});
