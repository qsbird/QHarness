import { closeSync, existsSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Type } from 'typebox';
import {
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  loadProjectContextFiles,
  SessionManager,
  SettingsManager,
} from './pi-sdk.js';
import type {
  AgentSession,
  AgentSessionServices,
  ExtensionFactory,
  CreateAgentSessionOptions,
  ResourceLoader,
  SessionEntry,
  SessionManager as PiSessionManager,
} from '@earendil-works/pi-coding-agent';

export type PiOptions = Pick<
  CreateAgentSessionOptions,
  'modelRuntime' | 'model' | 'settingsManager' | 'agentDir' | 'tools' | 'resourceLoader'
> & {
  summaryModel?: string;
  extensionFactories?: ExtensionFactory[];
};
type NativeDispatch = (text: string, dispatch: () => Promise<void>, queued: boolean) => Promise<void>;
type SnapshotReader = (path: string, offset?: number, limit?: number) => string | Promise<string>;
export interface ModelSelection {
  provider: string;
  modelId: string;
  thinking: AgentSession['thinkingLevel'];
}

/** Keep Pi's model, credentials, coding prompt and AGENTS files. Dynamic extensions can
 * rewrite input or execute live tools during a read-only sync; do not discover/install them. */
function sessionResources(cwd: string, agentDir: string): ResourceLoader {
  const runtime = createExtensionRuntime();
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: loadProjectContextFiles({ cwd, agentDir }) }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'toolCall') return block.name + '(' + JSON.stringify(block.arguments) + ')';
      if (block.type === 'image') return '[image: ' + block.mimeType + ']';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Owns one persisted Pi tree. QHarness separately records which leaf to activate. */
export class PiDriver {
  readonly file: string;
  private toolGuard?: () => void | Promise<void>;
  private guardError?: Error;
  private internalTarget?: string;
  private readonly originalPrompt: AgentSession['prompt'];
  private constructor(
    readonly session: AgentSession,
    readonly services: AgentSessionServices,
    private readonly manager: PiSessionManager,
    private readonly rootAnchor: string,
    readonly previousLeaf: string | null,
    private readonly normalTools: string[],
    private readonly reader: { current?: SnapshotReader },
    private readonly summaryModel?: string
  ) {
    this.file = manager.getSessionFile()!;
    this.originalPrompt = session.prompt.bind(session);
    const sdkGuard = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (context, signal) => {
      const prior = await sdkGuard?.(context, signal);
      if (prior?.block || context.toolCall.name === 'snapshot_read') return prior;
      try {
        await this.toolGuard?.();
        return prior;
      } catch (err) {
        this.guardError = err instanceof Error ? err : new Error(String(err));
        return { block: true, terminate: true, reason: this.guardError.message };
      }
    };
  }

