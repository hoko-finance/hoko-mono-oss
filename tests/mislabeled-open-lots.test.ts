/**
 * **Real-DB regression** for lots opened by a fill that was claimed after it
 * was projected (#2167; the whole group skips when the DB is unreachable).
 *
 * ## What it fixes
 * Production 2026-12-10, Bitget SKHY-USDT-PERP: a Hoko plan order fired at
 * 04:06:59 and its 25 fills (isolated short 25.64) landed before the child
 * order showed in order history — stored as other-client fills with no mode,
 * projected into the `cross` default. The claim at 04:07:11 rewrote the fills
 * to hoko / isolated but not their lots, and the reconcile 1.4s later split
 * the trade: cross force-closed ("对账冲平"), an isolated genesis seeded
 * ("来源不明"), the three closes on the genesis — two "无法归因" rows.
 *
 * ## The criteria
 * 1. The same round: claimed lots take the fill's mode before the reconcile,
 *    so nothing is force-closed or seeded, and later closes are attributed;
 * 2. Rows left by the bug: `reclaimMislabeledOpenLots` turns the pair back
 *    into one attributed position (and is a no-op the second time);
 * 3. What it must leave alone.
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
  tag: 'mislabeled-open-lots',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '认领后批次跟着改模式的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000002167001';
const ACC = '00000000-0000-4000-8000-000002167002';
const SYMBOL = 'SKHY-USDT-PERP';

type Lots = typeof import('../apps/api/src/lib/position-lots');
let lib: Lots;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

function accountRow() {
  return {
    id: ACC,
    userId: USER,
    exchange: 'bitget',
    simulated: false,
    perpPositionMode: 'one_way',
  } as Parameters<Lots['projectAccountLots']>[0];
}

async function wipe(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.trade_notes where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.position_lot_closes where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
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
  await wipe();
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

let seq = 0;

async function insertOrder(opts: {
  side: 'buy' | 'sell';
  qty: string;
  reduceOnly: boolean;
  origin: 'user' | 'exchange';
}): Promise<{ id: string; exId: string }> {
  seq += 1;
  const exId = `ex-2167-${seq}`;
  const [row] = (await conn().execute(sql`
    insert into hoko.orders
      (user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status, reduce_only, margin_mode, origin)
    values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, ${exId},
            ${`ho2167${seq}`}, ${opts.side}, 'market', ${opts.qty},
            ${opts.qty}, 'filled'::hoko.order_status, ${opts.reduceOnly},
            'isolated', ${opts.origin})
    returning id
  `)) as unknown as { id: string }[];
  if (!row) throw new Error('seed failed');
  return { id: row.id, exId };
}

async function insertFill(opts: {
  side: 'buy' | 'sell';
  qty: string;
  price: string;
  ts: string;
  exId: string;
  orderId: string | null;
  mode: 'cross' | 'isolated' | null;
  reduceOnly: boolean | null;
}): Promise<string> {
  seq += 1;
  const [row] = (await conn().execute(sql`
    insert into hoko.fills
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       exchange_fill_id, exchange_order_id, order_id, price, quantity, fee,
       fee_currency, liquidity, source, reduce_only, margin_mode, ts)
    values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, ${opts.side},
            ${`fill-2167-${seq}`}, ${opts.exId}, ${opts.orderId}::uuid,
            ${opts.price}, ${opts.qty}, '0.01', 'USDT', 'taker',
            ${opts.orderId ? 'hoko' : 'external'}, ${opts.reduceOnly},
            ${opts.mode}, ${opts.ts}::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!row) throw new Error('seed failed');
  return row.id;
}

async function setSnapshot(qty: string | null): Promise<void> {
  await conn().execute(
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
  if (qty) {
    await conn().execute(sql`
      insert into hoko.perp_positions
        (user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, synced_at)
      values (${USER}, ${ACC}, 'bitget', ${SYMBOL}, 'short', 'isolated',
              ${JSON.stringify({ quantity: qty })}::jsonb, now())
    `);
  }
}

async function ledger() {
  const lots = (await conn().execute(sql`
    select id, source, margin_mode, open_qty, remaining_qty, entry_price,
           order_id, closed_at
      from hoko.position_lots where user_id = ${USER}
     order by opened_at, id
  `)) as unknown as {
    id: string;
    source: string;
    margin_mode: string;
    open_qty: string;
    remaining_qty: string;
    entry_price: string | null;
    order_id: string | null;
    closed_at: Date | null;
  }[];
  const closes = (await conn().execute(sql`
    select lot_id, close_kind, qty, close_price, pnl_basis, realized_pnl_usd,
           close_order_id
      from hoko.position_lot_closes where user_id = ${USER}
     order by closed_at, lot_id
  `)) as unknown as {
    lot_id: string;
    close_kind: string;
    qty: string;
    close_price: string | null;
    pnl_basis: string;
    realized_pnl_usd: string | null;
    close_order_id: string | null;
  }[];
  return { lots, closes };
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:mislabeled-2167',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id, perp_position_mode, perps_synced_at,
       perps_positions_synced_at)
    values (${ACC}, ${USER}, 'bitget', 'active', 'x', 'x', 'test', 'one_way',
            now(), now())
  `);
  lib = await import('../apps/api/src/lib/position-lots');
});

beforeEach(async () => {
  if (DB_UP) await wipe();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

const OPEN_TS = '2026-12-10T04:06:59.458Z';
const OPEN_FILLS = [
  { qty: '10', price: '132.47' },
  { qty: '10', price: '132.46' },
  { qty: '5.64', price: '132.45' },
];

describe('认领后批次跟着改模式（#2167）', () => {
  t(
    '同一轮：成交先按外部全仓建批次、被认领成逐仓 → 对账不拆分，平仓可归因',
    async () => {
      // Round 1: the plan order's child isn't in order history yet — the fills
      // land as other-client, no mode, no snapshot → the cross default. The
      // snapshot was read before the fills, so this round doesn't reconcile
      const exId = 'ex-2167-trigger';
      const fillIds: string[] = [];
      for (const f of OPEN_FILLS) {
        fillIds.push(
          await insertFill({
            side: 'sell',
            ...f,
            ts: OPEN_TS,
            exId,
            orderId: null,
            mode: null,
            reduceOnly: null,
          }),
        );
      }
      await lib.projectAccountLots(accountRow(), {
        snapshotReadAt: Date.parse(OPEN_TS) - 1_000,
      });
      let l = await ledger();
      expect(l.lots.map((x) => [x.source, x.margin_mode])).toEqual([
        ['external', 'cross'],
        ['external', 'cross'],
        ['external', 'cross'],
      ]);

      // Round 2: claim inserts the child order (isolated, from the plan order)
      // and repairFillAttribution rewrites the fills; the snapshot now shows
      // the isolated short
      const [order] = (await conn().execute(sql`
      insert into hoko.orders
        (user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, reduce_only, margin_mode, origin, exec_kind)
      values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, ${exId},
              'ho2167trigger', 'sell', 'market', '25.64', '25.64',
              'filled'::hoko.order_status, false, 'isolated', 'exchange',
              'trigger')
      returning id
    `)) as unknown as { id: string }[];
      await conn().execute(sql`
      update hoko.fills
         set source = 'hoko', order_id = ${order?.id}::uuid,
             margin_mode = 'isolated', reduce_only = false
       where user_id = ${USER} and exchange_order_id = ${exId}
    `);
      await setSnapshot('25.64');
      await lib.projectAccountLots(accountRow());

      l = await ledger();
      expect(l.closes).toEqual([]);
      expect(l.lots).toHaveLength(3);
      for (const x of l.lots) {
        expect(x.source).toBe('hoko');
        expect(x.margin_mode).toBe('isolated');
        expect(x.order_id).toBe(order?.id ?? '');
        expect(Number(x.remaining_qty)).toBe(Number(x.open_qty));
      }

      // Round 3: the three closes, position flat
      for (const [qty, price, ts] of [
        ['4.8', '131.91', '2026-12-10T04:09:55.980Z'],
        ['14.43', '131.86', '2026-12-10T04:10:00.004Z'],
        ['6.41', '132.33', '2026-12-10T04:14:52.879Z'],
      ] as const) {
        const o = await insertOrder({
          side: 'buy',
          qty,
          reduceOnly: true,
          origin: 'user',
        });
        await insertFill({
          side: 'buy',
          qty,
          price,
          ts,
          exId: o.exId,
          orderId: o.id,
          mode: 'isolated',
          reduceOnly: true,
        });
      }
      await setSnapshot(null);
      await lib.projectAccountLots(accountRow());

      l = await ledger();
      expect(l.lots.every((x) => Number(x.remaining_qty) === 0)).toBe(true);
      expect(l.lots.every((x) => x.source === 'hoko')).toBe(true);
      expect(l.closes.every((c) => c.close_kind === 'fill')).toBe(true);
      expect(l.closes.every((c) => c.pnl_basis === 'attributed')).toBe(true);
      const qty = l.closes.reduce((n, c) => n + Number(c.qty), 0);
      expect(qty).toBeCloseTo(25.64, 9);
    },
  );
});

/** Production times (UTC) of the force-close round and the genesis */
const SEEDED_AT = '2026-12-10T04:07:12.780Z';
const RECONCILED_AT = '2026-12-10T04:07:12.795Z';

