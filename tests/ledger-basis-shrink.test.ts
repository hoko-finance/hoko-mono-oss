/**
 * **Real-DB integration regression** for shrinking a close leg's target base
 * by the lot ledger (Issue #521); the whole group skips when the DB is
 * unreachable, and goes red outright under `REQUIRE_TEST_INFRA=1`.
 *
 * ## What it fixes
 * On attach, an option leg froze that order's ledger remainder into
 * `spec.baseQty`, and engine no longer looked at the ledger on trigger:
 * orders A and B of 0.5 each; after attach the user sells 0.3 in the
 * exchange app (the ledger records it FIFO on A); A's stop-loss triggers →
 * target 0.5, closable 0.7 → closes 0.5, over-closing 0.3 of B.
 *
 * ## Why it must hit a real DB
 * "Which closes count as manual closes" is entirely one SQL statement (close
 * row → fill → local order's attribution), and every branch of the check
 * needs a real fills / orders row to verify; which lot FIFO books the close
 * on uses api's real projector `projectFills`, while the read and the shrink
 * go through engine's real `ConditionalExecutor.ledgerShrunkBase` — api
 * writing the starting mark on attach and engine shrinking on trigger read
 * the same `manualClosedByBasis` from `@hoko/tpsl-domain`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'ledger-basis-shrink',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '平仓基数按台账收缩的真库集成测试',
});

const USER = '00000000-0000-4000-8000-00000000f521';
const ACC = '00000000-0000-4000-8000-00000000f522';

type Lots = typeof import('../apps/api/src/lib/position-lots');
type Domain = typeof import('../packages/tpsl-domain/src');
type Exec = typeof import('../apps/engine/src/conditional-orders/executor');
let lots: Lots;
let domain: Domain;
let executor: InstanceType<Exec['ConditionalExecutor']>;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
/**
 * uuids dedicated to this file (sequence in the tail segment; cleanup goes by
 * user_id)
 */
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-9521-${seq.toString(16).padStart(12, '0')}`;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.position_lot_closes where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.position_lots where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

type Market = 'option' | 'perp';

/**
 * A local order; attribution decides whether it counts as a "protection order"
 */
async function seedOrder(args: {
  market: Market;
  symbol: string;
  side: 'buy' | 'sell';
  qty: string;
  origin?: 'user' | 'engine' | 'exchange';
  conditionalOrderId?: string;
}): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       conditional_order_id)
    values (${id}, ${USER}, ${ACC}, 'okx', ${args.market}, ${args.symbol},
            ${`hk521-${id.slice(-6)}`}, ${args.side}, 'market', ${args.qty},
            ${args.qty}, 'filled'::hoko.order_status, ${args.origin ?? 'user'},
            ${args.conditionalOrderId ?? null})
  `);
  return id;
}

let clock = Date.UTC(2026, 8, 1);
/**
 * Store a fill and project it into the ledger FIFO (api's real projectFills;
 * the storing part is a minimal replica of applyProjection: insert new lots,
 * update touched lots, insert close rows).
 */
