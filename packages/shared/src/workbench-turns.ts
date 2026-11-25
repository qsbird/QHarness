export type WorkbenchTurnMode = "agent" | "review" | "edit_proposal" | "discuss";
export type DiscussionSlot = "A" | "B";
export type DiscussionChoice = DiscussionSlot | "A+B" | null;
export type DiscussionPhase = "draft" | "cross" | "ready" | "failed" | "stopped" | "unknown";
export interface TurnAnchor {
  originNodeId: string;
  path: string;
  side: "old" | "new";
  blobHash: string;
  startLine: number;
  endLine: number;
}
export interface ResultSelection {
  originNodeId: string;
  choiceRevision: number;
  choice: DiscussionChoice;
  resultRefs: string[];
}
export interface WorkbenchTurnMetadata {
  mode: WorkbenchTurnMode;
  readOnly: boolean;
  inputId: string;
  anchor?: TurnAnchor;
  reviewNodeId?: string;
  resultRefs: ResultSelection[];
  operationId?: string;
  revisesProposalId?: string;
  findings?: { anchor: TurnAnchor; reason: string }[];
  reviewSummary?: string;
}
export interface Participant {
  agentId: string;
  name: string;
  provider: string;
  modelId: string;
  configurationHash: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}
export interface DiscussionAttempt {
  phase: "draft" | "cross";
  slot: DiscussionSlot;
  attempt: number;
  status: "running" | "completed" | "failed" | "stopped" | "unknown";
  error?: string;
}
export interface DiscussionView {
  nodeId: string;
  inputId: string;
  phase: DiscussionPhase;
  participants: Record<DiscussionSlot, Participant>;
  attempts: DiscussionAttempt[];
  drafts?: Record<DiscussionSlot, string>;
  finals?: Record<DiscussionSlot, string>;
  choice: DiscussionChoice;
  choiceRevision: number;
}
