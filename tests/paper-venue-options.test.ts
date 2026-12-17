/**
 * Real-DB cases for paper options (epic #1997, #2000): buyer-only,
 * coin-margined, through PaperTradingClient exactly as api / engine get it
 * (`getAdapter('okx').createPrivateClient(paperCredentials(...))` after
 * `installPaperAdapters`), on a stub public market. The DB group skips when
 * the DB is unreachable (REQUIRE_TEST_INFRA=1 makes that red instead).
 *
 * Pinned here:
 * 1. A buy pays premium + fee out of the **BTC** balance; USDT and the
 *    perp account are untouched.
 * 2. Sells only close: no position / more than free → refused;
 *    reduce-only clips; a full close books realized PnL and closes the row.
 * 3. A resting buy reserves premium + taker fee; a second buy past what is
 *    left is refused; max-available reports the coin amount.
 * 4. Beyond visible depth a market order is refused (thin option books).
 * 5. Type-less / perp reads never show option rows; Bitget trades none.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  paperFills,
  paperLedger,
  paperLiquidityConsumption,
  paperOrders,
  paperPositions,
  paperWallets,
} from '@hoko/db/paper';
import {
  getAdapter,
  InvalidOrderError,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import {
  PAPER_INITIAL_BALANCE,
  PAPER_INITIAL_COIN_BALANCES,
  paperOptionFee,
} from '@hoko/paper-exchange';
import {
  ensureWallet,
  type InstalledPaperVenue,
  installPaperAdapters,
  memoryPaperBus,
  memoryPaperKv,
  PaperGuardError,
  paperCapabilitiesOf,
  paperCredentials,
  readBalance,
  readBalances,
} from '@hoko/paper-venue';
import { inArray, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { stubPublicClient } from './helpers/paper-stub';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-venue-options',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '模拟盘期权（只做买方、币本位）的真库用例',
});

/** Id range owned by this file: ...-00000020000x */
const USERS = [
  '00000000-0000-4000-8000-000000200001',
  '00000000-0000-4000-8000-000000200002',
  '00000000-0000-4000-8000-000000200003',
  '00000000-0000-4000-8000-000000200004',
  '00000000-0000-4000-8000-000000200005',
] as const;
const [U_BUY, U_SELL, U_RESERVE, U_DEPTH, U_DERIBIT] = USERS;
const PERP = 'TEST2000-USDT-PERP';
/** Option symbols owned by this file (liquidity rows are global) */
const OPT = 'BTC-29JAN27-52000-C';
const OPT_THIN = 'BTC-29JAN27-90000-C';
const optRef = (symbol = OPT) => ({
  exchange: 'okx' as const,
  marketType: 'option' as const,
  symbol,
});

const okxStub = stubPublicClient('okx', PERP);
const bitgetStub = stubPublicClient('bitget', PERP);
const deribitStub = stubPublicClient('deribit', PERP);

let clock = Date.UTC(2026, 11, 5, 0, 0, 0);
const now = () => clock;
const tick = () => {
  clock += 60_000;
};

let venue: InstalledPaperVenue | undefined;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

function client(userId: string): PrivateTradingClient {
  return getAdapter('okx').createPrivateClient(paperCredentials('okx', userId));
}

function book() {
  okxStub.setOption(
    OPT,
    {
      bids: [
        ['0.0490', '5'],
        ['0.0480', '5'],
      ],
      asks: [
        ['0.0500', '1'],
        ['0.0510', '5'],
      ],
    },
    '0.0495',
  );
  okxStub.setOption(
    OPT_THIN,
    { bids: [['0.0010', '0.5']], asks: [['0.0015', '0.3']] },
    '0.0012',
  );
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
    await db.delete(paperFills).where(inArray(paperFills.walletId, ids));
    await db
      .delete(paperPositions)
      .where(inArray(paperPositions.walletId, ids));
    await db.delete(paperOrders).where(inArray(paperOrders.walletId, ids));
    await db.delete(paperWallets).where(inArray(paperWallets.id, ids));
  }
  await db
    .delete(paperLiquidityConsumption)
    .where(inArray(paperLiquidityConsumption.symbol, [OPT, OPT_THIN]));
  await db.execute(sql`delete from hoko.users where id in ${[...USERS]}`);
}

async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof InvalidOrderError) return e.reason;
    if (e instanceof Error) return e.name;
    return String(e);
  }
  return 'resolved';
}

