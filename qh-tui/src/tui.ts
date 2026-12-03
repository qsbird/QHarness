import {
  Editor,
  matchesKey,
  replaceControlCharacters,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
} from '@earendil-works/pi-tui';
import type { Candidate } from './merge.js';
import type { Turn } from './store.js';

type Node = Pick<
  Turn,
  'id' | 'parent' | 'pathId' | 'kind' | 'text' | 'answer' | 'before' | 'after' | 'anchor' | 'preAnchor'
>;
type Path = { id: string; ref: string; tip: string };
type Review = {
  id: string;
  source: string;
  target: string;
  targetPathId: string;
  targetTipAtReview: string;
  sourcePathId: string;
  candidates: Candidate[];
};
type Recovery = 'original' | 'target' | 'attach';
type Switch = { id: string; before: boolean; fork: boolean; pathId?: string };
type Stale = 'latest' | 'original';

/** View boundary. Navigation and rendering may read the port; only named actions mutate it. */
export interface WorkbenchPort {
  active(): { pathId: string; turnId: string; ref: string };
  paths(): readonly Path[];
  turns(): readonly Node[];
  preview(id: string): { turn: Node; transcript: string; sources: string[] };
  activate(
    id: string,
    boundary: 'before' | 'after',
    opts?: { stop?: boolean; forceFork?: boolean; pathId?: string }
  ): Promise<{ prefill: string }>;
  prepareMerge(
    source: string,
    target: string,
    opts?: { sourcePathId?: string; targetPathId?: string }
  ): Promise<Review>;
  sendReviewedMerge(
    id: string,
    text: string,
    items: string[],
    stale?: Stale,
    itemTexts?: Record<string, string>
  ): Promise<unknown>;
  recover(choice: Recovery, parentTurnId?: string): Promise<unknown>;
  recoveryChoices(): Recovery[];
  issue(): string | null;
  watchError(): string | null;
  readyDrafts(): readonly Review[];
  busy: boolean;
  readonly nativeQueued?: number;
}

const cyan = (s: string) => '\x1b[36m' + s + '\x1b[39m';
const bold = (s: string) => '\x1b[1m' + s + '\x1b[22m';
const dim = (s: string) => '\x1b[2m' + s + '\x1b[22m';
export const editorTheme: EditorTheme = {
  borderColor: cyan,
  selectList: { selectedPrefix: cyan, selectedText: bold, description: dim, scrollInfo: dim, noMatch: dim },
};
const clean = (s: string) =>
  stripTerminalSequences(s).split(/\r?\n/).map(replaceControlCharacters).join('\n');
const summary = (s: string) => clean(s).replace(/\s+/g, ' ').trim();
// Display control bytes in imported prompts as literal escapes. Final text in
// the editor is exactly what the user can inspect, edit, and choose to send.
const editable = (s: string) =>
  s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
const kinds: Record<Node['kind'], string> = {
  root: '起点',
  chat: '问答',
  sync: '手改同步',
  aborted: '已中止',
  merge: '采纳',
};
type TreeRow = { turn: Node; pathId: string; prefix: string; round: number };

/** A tip may belong to several writable paths before their first turn. */
function treeRows(turns: readonly Node[], paths: readonly Path[]): TreeRow[] {
  const children = new Map<string | null, Node[]>();
  const tips = new Map<string, Path[]>();
  for (const turn of turns) {
    const list = children.get(turn.parent) ?? [];
    list.push(turn);
    children.set(turn.parent, list);
  }
  for (const p of paths) {
    const group = tips.get(p.tip) ?? [];
    group.push(p);
    tips.set(p.tip, group);
  }
  const result: TreeRow[] = [];
  type Visit = { node: Node; indent: string; last: boolean; siblings: boolean; round: number };
  const stack: Visit[] = (children.get(null) ?? [])
    .map((node) => ({ node, indent: '', last: true, siblings: false, round: 0 }))
    .reverse();
  while (stack.length) {
    const { node, indent, last, siblings, round } = stack.pop()!;
    const nextRound = round + (node.kind === 'root' || node.kind === 'sync' ? 0 : 1);
    const prefix = node.parent === null ? '' : indent + (last ? '└─ ' : '├─ ');
    result.push({ turn: node, pathId: node.pathId, prefix, round: nextRound });
    for (const p of tips.get(node.id) ?? []) {
      if (p.id !== node.pathId)
        result.push({ turn: node, pathId: p.id, prefix: prefix + '↳ ', round: nextRound });
    }
    const nested = children.get(node.id) ?? [];
    // Reserve a column for each fork. A long run of turns on one path stays in view.
    const childIndent = siblings ? indent + (last ? '   ' : '│  ') : indent;
    for (let i = nested.length - 1; i >= 0; i--) {
      stack.push({
        node: nested[i]!,
        round: nextRound,
        last: i === nested.length - 1,
        siblings: nested.length > 1,
        indent: childIndent,
      });
    }
  }
  return result;
}
type Screen = 'tree' | 'review' | 'compare' | 'prompt' | 'candidate' | 'sources' | 'drafts';
type Dialog = { kind: 'switch'; request: Switch } | { kind: 'stale' } | { kind: 'recover' };
type EditorDraft = { text: string; selection: string };

