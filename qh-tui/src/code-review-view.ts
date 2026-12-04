import { decodeKittyPrintable, matchesKey, visibleWidth, replaceControlCharacters, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi, type Editor, type TuiMouseEvent } from '@earendil-works/pi-tui';
import type {
  AnalysisResult, BackgroundResult, CodeAnchor, CodeReview, FileReading, ReviewPatch,
  ReviewReading, StructureResult,
} from './code-review.js';
import { annotatedRows, codeLines, displayIndex, patchRows, type DiffRow, type DisplayRow } from './review-diff.js';
import { classCards, graphLines } from './review-graph.js';
import type { Position, Turn } from './store.js';

export interface CodeReviewPort {
  active(): Pick<Position, 'pathId' | 'turnId'>;
  readonly busy: boolean;
  openCodeReview(id: string, pathId?: string, stop?: boolean): Promise<CodeReview>;
  reviewPatch(id: string, file: string): Promise<ReviewPatch>;
  reviewStructure(review: CodeReview, retry?: boolean): BackgroundResult<StructureResult>;
  reviewAnalysis(review: CodeReview, retry?: boolean, file?: string): BackgroundResult<AnalysisResult>;
  reviewHistory(id: string): Turn[];
  preview(id: string): { transcript: string };
  reviewReading(id: string): ReviewReading | undefined;
  saveReviewReading(id: string, reading: ReviewReading): void;
  sendCodeReview(review: CodeReview, text: string, anchor?: CodeAnchor): Promise<unknown>;
  stop(): Promise<void>;
}

const clean = (text: string) => stripTerminalSequences(text).split(/\r?\n/).map(replaceControlCharacters).join('\n');
const singleLine = (text: string) => clean(text).replaceAll('\n', '↵');
const cursor = (selected: boolean) => selected ? '› ' : '  ';
const fit = (text: string, width: number) => truncateToWidth(text, width, '', true);
const adjusted = (index: number, length: number) => Math.max(0, Math.min(index, length - 1));
type Panel = 'structure' | 'chat' | 'analysis';