/**
 * The state the bug left: three external cross lots (opening fills now hoko
 * / isolated) force-closed at RECONCILED_AT, an isolated genesis of the same
 * qty seeded 15ms earlier, and the three closes booked on the genesis as
 * unknown.
 */
async function seedLeftover(
  opts: { genesisForceClosed?: boolean; noteOnGenesis?: boolean } = {},
): Promise<{ lotIds: string[]; genesisId: string; openOrderId: string }> {
  const open = await insertOrder({
    side: 'sell',
    qty: '25.64',
    reduceOnly: false,
    origin: 'exchange',
  });
  const lotIds: string[] = [];
  // Distinct open times (1ms apart) so FIFO — and the expected PnL below —
  // doesn't hang on random uuid order
  for (const [i, f] of OPEN_FILLS.entries()) {
    const openedAt = new Date(Date.parse(OPEN_TS) + i).toISOString();
    const fillId = await insertFill({
      side: 'sell',
      ...f,
      ts: OPEN_TS,
      exId: open.exId,
      orderId: open.id,
      mode: 'isolated',
      reduceOnly: false,
    });
    const [lot] = (await conn().execute(sql`
      insert into hoko.position_lots
        (user_id, exchange_account_id, exchange, market_type, symbol, side,
         margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
         fee_currency, open_fill_id, opened_at, closed_at)
      values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short', 'cross',
              'external', ${f.qty}, '0', ${f.price}, '0.01', 'USDT', ${fillId},
              ${openedAt}::timestamptz, ${RECONCILED_AT}::timestamptz)
      returning id
    `)) as unknown as { id: string }[];
    if (!lot) throw new Error('seed failed');
    lotIds.push(lot.id);
    await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_kind, qty, fee, pnl_basis, closed_at, close_group_key)
      values (${lot.id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
              'reconcile', ${f.qty}, '0', 'unknown',
              ${RECONCILED_AT}::timestamptz,
              ${closeGroupKeySql({
                closeOrderId: null,
                exchangeAccountId: ACC,
                settlementId: null,
                closeFillId: null,
                symbol: SYMBOL,
                side: 'short',
                closedAtMs: Date.parse(RECONCILED_AT),
              })})
    `);
  }
  const [g] = (await conn().execute(sql`
    insert into hoko.position_lots
      (user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_fee, opened_at,
       closed_at)
    values (${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short', 'isolated',
            'genesis', '25.64', '0', '0', ${SEEDED_AT}::timestamptz,
            '2026-12-10T04:14:52.879Z'::timestamptz)
    returning id
  `)) as unknown as { id: string }[];
  if (!g) throw new Error('seed failed');
  const closes: [string, string, string][] = opts.genesisForceClosed
    ? []
    : [
        ['4.8', '131.91', '2026-12-10T04:09:55.980Z'],
        ['14.43', '131.86', '2026-12-10T04:10:00.004Z'],
        ['6.41', '132.33', '2026-12-10T04:14:52.879Z'],
      ];
  for (const [qty, price, ts] of closes) {
    const o = await insertOrder({
      side: 'buy',
      qty,
      reduceOnly: true,
      origin: 'user',
    });
    const fillId = await insertFill({
      side: 'buy',
      qty,
      price,
      ts,
      exId: o.exId,
      orderId: o.id,
      mode: 'isolated',
      reduceOnly: true,
    });
    await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_fill_id, close_order_id, close_kind, qty, close_price,
         fee, fee_currency, pnl_basis, closed_at, close_group_key)
      values (${g.id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
              ${fillId}, ${o.id}, 'fill', ${qty}, ${price}, '0.01', 'USDT',
              'unknown', ${ts}::timestamptz,
              ${closeGroupKeySql({
                closeOrderId: o.id,
                exchangeAccountId: ACC,
                settlementId: null,
                closeFillId: fillId,
                symbol: SYMBOL,
                side: 'short',
                closedAtMs: Date.parse(ts),
              })})
    `);
  }
  if (opts.genesisForceClosed) {
    await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_kind, qty, fee, pnl_basis, closed_at, close_group_key)
      values (${g.id}, ${USER}, ${ACC}, 'bitget', 'perp', ${SYMBOL}, 'short',
              'reconcile', '25.64', '0', 'unknown', now(), 'r:test')
    `);
  }
  if (opts.noteOnGenesis) {
    await conn().execute(sql`
      insert into hoko.trade_notes (user_id, anchor_lot_id, body, plain)
      values (${USER}, ${g.id}, ${JSON.stringify({ type: 'doc' })}::jsonb, 'why I shorted')
    `);
  }
  return { lotIds, genesisId: g.id, openOrderId: open.id };
}

async function repair() {
  return conn().transaction((tx) =>
    lib.reclaimMislabeledOpenLots(
      accountRow(),
      tx as unknown as Parameters<Lots['reclaimMislabeledOpenLots']>[1],
    ),
  );
}

describe('存量修复：已被冲平 + genesis 的形状（#2167）', () => {
  t('合成一个可归因的逐仓仓位；再跑一次什么也不做', async () => {
    const seeded = await seedLeftover({ noteOnGenesis: true });

    const out = await repair();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      symbol: SYMBOL,
      side: 'short',
      fromMode: 'cross',
      toMode: 'isolated',
      genesisLotId: seeded.genesisId,
      movedCloses: 3,
    });
    expect(out[0]?.skipped).toBeUndefined();
    expect(out[0]?.qty).toBeCloseTo(25.64, 9);

    const l = await ledger();
    expect(l.lots.map((x) => x.id)).toEqual(seeded.lotIds);
    for (const x of l.lots) {
      expect(x.source).toBe('hoko');
      expect(x.margin_mode).toBe('isolated');
      expect(x.order_id).toBe(seeded.openOrderId);
      expect(Number(x.remaining_qty)).toBe(0);
      expect(x.closed_at).not.toBeNull();
    }
    expect(l.closes.every((c) => c.close_kind === 'fill')).toBe(true);
    expect(l.closes.every((c) => c.pnl_basis === 'attributed')).toBe(true);
    const qty = l.closes.reduce((n, c) => n + Number(c.qty), 0);
    expect(qty).toBeCloseTo(25.64, 9);
    // Short at ~132.46 covered at ~131.98: a gain once both fees are paid
    const pnl = l.closes.reduce((n, c) => n + Number(c.realized_pnl_usd), 0);
    const gross =
      (132.47 - 131.91) * 4.8 +
      (132.47 - 131.86) * 5.2 +
      (132.46 - 131.86) * 9.23 +
      (132.46 - 132.33) * 0.77 +
      (132.45 - 132.33) * 5.64;
    expect(pnl).toBeCloseTo(gross - 0.03 - 0.03, 6);

    // The note followed the position to its first real lot
    const notes = (await conn().execute(sql`
      select anchor_lot_id from hoko.trade_notes where user_id = ${USER}
    `)) as unknown as { anchor_lot_id: string }[];
    expect(notes).toEqual([{ anchor_lot_id: seeded.lotIds[0] ?? '' }]);

    expect(await repair()).toEqual([]);
  });

  t('genesis 自己也被冲平了：只报告，不动', async () => {
    await seedLeftover({ genesisForceClosed: true });
    const before = await ledger();
    const out = await repair();
    expect(out.map((r) => r.skipped)).toEqual(['genesis_force_closed']);
    expect(await ledger()).toEqual(before);
  });

  t('没有配对的 genesis：只报告，不动', async () => {
    const seeded = await seedLeftover();
    await conn().execute(
      sql`delete from hoko.position_lot_closes where lot_id = ${seeded.genesisId}`,
    );
    await conn().execute(
      sql`delete from hoko.position_lots where id = ${seeded.genesisId}`,
    );
    const out = await repair();
    expect(out.map((r) => r.skipped)).toEqual(['no_genesis']);
  });
});
