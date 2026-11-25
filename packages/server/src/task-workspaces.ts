import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getDefaultQHarnessDataDir, LocalWindowsRuntime } from "@qharness/runtime-daemon";
import type { ProjectRecord, SessionRecord, ZoneRule } from "@qharness/shared";

/** Worktrees share immutable objects with the legacy project shadow, never its index. */
export class TaskWorkspaces {
  private readonly opened = new Map<string, Promise<LocalWindowsRuntime>>();

  constructor(private readonly dataDir = getDefaultQHarnessDataDir()) {}

  private directory(sessionId: string, key?: string) {
    const short = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 20);
    const taskDir = path.join(this.dataDir, "tasks", short(sessionId));
    return key ? path.join(taskDir, "runs", short(key)) : taskDir;
  }

  private runtime(directory: string, source: LocalWindowsRuntime) {
    const root = path.join(directory, "src");
    mkdirSync(root, { recursive: true });
    return new LocalWindowsRuntime(root, {
      dataDir: this.dataDir,
      workspaceDir: directory,
      sourceRoot: source.realRootPath,
      sharedShadowGitDir: path.join(source.projectDataDir, "shadow.git"),
    });
  }

  async open(
    project: ProjectRecord,
    session: SessionRecord,
    source: LocalWindowsRuntime,
    tree: string | null,
    overrides?: ZoneRule[],
    historicalArtifacts?: () => Set<string>,
  ) {
    const existing = this.opened.get(session.id);
    if (existing) return existing;
    const work = (async () => {
      const dir = this.directory(session.id),
        marker = path.join(dir, "ready");
      const ready = existsSync(marker) && existsSync(path.join(dir, "src"));
      const runtime = this.runtime(dir, source);
      if (!ready) {
        if (session.activeNodeId && !tree) throw new Error("任务快照缺失，请显式选择新的工程基线。");
        const baseline = tree ?? (await source.snapshotCapture(project.zonePolicy));
        await source.shadowGit.ensureInitialized();
        await runtime.snapshotRestore(baseline, project.zonePolicy, overrides);
        const wanted = historicalArtifacts?.();
        if (wanted?.size) {
          const existing = await source.listScratchArtifacts();
          for (const artifact of existing) {
            if (!wanted.delete(artifact.name)) continue;
            const { content } = await source.readScratchArtifact(artifact.name);
            await runtime.writeScratchArtifact(artifact.name, content);
          }
        }
        writeFileSync(marker, baseline);
      }
      return runtime;
    })();
    this.opened.set(session.id, work);
    try {
      return await work;
    } catch (error) {
      this.opened.delete(session.id);
      throw error;
    }
  }

  async isolate(
    sessionId: string,
    key: string,
    tree: string,
    project: ProjectRecord,
    source: LocalWindowsRuntime,
    overrides?: ZoneRule[],
  ) {
    const runtime = this.runtime(this.directory(sessionId, key), source);
    await runtime.snapshotRestore(tree, project.zonePolicy, overrides);
    return runtime;
  }
}
