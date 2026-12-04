import { matchesKey, replaceControlCharacters, sliceByColumn, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi, type Editor } from '@earendil-works/pi-tui';
import type {
  AnalysisResult, BackgroundResult, CodeAnchor, CodeReview, ReviewLine, ReviewPatch,
  ReviewReading, ReviewSymbol, StructureResult,
} from './code-review.js';
import type { Position, Turn } from './store.js';

export interface CodeReviewPort {
  active(): Pick<Position, 'pathId' | 'turnId'>;
  readonly busy: boolean;
  openCodeReview(id: string, pathId?: string, stop?: boolean): Promise<CodeReview>;
  reviewPatch(id: string, file: string): Promise<ReviewPatch>;
  reviewStructure(review: CodeReview, retry?: boolean): BackgroundResult<StructureResult>;
  reviewAnalysis(review: CodeReview, retry?: boolean): BackgroundResult<AnalysisResult>;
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
const changeColor = (text: string, code: number) => '\x1b[' + code + 'm' + text + '\x1b[39m';

type DiffRow = ReviewLine & { hunk?: number };
type Panel = 'structure' | 'chat' | 'analysis';

export class CodeReviewView {
  private panel: Panel = 'chat';
  private focus: 'diff' | 'panel' = 'panel';
  private file = 0;
  private row = 0;
  private column = 0;
  private rows: DiffRow[] = [];
  private patchRequest = 0;
  private loading = false;
  private patchError = '';
  private pendingAnchor?: CodeAnchor;
  private structureIndex = 0;
  private relationshipsVisible = false;
  private areaIndex = 0;
  private analysisIndex = 0;
  private analysisOffset = 0;
  private detailView?: 'coverage' | 'relations';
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
    this.draft = saved?.draft ?? '';
    this.editor.setText(this.draft);
    const file = review.files.findIndex(item => item.path === saved?.file);
    void this.loadFile(Math.max(0, file), saved?.anchor, saved);
  }

