import type {
  AgentProfile,
  CandidateTally,
  ConsensusQuorumMode,
  ConsensusSpec,
  DevCandidateSummary,
  RequirementProposal,
  ReviewFinding,
  ReviewVerdict,
} from "@qharness/shared";

/**
 * Extracts the first valid JSON object from raw LLM output, handling fenced ```json blocks
 * or balanced brace substrings mixed with prose.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore parse failure
    }
    return null;
  };

  // 1. Prefer fenced code blocks
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of raw.matchAll(fenceRegex)) {
    const inner = match[1]?.trim();
    if (inner) {
      const obj = tryParse(inner);
      if (obj) return obj;
    }
  }

  // 2. Scan balanced outermost {...}
  for (let start = raw.indexOf("{"); start !== -1; start = raw.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i++) {
      const ch = raw[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === "\"") {
          inString = false;
        }
        continue;
      }
      if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const obj = tryParse(raw.slice(start, i + 1));
          if (obj) return obj;
          break;
        }
      }
    }
  }

  return null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === "string" ? v.trim() : String(v ?? "").trim()))
    .filter(Boolean);
}

function dedupeStrings(items: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = item.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

export function parseRequirementProposal(
  agent: Pick<AgentProfile, "id" | "name" | "weight">,
  rawOutput: string,
): RequirementProposal {
  const json = extractJsonObject(rawOutput);
  const weight = Number.isFinite(agent.weight) && agent.weight > 0 ? agent.weight : 1;

  if (!json) {
    return {
      agentId: agent.id,
      agentName: agent.name,
      weight,
      summary: rawOutput.trim().slice(0, 600) || "(未输出有效结构化提案)",
      goals: [],
      acceptanceCriteria: [],
      targetFiles: [],
      risks: [],
      edgeCases: [],
      vote: "proceed",
      confidence: 0.6,
      rawOutput,
    };
  }

  const rawVote = typeof json.vote === "string" ? json.vote.toLowerCase().trim() : "proceed";
  const vote: RequirementProposal["vote"] =
    rawVote === "clarify" || rawVote === "reject" ? rawVote : "proceed";

  const rawConfidence = typeof json.confidence === "number" ? json.confidence : Number(json.confidence);
  const confidence = Number.isFinite(rawConfidence)
    ? Math.max(0, Math.min(1, rawConfidence))
    : 0.6;

  return {
    agentId: agent.id,
    agentName: agent.name,
    weight,
    summary:
      typeof json.summary === "string" && json.summary.trim()
        ? json.summary.trim()
        : rawOutput.trim().slice(0, 600),
    goals: dedupeStrings(asStringArray(json.goals)),
    acceptanceCriteria: dedupeStrings(asStringArray(json.acceptanceCriteria)),
    targetFiles: dedupeStrings(asStringArray(json.targetFiles)),
    risks: dedupeStrings(asStringArray(json.risks)),
    edgeCases: dedupeStrings(asStringArray(json.edgeCases)),
    vote,
    confidence,
    rawOutput,
  };
}

export function parseReviewVerdict(
  agent: Pick<AgentProfile, "id" | "name" | "weight">,
  candidateNodeId: string,
  rawOutput: string,
): ReviewVerdict {
  const json = extractJsonObject(rawOutput);
  const weight = Number.isFinite(agent.weight) && agent.weight > 0 ? agent.weight : 1;

  if (!json) {
    return {
      agentId: agent.id,
      agentName: agent.name,
      weight,
      candidateNodeId,
      verdict: "request_changes",
      score: 50,
      summary: rawOutput.trim().slice(0, 600) || "(未输出结构化审查结论，保守要求修改)",
      findings: [],
      rawOutput,
    };
  }

  const rawVerdict = typeof json.verdict === "string" ? json.verdict.toLowerCase().trim() : "";
  const verdict: ReviewVerdict["verdict"] =
    rawVerdict === "approve" || rawVerdict === "reject" || rawVerdict === "request_changes"
      ? rawVerdict
      : "request_changes";

  const rawScore = typeof json.score === "number" ? json.score : Number(json.score);
  const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, rawScore)) : 50;

  const findingsRaw = Array.isArray(json.findings) ? json.findings : [];
  const findings: ReviewFinding[] = [];
  for (const entry of findingsRaw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const sevRaw = typeof obj.severity === "string" ? obj.severity.toLowerCase().trim() : "minor";
    const severity: ReviewFinding["severity"] =
      sevRaw === "blocker" || sevRaw === "major" || sevRaw === "minor" || sevRaw === "suggestion"
        ? sevRaw
        : "minor";
    const msg = typeof obj.message === "string" ? obj.message.trim() : "";
    if (!msg) continue;
    findings.push({
      severity,
      ...(typeof obj.file === "string" && obj.file.trim() ? { file: obj.file.trim() } : {}),
      ...(typeof obj.line === "number" && Number.isFinite(obj.line) ? { line: Math.floor(obj.line) } : {}),
      message: msg,
      ...(typeof obj.suggestedFix === "string" && obj.suggestedFix.trim()
        ? { suggestedFix: obj.suggestedFix.trim() }
        : {}),
    });
  }

  return {
    agentId: agent.id,
    agentName: agent.name,
    weight,
    candidateNodeId,
    verdict,
    score,
    summary:
      typeof json.summary === "string" && json.summary.trim()
        ? json.summary.trim()
        : rawOutput.trim().slice(0, 600),
    findings,
    rawOutput,
  };
}

export async function synthesizeConsensusSpec(
  proposals: RequirementProposal[],
  arbiterCompleteText?: (prompt: string) => Promise<string>,
): Promise<ConsensusSpec> {
  let proceedWeight = 0;
  let clarifyWeight = 0;
  let rejectWeight = 0;
  let totalWeight = 0;

  for (const p of proposals) {
    const w = Number.isFinite(p.weight) && p.weight > 0 ? p.weight : 1;
    totalWeight += w;
    if (p.vote === "proceed") proceedWeight += w;
    else if (p.vote === "clarify") clarifyWeight += w;
    else rejectWeight += w;
  }

  const agreedGoals = dedupeStrings(proposals.flatMap((p) => p.goals));
  const acceptanceCriteria = dedupeStrings(proposals.flatMap((p) => p.acceptanceCriteria));
  const targetFiles = dedupeStrings(proposals.flatMap((p) => p.targetFiles));
  const risks = dedupeStrings(proposals.flatMap((p) => [...p.risks, ...p.edgeCases]));

  const divergences: string[] = [];
  if (clarifyWeight > 0 || rejectWeight > 0) {
    divergences.push(
      `分析师立场存在保留意见（proceed=${proceedWeight.toFixed(1)}, clarify=${clarifyWeight.toFixed(1)}, reject=${rejectWeight.toFixed(1)}）。`,
    );
  }
  if (proposals.length >= 2) {
    const fileSets = proposals.map((p) => new Set(p.targetFiles.map((f) => f.toLowerCase())));
    const nonEmpty = fileSets.filter((s) => s.size > 0);
    if (nonEmpty.length >= 2) {
      const intersection = [...nonEmpty[0]!].filter((f) => nonEmpty.every((s) => s.has(f)));
      if (intersection.length === 0) {
        divergences.push("多位分析师预估改动的目标文件集合无交集，请开发前核对模块边界。");
      }
    }
  }

  const fallbackSummary =
    proposals
      .map((p) => `[${p.agentName}] ${p.summary}`)
      .join("\n")
      .slice(0, 800) || "无可用需求提案。";

  const baseSpec: ConsensusSpec = {
    summary: fallbackSummary,
    agreedGoals,
    acceptanceCriteria,
    targetFiles,
    divergences,
    risks,
    proceedWeight,
    clarifyWeight,
    rejectWeight,
    totalWeight,
  };

  if (!arbiterCompleteText || proposals.length === 0) {
    return baseSpec;
  }

  try {
    const arbiterPrompt = [
      "你是多 Agent 协同决策仲裁官，请综合以下独立盲审产生的需求分析提案，输出唯一一份结构化 JSON 共识规格。",
      "要求严格输出单个 JSON 对象（不要包含多余解释），字段：",
      "{",
      '  "summary": "简明综合需求结论",',
      '  "agreedGoals": ["达成共识的目标..."],',
      '  "acceptanceCriteria": ["明确验收标准..."],',
      '  "targetFiles": ["预计修改或新增的文件路径..."],',
      '  "divergences": ["分析师之间存在分歧或待确认点..."],',
      '  "risks": ["主要技术风险与边界情况..."]',
      "}",
      "",
      "各分析师独立提案 JSON：",
      JSON.stringify(
        proposals.map((p) => ({
          agentName: p.agentName,
          weight: p.weight,
          vote: p.vote,
          confidence: p.confidence,
          summary: p.summary,
          goals: p.goals,
          acceptanceCriteria: p.acceptanceCriteria,
          targetFiles: p.targetFiles,
          risks: p.risks,
          edgeCases: p.edgeCases,
        })),
        null,
        2,
      ),
    ].join("\n");

    const arbiterRaw = await arbiterCompleteText(arbiterPrompt);
    const json = extractJsonObject(arbiterRaw);
    if (!json) return baseSpec;

    const arbGoals = dedupeStrings(asStringArray(json.agreedGoals));
    const arbCriteria = dedupeStrings(asStringArray(json.acceptanceCriteria));
    const arbFiles = dedupeStrings(asStringArray(json.targetFiles));
    const arbDiv = dedupeStrings(asStringArray(json.divergences));
    const arbRisks = dedupeStrings(asStringArray(json.risks));

    return {
      summary:
        typeof json.summary === "string" && json.summary.trim()
          ? json.summary.trim()
          : baseSpec.summary,
      agreedGoals: arbGoals.length > 0 ? arbGoals : baseSpec.agreedGoals,
      acceptanceCriteria: arbCriteria.length > 0 ? arbCriteria : baseSpec.acceptanceCriteria,
      targetFiles: arbFiles.length > 0 ? arbFiles : baseSpec.targetFiles,
      divergences: arbDiv.length > 0 ? arbDiv : baseSpec.divergences,
      risks: arbRisks.length > 0 ? arbRisks : baseSpec.risks,
      proceedWeight,
      clarifyWeight,
      rejectWeight,
      totalWeight,
    };
  } catch {
    return baseSpec;
  }
}

export function formatConsensusSpecMarkdown(
  taskPrompt: string,
  spec: ConsensusSpec,
  proposals: RequirementProposal[],
): string {
  const lines: string[] = [
    "# 多 Agent 需求共识规格书",
    "",
    "## 原始任务指令",
    taskPrompt,
    "",
    "## 投票统计",
    `- Proceed 权重: ${spec.proceedWeight.toFixed(2)} / ${spec.totalWeight.toFixed(2)}`,
    `- Clarify 权重: ${spec.clarifyWeight.toFixed(2)}`,
    `- Reject 权重: ${spec.rejectWeight.toFixed(2)}`,
    "",
    "## 综合结论",
    spec.summary,
    "",
    "## 共识目标",
    ...(spec.agreedGoals.length > 0 ? spec.agreedGoals.map((g) => `- ${g}`) : ["- （无）"]),
    "",
    "## 验收标准",
    ...(spec.acceptanceCriteria.length > 0
      ? spec.acceptanceCriteria.map((c) => `- ${c}`)
      : ["- （无）"]),
    "",
    "## 涉及目标文件",
    ...(spec.targetFiles.length > 0 ? spec.targetFiles.map((f) => `- \`${f}\``) : ["- （未指定）"]),
    "",
    "## 分歧与待确认点",
    ...(spec.divergences.length > 0 ? spec.divergences.map((d) => `- ${d}`) : ["- 无明显分歧"]),
    "",
    "## 风险与边界条件",
    ...(spec.risks.length > 0 ? spec.risks.map((r) => `- ${r}`) : ["- 无"]),
    "",
    "## 各分析师盲审明细",
  ];

  for (const p of proposals) {
    lines.push(
      `### ${p.agentName} (权重 ${p.weight}, 投票: ${p.vote}, 置信度: ${(p.confidence * 100).toFixed(0)}%)`,
      p.summary,
      "",
    );
  }

  return lines.join("\n");
}

export function evaluateReviewConsensus(
  candidates: DevCandidateSummary[],
  verdicts: ReviewVerdict[],
  quorumMode: ConsensusQuorumMode,
): {
  tallies: CandidateTally[];
  winningCandidateNodeId?: string;
  winningAgentName?: string;
  outcome: "approved" | "changes_requested" | "rejected" | "needs_human";
  rationale: string;
} {
  if (candidates.length === 0) {
    return {
      tallies: [],
      outcome: "rejected",
      rationale: "没有可供审查的候选开发结果。",
    };
  }

  const ranked = candidates.map((cand) => {
    const candVerdicts = verdicts.filter((v) => v.candidateNodeId === cand.nodeId);
    let approveWeight = 0;
    let requestChangesWeight = 0;
    let rejectWeight = 0;
    let totalWeight = 0;
    let approveCount = 0;
    let scoreWeightedSum = 0;
    let blockerCount = 0;

    for (const v of candVerdicts) {
      const w = Number.isFinite(v.weight) && v.weight > 0 ? v.weight : 1;
      totalWeight += w;
      scoreWeightedSum += v.score * w;
      if (v.verdict === "approve") {
        approveWeight += w;
        approveCount += 1;
      } else if (v.verdict === "request_changes") {
        requestChangesWeight += w;
      } else {
        rejectWeight += w;
      }
      blockerCount += v.findings.filter((f) => f.severity === "blocker").length;
    }

    const reviewerCount = candVerdicts.length;
    const approvalRatio = totalWeight > 0 ? approveWeight / totalWeight : 0;
    const averageScore = totalWeight > 0 ? Math.round((scoreWeightedSum / totalWeight) * 10) / 10 : 0;

    let passedQuorum =
      cand.status === "completed" &&
      cand.readonlyViolations === 0 &&
      blockerCount === 0 &&
      totalWeight > 0;

    if (passedQuorum) {
      if (quorumMode === "unanimous") {
        passedQuorum = approveCount === reviewerCount;
      } else if (quorumMode === "majority") {
        passedQuorum = approveCount > reviewerCount / 2;
      } else {
        passedQuorum = approvalRatio >= 0.5 && approveWeight > rejectWeight;
      }
    }

    const tally: CandidateTally = {
      candidateNodeId: cand.nodeId,
      agentName: cand.agentName,
      approveWeight,
      requestChangesWeight,
      rejectWeight,
      totalWeight,
      approveCount,
      reviewerCount,
      approvalRatio,
      averageScore,
      blockerCount,
      passedQuorum,
      verdicts: candVerdicts,
    };
    return { cand, tally };
  });

  ranked.sort((a, b) => {
    if (a.tally.passedQuorum !== b.tally.passedQuorum) {
      return a.tally.passedQuorum ? -1 : 1;
    }
    if (a.tally.blockerCount !== b.tally.blockerCount) {
      return a.tally.blockerCount - b.tally.blockerCount;
    }
    if (a.cand.readonlyViolations !== b.cand.readonlyViolations) {
      return a.cand.readonlyViolations - b.cand.readonlyViolations;
    }
    if (a.cand.hygieneWarnings !== b.cand.hygieneWarnings) {
      return a.cand.hygieneWarnings - b.cand.hygieneWarnings;
    }
    if (a.tally.approvalRatio !== b.tally.approvalRatio) {
      return b.tally.approvalRatio - a.tally.approvalRatio;
    }
    return b.tally.averageScore - a.tally.averageScore;
  });

  const tallies = ranked.map((r) => r.tally);
  const top1 = ranked[0]!;
  const top2 = ranked[1];

  // Near-tie among multiple passing candidates -> escalate to human tie-break
  if (
    top2 &&
    top1.tally.passedQuorum &&
    top2.tally.passedQuorum &&
    Math.abs(top1.tally.approvalRatio - top2.tally.approvalRatio) < 0.05 &&
    Math.abs(top1.tally.averageScore - top2.tally.averageScore) < 2
  ) {
    return {
      tallies,
      winningCandidateNodeId: top1.tally.candidateNodeId,
      winningAgentName: top1.tally.agentName,
      outcome: "needs_human",
      rationale: `多个候选方案均通过 ${quorumMode} 门禁且评分接近（${top1.tally.agentName} ${top1.tally.averageScore} 分 vs ${top2.tally.agentName} ${top2.tally.averageScore} 分），需要人工最终裁决或切换采纳方案。`,
    };
  }

  if (top1.tally.passedQuorum) {
    return {
      tallies,
      winningCandidateNodeId: top1.tally.candidateNodeId,
      winningAgentName: top1.tally.agentName,
      outcome: "approved",
      rationale: `按 ${quorumMode} 策略达成集体共识：${top1.tally.agentName} 获选（通过率 ${(top1.tally.approvalRatio * 100).toFixed(0)}%，均分 ${top1.tally.averageScore}，0 blocker）。`,
    };
  }

  const hasChangesReq =
    top1.tally.verdicts.some((v) => v.verdict === "request_changes") || top1.tally.blockerCount > 0;
  if (hasChangesReq) {
    return {
      tallies,
      winningCandidateNodeId: top1.tally.candidateNodeId,
      winningAgentName: top1.tally.agentName,
      outcome: "changes_requested",
      rationale: `最佳候选 ${top1.tally.agentName} 未达到 ${quorumMode} 通过条件（blocker=${top1.tally.blockerCount}，通过率 ${(top1.tally.approvalRatio * 100).toFixed(0)}%），需要针对审查问题修复或人工处理。`,
    };
  }

  return {
    tallies,
    winningCandidateNodeId: top1.tally.candidateNodeId,
    winningAgentName: top1.tally.agentName,
    outcome: "rejected",
    rationale: `所有候选方案均被审查否定或未达到 ${quorumMode} 共识门槛（最佳候选 ${top1.tally.agentName} 均分 ${top1.tally.averageScore}）。`,
  };
}
