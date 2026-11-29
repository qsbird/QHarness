import { createHash } from "node:crypto";
import type {
  AssistantMessage,
  Context,
  Message,
  Tool,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  ContextManifest,
  ContextPreview,
  ContextPreviewBlock,
  RuntimeDriver,
  TurnMessageRecord,
  TurnNode,
  ZonePolicy,
  ZoneRule,
} from "@qharness/shared";

export interface AssembledContextResult {
  context: Context;
  preview: ContextPreview;
}

export interface ContextAssemblerInput {
  policy: ZonePolicy;
  branchOverrides?: ZoneRule[];
  tools: Tool[];
  ancestorNodes: TurnNode[];
  messagesByNodeId: Map<string, TurnMessageRecord[]>;
  /** Read-only discussion raw answers remain outside ordinary history. */
  selectedConclusions?: Map<string,string>;
  requireMaterials?: boolean;
  manifest: ContextManifest;
  currentPrompt: string;
  driver: RuntimeDriver;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.5));
}

function formatPolicySummary(policy: ZonePolicy, branchOverrides?: ZoneRule[]): string {
  const sortedBaseline = [...policy.rules].sort((a, b) => a.pattern.localeCompare(b.pattern));
  const lines = [
    `defaultZone: ${policy.defaultZone}`,
    ...sortedBaseline.map(
      (r) => `- [${r.zone}${r.category ? `/${r.category}` : ""}] ${r.pattern}${r.reason ? ` (${r.reason})` : ""}`,
    ),
  ];
  if (branchOverrides && branchOverrides.length > 0) {
    const sortedBranch = [...branchOverrides].sort((a, b) => a.pattern.localeCompare(b.pattern));
    lines.push("Branch overrides:");
    for (const r of sortedBranch) {
      lines.push(`- [${r.zone}] ${r.pattern}${r.reason ? ` (${r.reason})` : ""}`);
    }
  }
  if (policy.cmakePresets?.configureCommand || policy.cmakePresets?.buildCommand) {
    lines.push("Suggested CMake commands:");
    if (policy.cmakePresets.configureCommand) lines.push(`- configure: ${policy.cmakePresets.configureCommand}`);
    if (policy.cmakePresets.buildCommand) lines.push(`- build: ${policy.cmakePresets.buildCommand}`);
    if (policy.cmakePresets.testCommand) lines.push(`- test: ${policy.cmakePresets.testCommand}`);
  }
  return lines.join("\n");
}

export function buildStaticSystemPrompt(
  policy: ZonePolicy,
  branchOverrides?: ZoneRule[],
): string {
  return [
    "You are QHarness Coding Agent working on a C++/CMake/MSVC Windows project.",
    "Zone governance rules:",
    "1. readonly: You may read these files, NEVER modify or delete them.",
    "2. workspace: Official source/test files tracked by snapshots and commits.",
    "3. scratch: Build artifacts and temporary outputs. For design notes, analysis reports, or scratch docs, ALWAYS use write_scratch_artifact instead of creating markdown notes in workspace.",
    "4. hidden: Inaccessible paths.",
    "5. When running CMake/MSVC via exec_shell, set useMsvcEnv=true and pass `-B \"$env:QHARNESS_SCRATCH_BUILD\"` so build artifacts never clutter workspace.",
    "",
    "Active Zone Policy:",
    formatPolicySummary(policy, branchOverrides),
  ].join("\n");
}

function serializeMessageChars(msg: Message): number {
  if (typeof msg.content === "string") return msg.content.length;
  return JSON.stringify(msg.content).length;
}

