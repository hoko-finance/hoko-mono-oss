/**
 * Watchlist groups (Issue #2276). Name rules and request shapes without a DB;
 * the rest against the real DB (skips when unreachable, REQUIRE_TEST_INFRA=1
 * turns that red). Logic in apps/api/src/lib/watchlist.ts. Pinned here:
 * 1. **No groups = the old flat list** — same order, every item ungrouped;
 * 2. **Display order** — group by group in the groups' order, 「未分组」 last;
 * 3. **Names** — 「未分组 / Ungrouped」 reserved, duplicates refused ignoring
 *    case and edge spaces (also under concurrency), renaming to its own name
 *    is fine, group cap;
 * 4. **Delete keeps the stars** — back in 「未分组」;
 * 5. **Star into a group / create-and-move / move** — land where asked;
 *    a move of a symbol no longer starred writes nothing;
 * 6. **Group order is the whole set** — a mismatch writes nothing;
 * 7. **Only your own rows**.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  createWatchlistGroupRequest,
  moveWatchlistItemRequest,
  reorderWatchlistGroupsRequest,
  WATCHLIST_GROUPS_MAX,
  watchlistGroupNameProblem,
} from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const BTC = 'BTC-USDT-PERP';
const ETH = 'ETH-USDT-PERP';
const SOL = 'SOL-USDT-PERP';
const DOGE = 'DOGE-USDT-PERP';
const AAPL = 'AAPL-USDT-PERP';

describe('group names (#2276)', () => {
  const groups = [
    { id: 'a', name: 'Meme' },
    { id: 'b', name: '美股' },
  ];

  test('「未分组」 and Ungrouped are reserved in any case / spacing', () => {
    for (const n of [
      '未分组',
      ' 未分组 ',
      'Ungrouped',
      'UNGROUPED',
      ' ungrouped',
    ])
      expect(watchlistGroupNameProblem(n, groups)).toBe('reserved');
    // Only the exact name, not names containing it
    expect(watchlistGroupNameProblem('未分组 2', groups)).toBeNull();
  });

  test('duplicates ignore case and edge spaces; renaming to itself is fine', () => {
    expect(watchlistGroupNameProblem(' MEME ', groups)).toBe('taken');
    expect(watchlistGroupNameProblem('美股', groups)).toBe('taken');
    expect(watchlistGroupNameProblem('meme', groups, 'a')).toBeNull();
    expect(watchlistGroupNameProblem('美股', groups, 'a')).toBe('taken');
  });

  test('empty and too long', () => {
    expect(watchlistGroupNameProblem('   ', groups)).toBe('empty');
    expect(watchlistGroupNameProblem('一'.repeat(21), groups)).toBe('too_long');
    expect(watchlistGroupNameProblem('一'.repeat(20), groups)).toBeNull();
  });

  test('requests: names trimmed, duplicate ids refused, nullable move fields', () => {
    expect(createWatchlistGroupRequest.parse({ name: '  长线 ' }).name).toBe(
      '长线',
    );
    expect(createWatchlistGroupRequest.safeParse({ name: '  ' }).success).toBe(
      false,
    );
    const id = '00000000-0000-4000-8000-000000227601';
    expect(
      reorderWatchlistGroupsRequest.safeParse({ ids: [id, id] }).success,
    ).toBe(false);
    expect(
      moveWatchlistItemRequest.safeParse({
        symbol: BTC,
        groupId: null,
        before: null,
      }).success,
    ).toBe(true);
  });
});

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'watchlist-groups',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '自选分组的真库用例',
});

/** Id range owned by this file: ...-00000022760x */
const ME = '00000000-0000-4000-8000-000000227602';
const OTHER = '00000000-0000-4000-8000-000000227603';

let lib: typeof import('../apps/api/src/lib/watchlist');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function clear(userId?: string): Promise<void> {
  if (!db) return;
  const ids = userId ? [userId] : [ME, OTHER];
  for (const id of ids) {
    await db.execute(
      sql`delete from hoko.watchlist_items where user_id = ${id}`,
    );
    await db.execute(
      sql`delete from hoko.watchlist_groups where user_id = ${id}`,
    );
  }
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await clear();
  await db.execute(sql`delete from hoko.users where id in (${ME}, ${OTHER})`);
}

async function star(userId: string, symbols: string[]): Promise<void> {
  for (const s of symbols) await lib.setWatchlistItem(userId, s, true);
}

