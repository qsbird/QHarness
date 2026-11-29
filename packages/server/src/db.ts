import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrateWorkbench } from "./workbench-store.js";
import { DEFAULT_DEEPSEEK_SETTINGS } from "@qharness/agent-core";
import { getDefaultQHarnessDataDir } from "@qharness/runtime-daemon";
import { isCodexReasoningEffort } from "@qharness/shared";
import type {
  AgentProfile,
  AgentProviderKind,
  AgentRole,
  CollectiveDecisionRecord,
  ContextManifest,
  CreateAgentProfileInput,
  DeepSeekSettings,
  ProjectRecord,
  SessionRecord,
  TurnCapsule,
  TurnCodeState,
  TurnMessageRecord,
  TurnNode,
  TurnUsage,
  UpdateAgentProfileInput,
  ZonePolicy,
  ZoneRule,
} from "@qharness/shared";

let lastMs = 0;
let seqCounter = 0;

export function uuidv7(): string {
  let now = Date.now();
  if (now <= lastMs) {
    seqCounter += 1;
    if (seqCounter > 0x0fff) {
      now = lastMs + 1;
      seqCounter = 0;
    }
  } else {
    lastMs = now;
    seqCounter = 0;
  }

  const bytes = randomBytes(16);
  const ts = BigInt(now);
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);

  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[7] = (seqCounter >> 8) & 0xff;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class QHarnessDb {
  readonly db: DatabaseSync;

  constructor(dataDir?: string) {
    const resolvedDir = dataDir ? path.resolve(dataDir) : getDefaultQHarnessDataDir();
    mkdirSync(resolvedDir, { recursive: true });
    const dbPath = path.join(resolvedDir, "qharness.db");
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        driver_type TEXT NOT NULL,
        zone_policy_json TEXT NOT NULL,
        active_session_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        active_node_id TEXT,
        active_branch_name TEXT NOT NULL DEFAULT 'main',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turn_nodes (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES turn_nodes(id),
        secondary_parent_ids_json TEXT,
        branch_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        agent_name TEXT,
        user_prompt TEXT NOT NULL,
        context_manifest_json TEXT NOT NULL,
        zone_override_json TEXT,
        capsule_json TEXT,
        code_state_json TEXT,
        usage_json TEXT,
        multi_agent_json TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_turn_nodes_session ON turn_nodes(session_id, created_at);

      CREATE TABLE IF NOT EXISTS turn_messages (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL REFERENCES turn_nodes(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        file_hashes_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_turn_messages_node ON turn_messages(node_id, seq);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        provider TEXT NOT NULL,
        api_key TEXT NOT NULL DEFAULT '',
        base_url TEXT NOT NULL,
        model_id TEXT NOT NULL,
        cli_command TEXT,
        cli_args_json TEXT,
        thinking_enabled INTEGER NOT NULL DEFAULT 1,
        reasoning_effort TEXT,
        max_steps INTEGER NOT NULL DEFAULT 0,
        roles_json TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        system_prompt_suffix TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_credentials (
        provider_id TEXT PRIMARY KEY,
        credential_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_connection_tests (
        agent_id TEXT PRIMARY KEY REFERENCES agent_profiles(id) ON DELETE CASCADE,
        configuration TEXT NOT NULL, started_at INTEGER NOT NULL, result TEXT NOT NULL
      );
    `);

    const cols = this.db.prepare("PRAGMA table_info(turn_nodes)").all() as Array<{ name: string }>;
    const existingCols = new Set(cols.map((c) => c.name));
    if (!existingCols.has("secondary_parent_ids_json")) {
      this.db.exec("ALTER TABLE turn_nodes ADD COLUMN secondary_parent_ids_json TEXT;");
    }
    if (!existingCols.has("agent_name")) {
      this.db.exec("ALTER TABLE turn_nodes ADD COLUMN agent_name TEXT;");
    }
    if (!existingCols.has("multi_agent_json")) {
      this.db.exec("ALTER TABLE turn_nodes ADD COLUMN multi_agent_json TEXT;");
    }

    const agentCols = this.db
      .prepare("PRAGMA table_info(agent_profiles)")
      .all() as Array<{ name: string }>;
    const existingAgentCols = new Set(agentCols.map((c) => c.name));
    if (!existingAgentCols.has("cli_command")) {
      this.db.exec("ALTER TABLE agent_profiles ADD COLUMN cli_command TEXT;");
    }
    if (!existingAgentCols.has("cli_args_json")) {
      this.db.exec("ALTER TABLE agent_profiles ADD COLUMN cli_args_json TEXT;");
    }
    if (!existingAgentCols.has("reasoning_effort")) {
      this.db.exec("ALTER TABLE agent_profiles ADD COLUMN reasoning_effort TEXT;");
    }

    migrateWorkbench(this.db);
    this.migrateModelConnections();
  }

  private migrateModelConnections(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const migrated = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='archived_model_presets'").get();
      if (!migrated) {
        this.db.exec("CREATE TABLE archived_model_presets (profile_id TEXT PRIMARY KEY REFERENCES agent_profiles(id) ON DELETE CASCADE)");
        // Keep the original IDs and prompts addressable by frozen turns. New turns use plain connections.
        const factoryNames = new Map([
          ["agent-analyst-arch", "架构与需求分析师"],
          ["agent-dev-cpp", "主力开发工程师"],
          ["agent-reviewer-sec", "质量与安全审查官"],
        ]);
        const seen = new Set<string>();
        for (const [id, originalName] of factoryNames) {
          const old = this.getAgentProfile(id);
          if (!old || old.name !== originalName) continue;
          const connection = {provider: old.provider, modelId: old.modelId, baseUrl: old.baseUrl,
            apiKey: old.apiKey, enabled: old.enabled, thinkingEnabled: old.thinkingEnabled,
            cliCommand: old.cliCommand, cliArgs: old.cliArgs, maxSteps: old.maxSteps};
          const key = JSON.stringify(connection);
          if (!seen.has(key)) {
            this.createAgentProfile({...connection, name: old.modelId});
            seen.add(key);
          }
          this.db.prepare("INSERT INTO archived_model_presets VALUES(?)").run(id);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private parseProject(row: Record<string, unknown>): ProjectRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      rootPath: String(row.root_path),
      driverType: "local-windows",
      zonePolicy: JSON.parse(String(row.zone_policy_json)) as ZonePolicy,
      activeSessionId: row.active_session_id ? String(row.active_session_id) : null,
      createdAt: Number(row.created_at),
    };
  }

  private parseSession(row: Record<string, unknown>): SessionRecord {
    return {
      preferredAgentId: row.preferred_agent_id == null ? undefined : String(row.preferred_agent_id) || null,
      revision: Number(row.revision ?? 0),
      workflow: row.workflow_json ? JSON.parse(String(row.workflow_json)) : undefined,
      id: String(row.id),
      projectId: String(row.project_id),
      title: String(row.title),
      activeNodeId: row.active_node_id ? String(row.active_node_id) : null,
      activeBranchName: String(row.active_branch_name),
      createdAt: Number(row.created_at),
    };
  }
  setReplyModel(sessionId: string, agentId: string | null): SessionRecord {
    this.db.prepare("UPDATE sessions SET preferred_agent_id=? WHERE id=?").run(agentId ?? "", sessionId);
    return this.getSession(sessionId)!;
  }
  taskMaterials(sessionId:string):string {
    return this.db.prepare("SELECT name,hash,contents FROM wb_attachments a WHERE session_id=? AND rowid=(SELECT max(rowid) FROM wb_attachments WHERE session_id=a.session_id AND name=a.name) ORDER BY name").all(sessionId).map(r=>"[附件 "+r.name+" sha256="+r.hash+"]\n"+r.contents).join("\n\n");
  }

  private parseNode(row: Record<string, unknown>): TurnNode {
    return {
      stageAtStart: row.stage_at_start ? String(row.stage_at_start) : undefined,
      id: String(row.id),
      sessionId: String(row.session_id),
      parentId: row.parent_id ? String(row.parent_id) : null,
      secondaryParentIds: row.secondary_parent_ids_json
        ? (JSON.parse(String(row.secondary_parent_ids_json)) as string[])
        : undefined,
      branchName: String(row.branch_name),
      kind: row.kind as TurnNode["kind"],
      status: row.status as TurnNode["status"],
      agentName: row.agent_name ? String(row.agent_name) : undefined,
      userPrompt: String(row.user_prompt),
      contextManifest: JSON.parse(String(row.context_manifest_json)) as ContextManifest,
      zoneOverride: row.zone_override_json
        ? (JSON.parse(String(row.zone_override_json)) as ZoneRule[])
        : undefined,
      capsule: row.capsule_json ? (JSON.parse(String(row.capsule_json)) as TurnCapsule) : undefined,
      codeState: row.code_state_json
        ? (JSON.parse(String(row.code_state_json)) as TurnCodeState)
        : undefined,
      usage: row.usage_json ? (JSON.parse(String(row.usage_json)) as TurnUsage) : undefined,
      multiAgent: row.multi_agent_json
        ? (JSON.parse(String(row.multi_agent_json)) as CollectiveDecisionRecord)
        : undefined,
      errorMessage: row.error_message ? String(row.error_message) : undefined,
      createdAt: Number(row.created_at),
      completedAt: row.completed_at !== null && row.completed_at !== undefined ? Number(row.completed_at) : undefined,
    };
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM projects ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.parseProject(r));
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.parseProject(row) : null;
  }

  getProjectByRootPath(rootPath: string): ProjectRecord | null {
    const row = this.db.prepare("SELECT * FROM projects WHERE lower(root_path) = lower(?)").get(rootPath) as
      | Record<string, unknown>
      | undefined;
    return row ? this.parseProject(row) : null;
  }

  insertProject(project: ProjectRecord): void {
    this.db
      .prepare(
        `INSERT INTO projects (id, name, root_path, driver_type, zone_policy_json, active_session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.name,
        project.rootPath,
        project.driverType,
        JSON.stringify(project.zonePolicy),
        project.activeSessionId,
        project.createdAt,
      );
  }

  updateProjectPolicy(projectId: string, policy: ZonePolicy): void {
    this.db
      .prepare("UPDATE projects SET zone_policy_json = ? WHERE id = ?")
      .run(JSON.stringify(policy), projectId);
  }

  updateProjectActiveSession(projectId: string, sessionId: string): void {
    this.db
      .prepare("UPDATE projects SET active_session_id = ? WHERE id = ?")
      .run(sessionId, projectId);
  }

  listSessions(projectId: string): SessionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE project_id = ? ORDER BY created_at DESC")
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.parseSession(r));
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.parseSession(row) : null;
  }

  insertSession(session: SessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, title, active_node_id, active_branch_name, created_at, workflow_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.projectId,
        session.title,
        session.activeNodeId,
        session.activeBranchName,
        session.createdAt,
        session.workflow ? JSON.stringify(session.workflow) : null,
      );
  }

  updateSessionActive(sessionId: string, activeNodeId: string | null, branchName: string): void {
    this.db
      .prepare("UPDATE sessions SET active_node_id = ?, active_branch_name = ? WHERE id = ?")
      .run(activeNodeId, branchName, sessionId);
  }

  listTurnNodes(sessionId: string): TurnNode[] {
    const rows = this.db
      .prepare("SELECT * FROM turn_nodes WHERE session_id = ? ORDER BY created_at ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.parseNode(r));
  }

  getTurnNode(nodeId: string): TurnNode | null {
    const row = this.db.prepare("SELECT * FROM turn_nodes WHERE id = ?").get(nodeId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.parseNode(row) : null;
  }

  insertTurnNode(node: TurnNode): void {
    this.db
      .prepare(
        `INSERT INTO turn_nodes (
          id, session_id, parent_id, secondary_parent_ids_json, branch_name, kind, status,
          agent_name, user_prompt, context_manifest_json, zone_override_json, capsule_json,
          code_state_json, usage_json, multi_agent_json, error_message, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        node.id,
        node.sessionId,
        node.parentId,
        node.secondaryParentIds ? JSON.stringify(node.secondaryParentIds) : null,
        node.branchName,
        node.kind,
        node.status,
        node.agentName ?? null,
        node.userPrompt,
        JSON.stringify(node.contextManifest),
        node.zoneOverride ? JSON.stringify(node.zoneOverride) : null,
        node.capsule ? JSON.stringify(node.capsule) : null,
        node.codeState ? JSON.stringify(node.codeState) : null,
        node.usage ? JSON.stringify(node.usage) : null,
        node.multiAgent ? JSON.stringify(node.multiAgent) : null,
        node.errorMessage ?? null,
        node.createdAt,
        node.completedAt ?? null,
      );
  }

  updateTurnNode(node: TurnNode): void {
    this.db
      .prepare(
        `UPDATE turn_nodes SET
          secondary_parent_ids_json = ?,
          status = ?,
          agent_name = ?,
          capsule_json = ?,
          code_state_json = ?,
          usage_json = ?,
          multi_agent_json = ?,
          error_message = ?,
          completed_at = ?
        WHERE id = ?`,
      )
      .run(
        node.secondaryParentIds ? JSON.stringify(node.secondaryParentIds) : null,
        node.status,
        node.agentName ?? null,
        node.capsule ? JSON.stringify(node.capsule) : null,
        node.codeState ? JSON.stringify(node.codeState) : null,
        node.usage ? JSON.stringify(node.usage) : null,
        node.multiAgent ? JSON.stringify(node.multiAgent) : null,
        node.errorMessage ?? null,
        node.completedAt ?? null,
        node.id,
      );
  }

  insertTurnMessages(records: TurnMessageRecord[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO turn_messages (id, node_id, seq, role, payload_json, file_hashes_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const rec of records) {
      stmt.run(
        rec.id,
        rec.nodeId,
        rec.seq,
        rec.role,
        JSON.stringify(rec.payload),
        rec.fileHashes ? JSON.stringify(rec.fileHashes) : null,
        rec.createdAt,
      );
    }
  }

  getMessagesForNodes(nodeIds: string[]): Map<string, TurnMessageRecord[]> {
    const out = new Map<string, TurnMessageRecord[]>();
    if (nodeIds.length === 0) return out;
    const placeholders = nodeIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM turn_messages WHERE node_id IN (${placeholders}) ORDER BY seq ASC`,
      )
      .all(...nodeIds) as Array<Record<string, unknown>>;

    for (const row of rows) {
      const nodeId = String(row.node_id);
      const list = out.get(nodeId) ?? [];
      list.push({
        id: String(row.id),
        nodeId,
        seq: Number(row.seq),
        role: row.role as TurnMessageRecord["role"],
        payload: JSON.parse(String(row.payload_json)),
        fileHashes: row.file_hashes_json
          ? (JSON.parse(String(row.file_hashes_json)) as Record<string, string>)
          : undefined,
        createdAt: Number(row.created_at),
      });
      out.set(nodeId, list);
    }
    return out;
  }

  getDeepSeekSettings(): DeepSeekSettings {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = 'deepseek'").get() as
      | { value_json: string }
      | undefined;
    if (!row) return { ...DEFAULT_DEEPSEEK_SETTINGS };
    try {
      return { ...DEFAULT_DEEPSEEK_SETTINGS, ...(JSON.parse(row.value_json) as Partial<DeepSeekSettings>) };
    } catch {
      return { ...DEFAULT_DEEPSEEK_SETTINGS };
    }
  }

  saveDeepSeekSettings(partial: Partial<DeepSeekSettings> & { clearApiKey?: boolean }): DeepSeekSettings {
    const prev = this.getDeepSeekSettings();
    const next: DeepSeekSettings = {
      apiKey: partial.clearApiKey
        ? ""
        : partial.apiKey && partial.apiKey.trim().length > 0
          ? partial.apiKey.trim()
          : prev.apiKey,
      baseUrl: partial.baseUrl?.trim() || prev.baseUrl,
      modelId: partial.modelId?.trim() || prev.modelId,
      thinkingEnabled:
        typeof partial.thinkingEnabled === "boolean" ? partial.thinkingEnabled : prev.thinkingEnabled,
      maxSteps:
        typeof partial.maxSteps === "number" && Number.isFinite(partial.maxSteps)
          ? Math.max(0, Math.floor(partial.maxSteps))
          : (prev.maxSteps ?? 0),
    };
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json) VALUES ('deepseek', ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(JSON.stringify(next));
    return next;
  }

  private parseAgentProfile(row: Record<string, unknown>): AgentProfile {
    return {
      id: String(row.id),
      name: String(row.name),
      enabled: Boolean(row.enabled),
      provider: row.provider as AgentProviderKind,
      apiKey: String(row.api_key ?? ""),
      baseUrl: String(row.base_url ?? ""),
      modelId: String(row.model_id ?? ""),
      cliCommand: row.cli_command ? String(row.cli_command) : undefined,
      cliArgs: row.cli_args_json ? (JSON.parse(String(row.cli_args_json)) as string[]) : undefined,
      thinkingEnabled: Boolean(row.thinking_enabled),
      reasoningEffort: isCodexReasoningEffort(row.reasoning_effort) ? row.reasoning_effort : undefined,
      maxSteps: Number(row.max_steps ?? 0),
      roles: JSON.parse(String(row.roles_json || "[]")) as AgentRole[],
      weight: Number(row.weight ?? 1),
      systemPromptSuffix: row.system_prompt_suffix ? String(row.system_prompt_suffix) : undefined,
      createdAt: Number(row.created_at),
    };
  }

  private insertAgentProfile(agent: AgentProfile): void {
    this.db
      .prepare(
        `INSERT INTO agent_profiles (
          id, name, enabled, provider, api_key, base_url, model_id, cli_command, cli_args_json,
          thinking_enabled, reasoning_effort, max_steps, roles_json, weight, system_prompt_suffix, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        agent.id,
        agent.name,
        agent.enabled ? 1 : 0,
        agent.provider,
        agent.apiKey,
        agent.baseUrl,
        agent.modelId,
        agent.cliCommand ?? null,
        agent.cliArgs ? JSON.stringify(agent.cliArgs) : null,
        agent.thinkingEnabled ? 1 : 0,
        agent.reasoningEffort ?? null,
        agent.maxSteps ?? 0,
        JSON.stringify(agent.roles),
        agent.weight,
        agent.systemPromptSuffix ?? null,
        agent.createdAt,
      );
  }

  listAgentProfiles(): AgentProfile[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_profiles WHERE id NOT IN (SELECT profile_id FROM archived_model_presets) ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.parseAgentProfile(r));
  }

  getAgentProfile(id: string): AgentProfile | null {
    const row = this.db.prepare("SELECT * FROM agent_profiles WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.parseAgentProfile(row) : null;
  }

  createAgentProfile(input: CreateAgentProfileInput): AgentProfile {
    if (input.reasoningEffort !== undefined && !isCodexReasoningEffort(input.reasoningEffort)) {
      throw new Error("无效的 Codex effort。");
    }
    const roles = input.roles?.length ? input.roles : (["analyst", "developer", "reviewer", "arbiter"] as AgentRole[]);
    const profile: AgentProfile = {
      id: uuidv7(),
      name: input.name.trim() || "Unnamed Agent",
      enabled: input.enabled ?? true,
      provider: input.provider,
      apiKey: input.apiKey?.trim() ?? "",
      baseUrl: input.baseUrl.trim(),
      modelId: input.modelId.trim(),
      cliCommand: input.cliCommand?.trim() || undefined,
      cliArgs: input.cliArgs?.map((s) => s.trim()).filter(Boolean),
      thinkingEnabled: Boolean(input.thinkingEnabled),
      reasoningEffort: input.provider === "openai-codex" ? input.reasoningEffort : undefined,
      maxSteps:
        typeof input.maxSteps === "number" && Number.isFinite(input.maxSteps)
          ? Math.max(0, Math.floor(input.maxSteps))
          : 0,
      roles,
      weight:
        typeof input.weight === "number" && Number.isFinite(input.weight) && input.weight > 0
          ? input.weight
          : 1.0,
      systemPromptSuffix: input.systemPromptSuffix?.trim() || undefined,
      createdAt: Date.now(),
    };
    this.insertAgentProfile(profile);
    return profile;
  }

  updateAgentProfile(id: string, partial: UpdateAgentProfileInput): AgentProfile {
    const prev = this.getAgentProfile(id);
    if (!prev) throw new Error(`Agent profile not found: ${id}`);
    if (partial.reasoningEffort != null && !isCodexReasoningEffort(partial.reasoningEffort)) {
      throw new Error("无效的 Codex effort。");
    }
    const provider = partial.provider ?? prev.provider;
    const next: AgentProfile = {
      id: prev.id,
      name: partial.name !== undefined ? partial.name.trim() || prev.name : prev.name,
      enabled: typeof partial.enabled === "boolean" ? partial.enabled : prev.enabled,
      provider,
      apiKey: partial.clearApiKey
        ? ""
        : partial.apiKey && partial.apiKey.trim().length > 0
          ? partial.apiKey.trim()
          : prev.apiKey,
      baseUrl: partial.baseUrl !== undefined ? partial.baseUrl.trim() : prev.baseUrl,
      modelId: partial.modelId !== undefined ? partial.modelId.trim() : prev.modelId,
      cliCommand:
        partial.cliCommand !== undefined ? partial.cliCommand.trim() || undefined : prev.cliCommand,
      cliArgs:
        partial.cliArgs !== undefined
          ? partial.cliArgs.map((s) => s.trim()).filter(Boolean)
          : prev.cliArgs,
      thinkingEnabled:
        typeof partial.thinkingEnabled === "boolean"
          ? partial.thinkingEnabled
          : prev.thinkingEnabled,
      reasoningEffort: provider === "openai-codex"
        ? (partial.reasoningEffort === undefined ? prev.reasoningEffort : partial.reasoningEffort ?? undefined)
        : undefined,
      maxSteps:
        typeof partial.maxSteps === "number" && Number.isFinite(partial.maxSteps)
          ? Math.max(0, Math.floor(partial.maxSteps))
          : (prev.maxSteps ?? 0),
      roles: partial.roles?.length ? partial.roles : prev.roles,
      weight:
        typeof partial.weight === "number" && Number.isFinite(partial.weight) && partial.weight > 0
          ? partial.weight
          : prev.weight,
      systemPromptSuffix:
        partial.systemPromptSuffix !== undefined
          ? partial.systemPromptSuffix.trim() || undefined
          : prev.systemPromptSuffix,
      createdAt: prev.createdAt,
    };

    this.db
      .prepare(
        `UPDATE agent_profiles SET
          name = ?, enabled = ?, provider = ?, api_key = ?, base_url = ?, model_id = ?,
          cli_command = ?, cli_args_json = ?,
          thinking_enabled = ?, reasoning_effort = ?, max_steps = ?, roles_json = ?, weight = ?, system_prompt_suffix = ?
        WHERE id = ?`,
      )
      .run(
        next.name,
        next.enabled ? 1 : 0,
        next.provider,
        next.apiKey,
        next.baseUrl,
        next.modelId,
        next.cliCommand ?? null,
        next.cliArgs ? JSON.stringify(next.cliArgs) : null,
        next.thinkingEnabled ? 1 : 0,
        next.reasoningEffort ?? null,
        next.maxSteps ?? 0,
        JSON.stringify(next.roles),
        next.weight,
        next.systemPromptSuffix ?? null,
        next.id,
      );
    return next;
  }

  deleteAgentProfile(id: string): boolean {
    const res = this.db.prepare("DELETE FROM agent_profiles WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  getOAuthCredential(providerId: string): string | null {
    const row = this.db
      .prepare("SELECT credential_json FROM oauth_credentials WHERE provider_id = ?")
      .get(providerId) as { credential_json: string } | undefined;
    return row ? row.credential_json : null;
  }

  setOAuthCredential(providerId: string, credentialJson: string): void {
    this.db
      .prepare(
        `INSERT INTO oauth_credentials (provider_id, credential_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           credential_json = excluded.credential_json,
           updated_at = excluded.updated_at`,
      )
      .run(providerId, credentialJson, Date.now());
  }

  deleteOAuthCredential(providerId: string): void {
    this.db.prepare("DELETE FROM oauth_credentials WHERE provider_id = ?").run(providerId);
  }

  listOAuthCredentials(): Array<{ providerId: string; credentialJson: string }> {
    const rows = this.db
      .prepare("SELECT provider_id, credential_json FROM oauth_credentials")
      .all() as Array<{ provider_id: string; credential_json: string }>;
    return rows.map((r) => ({
      providerId: r.provider_id,
      credentialJson: r.credential_json,
    }));
  }
}
