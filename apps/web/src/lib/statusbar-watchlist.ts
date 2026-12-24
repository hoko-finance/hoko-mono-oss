/**
 * Pure logic behind the status bar's watchlist strip (#1855,
 * components/status-bar-watchlist.tsx): how many chips fit, what a click
 * does, and how a drag over a *subset* of the watchlist becomes the
 * complete ordered list the server wants.
 */

import { displaySymbol } from '@hoko/schemas';
import type { Watchlist } from './watchlist-groups';

/** Gap between chips (px); must match the strip's `gap-*` class */
export const CHIP_GAP_PX = 4;

/**
 * How many chips (in order) fit in `available` px.
 *
 * All of them when they fit on their own; otherwise as many as fit **while
 * leaving room for the trailing "+N" button** — reserving that room only when
 * it's needed, or a strip that has exactly enough space would still show
 * "+0" worth of empty slot. Never negative; 0 means "only the +N button".
 */
export function fitChipCount(
  widths: readonly number[],
  available: number,
  overflowWidth: number,
  gap = CHIP_GAP_PX,
): number {
  if (available <= 0) return 0;
  const total = widths.reduce((s, w, i) => s + w + (i > 0 ? gap : 0), 0);
  if (total <= available) return widths.length;
  const budget = available - overflowWidth - gap;
  let used = 0;
  let n = 0;
  for (const w of widths) {
    const next = used + (n > 0 ? gap : 0) + w;
    if (next > budget) break;
    used = next;
    n += 1;
  }
  return n;
}

export type ChipAction = 'none' | 'switch' | 'navigate';

/**
 * What clicking a chip does.
 *
 * `pageSymbol` is the contract the perps page currently shows, or null when
 * the perps page isn't mounted (lib/perp-symbol-bridge.ts). Mounted =
 * switch in place through the page's own setter (the same one the contract
 * picker calls); not mounted = navigate there carrying the contract. The
 * criterion is "is the page mounted", not the pathname: the page is what
 * owns the selection, and a path check would drift from the router.
 */
export function chipAction(
  pageSymbol: string | null,
  target: string,
): ChipAction {
  if (pageSymbol === null) return 'navigate';
  return pageSymbol === target ? 'none' : 'switch';
}

/** `list` with the item at `from` moved to index `to` (clamped) */
export function moveItem<T>(list: readonly T[], from: number, to: number) {
  const next = [...list];
  if (from < 0 || from >= next.length) return next;
  const [item] = next.splice(from, 1) as [T];
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}

/**
 * Insertion index for the dragged item, from the pointer position along
 * the drag axis and the midpoints of the **other** items, all taken from the
 * layout at drag start. Using the start layout rather than live rects keeps
 * the target stable: chips have different widths, so re-measuring after each
 * preview reorder can flip the answer back and forth under a still pointer.
 */
export function dropIndex(
  otherMidpoints: readonly number[],
  pointer: number,
): number {
  return otherMidpoints.filter((m) => m < pointer).length;
}

/**
 * The complete watchlist after reordering a subset of it.
 *
 * The strip only shows entries listed on the current exchange, but the
 * server stores (and the reorder endpoint requires) the whole cross-exchange
 * list. Entries outside the subset keep their slots; the subset's slots are
 * refilled in the new order. So a drag on OKX never moves a favorite that
 * only exists on Bitget, and switching exchange shows the same relative
 * order as before. Symbols in `subsetOrder` not in `full` are ignored.
 */
export function mergeSubsetOrder(
  full: readonly string[],
  subsetOrder: readonly string[],
): string[] {
  const fullSet = new Set(full);
  const queue = subsetOrder.filter((s) => fullSet.has(s));
  const inSubset = new Set(queue);
  return full.map((s) => (inSubset.has(s) ? (queue.shift() as string) : s));
}

/**
 * "移到最前" (Move to front): first of the **whole** list, not just of the
 * listed subset — the user asked for it to be first, and on any exchange
 * that lists it, it now is.
 */
export function moveToFront(full: readonly string[], symbol: string) {
  const i = full.indexOf(symbol);
  return i < 0 ? [...full] : moveItem(full, i, 0);
}

/** A group in the "+N" list; `id` and `name` null = 「未分组」 (Ungrouped) */
export interface MoreSection {
  id: string | null;
  name: string | null;
  symbols: string[];
}

/**
 * The "+N" list by group, in the watchlist's display order (so the strip's
 * chips are its first rows): only what is listed on this exchange and matches
 * the query, and no group left empty by that. `query` upper-case: part of the
 * coin, or the start of the contract name ("ETHU…"). Not any part of the
 * name: every one ends in USDT, so "T" would match them all
 */
export function moreSections(
  { items, groups }: Pick<Watchlist, 'items' | 'groups'>,
  rows: readonly { symbol: string; base: string }[],
  query: string,
): MoreSection[] {
  const hits = new Set(
    rows
      .filter(
        (r) =>
          r.base.includes(query) || displaySymbol(r.symbol).startsWith(query),
      )
      .map((r) => r.symbol),
  );
  return [...groups, { id: null, name: null }].flatMap(({ id, name }) => {
    const symbols = items
      .filter((x) => x.groupId === id && hits.has(x.symbol))
      .map((x) => x.symbol);
    return symbols.length > 0 ? [{ id, name, symbols }] : [];
  });
}

/** Same order, element by element */
export function sameOrder(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((s, i) => s === b[i]);
}

/**
 * Quote polling for the strip (components/perp-symbol-picker.tsx
 * useWatchedContracts). 10s because the endpoint serves a 10s server-side
 * cache of the whole list (api routes/perps contractsRoute): faster only
 * refetches the same copy. That query sets no `refetchIntervalInBackground`,
 * so react-query stops the interval while the tab is hidden and refetches
 * once on focus — the strip is glanceable info, not an order basis.
 */
export const STRIP_QUOTE_POLL_MS = 10_000;
