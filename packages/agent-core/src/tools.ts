import type { JsonValue, Tool } from "@earendil-works/pi-ai";
import type {
  HygieneWarning,
  ReadonlyViolation,
  RuntimeDriver,
  ZonePolicy,
  ZoneRule,
} from "@qharness/shared";

export interface QToolExecutionResult {
  text: string;
  isError: boolean;
  details?: JsonValue;
  touchedPath?: string;
  fileHash?: { path: string; blobHash: string };
  readonlyViolations?: ReadonlyViolation[];
  hygieneWarnings?: HygieneWarning[];
}

export interface QToolDefinition {
  declaration: Tool;
  execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<QToolExecutionResult>;
}

export const READ_ONLY_TOOL_NAMES = new Set([
  "read_file",
  "list_files",
  "grep_files",
  "read_scratch_artifact",
]);

export function createReadOnlyTools(
  driver: RuntimeDriver,
  getPolicy: () => { policy: ZonePolicy; branchOverrides?: ZoneRule[] },
): QToolDefinition[] {
  return createRuntimeTools(driver, getPolicy).filter((t) =>
    READ_ONLY_TOOL_NAMES.has(t.declaration.name),
  );
}

export function createRuntimeTools(
  driver: RuntimeDriver,
  getPolicy: () => { policy: ZonePolicy; branchOverrides?: ZoneRule[] },
): QToolDefinition[] {
  const readFileTool: QToolDefinition = {
    declaration: {
      name: "read_file",
      description:
        "Read a file inside the project (allowed for workspace and readonly zones; blocked for hidden zone). Returns content with line range and blobHash.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-relative path to read." },
          startLine: { type: "integer", minimum: 1, description: "Optional 1-based start line." },
          endLine: { type: "integer", minimum: 1, description: "Optional 1-based inclusive end line." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    async execute(args) {
      const { policy, branchOverrides } = getPolicy();
      const relPath = String(args.path ?? "");
      const res = await driver.readFile(relPath, policy, branchOverrides, {
        startLine: typeof args.startLine === "number" ? args.startLine : undefined,
        endLine: typeof args.endLine === "number" ? args.endLine : undefined,
      });
      return {
        text: `File: ${res.path} (lines ${res.startLine}-${res.endLine} of ${res.totalLines}, blob=${res.blobHash.slice(0, 8)})\n\n${res.content}`,
        isError: false,
        details: { path: res.path, blobHash: res.blobHash },
        fileHash: { path: res.path, blobHash: res.blobHash },
      };
    },
  };

  const writeFileTool: QToolDefinition = {
    declaration: {
      name: "write_file",
      description:
        "Create or overwrite a file in workspace or scratch zones. Refused for readonly and hidden zones.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-relative target file path." },
          content: { type: "string", description: "Full UTF-8 file content." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
    async execute(args) {
      const { policy, branchOverrides } = getPolicy();
      const res = await driver.writeFile(
        String(args.path ?? ""),
        String(args.content ?? ""),
        policy,
        branchOverrides,
      );
      return {
        text: `Wrote ${res.path} (blob=${res.blobHash.slice(0, 8)})`,
        isError: false,
        details: { path: res.path, blobHash: res.blobHash },
        touchedPath: res.path,
      };
    },
  };

  const editFileTool: QToolDefinition = {
    declaration: {
      name: "edit_file",
      description:
        "Replace an exact unique substring in an existing file inside workspace or scratch zones. Refused for readonly and hidden zones.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-relative target file path." },
          oldText: { type: "string", description: "Exact unique substring to replace." },
          newText: { type: "string", description: "Replacement text." },
        },
        required: ["path", "oldText", "newText"],
        additionalProperties: false,
      },
    },
    async execute(args) {
      const { policy, branchOverrides } = getPolicy();
      const res = await driver.editFile(
        String(args.path ?? ""),
        String(args.oldText ?? ""),
        String(args.newText ?? ""),
        policy,
        branchOverrides,
      );
      return {
        text: `Edited ${res.path} (blob=${res.blobHash.slice(0, 8)})`,
        isError: false,
        details: { path: res.path, blobHash: res.blobHash },
        touchedPath: res.path,
      };
    },
  };

  const deleteFileTool: QToolDefinition = {
    declaration: {
      name: "delete_file",
      description: "Delete a file inside workspace or scratch zones. Refused for readonly and hidden zones.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-relative path to delete." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    async execute(args) {
      const { policy, branchOverrides } = getPolicy();
      const relPath = String(args.path ?? "");
      await driver.deleteFile(relPath, policy, branchOverrides);
      return {
        text: `Deleted ${relPath}`,
        isError: false,
        touchedPath: relPath,
      };
    },
  };

  const listFilesTool: QToolDefinition = {
    declaration: {
      name: "list_files",
      description: "List a page of readable project files. Prefer a narrow directory prefix. Use the returned next offset to request more files when needed.",
      parameters: {
        type: "object",
        properties: {
          prefix: { type: "string", description: "Optional repo-relative directory prefix." },
          offset: { type: "integer", minimum: 0, description: "Start offset (default 0)." },
        },
        additionalProperties: false,
      },
    },
    async execute(args) {
      const { policy, branchOverrides } = getPolicy();
      const files = await driver.listFlatFiles(
        policy,
        branchOverrides,
        typeof args.prefix === "string" ? args.prefix : undefined,
      );
      const offset = Number.isSafeInteger(args.offset) ? Math.max(0, Number(args.offset)) : 0;
      const page = files.slice(offset, offset + 200);
      const next = offset + page.length;
      return {
        text: page.length === 0
          ? "(no matching readable files on this page)"
          : page.join("\n") + (next < files.length ? `\n\nShowing ${offset + 1}–${next} of ${files.length}. Next offset: ${next}.` : ""),
        isError: false,
      };
    },
  };

  const grepFilesTool: QToolDefinition = {
    declaration: {
      name: "grep_files",
      description: "Search text files in readable zones using a case-insensitive regular expression.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression to search." },
          path: { type: "string", description: "Optional directory/file prefix." },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
    async execute(args) {
      const { policy, branchOverrides } = getPolicy();
      const matches = await driver.grepFiles(
        String(args.pattern ?? ""),
        policy,
        branchOverrides,
        typeof args.path === "string" ? args.path : undefined,
      );
      if (matches.length === 0) {
        return { text: "(no matches found)", isError: false };
      }
      return {
        text: matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n"),
        isError: false,
      };
    },
  };

  const execShellTool: QToolDefinition = {
    declaration: {
      name: "exec_shell",
      description:
        "Execute a PowerShell command in the project. Set useMsvcEnv=true when invoking cmake/msbuild/cl/ctest. Use $env:QHARNESS_SCRATCH_BUILD for out-of-tree CMake builds. Post-exec audit automatically restores any tampered readonly files.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "PowerShell command to execute." },
          cwd: { type: "string", description: "Optional repo-relative working directory." },
          useMsvcEnv: {
            type: "boolean",
            description: "Load cached VS/MSVC x64 developer environment variables.",
          },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 600000 },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
    async execute(args, signal) {
      const { policy, branchOverrides } = getPolicy();
      const res = await driver.execShell(
        {
          command: String(args.command ?? ""),
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          useMsvcEnv: Boolean(args.useMsvcEnv),
          timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
          signal,
        },
        policy,
        branchOverrides,
      );

      const sections = [`Exit code: ${res.exitCode}`];
      if (res.timedOut) sections.push("Status: TIMED OUT");
      if (res.aborted) sections.push("Status: ABORTED");
      if (res.spillLogPath) {
        sections.push(`Full output spilled to scratch log: ${res.spillLogPath}`);
      }
      if (res.stdout.trim()) sections.push(`--- STDOUT ---\n${res.stdout.trimEnd()}`);
      if (res.stderr.trim()) sections.push(`--- STDERR ---\n${res.stderr.trimEnd()}`);
      if (res.audit.readonlyViolations.length > 0) {
        sections.push(
          `--- READONLY VIOLATIONS (AUTO-RESTORED) ---\n${res.audit.readonlyViolations
            .map((v) => `- ${v.detail}`)
            .join("\n")}`,
        );
      }
      if (res.audit.hygieneWarnings.length > 0) {
        sections.push(
          `--- WORKSPACE HYGIENE WARNINGS ---\n${res.audit.hygieneWarnings
            .map((w) => `- ${w.path}: ${w.reason}`)
            .join("\n")}`,
        );
      }

      return {
        text: sections.join("\n\n"),
        isError: res.exitCode !== 0 || res.timedOut || res.aborted,
        details: {
          exitCode: res.exitCode,
          spillLogPath: res.spillLogPath ?? null,
        },
        readonlyViolations: res.audit.readonlyViolations,
        hygieneWarnings: res.audit.hygieneWarnings,
      };
    },
  };

  const writeScratchArtifactTool: QToolDefinition = {
    declaration: {
      name: "write_scratch_artifact",
      description:
        "Write design notes, investigation reports, analysis docs, or temporary scratch outputs to external /scratch/artifacts (keeps /workspace clean).",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Artifact filename, e.g. 'architecture-notes.md'." },
          content: { type: "string", description: "Markdown or text content." },
        },
        required: ["name", "content"],
        additionalProperties: false,
      },
    },
    async execute(args) {
      const artifact = await driver.writeScratchArtifact(
        String(args.name ?? ""),
        String(args.content ?? ""),
      );
      return {
        text: `Saved scratch artifact "${artifact.name}" (${artifact.sizeBytes} bytes)`,
        isError: false,
        details: { name: artifact.name, sizeBytes: artifact.sizeBytes },
      };
    },
  };

  const readScratchArtifactTool: QToolDefinition = {
    declaration: {
      name: "read_scratch_artifact",
      description: "Read a previously saved artifact or spilled shell log from /scratch.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Artifact or log filename." },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    async execute(args) {
      const res = await driver.readScratchArtifact(String(args.name ?? ""));
      return {
        text: `Scratch artifact: ${res.name}\n\n${res.content}`,
        isError: false,
      };
    },
  };

  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    deleteFileTool,
    listFilesTool,
    grepFilesTool,
    execShellTool,
    writeScratchArtifactTool,
    readScratchArtifactTool,
  ];
}
