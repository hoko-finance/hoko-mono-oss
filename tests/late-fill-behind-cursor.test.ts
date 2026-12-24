/**
 * **Real-DB integration regression** for fills stored behind the lot
 * projection cursor (the whole group skips when the DB is unreachable).
 *
 * ## What it fixes
 * The cursor is one `(ts, id)` per account and only moves forward. A fill
 * whose timestamp is already behind it when stored was never projected:
 * local paper OKX ETH-USDT-PERP 2026-12-18 — short 2.941 opened 22:41:41,
 * its attached SL bought it back 22:45:15, an option order placed through
 * Hoko stored its fill at 22:45:17 and moved the cursor there, the SL order
 * was claimed from order history at 22:45:54, and reconcile (snapshot 0,
 * ledger 2.941) force-closed the short 23 ms later. The review showed
 * "对账冲平 / 无法归因" for a stop-loss with a known price.
 *
 * ## Why it must hit a real DB
 * The pure layer's guard has unit tests; this pins the driver: the
 * "unreferenced and behind the cursor" query (both NOT EXISTS, the window,
 * the cursor tie-break), that the cursor doesn't move, and that a second
 * round finds nothing left.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { sql } from 'drizzle-orm';
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'late-fill-behind-cursor',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '游标之前迟到入库的成交的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000247101';
const ACC = '00000000-0000-4000-8000-000000247102';
const ETH = 'ETH-USDT-PERP';
const BTC = 'BTC-USDT-PERP';

/**
 * Times relative to now: the late pass only looks back LATE_FILL_WINDOW_MS
 * (seven days), so fixed historical dates would fall outside it
 */
const BASE = Date.now() - 60 * 60_000;
const OPEN_AT = new Date(BASE).toISOString();
const SL_AT = new Date(BASE + 214_000).toISOString();
const OTHER_AT = new Date(BASE + 216_000).toISOString();
const RECONCILE_AT = new Date(BASE + 253_000).toISOString();

