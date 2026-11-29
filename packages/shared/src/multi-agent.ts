import type { ContextManifest } from "./session.js";
import type { ZoneRule } from "./zone.js";

export type AgentProviderKind =
  | "deepseek"
  | "openai-compatible"
  | "openai"
  | "openai-codex"
  | "anthropic"
  | "google"
  | "agy-acp";

export const CODEX_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORTS)[number];

export function isCodexReasoningEffort(value: unknown): value is CodexReasoningEffort {
  return CODEX_REASONING_EFFORTS.some(effort => effort === value);
}

export type AgentRole = "analyst" | "developer" | "reviewer" | "arbiter";

export type ConsensusQuorumMode = "weighted" | "majority" | "unanimous";

export type MultiAgentStage = "requirements" | "development" | "review";

export interface AgentProfile {
  lastTest?: ModelConnectionTest;
  id: string;
  name: string;
  enabled: boolean;
  provider: AgentProviderKind;
  apiKey: string;
  hasApiKey?: boolean;
  baseUrl: string;
  modelId: string;
  cliCommand?: string;
  cliArgs?: string[];
  thinkingEnabled: boolean;
  reasoningEffort?: CodexReasoningEffort;
  maxSteps?: number;
  roles: AgentRole[];
  weight: number;
  systemPromptSuffix?: string;
  createdAt: number;
}

export interface ModelConnectionTest {
  startedAt: number;
  testedAt: number;
  elapsedMs: number;
  ok: boolean;
  detail: string;
}

export type OAuthProviderId = "openai-codex";

export interface OAuthLoginProgress {
  loginId: string;
  method: "browser" | "device_code";
  status: "starting" | "waiting_auth" | "completed" | "failed" | "cancelled";
  authUrl?: string;
  userCode?: string;
  verificationUri?: string;
  instructions?: string;
  needsManualCode?: boolean;
  error?: string;
}

export interface OAuthProviderStatus {
  providerId: OAuthProviderId;
  connected: boolean;
  accountId?: string;
  expiresAt?: number;
  activeLogin?: OAuthLoginProgress;
}

export interface CliToolAvailability {
  name: "agy" | "codex" | "gemini";
  installed: boolean;
  resolvedPath?: string;
}

export interface CodexModelOption {
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  reasoningEfforts?: CodexReasoningEffort[];
  description?: string;
  source: "live" | "catalog" | "legacy";
}

export interface CodexModelListResponse {
  models: CodexModelOption[];
  legacyModels: CodexModelOption[];
  defaultModelId: string;
  source: "live" | "catalog";
  fetchedAt: number;
  warning?: string;
}

export type CreateAgentProfileInput = Omit<
  AgentProfile,
  "id" | "createdAt" | "hasApiKey" | "apiKey" | "roles" | "weight" | "lastTest"
> & {
  apiKey?: string;
  roles?: AgentRole[];
  weight?: number;
};

export type UpdateAgentProfileInput = Partial<Omit<CreateAgentProfileInput, "reasoningEffort">> & {
  clearApiKey?: boolean;
  reasoningEffort?: CodexReasoningEffort | null;
};

export interface RequirementProposal {
  agentId: string;
  agentName: string;
  weight: number;
  summary: string;
  goals: string[];
  acceptanceCriteria: string[];
  targetFiles: string[];
  risks: string[];
  edgeCases: string[];
  vote: "proceed" | "clarify" | "reject";
  confidence: number;
  rawOutput: string;
}

export interface ConsensusSpec {
  summary: string;
  agreedGoals: string[];
  acceptanceCriteria: string[];
  targetFiles: string[];
  divergences: string[];
  risks: string[];
  proceedWeight: number;
  clarifyWeight: number;
  rejectWeight: number;
  totalWeight: number;
  artifactName?: string;
}

export interface DevCandidateSummary {
  agentId: string;
  agentName: string;
  modelId?: string;
  provider?: AgentProviderKind;
  nodeId: string;
  branchName: string;
  status: "completed" | "failed" | "aborted";
  summary: string;
  changedFilesCount: number;
  additions: number;
  deletions: number;
  readonlyViolations: number;
  hygieneWarnings: number;
  fixRound: number;
  workspacePath?: string;
  baseTreeHash?: string;
  treeHash?: string;
  checks?: CandidateCheck[];
}

export interface CandidateCheck {
  name: string;
  command: string;
  treeHash: string;
  exitCode: number;
  validationError?: string;
  stdout: string;
  stderr: string;
  cwd: string;
  buildDir: string;
  tmpDir: string;
  startedAt:number;
  completedAt:number;
  logPath?: string;
}

export interface ReviewFinding {
  severity: "blocker" | "major" | "minor" | "suggestion";
  file?: string;
  line?: number;
  message: string;
  suggestedFix?: string;
}

export interface ReviewVerdict {
  agentId: string;
  agentName: string;
  modelId?: string;
  selfReview?: boolean;
  sameModel?: boolean;
  weight: number;
  candidateNodeId: string;
  verdict: "approve" | "request_changes" | "reject";
  score: number;
  summary: string;
  findings: ReviewFinding[];
  rawOutput: string;
}

export interface CandidateTally {
  candidateNodeId: string;
  agentName: string;
  approveWeight: number;
  requestChangesWeight: number;
  rejectWeight: number;
  totalWeight: number;
  approveCount: number;
  reviewerCount: number;
  approvalRatio: number;
  averageScore: number;
  blockerCount: number;
  passedQuorum: boolean;
  verdicts: ReviewVerdict[];
}

export interface CollectiveDecisionRecord {
  runId: string;
  stage: MultiAgentStage | "decision";
  quorumMode: ConsensusQuorumMode;
  outcome: "approved" | "changes_requested" | "rejected" | "needs_human" | "spec_ready";
  winningCandidateNodeId?: string;
  winningAgentName?: string;
  rationale: string;
  spec?: ConsensusSpec;
  proposals?: RequirementProposal[];
  continuation?: Pick<RunMultiAgentInput,"stages"|"developerAgentIds"|"reviewerAgentIds"|"arbiterAgentId"|"checks"|"maxFixLoops"|"quorumMode">;
  candidates?: DevCandidateSummary[];
  checkPlan?: Array<{name:string;command:string}>;
  adoptedChecks?: CandidateCheck[];
  baselineChecks?: CandidateCheck[];
  tallies?: CandidateTally[];
  fixRoundsUsed?: number;
  humanOverride?: {
    chosenCandidateNodeId?: string;
    decision: "approve" | "reject";
    note?: string;
    decidedAt: number;
  };
}

export interface RunMultiAgentInput {
  parentId: string | null;
  prompt: string;
  contextManifest?: ContextManifest;
  branchName?: string;
  zoneOverride?: ZoneRule[];
  stages: MultiAgentStage[];
  analystAgentIds?: string[];
  developerAgentIds?: string[];
  reviewerAgentIds?: string[];
  arbiterAgentId?: string;
  quorumMode?: ConsensusQuorumMode;
  maxFixLoops?: number;
  checks?: Array<{name:string;command:string}>;
  /** Explicit user clarification for a requirements-only stop. */
  clarification?: string;
  reviseCandidate?: {decisionNodeId:string;candidateId:string};
}

export interface ResolveDecisionInput {
  decisionNodeId: string;
  action: "adopt_candidate" | "approve_as_is" | "reject";
  candidateNodeId?: string;
  note?: string;
}
