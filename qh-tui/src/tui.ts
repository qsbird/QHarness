import {
  Editor,
  isKeyRepeat,
  matchesKey,
  replaceControlCharacters,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui';
import type { Candidate } from './merge.js';
import type { Turn } from './store.js';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { layoutRounds, type RoundRow as TreeRow } from './round-tree.js';
import { CodeReviewView, type CodeReviewPort } from './code-review-view.js';
import type { BackgroundResult, NodeIntroduction } from './code-review.js';

type Node = Turn;
type Path = { id: string; ref: string; tip: string; reviewOf?: string };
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
type Switch = { id: string; before: boolean; fork: boolean; pathId?: string; codeReview?: boolean };
type Stale = 'latest' | 'original';

/** View boundary. Navigation and rendering may read the port; only named actions mutate it. */
export interface WorkbenchPort extends Partial<Omit<CodeReviewPort, 'active' | 'preview'>> {
  active(): { pathId: string; turnId: string; ref: string };
  paths(): readonly Path[];
  turns(): readonly Node[];
  preview(id: string): { turn: Node; transcript: string; sources: string[] };
  cachedIntroduction?(id: string): BackgroundResult<NodeIntroduction> | undefined;
  nodeIntroduction?(id: string, retry?: boolean): BackgroundResult<NodeIntroduction> | undefined;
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
  review: '代码Review',
};
type TreeInk = 'accent' | 'borderMuted' | 'muted' | 'success' | 'warning' | 'error';
const ansiInk: Record<TreeInk, number> = {
  accent: 36, borderMuted: 90, muted: 90, success: 32, warning: 33, error: 31,
};
const categoryStyle: Record<NodeIntroduction['category'], [string, number]> = {
  '讨论': ['○', 34], '代码修改': ['◆', 36], '测试': ['▲', 33], '代码Review': ['◎', 35], '其他': ['□', 37],
};
interface RowFrame {
  selected: boolean;
  live: boolean;
  source: boolean;
  body: string;
  width: number;
  column: number;
  line: string;
  connector: string;
}

type Screen = 'tree' | 'codeReview' | 'review' | 'compare' | 'prompt' | 'candidate' | 'sources' | 'drafts';
type PreviewMode = 'intro' | 'body' | 'trace';
type Dialog = { kind: 'switch'; request: Switch } | { kind: 'stale' } | { kind: 'recover' };
type EditorDraft = { text: string; selection: string };

export class Workbench implements Component {
  readonly capturesViewportInput = true;
  private screen: Screen = 'tree';
  private dialog?: Dialog;
  private highlighted = '';
  private pathHint = '';
  private source?: { id: string; pathId: string; label: string };
  private detailOffset = 0;
  private previousPreview: 'intro' | 'body' = 'intro';
  private previewMode: PreviewMode = 'intro';
  private previewPane?: { x: number; y: number; height: number };
  private answerBody?: { turn: Node; text: string };
  private treeColumn = 0;
  private help = false;
  private helpOffset = 0;
  private review?: Review;
  private codeReview?: CodeReviewView;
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
  private readonly folded = new Set<string>();
  private tree?: {
    rows: TreeRow[];
    paths: Map<string, { label: string; ref: string }>;
    nodes: Map<string, Node>;
    destination: string;
  };
  private rowIndex = 0;
  private rowFrames = new Map<TreeRow, RowFrame>();
  private details?: { text: string; width: number; next: number; lines: string[] };
  private readonly transcriptCache = new Map<string, string>();

  constructor(
    private app: WorkbenchPort,
    private editor: Editor,
    private rows: () => number,
    private repaint: () => void,
    private close: (result?: { prefill: string }) => void,
    private theme?: Pick<Theme, 'fg' | 'bg' | 'bold'>
  ) {
    this.editor.disableSubmit = true;
    this.enterTree();
  }
  invalidate() {
    this.details = undefined;
    this.answerBody = undefined;
    this.rowFrames.clear();
    this.editor.invalidate();
  }
  change() {
    this.tree = undefined;
    this.repaint();
  }
  reviewStream(text: string) {
    this.codeReview?.stream(text);
  }
  private enterTree() {
    const a = this.app.active();
    this.screen = 'tree';
    this.highlighted = a.turnId;
    this.pathHint = a.pathId;
    this.detailOffset = 0;
    this.previewMode = 'intro';
    this.viewingEvidence = false;
    this.unfoldAncestors(a.turnId);
  }
  private unfoldAncestors(id: string) {
    if (!this.folded.size) return;
    const { nodes } = this.treeData();
    for (let parent = nodes.get(id)?.parent; parent; parent = nodes.get(parent)?.parent)
      if (this.folded.delete(parent)) this.tree = undefined;
  }
  private treeData() {
    if (!this.tree) {
      const branches = this.app.paths();
      const turns = this.app.turns();
      const nodes = new Map(turns.map(t => [t.id, t]));
      const ordinary = branchLabels(branches);
      const paths = new Map(branches.map(p => [p.id, { label: ordinary.get(p.id) ?? '', ref: summary(p.ref) }]));
      const active = this.app.active();
      this.tree = {
        rows: layoutRounds(turns, branches, this.folded), paths, nodes,
        destination: positionLabel(active.turnId, active.pathId, nodes, ordinary),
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
    if (this.previewMode === 'trace') this.previewMode = this.previousPreview;
  }
  private evidence(id: string) {
    if (this.treeData().nodes.get(id)?.kind === 'review') return clean(this.app.preview(id).transcript);
    let body = this.transcriptCache.get(id);
    if (body === undefined) {
      body = clean(this.app.preview(id).transcript);
      if (this.transcriptCache.size >= 64)
        this.transcriptCache.delete(this.transcriptCache.keys().next().value!);
      this.transcriptCache.set(id, body);
    }
    return body;
  }
  private answerText(turn: Node) {
    if (turn.kind === 'review') return this.app.reviewHistory?.(turn.id).map(activity =>
      (activity.kind === 'sync' ? '同步' : activity.kind === 'aborted' ? '中止' : '提问') +
      '  ' + clean(activity.text) + '\n' + clean(activity.answer)).join('\n\n') || '尚无 Review 对话';
    if (this.answerBody?.turn === turn) return this.answerBody.text;
    let text = clean(turn.text);
    if (turn.kind !== 'root') {
      const label = turn.kind === 'aborted' ? '中止记录' : turn.kind === 'sync' ? '同步结果' : '回答';
      const question = turn.kind === 'sync' ? '工作区变更' : '提问';
      text = [this.ink('accent', label), clean(turn.answer ?? '') || '本轮没有回答正文', '',
        this.ink('muted', question), text].join('\n');
    }
    this.answerBody = { turn, text };
    return text;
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
    const active = this.treeData().nodes.get(this.app.active().turnId);
    const currentReview = req.codeReview && active?.kind === 'review' && (active.id === req.id || active.parent === req.id) && !this.app.issue();
    if (this.app.busy && !stop && !currentReview) {
      this.dialog = { kind: 'switch', request: req };
      return;
    }
    await this.action(async () => {
      if (req.codeReview) {
        if (!this.app.openCodeReview) return;
        const review = await this.app.openCodeReview(req.id, req.pathId, stop);
        this.codeReview = new CodeReviewView(this.app as CodeReviewPort, review, this.editor, this.repaint, () => {
          this.codeReview = undefined;
          this.enterTree();
          this.change();
        });
        this.screen = 'codeReview';
        return;
      }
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
    if (row.turn.kind === 'review') {
      this.message = '请在普通轮次上选择合入来源和目标';
      return;
    }
    if (!this.source) {
      this.source = { id: row.turn.id, pathId: row.pathId, label: this.roundLabel(row) };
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
          this.codeReview?.dispose();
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
  handleMouse(event: TuiMouseEvent) {
    if (this.screen === 'codeReview' && !this.help && !this.dialog && this.codeReview?.mouse(event)) {
      this.repaint(); return { handled: true };
    }
    const pane = this.previewPane;
    if (event.type !== 'wheel' || !event.wheelDelta || this.screen !== 'tree' || this.help || this.dialog ||
        !pane || event.x < pane.x || event.y < pane.y || event.y >= pane.y + pane.height) return;
    this.detailOffset = Math.max(0, this.detailOffset + event.wheelDelta);
    this.repaint();
    return { handled: true };
  }
  async key(data: string) {
    try {
      if (!['prompt', 'candidate', 'codeReview'].includes(this.screen) && /^[A-Z]$/.test(data)) data = data.toLowerCase();
      if (matchesKey(data, 'ctrl+c')) {
        if (!this.working) {
          this.codeReview?.dispose();
          this.close();
        }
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
      else if (this.screen === 'codeReview') await this.codeReview?.key(data);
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
          // A source link can lead into a branch the user has folded.
          this.unfoldAncestors(this.highlighted);
          this.screen = 'tree';
          this.viewingEvidence = true;
          this.detailOffset = 0;
          this.previewMode = 'body';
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
    if (matchesKey(data, 'pageUp') || matchesKey(data, 'pageDown') || data === '[' || data === ']') {
      const step = Math.max(1, (this.previewPane?.height ?? 2) - 1);
      const up = data === '[' || matchesKey(data, 'pageUp');
      this.detailOffset = Math.max(0, this.detailOffset + (up ? -step : step));
      return;
    }
    if (matchesKey(data, 'ctrl+t') || (this.previewMode === 'trace' && matchesKey(data, 'escape'))) {
      if (this.previewMode === 'trace') this.previewMode = this.previousPreview;
      else { this.previousPreview = this.previewMode; this.previewMode = 'trace'; }
      this.detailOffset = 0; return;
    }
    if (data === 't') {
      this.previewMode = (this.previewMode === 'trace' ? this.previousPreview : this.previewMode) === 'intro' ? 'body' : 'intro';
      this.detailOffset = 0;
      return;
    }
    if (matchesKey(data, 'tab')) {
      if (!isKeyRepeat(data)) this.close();
      return;
    }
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
    if (data === ' ' && row.hasChildren) {
      if (!this.folded.delete(row.turn.id)) this.folded.add(row.turn.id);
      this.tree = undefined;
      return;
    }
    if (data === 'e') this.showSources(this.app.preview(row.turn.id).sources, 'tree');
    if (data === 'd') {
      this.screen = 'drafts';
      this.draftIndex = 0;
    }
    if (data === 'm') await this.merge(row);
    if (matchesKey(data, 'ctrl+r') || (row.turn.kind === 'review' && matchesKey(data, 'enter'))) {
      if (!isKeyRepeat(data)) await this.activate({ id: row.turn.id, pathId: row.pathId, before: false, fork: false, codeReview: true });
      return;
    }
    if (data === 'i' && this.previewMode === 'intro') {
      this.app.nodeIntroduction?.(row.turn.id, true);
      return;
    }
    if (row.turn.kind === 'review' && (data === 'f' || data === 'r')) return;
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
  }
  private clipDetails(text: string, width: number, height: number) {
    if (!this.details || this.details.text !== text || this.details.width !== width)
      this.details = { text, width, next: 0, lines: [] };
    const page = this.details;
    // Tool transcripts can contain thousands of lines. Wrap further lines as the user scrolls.
    while (page.lines.length < this.detailOffset + height && page.next <= text.length) {
      const newline = text.indexOf('\n', page.next);
      const end = newline < 0 ? text.length : newline;
      const body = text.slice(page.next, end);
      for (const line of wrapTextWithAnsi(body, width)) page.lines.push(line);
      page.next = end + 1;
    }
    this.detailOffset = Math.min(this.detailOffset, Math.max(0, page.lines.length - height));
    return page.lines.slice(this.detailOffset, this.detailOffset + height);
  }
  private ink(color: TreeInk, text: string) {
    return this.theme?.fg(color, text) ?? ('\x1b[' + ansiInk[color] + 'm' + text + '\x1b[39m');
  }
  private roundLabel(row: TreeRow) {
    const { nodes, paths } = this.treeData();
    if (row.turn.kind === 'review') {
      const origin = nodes.get(row.turn.parent!);
      return (paths.get(origin?.pathId ?? '')?.label ?? '?') + row.round + syncSuffix(origin, nodes) + '-R';
    }
    return (paths.get(row.pathId)?.label ?? '?') + row.round;
  }
  private nodeLabel(id: string) {
    const { nodes } = this.treeData();
    const origin = nodes.get(id);
    return positionLabel(id, origin?.pathId ?? '', nodes, branchLabels(this.app.paths())) + syncSuffix(origin, nodes);
  }
  private treeHeading(width: number) {
    const { paths, destination } = this.treeData();
    const active = this.app.active();
    const heading = bold('轮次树') + (width >= 46 ? this.ink('muted', '  ' + paths.size + ' 条路径') : '');
    const ref = width >= 46 ? this.ink('muted', ' · ' + summary(active.ref)) : '';
    const target = this.ink('success', '◉') + ' 发送到 ' + bold(destination) + ref;
    const gap = Math.max(1, width - visibleWidth(heading) - visibleWidth(target));
    return heading + ' '.repeat(gap) + target;
  }
  private treeFooter(width: number) {
    const rows = this.treeData().rows;
    const row = rows[this.indexIn(rows)];
    const fold = row?.hasChildren ? (this.folded.has(row.turn.id) ? '空格 展开' : '空格 折叠') : '';
    const rewrite = row && (row.turn.kind === 'chat' || row.turn.kind === 'merge') ? 'R 改写' : '';
    const review = row?.turn.kind === 'review';
    const groups = [
      ['↑↓ 选轮次', 'PgUp/PgDn 翻页', 'T 切换预览', fold, 'Ctrl+R 代码Review', 'Enter 继续', review ? '' : 'F 分叉', rewrite, review ? '' : this.source ? 'M 选目标' : 'M 合入', 'Tab 返回', 'F1 键位'],
      ['↑↓ 选轮次', 'PgUp/PgDn 翻页', 'T 切换预览', 'Ctrl+R 代码Review', 'F1 键位'],
      ['↑↓ 选轮次', '[/] 翻页', 'F1 键位'],
      ['[/] 翻页', 'F1 键位'],
      ['F1 键位'],
    ];
    for (const group of groups) {
      const keys = group.filter(Boolean);
      if (visibleWidth(keys.join('   ')) > width) continue;
      return keys.map(key => {
        const [binding, action] = key.split(' ');
        return this.ink('accent', binding!) + this.ink('muted', ' ' + action);
      }).join('   ');
    }
    return truncateToWidth('F1', width, '');
  }
  private rowFrame(r: TreeRow, selected: boolean, live: boolean): RowFrame {
    const source = this.source?.id === r.turn.id && this.source.pathId === r.pathId;
    const cached = this.rowFrames.get(r);
    if (cached && cached.selected === selected && cached.live === live && cached.source === source) return cached;
    const folded = !r.alias && this.folded.has(r.turn.id) && r.hasChildren;
    const kind = r.turn.kind;
    const intro = this.app.cachedIntroduction?.(r.turn.id)?.value;
    const category = kind === 'review' ? '代码Review' : intro?.category ??
      (kind === 'sync' ? '代码修改' : kind === 'chat' ? '讨论' : '其他');
    const [glyph, color] = categoryStyle[category];
    const brief = summary(intro?.short || intro?.text?.split(/[。！？\n]/)[0] || r.turn.text || kinds[kind]);
    const short = Array.from(brief);
    const state = kind === 'aborted' ? this.ink('error', ' × 已中止') :
      live && this.app.busy ? this.ink('warning', ' ◌ 执行中') : '';
    const label = this.roundLabel(r) + (folded ? ' ▸' : '') + (source ? ' 来源' : '');
    const body = (live ? this.ink('success', '◉ ') : '  ') + this.ink('borderMuted', r.prefix) +
      '\x1b[' + color + 'm' + glyph + '\x1b[39m ' + this.ink(live ? 'success' : 'accent', label) + state +
      (r.alias ? ' ↳' : '') + '  ' + (short.length > 24 ? short.slice(0, 23).join('') + '…' : brief);
    return { selected, live, source, body, connector: '  ' + r.connector, width: -1, column: 0, line: '' };
  }
  private treeBody(width: number, height: number) {
    const { rows, paths } = this.treeData();
    const i = this.indexIn(rows), current = rows[i];
    if (!current) return ['暂无轮次'];
    const split = width >= 88 && height >= 6;
    const treeWidth = split ? Math.min(72, Math.floor(width * 0.49)) : width;
    const previewWidth = split ? width - treeWidth - 3 : width;
    const paneHeight = Math.max(1, height - 1);
    const listHeight = split ? paneHeight : Math.max(1, Math.floor((paneHeight - 1) * 0.48));
    const active = this.app.active();
    // Adjacent previews share most of their viewport. Reuse those formatted cells
    // and retain only the rows currently on screen.
    const nextFrames = new Map<TreeRow, RowFrame>();
    const nodeCount = Math.max(1, Math.ceil(listHeight / 2));
    const window = windowOf(rows, i, nodeCount, (r, idx) => {
      const live = active.turnId === r.turn.id && active.pathId === r.pathId;
      const frame = this.rowFrame(r, idx === i, live);
      nextFrames.set(r, frame);
      return frame;
    });
    this.rowFrames = nextFrames;
    const contentWidth = Math.max(1, treeWidth - 2);
    if (this.treeColumn > 0)
      this.treeColumn = Math.min(this.treeColumn, Math.max(0, ...window.map(r => visibleWidth(r.body) - contentWidth)));
    const nodeLine = (frame: RowFrame) => {
      if (frame.width === treeWidth && frame.column === this.treeColumn) return frame.line;
      const text = this.treeColumn ? sliceByColumn(frame.body, this.treeColumn, contentWidth) : truncateToWidth(frame.body, contentWidth);
      const cursor = frame.selected ? this.ink('accent', '› ') : '  ';
      const line = truncateToWidth(cursor + text, treeWidth, '', true);
      frame.line = frame.selected ? (this.theme?.bg('selectedBg', line) ?? ('\x1b[48;5;238m' + line + '\x1b[49m')) : line;
      frame.width = treeWidth;
      frame.column = this.treeColumn;
      return frame.line;
    };
    const list: string[] = [];
    for (const frame of window) {
      if (list.length) {
        const rails = sliceByColumn(frame.connector, this.treeColumn, contentWidth);
        list.push(truncateToWidth('  ' + this.ink('borderMuted', rails), treeWidth, '', true));
      }
      list.push(nodeLine(frame));
    }
    if (!split) {
      list.length = Math.min(list.length, listHeight);
      while (list.length < listHeight) list.push('');
    }
    const detailHeight = split ? paneHeight : Math.max(1, height - listHeight - 2);
    const meta = paths.get(current.pathId);
    this.previewPane = { x: split ? treeWidth + 3 : 0, y: split ? 2 : listHeight + 3, height: detailHeight };
    const intro = this.previewMode === 'intro' ? this.app.cachedIntroduction?.(current.turn.id) : undefined;
    const status = intro?.pending ? (intro.value ? '更新中' : '正在生成简介…')
      : intro?.error ? '简介生成失败 · I 重试' : intro && !intro.value ? '暂无 AI 总结 · I 生成' : '';
    const preview = this.previewMode === 'trace' ? this.evidence(current.turn.id) || '本轮没有执行记录'
      : intro ? [status, intro.value ? clean(intro.value.text) : clean(current.turn.text), intro.error && clean(intro.error)].filter(Boolean).join('\n')
      : this.answerText(current.turn);
    const visible = detailHeight > 1 ? this.clipDetails(preview, previewWidth, detailHeight - 1) : [];
    const more = visible.length > 0 && this.details && (this.details.next <= preview.length ||
      this.detailOffset + visible.length < this.details.lines.length);
    const range = visible.length && (this.detailOffset || more)
      ? ' · ' + (this.detailOffset ? '↑ ' : '') + (this.detailOffset + 1) + '–' +
        (this.detailOffset + visible.length) + (more ? ' ↓' : ' 行') : '';
    const caption = bold('预览 ' + this.roundLabel(current)) + this.ink('muted', ' · ' +
      (this.previewMode === 'trace' ? '执行记录' : this.previewMode === 'body' ? '[原文] · T AI 总结'
        : intro?.value?.category ?? (current.alias ? '分叉起点' : kinds[current.turn.kind])) + (this.previewMode === 'intro' ? ' · [AI 总结] · T 原文' : '') + range);
    const ref = meta?.ref ?? '';
    const git = ref.replace(/^(qharness\/[0-9a-f]{8})[0-9a-f-]{20,}$/i, '$1…');
    const captionWithRef = git && detailHeight >= 3 && visibleWidth(caption) + visibleWidth(git) + 3 <= previewWidth
      ? caption + this.ink('muted', ' · ' + git) : caption;
    const detail = [captionWithRef, ...visible];
    const rule = (n: number) => '─'.repeat(n);
    if (!split) return [this.ink('borderMuted', rule(width)), ...list, this.ink('borderMuted', rule(width)), ...detail];
    const divider = this.ink('borderMuted', ' │ ');
    return [
      this.ink('borderMuted', rule(treeWidth + 1) + '┬' + rule(previewWidth + 1)),
      ...Array.from({ length: paneHeight }, (_, j) =>
        (list[j] ?? ' '.repeat(treeWidth)) + divider + (detail[j] ?? '')),
    ];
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
    const editing = this.screen === 'candidate' || this.screen === 'prompt'
      || (this.screen === 'codeReview' && !!this.codeReview?.editing);
    this.editor.focused = editing && !this.dialog && !this.help;
    const titles: Record<Screen, string> = {
      tree: '轮次树',
      codeReview: '代码 Review',
      review: '合入 Review',
      compare: '分支对照',
      prompt: '最终提示词',
      candidate: '编辑结论',
      sources: '证据来源',
      drafts: '待发送草稿',
    };
    const title = this.screen === 'tree' ? this.treeHeading(width) : this.screen === 'codeReview' && this.codeReview
      ? bold('代码 Review · 审查 ' + this.nodeLabel(this.codeReview.review.originalId) +
        ' · 工作位置 ' + this.treeData().destination)
      : bold('QHarness  /  ' + titles[this.screen]);
    const hints: Record<Screen, string> = {
      tree: '↑↓ 选轮次 · PgUp/PgDn 或 [ / ] 翻阅预览 · T 总结/原文 · Ctrl+T 执行记录 · I 重试简介 · Ctrl+R 代码Review · 空格 折叠/展开 · Enter 继续 · F 分叉 · R 改写 · M 来源/目标 · E 来源 · D 草稿 · Tab 返回对话 · Esc 返回 · ←→ 平移 · Q 关闭轮次树',
      codeReview: this.codeReview?.hints ?? '',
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
    if (this.source && this.screen === 'tree') notices.push(this.ink('accent', '合入来源 ' + this.source.label) + ' · 选择目标后按 M');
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
    const footer = this.screen === 'tree' ? [this.treeFooter(width)] :
      wrapTextWithAnsi('F1 键位 · ' + hints[this.screen], width)
      .slice(0, Math.max(1, Math.floor(h / 4)))
      .map(dim);
    const room = Math.max(1, h - 1 - footer.length - notices.length);
    let body: string[];
    switch (this.screen) {
      case 'tree':
        body = this.treeBody(width, room);
        break;
      case 'codeReview':
        body = this.codeReview?.render(width, room) ?? [];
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
function windowOf<T, U>(
  items: readonly T[],
  index: number,
  count: number,
  line: (item: T, i: number) => U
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
function branchLabels(paths: readonly Path[]) {
  return new Map(paths.filter(path => !path.reviewOf).map((path, i) => [path.id, pathLabel(i)]));
}
function syncSuffix(origin: Node | undefined, nodes: ReadonlyMap<string, Node>) {
  let count = 0;
  for (let node = origin; node?.kind === 'sync' && node.pathId === origin?.pathId; node = nodes.get(node.parent ?? '')) count++;
  return count ? '.' + count : '';
}
function positionLabel(id: string, pathId: string, nodes: ReadonlyMap<string, Node>, labels: ReadonlyMap<string, string>) {
  const node = nodes.get(id);
  let round = 0;
  for (let turn = node; turn; turn = turn.parent ? nodes.get(turn.parent) : undefined)
    if (turn.kind !== 'root' && turn.kind !== 'sync' && turn.kind !== 'review') round++;
  const review = node?.kind === 'review';
  const key = review && node.parent ? nodes.get(node.parent)?.pathId : pathId;
  const suffix = review ? syncSuffix(nodes.get(node.parent ?? ''), nodes) + '-R' : '';
  return (labels.get(key ?? '') ?? '?') + round + suffix;
}

export function destinationLine(
  app: Pick<WorkbenchPort, 'active' | 'paths'> & Partial<Pick<WorkbenchPort, 'turns'>> & { roundNumber(id: string): number }
) {
  const active = app.active(),
    paths = app.paths();
  const labels = branchLabels(paths);
  if (app.turns && paths.some(path => path.id === active.pathId && path.reviewOf)) {
    const nodes = new Map(app.turns().map(turn => [turn.id, turn]));
    return '发送到 ' + positionLabel(active.turnId, active.pathId, nodes, labels) + ' · ' + summary(active.ref);
  }
  return (
    '发送到 ' +
    (labels.get(active.pathId) ?? '?') +
    ' · 第 ' +
    app.roundNumber(active.turnId) +
    ' 轮 · ' +
    summary(active.ref)
  );
}