type Lots = typeof import('../apps/api/src/lib/position-lots');
let lib: Lots;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function wipeLedger(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.position_lot_closes where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
  await db.execute(sql`
    update hoko.exchange_accounts
       set lots_cursor_ts = null, lots_cursor_fill_id = null
     where id = ${ACC}
  `);
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await wipeLedger();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function insertFill(f: {
  key: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: string;
  price: string;
  ts: string;
  reduceOnly: boolean | null;
}): Promise<string> {
  const [row] = (await conn().execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       exchange_fill_id, exchange_order_id, price, quantity, fee,
       fee_currency, liquidity, source, reduce_only, margin_mode, ts)
    values (${USER}, ${ACC}, 'okx', 'perp', ${f.symbol}, ${f.side},
            ${`fill-${f.key}`}, ${`ord-${f.key}`}, ${f.price}, ${f.qty}, '0',
            'USDT', 'taker', 'hoko', ${f.reduceOnly}, 'isolated',
            ${f.ts}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!row) throw new Error('seed failed');
  return row.id;
}

/** The short and the BTC fill that moves the cursor past the SL */
async function seedOpenThenCursorMoves(): Promise<void> {
  await insertFill({
    key: 'open',
    symbol: ETH,
    side: 'sell',
    qty: '2.941',
    price: '1519.79',
    ts: OPEN_AT,
    reduceOnly: false,
  });
  await insertFill({
    key: 'btc',
    symbol: BTC,
    side: 'buy',
    qty: '0.1',
    price: '90000',
    ts: OTHER_AT,
    reduceOnly: false,
  });
}

/** The SL's two fills, stored now with their earlier exchange timestamp */
async function storeLateSlFills(ts = SL_AT): Promise<void> {
  await insertFill({
    key: 'sl-0',
    symbol: ETH,
    side: 'buy',
    qty: '1.75',
    price: '1527.24',
    ts,
    reduceOnly: true,
  });
  await insertFill({
    key: 'sl-1',
    symbol: ETH,
    side: 'buy',
    qty: '1.191',
    price: '1527.25',
    ts,
    reduceOnly: true,
  });
}

const accountRow = () =>
  ({
    id: ACC,
    userId: USER,
    exchange: 'okx',
    simulated: false,
    perpPositionMode: 'one_way',
  }) as Parameters<Lots['projectAccountLots']>[0];

async function cursor(): Promise<string | null> {
  const [r] = (await conn().execute(sql`
    select lots_cursor_ts from hoko.exchange_accounts where id = ${ACC}
  `)) as unknown as { lots_cursor_ts: Date | string | null }[];
  return r?.lots_cursor_ts ? new Date(r.lots_cursor_ts).toISOString() : null;
}

async function ethCloses() {
  return (await conn().execute(sql`
    select c.close_kind, c.pnl_basis, c.qty, c.realized_pnl_usd, l.source,
           l.remaining_qty
      from hoko.position_lot_closes c
      join hoko.position_lots l on l.id = c.lot_id
     where c.user_id = ${USER} and c.symbol = ${ETH}
     order by c.close_kind, c.qty
  `)) as unknown as {
    close_kind: string;
    pnl_basis: string;
    qty: string;
    realized_pnl_usd: string | null;
    source: string;
    remaining_qty: string;
  }[];
}

async function ethLots() {
  const rows = (await conn().execute(sql`
    select side, source, remaining_qty::float8 as remaining
      from hoko.position_lots
     where user_id = ${USER} and symbol = ${ETH}
     order by opened_at, id
  `)) as unknown as { side: string; source: string; remaining: number }[];
  return rows.map((r) => ({ ...r }));
}

/**
 * The exchange's positions as this round's sync stored them: the ETH short
 * (null = flat) and the BTC long the seed opened
 */
async function setSnapshot(ethShort: string | null): Promise<void> {
  await conn().execute(
    sql`delete from hoko.perp_positions where exchange_account_id = ${ACC}`,
  );
  await conn().execute(sql`
    update hoko.exchange_accounts
       set perps_synced_at = now(), perps_positions_synced_at = now()
     where id = ${ACC}
  `);
  for (const [symbol, side, quantity] of [
    [BTC, 'long', '0.1'],
    ...(ethShort ? [[ETH, 'short', ethShort]] : []),
  ] as [string, string, string][]) {
    await conn().execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data)
      values (${USER}, ${ACC}, 'okx', ${symbol}, ${side}, 'isolated',
              ${JSON.stringify({ quantity })}::jsonb)
    `);
  }
}

const SL_PNL = (1519.79 - 1527.24) * 1.75 + (1519.79 - 1527.25) * 1.191;

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:late-fill-behind-cursor',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, perp_position_mode)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test', 'one_way')
  `);
  lib = await import('../apps/api/src/lib/position-lots');
});

