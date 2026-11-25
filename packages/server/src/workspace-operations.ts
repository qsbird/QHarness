import type {
  CollectiveDecisionRecord,
  OperationInput,
  OperationPreview,
  TurnAnchor,
  TurnNode,
  WsServerEvent,
} from "@qharness/shared";
import { ZoneResolver } from "@qharness/zone-engine";
import type { LocalWindowsRuntime } from "@qharness/runtime-daemon";
import { uuidv7 } from "./db.js";
import {
  blobOf,
  diskContents,
  OperationError,
  replaceChecked,
  validateRelativePath,
} from "./operation-files.js";
import type { SessionTreeService } from "./session-tree-service.js";
import { runCandidateChecks } from "./multi-agent-orchestrator.js";
import { replaceSelection } from "./selected-edit.js";

interface Journal {
  replacement?: string;
  decision?: CollectiveDecisionRecord;
  view: OperationPreview;
  beforeTree: string;
  writes: { path: string; before: string | null; after: string | null }[];
}
const reject = (message: string): never => {
  throw new OperationError(message);
};
function post(n: TurnNode) {
  return n.codeState?.postTreeHash || reject("Missing historical snapshot: " + n.id);
}
function pre(n: TurnNode) {
  return n.codeState?.preTreeHash || reject("Missing initial snapshot: " + n.id);
}

