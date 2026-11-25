import { describe, expect, it } from "vitest";
import type { DevCandidateSummary, ReviewVerdict } from "@qharness/shared";
import {
  evaluateReviewConsensus,
  extractJsonObject,
  parseRequirementProposal,
  parseReviewVerdict,
  synthesizeConsensusSpec,
} from "../src/index.js";

describe("Multi-Agent Consensus Engine", () => {
  it("extracts JSON from fenced markdown or falls back safely on malformed text", () => {
    const rawFenced = [
      "Thinking complete.",
      "```json",
      '{"summary":"Add multiply/divide","goals":["mul","div"],"vote":"proceed","confidence":0.92}',
      "```",
    ].join("\n");

    const parsedJson = extractJsonObject(rawFenced);
    expect(parsedJson?.summary).toBe("Add multiply/divide");

    const proposal = parseRequirementProposal(
      { id: "a1", name: "分析师A", weight: 1.5 },
      rawFenced,
    );
    expect(proposal.vote).toBe("proceed");
    expect(proposal.confidence).toBe(0.92);
    expect(proposal.goals).toEqual(["mul", "div"]);

    const malformed = parseReviewVerdict(
      { id: "r1", name: "审查官", weight: 1.0 },
      "cand-1",
      "Not valid JSON at all.",
    );
    expect(malformed.verdict).toBe("request_changes");
    expect(malformed.score).toBe(50);
  });

  it("synthesizes weighted ConsensusSpec deterministically and with arbiter", async () => {
    const proposals = [
      parseRequirementProposal(
        { id: "a1", name: "架构师", weight: 1.0 },
        JSON.stringify({
          summary: "Refactor calculator",
          goals: ["Add mul", "Add div"],
          acceptanceCriteria: ["ctest passes"],
          targetFiles: ["src/calculator.cpp"],
          risks: ["Divide by zero"],
          vote: "proceed",
          confidence: 0.9,
        }),
      ),
      parseRequirementProposal(
        { id: "a2", name: "安全分析师", weight: 1.5 },
        JSON.stringify({
          summary: "Check zero guard",
          goals: ["Add div"],
          acceptanceCriteria: ["Zero check test"],
          targetFiles: ["tests/test_calculator.cpp"],
          risks: ["Overflow"],
          vote: "clarify",
          confidence: 0.8,
        }),
      ),
    ];

    const spec = await synthesizeConsensusSpec(proposals, async () =>
      JSON.stringify({
        summary: "Arbiter merged spec",
        agreedGoals: ["Add mul", "Add div with zero check"],
        acceptanceCriteria: ["ctest passes", "Zero check test"],
        targetFiles: ["src/calculator.cpp", "tests/test_calculator.cpp"],
        divergences: ["Clarify divide-by-zero return policy"],
        risks: ["Divide by zero", "Overflow"],
      }),
    );

    expect(spec.summary).toBe("Arbiter merged spec");
    expect(spec.proceedWeight).toBe(1.0);
    expect(spec.clarifyWeight).toBe(1.5);
    expect(spec.totalWeight).toBe(2.5);
    expect(spec.targetFiles).toEqual(["src/calculator.cpp", "tests/test_calculator.cpp"]);
  });

  it("evaluates weighted/majority/unanimous quorums, blocker veto, and near-tie escalation", () => {
    const candA: DevCandidateSummary = {
      agentId: "dev1",
      agentName: "Dev A",
      nodeId: "node-a",
      branchName: "main/cand-1",
      status: "completed",
      summary: "A",
      changedFilesCount: 1,
      additions: 10,
      deletions: 2,
      readonlyViolations: 0,
      hygieneWarnings: 0,
      fixRound: 0,
    };
    const candB: DevCandidateSummary = {
      ...candA,
      agentId: "dev2",
      agentName: "Dev B",
      nodeId: "node-b",
      branchName: "main/cand-2",
    };

    const verdicts: ReviewVerdict[] = [
      {
        agentId: "r1",
        agentName: "R1",
        weight: 1.0,
        candidateNodeId: "node-a",
        verdict: "approve",
        score: 85,
        summary: "ok",
        findings: [],
        rawOutput: "",
      },
      {
        agentId: "r2",
        agentName: "R2",
        weight: 1.5,
        candidateNodeId: "node-a",
        verdict: "request_changes",
        score: 60,
        summary: "blocker bug",
        findings: [{ severity: "blocker", message: "null deref" }],
        rawOutput: "",
      },
      {
        agentId: "r1",
        agentName: "R1",
        weight: 1.0,
        candidateNodeId: "node-b",
        verdict: "approve",
        score: 92,
        summary: "clean",
        findings: [],
        rawOutput: "",
      },
      {
        agentId: "r2",
        agentName: "R2",
        weight: 1.5,
        candidateNodeId: "node-b",
        verdict: "approve",
        score: 90,
        summary: "solid",
        findings: [],
        rawOutput: "",
      },
    ];

    const resWeighted = evaluateReviewConsensus([candA, candB], verdicts, "weighted");
    expect(resWeighted.outcome).toBe("approved");
    expect(resWeighted.winningCandidateNodeId).toBe("node-b");

    // Blocker veto even if majority approved
    const blockerOnly = evaluateReviewConsensus(
      [candA],
      [
        { ...verdicts[0]!, weight: 2.0 },
        { ...verdicts[1]!, weight: 0.5 },
      ],
      "weighted",
    );
    expect(blockerOnly.outcome).toBe("changes_requested");
    expect(blockerOnly.tallies[0]!.passedQuorum).toBe(false);

    // Unanimous vs Majority
    const splitVerdicts: ReviewVerdict[] = [
      { ...verdicts[0]!, candidateNodeId: "node-b", verdict: "approve", score: 90 },
      { ...verdicts[1]!, candidateNodeId: "node-b", verdict: "approve", score: 90, findings: [] },
      {
        agentId: "r3",
        agentName: "R3",
        weight: 1.0,
        candidateNodeId: "node-b",
        verdict: "reject",
        score: 40,
        summary: "disagree",
        findings: [],
        rawOutput: "",
      },
    ];
    expect(evaluateReviewConsensus([candB], splitVerdicts, "majority").outcome).toBe("approved");
    expect(evaluateReviewConsensus([candB], splitVerdicts, "unanimous").outcome).toBe("rejected");

    // Near-tie escalation to human decision
    const tieVerdicts: ReviewVerdict[] = [
      { ...verdicts[2]!, score: 90 },
      { ...verdicts[3]!, candidateNodeId: "node-a", verdict: "approve", score: 89.5 },
    ];
    const tieEval = evaluateReviewConsensus([candA, candB], tieVerdicts, "weighted");
    expect(tieEval.outcome).toBe("needs_human");
  });
});