beforeEach(async () => {
  if (DB_UP) await wipeLedger();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('fills stored behind the lot cursor are still projected', () => {
  t(
    'reconcile 还没跑：迟到的止损平掉它挂着的那笔空单，按真实价格归因，游标不动',
    async () => {
      await seedOpenThenCursorMoves();
      const first = await lib.projectAccountLots(accountRow(), {
        reconcile: false,
      });
      expect(first.consumed).toBe(2);
      expect(await cursor()).toBe(OTHER_AT);

      await storeLateSlFills();
      const out = await lib.projectAccountLots(accountRow(), {
        reconcile: false,
      });
      expect(out.consumed).toBe(2);
      expect(await cursor()).toBe(OTHER_AT);

      const rows = await ethCloses();
      expect(rows.map((r) => [r.close_kind, r.source, r.pnl_basis])).toEqual([
        ['fill', 'hoko', 'attributed'],
        ['fill', 'hoko', 'attributed'],
      ]);
      expect(Number(rows[0]?.remaining_qty)).toBe(0);
      const total = rows.reduce((n, r) => n + Number(r.realized_pnl_usd), 0);
      expect(total).toBeCloseTo(SL_PNL, 6);

      // Referenced now: the next round finds nothing behind the cursor
      const again = await lib.projectAccountLots(accountRow(), {
        reconcile: false,
      });
      expect(again.consumed).toBe(0);
      expect(await ethCloses()).toHaveLength(2);
    },
  );

  t(
    'paper 复现：reconcile 已冲平，迟到的止损回收冲平行，复盘不再是「无法归因」',
    async () => {
      await seedOpenThenCursorMoves();
      await lib.projectAccountLots(accountRow(), { reconcile: false });
      // What reconcile wrote at 22:45:54: the short force-closed, unknown
      const [lot] = (await conn().execute(sql`
      update hoko.position_lots
         set remaining_qty = '0', closed_at = ${RECONCILE_AT}::timestamptz
       where user_id = ${USER} and symbol = ${ETH}
      returning id
    `)) as unknown as { id: string }[];
      if (!lot) throw new Error('no ETH lot');
      await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_kind, qty, fee, pnl_basis, closed_at, close_group_key)
      values (${lot.id}, ${USER}, ${ACC}, 'okx', 'perp', ${ETH}, 'short',
              'reconcile', '2.941', '0', 'unknown',
              ${RECONCILE_AT}::timestamptz,
              ${closeGroupKeySql({
                closeOrderId: null,
                exchangeAccountId: ACC,
                settlementId: null,
                closeFillId: null,
                symbol: ETH,
                side: 'short',
                closedAtMs: Date.parse(RECONCILE_AT),
              })})
    `);

      await storeLateSlFills();
      const out = await lib.projectAccountLots(accountRow(), {
        reconcile: false,
      });
      expect(out.consumed).toBe(2);

      const rows = await ethCloses();
      expect(rows.filter((r) => r.close_kind === 'reconcile')).toHaveLength(0);
      expect(rows.filter((r) => r.source === 'genesis')).toHaveLength(0);
      expect(rows.map((r) => r.pnl_basis)).toEqual([
        'attributed',
        'attributed',
      ]);
      const total = rows.reduce((n, r) => n + Number(r.realized_pnl_usd), 0);
      expect(total).toBeCloseTo(SL_PNL, 6);
    },
  );

  t(
    '分批止盈：对账已冲平这部分，迟到的止盈只回收冲平行，剩余仓位不再被扣第二次',
    async () => {
      await seedOpenThenCursorMoves();
      await setSnapshot('1.941');
      await lib.projectAccountLots(accountRow());
      expect((await ethCloses()).map((r) => r.close_kind)).toEqual([
        'reconcile',
      ]);

      await insertFill({
        key: 'tp',
        symbol: ETH,
        side: 'buy',
        qty: '1',
        price: '1500',
        ts: SL_AT,
        reduceOnly: true,
      });
      await lib.projectAccountLots(accountRow());

      const rows = await ethCloses();
      expect(rows.map((r) => [r.close_kind, r.pnl_basis, r.source])).toEqual([
        ['fill', 'attributed', 'hoko'],
      ]);
      // One lot, still open by what the snapshot says: no genesis seeded
      expect(await ethLots()).toEqual([
        { side: 'short', source: 'hoko', remaining: 1.941 },
      ]);
    },
  );

  t('正常路径（成交在游标之后）的分批止盈：同样只回收冲平行', async () => {
    await seedOpenThenCursorMoves();
    await setSnapshot('1.941');
    await lib.projectAccountLots(accountRow());
    // After the cursor, before the reconcile that has just run
    await insertFill({
      key: 'tp',
      symbol: ETH,
      side: 'buy',
      qty: '1',
      price: '1500',
      ts: new Date(BASE + 230_000).toISOString(),
      reduceOnly: true,
    });
    await lib.projectAccountLots(accountRow());
    expect(await cursor()).toBe(new Date(BASE + 230_000).toISOString());

    const rows = await ethCloses();
    expect(rows.map((r) => [r.close_kind, r.pnl_basis, r.source])).toEqual([
      ['fill', 'attributed', 'hoko'],
    ]);
    expect(await ethLots()).toEqual([
      { side: 'short', source: 'hoko', remaining: 1.941 },
    ]);
  });

  t(
    '够不着任何批次的迟到平仓：不留幻影批次，成交打上标记，下一轮不再重放',
    async () => {
      await seedOpenThenCursorMoves();
      // Already closed and booked by a later order, then reopened
      await insertFill({
        key: 'close',
        symbol: ETH,
        side: 'buy',
        qty: '2.941',
        price: '1510',
        ts: new Date(BASE + 217_000).toISOString(),
        reduceOnly: true,
      });
      await insertFill({
        key: 'reopen',
        symbol: ETH,
        side: 'sell',
        qty: '1',
        price: '1512',
        ts: new Date(BASE + 218_000).toISOString(),
        reduceOnly: false,
      });
      await setSnapshot('1');
      await lib.projectAccountLots(accountRow());
      const before = [await ethLots(), await ethCloses()];

      const id = await insertFill({
        key: 'late',
        symbol: ETH,
        side: 'buy',
        qty: '1',
        price: '1527',
        ts: SL_AT,
        reduceOnly: null,
      });
      const out = await lib.projectAccountLots(accountRow());
      expect(out.consumed).toBe(1);
      expect([await ethLots(), await ethCloses()]).toEqual(before);
      const [marked] = (await conn().execute(sql`
        select lots_skipped_at is not null as skipped
          from hoko.fills where id = ${id}
      `)) as unknown as { skipped: boolean }[];
      expect(marked?.skipped).toBe(true);

      const again = await lib.projectAccountLots(accountRow());
      expect(again.consumed).toBe(0);
      expect(again.reconciled).toBe(0);
    },
  );

  t('迟到成交超过一批（500 笔）：同一轮取完再对账，不会先冲平', async () => {
    await seedOpenThenCursorMoves();
    await lib.projectAccountLots(accountRow(), { reconcile: false });
    // 2.941 bought back in 588 slices of 0.005 and one of 0.001
    await conn().execute(sql`
      insert into hoko.fills
        (user_id, exchange_account_id, exchange, market_type, symbol, side,
         exchange_fill_id, exchange_order_id, price, quantity, fee,
         fee_currency, liquidity, source, reduce_only, margin_mode, ts)
      select ${USER}, ${ACC}, 'okx', 'perp', ${ETH}, 'buy',
             'slice-' || i, 'ord-slices', '1527', 
             case when i <= 588 then '0.005' else '0.001' end::numeric, '0',
             'USDT', 'taker', 'hoko', true, 'isolated', ${SL_AT}::timestamptz
        from generate_series(1, 589) i
    `);
    await setSnapshot(null);
    const out = await lib.projectAccountLots(accountRow());
    expect(out.consumed).toBe(589);
    expect(out.caughtUp).toBe(true);
    const rows = await ethCloses();
    expect(rows).toHaveLength(589);
    expect(rows.every((r) => r.close_kind === 'fill')).toBe(true);
    expect(await ethLots()).toEqual([
      { side: 'short', source: 'hoko', remaining: 0 },
    ]);
  });

  t('窗口之外的迟到成交不碰（留给回填脚本）', async () => {
    await seedOpenThenCursorMoves();
    await lib.projectAccountLots(accountRow(), { reconcile: false });
    // Behind the cursor and unreferenced, but eight days old
    await storeLateSlFills(
      new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(),
    );
    const out = await lib.projectAccountLots(accountRow(), {
      reconcile: false,
    });
    expect(out.consumed).toBe(0);
    expect(await ethCloses()).toHaveLength(0);
  });
});
