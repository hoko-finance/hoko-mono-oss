/**
 * Real-DB cases for the paper venue's storage layer (#1897); the whole
 * group skips when the DB is unreachable (REQUIRE_TEST_INFRA=1 makes that
 * red instead).
 *
 * Pinned here — each is a property the matcher and the paper client rely
 * on without re-checking:
 * 1. **Placements serialize under the wallet lock**: two orders whose
 *    margin check each fits alone but not together — exactly one lands.
 *    Without the lock both would read the full balance and both pass.
 * 2. **A fill id books once**: the second write of the same fill changes
 *    nothing (position, ledger, order all untouched).
 * 3. **A ledger key books once**, and the SQL balance equals
 *    `epochBalance` over the same entries.
 * 4. **Reset**: live orders canceled, positions closed without PnL, epoch
 *    +1, balance back to the initial 10,000.
 * 5. **Instance identity**: single row, a mismatch throws. Run inside a
 *    rolled-back transaction — stamping the shared dev database would
 *    change what every other process on it reads.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  instanceIdentity,
  paperFills,
  paperLedger,
  paperLiquidityConsumption,
  paperMarketCursors,
  paperOrders,
  paperPositions,
  paperWallets,
} from '@hoko/db/paper';
import {
  epochBalance,
  ledgerEntry,
  orderMarginReserve,
  PAPER_INITIAL_BALANCE,
  PAPER_INITIAL_COIN_BALANCES,
} from '@hoko/paper-exchange';
import {
  advanceMarketCursor,
  appendLedger,
  assertInstanceKind,
  ensureWallet,
  InstanceKindMismatchError,
  lockLiquidity,
  type NewPaperOrder,
  placeOrder,
  readBalance,
  readBalances,
  readFills,
  readInstanceKind,
  readLedger,
  readMarketCursor,
  readOpenOrders,
  readOpenPositions,
  recordFill,
  resetWallet,
  saveLiquidity,
  stampInstanceKind,
  withWalletLock,
} from '@hoko/paper-venue';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-venue-store',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '模拟盘存储层（钱包锁 / 幂等 / 重置 / 实例身份）的真库用例',
});

/** Id range owned by this file: ...-00000018970x */
const USERS = [
  '00000000-0000-4000-8000-000000189701',
  '00000000-0000-4000-8000-000000189702',
  '00000000-0000-4000-8000-000000189703',
  '00000000-0000-4000-8000-000000189704',
  '00000000-0000-4000-8000-000000189705',
] as const;
const [U_LOCK, U_FILL, U_LEDGER, U_RESET, U_COINS] = USERS;
/** Instrument owned by this file (cursor / liquidity rows are global) */
const SYMBOL = 'TEST1897-USDT-PERP';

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
    // Children first: ledger → fills → positions / orders → wallet
    await db.delete(paperLedger).where(inArray(paperLedger.walletId, ids));
    await db.delete(paperFills).where(inArray(paperFills.walletId, ids));
    await db
      .delete(paperPositions)
      .where(inArray(paperPositions.walletId, ids));
    await db.delete(paperOrders).where(inArray(paperOrders.walletId, ids));
    await db.delete(paperWallets).where(inArray(paperWallets.id, ids));
  }
  await db
    .delete(paperMarketCursors)
    .where(eq(paperMarketCursors.symbol, SYMBOL));
  await db
    .delete(paperLiquidityConsumption)
    .where(eq(paperLiquidityConsumption.symbol, SYMBOL));
  await db.execute(sql`delete from hoko.users where id in ${[...USERS]}`);
}

