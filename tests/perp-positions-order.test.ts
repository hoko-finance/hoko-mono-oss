/**
 * Real-DB regression for the **row order** of position snapshot reads
 * (`apps/api/src/lib/perp-activity.listLocalPerpPositions` and
 * `portfolio-positions`); the whole group skips when the DB is unreachable.
 *
 * Why it deserves its own file: `perp_positions` is **rebuilt wholesale** by
 * delete + insert per account every sync round, and without ORDER BY rows
 * come back in **heap order** — which hole left by deleted rows a new row
 * lands in is up to Postgres, so every sync round the position rows on the
 * panel change places; two accounts each have their own sync cadence, and
 * across exchanges they swap every few dozen seconds.
 *
 * That's not just "jittery": users click "平仓/减仓" (close/reduce) and "撤销"
 * (cancel) by row position. Measured on 2026-09-13: clicking "平仓/减仓" on
 * the second row by coordinates twice in a row both opened the close dialog
 * of **the other exchange's row** (0.0077 BTC rather than 0.0006) — half a
 * step from a wrong close.
 *
 * This can only hit a real DB: a fake db copies the orderBy I wrote and then
 * tells me it matches what I thought; and the "wrong" without ORDER BY is
 * precisely **an order the database decides itself**, which can't be faked.
 * So the fixture deliberately **inserts in reverse order** (ZRO before BTC,
 * short before long, isolated before cross): without ORDER BY, this
 * insertion order is what comes back, and the test goes red.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'perp-positions-order',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '仓位行序的真库回归',
});

const USER = '00000000-0000-4000-8000-0000000000d1';
/**
 * Two active accounts: row order is most easily scrambled across exchanges
 * (each with its own unrelated sync cadence)
 */
const ACC_A = '00000000-0000-4000-8000-0000000000d2';
const ACC_B = '00000000-0000-4000-8000-0000000000d3';

type PerpActivity = typeof import('../apps/api/src/lib/perp-activity');
let lib: PerpActivity;

/**
 * Snapshot data column: the read layer only reads side / ref.symbol /
 * marginMode; the rest is given in minimal shape
 */
function snapshot(symbol: string, side: 'long' | 'short', mode: string) {
  return {
    ref: { exchange: 'okx', marketType: 'perp', symbol },
    side,
    quantity: '1',
    entryPrice: '100',
    markPrice: '100',
    marginMode: mode,
    leverage: 3,
  };
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

/**
 * Expected row order: contract → side → margin mode → account (the four
 * dimensions of the unique index, a total order)
 */
const EXPECTED = [
  ['BTC-USDT-PERP', 'long', 'cross', ACC_A],
  ['BTC-USDT-PERP', 'long', 'cross', ACC_B],
  ['BTC-USDT-PERP', 'long', 'isolated', ACC_A],
  ['BTC-USDT-PERP', 'short', 'cross', ACC_A],
  ['ETH-USDT-PERP', 'long', 'cross', ACC_A],
  ['ZRO-USDT-PERP', 'long', 'cross', ACC_A],
] as const;

async function seed(): Promise<void> {
  if (!db) return;
  await db.execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:perp-positions-order',
      termsVersion: '2026-08-10',
    }),
  );
  // synced_at set to "just now": otherwise the read endpoint judges it stale
  // and hits the exchange in the background
  for (const [acc, exch] of [
    [ACC_A, 'okx'],
    [ACC_B, 'bitget'],
  ] as const) {
    await db.execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
         kms_key_id, perps_synced_at, options_synced_at)
      values (${acc}, ${USER}, ${exch}, 'active', 'x', 'x', 'test', now(), now())
    `);
  }
  // **Insert in reverse**: without ORDER BY this is the order that comes back
  // (see the file header)
  for (const [symbol, side, mode, acc] of [...EXPECTED].reverse()) {
    await db.execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, synced_at)
      values (${USER}, ${acc}, ${acc === ACC_A ? 'okx' : 'bitget'},
              ${symbol}, ${sql.raw(`'${side}'`)}, ${sql.raw(`'${mode}'`)},
              ${JSON.stringify(snapshot(symbol, side, mode))}::jsonb, now())
    `);
  }
}

describe.skipIf(!DB_UP)(
  'position row order (snapshots are rebuilt each round; without sorting it is heap order)',
  () => {
    beforeAll(async () => {
      await cleanup();
      await seed();
      lib = await import('../apps/api/src/lib/perp-activity');
    });
    afterAll(cleanup);

    test('returned by contract → side → margin mode → account, regardless of insertion order', async () => {
      const { positions } = await lib.listLocalPerpPositions(USER);
      expect(
        positions.map((p) => [p.ref.symbol, p.side, p.marginMode]),
      ).toEqual(EXPECTED.map(([s, side, mode]) => [s, side, mode]));
    });

    test('row order unchanged after delete and reinsert (the sync rebuild step)', async () => {
      if (!db) return;
      const before = (await lib.listLocalPerpPositions(USER)).positions.map(
        (p) => `${p.ref.symbol}|${p.side}|${p.marginMode}`,
      );
      /**
       * Simulate one sync round: **rebuild only account A's half** (real sync
       * goes per account). Under heap order this moves all of A's rows to the
       * end of the table, re-interleaved with B's; with ORDER BY the two reads
       * must return identical sequences.
       */
      const rows = await db.execute(
        sql`select symbol, side, margin_mode, exchange
            from hoko.perp_positions
           where exchange_account_id = ${ACC_A}`,
      );
      await db.execute(
        sql`delete from hoko.perp_positions where exchange_account_id = ${ACC_A}`,
      );
      for (const r of rows as unknown as {
        symbol: string;
        side: 'long' | 'short';
        margin_mode: string;
        exchange: string;
      }[]) {
        await db.execute(sql`
        insert into hoko.perp_positions
          (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
           data, synced_at)
        values (${USER}, ${ACC_A}, ${sql.raw(`'${r.exchange}'`)},
                ${r.symbol}, ${sql.raw(`'${r.side}'`)},
                ${sql.raw(`'${r.margin_mode}'`)},
                ${JSON.stringify(snapshot(r.symbol, r.side, r.margin_mode))}::jsonb,
                now())
      `);
      }
      const after = (await lib.listLocalPerpPositions(USER)).positions.map(
        (p) => `${p.ref.symbol}|${p.side}|${p.marginMode}`,
      );
      expect(after).toEqual(before);
    });
  },
);