export class WorkspaceOperations {
  private readonly locks = new Map<string, Promise<unknown>>();
  constructor(
    private readonly service: SessionTreeService,
    private readonly emit: (event: WsServerEvent) => void,
  ) {
    this.db.db.exec(
      "CREATE TABLE IF NOT EXISTS workspace_operations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), source_id TEXT NOT NULL, status TEXT NOT NULL, journal TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_qh_op_src ON workspace_operations(session_id,source_id);",
    );
  }
  private get db() {
    return this.service.db;
  }
  private node(sessionId: string, id: string | null | undefined) {
    const n = id ? this.db.getTurnNode(id) : null;
    if (!n || n.sessionId !== sessionId) throw new OperationError("Unknown node in this task", 404);
    return n;
  }
  private ancestors(sessionId: string, id: string) {
    const byId = new Map(this.db.listTurnNodes(sessionId).map((n) => [n.id, n]));
    const seen = new Set<string>(),
      todo = [id];
    while (todo.length) {
      const n = byId.get(todo.pop()!);
      if (!n || seen.has(n.id)) continue;
      seen.add(n.id);
      if (n.parentId) todo.push(n.parentId);
      if (n.capsule?.operation?.includeCode) todo.push(...(n.secondaryParentIds ?? []));
    }
    return seen;
  }
  private async serialize<T>(key: string, fn: () => Promise<T>) {
    const run = (this.locks.get(key) ?? Promise.resolve()).then(fn, fn);
    this.locks.set(key, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === run) this.locks.delete(key);
    }
  }
  private store(journal: Journal) {
    const v = journal.view;
    this.db.db
      .prepare(
        "INSERT INTO workspace_operations(id,session_id,source_id,status,journal) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,journal=excluded.journal",
      )
      .run(v.operationId, v.sessionId, v.sourceNodeId, v.status, JSON.stringify(journal));
    return v;
  }
  private read(sessionId: string, id: string): Journal {
    const row = this.db.db
      .prepare("SELECT journal FROM workspace_operations WHERE session_id=? AND id=?")
      .get(sessionId, id);
    if (!row) throw new OperationError("Unknown operation", 404);
    return JSON.parse(String(row.journal));
  }
  get(sessionId: string, id: string) {
    return this.read(sessionId, id).view;
  }
  interrupted(sessionId: string) {
    const row = this.db.db
      .prepare("SELECT id FROM workspace_operations WHERE session_id=? AND status='applying' LIMIT 1")
      .get(sessionId);
    return row ? String(row.id) : undefined;
  }
  async baselineStatus(sessionId: string) {
    const { session, project } = this.service.getSessionOrThrow(sessionId);
    const tree = session.activeNodeId
      ? this.db.getTurnNode(session.activeNodeId)?.codeState?.postTreeHash
      : null;
    return { available: !!tree && (await this.service.getRuntime(project).shadowGit.hasTree(tree)) };
  }
  list(sessionId: string, nodeId: string | null) {
    const sql =
      "SELECT journal FROM workspace_operations WHERE session_id=?" +
      (nodeId ? " AND source_id=?" : "") +
      " ORDER BY rowid DESC";
    return this.db.db
      .prepare(sql)
      .all(sessionId, ...(nodeId ? [nodeId] : []))
      .map((r) => (JSON.parse(String(r.journal)) as Journal).view);
  }
  private resolver(sessionId: string, nodeId: string) {
    const { project } = this.service.getSessionOrThrow(sessionId);
    return new ZoneResolver(
      project.zonePolicy,
      this.service.resolveEffectiveBranchOverrides(sessionId, nodeId),
    );
  }
  async file(sessionId: string, id: string, side: "old" | "new", path: string) {
    validateRelativePath(path);
    if (side !== "old" && side !== "new") throw new OperationError("Expected side old or new", 400);
    const node = this.node(sessionId, id),
      treeHash = side === "old" ? pre(node) : post(node);
    if (!this.resolver(sessionId, id).isSnapshotTracked(path, false))
      throw new OperationError("File outside historical readable scope", 403);
    const git = this.service.getRuntime(this.service.getSessionOrThrow(sessionId).project).shadowGit;
    const blobHash = await git.blobAt(treeHash, path);
    if (!blobHash) throw new OperationError("File absent on this side of revision", 404);
    const bytes = await git.readObject(blobHash),
      binary = bytes.includes(0);
    return { path, side, treeHash, blobHash, binary, content: binary ? "" : bytes.toString("utf8") };
  }
  private conclusion(source: TurnNode) {
    const selected = this.service.discussions.selected(source.id);
    if (selected) {
      const { text, ...selection } = selected;
      return { conclusion: text, selection };
    }
    const messages = this.db.getMessagesForNodes([source.id]).get(source.id) ?? [];
    const text = messages
      .filter((m) => m.role === "assistant")
      .map((m) => {
        const payload = m.payload as { content?: string | { type: string; text?: string }[] };
        return typeof payload?.content === "string"
          ? payload.content
          : Array.isArray(payload?.content)
            ? payload.content
                .filter((x) => x.type === "text")
                .map((x) => x.text ?? "")
                .join("")
            : "";
      })
      .filter(Boolean)
      .join("\n\n");
    return { conclusion: text || source.capsule?.summary || source.userPrompt };
  }
  async preview(sessionId: string, input: OperationInput): Promise<OperationPreview> {
    if (!["merge", "undo", "adopt_candidate", "apply_to_project"].includes(input.kind))
      throw new OperationError("Unknown operation kind", 400);
    const { session, project } = this.service.getSessionOrThrow(sessionId);
    const source = this.node(sessionId, input.sourceNodeId),
      target = this.node(sessionId, input.targetNodeId ?? session.activeNodeId);
    const runtime = await this.service.getTaskRuntime(sessionId),
      git = runtime.shadowGit;
    const history = this.service.getAncestorChain(sessionId, source.id);
    let base = post(source),
      incoming = post(source),
      destination = post(target);
    const includeCode = input.kind !== "merge" || input.includeCode === true;
    if (input.kind === "undo") {
      if (!this.ancestors(sessionId, target.id).has(source.id))
        reject("The target did not inherit this code change");
      if (pre(source) === post(source)) reject("This turn has no code change to undo");
      incoming = pre(source);
    } else if (input.kind === "merge") {
      if (source.id === target.id) reject("Cannot merge a node into itself");
      const ancestors = this.ancestors(sessionId, target.id);
      const sourceAncestors = this.ancestors(sessionId, source.id);
      const common = this.db
        .listTurnNodes(sessionId)
        .reverse()
        .find((n) => ancestors.has(n.id) && sourceAncestors.has(n.id));
      if (!common) reject("Branches do not share a recorded code baseline");
      base = post(common!);
      if (includeCode && ancestors.has(source.id)) reject("Target already includes this code source");
    } else if (input.kind === "adopt_candidate") {
      if (!input.decisionNodeId) throw new OperationError("Candidate decision is required", 400);
      const decision = this.node(sessionId, input.decisionNodeId);
      this.service.adoptCandidateMetadata(decision.id, source.id);
      base = pre(decision);
    } else {
      base = post(history.filter((n) => n.kind === "checkpoint").at(-1) ?? history[0] ?? source);
      destination = await this.service
        .getRuntime(project)
        .snapshotCapture(
          project.zonePolicy,
          this.service.resolveEffectiveBranchOverrides(sessionId, target.id),
        );
    }
    const result = includeCode
      ? await git.mergeTrees(base, destination, incoming, runtime.scratchTmpDir)
      : { tree: destination, conflicts: [] };
    const conflictDetails = await Promise.all(
      result.conflicts.map(async (path) => ({
        path,
        baseBlob: await git.blobAt(base, path),
        targetBlob: await git.blobAt(destination, path),
        sourceBlob: await git.blobAt(incoming, path),
      })),
    );
    const evidence = history
      .flatMap((n) =>
        n.multiAgent
          ? [
              ...(n.multiAgent.adoptedChecks ?? []),
              ...(n.multiAgent.candidates ?? []).flatMap((c) => c.checks ?? []),
            ]
          : [],
      )
      .filter((c) => c.treeHash === result.tree);
    return this.prepare(runtime, {
      operationId: uuidv7(),
      sessionId,
      kind: input.kind,
      sourceNodeId: source.id,
      targetNodeId: target.id,
      decisionNodeId: input.decisionNodeId,
      includeCode,
      baseTree: base,
      targetTree: destination,
      sourceTree: incoming,
      resultTree: result.tree,
      expectedHead: this.node(sessionId, session.activeNodeId).id,
      expectedRevision: session.revision ?? 0,
      diffs: await git.diff(destination, result.tree),
      conflicts: result.conflicts,
      conflictDetails,
      ...this.conclusion(source),
      checks: evidence,
      status: result.conflicts.length ? "conflict" : "preview",
      createdAt: Date.now(),
    });
  }
  async proposeEdit(
    sessionId: string,
    nodeId: string,
    tree: string,
    anchor?: TurnAnchor,
    replacement?: string,
  ) {
    const { session } = this.service.getSessionOrThrow(sessionId);
    if (session.activeNodeId !== nodeId) reject("Proposal no longer at working position");
    const node = this.node(sessionId, nodeId),
      base = post(node);
    const runtime = await this.service.getTaskRuntime(sessionId),
      diffs = await runtime.shadowGit.diff(base, tree);
    if (!diffs.length) reject("The proposed edit produced no changes");
    const journal = await this.plan(runtime, {
      operationId: uuidv7(),
      sessionId,
      kind: "edit_proposal",
      sourceNodeId: nodeId,
      targetNodeId: nodeId,
      includeCode: true,
      baseTree: base,
      targetTree: base,
      sourceTree: tree,
      resultTree: tree,
      expectedHead: nodeId,
      expectedRevision: session.revision ?? 0,
      diffs,
      conflicts: [],
      conflictDetails: [],
      anchor,
      conclusion: node.userPrompt,
      status: "preview",
      createdAt: Date.now(),
    });
    journal.replacement = replacement;
    return this.store(journal);
  }
  private async prepare(runtime: LocalWindowsRuntime, view: OperationPreview) {
    return this.store(await this.plan(runtime, view));
  }
  private async plan(runtime: LocalWindowsRuntime, view: OperationPreview): Promise<Journal> {
    const { sessionId, expectedHead, kind } = view;
    const beforeTree =
      kind === "apply_to_project" || kind === "edit_proposal"
        ? view.targetTree
        : post(this.node(sessionId, expectedHead));
    const git = runtime.shadowGit,
      resolver = this.resolver(sessionId, view.targetNodeId);
    const writes = await Promise.all(
      (await git.diffFiles(beforeTree, view.resultTree)).map(async (f) => {
        validateRelativePath(f.path);
        if (!resolver.isCommitEligible(f.path))
          throw new OperationError("Path is not writable: " + f.path, 403);
        return {
          path: f.path,
          before: await git.blobAt(beforeTree, f.path),
          after: await git.blobAt(view.resultTree, f.path),
        };
      }),
    );
    this.checkRelease(view);
    return { view, beforeTree, writes };
  }
  async refreshEdit(sessionId: string, id: string) {
    const old = this.read(sessionId, id),
      original = old.view;
    if (
      original.kind !== "edit_proposal" ||
      !["preview", "conflict"].includes(original.status) ||
      !original.anchor ||
      old.replacement === undefined
    )
      throw new OperationError("This proposal cannot be relocated");
    const { session, project } = this.service.getSessionOrThrow(sessionId),
      node = this.node(sessionId, original.sourceNodeId);
    if (
      session.activeNodeId !== node.id ||
      this.db
        .listTurnNodes(sessionId)
        .some((n) => n.parentId === node.id || n.secondaryParentIds?.includes(node.id))
    )
      reject("This proposal already has successors or the working position changed");
    const anchor = original.anchor,
      rt = await this.service.getTaskRuntime(sessionId);
    const origin = await this.file(sessionId, anchor.originNodeId, anchor.side, anchor.path);
    if (origin.blobHash !== anchor.blobHash || origin.binary)
      reject("The original anchor is unavailable");
    const current = await rt.snapshotCapture(
      project.zonePolicy,
      this.service.resolveEffectiveBranchOverrides(sessionId, node.id),
    );
    const blob = await rt.shadowGit.blobAt(current, anchor.path);
    if (!blob) reject("The selected file has been deleted");
    const bytes = await rt.shadowGit.readObject(blob!);
    if (bytes.includes(0)) reject("Binary file cannot be edited by line");
    const changed = replaceSelection(bytes.toString("utf8"), origin.content, anchor, old.replacement);
    const tree = await rt.shadowGit.withBlobs(current, {
      [anchor.path]: await rt.shadowGit.storeBlob(Buffer.from(changed)),
    });
    const next = await this.plan(rt, {
      ...original,
      operationId: uuidv7(),
      baseTree: current,
      targetTree: current,
      resultTree: tree,
      sourceTree: tree,
      diffs: await rt.snapshotDiff(current, tree),
      status: "preview",
      conflicts: [],
      createdAt: Date.now(),
      expectedRevision: session.revision ?? 0,
    });
    next.replacement = old.replacement;
    this.db.db.exec("BEGIN IMMEDIATE");
    try {
      old.view.status = "discarded";
      this.store(old);
      this.store(next);
      if (node.contextManifest.turn) {
        node.contextManifest.turn.operationId = next.view.operationId;
        this.db.db
          .prepare("UPDATE turn_nodes SET context_manifest_json=? WHERE id=?")
          .run(JSON.stringify(node.contextManifest), node.id);
      }
      this.emit({
        type: "tree_updated",
        sessionId,
        nodes: this.db.listTurnNodes(sessionId),
        activeNodeId: node.id,
      });
      this.db.db.exec("COMMIT");
    } catch (error) {
      this.db.db.exec("ROLLBACK");
      throw error;
    }
    return next.view;
  }
  private checkRelease(v: OperationPreview) {
    if (v.kind !== "apply_to_project") return;
    const prefix = "缺少目标版本的通过记录：";
    v.conflicts = v.conflicts.filter((c) => !c.startsWith(prefix));
    for (const check of this.db.getSession(v.sessionId)?.workflow?.preset.checks ?? []) {
      if (
        !v.checks?.some(
          (c) =>
            c.command === check.command &&
            c.name === check.name &&
            c.treeHash === v.resultTree &&
            c.exitCode === 0 &&
            !c.validationError,
        )
      )
        v.conflicts.push(prefix + check.name);
    }
    v.status = v.conflicts.length ? "conflict" : "preview";
  }
  async verify(sessionId: string, id: string) {
    const j = this.read(sessionId, id),
      v = j.view,
      { session, project } = this.service.getSessionOrThrow(sessionId);
    if (
      v.kind !== "apply_to_project" ||
      v.conflictDetails.length ||
      !["conflict", "preview"].includes(v.status)
    )
      reject("This preview cannot be verified");
    const checks = session.workflow?.preset.checks ?? [];
    const isolated = await this.service.createIsolatedRuntime(sessionId, uuidv7(), v.resultTree);
    v.checks = await runCandidateChecks(
      isolated,
      v.resultTree,
      checks,
      project.zonePolicy,
      this.service.resolveEffectiveBranchOverrides(sessionId, v.sourceNodeId),
    );
    this.checkRelease(v);
    return this.store(j);
  }
  async discard(sessionId: string, id: string) {
    const { project } = this.service.getSessionOrThrow(sessionId);
    return this.serialize(project.id, async () => {
      const j = this.read(sessionId, id);
      if (j.view.status === "applied" || j.view.status === "applying")
        reject("Operation already started");
      j.view.status = "discarded";
      return this.store(j);
    });
  }
  async conflictContents(sessionId: string, id: string, path: string) {
    const view = this.get(sessionId, id);
    const entry = view.conflictDetails.find((x) => x.path === path);
    if (!entry) throw new OperationError("Unknown conflict path", 404);
    const git = this.service.getRuntime(this.service.getSessionOrThrow(sessionId).project).shadowGit;
    const text = async (hash: string | null) => {
      if (!hash) return null;
      const bytes = await git.readObject(hash);
      return { binary: bytes.includes(0), content: bytes.includes(0) ? "" : bytes.toString("utf8") };
    };
    return {
      base: await text(entry.baseBlob),
      target: await text(entry.targetBlob),
      source: await text(entry.sourceBlob),
    };
  }
  async resolve(
    sessionId: string,
    id: string,
    resolutions: Record<string, "target" | "source" | { text: string }>,
  ) {
    const view = this.get(sessionId, id);
    if (view.status !== "conflict") reject("Preview has no unresolved conflicts");
    const { session } = this.service.getSessionOrThrow(sessionId);
    if (session.activeNodeId !== view.expectedHead || (session.revision ?? 0) !== view.expectedRevision)
      reject("Preview has expired");
    const rt = await this.service.getTaskRuntime(sessionId),
      git = rt.shadowGit;
    const replacements = Object.create(null) as Record<string, string | null>;
    for (const [path, choice] of Object.entries(resolutions)) {
      const detail = view.conflictDetails.find((d) => d.path === path);
      if (!detail) throw new OperationError("Unknown conflict path", 400);
      if (choice === "source") replacements[path] = detail.sourceBlob;
      else if (choice === "target") replacements[path] = detail.targetBlob;
      else if (choice && typeof choice === "object" && typeof choice.text === "string")
        replacements[path] = await git.storeBlob(Buffer.from(choice.text));
      else throw new OperationError("Invalid conflict resolution", 400);
    }
    const resultTree = await git.withBlobs(view.resultTree, replacements);
    const conflicts = view.conflicts.filter((p) => !(p in replacements));
    return this.prepare(rt, {
      ...view,
      operationId: uuidv7(),
      createdAt: Date.now(),
      resultTree,
      conflicts,
      status: conflicts.length ? "conflict" : "preview",
      conflictDetails: view.conflictDetails.filter((d) => !(d.path in replacements)),
      diffs: await git.diff(view.targetTree, resultTree),
    });
  }
  async apply(sessionId: string, id: string): Promise<OperationPreview> {
    const { project } = this.service.getSessionOrThrow(sessionId);
    return this.serialize(project.id, async () => {
      const j = this.read(sessionId, id),
        v = j.view;
      if (v.status === "applied") return v;
      if (v.status !== "preview" && v.status !== "applying") reject("Operation is " + v.status);
      const session = this.service.getSessionOrThrow(sessionId).session;
      if (session.activeNodeId !== v.expectedHead || (session.revision ?? 0) !== v.expectedRevision)
        reject("Operation preview is stale; preview again");
      const other = this.db.db
        .prepare(
          "SELECT w.id FROM workspace_operations w JOIN sessions s ON s.id=w.session_id WHERE w.status='applying' AND w.id<>? AND (w.session_id=? OR (?='apply_to_project' AND s.project_id=? AND json_extract(w.journal,'$.view.kind')='apply_to_project'))",
        )
        .get(id, sessionId, v.kind, project.id);
      if (other) reject("An interrupted operation requires recovery: " + other.id);
      const runtime = await this.service.getTaskRuntime(sessionId);
      const projectScope = v.kind === "apply_to_project",
        root = projectScope ? project.rootPath : runtime.realRootPath;
      const git = runtime.shadowGit,
        resolver = this.resolver(sessionId, v.targetNodeId),
        resuming = v.status === "applying";
      if (!projectScope && !resuming) {
        const physical = await runtime.snapshotCapture(
          project.zonePolicy,
          this.service.resolveEffectiveBranchOverrides(sessionId, v.expectedHead),
        );
        if (physical !== j.beforeTree) {
          if (v.kind === "edit_proposal") {
            v.status = "conflict";
            v.conflicts = ["选区版本已变化，请重新定位并预览。"];
            this.store(j);
            this.emit({ type: "workspace_updated", sessionId, reason: "proposal_changed" });
          }
          reject("Task files changed after the preview. Preserve the edit and preview again.");
        }
      }
      const allowed = () =>
        j.writes.forEach((w) => {
          if (!resolver.isCommitEligible(w.path))
            throw new OperationError("Path is no longer writable: " + w.path, 403);
          const actual = blobOf(diskContents(root, w.path));
          if (actual !== w.before && !(resuming && actual === w.after))
            reject("File diverged: " + w.path);
        });
      allowed();
      if (v.kind === "adopt_candidate" && !j.decision) {
        const record = this.service.adoptCandidateMetadata(v.decisionNodeId!, v.sourceNodeId);
        j.decision = await this.service.verifyAdoption(sessionId, record, v.resultTree);
      }
      if (projectScope && session.workflow?.preset.checks?.length) {
        const currentTree = await this.service
          .getRuntime(project)
          .snapshotCapture(
            project.zonePolicy,
            this.service.resolveEffectiveBranchOverrides(sessionId, v.targetNodeId),
          );
        const expected = await git.withBlobs(
          currentTree,
          Object.fromEntries(j.writes.map((w) => [w.path, w.after])),
        );
        if (expected !== v.resultTree) reject("工程内容已变化，请重新预览并验证该版本。");
      }
      const head = this.service.getSessionOrThrow(sessionId).session;
      if (head.activeNodeId !== v.expectedHead || (head.revision ?? 0) !== v.expectedRevision)
        reject("操作期间工作位置发生变化，请重新预览。");
      allowed();
      v.status = "applying";
      this.store(j);
      for (const w of j.writes) {
        if (blobOf(diskContents(root, w.path)) === w.after) continue;
        const bytes = w.after === null ? null : await git.readObject(w.after);
        replaceChecked(root, w.path, w.before, bytes);
      }
      if (j.writes.some((w) => blobOf(diskContents(root, w.path)) !== w.after))
        reject("Files diverged during application");
      if (!projectScope) {
        const actual = await runtime.snapshotCapture(
          project.zonePolicy,
          this.service.resolveEffectiveBranchOverrides(sessionId, v.targetNodeId),
        );
        if (actual !== v.resultTree) reject("Unexpected workspace changes during application");
      }
      const target = this.node(sessionId, v.targetNodeId),
        source = this.node(sessionId, v.sourceNodeId);
      const decision = j.decision;
      this.db.db.exec("BEGIN IMMEDIATE");
      try {
        const current = this.service.getSessionOrThrow(sessionId).session;
        if (current.activeNodeId !== v.expectedHead || (current.revision ?? 0) !== v.expectedRevision)
          reject("Working position changed during application");
        if (projectScope) v.nodeId = source.id;
        else {
          const editing = v.kind === "edit_proposal",
            now = Date.now();
          const title = {
            merge: "合并",
            undo: "撤销",
            edit_proposal: "接受小改",
            adopt_candidate: "采纳候选",
            apply_to_project: "应用到工程",
          }[v.kind];
          const summary =
            v.kind === "undo" ? "撤销代码改动 · " + source.userPrompt : v.conclusion || title;
          const kind: TurnNode["kind"] = decision ? "consensus_decision" : "human_edit";
          const n: TurnNode = editing
            ? { ...target }
            : {
                id: uuidv7(),
                sessionId,
                parentId: target.id,
                branchName: target.branchName,
                secondaryParentIds: v.kind === "merge" || decision ? [source.id] : undefined,
                kind,
                status: "completed",
                createdAt: now,
                contextManifest: this.service.buildDefaultManifest(sessionId, target.id),
                userPrompt: title + " · " + source.userPrompt,
              };
          if (decision) n.multiAgent = decision;
          n.status = "completed";
          n.completedAt = now;
          n.capsule = {
            summary,
            decisions: [summary],
            estimatedTokens: Math.ceil(summary.length / 3),
            touchedFiles: v.diffs.map((d) => d.path),
            operation: {
              id,
              kind: v.kind,
              sourceNodeId: source.id,
              includeCode: v.includeCode,
              selection: v.selection,
            },
          };
          n.codeState = {
            preTreeHash: v.targetTree,
            postTreeHash: v.resultTree,
            changedFiles: v.diffs.map(({ path, status, additions, deletions }) => ({
              path,
              status,
              additions,
              deletions,
            })),
            realHeadCommit: target.codeState?.realHeadCommit ?? null,
            readonlyViolations: [],
            hygieneWarnings: [],
          };
          if (editing) this.db.updateTurnNode(n);
          else {
            this.db.insertTurnNode(n);
            this.db.insertTurnMessages([
              {
                id: uuidv7(),
                nodeId: n.id,
                seq: 0,
                role: "assistant",
                payload: { role: "assistant", content: [{ type: "text", text: summary }] },
                createdAt: now,
              },
            ]);
          }
          this.db.updateSessionActive(sessionId, n.id, n.branchName);
          v.nodeId = n.id;
        }
        if (projectScope || v.kind === "edit_proposal")
          this.db.db.prepare("UPDATE sessions SET revision=revision+1 WHERE id=?").run(sessionId);
        v.status = "applied";
        v.conflicts = [];
        this.store(j);
        this.db.db.prepare("INSERT INTO wb_events(session_id,body) VALUES(?,?)").run(
          sessionId,
          JSON.stringify({
            type: "operation_applied",
            sessionId,
            operationId: id,
            nodeId: v.nodeId,
            kind: v.kind,
          }),
        );
        this.emit({
          type: "tree_updated",
          sessionId,
          nodes: this.db.listTurnNodes(sessionId),
          activeNodeId: projectScope ? session.activeNodeId : v.nodeId!,
        });
        this.db.db.exec("COMMIT");
      } catch (err) {
        this.db.db.exec("ROLLBACK");
        throw err;
      }
      return v;
    });
  }
  async recover() {
    for (const row of this.db.db
      .prepare("SELECT session_id,id FROM workspace_operations WHERE status='applying' ORDER BY rowid")
      .all()) {
      const sessionId = String(row.session_id),
        id = String(row.id);
      try {
        await this.apply(sessionId, id);
      } catch (error) {
        const j = this.read(sessionId, id);
        j.view.conflicts = [error instanceof Error ? error.message : String(error)];
        this.store(j);
      }
    }
  }
}