export class Workbench implements Component {
  readonly capturesViewportInput = true;
  private screen: Screen = 'tree';
  private dialog?: Dialog;
  private highlighted = '';
  private pathHint = '';
  private source?: { id: string; pathId: string };
  private detailOffset = 0;
  private treeColumn = 0;
  private help = false;
  private helpOffset = 0;
  private review?: Review;
  private choice = 0;
  private selected = new Set<string>();
  private expanded = false;
  private reviewPrompt?: EditorDraft;
  private candidateEdits = new Map<string, string>();
  private sources: string[] = [];
  private evidenceReturn: 'review' | 'tree' = 'tree';
  private viewingEvidence = false;
  private evidenceIndex = 0;
  private draftIndex = 0;
  private message = '';
  private working = 0;
  private tree?: { rows: TreeRow[]; labels: Map<string, string> };
  private rowIndex = 0;
  private details?: { text: string; width: number; next: number; lines: string[] };
  private readonly transcriptCache = new Map<string, string>();

  constructor(
    private app: WorkbenchPort,
    private editor: Editor,
    private rows: () => number,
    private repaint: () => void,
    private close: (result?: { prefill: string }) => void
  ) {
    this.editor.disableSubmit = true;
    this.enterTree();
  }
  invalidate() {
    this.editor.invalidate();
  }
  change() {
    this.tree = undefined;
    this.repaint();
  }
  private enterTree() {
    const a = this.app.active();
    this.screen = 'tree';
    this.highlighted = a.turnId;
    this.pathHint = a.pathId;
    this.detailOffset = 0;
    this.viewingEvidence = false;
  }
  private treeData() {
    if (!this.tree) {
      const paths = this.app.paths();
      this.tree = {
        rows: treeRows(this.app.turns(), paths),
        labels: new Map(paths.map((p, i) => [p.id, summary(pathLabel(i) + ' · ' + p.ref)])),
      };
    }
    return this.tree;
  }
  private indexIn(rows: TreeRow[]) {
    const current = rows[this.rowIndex];
    if (current?.turn.id === this.highlighted && current.pathId === this.pathHint) return this.rowIndex;
    const idx = rows.findIndex((r) => r.turn.id === this.highlighted && r.pathId === this.pathHint);
    this.rowIndex =
      idx >= 0
        ? idx
        : Math.max(
            0,
            rows.findIndex((r) => r.turn.id === this.highlighted)
          );
    return this.rowIndex;
  }
  private select(row: TreeRow) {
    this.highlighted = row.turn.id;
    this.pathHint = row.pathId;
    this.detailOffset = 0;
  }
  private evidence(id: string) {
    let body = this.transcriptCache.get(id);
    if (body === undefined) {
      body = clean(this.app.preview(id).transcript);
      if (this.transcriptCache.size >= 64)
        this.transcriptCache.delete(this.transcriptCache.keys().next().value!);
      this.transcriptCache.set(id, body);
    }
    return body;
  }
  private async action(fn: () => Promise<void>) {
    this.working++;
    this.message = '';
    this.repaint();
    try {
      await fn();
    } catch (e) {
      this.message = e instanceof Error ? e.message : String(e);
    } finally {
      this.working--;
      this.change();
    }
  }
  private async activate(req: Switch, stop = false) {
    if (this.app.busy && !stop) {
      this.dialog = { kind: 'switch', request: req };
      return;
    }
    await this.action(async () => {
      const res = await this.app.activate(req.id, req.before ? 'before' : 'after', {
        stop,
        forceFork: req.fork,
        pathId: req.pathId,
      });
      this.source = undefined;
      this.close({ prefill: res.prefill });
    });
  }
  private openReview(draft: Review) {
    this.review = draft;
    this.screen = 'review';
    this.selected.clear();
    this.choice = 0;
    this.expanded = false;
    this.candidateEdits.clear();
    this.reviewPrompt = undefined;
    this.detailOffset = 0;
  }
  private visibleChoices() {
    return this.review?.candidates.filter((c) => this.expanded || c.state !== 'adopted') ?? [];
  }
  private chosen() {
    return this.visibleChoices()[this.choice];
  }
  private async merge(row: TreeRow) {
    if (!this.source) {
      this.source = { id: row.turn.id, pathId: row.pathId };
      return;
    }
    if (this.working || this.app.busy) return;
    if (this.source.id === row.turn.id) {
      this.message = '请选择另一个轮次作为接收位置';
      return;
    }
    const src = this.source;
    await this.action(async () => {
      const draft = await this.app.prepareMerge(src.id, row.turn.id, {
        sourcePathId: src.pathId,
        targetPathId: row.pathId,
      });
      this.source = undefined;
      if (this.screen === 'tree' && this.highlighted === row.turn.id && this.pathHint === row.pathId)
        this.openReview(draft);
      else this.message = '审阅草稿已就绪，树屏按 D 打开';
    });
  }
  private compose() {
    const items = this.review!.candidates.filter((c) => this.selected.has(c.id));
    if (!items.length) {
      this.message = '请先用空格选取结论';
      return;
    }
    const selection = JSON.stringify(items.map((c) => [c.id, this.candidateEdits.get(c.id) ?? c.text]));
    if (this.reviewPrompt?.selection !== selection)
      this.reviewPrompt = {
        selection,
        text: items.map((c) => this.candidateEdits.get(c.id) ?? c.text).join('\n\n'),
      };
    this.editor.setText(editable(this.reviewPrompt.text));
    this.screen = 'prompt';
    this.message = '';
  }
  private async submitReview(stale?: Stale) {
    if (this.working || !this.review) return;
    const text = this.editor.getExpandedText(),
      d = this.review;
    if (!text.trim()) return;
    if (!stale && this.app.paths().find((p) => p.id === d.targetPathId)?.tip !== d.targetTipAtReview) {
      this.dialog = { kind: 'stale' };
      return;
    }
    await this.action(async () => {
      const itemTexts = Object.fromEntries(
        d.candidates
          .filter((c) => this.selected.has(c.id))
          .map((c) => [c.id, this.candidateEdits.get(c.id) ?? c.text])
      );
      try {
        await this.app.sendReviewedMerge(d.id, text, [...this.selected], stale, itemTexts);
      } catch (e) {
        if (String(e).includes('STALE_TARGET')) {
          this.dialog = { kind: 'stale' };
          return;
        }
        throw e;
      }
      this.review = undefined;
      this.close({ prefill: '' });
    });
  }
  private showSources(ids: string[], back: 'review' | 'tree') {
    if (!ids.length) {
      this.message = '本轮没有采纳来源';
      return;
    }
    this.sources = ids;
    this.evidenceReturn = back;
    this.evidenceIndex = 0;
    this.screen = 'sources';
    this.detailOffset = 0;
  }
  private async dialogKey(data: string) {
    const d = this.dialog!;
    if (matchesKey(data, 'escape') || data === 'n') {
      this.dialog = undefined;
      return;
    }
    if (d.kind === 'switch' && data.toLowerCase() === 'y') {
      this.dialog = undefined;
      await this.activate(d.request, true);
    }
    if (d.kind === 'stale' && (data === '1' || data === '2')) {
      this.dialog = undefined;
      await this.submitReview(data === '1' ? 'latest' : 'original');
    }
    if (d.kind === 'recover') {
      const choice = ({ '1': 'original', '2': 'target', '3': 'attach' } as const)[data as '1' | '2' | '3'];
      if (choice && this.app.recoveryChoices().includes(choice)) {
        this.dialog = undefined;
        await this.action(async () => {
          await this.app.recover(
            choice,
            choice === 'attach' && this.screen === 'tree' ? this.highlighted : undefined
          );
          this.close({ prefill: '' });
        });
      }
    }
  }
  handleInput(data: string) {
    void this.key(data).catch((e) => {
      this.message = String(e);
      this.repaint();
    });
  }
  async key(data: string) {
    try {
      if (!['prompt', 'candidate'].includes(this.screen) && /^[A-Z]$/.test(data)) data = data.toLowerCase();
      if (matchesKey(data, 'ctrl+c')) {
        if (!this.working) this.close();
        return;
      }
      if (matchesKey(data, 'f1')) {
        this.help = !this.help;
        this.helpOffset = 0;
        return;
      }
      if (this.help) {
        if (matchesKey(data, 'escape')) this.help = false;
        if (matchesKey(data, 'down')) this.helpOffset++;
        if (matchesKey(data, 'up')) this.helpOffset = Math.max(0, this.helpOffset - 1);
        return;
      }
      if (this.dialog) {
        await this.dialogKey(data);
        return;
      }
      if (matchesKey(data, 'f4') && this.app.recoveryChoices().length) {
        this.dialog = { kind: 'recover' };
        return;
      }
      if (this.screen === 'tree') await this.treeKey(data);
      else if (this.screen === 'prompt' || this.screen === 'candidate') {
        if (this.working) return;
        if (matchesKey(data, 'escape')) {
          if (this.screen === 'prompt' && this.reviewPrompt)
            this.reviewPrompt.text = this.editor.getExpandedText();
          this.screen = 'review';
          return;
        }
        if (matchesKey(data, 'enter')) {
          if (this.screen === 'candidate') {
            const candidate = this.chosen();
            if (candidate) this.candidateEdits.set(candidate.id, this.editor.getExpandedText());
            this.screen = 'review';
          } else await this.submitReview();
        } else this.editor.handleInput(data);
      } else if (this.screen === 'review') {
        if (this.working) return;
        if (matchesKey(data, 'escape')) {
          this.screen = 'tree';
          return;
        }
        if (data === 'v') {
          this.expanded = !this.expanded;
          this.choice = 0;
          this.detailOffset = 0;
          return;
        }
        if (data === 'c') {
          this.screen = 'compare';
          this.detailOffset = 0;
          return;
        }
        this.choice = move(data, this.choice, this.visibleChoices().length);
        const c = this.chosen();
        if (data === ' ' && c) {
          this.selected.has(c.id) ? this.selected.delete(c.id) : this.selected.add(c.id);
        }
        if (data === 'i' && c) {
          this.editor.setText(editable(this.candidateEdits.get(c.id) ?? c.text));
          this.screen = 'candidate';
        }
        if (data === 'e' && c) this.showSources(c.sources, 'review');
        if (matchesKey(data, 'enter')) this.compose();
        this.scrollDetails(data);
      } else if (this.screen === 'compare') {
        if (matchesKey(data, 'escape') || data === 'c') {
          this.screen = 'review';
          this.detailOffset = 0;
        } else this.scrollDetails(data);
      } else if (this.screen === 'sources') {
        if (matchesKey(data, 'escape')) {
          this.screen = this.evidenceReturn;
          return;
        }
        this.evidenceIndex = move(data, this.evidenceIndex, this.sources.length);
        if (matchesKey(data, 'enter')) {
          this.highlighted = this.sources[this.evidenceIndex]!;
          this.pathHint = '';
          this.screen = 'tree';
          this.viewingEvidence = true;
          this.detailOffset = 0;
        }
      } else if (this.screen === 'drafts') {
        if (matchesKey(data, 'escape')) {
          this.screen = 'tree';
          return;
        }
        const drafts = this.app.readyDrafts();
        this.draftIndex = move(data, this.draftIndex, drafts.length);
        if (matchesKey(data, 'enter') && drafts[this.draftIndex]) this.openReview(drafts[this.draftIndex]!);
      }
    } finally {
      this.repaint();
    }
  }
  private scrollDetails(data: string) {
    if (matchesKey(data, 'pageDown')) this.detailOffset += Math.max(1, Math.floor(this.rows() / 3));
    if (matchesKey(data, 'pageUp'))
      this.detailOffset = Math.max(0, this.detailOffset - Math.max(1, Math.floor(this.rows() / 3)));
  }
  private async treeKey(data: string) {
    if (this.working) return;
    if (data === 'q') {
      this.close();
      return;
    }
    if (matchesKey(data, 'right')) this.treeColumn += 16;
    if (matchesKey(data, 'left')) this.treeColumn = Math.max(0, this.treeColumn - 16);
    const { rows } = this.treeData();
    if (!rows.length) return;
    const i = this.indexIn(rows);
    this.rowIndex = move(data, i, rows.length);
    const row = rows[this.rowIndex]!;
    if (row !== rows[i]) this.select(row);
    if (matchesKey(data, 'escape')) {
      if (this.viewingEvidence) {
        this.viewingEvidence = false;
        this.screen = 'sources';
      } else if (this.source) this.source = undefined;
      else this.close();
      return;
    }
    if (data === 'e') this.showSources(this.app.preview(row.turn.id).sources, 'tree');
    if (data === 'd') {
      this.screen = 'drafts';
      this.draftIndex = 0;
    }
    if (data === 'm') await this.merge(row);
    if (matchesKey(data, 'enter') || data === 'f' || data === 'r') {
      if (data === 'r' && row.turn.kind !== 'chat' && row.turn.kind !== 'merge') {
        this.message = '选择问答或合入轮次以改写提问';
        return;
      }
      await this.activate({
        id: row.turn.id,
        before: data === 'r',
        fork: data === 'f' || data === 'r',
        pathId: row.pathId,
      });
    }
    this.scrollDetails(data);
  }
  private clipDetails(text: string, width: number, height: number) {
    if (!this.details || this.details.text !== text || this.details.width !== width)
      this.details = { text, width, next: 0, lines: [] };
    const page = this.details;
    // Tool transcripts can contain thousands of lines. Wrap further lines as the user scrolls.
    while (page.lines.length < this.detailOffset + height && page.next <= text.length) {
      const newline = text.indexOf('\n', page.next);
      const end = newline < 0 ? text.length : newline;
      for (const line of wrapTextWithAnsi(text.slice(page.next, end), width)) page.lines.push(line);
      page.next = end + 1;
    }
    this.detailOffset = Math.min(this.detailOffset, Math.max(0, page.lines.length - height));
    return page.lines.slice(this.detailOffset, this.detailOffset + height);
  }
  private treeBody(width: number, height: number) {
    const { rows, labels } = this.treeData(),
      i = this.indexIn(rows),
      current = rows[i];
    if (!current) return ['暂无轮次'];
    const n = Math.max(1, Math.floor(height / 2));
    const active = this.app.active();
    const list = windowOf(rows, i, n, (r, idx) => {
      const tag = active.turnId === r.turn.id && active.pathId === r.pathId ? ' ●' : '';
      const line =
        (idx === i ? '› ' : '  ') +
        r.prefix +
        (labels.get(r.pathId) ?? summary(r.pathId)) +
        ' · ' +
        r.round +
        ' ' +
        kinds[r.turn.kind] +
        tag +
        '  ' +
        summary(r.turn.text);
      return line;
    });
    if (this.treeColumn > 0)
      this.treeColumn = Math.min(
        this.treeColumn,
        Math.max(0, ...list.map((line) => visibleWidth(line) - width))
      );
    for (let j = 0; j < list.length; j++) {
      const selected = list[j]!.startsWith('›');
      const visible = sliceByColumn(list[j]!, this.treeColumn, width);
      list[j] = selected ? cyan(visible) : visible;
    }
    const preview = this.evidence(current.turn.id) || summary(current.turn.answer || current.turn.text);
    const label = this.source
      ? '合入来源 ' + this.source.id + ' → 请选择目标'
      : '预览 ' + current.turn.id + ' · ' + kinds[current.turn.kind];
    return [...list, dim(label), ...this.clipDetails(preview, width, Math.max(1, height - list.length - 1))];
  }
  private reviewBody(width: number, height: number) {
    const choices = this.visibleChoices(),
      c = this.chosen();
    const n = Math.max(1, Math.floor(height / 2));
    const list = windowOf(choices, this.choice, n, (item, i) => {
      const state =
        item.state === 'adopted'
          ? '已采纳'
          : item.state === 'revision'
            ? '修订'
            : item.seenBefore
              ? '仍可选'
              : '新增';
      const row =
        (i === this.choice ? '› ' : '  ') +
        (this.selected.has(item.id) ? '[x] ' : '[ ] ') +
        state +
        ' · ' +
        summary(this.candidateEdits.get(item.id) ?? item.text);
      return i === this.choice ? cyan(row) : row;
    });
    if (!c) return ['没有待展示条目，V 展开已采纳项'];
    return [
      ...list,
      dim('来源 ' + c.sources.join(' / ')),
      ...this.clipDetails(
        clean(this.candidateEdits.get(c.id) ?? c.text),
        width,
        Math.max(1, height - list.length - 1)
      ),
    ];
  }
  private comparison(width: number, height: number) {
    const draft = this.review!;
    const turns = new Map(this.app.turns().map((t) => [t.id, t]));
    const lineage = (id: string) => {
      const path: Node[] = [];
      for (let t = turns.get(id); t; t = t.parent ? turns.get(t.parent) : undefined) path.push(t);
      return path.reverse();
    };
    const source = lineage(draft.source),
      target = lineage(draft.target);
    let index = 0;
    while (index < source.length && index < target.length && source[index]!.id === target[index]!.id) index++;
    const header = dim('公共轮次 ' + (source[index - 1]?.id ?? '—'));
    const section = (path: Node[], column: number) => {
      const lines: string[] = [];
      for (const node of path.slice(index)) {
        lines.push(cyan(kinds[node.kind] + ' · ' + node.id));
        for (const l of wrapTextWithAnsi(
          this.evidence(node.id) || clean(node.text + '\n' + node.answer),
          column
        ))
          lines.push(l);
      }
      return lines.length ? lines : [dim('此路径止于公共轮次')];
    };
    let text: string[];
    if (width < 65) {
      text = [
        bold('来源 ' + draft.source),
        ...section(source, width),
        bold('目标 ' + draft.target),
        ...section(target, width),
      ];
    } else {
      const column = Math.floor((width - 3) / 2);
      const left = [bold('来源 ' + draft.source), ...section(source, column)];
      const right = [bold('目标 ' + draft.target), ...section(target, column)];
      text = Array.from(
        { length: Math.max(left.length, right.length) },
        (_, i) => truncateToWidth(left[i] ?? '', column, '', true) + ' │ ' + (right[i] ?? '')
      );
    }
    this.detailOffset = Math.min(this.detailOffset, Math.max(0, text.length - height + 1));
    return [header, ...text.slice(this.detailOffset, this.detailOffset + Math.max(0, height - 1))];
  }
  render(inputWidth: number): string[] {
    const width = Math.max(1, inputWidth),
      h = Math.max(3, this.rows());
    const editing = this.screen === 'candidate' || this.screen === 'prompt';
    this.editor.focused = editing && !this.dialog && !this.help;
    const titles: Record<Screen, string> = {
      tree: '轮次树',
      review: '合入 Review',
      compare: '分支对照',
      prompt: '最终提示词',
      candidate: '编辑结论',
      sources: '证据来源',
      drafts: '待发送草稿',
    };
    const title = bold('QHarness  /  ' + titles[this.screen]);
    const hints: Record<Screen, string> = {
      tree: '↑↓ 预览 · Enter 继续 · F 分叉 · R 改写 · M 来源/目标 · E 来源 · D 草稿 · Esc 返回对话 · ←→ 平移 · PgUp/PgDn 预览正文 · Q 关闭轮次树',
      review: '↑↓ 选择 · 空格 勾选 · I 改写 · E 来源 · C 对照 · V 已采纳 · Enter 审最终提示词 · Esc 树',
      compare: 'PgUp/PgDn 浏览两条路径的证据 · Esc 返回审阅',
      prompt: 'Enter 恢复目标并发送 · Shift+Enter 换行 · Esc 返回逐项审阅',
      candidate: 'Enter 保存 · Shift+Enter 换行 · Esc 取消',
      sources: '↑↓ 选择证据 · Enter 定位轮次 · Esc 返回',
      drafts: '↑↓ 选择草稿 · Enter 审阅 · Esc 返回树',
    };
    if (this.help) {
      const helpLines = wrapTextWithAnsi(
        (hints[this.screen] + ' · F4 处理工作区阻碍 · Ctrl+C 关闭').split(' · ').join('\n'),
        width
      );
      this.helpOffset = Math.min(this.helpOffset, Math.max(0, helpLines.length - h + 2));
      return [
        title,
        ...helpLines.slice(this.helpOffset, this.helpOffset + h - 2),
        dim('↑↓ 浏览 · Esc 返回'),
      ].map((line) => truncateToWidth(line, width, ''));
    }
    const issue = this.app.issue();
    const notices: string[] = [];
    const recoveries = issue ? this.app.recoveryChoices() : [];
    if (issue) notices.push('⚠ ' + summary(issue) + (recoveries.length ? ' · F4 处理现场' : ''));
    else if (this.app.watchError()) notices.push('⚠ ' + summary(this.app.watchError()!));
    if (this.message) notices.push(summary(this.message));
    if (this.working || this.app.busy) notices.push('处理中…');
    if (this.dialog?.kind === 'switch') {
      const queued = this.app.nativeQueued ?? 0;
      notices.push(
        (queued ? '将取消当前路径排队的 ' + queued + ' 条消息。' : '任务仍在运行。') +
          'Y 停止并切换 · Esc 继续当前任务'
      );
    }
    if (this.dialog?.kind === 'stale')
      notices.push('接收分支已推进。1 发至最新位置 · 2 从原目标分叉 · Esc 返回');
    if (this.dialog?.kind === 'recover') {
      const actions = {
        original: '1 恢复原位置',
        target: '2 完成目标恢复',
        attach: '3 将磁盘现状接到选定位置',
      };
      notices.push([...recoveries.map((k) => actions[k]), 'Esc 关闭'].join(' · '));
    }
    const footer = wrapTextWithAnsi('F1 键位 · ' + hints[this.screen], width)
      .slice(0, Math.max(1, Math.floor(h / 4)))
      .map(dim);
    const room = Math.max(1, h - 1 - footer.length - notices.length);
    let body: string[];
    switch (this.screen) {
      case 'tree':
        body = this.treeBody(width, room);
        break;
      case 'review':
        body = this.reviewBody(width, room);
        break;
      case 'compare':
        body = this.comparison(width, room);
        break;
      case 'sources':
        body = windowOf(
          this.sources,
          this.evidenceIndex,
          room,
          (id, i) =>
            (i === this.evidenceIndex ? '› ' : '  ') + id + '  ' + summary(this.app.preview(id).turn.text)
        );
        break;
      case 'drafts': {
        const drafts = this.app.readyDrafts();
        body = windowOf(
          drafts,
          this.draftIndex,
          room,
          (d, i) => (i === this.draftIndex ? '› ' : '  ') + d.source + ' → ' + d.target
        );
        if (!body.length) body = ['没有待发送草稿'];
        break;
      }
      default: {
        const d = this.review!;
        const target = this.app.paths().find((p) => p.id === d.targetPathId)?.ref ?? d.targetPathId;
        body = [
          dim('目标 ' + summary(target) + ' · ' + d.target),
          ...this.editor.render(width).slice(-Math.max(1, room - 1)),
        ];
        break;
      }
    }
    const page = [title, ...body.slice(0, room)];
    while (page.length + notices.length + footer.length < h) page.push('');
    return [...page, ...notices, ...footer].slice(0, h).map((line) => truncateToWidth(line, width, ''));
  }
}

function move(data: string, index: number, length: number) {
  if (matchesKey(data, 'up')) return Math.max(0, index - 1);
  if (matchesKey(data, 'down')) return Math.max(0, Math.min(length - 1, index + 1));
  if (matchesKey(data, 'home')) return 0;
  if (matchesKey(data, 'end')) return Math.max(0, length - 1);
  return index;
}
function windowOf<T>(
  items: readonly T[],
  index: number,
  count: number,
  line: (item: T, i: number) => string
) {
  const start = Math.max(0, Math.min(index - Math.floor(count / 2), items.length - count));
  return items.slice(start, start + count).map((item, i) => line(item, start + i));
}

/** Stable display names for paths in their persisted creation order. */
function pathLabel(index: number) {
  let label = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
    label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
  return label || '?';
}

export function destinationLine(
  app: Pick<WorkbenchPort, 'active' | 'paths'> & { roundNumber(id: string): number }
) {
  const active = app.active(),
    paths = app.paths();
  return (
    '发送到 ' +
    pathLabel(paths.findIndex((p) => p.id === active.pathId)) +
    ' · 第 ' +
    app.roundNumber(active.turnId) +
    ' 轮 · ' +
    summary(active.ref)
  );
}
