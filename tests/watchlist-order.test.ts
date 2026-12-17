/**
 * Real-DB cases for the manual watchlist order (Issue #1854); the DB group
 * skips when the DB is unreachable (REQUIRE_TEST_INFRA=1 turns that red).
 *
 * Logic is in apps/api/src/lib/watchlist.ts; the route
 * (routes/preferences.ts) is a thin shell. Pinned here:
 * 1. **Never reordered = old order** — star time descending, unchanged;
 * 2. **Reorder is the whole list** — reads back in the given order;
 * 2a. **A new star is appended** (2026-12-03) — after a reorder and on an
 *    account that never reordered alike, existing rows keep their order;
 * 3. **Set mismatch writes nothing** — another device's star / unstar in
 *    between gives `watchlist_changed` with the current list;
 * 4. **Only your own rows** — another user's watchlist is untouched.
 * Duplicate rejection is the request schema's job, checked without a DB.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { reorderWatchlistRequest } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const BTC = 'BTC-USDT-PERP';
const ETH = 'ETH-USDT-PERP';
const SOL = 'SOL-USDT-PERP';
const DOGE = 'DOGE-USDT-PERP';

describe('reorderWatchlistRequest (#1854)', () => {
  test('duplicates are rejected, an empty list and a single item are fine', () => {
    expect(
      reorderWatchlistRequest.safeParse({ symbols: [BTC, ETH, BTC] }).success,
    ).toBe(false);
    expect(reorderWatchlistRequest.safeParse({ symbols: [] }).success).toBe(
      true,
    );
    expect(reorderWatchlistRequest.safeParse({ symbols: [BTC] }).success).toBe(
      true,
    );
  });

  test('items must be perp symbols', () => {
    expect(
      reorderWatchlistRequest.safeParse({ symbols: ['not a symbol'] }).success,
    ).toBe(false);
  });
});

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'watchlist-order',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '自选手动排序的真库用例',
});

/** Id range owned by this file: ...-00000018540x */
const ME = '00000000-0000-4000-8000-000000185401';
const OTHER = '00000000-0000-4000-8000-000000185402';

