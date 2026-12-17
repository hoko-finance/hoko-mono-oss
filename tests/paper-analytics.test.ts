/**
 * `GET /paper/analytics` against a real DB (#1902): the per-epoch reads
 * (paper-venue) wired into the pure analysis (paper-exchange), driven
 * through the same function the route calls (apps/api/src/paper/
 * analytics.ts). The point is isolation: a reset starts a new epoch at the
 * initial balance, the old one stays readable, and neither epoch — nor
 * another user's wallet — leaks into the other's numbers. Skips when the
 * DB is unreachable (REQUIRE_TEST_INFRA=1 makes that red).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  paperEquitySnapshots,
  paperFills,
  paperLedger,
  paperOrders,
  paperPositions,
  paperWallets,
} from '@hoko/db/paper';
import {
  type NewPaperOrder,
  placeOrder,
  recordEquitySnapshot,
  recordFill,
  resetWallet,
  withWalletLock,
} from '@hoko/paper-venue';
import { inArray, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-analytics',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '模拟交易资金分析（按轮隔离）',
});

const USERS = [
  '00000000-0000-4000-8000-000000190201',
  '00000000-0000-4000-8000-000000190202',
] as const;
const [U, OTHER] = USERS;
const SYMBOL = 'TEST1902-USDT-PERP';
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 1);

type Lib = {
  analytics: typeof import('../apps/api/src/paper/analytics');
  db: typeof import('../apps/api/src/lib/db');
};
let lib: Lib;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  const wallets = await db
    .select({ id: paperWallets.id })
    .from(paperWallets)
    .where(inArray(paperWallets.userId, [...USERS]));
  const ids = wallets.map((w) => w.id);
  if (ids.length > 0) {
    await db.delete(paperLedger).where(inArray(paperLedger.walletId, ids));
    await db
      .delete(paperEquitySnapshots)
      .where(inArray(paperEquitySnapshots.walletId, ids));
    await db.delete(paperFills).where(inArray(paperFills.walletId, ids));
    await db
      .delete(paperPositions)
      .where(inArray(paperPositions.walletId, ids));
    await db.delete(paperOrders).where(inArray(paperOrders.walletId, ids));
    await db.delete(paperWallets).where(inArray(paperWallets.id, ids));
  }
  await db.execute(sql`delete from hoko.users where id in ${[...USERS]}`);
}

function order(over: Partial<NewPaperOrder>): NewPaperOrder {
  return {
    source: 'okx',
    symbol: SYMBOL,
    clientOrderId: `t1902-${crypto.randomUUID()}`,
    kind: 'regular',
    side: 'buy',
    orderType: 'market',
    quantity: 1,
    leverage: 10,
    marginMode: 'cross',
    status: 'open',
    ...over,
  };
}

/** Places a market order and books one fill of it at `price`. */
async function trade(
  userId: string,
  side: 'buy' | 'sell',
  qty: number,
  price: number,
  fee: number,
  ts: number,
) {
  await withWalletLock(
    conn(),
    userId,
    async (tx, wallet) => {
      const placed = await placeOrder(
        tx,
        wallet,
        order({ side, quantity: qty }),
      );
      if (!placed.ok) throw new Error('placement failed');
      await recordFill(tx, wallet, {
        id: `t1902:${placed.order.id}`,
        orderId: placed.order.id,
        price,
        qty,
        fee,
        liquidity: 'taker',
        refMid: price,
        ts,
      });
    },
    { now: ts },
  );
}

