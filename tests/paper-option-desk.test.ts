/**
 * Real-DB cases for the engine's paper option desk (epic #1997, #2001):
 * resting option limits fill when the live book crosses them, and expired
 * options settle at the venue's published delivery price. Clock injected:
 * "expiry" is the clock passing 08:00 UTC of the symbol's date. The DB
 * group skips when the DB is unreachable (REQUIRE_TEST_INFRA=1 makes that
 * red instead).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  paperFills,
  paperLedger,
  paperLiquidityConsumption,
  paperOptionSettlements,
  paperOrders,
  paperPositions,
  paperWallets,
} from '@hoko/db/paper';
import { getAdapter, type PrivateTradingClient } from '@hoko/exchange-adapters';
import {
  optionSettlement,
  PAPER_INITIAL_COIN_BALANCES,
  paperOptionFee,
} from '@hoko/paper-exchange';
import {
  ensureWallet,
  type InstalledPaperVenue,
  installPaperAdapters,
  memoryPaperBus,
  memoryPaperKv,
  paperCredentials,
  readBalance,
} from '@hoko/paper-venue';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { PaperOptionDesk } from '../apps/engine/src/paper/option-desk';
import { createDb } from '../packages/db/src/client';
import { stubPublicClient } from './helpers/paper-stub';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-option-desk',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '模拟盘期权 engine（挂单撮合 / 到期交割）的真库用例',
});

/** Id range owned by this file: ...-00000020010x */
const USERS = [
  '00000000-0000-4000-8000-000000200101',
  '00000000-0000-4000-8000-000000200102',
] as const;
const [U_REST, U_EXPIRY] = USERS;
/** Expires 2026-12-10 08:00 UTC */
const CALL = 'BTC-10DEC26-40000-C';
const PUT = 'BTC-10DEC26-40000-P';
const LATER = 'BTC-29JAN27-45000-C';
const SYMBOLS = [CALL, PUT, LATER];
const EXPIRY = Date.UTC(2026, 11, 10, 8);
const ref = (symbol: string) => ({
  exchange: 'okx' as const,
  marketType: 'option' as const,
  symbol,
});

const okxStub = stubPublicClient('okx', 'TEST2001-USDT-PERP');
const bitgetStub = stubPublicClient('bitget', 'TEST2001-USDT-PERP');

let clock = EXPIRY - 3 * 86_400_000;
const now = () => clock;
const tick = () => {
  clock += 60_000;
};

let venue: InstalledPaperVenue | undefined;
let desk: PaperOptionDesk | undefined;
const logs: string[] = [];

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

function client(userId: string): PrivateTradingClient {
  return getAdapter('okx').createPrivateClient(paperCredentials('okx', userId));
}