let lib: typeof import('../apps/api/src/lib/watchlist');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.watchlist_items where user_id in (${ME}, ${OTHER})`,
  );
  await db.execute(sql`delete from hoko.users where id in (${ME}, ${OTHER})`);
}

/**
 * Star in order with distinct, increasing created_at, so "star time
 * descending" is decided by the timestamps and not by the id tiebreak
 */
async function starAll(userId: string, symbols: string[]): Promise<void> {
  await conn().execute(
    sql`delete from hoko.watchlist_items where user_id = ${userId}`,
  );
  for (const [i, s] of symbols.entries()) {
    await conn().execute(
      sql`insert into hoko.watchlist_items (user_id, scope, symbol, created_at)
          values (${userId}, 'perp', ${s},
                  now() - make_interval(secs => ${symbols.length - i}))`,
    );
  }
}

describe.skipIf(!DB_UP)('manual watchlist order (#1854)', () => {
  beforeAll(async () => {
    lib = await import('../apps/api/src/lib/watchlist');
    await cleanup();
    await conn().execute(
      testUsersInsert(
        { id: ME, privyDid: 'test:watchlist-order-me' },
        { id: OTHER, privyDid: 'test:watchlist-order-other' },
      ),
    );
  });
  afterAll(cleanup);

  test('never reordered: newest starred first, as before', async () => {
    await starAll(ME, [BTC, ETH, SOL]);
    expect(await lib.listWatchlist(ME)).toEqual([SOL, ETH, BTC]);
  });

  test('reorder: reads back in the given order and returns it', async () => {
    await starAll(ME, [BTC, ETH, SOL]);
    const r = await lib.reorderWatchlist(ME, [BTC, SOL, ETH]);
    expect(r).toEqual({ ok: true, symbols: [BTC, SOL, ETH] });
    expect(await lib.listWatchlist(ME)).toEqual([BTC, SOL, ETH]);
    // Reordering again overwrites every position
    await lib.reorderWatchlist(ME, [ETH, BTC, SOL]);
    expect(await lib.listWatchlist(ME)).toEqual([ETH, BTC, SOL]);
  });

  test('a star made after a reorder is appended; the placed ones keep their order', async () => {
    await starAll(ME, [BTC, ETH, SOL]);
    await lib.reorderWatchlist(ME, [BTC, SOL, ETH]);
    expect((await lib.setWatchlistItem(ME, DOGE, true)).ok).toBe(true);
    expect(await lib.listWatchlist(ME)).toEqual([BTC, SOL, ETH, DOGE]);
    // Unstarring a placed one leaves the rest in place
    await lib.setWatchlistItem(ME, SOL, false);
    expect(await lib.listWatchlist(ME)).toEqual([BTC, ETH, DOGE]);
    // Starring it again appends it, it doesn't return to its old slot
    await lib.setWatchlistItem(ME, SOL, true);
    expect(await lib.listWatchlist(ME)).toEqual([BTC, ETH, DOGE, SOL]);
  });

  test('never reordered: new stars go after the existing ones, in star order', async () => {
    // Rows from before the change have no sort key and read newest first
    await starAll(ME, [BTC, ETH]);
    expect(await lib.listWatchlist(ME)).toEqual([ETH, BTC]);
    await lib.setWatchlistItem(ME, SOL, true);
    await lib.setWatchlistItem(ME, DOGE, true);
    expect(await lib.listWatchlist(ME)).toEqual([ETH, BTC, SOL, DOGE]);
  });

  test('first star on an empty list, then more, read in star order', async () => {
    await starAll(ME, []);
    for (const s of [SOL, BTC, ETH]) await lib.setWatchlistItem(ME, s, true);
    expect(await lib.listWatchlist(ME)).toEqual([SOL, BTC, ETH]);
  });

  test('starring one already starred is idempotent and does not move it', async () => {
    await starAll(ME, [BTC]);
    await lib.setWatchlistItem(ME, ETH, true);
    await lib.setWatchlistItem(ME, SOL, true);
    expect((await lib.setWatchlistItem(ME, ETH, true)).ok).toBe(true);
    expect(await lib.listWatchlist(ME)).toEqual([BTC, ETH, SOL]);
  });

  test('concurrent stars take distinct positions after the existing ones', async () => {
    await starAll(ME, [BTC]);
    await Promise.all(
      [ETH, SOL, DOGE].map((s) => lib.setWatchlistItem(ME, s, true)),
    );
    const list = await lib.listWatchlist(ME);
    expect(list[0]).toBe(BTC);
    expect([...list].sort()).toEqual([BTC, DOGE, ETH, SOL].sort());
    // The row lock serializes them, so no two new rows share a key
    const rows = await conn().execute<{ k: number | null }>(
      sql`select sort_key as k from hoko.watchlist_items
           where user_id = ${ME} and symbol <> ${BTC}`,
    );
    const keys = rows.map((r) => r.k);
    expect(keys.every((k) => k !== null)).toBe(true);
    expect(new Set(keys).size).toBe(3);
  });

  test('set mismatch (missing, extra, or swapped item): 409 shape with the current list, nothing written', async () => {
    await starAll(ME, [BTC, ETH, SOL]);
    await lib.reorderWatchlist(ME, [ETH, SOL, BTC]);
    const current = [ETH, SOL, BTC];
    for (const sent of [
      [BTC, ETH], // another device starred SOL meanwhile
      [BTC, ETH, SOL, DOGE], // another device unstarred DOGE meanwhile
      [BTC, ETH, DOGE], // same size, different member
    ]) {
      expect(await lib.reorderWatchlist(ME, sent)).toEqual({
        ok: false,
        error: 'watchlist_changed',
        symbols: current,
      });
    }
    expect(await lib.listWatchlist(ME)).toEqual(current);
  });

  test('empty and single-item lists', async () => {
    await starAll(ME, []);
    expect(await lib.reorderWatchlist(ME, [])).toEqual({
      ok: true,
      symbols: [],
    });
    expect((await lib.reorderWatchlist(ME, [BTC])).ok).toBe(false);
    await starAll(ME, [BTC]);
    expect(await lib.reorderWatchlist(ME, [BTC])).toEqual({
      ok: true,
      symbols: [BTC],
    });
  });

  test("only your own rows: another user's watchlist and sort keys are untouched", async () => {
    await starAll(ME, [BTC, ETH]);
    await starAll(OTHER, [BTC, ETH, SOL]);
    await lib.reorderWatchlist(ME, [BTC, ETH]);
    expect(await lib.listWatchlist(OTHER)).toEqual([SOL, ETH, BTC]);
    const rows = await conn().execute<{ n: number }>(
      sql`select count(*)::int as n from hoko.watchlist_items
           where user_id = ${OTHER} and sort_key is not null`,
    );
    expect(rows[0]?.n).toBe(0);
    // Their set doesn't count toward mine either
    expect((await lib.reorderWatchlist(ME, [BTC, ETH, SOL])).ok).toBe(false);
  });
});