describe.skipIf(!DB_UP)('paper analytics per epoch (#1902)', () => {
  beforeAll(async () => {
    lib = {
      analytics: await import('../apps/api/src/paper/analytics'),
      db: await import('../apps/api/src/lib/db'),
    };
    await cleanup();
    await conn().execute(
      testUsersInsert(
        ...USERS.map((id, i) => ({ id, privyDid: `test:paper-1902-${i}` })),
      ),
    );
    // Epoch 1: one round trip (+10 − 0.1 − 0.11), one position left open
    // for the reset to void, an hourly snapshot
    await trade(U, 'buy', 1, 100, 0.1, T0 + H);
    await trade(U, 'sell', 1, 110, 0.11, T0 + 2 * H);
    // In the lock's own transaction: the snapshot's FK takes a share lock
    // on the wallet row, which a second connection would wait on forever
    await withWalletLock(conn(), U, (tx, w) =>
      recordEquitySnapshot(tx, w, {
        ts: T0 + 3 * H,
        balance: 10_009.79,
        equity: 10_009.79,
        unrealizedPnl: 0,
      }),
    );
    await trade(U, 'buy', 2, 100, 0.2, T0 + 4 * H);
    await resetWallet(conn(), U, T0 + 5 * H);
    // Epoch 2: one fill, position still open
    await trade(U, 'buy', 3, 50, 0.3, T0 + 6 * H);
    // Another user's wallet, same instrument, same epoch numbers
    await trade(OTHER, 'buy', 5, 100, 1, T0 + H);
    await trade(OTHER, 'sell', 5, 80, 1, T0 + 2 * H);
  });
  afterAll(cleanup);

  const run = (userId: string, epoch?: number) =>
    lib.analytics.paperEpochAnalytics(lib.db.db, userId, {
      ...(epoch === undefined ? {} : { epoch }),
      liveEquity: async () => 9_999.7,
      now: T0 + 7 * H,
    });

  test('epochs: the reset ends epoch 1 where epoch 2 starts', async () => {
    const r = await run(U);
    expect(r?.epochs).toEqual([
      {
        epoch: 1,
        startedAt: expect.any(Number),
        endedAt: T0 + 5 * H,
        startEquity: 10_000,
        // ledger balance the reset left: 10000 + 10 − 0.1 − 0.11 − 0.2
        endEquity: 10_009.59,
        current: false,
      },
      {
        epoch: 2,
        startedAt: T0 + 5 * H,
        endedAt: null,
        startEquity: 10_000,
        endEquity: 9_999.7,
        current: true,
      },
    ]);
  });

  test('default = current epoch: starts at 10,000, sees only its own fill', async () => {
    const a = (await run(U))?.analytics;
    expect(a?.epoch).toBe(2);
    expect(a?.curve.map((p) => [p.ts, p.equity, p.kind])).toEqual([
      [T0 + 5 * H, 10_000, 'start'],
      [T0 + 6 * H, 9_999.7, 'fill'],
      [T0 + 7 * H, 9_999.7, 'current'],
    ]);
    expect(a?.costs.fees).toBe(0.3);
    expect(a?.trades.count).toBe(0);
    expect(a?.openPositions).toBe(1);
    expect(a?.resetClosed).toEqual([]);
  });

  test('the old epoch stays readable, with the reset-voided position apart', async () => {
    const a = (await run(U, 1))?.analytics;
    expect(a?.tradeList.map((t) => t.netPnl)).toEqual([9.79]);
    expect(a?.trades.winRatePct).toBe(100);
    expect(a?.resetClosed.map((p) => [p.peakQty, p.closedAt])).toEqual([
      [2, T0 + 5 * H],
    ]);
    expect(a?.costs.fees).toBe(0.41);
    // No live point on a past epoch; the snapshot is in, epoch 2's fill not
    expect(a?.curve.map((p) => p.kind)).toEqual([
      'start',
      'fill',
      'fill',
      'snapshot',
      'fill',
    ]);
    expect(a?.endEquity).toBe(10_009.59);
  });

  test("another user's wallet never leaks in", async () => {
    const mine = (await run(U, 1))?.analytics;
    expect(mine?.tradeList).toHaveLength(1);
    const theirs = (await run(OTHER))?.analytics;
    // 5 × (80 − 100) − 2 fees
    expect(theirs?.tradeList.map((t) => t.netPnl)).toEqual([-102]);
    expect(theirs?.epoch).toBe(1);
  });

  test('an epoch the wallet never had is null (the route answers 404)', async () => {
    expect(await run(U, 3)).toBeNull();
  });
});