async function cleanup(): Promise<void> {
  if (!db) return;
  const wallets = await db
    .select({ id: paperWallets.id })
    .from(paperWallets)
    .where(inArray(paperWallets.userId, [...USERS]));
  const ids = wallets.map((w) => w.id);
  if (ids.length > 0) {
    await db
      .delete(paperOptionSettlements)
      .where(inArray(paperOptionSettlements.walletId, ids));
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
    .where(inArray(paperLiquidityConsumption.symbol, SYMBOLS));
  await db.execute(sql`delete from hoko.users where id in ${[...USERS]}`);
}

const cloid = () => `t2001-${crypto.randomUUID().slice(0, 12)}`;

async function btc(userId: string): Promise<number> {
  const w = await ensureWallet(conn(), userId, clock);
  return readBalance(conn(), w.id, w.epoch, 'BTC');
}

describe.skipIf(!DB_UP)('paper option desk (#2001)', () => {
  beforeAll(async () => {
    await cleanup();
    await conn().execute(
      testUsersInsert(
        ...USERS.map((id, i) => ({ id, privyDid: `test:paper-2001-${i}` })),
      ),
    );
    venue = installPaperAdapters({
      db: conn(),
      bus: memoryPaperBus(),
      kv: memoryPaperKv(),
      now,
      publicClients: { okx: okxStub.client, bitget: bitgetStub.client },
    });
    desk = new PaperOptionDesk({
      db: conn(),
      bus: venue.bus,
      market: venue.market,
      now,
      log: (l) => logs.push(l),
      // The dev database is shared: touch only this file's options
      scope: (_s, symbol) => SYMBOLS.includes(symbol),
    });
    okxStub.setIndex('BTC', '40000');
    for (const symbol of SYMBOLS) {
      okxStub.setOption(
        symbol,
        { bids: [['0.0300', '10']], asks: [['0.0320', '10']] },
        '0.0310',
      );
    }
  });
  afterAll(async () => {
    venue?.uninstall();
    await cleanup();
  });

  test('resting limits fill at their price, maker, once the book crosses them', async () => {
    const c = client(U_REST);
    const buy = await c.placeOrder({
      ref: ref(LATER),
      side: 'buy',
      type: 'limit',
      price: '0.0250',
      quantity: '2',
      clientOrderId: cloid(),
    });
    expect(buy.status).toBe('open');
    // Not crossed: nothing happens
    await desk?.matchRound();
    expect(
      (await c.getOrder(ref(LATER), { orderId: buy.orderId })).status,
    ).toBe('open');
    // The ask comes down through 0.025
    tick();
    okxStub.setOptionBook(LATER, {
      bids: [['0.0230', '10']],
      asks: [['0.0240', '10']],
    });
    await desk?.matchRound();
    const filled = await c.getOrder(ref(LATER), { orderId: buy.orderId });
    expect([filled.status, filled.avgFillPrice]).toEqual(['filled', '0.025']);
    const makerFee = paperOptionFee({
      qty: 2,
      price: 0.025,
      liquidity: 'maker',
    });
    expect(await btc(U_REST)).toBeCloseTo(
      PAPER_INITIAL_COIN_BALANCES.BTC - 0.05 - makerFee,
      10,
    );

    // A resting sell above the bid fills when the bid rises through it
    const sell = await c.placeOrder({
      ref: ref(LATER),
      side: 'sell',
      type: 'limit',
      price: '0.0400',
      quantity: '2',
      clientOrderId: cloid(),
    });
    expect(sell.status).toBe('open');
    tick();
    okxStub.setOptionBook(LATER, {
      bids: [['0.0410', '10']],
      asks: [['0.0420', '10']],
    });
    await desk?.matchRound();
    await desk?.matchRound();
    const sold = await c.getOrder(ref(LATER), { orderId: sell.orderId });
    expect(sold.status).toBe('filled');
    expect(await c.getPositions('option')).toEqual([]);
    const fills = await c.getFills({ since: 0, type: 'option' });
    expect(fills.map((f) => [f.side, f.liquidity, f.realizedPnl])).toEqual([
      ['buy', 'maker', undefined],
      ['sell', 'maker', '0.03'],
    ]);
  });

  test('expiry: orders canceled, positions wait for the delivery price, then settle once', async () => {
    const c = client(U_EXPIRY);
    tick();
    okxStub.setOptionBook(CALL, {
      bids: [['0.0300', '10']],
      asks: [['0.0320', '10']],
    });
    okxStub.setOptionBook(PUT, {
      bids: [['0.0300', '10']],
      asks: [['0.0320', '10']],
    });
    for (const symbol of [CALL, PUT]) {
      await c.placeOrder({
        ref: ref(symbol),
        side: 'buy',
        type: 'market',
        quantity: '1.5',
        clientOrderId: cloid(),
      });
    }
    const resting = await c.placeOrder({
      ref: ref(CALL),
      side: 'buy',
      type: 'limit',
      price: '0.0010',
      quantity: '1',
      clientOrderId: cloid(),
    });
    const afterBuys = await btc(U_EXPIRY);

    // Before expiry nothing settles
    await desk?.expiryRound();
    expect(await c.getPositions('option')).toHaveLength(2);

    // Past expiry, no delivery price yet: orders go, positions wait
    clock = EXPIRY + 60_000;
    await desk?.expiryRound();
    expect(
      (await c.getOrder(ref(CALL), { orderId: resting.orderId })).status,
    ).toBe('canceled');
    expect(await c.getPositions('option')).toHaveLength(2);
    expect(await btc(U_EXPIRY)).toBe(afterBuys);
    expect(logs.some((l) => l.includes('waiting for the venue'))).toBe(true);

    // Published: the call (40k strike) is 10% ITM at 44,444.44…
    const delivery = 44_444.44;
    okxStub.setDeliveryPrice(CALL, String(delivery));
    okxStub.setDeliveryPrice(PUT, String(delivery));
    await desk?.expiryRound();
    await desk?.expiryRound();
    expect(await c.getPositions('option')).toEqual([]);

    const call = optionSettlement({
      type: 'call',
      strike: 40_000,
      deliveryPrice: delivery,
      qty: 1.5,
    });
    expect(call.itm).toBe(true);
    expect(await btc(U_EXPIRY)).toBeCloseTo(afterBuys + call.net, 10);

    const w = await ensureWallet(conn(), U_EXPIRY, clock);
    const closed = await conn()
      .select()
      .from(paperPositions)
      .where(
        and(
          eq(paperPositions.walletId, w.id),
          eq(paperPositions.marketType, 'option'),
        ),
      );
    expect(closed.map((p) => p.closeReason).sort()).toEqual([
      'expired',
      'expired',
    ]);
    const settlements = await c.getOptionSettlements?.({ since: 0 });
    expect(
      settlements
        ?.map((s) => [s.symbol, s.quantity, s.pnl, s.pnlCurrency, s.indexPrice])
        .sort(),
    ).toEqual([
      [CALL, '1.5', String(call.net), 'BTC', String(delivery)],
      [PUT, '1.5', '0', 'BTC', String(delivery)],
    ]);
    // The settlement is booked at the expiry, not when the desk ran
    expect(settlements?.every((s) => s.ts === EXPIRY)).toBe(true);
  });
});