export class CodeReviewView {
  private panel: Panel = 'chat';
  private focus: 'diff' | 'panel' = 'panel';
  private file = 0;
  private row = 0;
  private column = 0;
  private rows: DiffRow[] = [];
  private hunkCount = 0;
  private patchRequest = 0;
  private loading = false;
  private patchError = '';
  private pendingAnchor?: CodeAnchor;
  private structureIndex = 0;
  private relationshipsVisible = false;
  private areaIndex = 0;
  private positions = new Map<string, FileReading>();
  private subrow = 0;
  private relationOffset = 0;
  private picker?: { query: string; index: number };
  private combined?: { main: AnalysisResult; supplement: AnalysisResult; data: AnalysisResult };
  private annotated?: { data: AnalysisResult; source: DiffRow[]; width: number; column: number; rows: DisplayRow[] };
  private graph?: { data: StructureResult; cards: ReturnType<typeof classCards> };
  private pickerTop = 0;
  private pickerVisible = 0;
  private bodyHeight = 0;
  private splitWidth = 0;
  private diffHeight = 0;
  private detailView?: 'coverage' | 'relations' | 'overview';
  private detailOffset = 0;
  private detailPage = 1;
  private detailLength = 0;
  private chatTrace = false;
  private chatOffset = 0;
  private chatPage = 1;
  private maxChatOffset = 0;
  private diffPage = 1;
  private live = '';
  private sending = 0;
  private message = '';
  private draft: string;
  private closed = false;
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private app: CodeReviewPort,
    readonly review: CodeReview,
    private editor: Editor,
    private repaint: () => void,
    private exit: () => void,
  ) {
    const saved = app.reviewReading(review.nodeId);
    this.positions = new Map(Object.entries(saved?.positions ?? {}));
    this.draft = saved?.draft ?? '';
    this.editor.setText(this.draft);
    const file = review.files.findIndex(item => item.path === saved?.file);
    void this.loadFile(Math.max(0, file), saved?.anchor, saved);
  }

  get editing() {
    return !this.picker && this.panel === 'chat' && this.focus === 'panel';
  }
  get active() {
    const location = this.app.active();
    return location.pathId === this.review.pathId && location.turnId === this.review.nodeId;
  }
  stream(text: string) {
    if (!this.active) return;
    this.live = clean(text);
    this.repaint();
  }
  save() {
    clearTimeout(this.saveTimer);
    this.remember();
    this.app.saveReviewReading(this.review.nodeId, {
      positions: Object.fromEntries(this.positions),
      file: this.review.files[this.file]!.path, anchor: this.anchor(), draft: this.draft,
      row: this.row, column: this.column,
    });
  }
  dispose() {
    this.closed = true;
    this.save();
  }
  private remember() {
    if (this.rows.length && !this.loading) this.positions.set(this.path, { row: this.row, column: this.column, subrow: this.subrow });
  }
  private get path() { return this.review.files[this.file]!.path; }
  private async loadFile(index: number, anchor?: CodeAnchor, saved?: ReviewReading) {
    const request = ++this.patchRequest;
    this.remember();
    this.file = adjusted(index, this.review.files.length);
    this.row = this.column = this.subrow = 0;
    this.annotated = undefined;
    this.rows = [];
    this.hunkCount = 0;
    this.pendingAnchor = anchor;
    this.loading = true;
    this.patchError = '';
    this.repaint();
    try {
      const patch = await this.app.reviewPatch(this.review.originalId, this.review.files[this.file]!.path);
      if (request !== this.patchRequest) return;
      this.rows = patchRows(patch);
      this.hunkCount = patch.hunks.length;
      const position = this.positions.get(this.path) ?? (saved?.row !== undefined ? { ...saved, row: saved.row, subrow: 0 } : undefined);
      if (anchor && !saved) this.setAnchor(anchor);
      else if (position) {
        this.row = adjusted(position.row, this.rows.length);
        this.column = position.column ?? 0;
        this.subrow = position.subrow ?? 0;
      } else if (anchor) this.setAnchor(anchor);
      else this.row = Math.max(0, this.rows.findIndex(row => row.index !== undefined && /^[+-]/.test(row.text)));
    } catch (error) {
      if (request === this.patchRequest) this.patchError = clean(String(error));
    } finally {
      if (request === this.patchRequest) {
        this.loading = false;
        this.pendingAnchor = undefined;
        this.repaint();
      }
    }
  }
  private anchor(): CodeAnchor | undefined {
    if (this.loading) return this.pendingAnchor;
    const visible = this.rows.slice(this.row, this.row + this.diffPage);
    const line = visible.find(line => /^[+-]/.test(line.text) && line.hunk !== undefined)
      ?? visible.find(line => line.old !== undefined || line.new !== undefined);
    if (!line || line.hunk === undefined) return;
    const side = line.new === undefined ? 'old' : 'new';
    const start = line[side]!;
    return { file: this.review.files[this.file]!.path, hunk: line.hunk, side, start, end: start };
  }
  private jump(anchor: CodeAnchor) {
    const file = this.review.files.findIndex(item => item.path === anchor.file);
    if (file < 0) return;
    if (file !== this.file || this.loading) void this.loadFile(file, anchor);
    else this.setAnchor(anchor);
  }
  private setAnchor(anchor: CodeAnchor) {
    const index = this.rows.findIndex(line => line.hunk === anchor.hunk && line[anchor.side] === anchor.start);
    if (index >= 0) { this.row = index; this.subrow = 0; }
  }

  private filesMatching(query: string) {
    query = query.replaceAll('\\', '/').toLowerCase();
    return this.review.files.filter(item => item.path.toLowerCase().includes(query));
  }
  private openFiles() { this.picker = { query: '', index: this.file }; }
  private fileKey(data: string) {
    const picker = this.picker!;
    if (matchesKey(data, 'escape') || matchesKey(data, 'f2')) { this.picker = undefined; return; }
    const files = this.filesMatching(picker.query);
    if (matchesKey(data, 'enter')) {
      const file = files[picker.index];
      if (file) {
        this.picker = undefined;
        if (file.path !== this.path) void this.loadFile(this.review.files.indexOf(file));
      }
    } else if (matchesKey(data, 'backspace')) {
      picker.query = Array.from(picker.query).slice(0, -1).join(''); picker.index = 0;
    } else if (/^[^\x00-\x1f\x7f-\x9f]+$/u.test(data)) {
      picker.query += data; picker.index = 0;
    } else picker.index = move(data, picker.index, files.length, this.diffPage);
  }

  async key(data: string) {
    if (this.picker || !this.editing) data = decodeKittyPrintable(data) ?? data;
    if (this.picker) { this.fileKey(data); return; }
    if (matchesKey(data, 'f2')) { this.openFiles(); return; }
    if (this.detailView && matchesKey(data, 'escape')) { this.detailView = undefined; return; }
    if (matchesKey(data, 'escape')) { this.dispose(); this.exit(); return; }
    if (matchesKey(data, 'ctrl+x') && this.active && (this.sending || this.app.busy)) { await this.app.stop(); return; }
    if (matchesKey(data, 'f8')) { this.focus = 'diff'; this.detailView = undefined; return; }
    if (matchesKey(data, 'tab')) { this.detailView = undefined; this.focus = this.focus === 'diff' ? 'panel' : 'diff'; return; }
    if (matchesKey(data, 'f6')) { this.panel = 'chat'; this.focus = 'panel'; this.detailView = undefined; return; }
    if (matchesKey(data, 'f5') || matchesKey(data, 'f7')) {
      const graph = matchesKey(data, 'f5');
      const state = graph ? this.app.reviewStructure(this.review) : this.app.reviewAnalysis(this.review);
      if (state.value) {
        this.panel = graph ? 'structure' : 'analysis';
        this.focus = graph ? 'panel' : 'diff';
        this.detailView = undefined;
        this.message = '';
      } else if (state.error) {
        if (graph) this.app.reviewStructure(this.review, true);
        else this.app.reviewAnalysis(this.review, true);
        this.message = '已重试 ' + (graph ? '结构图' : 'AI 分析');
      }
      return;
    }
    if (!this.editing && (data === '[' || data === ']')) {
      const index = adjusted(this.file + (data === '[' ? -1 : 1), this.review.files.length);
      if (index !== this.file) void this.loadFile(index);
      return;
    }
    if (this.panel !== 'chat' && data.toLowerCase() === 'c') {
      this.detailView = this.detailView === 'coverage' ? undefined : 'coverage';
      this.detailOffset = 0;
      return;
    }
    if (this.focus === 'panel' && this.panel === 'structure' && data.toLowerCase() === 'r') {
      this.relationshipsVisible = true;
      this.detailView = this.detailView === 'relations' ? undefined : 'relations';
      this.detailOffset = 0;
      return;
    }
    if (this.panel === 'analysis' && data.toLowerCase() === 'o') {
      this.detailView = this.detailView === 'overview' ? undefined : 'overview';
      this.detailOffset = 0; return;
    }
    if (this.detailView) {
      if (this.detailView === 'coverage' && this.panel === 'analysis' && matchesKey(data, 'enter')) {
        this.app.reviewAnalysis(this.review, true, this.path);
        return;
      }
      this.detailOffset = move(data, this.detailOffset, Math.max(1, this.detailLength - this.detailPage + 1), this.detailPage);
      return;
    }
    if (this.focus === 'diff' || this.panel === 'analysis') this.diffKey(data);
    else if (this.panel === 'structure') this.structureKey(data);
    else this.chatKey(data);
  }
  private diffKey(data: string) {
    if (matchesKey(data, 'enter') && this.patchError) { void this.loadFile(this.file); return; }
    if (matchesKey(data, 'left')) this.column = Math.max(0, this.column - 16);
    if (matchesKey(data, 'right')) this.column += 16;
    const key = data.toLowerCase();
    if (key === 'n' || key === 'p') {
      const direction = key === 'n' ? 1 : -1;
      const current = this.rows[this.row]?.hunk;
      for (let i = this.row + direction; this.rows[i]; i += direction) {
        if (this.rows[i]!.text.startsWith('@@') && this.rows[i]!.hunk !== current) {
          this.row = i; this.subrow = 0; break;
        }
      }
      return;
    }
    const display = this.panel === 'analysis' ? this.annotated?.rows : undefined;
    const index = display ? displayIndex(display, this.row, this.subrow) : this.row;
    const length = display?.length ?? this.rows.length;
    const next = key === 'j' || key === 'k' ? adjusted(index + (key === 'j' ? 3 : -3), length)
      : move(data, index, length, Math.max(1, Math.floor(this.diffPage / 2)));
    if (next !== index) {
      this.row = display?.[next]?.source ?? next;
      this.subrow = display?.[next]?.subrow ?? 0;
    }
  }

  private cards(data: StructureResult) {
    if (this.graph?.data !== data) this.graph = { data, cards: classCards(data.symbols) };
    return this.graph.cards;
  }
  private structureKey(data: string) {
    const graph = this.app.reviewStructure(this.review).value;
    if (!graph) return;
    const cards = this.cards(graph);
    if (data.toLowerCase() === 'e') { this.relationshipsVisible = true; this.relationOffset++; return; }
    this.relationOffset = 0;
    if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
      this.areaIndex = adjusted(this.areaIndex + (matchesKey(data, 'left') ? -1 : 1), cards.length);
      this.structureIndex = 0; this.relationshipsVisible = true;
    }
    const members = cards[this.areaIndex]?.members ?? [];
    if (matchesKey(data, 'up') || matchesKey(data, 'down')) this.relationshipsVisible = true;
    this.structureIndex = move(data, this.structureIndex, members.length, this.diffPage);
    const symbol = members[this.structureIndex];
    if (matchesKey(data, 'enter') && symbol) { this.relationshipsVisible = true; this.jump(symbol.anchor); }
  }
  private chatKey(data: string) {
    if (matchesKey(data, 'ctrl+t')) { this.chatTrace = !this.chatTrace; this.chatOffset = 0; return; }
    if (matchesKey(data, 'pageUp') || matchesKey(data, 'pageDown')) {
      this.chatOffset = Math.max(0, Math.min(this.maxChatOffset, this.chatOffset +
        (matchesKey(data, 'pageUp') ? this.chatPage : -this.chatPage)));
      return;
    }
    if (!matchesKey(data, 'enter')) {
      this.editor.handleInput(data);
      const draft = this.editor.getExpandedText();
      if (draft !== this.draft) {
        this.draft = draft;
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => this.save(), 200);
      }
      return;
    }
    if (!this.active) { this.message = '工作位置已改变，请重新打开 Review'; return; }
    const text = this.draft;
    if (!text.trim()) return;
    const anchor = this.anchor();
    this.draft = '';
    this.editor.setText('');
    this.save();
    this.message = '';
    this.chatOffset = 0;
    this.sending++;
    void this.app.sendCodeReview(this.review, text, anchor).catch(error => {
      this.message = clean(String(error));
      if (!this.closed && this.draft === '') {
        this.draft = text;
        this.editor.setText(text);
        this.save();
      } else if (this.closed) {
        const reading = this.app.reviewReading(this.review.nodeId);
        if (reading && !reading.draft) this.app.saveReviewReading(this.review.nodeId, { ...reading, draft: text });
      }
    }).finally(() => {
      this.sending--;
      this.live = '';
      this.repaint();
    });
  }

  render(width: number, height: number) {
    const wide = width >= 88;
    const leftWidth = wide ? Math.floor((width - 3) * 0.52) : width;
    const diffHeight = wide ? height : Math.max(1, Math.floor((height - 1) * 0.45));
    const rightWidth = wide ? width - leftWidth - 3 : width;
    const panelHeight = wide ? height : Math.max(1, height - diffHeight - 1);
    this.bodyHeight = height;
    this.splitWidth = leftWidth;
    this.diffHeight = diffHeight;
    if (this.picker) return this.fileList(width, height);
    if (this.panel === 'analysis' && (!this.detailView || this.detailView === 'overview')) {
      const state = this.app.reviewAnalysis(this.review, false, this.path);
      const main = this.app.reviewAnalysis(this.review).value;
      const data = main && state.value ? this.withSupplement(main, state.value) : main ?? state.value;
      if (data) return this.analysisBody(data, width, height, leftWidth, rightWidth, wide);
    }
    const left = this.diffBody(leftWidth, diffHeight);
    const right = this.panelBody(rightWidth, panelHeight);
    if (!wide) return [...left, '─'.repeat(width), ...right].slice(0, height);
    return Array.from({ length: height }, (_, i) => fit(left[i] ?? '', leftWidth) + ' │ ' + fit(right[i] ?? '', rightWidth));
  }

  private diffBody(width: number, height: number) {
    const heading = this.fileTitle(width);
    this.diffPage = Math.max(1, height - 1);
    const lines = this.rows.slice(this.row, this.row + this.diffPage).map(row => codeLines(row, width, this.column, false)[0]!);
    const placeholder = this.loading ? '正在读取原始差异…'
      : this.patchError ? this.patchError + ' · Enter 重试' : '仅元数据变化或无文本差异';
    return [heading, ...(lines.length ? lines : [placeholder])].slice(0, height);
  }
  private withSupplement(main: AnalysisResult, supplement: AnalysisResult) {
    if (this.combined?.main === main && this.combined.supplement === supplement) return this.combined.data;
    const key = (s: { file: string; hunk?: number }) => JSON.stringify([s.file, s.hunk]);
    const replaced = new Set(supplement.coverage.included.map(key));
    const existing = new Set(main.coverage.included.map(key));
    const coverage = {
      fileCount: main.coverage.fileCount,
      included: [...main.coverage.included.filter(item => !replaced.has(key(item))), ...supplement.coverage.included],
      omitted: [...main.coverage.omitted.filter(item => item.file !== this.path),
        ...supplement.coverage.omitted.filter(item => !existing.has(key(item)))],
    };
    const data = { overview: main.overview, coverage,
      notes: [...main.notes.filter(note => !replaced.has(key(note))), ...supplement.notes] };
    this.combined = { main, supplement, data };
    return data;
  }
  private fileTitle(width: number) {
    const block = this.rows[this.row]?.hunk;
    const count = this.hunkCount;
    const prefix = 'F2 文件 ' + (this.file + 1) + '/' + this.review.files.length + ' ';
    const suffix = count ? '  块 ' + (block === undefined ? '–' : block + 1) + '/' + count : '';
    const name = singleLine(this.path.split('/').pop()!);
    return prefix + truncateToWidth(name, Math.max(1, width - visibleWidth(prefix) - visibleWidth(suffix))) + suffix;
  }
  private fileList(width: number, height: number) {
    const picker = this.picker!, files = this.filesMatching(picker.query);
    const selected = files[picker.index];
    const full = selected ? wrapTextWithAnsi(singleLine(selected.path), width) : [];
    const room = Math.max(1, height - 2 - Math.min(full.length, Math.floor(height / 3)));
    const top = Math.max(0, Math.min(files.length - room, picker.index - Math.floor(room / 2)));
    this.pickerTop = top;
    this.pickerVisible = Math.min(files.length - top, room);
    return ['F2 变更文件 · 输入路径筛选　↑↓ 选择　Enter 打开　Esc 返回', '筛选 › ' + picker.query,
      ...files.slice(top, top + room).map((item, i) => {
        const change = /^0+$/.test(item.oldMode) ? 'A' : /^0+$/.test(item.mode) ? 'D' : 'M';
        return fit(cursor(i + top === picker.index) + (item.path === this.path ? '● ' : '  ') + change + ' ' + singleLine(item.path), width);
      }), ...(files.length ? full : ['没有匹配的文件'])].slice(0, height);
  }
  mouse(event: TuiMouseEvent) {
    if (event.y < 1 || event.y > this.bodyHeight) return false;
    if (this.picker) {
      if (event.type === 'wheel' && event.wheelDelta) {
        this.picker.index = adjusted(this.picker.index + Math.sign(event.wheelDelta) * 3, this.filesMatching(this.picker.query).length);
        return true;
      }
      const item = event.y - 3;
      if (event.type !== 'click' || item < 0 || item >= this.pickerVisible) return false;
      this.picker.index = this.pickerTop + item;
      this.fileKey('\r');
      return true;
    }
    if (this.detailView) return false;
    if (event.type === 'click' && event.y === 1 && event.x < this.splitWidth) { this.openFiles(); return true; }
    if (event.type !== 'wheel' || !event.wheelDelta ||
        (this.panel !== 'analysis' && (event.x >= this.splitWidth || event.y > this.diffHeight))) return false;
    this.diffKey(event.wheelDelta > 0 ? 'j' : 'k');
    return true;
  }
  get hints() {
    if (this.picker) return '↑↓ 选择 · 输入路径筛选 · Enter 打开 · Esc 取消';
    if (this.detailView) return '↑↓ 滚动 · PgUp/PgDn 翻页 · Esc 返回' +
      (this.panel === 'analysis' && this.detailView === 'coverage' ? ' · Enter 补析当前文件' : '');
    if (this.editing) return 'F2 文件 · F5 结构图 · F7 AI 分析 · F8 聚焦差异 · Enter 发送 · Ctrl+T 执行记录 · Ctrl+X 停止 · Esc 返回树';
    if (this.panel === 'structure' && this.focus === 'panel')
      return 'F2 文件 · ←→ 类框 · ↑↓ 成员 · Enter 定位 · E 切换关系 · R 详情 · C 覆盖 · F8 聚焦差异 · Esc 返回树';
    return 'F2 文件 · [/] 换文件 · ↑↓ 单行 · J/K 三行 · PgUp/PgDn 半屏 · N/P 变更块 · ←→ 平移 · F6 对话' +
      (this.panel === 'analysis' ? ' · O 概要 · C 覆盖' : '') + ' · Esc 返回树';
  }
  private panelBody(width: number, height: number) {
    const graph = this.app.reviewStructure(this.review);
    const analysis = this.app.reviewAnalysis(this.review);
    const tab = (panel: Panel, label: string, state?: BackgroundResult<unknown>) =>
      (this.panel === panel ? '[' + label + ']' : label) +
      (state?.pending ? ' 分析中' : state?.error ? ' 失败↻' : state?.value ? ' 就绪' : '');
    const tabs = [tab('structure', 'F5 结构图', graph), tab('chat', 'F6 对话'), tab('analysis', 'F7 AI 分析', analysis)];
    const heading = wrapTextWithAnsi(cursor(this.focus === 'panel') + tabs.join('   '), width);
    const notices = this.message
      || (graph.error ? 'F5 失败，按 F5 重试 · ' + clean(graph.error) : '')
      || (analysis.error ? 'F7 失败，按 F7 重试 · ' + clean(analysis.error) : '');
    if (notices && height > heading.length + 2) heading.push(fit(singleLine(notices), width));
    const room = Math.max(0, height - heading.length);
    const content = this.panel === 'chat' ? this.chatBody(width, room)
      : this.detailView === 'coverage' ? this.coverageBody(
          (this.panel === 'structure' ? graph.value : analysis.value)?.coverage, width, room)
      : this.panel === 'structure' && graph.value ? this.structureBody(graph.value, width, room)
      : [];
    return [...heading, ...content].slice(0, height);
  }
  private chatBody(width: number, room: number) {
    if (!room) return [];
    const history = this.chatTrace ? [clean(this.app.preview(this.review.nodeId).transcript) || '暂无执行记录']
      : this.app.reviewHistory(this.review.nodeId).flatMap(activity => {
      const label = activity.kind === 'sync' ? '工作区同步' : activity.kind === 'aborted' ? '中止' : '提问';
      return [label + '  ' + clean(activity.text), clean(activity.answer), ''].filter(Boolean);
    });
    if (this.live && this.app.busy) history.push(this.live);
    else if (this.sending || (this.active && this.app.busy)) history.push('正在等待回复…');
    const reference = this.anchor();
    const label = !this.active ? '工作位置已改变，请重新打开 Review'
      : reference ? '原始差异 · ' + singleLine(reference.file) + ' ' + (reference.side === 'old' ? '旧' : '新') + ':' + reference.start
        : '向当前 Review 节点发送';
    const editor = this.editor.render(width).slice(-Math.max(1, Math.floor(room / 3)));
    const text = history.flatMap(line => wrapTextWithAnsi(line, width));
    this.chatPage = Math.max(1, room - 1 - editor.length);
    this.maxChatOffset = Math.max(0, text.length - this.chatPage);
    const end = Math.max(0, text.length - this.chatOffset);
    return [...text.slice(Math.max(0, end - this.chatPage), end), fit(label, width), ...editor].slice(-room);
  }
  private structureBody(data: StructureResult, width: number, room: number) {
    if (!room) return [];
    const cards = this.cards(data);
    const selected = cards[this.areaIndex]?.members[this.structureIndex];
    const links = data.relations.filter(edge => edge.from === selected?.id || edge.to === selected?.id);
    if (this.detailView === 'relations') {
      const names = new Map(data.symbols.map(symbol => [symbol.id, symbol.name]));
      return this.detailBody([selected?.name ?? '无成员', selected?.purpose ?? '',
        selected ? selected.anchor.file + ':' + selected.anchor.start : '', ...links.map(edge =>
          (names.get(edge.from) ?? edge.from) + ' → ' + (names.get(edge.to) ?? edge.to) + ' · ' + edge.kind +
          (edge.confirmed ? ' · 源码' : ' · 推断') + ' · ' + edge.detail + ' · ' + edge.anchor.file + ':' + edge.anchor.start)],
        width, room);
    }
    const caption = coverageLine(data.coverage) + ' · 未解析 ' + data.unresolved.length +
      (this.relationshipsVisible && links.length ? ' · E 关系 ' + (this.relationOffset % links.length + 1) + '/' + links.length : '');
    return [caption, ...graphLines(data, cards, this.areaIndex, this.structureIndex, this.relationshipsVisible, width, Math.max(0, room - 1), this.relationOffset)];
  }
  private analysisBody(data: AnalysisResult, width: number, height: number, left: number, right: number, wide: boolean) {
    if (this.annotated?.source !== this.rows || this.annotated.data !== data ||
        this.annotated.width !== width || this.annotated.column !== this.column) {
      this.annotated = { source: this.rows, data, width, column: this.column,
        rows: annotatedRows(this.rows, this.path, data, left, right, this.column, !wide) };
    }
    const rows = this.annotated.rows;
    const top = displayIndex(rows, this.row, this.subrow);
    const graph = this.app.reviewStructure(this.review);
    const header = '[F7 AI 分析] · O 概要 · C 覆盖 · F5 ' + (graph.pending ? '分析中' : graph.error ? '失败' : '就绪') + ' · F6 对话';
    const title = wide ? fit(this.fileTitle(left), left) + ' │ ' + header : this.fileTitle(width) + ' · [F7 AI 分析]';
    const overview = this.detailView === 'overview' ?
      this.detailBody([this.app.reviewAnalysis(this.review).value?.overview ?? data.overview], width, Math.max(1, height - 2)) : [];
    this.diffPage = Math.max(1, height - 1 - overview.length);
    const body = rows.slice(top, top + this.diffPage).map((line, i) => wide ? fit(line.code, left) + ' │ ' +
      fit(line.note || (!i && line.continuation ? line.continuation : ''), right) : line.code);
    if (!body.length) body.push(this.loading ? '正在读取原始差异…' : this.patchError ? this.patchError + ' · Enter 重试' : '文件级变化 · 无文本变更块');
    return [title, ...overview, ...body].slice(0, height);
  }
  private coverageBody(coverage: StructureResult['coverage'] | undefined, width: number, room: number) {
    if (!coverage) return [];
    const included = coverage.included.map(item => clean(item.file) + ' · 块 ' + (item.hunk + 1) + ' · 已纳入');
    const omitted = coverage.omitted.map(item => clean(item.file) +
      (item.hunk === undefined ? '' : ' · 块 ' + (item.hunk + 1)) + ' · ' + item.reason);
    const extra: string[] = [];
    if (this.panel === 'structure') {
      const value = this.app.reviewStructure(this.review).value;
      const found = new Set(value?.symbols.map(symbol => symbol.anchor.file));
      for (const file of new Set(coverage.included.map(item => item.file)))
        if (!found.has(file)) extra.push(clean(file) + ' · 未提取到可定位定义');
      extra.push(...(value?.unresolved ?? []).map(item => '未解析 · ' + clean(item)));
    } else {
      const state = this.app.reviewAnalysis(this.review, false, this.path);
      extra.push('Enter 补析当前文件 · ' + singleLine(this.path),
        state.pending ? '补析中…' : state.error ? clean(state.error) + ' · Enter 重试' :
          state.value ? coverageLine(state.value.coverage) + ' · 当前文件补析完成' : '');
      for (const item of state.value?.coverage.omitted ?? []) extra.push(singleLine(item.file) + ' · ' + item.reason);
    }
    return this.detailBody([coverageLine(coverage), ...extra.filter(Boolean), ...omitted, ...included], width, room);
  }
  private detailBody(entries: string[], width: number, room: number) {
    const rows = entries.flatMap(line => wrapTextWithAnsi(clean(line), width));
    this.detailPage = Math.max(1, room);
    this.detailLength = rows.length;
    this.detailOffset = adjusted(this.detailOffset, Math.max(1, rows.length - this.detailPage + 1));
    return rows.slice(this.detailOffset, this.detailOffset + this.detailPage);
  }
}

function move(data: string, index: number, length: number, page: number) {
  if (matchesKey(data, 'up')) return adjusted(index - 1, length);
  if (matchesKey(data, 'down')) return adjusted(index + 1, length);
  if (matchesKey(data, 'pageUp')) return adjusted(index - page, length);
  if (matchesKey(data, 'pageDown')) return adjusted(index + page, length);
  if (matchesKey(data, 'home')) return 0;
  if (matchesKey(data, 'end')) return adjusted(length - 1, length);
  return index;
}

function coverageLine(coverage: StructureResult['coverage']) {
  const count = new Set(coverage.included.map(entry => entry.file)).size;
  return '文本证据 ' + count + '/' + coverage.fileCount + ' 文件 · C 覆盖' +
    (coverage.omitted.length ? ' (' + coverage.omitted.length + ' 项未纳入)' : '');
}