async function fill(args: {
  market: Market;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  orderId: string | null;
}): Promise<void> {
  clock += 60_000;
  const fillId = uid();
  const ts = new Date(clock).toISOString();
  await conn().execute(sql`
    insert into hoko.fills
      (id, order_id, user_id, exchange_account_id, exchange, market_type,
       symbol, side, exchange_fill_id, price, quantity, fee, fee_currency,
       liquidity, source, ts)
    values (${fillId}, ${args.orderId}, ${USER}, ${ACC}, 'okx', ${args.market},
            ${args.symbol}, ${args.side}, ${`f521-${fillId.slice(-6)}`}, '100',
            ${String(args.qty)}, '0', 'USDT', 'taker',
            ${args.orderId ? 'hoko' : 'external'}, ${ts}::timestamptz)
  `);
  const open = (await conn().execute(sql`
    select id, side, margin_mode, extract(epoch from opened_at) * 1000 as opened_at,
           open_qty, remaining_qty, entry_price, order_id
      from hoko.position_lots
     where exchange_account_id = ${ACC} and symbol = ${args.symbol}
       and remaining_qty::numeric > 0`)) as unknown as Record<
    string,
    unknown
  >[];
  const res = lots.projectFills({
    openLots: [...open].map((r) => ({
      id: String(r.id),
      side: r.side as 'long' | 'short',
      marginMode: r.margin_mode as 'cross' | 'isolated',
      openedAt: Number(r.opened_at),
      openQty: Number(r.open_qty),
      remainingQty: Number(r.remaining_qty),
      entryPrice: Number(r.entry_price),
      entryFee: 0,
      feeCurrency: 'USDT',
      source: 'hoko' as const,
      orderId: (r.order_id as string | null) ?? null,
    })),
    batch: [
      {
        id: fillId,
        ts: clock,
        side: args.side,
        qty: args.qty,
        price: 100,
        fee: 0,
        feeCurrency: 'USDT',
        orderId: args.orderId,
        source: args.orderId ? 'hoko' : 'external',
        reduceOnly: null,
        marginMode: 'cross',
        simulated: false,
      },
    ],
    usdQuoted: true,
    newId: uid,
  });
  for (const l of res.lots) {
    if (l.isNew) {
      await conn().execute(sql`
        insert into hoko.position_lots
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           side, margin_mode, source, open_qty, remaining_qty, entry_price,
           entry_fee, order_id, open_fill_id, opened_at)
        values (${l.id}, ${USER}, ${ACC}, 'okx', ${args.market}, ${args.symbol},
                ${l.side}, 'cross', ${l.source}, ${String(l.openQty)},
                ${String(l.remainingQty)}, ${String(l.entryPrice ?? 100)}, '0',
                ${l.orderId ?? null}, ${l.openFillId ?? null},
                ${new Date(l.openedAt).toISOString()}::timestamptz)`);
    } else {
      await conn().execute(sql`
        update hoko.position_lots set remaining_qty = ${String(l.remainingQty)}
         where id = ${l.id}`);
    }
  }
  for (const c of res.closes) {
    await conn().execute(sql`
      insert into hoko.position_lot_closes
        (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
         side, close_fill_id, close_order_id, qty, close_price, fee,
         pnl_basis, closed_at, close_group_key)
      values (${c.lotId}, ${USER}, ${ACC}, 'okx', ${args.market},
              ${args.symbol}, ${c.side}, ${c.closeFillId}, ${c.closeOrderId ?? null},
              ${String(c.qty)}, '100', '0', 'unknown',
              ${new Date(c.closedAt).toISOString()}::timestamptz,
              ${closeGroupKeySql({
                closeOrderId: c.closeOrderId ?? null,
                exchangeAccountId: ACC,
                settlementId: null,
                closeFillId: c.closeFillId,
                symbol: args.symbol,
                side: c.side,
                closedAtMs: c.closedAt,
              })})`);
  }
}

/**
 * The starting mark api reads at attach time (the same call as tpsl-amend.ts
 * / perp-position-tpsl.ts)
 */
async function markOf(
  market: Market,
  symbol: string,
  by: 'order' | 'lot',
  id: string,
): Promise<number | undefined> {
  return (
    await domain.manualClosedByBasis(conn(), {
      exchangeAccountId: ACC,
      symbol,
      marketType: market,
      by,
      ids: [id],
    })
  ).get(id);
}

async function lotIdsOf(orderId: string): Promise<string[]> {
  const rows = (await conn().execute(
    sql`select id from hoko.position_lots where order_id = ${orderId} order by opened_at`,
  )) as unknown as { id: string }[];
  return [...rows].map((r) => String(r.id));
}

async function remainingOf(orderId: string): Promise<number> {
  const rows = (await conn().execute(sql`
    select coalesce(sum(remaining_qty::numeric), 0) as r
      from hoko.position_lots where order_id = ${orderId}`)) as unknown as {
    r: string;
  }[];
  return Number([...rows][0]?.r ?? 0);
}

/** engine's leg row (ledgerShrunkBase reads only these columns) */
function leg(args: {
  market: Market;
  symbol: string;
  sourceOrderId: string | null;
  spec: Record<string, unknown>;
}) {
  return {
    id: uid(),
    exchangeAccountId: ACC,
    symbol: args.symbol,
    marketType: args.market,
    sourceOrderId: args.sourceOrderId,
    kind: 'sl',
    spec: {
      kind: 'sl',
      execution: 'market',
      ratioPct: '100',
      anchorPremium: '100',
      ...args.spec,
    },
  } as never;
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:ledger-basis-521',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'test')`);
  lots = await import('../apps/api/src/lib/position-lots');
  domain = await import('../packages/tpsl-domain/src');
  const { ConditionalExecutor } = await import(
    '../apps/engine/src/conditional-orders/executor'
  );
  executor = new ConditionalExecutor();
});

afterAll(async () => {
  if (DB_UP) await cleanup();
});

const t = DB_UP ? test : test.skip;

