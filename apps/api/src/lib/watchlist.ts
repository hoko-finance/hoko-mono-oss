import { schema } from '@hoko/db';
import {
  type PerpWatchlist,
  WATCHLIST_GROUPS_MAX,
  WATCHLIST_MAX,
  watchlistGroupNameKey,
  watchlistGroupNameProblem,
} from '@hoko/schemas';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from './db';

/**
 * Watchlist read/write (route in routes/preferences.ts). Extracted so
 * real-DB tests hit the same logic without the auth middleware
 * (tests/watchlist-order.test.ts, tests/watchlist-groups.test.ts).
 */

const { watchlistItems, watchlistGroups } = schema;

/**
 * The watchlist currently has only one market type, perps (column values in
 * the db schema's watchlist_items.scope)
 */
const WATCHLIST_SCOPE = 'perp';

type Conn = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const mine = (userId: string) =>
  and(
    eq(watchlistItems.userId, userId),
    eq(watchlistItems.scope, WATCHLIST_SCOPE),
  );

const myGroups = (userId: string) =>
  and(
    eq(watchlistGroups.userId, userId),
    eq(watchlistGroups.scope, WATCHLIST_SCOPE),
  );

/**
 * Every write to one user's watchlist (stars, orders, groups, moves) takes
 * this lock first, so they run one after another. Row locks alone can't do
 * it: a user with no rows yet has nothing to lock, and a `for update` that
 * waited still reads its own older snapshot under read committed — two group
 * creations would both see "no group by that name". Transaction-scoped, so
 * it is released on commit / rollback
 */
