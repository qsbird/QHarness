import type { CollectiveDecisionRecord } from "./multi-agent.js";
import type { ZoneRule } from "./zone.js";

export type ContextInheritMode = "full" | "compact" | "diff_only" | "omit";

export interface ContextNodeSelection {
  nodeId: string;
  mode: ContextInheritMode;
}

export interface ContextManifest {
  turn?: import("./workbench-turns.js").WorkbenchTurnMetadata;
  inheritedNodes: ContextNodeSelection[];
  /** Relative artifact filenames inside external scratch/artifacts */
  pinnedArtifacts: string[];
  /** Optional explicit workspace/readonly files to inject into Zone 2 */
  injectedFiles: Array<{ path: string; blobHash?: string }>;
}

export interface TurnCapsule {
  operation?: {id: string; kind: import("./operations.js").OperationKind; sourceNodeId: string; includeCode: boolean; selection?: import("./workbench-turns.js").ResultSelection};
  summary: string;
  decisions: string[];
  touchedFiles: string[];
  estimatedTokens: number;
}

export interface FileChangeStat {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
}

export interface FileDiffEntry extends FileChangeStat {
  binary: boolean;
  patch: string;
}

export interface ReadonlyViolation {
  path: string;
  action: "restored";
  detail: string;
}

export interface HygieneWarning {
  path: string;
  reason: string;
  suggestedAction: "move_to_scratch" | "add_scratch_rule" | "keep";
}

export interface TurnCodeState {
  realHeadCommit: string | null;
  preTreeHash: string;
  postTreeHash: string;
  changedFiles: FileChangeStat[];
  readonlyViolations: ReadonlyViolation[];
  hygieneWarnings: HygieneWarning[];
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export type TurnKind =
  | "agent_turn"
  | "human_edit"
  | "checkpoint"
  | "consensus_spec"
  | "agent_candidate"
  | "consensus_decision";
export type TurnStatus = "running" | "completed" | "failed" | "aborted";

export interface TurnNode {
  stageAtStart?: string;
  id: string;
  sessionId: string;
  parentId: string | null;
  secondaryParentIds?: string[];
  branchName: string;
  kind: TurnKind;
  status: TurnStatus;
  agentName?: string;
  userPrompt: string;
  contextManifest: ContextManifest;
  zoneOverride?: ZoneRule[];
  capsule?: TurnCapsule;
  codeState?: TurnCodeState;
  usage?: TurnUsage;
  multiAgent?: CollectiveDecisionRecord;
  errorMessage?: string;
  createdAt: number;
  completedAt?: number;
}

export interface TurnMessageRecord {
  id: string;
  nodeId: string;
  seq: number;
  role: "user" | "assistant" | "toolResult" | "system";
  payload: unknown;
  /** Recorded read_file path -> blobHash for staleness detection */
  fileHashes?: Record<string, string>;
  createdAt: number;
}

export interface ContextPreviewBlock {
  zone: "zone0_static" | "zone1_ancestor" | "zone2_live_files" | "zone3_prompt";
  label: string;
  nodeId?: string;
  mode?: ContextInheritMode;
  estimatedTokens: number;
  staleFiles?: string[];
}

export interface ContextPreview {
  totalEstimatedTokens: number;
  staticPrefixHash: string;
  staleFiles: string[];
  blocks: ContextPreviewBlock[];
}

export interface FileTreeEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  zone: "readonly" | "workspace" | "scratch" | "hidden";
  reason: string;
  matchedPattern?: string;
  children?: FileTreeEntry[];
}
