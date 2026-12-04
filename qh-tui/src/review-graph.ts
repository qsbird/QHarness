import { sliceByColumn, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { ReviewSymbol, StructureResult } from './code-review.js';
import { plain } from './review-diff.js';

const label = (text: string) => plain(text).replace(/\s+/g, ' ');

export function classCards(symbols: ReviewSymbol[]) {
  const cards = new Map<string, { name: string; module: string; members: ReviewSymbol[] }>();
  for (const symbol of symbols) {
    const path = symbol.anchor.file;
    const module = path.slice(0, Math.max(0, path.lastIndexOf('/'))) || '.';
    const key = JSON.stringify([module, symbol.group]);
    if (!cards.has(key)) cards.set(key, { name: symbol.group, module, members: [] });
    cards.get(key)!.members.push(symbol);
  }
  return [...cards.values()].sort((a, b) => a.module.localeCompare(b.module) || a.name.localeCompare(b.name));
}

export function graphLines(data: StructureResult, cards: ReturnType<typeof classCards>, selectedCard: number,
  selectedMember: number, showLinks: boolean, width: number, height: number, relationOffset = 0) {
  if (!cards.length) return ['没有可定位的变更定义 · C 查看覆盖'];
  const selected = cards[selectedCard]?.members[selectedMember];
  const edges = showLinks ? data.relations.filter(edge => edge.from === selected?.id || edge.to === selected?.id) : [];
  const count = Math.min(cards.length, 3, Math.max(1, Math.floor(width / 26)));
  const gutter = 6, cardWidth = Math.max(4, Math.floor((width - (count - 1) * gutter - 4) / count));
  const camera = Math.max(0, Math.min(cards.length - count, selectedCard - Math.floor(count / 2)));
  const cardX = (i: number) => 2 + (i - camera) * (cardWidth + gutter);
  const lanes = Math.min(3, Math.max(0, Math.floor((height - 6) / 2)));
  const top = lanes + 1;
  const memberRoom = Math.max(1, height - top - 3);
  const first = Math.max(0, selectedMember - memberRoom + 1);
  const grid = Array.from({ length: height }, () => Array<string>(width).fill(' '));
  const put = (x: number, y: number, char: string) => {
    if (grid[y] && x >= 0 && x < width) grid[y]![x] = char;
  };
  const write = (x: number, y: number, text: string, limit: number) => {
    for (const char of truncateToWidth(label(text), Math.max(1, limit), '…')) {
      const w = visibleWidth(char);
      if (!w) continue;
      put(x, y, char);
      for (let i = 1; i < w; i++) put(x + i, y, '');
      x += w;
    }
  };
  const points = new Map<string, { card: number; y: number }>();
  cards.forEach((card, i) => {
    const x = cardX(i);
    const offset = i === selectedCard ? first : 0;
    for (const [j, member] of card.members.entries()) points.set(member.id, { card: i, y: top + 2 + j - offset });
    if (i < camera || i >= camera + count) return;
    write(x, top - 1, card.module, cardWidth);
    write(x, top, '┌' + '─'.repeat(cardWidth - 2) + '┐', cardWidth);
    const entry = (y: number, text: string) => {
      put(x, y, '│'); put(x + cardWidth - 1, y, '│');
      write(x + 1, y, text, cardWidth - 2);
    };
    entry(top + 1, ' ' + card.name);
    const visible = card.members.slice(offset, offset + memberRoom);
    visible.forEach((member, j) => {
      const name = member.name.replace(/\([^)]{12,}\)/, '(…)');
      entry(top + 2 + j, (member.id === selected?.id ? '›' : ' ') + member.change + ' ' + name);
    });
    write(x, top + 2 + visible.length, '└' + '─'.repeat(cardWidth - 2) + '┘', cardWidth);
  });
  edges.slice(0, lanes).forEach((_, lane) => {
    const edge = edges[(lane + relationOffset) % edges.length]!;
    const from = points.get(edge.from)!, to = points.get(edge.to)!;
    if (!from || !to) return;
    if ([from, to].some(point => point.card < camera || point.card >= camera + count ||
        point.y < top + 2 || point.y >= top + 2 + memberRoom)) {
      const target = data.symbols.find(symbol => symbol.id === (edge.from === selected?.id ? edge.to : edge.from));
      write(0, lane, (edge.from === selected?.id ? '→ ' : '← ') + edge.kind + ' · 屏外 ' + target?.group + '::' + target?.name, width);
      return;
    }
    const direction = to.card >= from.card ? 1 : -1;
    const same = from.card === to.card;
    const side = (card: number, right: boolean) => cardX(card) + (right ? cardWidth : -1);
    const x1 = side(from.card, direction > 0), x2 = side(to.card, same || direction < 0);
    const y1 = Math.min(height - 1, Math.max(top + 1, from.y)), y2 = Math.min(height - 1, Math.max(top + 1, to.y));
    const h = edge.confirmed ? '─' : '┄', v = edge.confirmed ? '│' : '┆';
    const a = x1 + direction, b = x2 + (same ? 1 : -direction);
    if (same) {
      for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) put(a, y, v);
      put(a, y1, y1 < y2 ? '┐' : '┘'); put(a, y2, y1 < y2 ? '┘' : '┐');
      put(x1, y1, h); put(x2, y2, '◀');
      write(0, lane, '↳ ' + edge.kind + ' · ' + cards[to.card]!.members.find(m => m.id === edge.to)!.name, width);
      return;
    }
    for (let y = lane; y <= y1; y++) put(a, y, v);
    for (let y = lane; y <= y2; y++) put(b, y, v);
    for (let x = Math.max(0, Math.min(a, b)); x <= Math.min(width - 1, Math.max(a, b)); x++) put(x, lane, h);
    put(a, lane, direction > 0 ? '┌' : '┐'); put(b, lane, direction > 0 ? '┐' : '┌');
    put(a, y1, direction > 0 ? '┘' : '└'); put(b, y2, direction > 0 ? '└' : '┘');
    put(x1, y1, h); put(x2, y2, direction > 0 ? '▶' : '◀');
    // Keep the route uninterrupted. Its label sits on the same lane outside the bend.
    const caption = (edge.confirmed ? '实线 ' : '推断 ') + edge.kind;
    const start = Math.min(a, b) >= visibleWidth(caption) + 1 ? Math.min(a, b) - visibleWidth(caption) - 1 : 0;
    write(start, lane, caption, width - start);
  });
  return grid.map(row => sliceByColumn(row.join(''), 0, width));
}
