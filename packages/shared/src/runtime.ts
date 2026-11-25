import type {
  FileChangeStat,
  FileDiffEntry,
  FileTreeEntry,
  HygieneWarning,
  ReadonlyViolation,
} from "./session.js";
import type { RepoPrescanResult, ZonePolicy, ZoneRule } from "./zone.js";

export interface ShellExecRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  useMsvcEnv?: boolean;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface PostExecAudit {
  preTreeHash: string;
  postTreeHash: string;
  readonlyViolations: ReadonlyViolation[];
  hygieneWarnings: HygieneWarning[];
}

export interface ShellExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spillLogPath?: string;
  audit: PostExecAudit;
}

export interface ScratchArtifact {
  name: string;
  kind: "artifact" | "log" | "temp";
  sizeBytes: number;
  updatedAt: number;
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface ReadFileResult {
  path: string;
  content: string;
  blobHash: string;
  totalLines: number;
  startLine: number;
  endLine: number;
}

export interface WriteOrEditResult {
  path: string;
  blobHash: string;
}

export interface RuntimeDriver {
  readonly driverType: "local-windows" | "hyperv-windows" | "wsl-docker" | "remote-ssh";
  readonly rootPath: string;
  readonly scratchDir: string;

  inspectRepo(): Promise<RepoPrescanResult>;
  listTree(policy: ZonePolicy, branchOverrides?: ZoneRule[], includeHidden?: boolean): Promise<FileTreeEntry[]>;
  listFlatFiles(policy: ZonePolicy, branchOverrides?: ZoneRule[], prefix?: string): Promise<string[]>;
  grepFiles(
    pattern: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
    subpath?: string,
  ): Promise<GrepMatch[]>;

  readFile(
    relPath: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
    range?: { startLine?: number; endLine?: number },
  ): Promise<ReadFileResult>;
  writeFile(
    relPath: string,
    content: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<WriteOrEditResult>;
  editFile(
    relPath: string,
    oldText: string,
    newText: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<WriteOrEditResult>;
  deleteFile(relPath: string, policy: ZonePolicy, branchOverrides?: ZoneRule[]): Promise<void>;
  readBlobHash(relPath: string): Promise<string | null>;

  writeScratchArtifact(name: string, content: string): Promise<ScratchArtifact>;
  readScratchArtifact(name: string): Promise<{ name: string; content: string }>;
  listScratchArtifacts(): Promise<ScratchArtifact[]>;
  promoteArtifact(
    artifactName: string,
    targetRelPath: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<WriteOrEditResult>;

  execShell(
    req: ShellExecRequest,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<ShellExecResult>;

  snapshotCapture(policy: ZonePolicy, branchOverrides?: ZoneRule[]): Promise<string>;
  snapshotFiles(fromTree: string, toTree: string): Promise<FileChangeStat[]>;
  snapshotDiff(fromTree: string, toTree: string, paths?: string[]): Promise<FileDiffEntry[]>;
  snapshotRestore(targetTree: string, policy: ZonePolicy, branchOverrides?: ZoneRule[]): Promise<void>;
  auditWorkspaceChanges(
    preTreeHash: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<PostExecAudit>;
  hygieneCheck(
    preTree: string,
    postTree: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<HygieneWarning[]>;
  getRealGitHead(): Promise<string | null>;

  moveWorkspaceFileToScratch(relPath: string): Promise<ScratchArtifact>;
  promoteToRealGit(
    commitMessage: string,
    policy: ZonePolicy,
    branchOverrides?: ZoneRule[],
  ): Promise<{ commitHash: string; committedPaths: string[] }>;
}