describe('option protection attached later → manual partial close → stop-loss triggers (Issue #521 timeline)', () => {
  t('他端卖出 0.3 记在 A 上：A 的基数 0.5 → 0.2，B 不动', async () => {
    const SYM = 'BTC-27MAR26-70521-C';
    const a = await seedOrder({
      market: 'option',
      symbol: SYM,
      side: 'buy',
      qty: '0.5',
    });
    const b = await seedOrder({
      market: 'option',
      symbol: SYM,
      side: 'buy',
      qty: '0.5',
    });
    await fill({
      market: 'option',
      symbol: SYM,
      side: 'buy',
      qty: 0.5,
      orderId: a,
    });
    await fill({
      market: 'option',
      symbol: SYM,
      side: 'buy',
      qty: 0.5,
      orderId: b,
    });

    // —— Attach (scope:'all'): freeze the remainder + record the mark ——
    const frozenA = await remainingOf(a);
    const frozenB = await remainingOf(b);
    expect([frozenA, frozenB]).toEqual([0.5, 0.5]);
    const markA = await markOf('option', SYM, 'order', a);
    const markB = await markOf('option', SYM, 'order', b);
    expect([markA, markB]).toEqual([0, 0]);

    // —— User sells 0.3 in the exchange app: a fill from another client
    // with no local order, booked FIFO on A ——
    await fill({
      market: 'option',
      symbol: SYM,
      side: 'sell',
      qty: 0.3,
      orderId: null,
    });
    expect(await remainingOf(a)).toBeCloseTo(0.2, 12);

    const legA = leg({
      market: 'option',
      symbol: SYM,
      sourceOrderId: a,
      spec: { baseQty: '0.5', baseManualClosed: String(markA) },
    });
    const legB = leg({
      market: 'option',
      symbol: SYM,
      sourceOrderId: b,
      spec: { baseQty: '0.5', baseManualClosed: String(markB) },
    });
    // Before the fix the base was the frozen 0.5: A's stop-loss closes 0.5,
    // over-closing 0.3 of B
    expect(await executor.ledgerShrunkBase(legA, frozenA)).toBeCloseTo(0.2, 12);
    expect(await executor.ledgerShrunkBase(legB, frozenB)).toBe(0.5);
    // Total 0.7 = the current position: neither eats into the other
  });

  t(
    '保护腿平掉的不算：B 的止盈子单按 FIFO 记在 A 上，A 的基数不动',
    async () => {
      const SYM = 'BTC-27MAR26-71521-C';
      const a = await seedOrder({
        market: 'option',
        symbol: SYM,
        side: 'buy',
        qty: '0.5',
      });
      const b = await seedOrder({
        market: 'option',
        symbol: SYM,
        side: 'buy',
        qty: '0.5',
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'buy',
        qty: 0.5,
        orderId: a,
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'buy',
        qty: 0.5,
        orderId: b,
      });
      const markA = await markOf('option', SYM, 'order', a);
      // B's TP child placed by engine (with leg attribution)
      const child = await seedOrder({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: '0.25',
        origin: 'engine',
        conditionalOrderId: uid(),
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: 0.25,
        orderId: child,
      });
      // The ledger remainder has already shrunk
      expect(await remainingOf(a)).toBeCloseTo(0.25, 12);
      const legA = leg({
        market: 'option',
        symbol: SYM,
        sourceOrderId: a,
        spec: { baseQty: '0.5', baseManualClosed: String(markA) },
      });
      // Taking the min with the ledger remainder, A's stop-loss would close
      // only 0.25, leaving the rest of A's share unattended
      expect(await executor.ledgerShrunkBase(legA, 0.5)).toBe(0.5);
    },
  );

  t(
    '冻结之前的手动平仓只扣一次；平台内手动平仓算、认领回来的交易所代发单不算',
    async () => {
      const SYM = 'BTC-27MAR26-72521-C';
      const a = await seedOrder({
        market: 'option',
        symbol: SYM,
        side: 'buy',
        qty: '0.5',
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'buy',
        qty: 0.5,
        orderId: a,
      });
      // Before freezing: a manual in-platform sell of 0.1
      const manual1 = await seedOrder({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: '0.1',
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: 0.1,
        orderId: manual1,
      });
      const frozen = await remainingOf(a);
      const mark = await markOf('option', SYM, 'order', a);
      expect(frozen).toBeCloseTo(0.4, 12);
      expect(mark).toBeCloseTo(0.1, 12);
      const legA = leg({
        market: 'option',
        symbol: SYM,
        sourceOrderId: a,
        spec: { baseQty: String(frozen), baseManualClosed: String(mark) },
      });
      // Nothing happened after freezing: 0.4, not 0.3
      expect(await executor.ledgerShrunkBase(legA, frozen)).toBeCloseTo(
        0.4,
        12,
      );
      // A claimed exchange-placed order (origin=exchange) doesn't count as a
      // manual close
      const claimed = await seedOrder({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: '0.05',
        origin: 'exchange',
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: 0.05,
        orderId: claimed,
      });
      expect(await executor.ledgerShrunkBase(legA, frozen)).toBeCloseTo(
        0.4,
        12,
      );
      // After freezing, another manual in-platform sell of 0.15: deduct 0.15
      const manual2 = await seedOrder({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: '0.15',
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: 0.15,
        orderId: manual2,
      });
      expect(await executor.ledgerShrunkBase(legA, frozen)).toBeCloseTo(
        0.25,
        12,
      );
    },
  );

  t(
    '随单腿（无 baseQty，基数 = 源单成交量）同样收缩；存量冻结腿（无起点）不收缩',
    async () => {
      const SYM = 'BTC-27MAR26-73521-C';
      const a = await seedOrder({
        market: 'option',
        symbol: SYM,
        side: 'buy',
        qty: '0.5',
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'buy',
        qty: 0.5,
        orderId: a,
      });
      await fill({
        market: 'option',
        symbol: SYM,
        side: 'sell',
        qty: 0.3,
        orderId: null,
      });
      const attached = leg({
        market: 'option',
        symbol: SYM,
        sourceOrderId: a,
        spec: {},
      });
      expect(await executor.ledgerShrunkBase(attached, 0.5)).toBeCloseTo(
        0.2,
        12,
      );
      const legacy = leg({
        market: 'option',
        symbol: SYM,
        sourceOrderId: a,
        spec: { baseQty: '0.5' },
      });
      expect(await executor.ledgerShrunkBase(legacy, 0.5)).toBe(0.5);
    },
  );

  t('台账里没有这单的批次 → 原基数', async () => {
    const SYM = 'BTC-27MAR26-74521-C';
    const a = await seedOrder({
      market: 'option',
      symbol: SYM,
      side: 'buy',
      qty: '0.5',
    });
    expect(await markOf('option', SYM, 'order', a)).toBeUndefined();
    const legA = leg({
      market: 'option',
      symbol: SYM,
      sourceOrderId: a,
      spec: {},
    });
    expect(await executor.ledgerShrunkBase(legA, 0.5)).toBe(0.5);
  });
});