export class ContextAssembler {
  async assemble(input: ContextAssemblerInput, includeDiffs = true): Promise<AssembledContextResult> {
    const systemPrompt = buildStaticSystemPrompt(input.policy, input.branchOverrides);
    const staticPrefixHash = createHash("sha256")
      .update(systemPrompt)
      .update("\0")
      .update(JSON.stringify(input.tools))
      .digest("hex")
      .slice(0, 16);

    const blocks: ContextPreviewBlock[] = [
      {
        zone: "zone0_static",
        label: "System Prompt + Tools + Zone Policy",
        estimatedTokens: estimateTokens(systemPrompt) + estimateTokens(JSON.stringify(input.tools)),
      },
    ];

    const selectionMap = new Map(
      input.manifest.inheritedNodes.map((sel) => [sel.nodeId, sel.mode]),
    );

    const blobCache = new Map<string, Promise<string | null>>();
    const getLiveBlobHash = (relPath: string): Promise<string | null> => {
      let cached = blobCache.get(relPath);
      if (!cached) {
        cached = input.driver.readBlobHash(relPath);
        blobCache.set(relPath, cached);
      }
      return cached;
    };

    const messages: Message[] = [];
    const staleFilesSet = new Set<string>();

    // Zone 1: Iterate ancestors in deterministic root -> parent order
    for (const node of input.ancestorNodes) {
      const mode = selectionMap.get(node.id) ?? "omit";
      if (mode === "omit") continue;
      if (node.contextManifest.turn?.mode === "discuss") {
        const selected = input.selectedConclusions?.get(node.id);
        const text = "[讨论问题] " + node.userPrompt + (selected ? "\n[已采纳的最终答复]\n" + selected : "");
        messages.push({ role:"user",content:text,timestamp:node.createdAt });
        blocks.push({zone:"zone1_ancestor",label:"双模型讨论",nodeId:node.id,mode,estimatedTokens:estimateTokens(text)});
        continue;
      }

      if (mode === "full") {
        const records = input.messagesByNodeId.get(node.id) ?? [];
        if (records.length > 0) {
          let blockChars = 0;
          const nodeStaleFiles: string[] = [];
          const materialMessage = node.contextManifest.turn?.referenceLabels
            ? records.find(record => record.role === "user") : undefined;
          for (const rec of records) {
            const cloned = structuredClone(rec.payload) as Message;
            // Re-attach current task materials separately. Per-turn attachments stay in that turn's frozen input.
            if (rec === materialMessage && cloned.role === "user") cloned.content = node.userPrompt;
            if (cloned.role === "toolResult") {
              const stalePath = await this.projectStaleToolResult(
                cloned,
                rec.fileHashes,
                getLiveBlobHash,
              );
              if (stalePath) {
                staleFilesSet.add(stalePath);
                nodeStaleFiles.push(stalePath);
              }
            }
            blockChars += serializeMessageChars(cloned);
            messages.push(cloned);
          }
          blocks.push({
            zone: "zone1_ancestor",
            label: node.userPrompt.slice(0, 60) || `Node ${node.id.slice(0, 8)}`,
            nodeId: node.id,
            mode: "full",
            estimatedTokens: Math.max(1, Math.ceil(blockChars / 3.5)),
            staleFiles: nodeStaleFiles.length > 0 ? nodeStaleFiles : undefined,
          });
          continue;
        }
        // Fallback to compact if full records missing (e.g. human_edit node)
      }

      if (mode === "compact" || mode === "full") {
        const summaryText = node.capsule
          ? [
              `Summary: ${node.capsule.summary}`,
              node.capsule.decisions.length > 0
                ? `Decisions: ${node.capsule.decisions.join("; ")}`
                : "",
              node.capsule.touchedFiles.length > 0
                ? `Touched files: ${node.capsule.touchedFiles.join(", ")}`
                : "",
            ]
              .filter(Boolean)
              .join("\n")
          : `Turn completed (${node.kind}) touching ${node.codeState?.changedFiles.map((f) => f.path).join(", ") || "no files"}.`;

        const userMsg: UserMessage = {
          role: "user",
          content: `[Inherited Turn (${node.kind})]: ${node.userPrompt}`,
          timestamp: node.createdAt,
        };
        const assistantMsg: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: summaryText }],
          api: "openai-completions",
          provider: "deepseek",
          model: "compact-capsule",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: node.completedAt ?? node.createdAt,
        };
        messages.push(userMsg, assistantMsg);
        blocks.push({
          zone: "zone1_ancestor",
          label: node.userPrompt.slice(0, 60) || `Node ${node.id.slice(0, 8)}`,
          nodeId: node.id,
          mode: "compact",
          estimatedTokens: estimateTokens(String(userMsg.content)) + estimateTokens(summaryText),
        });
        continue;
      }

      if (mode === "diff_only") {
        let diffText = "(no code changes in this turn)";
        if (
          node.codeState &&
          node.codeState.preTreeHash !== node.codeState.postTreeHash
        ) {
          if (includeDiffs) {
            const entries = await input.driver.snapshotDiff(
              node.codeState.preTreeHash,
              node.codeState.postTreeHash,
            );
            diffText =
              entries.length > 0
                ? entries
                    .map((e) => e.patch || `${e.status}: ${e.path} (+${e.additions}/-${e.deletions})`)
                    .join("\n")
                    .slice(0, 12_000)
                : diffText;
          } else {
            diffText = node.codeState.changedFiles
              .map((f) => `${f.status}: ${f.path} (+${f.additions}/-${f.deletions})`)
              .join("\n");
          }
        }
        const userMsg: UserMessage = {
          role: "user",
          content: `[Inherited Diff-Only Turn]: ${node.userPrompt}`,
          timestamp: node.createdAt,
        };
        const assistantMsg: AssistantMessage = {
          role: "assistant",
          content: [{ type: "text", text: `Code diff from turn:\n${diffText}` }],
          api: "openai-completions",
          provider: "deepseek",
          model: "diff-only",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: node.completedAt ?? node.createdAt,
        };
        messages.push(userMsg, assistantMsg);
        blocks.push({
          zone: "zone1_ancestor",
          label: node.userPrompt.slice(0, 60) || `Node ${node.id.slice(0, 8)}`,
          nodeId: node.id,
          mode: "diff_only",
          estimatedTokens: estimateTokens(String(userMsg.content)) + estimateTokens(diffText),
        });
      }
    }

    // Zone 2: Live scratch artifacts & explicitly injected files
    const zone2Sections: string[] = [];
    for (const artifactName of input.manifest.pinnedArtifacts) {
      try {
        const art = await input.driver.readScratchArtifact(artifactName);
        zone2Sections.push(`#### Scratch Artifact: ${art.name}\n${art.content}`);
      } catch (err) {
        if(input.requireMaterials)throw new Error("无法冻结固定产物 "+artifactName+"："+String(err));
        zone2Sections.push(`#### Scratch Artifact: ${artifactName}\n[missing]`);
      }
    }
    for (const fileRef of input.manifest.injectedFiles) {
      try {
        const fileRes = await input.driver.readFile(
          fileRef.path,
          input.policy,
          input.branchOverrides,
          input.requireMaterials?{endLine:Number.MAX_SAFE_INTEGER}:undefined,
        );
        if(input.requireMaterials && fileRef.blobHash && fileRef.blobHash!==fileRes.blobHash)throw new Error("文件版本已改变："+fileRef.path);
        zone2Sections.push(
          `#### Live File: ${fileRes.path} (blob=${fileRes.blobHash.slice(0, 8)})\n${fileRes.content}`,
        );
      } catch (err) {
        if(input.requireMaterials)throw new Error("无法冻结文件 "+fileRef.path+"："+String(err));
        zone2Sections.push(
          `#### Live File: ${fileRef.path}\n[unavailable: ${(err as Error).message}]`,
        );
      }
    }

    const zone2Text = zone2Sections.join("\n\n");
    if (zone2Text) {
      blocks.push({
        zone: "zone2_live_files",
        label: `Live Synced Files & Artifacts (${input.manifest.pinnedArtifacts.length + input.manifest.injectedFiles.length})`,
        estimatedTokens: estimateTokens(zone2Text),
        staleFiles: staleFilesSet.size > 0 ? [...staleFilesSet] : undefined,
      });
    } else if (staleFilesSet.size > 0) {
      blocks.push({
        zone: "zone2_live_files",
        label: `Stale File Folding (${staleFilesSet.size} outdated reads folded)`,
        estimatedTokens: staleFilesSet.size * 24,
        staleFiles: [...staleFilesSet],
      });
    }

    // Zone 3: Current User Prompt (merged cleanly with Zone 2 if Zone 2 is non-empty)
    const finalPromptContent = zone2Text
      ? `### Live Synced Workspace & Scratch Context\n${zone2Text}\n\n### Current Task\n${input.currentPrompt}`
      : input.currentPrompt;

    messages.push({
      role: "user",
      content: finalPromptContent,
      timestamp: Date.now(),
    });

    blocks.push({
      zone: "zone3_prompt",
      label: "Current User Prompt",
      estimatedTokens: estimateTokens(input.currentPrompt),
    });

    const totalEstimatedTokens = blocks.reduce((acc, b) => acc + b.estimatedTokens, 0);

    return {
      context: {
        systemPrompt,
        tools: input.tools,
        messages,
      },
      preview: {
        totalEstimatedTokens,
        staticPrefixHash,
        staleFiles: [...staleFilesSet],
        blocks,
      },
    };
  }

  private async projectStaleToolResult(
    msg: ToolResultMessage,
    recordedFileHashes: Record<string, string> | undefined,
    getLiveBlobHash: (relPath: string) => Promise<string | null>,
  ): Promise<string | null> {
    if (msg.toolName !== "read_file" || msg.isError) return null;

    let filePath: string | undefined;
    let recordedHash: string | undefined;

    if (
      msg.details &&
      typeof msg.details === "object" &&
      !Array.isArray(msg.details)
    ) {
      const detailsObj = msg.details as Record<string, unknown>;
      if (typeof detailsObj.path === "string" && typeof detailsObj.blobHash === "string") {
        filePath = detailsObj.path;
        recordedHash = detailsObj.blobHash;
      }
    } else if (recordedFileHashes) {
      const first = Object.entries(recordedFileHashes)[0];
      if (first) {
        filePath = first[0];
        recordedHash = first[1];
      }
    }

    if (!filePath || !recordedHash) return null;
    const liveHash = await getLiveBlobHash(filePath);
    if (liveHash === recordedHash) return null;

    msg.content = [
      {
        type: "text",
        text: `[STALE FILE: "${filePath}" changed since this read (recorded=${recordedHash.slice(0, 8)}, current=${liveHash ? liveHash.slice(0, 8) : "DELETED"}). Call read_file("${filePath}") if you need the latest content.]`,
      },
    ];
    return filePath;
  }
}
