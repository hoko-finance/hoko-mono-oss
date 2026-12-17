import type { PerpWatchlist } from '@hoko/schemas';

/**
 * Watchlist groups (#2276): the pure half — the display order the server
 * returns (schemas' perpWatchlist) and the optimistic values the mutations
 * put in the cache before it answers (lib/user-preferences.ts). Each must
 * match what the server stores, or rows jump when the request settles; the
 * server's side is apps/api/src/lib/watchlist.ts.
 */

export type Watchlist = PerpWatchlist;
export type WatchItem = Watchlist['items'][number];
export type WatchGroup = Watchlist['groups'][number];

export const EMPTY_WATCHLIST: Watchlist = {
  symbols: [],
  items: [],
  groups: [],
};

/**
 * A response from an api that predates groups has no `items` / `groups`:
 * read it as one ungrouped list (web may briefly run ahead of api during a
 * deploy, and a PWA keeps old caches around)
 */
export function normalizeWatchlist(raw: {
  symbols: string[];
  items?: WatchItem[];
  groups?: WatchGroup[];
}): Watchlist {
  return {
    symbols: raw.symbols,
    items:
      raw.items ?? raw.symbols.map((symbol) => ({ symbol, groupId: null })),
    groups: raw.groups ?? [],
  };
}

/**
 * Display order: group by group in the groups' order, 「未分组」 (null) last,
 * keeping the items' relative order inside each — same as the server's
 * readWatchlist. A group id not in `groups` reads as ungrouped
 */
export function arrange(
  items: readonly WatchItem[],
  groups: readonly WatchGroup[],
): Watchlist {
  const rank = new Map(groups.map((g, i) => [g.id, i]));
  const sorted = items
    .map((it, i) => {
      const known = it.groupId !== null && rank.has(it.groupId);
      return {
        it: known ? it : { ...it, groupId: null },
        b: known ? (rank.get(it.groupId as string) as number) : groups.length,
        i,
      };
    })
    .sort((a, b) => a.b - b.b || a.i - b.i)
    .map((x) => x.it);
  return {
    symbols: sorted.map((x) => x.symbol),
    items: sorted,
    groups: [...groups],
  };
}

/**
 * After starring / unstarring. A new star is appended (the server writes
 * max + 1), which in display order is the end of its group. Starring one
 * already starred changes nothing — the star is idempotent, it doesn't move
 */
export function withStar(
  w: Watchlist,
  symbol: string,
  starred: boolean,
  groupId: string | null = null,
): Watchlist {
  if (!starred)
    return arrange(
      w.items.filter((x) => x.symbol !== symbol),
      w.groups,
    );
  if (w.items.some((x) => x.symbol === symbol)) return w;
  return arrange([...w.items, { symbol, groupId }], w.groups);
}

/**
 * After a whole-list reorder (the status bar strip, #1854). Group
 * membership doesn't change there, so an item dropped among another group
 * returns to its own group — what the server reads back too
 */
export function withOrder(w: Watchlist, symbols: readonly string[]): Watchlist {
  const at = new Map(symbols.map((s, i) => [s, i]));
  const items = [...w.items].sort(
    (a, b) =>
      (at.get(a.symbol) ?? Number.MAX_SAFE_INTEGER) -
      (at.get(b.symbol) ?? Number.MAX_SAFE_INTEGER),
  );
  return arrange(items, w.groups);
}

export type MoveTarget = {
  symbol: string;
  groupId: string | null;
  /** Insert before this symbol (in that group); null / absent = the group's end */
  before: string | null;
};

/** After a move (drag, "移到分组"): same placement as the server's moveWatchlistItem */
export function withMove(w: Watchlist, m: MoveTarget): Watchlist {
  if (!w.items.some((x) => x.symbol === m.symbol)) return w;
  const rest = w.items.filter((x) => x.symbol !== m.symbol);
  let at =
    m.before === null
      ? -1
      : rest.findIndex((x) => x.symbol === m.before && x.groupId === m.groupId);
  if (at < 0) {
    const last = rest.findLastIndex((x) => x.groupId === m.groupId);
    at = last >= 0 ? last + 1 : rest.length;
  }
  rest.splice(at, 0, { symbol: m.symbol, groupId: m.groupId });
  return arrange(rest, w.groups);
}

/**
 * The full group order after reordering the groups **shown**: a group with
 * nothing listed on this exchange is hidden in the picker and keeps its slot
 * (same rule as the strip's mergeSubsetOrder), so a drag on OKX never moves
 * a group that only has Bitget contracts
 */
export function mergeGroupOrder(
  groups: readonly WatchGroup[],
  shownOrder: readonly string[],
): string[] {
  const shown = new Set(
    shownOrder.filter((id) => groups.some((g) => g.id === id)),
  );
  const queue = shownOrder.filter((id) => shown.has(id));
  return groups.map((g) =>
    shown.has(g.id) ? (queue.shift() as string) : g.id,
  );
}

/** After a group reorder: `ids` is the full order (mergeGroupOrder) */
export function withGroupOrder(
  w: Watchlist,
  ids: readonly string[],
): Watchlist {
  const byId = new Map(w.groups.map((g) => [g.id, g]));
  const groups = ids
    .map((id) => byId.get(id))
    .filter((g): g is WatchGroup => g !== undefined);
  // Anything not named keeps its relative order at the end (can't happen
  // with a full order; defensive)
  for (const g of w.groups) if (!ids.includes(g.id)) groups.push(g);
  return arrange(w.items, groups);
}

/** After deleting a group: its items go back to 「未分组」 (the FK sets null) */
export function withoutGroup(w: Watchlist, id: string): Watchlist {
  return arrange(
    w.items.map((x) => (x.groupId === id ? { ...x, groupId: null } : x)),
    w.groups.filter((g) => g.id !== id),
  );
}