describe('perp: per batch (baseLotId); fills from other clients do not count as active closes', () => {
  t(
    '交易所侧止损触发出的执行单认领前也是他端成交：不收缩；平台内手动平仓收缩',
    async () => {
      const SYM = 'SOL-USDT-PERP';
      const a = await seedOrder({
        market: 'perp',
        symbol: SYM,
        side: 'buy',
        qty: '2',
      });
      const b = await seedOrder({
        market: 'perp',
        symbol: SYM,
        side: 'buy',
        qty: '2',
      });
      await fill({
        market: 'perp',
        symbol: SYM,
        side: 'buy',
        qty: 2,
        orderId: a,
      });
      await fill({
        market: 'perp',
        symbol: SYM,
        side: 'buy',
        qty: 2,
        orderId: b,
      });
      const [lotA] = await lotIdsOf(a);
      if (!lotA) throw new Error('lot A missing');
      const mark = await markOf('perp', SYM, 'lot', lotA);
      expect(mark).toBe(0);
      const legA = leg({
        market: 'perp',
        symbol: SYM,
        sourceOrderId: null,
        spec: { baseQty: '2', baseManualClosed: String(mark), baseLotId: lotA },
      });
      // B's exchange-side stop-loss triggers and the execution order isn't
      // claimed yet: no local order to attach to, booked FIFO on A
      await fill({
        market: 'perp',
        symbol: SYM,
        side: 'sell',
        qty: 2,
        orderId: null,
      });
      // If perps counted it as a manual close, A's platform stop-loss would
      // close nothing and A's share would run naked
      expect(await executor.ledgerShrunkBase(legA, 2)).toBe(2);
      // Manual in-platform close: should shrink
      const manual = await seedOrder({
        market: 'perp',
        symbol: SYM,
        side: 'sell',
        qty: '0.5',
      });
      await fill({
        market: 'perp',
        symbol: SYM,
        side: 'sell',
        qty: 0.5,
        orderId: manual,
      });
      // FIFO: A was fully closed by the previous fill, so this 0.5 is booked
      // on B's lot — A's base still doesn't move
      expect(await executor.ledgerShrunkBase(legA, 2)).toBe(2);
      const [lotB] = await lotIdsOf(b);
      if (!lotB) throw new Error('lot B missing');
      const legB = leg({
        market: 'perp',
        symbol: SYM,
        sourceOrderId: null,
        spec: { baseQty: '2', baseManualClosed: '0', baseLotId: lotB },
      });
      expect(await executor.ledgerShrunkBase(legB, 2)).toBeCloseTo(1.5, 12);
    },
  );

  t('独立跟踪委托（无源单、无批次）不收缩', async () => {
    const trail = leg({
      market: 'perp',
      symbol: 'SOL-USDT-PERP',
      sourceOrderId: null,
      spec: { baseQty: '1' },
    });
    expect(await executor.ledgerShrunkBase(trail, 1)).toBe(1);
  });
});