  get editing() {
    return this.panel === 'chat' && this.focus === 'panel';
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
    this.app.saveReviewReading(this.review.nodeId, {
      file: this.review.files[this.file]!.path, anchor: this.anchor(), draft: this.draft,
      row: this.row, column: this.column,
    });
  }
  dispose() {
    this.closed = true;
    this.save();
  }
  private async loadFile(index: number, anchor?: CodeAnchor, saved?: ReviewReading) {
    const request = ++this.patchRequest;
    this.file = adjusted(index, this.review.files.length);
    this.row = this.column = 0;
    this.rows = [];
    this.pendingAnchor = anchor;
    this.loading = true;
    this.patchError = '';
    this.repaint();
    try {
      const patch = await this.app.reviewPatch(this.review.originalId, this.review.files[this.file]!.path);
      if (request !== this.patchRequest) return;
      this.rows = patchRows(patch);
      if (saved?.row !== undefined) {
        this.row = adjusted(saved.row, this.rows.length);
        this.column = saved.column ?? 0;
      } else if (anchor) this.setAnchor(anchor);
    } catch (error) {
      if (request === this.patchRequest) this.patchError = clean(String(error));
    } finally {
      if (request === this.patchRequest) {
        this.loading = false;
        this.pendingAnchor = undefined;
        if (!anchor) this.syncAnalysis();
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
    if (index >= 0) this.row = index;
  }
  private syncAnalysis() {
    if (this.panel !== 'analysis') return;
    const anchor = this.anchor();
    const notes = this.app.reviewAnalysis(this.review).value?.notes;
    const index = closestNote(anchor, notes ?? []);
    if (index !== this.analysisIndex) this.analysisOffset = 0;
    this.analysisIndex = index;
  }

  async key(data: string) {
    if (this.detailView && matchesKey(data, 'escape')) { this.detailView = undefined; return; }
    if (matchesKey(data, 'escape')) { this.dispose(); this.exit(); return; }
    if (matchesKey(data, 'ctrl+x') && this.active && (this.sending || this.app.busy)) { await this.app.stop(); return; }
    if (matchesKey(data, 'f8')) { this.focus = 'diff'; return; }
    if (matchesKey(data, 'tab')) { this.focus = this.focus === 'diff' ? 'panel' : 'diff'; return; }
    if (matchesKey(data, 'f6')) { this.panel = 'chat'; this.focus = 'panel'; this.detailView = undefined; return; }
    if (matchesKey(data, 'f5') || matchesKey(data, 'f7')) {
      const graph = matchesKey(data, 'f5');
      const state = graph ? this.app.reviewStructure(this.review) : this.app.reviewAnalysis(this.review);
      if (state.value) {
        this.panel = graph ? 'structure' : 'analysis';
        this.focus = 'panel';
        this.detailView = undefined;
        this.message = '';
        this.syncAnalysis();
      } else if (state.error) {
        if (graph) this.app.reviewStructure(this.review, true);
        else this.app.reviewAnalysis(this.review, true);
        this.message = '已重试 ' + (graph ? '结构图' : 'AI 分析');
      }
      return;
    }
    if (this.focus === 'panel' && this.panel !== 'chat' && data.toLowerCase() === 'c') {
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
    if (this.focus === 'panel' && this.detailView) {
      this.detailOffset = move(data, this.detailOffset, Math.max(1, this.detailLength - this.detailPage + 1), this.detailPage);
      return;
    }
    if (this.focus === 'diff') this.diffKey(data);
    else if (this.panel === 'structure') this.structureKey(data);
    else if (this.panel === 'analysis') this.analysisKey(data);
    else this.chatKey(data);
  }
  private diffKey(data: string) {
    if (data === '[' || data === ']') {
      const index = adjusted(this.file + (data === '[' ? -1 : 1), this.review.files.length);
      if (index !== this.file) void this.loadFile(index);
      return;
    }
    if (matchesKey(data, 'enter') && this.patchError) { void this.loadFile(this.file); return; }
    if (matchesKey(data, 'left')) this.column = Math.max(0, this.column - 16);
    if (matchesKey(data, 'right')) this.column += 16;
    if (data.toLowerCase() === 'n' || data.toLowerCase() === 'p') {
      const direction = data.toLowerCase() === 'n' ? 1 : -1;
      for (let index = this.row + direction; this.rows[index]; index += direction) {
        if (this.rows[index]!.text.startsWith('@@')) { this.row = index; break; }
      }
    } else this.row = move(data, this.row, this.rows.length, this.diffPage);
    this.syncAnalysis();
  }
  private structureKey(data: string) {
    const symbols = this.app.reviewStructure(this.review).value?.symbols ?? [];
    const areas = groupAreas(symbols);
    if (matchesKey(data, 'left') || matchesKey(data, 'right')) {
      this.areaIndex = adjusted(this.areaIndex + (matchesKey(data, 'left') ? -1 : 1), areas.length);
      this.structureIndex = 0;
      this.relationshipsVisible = true;
    }
    const area = areas[this.areaIndex]?.symbols ?? [];
    const index = move(data, this.structureIndex, area.length, this.diffPage);
    if (index !== this.structureIndex) this.relationshipsVisible = true;
    this.structureIndex = index;
    const symbol = area[this.structureIndex];
    if (matchesKey(data, 'enter') && symbol) {
      this.relationshipsVisible = true;
      this.jump(symbol.anchor);
    }
  }
  private analysisKey(data: string) {
    const notes = this.app.reviewAnalysis(this.review).value?.notes ?? [];
    if (matchesKey(data, 'pageUp') || matchesKey(data, 'pageDown')) {
      this.analysisOffset = move(data, this.analysisOffset, Math.max(1, this.detailLength - this.detailPage + 1), this.detailPage);
      return;
    }
    if (!(['up', 'down', 'home', 'end', 'enter'] as const).some(key => matchesKey(data, key))) return;
    const index = this.analysisIndex < 0 && !matchesKey(data, 'end')
      ? 0 : move(data, this.analysisIndex, notes.length, 1);
    if (index !== this.analysisIndex || matchesKey(data, 'enter')) {
      const note = notes[index];
      if (note) { this.analysisIndex = index; this.analysisOffset = 0; this.jump(note.anchor); }
    }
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
    const left = this.diffBody(leftWidth, diffHeight);
    const right = this.panelBody(rightWidth, panelHeight);
    if (!wide) return [...left, '─'.repeat(width), ...right].slice(0, height);
    return Array.from({ length: height }, (_, i) => fit(left[i] ?? '', leftWidth) + ' │ ' + fit(right[i] ?? '', rightWidth));
  }

  private diffBody(width: number, height: number) {
    const file = this.review.files[this.file]!;
    const heading = cursor(this.focus === 'diff') + singleLine(file.path) + '  ' + (this.file + 1) + '/' + this.review.files.length;
    this.diffPage = Math.max(1, height - 1);
    const number = (value?: number) => (value?.toString() ?? '').padStart(5);
    const lines = this.rows.slice(this.row, this.row + this.diffPage).map(line => {
      const text = sliceByColumn(clean(line.text).replaceAll('\t', '    '), this.column, Math.max(1, width - 12));
      const code = line.hunk !== undefined && line.text.startsWith('+') ? 32
        : line.hunk !== undefined && line.text.startsWith('-') ? 31 : line.text.startsWith('@@') ? 36 : 39;
      return code === 39 && line.hunk === undefined ? sliceByColumn(clean(line.text), this.column, width)
        : number(line.old) + ' ' + number(line.new) + ' ' + changeColor(text, code);
    });
    const placeholder = this.loading ? '正在读取原始差异…'
      : this.patchError ? this.patchError + ' · Enter 重试' : '仅元数据变化或无文本差异';
    return [heading, ...(lines.length ? lines : [placeholder])].slice(0, height);
  }
  private panelBody(width: number, height: number) {
    const graph = this.app.reviewStructure(this.review);
    const analysis = this.app.reviewAnalysis(this.review);
    const tab = (panel: Panel, label: string, state?: BackgroundResult<unknown>) =>
      (this.panel === panel ? '[' + label + ']' : label) +
      (state?.pending ? ' 分析中' : state?.error ? ' 失败↻' : '');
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
      : this.panel === 'analysis' && analysis.value ? this.analysisBody(analysis.value, width, room) : [];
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
    const areas = groupAreas(data.symbols);
    const selected = areas[this.areaIndex]?.symbols[this.structureIndex];
    const links = data.relations.filter(edge => edge.from === selected?.id || edge.to === selected?.id);
    const coverage = coverageLine(data.coverage);
    const detail = this.relationshipsVisible ? links.map(edge => {
      const outgoing = edge.from === selected?.id;
      const name = data.symbols.find(symbol => symbol.id === (outgoing ? edge.to : edge.from))?.name;
      return (outgoing ? '→ ' : '← ') + clean(edge.kind) + ' · ' + clean(name ?? '') + ' · AI 推断 · ' +
        clean(edge.detail) + ' · ' + clean(edge.anchor.file) + ':' + edge.anchor.start;
    }) : [];
    if (data.unresolved.length) detail.push('未解析 · ' + data.unresolved.map(clean).join('、'));
    if (this.detailView === 'relations')
      return this.detailBody(['关系 · ' + clean(selected?.name ?? ''), ...(detail.length ? detail : ['无可定位的直接关系'])], width, room);
    const showDetail = detail.flatMap(line => wrapTextWithAnsi(line, width)).slice(0, Math.floor(room / 3));
    const height = Math.max(1, room - 1 - showDetail.length);
    const columns = width >= 72 ? areas : [areas[this.areaIndex]].filter(area => area !== undefined);
    const columnWidth = Math.max(1, Math.floor((width - (columns.length - 1) * 2) / Math.max(1, columns.length)));
    const bodies = columns.map(area => {
      const active = area === areas[this.areaIndex];
      const index = active ? this.structureIndex : 0;
      const first = Math.max(0, index - Math.floor((height - 1) / 4));
      const lines = area.symbols.slice(first).flatMap((symbol, i, all) => [
        ...(i === 0 || all[i - 1]?.group !== symbol.group ? [singleLine(symbol.group)] : []),
        cursor(active && first + i === index) + symbol.change + ' ' + singleLine(symbol.name),
        '    ' + singleLine(symbol.purpose),
      ]);
      return [singleLine(area.name), ...lines].slice(0, height);
    });
    const body = Array.from({ length: Math.max(0, ...bodies.map(lines => lines.length)) }, (_, i) =>
      bodies.map(lines => fit(lines[i] ?? '', columnWidth)).join('  '));
    if (!body.length) body.push('没有可定位的定义 · 可继续浏览左侧文件和变更块');
    return [coverage, ...body, ...showDetail].slice(0, room);
  }
  private analysisBody(data: AnalysisResult, width: number, room: number) {
    if (!room) return [];
    const overview = wrapTextWithAnsi(clean(data.overview), width).slice(0, Math.max(1, Math.floor(room / 3)));
    const coverage = coverageLine(data.coverage);
    const start = Math.max(0, this.analysisIndex);
    const lines = data.notes.slice(start).flatMap((note, index) => wrapTextWithAnsi(
      cursor(start + index === this.analysisIndex) + clean(note.anchor.file) + ':' +
      (note.anchor.side === 'old' ? '旧' : '新') + note.anchor.start + '\n' + clean(note.text), width));
    const unmatched = this.analysisIndex < 0 ? ['当前变更位置没有对应说明'] : [];
    const heading = [coverage, ...overview, ...unmatched];
    this.detailPage = Math.max(1, room - heading.length);
    this.detailLength = lines.length;
    this.analysisOffset = adjusted(this.analysisOffset, Math.max(1, lines.length - this.detailPage + 1));
    return [...heading, ...lines.slice(this.analysisOffset, this.analysisOffset + this.detailPage)].slice(0, room);
  }
  private coverageBody(coverage: StructureResult['coverage'] | undefined, width: number, room: number) {
    if (!coverage) return [];
    const included = coverage.included.map(item => clean(item.file) + ' · 块 ' + (item.hunk + 1) + ' · 已纳入');
    const omitted = coverage.omitted.map(item => clean(item.file) +
      (item.hunk === undefined ? '' : ' · 块 ' + (item.hunk + 1)) + ' · ' + item.reason);
    return this.detailBody([coverageLine(coverage), ...omitted, ...included], width, room);
  }
  private detailBody(entries: string[], width: number, room: number) {
    const rows = entries.flatMap(line => wrapTextWithAnsi(line, width));
    this.detailPage = Math.max(1, room);
    this.detailLength = rows.length;
    this.detailOffset = adjusted(this.detailOffset, Math.max(1, rows.length - this.detailPage + 1));
    return rows.slice(this.detailOffset, this.detailOffset + this.detailPage);
  }
}

function patchRows(patch: ReviewPatch): DiffRow[] {
  return [
    ...patch.headers.map(text => ({ text })),
    ...patch.hunks.flatMap((hunk, index) => [
      { text: hunk.header, hunk: index },
      ...hunk.lines.map(line => ({ ...line, hunk: index })),
      ...(hunk.followingHeaders ?? []).map(text => ({ text })),
    ]),
  ];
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

function closestNote(anchor: CodeAnchor | undefined, notes: AnalysisResult['notes']) {
  if (!anchor) return -1;
  let found = -1, span = Infinity;
  for (const [index, note] of notes.entries()) {
    const target = note.anchor;
    if (target.file !== anchor.file || target.hunk !== anchor.hunk || target.side !== anchor.side ||
        target.start > anchor.start || target.end < anchor.start || target.end - target.start >= span) continue;
    found = index;
    span = target.end - target.start;
  }
  return found;
}

function groupAreas(symbols: ReviewSymbol[]) {
  const areas = new Map<string, ReviewSymbol[]>();
  for (const symbol of symbols) {
    const top = symbol.anchor.file.includes('/') ? symbol.anchor.file.split('/')[0]! : '项目根目录';
    const name = areas.has(top) || areas.size < 2 ? top : '其他目录';
    let group = areas.get(name);
    if (!group) areas.set(name, group = []);
    group.push(symbol);
  }
  return [...areas].map(([name, list]) => ({
    name,
    symbols: list.toSorted((a, b) => a.group.localeCompare(b.group)),
  }));
}

function coverageLine(coverage: StructureResult['coverage']) {
  const count = new Set(coverage.included.map(entry => entry.file)).size;
  return '文本证据 ' + count + '/' + coverage.fileCount + ' 文件 · C 覆盖' +
    (coverage.omitted.length ? ' (' + coverage.omitted.length + ' 项未纳入)' : '');
}