  static async open(
    cwd: string,
    dir: string,
    sessionFile?: string,
    options: PiOptions = {}
  ): Promise<PiDriver> {
    mkdirSync(dir, { recursive: true });
    // Opening an empty explicit file makes Pi write its header immediately, even for a tree
    // containing only the logical root. A session without a first prompt is resumable.
    const file = sessionFile ?? join(dir, randomUUID() + '.jsonl');
    if (!sessionFile) closeSync(openSync(file, 'wx'));
    if (sessionFile && !existsSync(file)) throw new Error('已绑定的 Pi 会话文件不存在：' + file);
    const manager = SessionManager.open(file, dir, cwd);
    if (realpathSync.native(manager.getHeader()!.cwd) !== realpathSync.native(cwd))
      throw new Error('Pi 会话文件与项目目录不匹配');
    let root = manager.getEntries().find((e) => e.type === 'custom' && e.customType === 'qh.root');
    if (!root) {
      if (manager.getEntries().length) throw new Error('Pi 会话缺少 QHarness 根锚点');
      const id = manager.appendCustomEntry('qh.root', {});
      root = manager.getEntry(id)!;
    }
    // On a settings-only branch Pi bootstraps new defaults during session creation.
    // Keep the preceding leaf so those defaults cannot shadow a saved selection.
    const previousLeaf = sessionFile ? manager.getLeafId() : null;
    const agentDir = options.agentDir ?? getAgentDir();
    const settings = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
    let loader: ResourceLoader;
    if (options.extensionFactories?.length) {
      loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager: settings,
        extensionFactories: options.extensionFactories,
        noExtensions: true,
        disabledBuiltinExtensions: ['mcp'],
      });
      await loader.reload();
    } else loader = options.resourceLoader ?? sessionResources(cwd, agentDir);
    const reader: { current?: SnapshotReader } = {};
    const snapshotTool = defineTool({
      name: 'snapshot_read',
      label: '读取固定快照',
      description: '从本轮固定代码快照读取项目相对路径。大文件可按字节分页，按返回的下一偏移继续读取。',
      parameters: Type.Object({
        path: Type.String(),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 49152 })),
      }),
      async execute(_id, params) {
        if (!reader.current) throw new Error('当前轮次没有可读的固定快照');
        return {
          content: [{ type: 'text', text: await reader.current(params.path, params.offset, params.limit) }],
          details: {},
        };
      },
    });
    const normalTools = options.tools ?? ['read', 'edit', 'write', 'bash'];
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      sessionManager: manager,
      settingsManager: settings,
      resourceLoader: loader,
      model: options.model,
      modelRuntime: options.modelRuntime,
      tools: [...normalTools, 'snapshot_read'],
      customTools: [snapshotTool],
    });
    session.setActiveToolsByName(normalTools);
    return new PiDriver(
      session,
      {
        cwd,
        agentDir,
        modelRuntime: session.modelRuntime,
        settingsManager: settings,
        resourceLoader: loader,
        diagnostics: [],
      },
      manager,
      root.id,
      previousLeaf,
      session.getActiveToolNames(),
      reader,
      options.summaryModel ?? process.env.QHARNESS_SUMMARY_MODEL
    );
  }

  leaf(): string | null {
    const id = this.manager.getLeafId();
    return id === this.rootAnchor ? null : id;
  }

  mark(kind: string, data: unknown): string {
    return this.manager.appendCustomEntry('qh.' + kind, data);
  }

  get silent() {
    return !!this.reader.current;
  }
  isInternalTarget(id: string) {
    return this.internalTarget === id;
  }
  get navigating() {
    return this.internalTarget !== undefined;
  }

  selection(): ModelSelection | undefined {
    const model = this.session.model;
    if (model) return { provider: model.provider, modelId: model.id, thinking: this.session.thinkingLevel };
    return undefined;
  }

  applySelection(selection: ModelSelection, record = false): boolean {
    const model = this.session.modelRuntime.getModel(selection.provider, selection.modelId);
    if (!model) return false;
    const before = this.selection();
    this.session.agent.state.model = model;
    const levels = this.session.getAvailableThinkingLevels();
    const level = levels.includes(selection.thinking) ? selection.thinking :
      levels.includes(this.session.thinkingLevel) ? this.session.thinkingLevel : levels[0];
    if (level) this.session.agent.state.thinkingLevel = level;
    if (record) {
      if (before?.provider !== model.provider || before.modelId !== model.id)
        this.manager.appendModelChange(model.provider, model.id);
      if (before?.thinking !== this.session.thinkingLevel)
        this.manager.appendThinkingLevelChange(this.session.thinkingLevel);
    }
    return true;
  }

  /** Restore the chosen position even when the workspace is held for recovery. */
  restoreSelection(saved?: ModelSelection, anchor?: string | null): void {
    if (saved && this.applySelection(saved)) return;
    const branch = this.manager.getBranch(anchor === null ? this.rootAnchor : anchor);
    const choice = branch.findLast((e) => e.type === 'model_change');
    const selected = choice && this.session.modelRuntime.getModel(choice.provider, choice.modelId);
    const response = !selected && branch.findLast(e => e.type === 'message' && e.message.role === 'assistant');
    const last = response && response.type === 'message' && response.message.role === 'assistant' ? response.message : undefined;
    const model = selected ?? (last && this.session.modelRuntime.getModel(last.provider, last.model)) ?? this.session.model;
    if (!model) return;
    const settings = this.services.settingsManager;
    const recorded = branch.findLast(e => e.type === 'thinking_level_change')?.thinkingLevel;
    this.session.agent.state.model = model;
    const thinking = this.session.getAvailableThinkingLevels().find(level => level === recorded) ??
      settings.getModelThinkingLevel(model.provider, model.id) ?? settings.getDefaultThinkingLevel() ?? this.session.thinkingLevel;
    this.applySelection({ provider: model.provider, modelId: model.id, thinking });
  }

  /** Allow state-only entries after a turn, including /model, /thinking and /compact. */
  extendsTurn(anchor: string | null, tip: string | null = this.manager.getLeafId()): boolean {
    if (!tip) return false;
    const target = anchor ?? this.rootAnchor;
    let entry = this.manager.getEntry(tip);
    while (entry) {
      if (entry.id === target) return true;
      if (
        entry.type === 'custom' &&
        ['qh.operation', 'qh.turn-end', 'qh.external'].includes(entry.customType)
      )
        return false;
      if (entry.type === 'message' && ['user', 'assistant', 'toolResult'].includes(entry.message.role))
        return false;
      entry = entry.parentId ? this.manager.getEntry(entry.parentId) : undefined;
    }
    return false;
  }

  attachInput(dispatch: NativeDispatch): () => void {
    const original = this.originalPrompt;
    const steer = this.session.steer,
      followUp = this.session.followUp;
    this.session.prompt = async (text, options) => {
      const command =
        text.startsWith('/') &&
        options?.expandPromptTemplates !== false &&
        this.session.extensionRunner.getCommand(text.slice(1).split(' ', 1)[0]);
      if (command) return original(text, options);
      await dispatch(
        text,
        async () => {
          this.guardError = undefined;
          await original(text, options);
          if (this.guardError) throw this.guardError;
          this.checkResponse();
        },
        !!options?.streamingBehavior
      );
    };
    // InteractiveMode flushes compaction-time input through these public queue methods.
    const queue =
      (mode: 'steer' | 'followUp'): AgentSession['steer'] =>
      async (text, images, options) => {
        if (text.startsWith('/') && this.session.extensionRunner.getCommand(text.slice(1).split(' ', 1)[0]))
          throw Error('请直接执行扩展命令');
        await this.session.prompt(text, { ...options, images, streamingBehavior: mode });
        return 'queued';
      };
    this.session.steer = queue('steer');
    this.session.followUp = queue('followUp');
    return () => {
      this.session.prompt = original;
      this.session.steer = steer;
      this.session.followUp = followUp;
    };
  }

  async navigate(anchor: string | null): Promise<void> {
    const target = anchor ?? this.rootAnchor;
    this.internalTarget = target;
    try {
      const result = await this.session.navigateTree(target, { summarize: false });
      if (result.cancelled || result.aborted || this.manager.getLeafId() !== target)
        throw new Error('Pi 未能恢复到指定轮次');
      this.session.setActiveToolsByName(this.normalTools);
    } finally {
      this.internalTarget = undefined;
    }
  }

  /** Follow only the interrupted operation's entries, regardless of Pi's last persisted leaf. */
  async recoverRun(marker: string, originalAnchor: string | null): Promise<void> {
    if (!marker) return this.navigate(originalAnchor);
    const entry = this.manager.getEntry(marker);
    if (!entry || !this.manager.getBranch(marker).some((e) => e.id === (originalAnchor ?? this.rootAnchor)))
      throw new Error('运行标记与原会话位置不匹配');
    let tip: SessionEntry = entry;
    for (;;) {
      const children = this.manager
        .getChildren(tip.id)
        .filter(
          (e) => !(e.type === 'custom' && (e.customType === 'qh.operation' || e.customType === 'qh.external'))
        );
      if (children.length === 0) break;
      if (children.length > 1) throw new Error('中断运行的 Pi 条目出现多个后继，无法确定恢复位置');
      tip = children[0]!;
    }
    if (tip.type !== 'custom_message' && !(tip.type === 'message' && tip.message.role === 'user'))
      return this.navigate(tip.id);

    // Pi's tree UI treats a user or custom message as "edit this message" and navigates
    // to its parent. Add an invisible child so navigation keeps already-delivered input.
    const previous = this.manager.getLeafId();
    this.manager.branch(tip.id);
    const anchor = this.mark('run-recovery', { marker });
    if (previous) this.manager.branch(previous);
    else this.manager.resetLeaf();
    await this.navigate(anchor);
  }

  setToolGuard(guard: () => void | Promise<void>): void {
    this.toolGuard = guard;
  }

  private checkResponse(): void {
    const msg = this.session.messages.findLast((m) => m.role === 'assistant');
    if (!msg || msg.role !== 'assistant') throw new Error('Pi 未返回助手消息');
    if (msg.stopReason === 'error' || msg.stopReason === 'aborted')
      throw new Error(msg.errorMessage ?? (msg.stopReason === 'aborted' ? 'Pi 已停止' : '模型调用失败'));
  }

  async prompt(text: string): Promise<void> {
    this.guardError = undefined;
    await this.originalPrompt(text, { expandPromptTemplates: false });
    if (this.guardError) throw this.guardError;
    this.checkResponse();
  }

  async reviewContext(content: string) {
    await this.session.sendCustomMessage({ customType: 'qh.review-context', display: false, content });
  }

  async sync(text: string, read: SnapshotReader): Promise<void> {
    const priorTools = this.session.getActiveToolNames();
    this.reader.current = read;
    try {
      this.session.setActiveToolsByName(['snapshot_read']);
      await this.session.sendCustomMessage(
        {
          customType: 'qh.workspace-sync',
          display: false,
          content:
            '请同步这批工作区变更。用 snapshot_read 读取相关的固定版本；归纳变更以供后续对话参考。\n' + text,
        },
        { triggerTurn: true }
      );
      this.checkResponse();
    } finally {
      delete this.reader.current;
      this.session.setActiveToolsByName(priorTools);
    }
  }

  abort(): Promise<void> {
    return this.session.abort();
  }
  dispose(): void {
    this.session.dispose();
  }
  answer(): string {
    return this.session.getLastAssistantText() ?? '';
  }

  /** The first user entry below this operation marker is the durable delivery receipt. */
  receipt(marker: string, text: string): boolean {
    const pending = [...this.manager.getChildren(marker)];
    while (pending.length) {
      const entry = pending.pop()!;
      if (entry.type === 'custom' && entry.customType.startsWith('qh.')) continue;
      if (entry.type === 'message' && entry.message.role === 'user') {
        if (contentText(entry.message.content) === text) return true;
      } else pending.push(...this.manager.getChildren(entry.id));
    }
    return false;
  }

  transcript(start: string | null, end: string | null): string {
    if (!end) return '';
    let entry = this.manager.getEntry(end);
    if (!entry) throw new Error('找不到 Pi 结束锚点');
    const entries: SessionEntry[] = [];
    while (entry && entry.id !== start) {
      entries.push(entry);
      entry = entry.parentId ? this.manager.getEntry(entry.parentId) : undefined;
    }
    if (start && !entry) throw new Error('Pi 条目不属于所选路径');
    const lines: string[] = [];
    for (const e of entries.reverse()) {
      if (e.type === 'custom_message') lines.push('[同步] ' + contentText(e.content));
      if (e.type === 'compaction') lines.push('[上下文摘要] ' + e.summary);
      if (e.type === 'message') {
        const m = e.message;
        if (m.role === 'user' || m.role === 'assistant')
          lines.push('[' + m.role + '] ' + contentText(m.content));
        if (m.role === 'toolResult') lines.push('[' + m.toolName + '] ' + contentText(m.content));
        if (m.role === 'bashExecution') lines.push('[bash] ' + m.command + '\n' + m.output);
      }
    }
    return lines.join('\n');
  }

  extractionModel() {
    if (!this.summaryModel) {
      if (!this.session.model) throw new Error('请先配置 Pi 模型');
      return this.session.model;
    }
    const slash = this.summaryModel.indexOf('/');
    const model =
      slash > 0 &&
      this.session.modelRuntime.getModel(
        this.summaryModel.slice(0, slash),
        this.summaryModel.slice(slash + 1)
      );
    if (!model) throw new Error('无效的 QHARNESS_SUMMARY_MODEL，应为已配置的 provider/model');
    return model;
  }

  /** Budget in UTF-8 bytes, conservatively reserving response and provider overhead. */
  extractionBudget(model = this.extractionModel()): number {
    return Math.min(64000, Math.floor(model.contextWindow / 2));
  }

  async completeExtraction(instructions: string, input: string, signal?: AbortSignal, model = this.extractionModel()): Promise<string> {
    const response = await this.session.modelRuntime.completeSimple(
      model,
      {
        systemPrompt: instructions,
        messages: [{ role: 'user', content: input, timestamp: Date.now() }],
      },
      { signal, maxTokens: Math.min(model.maxTokens, Math.floor(model.contextWindow / 4)) }
    );
    if (response.stopReason !== 'stop')
      throw new Error(response.errorMessage ?? '提取结果未完整返回：' + response.stopReason);
    return contentText(response.content);
  }
}
