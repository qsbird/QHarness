import type { CodexReasoningEffort, CollectiveDecisionRecord, MultiAgentStage } from "./multi-agent.js";
import type {
  ContextManifest,
  HygieneWarning,
  ReadonlyViolation,
  TurnNode,
} from "./session.js";
import type { ZonePolicy, ZoneRule } from "./zone.js";

export interface DeepSeekSettings {
  apiKey: string;
  hasApiKey?: boolean;
  baseUrl: string;
  modelId: string;
  thinkingEnabled: boolean;
  /** 0 or undefined = unlimited; positive integer = max LLM loop steps per turn */
  maxSteps?: number;
}

export interface ProjectRecord {
  id: string;
  name: string;
  rootPath: string;
  driverType: "local-windows";
  zonePolicy: ZonePolicy;
  activeSessionId: string | null;
  createdAt: number;
}

export interface SessionRecord {
  /** Unset before the first selection, null for the global model. */
  preferredAgentId?: string | null;
  revision?: number;
  workflow?: import("./workflow.js").TaskWorkflow;
  id: string;
  projectId: string;
  title: string;
  activeNodeId: string | null;
  activeBranchName: string;
  createdAt: number;
}

export interface CreateProjectInput {
  name?: string;
  rootPath: string;
}

export interface RunTurnInput {
  references?: import("./workbench-turns.js").TurnReference[];
  /** Ordinary chat may inspect project files while all write and shell tools are disabled. */
  readOnly?: boolean;
  revisesProposalId?: string;
  mode?: import("./workbench-turns.js").WorkbenchTurnMode;
  anchor?: import("./workbench-turns.js").TurnAnchor;
  reviewNodeId?: string;
  discussion?: { agentAId: string; agentBId: string };
  expectedChoiceRevisions?: Record<string,number>;
  choiceOverrides?: Record<string, import("./workbench-turns.js").DiscussionChoice>;
  parentId: string | null;
  prompt: string;
  contextManifest?: ContextManifest;
  branchName?: string;
  zoneOverride?: ZoneRule[];
  agentId?: string | null;
  reasoningEffort?: CodexReasoningEffort;
}

export interface CheckoutInput {
  targetNodeId: string;
}

export interface ForkInput {
  sourceNodeId: string;
  branchName: string;
}

export interface HygieneActionInput {
  nodeId: string;
  path: string;
  action: "move_to_scratch" | "add_scratch_rule" | "keep";
}

export interface PromoteCommitInput {
  nodeId: string;
  commitMessage: string;
}

export type TurnActivity = { nodeId: string } & (
  | { type: "step_started"; step: number; maxSteps: number }
  | { type: "tool_start"; toolName: string }
  | { type: "tool_end"; toolName: string; isError: boolean }
);

export type WsServerEvent =
  | {type:"workspace_updated";sessionId:string;reason:string}
  | { type: "discussion_updated"; sessionId: string; nodeId: string; phase: import("./workbench-turns.js").DiscussionPhase }
  | { type: "turn_started"; sessionId: string; node: TurnNode }
  | { type: "step_started"; sessionId: string; nodeId: string; step: number; maxSteps: number }
  | { type: "thinking_delta"; sessionId: string; nodeId: string; delta: string }
  | { type: "assistant_delta"; sessionId: string; nodeId: string; delta: string }
  | {
      type: "tool_start";
      sessionId: string;
      nodeId: string;
      toolCallId: string;
      toolName: string;
      args: unknown;
    }
  | {
      type: "tool_end";
      sessionId: string;
      nodeId: string;
      toolCallId: string;
      toolName: string;
      isError: boolean;
      resultPreview: string;
      readonlyViolations?: ReadonlyViolation[];
      hygieneWarnings?: HygieneWarning[];
    }
  | {
      type: "readonly_violation";
      sessionId: string;
      nodeId: string;
      violations: ReadonlyViolation[];
    }
  | {
      type: "hygiene_warning";
      sessionId: string;
      nodeId: string;
      warnings: HygieneWarning[];
    }
  | { type: "turn_completed"; sessionId: string; node: TurnNode }
  | { type: "tree_updated"; sessionId: string; activeNodeId: string | null; nodes: TurnNode[] }
  | {
      type: "multi_agent_progress";
      sessionId: string;
      runId: string;
      stage: MultiAgentStage | "decision";
      phaseStatus:
        | "started"
        | "agent_started"
        | "agent_delta"
        | "agent_completed"
        | "agent_failed"
        | "stage_completed"
        | "run_completed";
      agentId?: string;
      agentName?: string;
      nodeId?: string;
      delta?: string;
      message?: string;
      outcome?: CollectiveDecisionRecord["outcome"];
    };