function order(over: Partial<NewPaperOrder> = {}): NewPaperOrder {
  return {
    source: 'okx',
    symbol: SYMBOL,
    clientOrderId: `t1897-${crypto.randomUUID()}`,
    kind: 'regular',
    side: 'buy',
    orderType: 'limit',
    timeInForce: 'gtc',
    price: 100,
    quantity: 1,
    leverage: 10,
    marginMode: 'cross',
    status: 'open',
    ...over,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!DB_UP)('paper venue store (#1897)', () => {
  beforeAll(async () => {
    await cleanup();
    await conn().execute(
      testUsersInsert(
        ...USERS.map((id, i) => ({ id, privyDid: `test:paper-1897-${i}` })),
      ),
    );
  });
  afterAll(cleanup);

  test('a new wallet opens epoch 1 with the initial balance, created once under concurrent first use', async () => {
    const [a, b] = await Promise.all([
      ensureWallet(conn(), U_LOCK),
      ensureWallet(conn(), U_LOCK),
    ]);
    expect(a.id).toBe(b.id);
    expect(a.epoch).toBe(1);
    expect(await readBalance(conn(), a.id, 1)).toBe(PAPER_INITIAL_BALANCE);
    // One opening credit per currency (USDT + the coins, epic #1997), each
    // booked once despite the concurrent first use
    const opening = await readLedger(conn(), a.id, 1);
    expect(opening.map((e) => [e.currency, e.amount]).sort()).toEqual([
      ['BTC', PAPER_INITIAL_COIN_BALANCES.BTC],
      ['ETH', PAPER_INITIAL_COIN_BALANCES.ETH],
      ['USDT', PAPER_INITIAL_BALANCE],
    ]);
    expect(await readBalances(conn(), a.id, 1)).toEqual({
      USDT: PAPER_INITIAL_BALANCE,
      ...PAPER_INITIAL_COIN_BALANCES,
    });
  });

  test('a wallet from before coin balances gets them in its current epoch, once (epic #1997)', async () => {
    const w = await ensureWallet(conn(), U_COINS);
    // What a pre-#1997 wallet looks like: only the USDT opening credit
    await conn()
      .delete(paperLedger)
      .where(
        and(eq(paperLedger.walletId, w.id), ne(paperLedger.currency, 'USDT')),
      );
    expect(await readBalance(conn(), w.id, w.epoch, 'BTC')).toBe(0);

    // Any wallet touch (a read or a locked write) books the missing coins
    await Promise.all([
      ensureWallet(conn(), U_COINS),
      withWalletLock(conn(), U_COINS, async () => undefined),
    ]);
    await ensureWallet(conn(), U_COINS);
    expect(await readBalances(conn(), w.id, w.epoch)).toEqual({
      USDT: PAPER_INITIAL_BALANCE,
      ...PAPER_INITIAL_COIN_BALANCES,
    });
    expect(await readLedger(conn(), w.id, w.epoch)).toHaveLength(3);

    // A reset credits the wallet's own stored amounts, not today's constants
    await conn()
      .update(paperWallets)
      .set({ initialBtc: '2.5' })
      .where(eq(paperWallets.id, w.id));
    const r = await resetWallet(conn(), U_COINS);
    expect(await readBalances(conn(), w.id, r.wallet.epoch)).toEqual({
      USDT: PAPER_INITIAL_BALANCE,
      BTC: 2.5,
      ETH: PAPER_INITIAL_COIN_BALANCES.ETH,
    });
    expect(r.wallet.initialCoins).toEqual({
      BTC: 2.5,
      ETH: PAPER_INITIAL_COIN_BALANCES.ETH,
    });
  });

  test('two concurrent placements serialize under the wallet lock: each fits alone, only one fits together', async () => {
    // 600 × 100 = 60,000 notional at 10x → ~6,030 reserved (margin + taker
    // fee): the 10,000 wallet holds exactly one
    const qty = 600;
    const price = 100;
    const events: string[] = [];
    const attempt = (tag: string) =>
      withWalletLock(conn(), U_LOCK, async (tx, wallet) => {
        events.push(`${tag}:in`);
        const balance = await readBalance(tx, wallet.id, wallet.epoch);
        const reserved = (await readOpenOrders(tx, wallet)).reduce(
          (s, o) =>
            s + orderMarginReserve(o.quantity ?? 0, o.price ?? 0, o.leverage),
          0,
        );
        const need = orderMarginReserve(qty, price, 10);
        // Hold the lock long enough that, without it, the other attempt
        // would certainly read the same (empty) reservations
        await sleep(150);
        if (balance - reserved < need) {
          events.push(`${tag}:out`);
          return 'rejected' as const;
        }
        const r = await placeOrder(tx, wallet, order({ quantity: qty, price }));
        events.push(`${tag}:out`);
        return r.ok ? ('placed' as const) : ('duplicate' as const);
      });
    const results = await Promise.all([attempt('A'), attempt('B')]);
    expect(results.sort()).toEqual(['placed', 'rejected']);
    // No interleaving: one critical section ends before the other starts
    expect(events[0]?.slice(0, 1)).toBe(events[1]?.slice(0, 1));
    expect(events[2]?.slice(0, 1)).toBe(events[3]?.slice(0, 1));
  });

  test('a repeated clientOrderId is reported, not duplicated', async () => {
    const o = order();
    const first = await withWalletLock(conn(), U_LOCK, (tx, w) =>
      placeOrder(tx, w, o),
    );
    const second = await withWalletLock(conn(), U_LOCK, (tx, w) =>
      placeOrder(tx, w, o),
    );
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, reason: 'duplicate_client_order_id' });
  });

  test('a fill id books once: position, ledger and order are untouched by the replay', async () => {
    const placed = await withWalletLock(conn(), U_FILL, (tx, w) =>
      placeOrder(tx, w, order({ quantity: 2 })),
    );
    if (!placed.ok) throw new Error('place failed');
    const fill = {
      id: `t1897-fill-${crypto.randomUUID()}`,
      orderId: placed.order.id,
      price: 100,
      qty: 1,
      fee: 0.05,
      liquidity: 'taker' as const,
      refMid: 99.95,
      ts: Date.now(),
    };
    const first = await withWalletLock(conn(), U_FILL, (tx, w) =>
      recordFill(tx, w, fill),
    );
    const again = await withWalletLock(conn(), U_FILL, (tx, w) =>
      recordFill(tx, w, fill),
    );
    expect(first.applied).toBe(true);
    expect(again).toEqual({ applied: false });

    const wallet = await ensureWallet(conn(), U_FILL);
    const positions = await readOpenPositions(conn(), wallet.id);
    expect(positions).toHaveLength(1);
    expect(positions[0]?.position).toMatchObject({
      side: 'long',
      qty: 1,
      entryPrice: 100,
    });
    expect(await readFills(conn(), wallet.id, wallet.epoch)).toHaveLength(1);
    expect(await readBalance(conn(), wallet.id, wallet.epoch)).toBe(
      PAPER_INITIAL_BALANCE - 0.05,
    );
    const [o] = await readOpenOrders(conn(), wallet);
    expect(o).toMatchObject({
      status: 'partiallyFilled',
      filledQuantity: 1,
      avgFillPrice: 100,
      fee: 0.05,
    });

    // Closing fill: realized PnL lands in the ledger, the row closes
    const close = await withWalletLock(conn(), U_FILL, async (tx, w) => {
      const p = await placeOrder(
        tx,
        w,
        order({
          side: 'sell',
          orderType: 'market',
          price: null,
          timeInForce: null,
        }),
      );
      if (!p.ok) throw new Error('place failed');
      return recordFill(tx, w, {
        id: `t1897-fill-${crypto.randomUUID()}`,
        orderId: p.order.id,
        price: 110,
        qty: 1,
        fee: 0.055,
        liquidity: 'taker',
        ts: Date.now(),
      });
    });
    expect(close.applied && close.realizedPnl).toBe(10);
    expect(close.applied && close.position).toBeNull();
    expect(await readOpenPositions(conn(), wallet.id)).toHaveLength(0);
    expect(await readBalance(conn(), wallet.id, wallet.epoch)).toBe(
      PAPER_INITIAL_BALANCE - 0.05 + 10 - 0.055,
    );
  });

  test('a ledger key books once, and the SQL balance equals epochBalance', async () => {
    const wallet = await ensureWallet(conn(), U_LEDGER);
    const entry = ledgerEntry({
      epoch: wallet.epoch,
      type: 'funding',
      amount: -1.25,
      ref: 'funding:pos-x:1700000000000',
      instrument: `okx:${SYMBOL}`,
      ts: Date.now(),
    });
    const results = await Promise.all([
      withWalletLock(conn(), U_LEDGER, (tx, w) => appendLedger(tx, w, entry)),
      withWalletLock(conn(), U_LEDGER, (tx, w) => appendLedger(tx, w, entry)),
    ]);
    expect(results.sort()).toEqual([false, true]);
    const entries = (await readLedger(conn(), wallet.id, wallet.epoch)).filter(
      (e) => e.currency === 'USDT',
    );
    expect(entries).toHaveLength(2);
    const sqlBalance = await readBalance(conn(), wallet.id, wallet.epoch);
    expect(sqlBalance).toBe(PAPER_INITIAL_BALANCE - 1.25);
    expect(sqlBalance).toBe(epochBalance(entries, wallet.epoch));

    // An entry for another epoch is a caller bug, refused
    const stale = ledgerEntry({
      ...entry,
      epoch: wallet.epoch + 1,
      amount: 1,
      ref: 'x',
      ts: 1,
    });
    await expect(
      withWalletLock(conn(), U_LEDGER, (tx, w) => appendLedger(tx, w, stale)),
    ).rejects.toThrow(/epoch/);
  });

  test('reset cancels live orders, closes positions without PnL, bumps the epoch and restores 10,000', async () => {
    const opened = await withWalletLock(conn(), U_RESET, async (tx, w) => {
      const entry = await placeOrder(tx, w, order({ quantity: 1 }));
      const resting = await placeOrder(tx, w, order({ price: 90 }));
      if (!entry.ok || !resting.ok) throw new Error('place failed');
      await recordFill(tx, w, {
        id: `t1897-fill-${crypto.randomUUID()}`,
        orderId: entry.order.id,
        price: 100,
        qty: 1,
        fee: 0.05,
        liquidity: 'taker',
        ts: Date.now(),
      });
      return w;
    });
    expect(await readBalance(conn(), opened.id, 1)).toBe(
      PAPER_INITIAL_BALANCE - 0.05,
    );

    const r = await resetWallet(conn(), U_RESET);
    expect(r.wallet.epoch).toBe(opened.epoch + 1);
    expect(r.wallet.resetAt).not.toBeNull();
    expect(r.canceledOrders).toBe(1);
    expect(r.closedPositions).toBe(1);
    expect(await readBalance(conn(), r.wallet.id, r.wallet.epoch)).toBe(
      PAPER_INITIAL_BALANCE,
    );
    expect(await readOpenOrders(conn(), r.wallet)).toHaveLength(0);
    expect(await readOpenPositions(conn(), r.wallet.id)).toHaveLength(0);
    // The old epoch's history stays as it was — no realized PnL was booked
    const old = await readLedger(conn(), r.wallet.id, opened.epoch);
    expect(
      old
        .filter((e) => e.currency === 'USDT')
        .map((e) => e.type)
        .sort(),
    ).toEqual(['fee', 'reset']);
    // The new epoch opens every currency again
    expect(await readBalances(conn(), r.wallet.id, r.wallet.epoch)).toEqual({
      USDT: PAPER_INITIAL_BALANCE,
      ...PAPER_INITIAL_COIN_BALANCES,
    });
    const [closed] = await conn()
      .select()
      .from(paperPositions)
      .where(
        and(
          eq(paperPositions.walletId, r.wallet.id),
          eq(paperPositions.closeReason, 'reset'),
        ),
      );
    expect(closed?.realizedPnl).toBe('0');
  });

  test('liquidity consumption round-trips inside the lock; the market cursor only moves forward', async () => {
    const now = Date.now();
    await withWalletLock(conn(), U_LOCK, async (tx) => {
      expect(await lockLiquidity(tx, 'okx', SYMBOL, now)).toEqual([]);
      await saveLiquidity(
        tx,
        'okx',
        SYMBOL,
        [
          { book: 'asks', price: 100, size: 2, ts: now },
          { book: 'asks', price: 101, size: 1, ts: now - 60_000 },
        ],
        now,
      );
    });
    await withWalletLock(conn(), U_LOCK, async (tx) => {
      // The stale level is pruned on write
      expect(await lockLiquidity(tx, 'okx', SYMBOL, now)).toEqual([
        { book: 'asks', price: 100, size: 2, ts: now },
      ]);
    });

    await advanceMarketCursor(conn(), 'okx', SYMBOL, 2_000);
    await advanceMarketCursor(conn(), 'okx', SYMBOL, 1_000);
    expect(await readMarketCursor(conn(), 'okx', SYMBOL)).toBe(2_000);
  });

  test('instance identity: absent reads live, stamping is single-row, a mismatch throws (rolled back)', async () => {
    const rollback = new Error('rollback');
    await expect(
      conn().transaction(async (tx) => {
        // Start from no stamp inside this transaction, whatever the dev
        // database carries
        await tx.delete(instanceIdentity);
        expect(await readInstanceKind(tx)).toEqual({
          kind: 'live',
          stamped: false,
        });
        await expect(assertInstanceKind(tx, 'paper')).rejects.toBeInstanceOf(
          InstanceKindMismatchError,
        );

        await stampInstanceKind(tx, 'paper');
        await stampInstanceKind(tx, 'paper'); // idempotent
        expect(await readInstanceKind(tx)).toEqual({
          kind: 'paper',
          stamped: true,
        });
        await expect(stampInstanceKind(tx, 'live')).rejects.toBeInstanceOf(
          InstanceKindMismatchError,
        );
        await expect(assertInstanceKind(tx, 'live')).rejects.toThrow(
          /mismatch/,
        );
        // The schema itself refuses a second row: savepoint so the error
        // does not poison the outer transaction
        await expect(
          tx.transaction((sp) =>
            sp
              .insert(instanceIdentity)
              .values({ singleton: false, kind: 'live' }),
          ),
        ).rejects.toThrow();
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
