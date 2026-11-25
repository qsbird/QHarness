import type { FileDiffEntry } from "./session.js";
import type { ResultSelection, TurnAnchor } from "./workbench-turns.js";

export type OperationKind = "merge" | "undo" | "edit_proposal" | "adopt_candidate" | "apply_to_project";
export interface OperationInput {
  kind: Exclude<OperationKind, "edit_proposal">;
  sourceNodeId: string;
  targetNodeId?: string;
  decisionNodeId?: string;
  includeCode?: boolean;
  requestId?: string;
  expectedSessionRevision?: number;
}
export interface OperationPreview {
  operationId: string;
  sessionId: string;
  kind: OperationKind;
  sourceNodeId: string;
  targetNodeId: string;
  decisionNodeId?: string;
  includeCode: boolean;
  baseTree: string;
  targetTree: string;
  sourceTree: string;
  resultTree: string;
  expectedHead: string;
  expectedRevision: number;
  diffs: FileDiffEntry[];
  conflicts: string[];
  conflictDetails: {
    path: string;
    baseBlob: string | null;
    targetBlob: string | null;
    sourceBlob: string | null;
  }[];
  conclusion: string;
  selection?: ResultSelection;
  anchor?: TurnAnchor;
  checks?: import("./multi-agent.js").CandidateCheck[];
  status: "preview" | "applying" | "applied" | "discarded" | "conflict";
  nodeId?: string;
  createdAt: number;
}
