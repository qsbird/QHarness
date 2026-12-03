import { isKeyRelease, isKeyRepeat, matchesKey } from '@earendil-works/pi-tui';

const holdMs = 450;
// A legacy terminal reports identical bytes for a tap and OS keyboard repeat.
const repeatGapMs = 160;
const slowRepeatGapMs = 500;
const firstRepeatMs = 1300;

interface ChatTab {
  focused(): boolean;
  draft(): string;
  complete(): void;
  open(draft: string): void;
}

export class TabGesture {
  private sawRelease = false;
  private repeatWindow = repeatGapMs;
  private timer?: ReturnType<typeof setTimeout>;
  private tap?: () => void;
  private raw?: { first: number; last: number; count: number; draft: string };
  private held?: { last: number; fromTree: boolean };

  reset() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.tap = undefined;
    this.raw = undefined;
    this.held = undefined;
  }

  returning(now = performance.now()) {
    this.reset();
    this.held = { last: now, fromTree: true };
  }

  /** Return true only for bytes owned by the gesture; Pi handles all other input. */
  input(data: string, reportsRelease: boolean, chat: ChatTab, now = performance.now()): boolean {
    const tab = matchesKey(data, 'tab');
    if (!tab || isKeyRelease(data)) {
      if (!tab && isKeyRelease(data)) return false;
      if (tab) this.sawRelease = true;
      const tap = this.tap;
      const handled = tab && (!!tap || !!this.held);
      this.reset();
      if (tap && chat.focused()) tap();
      return handled;
    }

    const repeat = isKeyRepeat(data);
    if (this.held) {
      const gap = now - this.held.last;
      if (repeat || (data === '\t' && gap <= this.repeatWindow)) {
        this.held = { last: now, fromTree: false };
        return true;
      }
      if (data === '\t' && this.held.fromTree && gap <= firstRepeatMs) {
        // The first auto-repeat after leaving the tree can arrive much later.
        // Allow a lone new completion, but absorb the rest of the same burst.
        this.held = { last: now, fromTree: false };
        return false;
      }
      this.reset();
    }
    if (!chat.focused()) { this.reset(); return false; }

    const open = (draft: string, time: number) => {
      this.reset();
      if (chat.focused()) {
        this.held = { last: time, fromTree: false };
        chat.open(draft);
      }
    };
    if (repeat) {
      if (this.raw || this.tap) open(this.raw?.draft ?? chat.draft(), now);
      return true;
    }
    // A basic CSI-u terminal can encode a tap without reporting key-up. Only
    // arm a hold timer on explicit event types or after seeing an actual release.
    if (reportsRelease && data !== '\t' && (this.sawRelease || /;\d+:1[;u]/.test(data))) {
      const draft = chat.draft();
      this.reset();
      this.tap = () => chat.complete();
      this.timer = setTimeout(() => open(draft, performance.now()), holdMs);
      this.timer.unref();
      return true;
    }

    const gap = this.raw ? now - this.raw.last : 0;
    if (!this.raw || gap > (this.raw.count === 1 ? firstRepeatMs : slowRepeatGapMs)) {
      this.raw = { first: now, last: now, count: 1, draft: chat.draft() };
      return false;
    }
    this.raw.last = now;
    // Slower keyboard repeat needs a longer run to distinguish it from separate taps.
    if (++this.raw.count >= (gap <= repeatGapMs ? 3 : 4) && now - this.raw.first >= holdMs) {
      this.repeatWindow = Math.max(repeatGapMs, gap * 1.4);
      open(this.raw.draft, now);
      return true;
    }
    return false;
  }
}