const cloid = () => `t2000-${crypto.randomUUID().slice(0, 12)}`;

async function btc(userId: string): Promise<number> {
  const w = await ensureWallet(conn(), userId, clock);
  return readBalance(conn(), w.id, w.epoch, 'BTC');
}

describe.skipIf(!DB_UP)('paper options (#2000)', () => {
  beforeAll(async () => {
    await cleanup();
    await conn().execute(
      testUsersInsert(
        ...USERS.map((id, i) => ({ id, privyDid: `test:paper-2000-${i}` })),
      ),
    );
    venue = installPaperAdapters({
      db: conn(),
      bus: memoryPaperBus(),
      kv: memoryPaperKv(),
      now,
      publicClients: {
        okx: okxStub.client,
        bitget: bitgetStub.client,
        deribit: deribitStub.client,
      },
    });
    okxStub.setIndex('BTC', '50000');
    deribitStub.setIndex('BTC', '50000');
  });
  afterAll(async () => {
    venue?.uninstall();
    await cleanup();
  });

  test('a market buy pays premium + fee in BTC; USDT and perps are untouched', async () => {
    tick();
    book();
    const c = client(U_BUY);
    const order = await c.placeOrder({
      ref: optRef(),
      side: 'buy',
      type: 'market',
      quantity: '2',
      clientOrderId: cloid(),
    });
    expect(order.status).toBe('filled');
    expect(order.ref.marketType).toBe('option');
    // 1 @ 0.05 + 1 @ 0.051, taker fee per fill
    const premium = 0.05 + 0.051;
    const fee =
      paperOptionFee({ qty: 1, price: 0.05, liquidity: 'taker' }) +
      paperOptionFee({ qty: 1, price: 0.051, liquidity: 'taker' });
    expect(await btc(U_BUY)).toBeCloseTo(
      PAPER_INITIAL_COIN_BALANCES.BTC - premium - fee,
      10,
    );
    const w = await ensureWallet(conn(), U_BUY, clock);
    expect(await readBalances(conn(), w.id, w.epoch)).toMatchObject({
      USDT: PAPER_INITIAL_BALANCE,
      ETH: PAPER_INITIAL_COIN_BALANCES.ETH,
    });

    const [pos] = await c.getPositions('option');
    expect([pos?.side, pos?.quantity, pos?.contracts, pos?.markPrice]).toEqual([
      'long',
      '2',
      '200',
      '0.0495',
    ]);
    expect(Number(pos?.entryPrice)).toBeCloseTo(0.0505, 12);
    // (0.0495 − 0.0505) × 2 BTC, valued at the 50,000 index
    expect(Number(pos?.unrealizedPnl)).toBeCloseTo(-0.002, 10);
    expect(Number(pos?.unrealizedPnlUsd)).toBeCloseTo(-100, 6);
    expect(await c.getPositions('perp')).toEqual([]);
    expect(await c.getPositions()).toEqual([]);

    const fills = await c.getFills({ since: 0, type: 'option' });
    expect(fills.map((f) => [f.price, f.quantity, f.feeCurrency])).toEqual([
      ['0.05', '1', 'BTC'],
      ['0.051', '1', 'BTC'],
    ]);
    expect(await c.getFills({ since: 0 })).toEqual([]);
    expect(await c.getFills({ since: 0, type: 'perp' })).toEqual([]);

    // The perp account sees the full USDT wallet, as before
    const [usdt] = await c.getBalances();
    expect(Number(usdt?.available)).toBe(PAPER_INITIAL_BALANCE);
  });

  test('sells only close: refused without a position or beyond it, reduce-only clips, a full close realizes', async () => {
    tick();
    book();
    const c = client(U_SELL);
    expect(
      await rejection(
        c.placeOrder({
          ref: optRef(),
          side: 'sell',
          type: 'market',
          quantity: '1',
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('REDUCE_ONLY_CONFLICT');

    await c.placeOrder({
      ref: optRef(),
      side: 'buy',
      type: 'limit',
      price: '0.0500',
      timeInForce: 'ioc',
      quantity: '1',
      clientOrderId: cloid(),
    });
    tick();
    // A sell for more than is held is refused, not turned into a short…
    expect(
      await rejection(
        c.placeOrder({
          ref: optRef(),
          side: 'sell',
          type: 'market',
          quantity: '1.5',
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('REDUCE_ONLY_CONFLICT');
    // …a resting sell claims part of the position…
    const resting = await c.placeOrder({
      ref: optRef(),
      side: 'sell',
      type: 'limit',
      price: '0.0700',
      quantity: '0.4',
      clientOrderId: cloid(),
    });
    expect(resting.status).toBe('open');
    // …so a reduce-only close of "everything" clips to the free 0.6
    const close = await c.placeOrder({
      ref: optRef(),
      side: 'sell',
      type: 'market',
      quantity: '1',
      reduceOnly: true,
      clientOrderId: cloid(),
    });
    expect([close.status, close.quantity]).toEqual(['filled', '0.6']);
    await c.cancelOrder(optRef(), { orderId: resting.orderId });
    tick();
    const last = await c.placeOrder({
      ref: optRef(),
      side: 'sell',
      type: 'market',
      quantity: '0.4',
      clientOrderId: cloid(),
    });
    expect(last.status).toBe('filled');
    expect(await c.getPositions('option')).toEqual([]);

    // Cash: −0.05 − fee, +0.6 × 0.049 − fee, +0.4 × 0.049 − fee
    const fees =
      paperOptionFee({ qty: 1, price: 0.05, liquidity: 'taker' }) +
      paperOptionFee({ qty: 0.6, price: 0.049, liquidity: 'taker' }) +
      paperOptionFee({ qty: 0.4, price: 0.049, liquidity: 'taker' });
    expect(await btc(U_SELL)).toBeCloseTo(
      PAPER_INITIAL_COIN_BALANCES.BTC - 0.05 + 0.049 - fees,
      10,
    );
    const sells = (await c.getFills({ since: 0, type: 'option' })).filter(
      (f) => f.side === 'sell',
    );
    expect(sells.map((f) => f.realizedPnl)).toEqual(['-0.0006', '-0.0004']);
    expect(sells.every((f) => f.realizedPnlCurrency === 'BTC')).toBe(true);
  });

  test('a resting buy reserves premium + taker fee; a second buy past the rest is refused', async () => {
    tick();
    book();
    const c = client(U_RESERVE);
    // 190 BTC of a 0.05 call would be 9.5 BTC premium: rests (bid side)
    const big = await c.placeOrder({
      ref: optRef(),
      side: 'buy',
      type: 'limit',
      price: '0.0450',
      quantity: '200',
      clientOrderId: cloid(),
    });
    expect(big.status).toBe('open');
    const reserve =
      200 * 0.045 +
      paperOptionFee({
        qty: 200,
        price: 0.045,
        liquidity: 'taker',
      });
    const max = await c.getMaxAvailable?.(optRef());
    expect(Number(max?.buy)).toBeCloseTo(
      PAPER_INITIAL_COIN_BALANCES.BTC - reserve,
      10,
    );
    expect(Number(max?.sell)).toBe(0);
    // What is left (~0.94 BTC) does not pay for another 20 BTC at 0.05
    expect(
      await rejection(
        c.placeOrder({
          ref: optRef(),
          side: 'buy',
          type: 'limit',
          price: '0.0450',
          quantity: '30',
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('INSUFFICIENT_BALANCE');
    expect((await c.getOpenOrders('option')).map((o) => o.orderId)).toEqual([
      big.orderId,
    ]);
    expect(await c.getOpenOrders()).toEqual([]);
    expect(await c.getOpenOrders('perp')).toEqual([]);

    // Amend to cross the ask: the marketable part fills now, rest stays
    tick();
    await c.amendOrder({
      ref: optRef(),
      orderId: big.orderId,
      newPrice: '0.0500',
      newQuantity: '150',
    });
    const amended = await c.getOrder(optRef(), { orderId: big.orderId });
    expect([amended.price, amended.filledQuantity, amended.status]).toEqual([
      '0.05',
      '1',
      'partiallyFilled',
    ]);
    await c.cancelOrder(optRef(), { orderId: big.orderId });
    expect(await c.getOpenOrders('option')).toEqual([]);
  });

  test('thin books: a market order beyond visible depth is refused; Bitget and attached TP/SL are refused', async () => {
    tick();
    book();
    const c = client(U_DEPTH);
    expect(
      await rejection(
        c.placeOrder({
          ref: optRef(OPT_THIN),
          side: 'buy',
          type: 'market',
          quantity: '1',
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('MAX_SIZE_EXCEEDED');
    expect(await btc(U_DEPTH)).toBe(PAPER_INITIAL_COIN_BALANCES.BTC);

    expect(
      await rejection(
        c.placeOrder({
          ref: optRef(),
          side: 'buy',
          type: 'market',
          quantity: '1',
          clientOrderId: cloid(),
          attached: {
            takeProfit: { triggerPrice: '0.08', source: 'mark' },
          },
        } as Parameters<PrivateTradingClient['placeOrder']>[0]),
      ),
    ).toBe('UNKNOWN');

    const bitget = getAdapter('bitget').createPrivateClient(
      paperCredentials('bitget', U_DEPTH),
    );
    expect(
      await rejection(
        bitget.placeOrder({
          ref: { ...optRef(), exchange: 'bitget' },
          side: 'buy',
          type: 'market',
          quantity: '1',
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('INSTRUMENT_NOT_FOUND');
    expect(await bitget.getPositions('option')).toEqual([]);
    expect((await bitget.getTradingEligibility?.('option'))?.eligible).toBe(
      false,
    );
    expect((await c.getTradingEligibility?.('option'))?.eligible).toBe(true);
  });

  test('Deribit (#2002): options on the same BTC balance, no perps, coin rows only', async () => {
    tick();
    book();
    // Deribit's own listing: lot / min 0.1, multiplier 1 (its adapter's map)
    deribitStub.setOption(
      OPT,
      { bids: [['0.0490', '5']], asks: [['0.0500', '5']] },
      '0.0495',
      { lotSize: '0.1', minTradeSize: '0.1', contractMultiplier: '1' },
    );
    const deribit = getAdapter('deribit').createPrivateClient(
      paperCredentials('deribit', U_DERIBIT),
    );
    const okx = client(U_DERIBIT);
    const dRef = { ...optRef(), exchange: 'deribit' as const };
    // Off Deribit's lot grid (0.1): refused like the venue would
    expect(
      await rejection(
        deribit.placeOrder({
          ref: dRef,
          side: 'buy',
          type: 'market',
          quantity: '0.05',
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('QTY_NOT_REPRESENTABLE');
    const bought = await deribit.placeOrder({
      ref: dRef,
      side: 'buy',
      type: 'market',
      quantity: '1',
      clientOrderId: cloid(),
    });
    expect(bought.status).toBe('filled');
    const spent =
      0.05 + paperOptionFee({ qty: 1, price: 0.05, liquidity: 'taker' });
    // One wallet: the OKX account sees the BTC Deribit spent
    expect(await btc(U_DERIBIT)).toBeCloseTo(
      PAPER_INITIAL_COIN_BALANCES.BTC - spent,
      10,
    );
    const okxBtc = (await okx.getBalances()).find((b) => b.currency === 'BTC');
    expect(Number(okxBtc?.total)).toBeCloseTo(
      PAPER_INITIAL_COIN_BALANCES.BTC - spent,
      10,
    );
    // Positions stay per source
    expect(await okx.getPositions('option')).toEqual([]);
    const [pos] = await deribit.getPositions('option');
    expect([pos?.ref.exchange, pos?.quantity, pos?.contracts]).toEqual([
      'deribit',
      '1',
      '1',
    ]);

    // No USDT row and no perps on the Deribit account
    expect((await deribit.getBalances()).map((b) => b.currency)).toEqual([
      'BTC',
      'ETH',
    ]);
    expect(
      await rejection(
        deribit.placeOrder({
          ref: { exchange: 'deribit', marketType: 'perp', symbol: PERP },
          side: 'buy',
          type: 'market',
          quantity: '1',
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('INSTRUMENT_NOT_FOUND');
    expect(paperCapabilitiesOf('deribit').marketTypes).toEqual(['option']);
    expect(paperCapabilitiesOf('deribit').perp).toBeUndefined();
    expect((await deribit.getTradingEligibility?.('option'))?.eligible).toBe(
      true,
    );

    // A real Deribit key can never reach a live client on the paper venue
    expect(() =>
      getAdapter('deribit').createPrivateClient({
        exchange: 'deribit',
        apiKey: 'real-key',
        apiSecret: 'real-secret',
      }),
    ).toThrow(PaperGuardError);
  });
});