async function lockUser(tx: Tx, userId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`watchlist:${userId}`}, 0))`,
  );
}

/**
 * This user's watchlist in display order; see schemas' perpWatchlist.
 *
 * Items: `sort_key asc nulls first`, then the old star-time order. NULL rows
 * are the ones written before stars got a sort_key (accounts that never
 * reordered, plus pre-change stars made after a reorder): they keep exactly
 * the order they had. Every star now writes max + 1 (setWatchlistItem), so
 * it sorts after all of them — appended, never pushed to the front. `id`
 * last only to make ties (same-transaction inserts) deterministic.
 *
 * Then grouped (#2276): group by group in the groups' order, 「未分组」 (no
 * group) last, each keeping the item order above. With no groups at all
 * that is exactly the old flat order.
 */
export async function readWatchlist(
  userId: string,
  conn: Conn = db,
): Promise<PerpWatchlist> {
  const groups = await conn
    .select({ id: watchlistGroups.id, name: watchlistGroups.name })
    .from(watchlistGroups)
    .where(myGroups(userId))
    .orderBy(asc(watchlistGroups.sortKey), asc(watchlistGroups.createdAt));
  const rows = await conn
    .select({
      symbol: watchlistItems.symbol,
      groupId: watchlistItems.groupId,
    })
    .from(watchlistItems)
    .where(mine(userId))
    .orderBy(
      sql`${watchlistItems.sortKey} asc nulls first`,
      desc(watchlistItems.createdAt),
      desc(watchlistItems.id),
    );
  const rank = new Map(groups.map((g, i) => [g.id, i]));
  // A group id the list doesn't know can't happen (the FK sets it to NULL on
  // delete), but read it as 「未分组」 rather than drop the star
  const bucket = (id: string | null) =>
    id !== null && rank.has(id) ? (rank.get(id) as number) : groups.length;
  const items = rows
    .map((r, i) => ({
      symbol: r.symbol,
      groupId: r.groupId !== null && rank.has(r.groupId) ? r.groupId : null,
      b: bucket(r.groupId),
      i,
    }))
    .sort((a, b) => a.b - b.b || a.i - b.i)
    .map(({ symbol, groupId }) => ({ symbol, groupId }));
  return { symbols: items.map((x) => x.symbol), items, groups };
}

/** The display order as a plain list (the shape before groups) */
export async function listWatchlist(
  userId: string,
  conn: Conn = db,
): Promise<string[]> {
  return (await readWatchlist(userId, conn)).symbols;
}

async function groupExists(
  tx: Tx,
  userId: string,
  groupId: string,
): Promise<boolean> {
  const [g] = await tx
    .select({ id: watchlistGroups.id })
    .from(watchlistGroups)
    .where(and(myGroups(userId), eq(watchlistGroups.id, groupId)));
  return g !== undefined;
}

/** sort_key = max + 1 for this user: the next star goes to the end */
const nextItemKey = (userId: string) =>
  sql`(select coalesce(max(sort_key), -1) + 1
         from ${watchlistItems}
        where user_id = ${userId}
          and scope = ${WATCHLIST_SCOPE})`;

/**
 * Star / unstar one symbol (idempotent). `full` = the cap blocked a star.
 *
 * A new star is **appended**: sort_key = this user's max + 1 (0 when no row
 * has one yet, which still sorts after the NULL rows). It used to stay NULL
 * and land in front (#1854's reasoning: "where the user just looked for
 * it"), but the status bar strip is an ordered shortcut row the user
 * arranges by hand, and every new star shoving the whole row one slot to the
 * right undid that arrangement — so the user asked for the usual "add to
 * the end" instead (2026-12-03). "移到最前" (Move to front) in the strip's
 * menu is there for the one that should lead.
 *
 * `groupId` (#2276): star straight into that group (the 合约 tab's
 * "加入自选到…"). Only for a new star — one already starred stays where it
 * is (starring is idempotent; moving is moveWatchlistItem).
 */
export async function setWatchlistItem(
  userId: string,
  symbol: string,
  starred: boolean,
  groupId: string | null = null,
): Promise<
  | { ok: true }
  | { ok: false; error: 'watchlist_full' | 'watchlist_group_not_found' }
> {
  if (!starred) {
    await db
      .delete(watchlistItems)
      .where(and(mine(userId), eq(watchlistItems.symbol, symbol)));
    return { ok: true };
  }
  return db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const rows = await tx
      .select({ symbol: watchlistItems.symbol })
      .from(watchlistItems)
      .where(mine(userId));
    // Starring something already starred shouldn't hit the cap (that's the
    // idempotent "already in this state", not an addition), nor move it
    if (rows.some((r) => r.symbol === symbol)) return { ok: true };
    // The cap is only a guardrail against "one account writing unbounded
    // rows", not a quota precise to the row
    if (rows.length >= WATCHLIST_MAX) {
      return { ok: false, error: 'watchlist_full' };
    }
    if (groupId !== null && !(await groupExists(tx, userId, groupId))) {
      return { ok: false, error: 'watchlist_group_not_found' };
    }
    // Idempotency is still backed by the unique index: a double click that
    // got past the check above keeps only one row
    await tx
      .insert(watchlistItems)
      .values({
        userId,
        scope: WATCHLIST_SCOPE,
        symbol,
        groupId,
        sortKey: nextItemKey(userId),
      })
      .onConflictDoNothing({
        target: [
          watchlistItems.userId,
          watchlistItems.scope,
          watchlistItems.symbol,
        ],
      });
    return { ok: true };
  });
}

/** sort_key = 0..n-1 in the given order, one statement for the whole list */
async function writeItemOrder(
  tx: Tx,
  userId: string,
  symbols: readonly string[],
): Promise<void> {
  if (symbols.length === 0) return;
  // One statement rather than n updates: the list is ≤ WATCHLIST_MAX, but a
  // drag on a slow link shouldn't hold the lock for n round trips
  const arr = sql`array[${sql.join(
    symbols.map((s) => sql`${s}`),
    sql`, `,
  )}]::text[]`;
  await tx.execute(sql`
    update ${watchlistItems} w
       set sort_key = v.ord - 1
      from unnest(${arr}) with ordinality as v(symbol, ord)
     where w.user_id = ${userId}
       and w.scope = ${WATCHLIST_SCOPE}
       and w.symbol = v.symbol`);
}

/**
 * Place the whole watchlist in the given order (#1854): sort_key = 0..n-1.
 *
 * Only when the submitted set equals the stored one; otherwise another
 * device starred / unstarred since this client last read, and writing would
 * either ignore that star or need to guess where it goes — so nothing is
 * written and the caller gets the current list to retry the drag on.
 *
 * With groups (#2276) the display still groups by group, so this orders the
 * items inside each group; a client that put one item among another group's
 * sees it back in its own group (group membership changes only through
 * moveWatchlistItem).
 */
export async function reorderWatchlist(
  userId: string,
  symbols: readonly string[],
): Promise<
  | { ok: true; symbols: string[] }
  | { ok: false; error: 'watchlist_changed'; symbols: string[] }
> {
  return db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const stored = await tx
      .select({ symbol: watchlistItems.symbol })
      .from(watchlistItems)
      .where(mine(userId));
    const have = new Set(stored.map((r) => r.symbol));
    // Duplicates are rejected by the request schema, so equal size plus
    // every submitted symbol present means the same set
    const same =
      have.size === symbols.length && symbols.every((s) => have.has(s));
    if (!same) {
      return {
        ok: false,
        error: 'watchlist_changed',
        symbols: await listWatchlist(userId, tx),
      };
    }
    await writeItemOrder(tx, userId, symbols);
    return { ok: true, symbols: await listWatchlist(userId, tx) };
  });
}

/**
 * One starred symbol into a group (null = 「未分组」), before `before` or at
 * the group's end (#2276, the drag and "移到分组"). The whole list is
 * renumbered in the resulting display order, so the move reads back exactly
 * where it was dropped. `before` that is no longer in that group (another
 * device moved it) places at the end: the target group still holds.
 */
export async function moveWatchlistItem(
  userId: string,
  symbol: string,
  groupId: string | null,
  before: string | null,
): Promise<
  | { ok: true }
  | { ok: false; error: 'watchlist_changed' | 'watchlist_group_not_found' }
> {
  return db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const current = await readWatchlist(userId, tx);
    if (!current.symbols.includes(symbol)) {
      return { ok: false, error: 'watchlist_changed' };
    }
    if (groupId !== null && !current.groups.some((g) => g.id === groupId)) {
      return { ok: false, error: 'watchlist_group_not_found' };
    }
    const rest = current.items.filter((x) => x.symbol !== symbol);
    let at =
      before === null
        ? -1
        : rest.findIndex((x) => x.symbol === before && x.groupId === groupId);
    if (at < 0) {
      const last = rest.findLastIndex((x) => x.groupId === groupId);
      at = last >= 0 ? last + 1 : rest.length;
    }
    rest.splice(at, 0, { symbol, groupId });
    await tx
      .update(watchlistItems)
      .set({ groupId })
      .where(and(mine(userId), eq(watchlistItems.symbol, symbol)));
    await writeItemOrder(
      tx,
      userId,
      rest.map((x) => x.symbol),
    );
    return { ok: true };
  });
}

type GroupNameError =
  | 'watchlist_group_name_reserved'
  | 'watchlist_group_name_taken'
  | 'watchlist_group_name_invalid';

function nameError(
  name: string,
  groups: readonly { id: string; name: string }[],
  selfId?: string,
): GroupNameError | null {
  switch (watchlistGroupNameProblem(name, groups, selfId)) {
    case null:
      return null;
    case 'reserved':
      return 'watchlist_group_name_reserved';
    case 'taken':
      return 'watchlist_group_name_taken';
    default:
      // Empty / too long are stopped by the request schema; kept for callers
      // that skip it (tests, scripts)
      return 'watchlist_group_name_invalid';
  }
}

async function groupsOf(tx: Tx, userId: string) {
  return tx
    .select({
      id: watchlistGroups.id,
      name: watchlistGroups.name,
      sortKey: watchlistGroups.sortKey,
    })
    .from(watchlistGroups)
    .where(myGroups(userId))
    .orderBy(asc(watchlistGroups.sortKey), asc(watchlistGroups.createdAt));
}

/**
 * New group, placed **first** (it appears where the user typed its name, at
 * the top of the tab). With `symbol`: that symbol goes into it — moved if
 * already starred, starred otherwise — in the same transaction, so another
 * device never sees the group empty in between, nor the group without the
 * star when the cap refuses it (checked before anything is written).
 */
export async function createWatchlistGroup(
  userId: string,
  name: string,
  symbol?: string,
): Promise<
  | { ok: true; id: string }
  | {
      ok: false;
      error: GroupNameError | 'watchlist_groups_full' | 'watchlist_full';
    }
> {
  return db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const groups = await groupsOf(tx, userId);
    const bad = nameError(name, groups);
    if (bad) return { ok: false, error: bad };
    if (groups.length >= WATCHLIST_GROUPS_MAX) {
      return { ok: false, error: 'watchlist_groups_full' };
    }
    let starred = false;
    if (symbol !== undefined) {
      const rows = await tx
        .select({ symbol: watchlistItems.symbol })
        .from(watchlistItems)
        .where(mine(userId));
      starred = rows.some((r) => r.symbol === symbol);
      if (!starred && rows.length >= WATCHLIST_MAX) {
        return { ok: false, error: 'watchlist_full' };
      }
    }
    const first = groups[0]?.sortKey ?? 0;
    const [g] = await tx
      .insert(watchlistGroups)
      .values({
        userId,
        scope: WATCHLIST_SCOPE,
        name: name.trim(),
        nameKey: watchlistGroupNameKey(name),
        sortKey: first - 1,
      })
      .returning({ id: watchlistGroups.id });
    if (!g) throw new Error('watchlist group insert returned no row');
    if (symbol !== undefined) {
      if (starred) {
        await tx
          .update(watchlistItems)
          .set({ groupId: g.id, sortKey: nextItemKey(userId) })
          .where(and(mine(userId), eq(watchlistItems.symbol, symbol)));
      } else {
        await tx.insert(watchlistItems).values({
          userId,
          scope: WATCHLIST_SCOPE,
          symbol,
          groupId: g.id,
          sortKey: nextItemKey(userId),
        });
      }
    }
    return { ok: true, id: g.id };
  });
}

export async function renameWatchlistGroup(
  userId: string,
  id: string,
  name: string,
): Promise<
  | { ok: true }
  | { ok: false; error: GroupNameError | 'watchlist_group_not_found' }
> {
  return db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const groups = await groupsOf(tx, userId);
    if (!groups.some((g) => g.id === id)) {
      return { ok: false, error: 'watchlist_group_not_found' };
    }
    const bad = nameError(name, groups, id);
    if (bad) return { ok: false, error: bad };
    await tx
      .update(watchlistGroups)
      .set({ name: name.trim(), nameKey: watchlistGroupNameKey(name) })
      .where(and(myGroups(userId), eq(watchlistGroups.id, id)));
    return { ok: true };
  });
}

/**
 * Delete a group; its stars stay, back in 「未分组」 (the FK's `on delete set
 * null`). Idempotent: a group already gone (deleted on another device) is
 * not an error — the result the user asked for holds
 */
export async function deleteWatchlistGroup(
  userId: string,
  id: string,
): Promise<{ ok: true }> {
  await db.transaction(async (tx) => {
    await lockUser(tx, userId);
    await tx
      .delete(watchlistGroups)
      .where(and(myGroups(userId), eq(watchlistGroups.id, id)));
  });
  return { ok: true };
}

/**
 * Place all groups in the given order (sort_key = 0..n-1), only when the set
 * matches the stored one — same rule as reorderWatchlist
 */
export async function reorderWatchlistGroups(
  userId: string,
  ids: readonly string[],
): Promise<{ ok: true } | { ok: false; error: 'watchlist_changed' }> {
  return db.transaction(async (tx) => {
    await lockUser(tx, userId);
    const stored = await groupsOf(tx, userId);
    const have = new Set(stored.map((g) => g.id));
    if (have.size !== ids.length || !ids.every((id) => have.has(id))) {
      return { ok: false, error: 'watchlist_changed' };
    }
    if (ids.length > 0) {
      const arr = sql`array[${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )}]::uuid[]`;
      await tx.execute(sql`
        update ${watchlistGroups} g
           set sort_key = v.ord - 1
          from unnest(${arr}) with ordinality as v(id, ord)
         where g.user_id = ${userId}
           and g.scope = ${WATCHLIST_SCOPE}
           and g.id = v.id`);
    }
    return { ok: true };
  });
}