async function create(userId: string, name: string, symbol?: string) {
  const r = await lib.createWatchlistGroup(userId, name, symbol);
  if (!r.ok) throw new Error(r.error);
  return r.id;
}

/** "group:SYM,SYM | …" in display order, 「未分组」 as "-" */
async function shape(userId: string): Promise<string> {
  const w = await lib.readWatchlist(userId);
  const name = new Map(w.groups.map((g) => [g.id, g.name]));
  const parts: string[] = [];
  for (const it of w.items) {
    const g = it.groupId ? (name.get(it.groupId) as string) : '-';
    const last = parts.at(-1);
    const sym = it.symbol.split('-')[0];
    if (last?.startsWith(`${g}:`)) parts[parts.length - 1] = `${last},${sym}`;
    else parts.push(`${g}:${sym}`);
  }
  return parts.join(' | ');
}

describe.skipIf(!DB_UP)('watchlist groups (#2276)', () => {
  beforeAll(async () => {
    lib = await import('../apps/api/src/lib/watchlist');
    await cleanup();
    await conn().execute(
      testUsersInsert(
        { id: ME, privyDid: 'test:watchlist-groups-me' },
        { id: OTHER, privyDid: 'test:watchlist-groups-other' },
      ),
    );
  });
  afterAll(cleanup);

  test('no groups: the flat list as before, every item ungrouped', async () => {
    await clear(ME);
    await star(ME, [BTC, ETH, SOL]);
    const w = await lib.readWatchlist(ME);
    expect(w.symbols).toEqual([BTC, ETH, SOL]);
    expect(w.groups).toEqual([]);
    expect(w.items.every((x) => x.groupId === null)).toBe(true);
  });

  test('display order: groups in order, 「未分组」 last; a new group goes first', async () => {
    await clear(ME);
    await star(ME, [BTC, ETH, SOL, DOGE]);
    const main = await create(ME, '主力');
    await lib.moveWatchlistItem(ME, BTC, main, null);
    await lib.moveWatchlistItem(ME, ETH, main, null);
    expect(await shape(ME)).toBe('主力:BTC,ETH | -:SOL,DOGE');
    const meme = await create(ME, 'Meme', DOGE);
    expect(await shape(ME)).toBe('Meme:DOGE | 主力:BTC,ETH | -:SOL');
    // symbols mirrors items
    const w = await lib.readWatchlist(ME);
    expect(w.symbols).toEqual(w.items.map((x) => x.symbol));
    expect(w.groups.map((g) => g.id)).toEqual([meme, main]);
  });

  test('names: reserved, duplicates (case / spaces), cap; rename to itself is fine', async () => {
    await clear(ME);
    const id = await create(ME, 'Meme');
    expect(await lib.createWatchlistGroup(ME, '未分组')).toEqual({
      ok: false,
      error: 'watchlist_group_name_reserved',
    });
    expect(await lib.createWatchlistGroup(ME, ' ungrouped ')).toEqual({
      ok: false,
      error: 'watchlist_group_name_reserved',
    });
    expect(await lib.createWatchlistGroup(ME, ' MEME ')).toEqual({
      ok: false,
      error: 'watchlist_group_name_taken',
    });
    expect(await lib.renameWatchlistGroup(ME, id, 'meme')).toEqual({
      ok: true,
    });
    const other = await create(ME, '美股');
    expect(await lib.renameWatchlistGroup(ME, other, 'MEME')).toEqual({
      ok: false,
      error: 'watchlist_group_name_taken',
    });
    for (let i = 2; i < WATCHLIST_GROUPS_MAX; i++) await create(ME, `g${i}`);
    expect(await lib.createWatchlistGroup(ME, 'one more')).toEqual({
      ok: false,
      error: 'watchlist_groups_full',
    });
  });

  test('two devices creating the same name at once: exactly one wins', async () => {
    await clear(ME);
    const rs = await Promise.all([
      lib.createWatchlistGroup(ME, '长线'),
      lib.createWatchlistGroup(ME, ' 长线'),
    ]);
    expect(rs.filter((r) => r.ok).length).toBe(1);
    expect((await lib.readWatchlist(ME)).groups.length).toBe(1);
  });

  test('delete keeps the stars, back in 「未分组」; deleting again is fine', async () => {
    await clear(ME);
    await star(ME, [BTC, ETH]);
    const g = await create(ME, '主力', BTC);
    expect(await shape(ME)).toBe('主力:BTC | -:ETH');
    await lib.deleteWatchlistGroup(ME, g);
    await lib.deleteWatchlistGroup(ME, g);
    const w = await lib.readWatchlist(ME);
    expect(w.groups).toEqual([]);
    expect([...w.symbols].sort()).toEqual([BTC, ETH].sort());
    expect(w.items.every((x) => x.groupId === null)).toBe(true);
  });

  test('star into a group; create-and-move stars a new one; cap respected', async () => {
    await clear(ME);
    const us = await create(ME, '美股');
    expect(await lib.setWatchlistItem(ME, AAPL, true, us)).toEqual({
      ok: true,
    });
    await lib.setWatchlistItem(ME, BTC, true);
    expect(await shape(ME)).toBe('美股:AAPL | -:BTC');
    // Starring again into another group doesn't move it (idempotent star)
    await lib.setWatchlistItem(ME, AAPL, true, null);
    expect(await shape(ME)).toBe('美股:AAPL | -:BTC');
    // A group that's gone
    expect(
      await lib.setWatchlistItem(
        ME,
        SOL,
        true,
        '00000000-0000-4000-8000-000000227699',
      ),
    ).toEqual({ ok: false, error: 'watchlist_group_not_found' });
    // Create with a symbol not starred yet: starred into the new group
    await create(ME, '长线', SOL);
    expect(await shape(ME)).toBe('长线:SOL | 美股:AAPL | -:BTC');
  });

  test('move: before a symbol, to a group end, back to 「未分组」; gone symbol writes nothing', async () => {
    await clear(ME);
    await star(ME, [BTC, ETH, SOL, DOGE]);
    const main = await create(ME, '主力');
    await lib.moveWatchlistItem(ME, ETH, main, null);
    await lib.moveWatchlistItem(ME, BTC, main, ETH);
    expect(await shape(ME)).toBe('主力:BTC,ETH | -:SOL,DOGE');
    // `before` not in that group: end of the group
    await lib.moveWatchlistItem(ME, DOGE, main, SOL);
    expect(await shape(ME)).toBe('主力:BTC,ETH,DOGE | -:SOL');
    await lib.moveWatchlistItem(ME, ETH, null, SOL);
    expect(await shape(ME)).toBe('主力:BTC,DOGE | -:ETH,SOL');
    const before = await shape(ME);
    expect(await lib.moveWatchlistItem(ME, AAPL, main, null)).toEqual({
      ok: false,
      error: 'watchlist_changed',
    });
    expect(await shape(ME)).toBe(before);
  });

  test('group order: whole set only, mismatch writes nothing', async () => {
    await clear(ME);
    const a = await create(ME, 'A');
    const b = await create(ME, 'B');
    const c = await create(ME, 'C');
    expect((await lib.readWatchlist(ME)).groups.map((g) => g.id)).toEqual([
      c,
      b,
      a,
    ]);
    expect(await lib.reorderWatchlistGroups(ME, [a, b, c])).toEqual({
      ok: true,
    });
    expect((await lib.readWatchlist(ME)).groups.map((g) => g.id)).toEqual([
      a,
      b,
      c,
    ]);
    expect(await lib.reorderWatchlistGroups(ME, [c, a])).toEqual({
      ok: false,
      error: 'watchlist_changed',
    });
    expect((await lib.readWatchlist(ME)).groups.map((g) => g.id)).toEqual([
      a,
      b,
      c,
    ]);
  });

  test('another user: own groups only, cannot rename / move into mine', async () => {
    await clear();
    await star(ME, [BTC]);
    const mineId = await create(ME, '主力', BTC);
    await star(OTHER, [ETH]);
    expect(await lib.renameWatchlistGroup(OTHER, mineId, 'x')).toEqual({
      ok: false,
      error: 'watchlist_group_not_found',
    });
    expect(await lib.moveWatchlistItem(OTHER, ETH, mineId, null)).toEqual({
      ok: false,
      error: 'watchlist_group_not_found',
    });
    await lib.deleteWatchlistGroup(OTHER, mineId);
    expect(await shape(ME)).toBe('主力:BTC');
    expect((await lib.readWatchlist(OTHER)).groups).toEqual([]);
  });
});
