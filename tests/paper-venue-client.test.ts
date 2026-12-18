/**
 * Real-DB cases for PaperTradingClient and the installed paper adapters
 * (#1898); the DB group skips when the DB is unreachable
 * (REQUIRE_TEST_INFRA=1 makes that red instead).
 *
 * The client is always obtained the way api / engine will get it —
 * `getAdapter('okx').createPrivateClient(credentials)` after
 * `installPaperAdapters` — with a stub public market (fixed book / mark,
 * helpers/paper-stub.ts) and an in-memory bus. The clock is injected and
 * moved forward between cases so the book's liquidity-consumption window
 * (5 s, matching.ts) never leaks from one case into the next.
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
  PAPER_FEE_RATES,
  PAPER_INITIAL_BALANCE,
  PAPER_INITIAL_COIN_BALANCES,
} from '@hoko/paper-exchange';
import {
  ensureWallet,
  fillRestingOrder,
  fireTrigger,
  type InstalledPaperVenue,
  installPaperAdapters,
  memoryPaperBus,
  memoryPaperKv,
  PaperGuardError,
  paperCapabilities,
  paperCredentials,
  readBalance,
  readOpenPositionOf,
  settleFunding,
  withWalletLock,
} from '@hoko/paper-venue';
import { eq, inArray, sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { stubPublicClient } from './helpers/paper-stub';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-venue-client',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '模拟盘 PaperTradingClient 的真库用例',
});

/** Id range owned by this file: ...-00000018980x */
const USERS = [
  '00000000-0000-4000-8000-000000189801',
  '00000000-0000-4000-8000-000000189802',
  '00000000-0000-4000-8000-000000189803',
  '00000000-0000-4000-8000-000000189804',
  '00000000-0000-4000-8000-000000189805',
  '00000000-0000-4000-8000-000000189806',
  '00000000-0000-4000-8000-000000189807',
] as const;
const [U_MKT, U_LMT, U_TPSL, U_PLAN, U_ISO, U_FLIP, U_ENGINE] = USERS;
const SYMBOL = 'TEST1898-USDT-PERP';
const ref = {
  exchange: 'okx' as const,
  marketType: 'perp' as const,
  symbol: SYMBOL,
};

const okxStub = stubPublicClient('okx', SYMBOL);
const bitgetStub = stubPublicClient('bitget', SYMBOL);

let clock = Date.UTC(2026, 11, 2, 0, 0, 0);
const now = () => clock;
/** Past the liquidity window, so each case sees the full book */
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

function defaultBook() {
  okxStub.setBook(
    [
      ['99.9', '100'],
      ['99.8', '100'],
    ],
    [
      ['100.1', '1'],
      ['100.2', '100'],
    ],
  );
  okxStub.setMark('100');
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
    // Legs reference their parent: children first
    await db.execute(
      sql`delete from hoko.paper_orders where wallet_id in ${ids} and parent_order_id is not null`,
    );
    await db.delete(paperOrders).where(inArray(paperOrders.walletId, ids));
    await db.delete(paperWallets).where(inArray(paperWallets.id, ids));
  }
  await db
    .delete(paperLiquidityConsumption)
    .where(eq(paperLiquidityConsumption.symbol, SYMBOL));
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

const cloid = () => `t1898-${crypto.randomUUID().slice(0, 12)}`;

describe('paper capabilities', () => {
  test('one-way perps, last/mark triggers, plan orders without native legs', () => {
    expect(paperCapabilities.marketTypes).toEqual(['perp', 'option']);
    expect(paperCapabilities.orders.attachedTpSl.option).toBe(false);
    expect(paperCapabilities.orders.optionReduceOnly).toBe(true);
    expect(paperCapabilities.perp?.hedgeMode).toBe(false);
    expect(paperCapabilities.conditional.triggerPriceSources).toEqual([
      'last',
      'mark',
    ]);
    expect(paperCapabilities.conditional.attachedTpSl).toBe(false);
    expect(paperCapabilities.orders.attachedTpSl.perp).toBe(true);
    expect(paperCapabilities.orders.amendAttachedTpSl).toBe(true);
  });
});

describe.skipIf(!DB_UP)('PaperTradingClient (#1898)', () => {
  beforeAll(async () => {
    await cleanup();
    await conn().execute(
      testUsersInsert(
        ...USERS.map((id, i) => ({ id, privyDid: `test:paper-1898-${i}` })),
      ),
    );
    venue = installPaperAdapters({
      db: conn(),
      bus: memoryPaperBus(),
      kv: memoryPaperKv(),
      now,
      publicClients: { okx: okxStub.client, bitget: bitgetStub.client },
    });
  });
  afterAll(async () => {
    venue?.uninstall();
    await cleanup();
  });

  test('balances: USDT plus the coin rows on OKX, USDT only on Bitget (epic #1997)', async () => {
    okxStub.setIndex('BTC', '40000');
    // No ETH index: the row stays, without a USD value (not 0)
    const okx = await client(U_ENGINE).getBalances();
    expect(okx.map((b) => b.currency)).toEqual(['USDT', 'BTC', 'ETH']);
    const btc = okx.find((b) => b.currency === 'BTC');
    expect([btc?.total, btc?.available, btc?.usdValue]).toEqual([
      String(PAPER_INITIAL_COIN_BALANCES.BTC),
      String(PAPER_INITIAL_COIN_BALANCES.BTC),
      String(PAPER_INITIAL_COIN_BALANCES.BTC * 40_000),
    ]);
    const eth = okx.find((b) => b.currency === 'ETH');
    expect(eth?.total).toBe(String(PAPER_INITIAL_COIN_BALANCES.ETH));
    expect(eth && 'usdValue' in eth).toBe(false);
    const bitget = await getAdapter('bitget')
      .createPrivateClient(paperCredentials('bitget', U_ENGINE))
      .getBalances();
    expect(bitget.map((b) => b.currency)).toEqual(['USDT']);
  });

  test('guard: after install, a non-paper private client cannot be built', () => {
    const live = {
      exchange: 'okx' as const,
      apiKey: 'real-key',
      apiSecret: 'real-secret',
      passphrase: 'real-pass',
    };
    expect(() => getAdapter('okx').createPrivateClient(live)).toThrow(
      PaperGuardError,
    );
    expect(() =>
      getAdapter('bitget').createPrivateClient({ ...live, exchange: 'bitget' }),
    ).toThrow(PaperGuardError);
    expect(() =>
      getAdapter('deribit').createPrivateClient({
        exchange: 'deribit',
        apiKey: 'k',
        apiSecret: 's',
      }),
    ).toThrow(PaperGuardError);
    // Paper credentials for the other venue are refused too: one factory,
    // one price source
    expect(() =>
      getAdapter('bitget').createPrivateClient(paperCredentials('okx', U_MKT)),
    ).toThrow(PaperGuardError);
    expect(getAdapter('okx').capabilities).toBe(paperCapabilities);
  });

  test('public client: instruments come back under paper rules', async () => {
    const pub = getAdapter('okx').createPublicClient();
    // The factory wraps the real OKX client; only getInstruments('perp')
    // changes, so check it through the mapper on the stub
    const { paperPerpInstruments } = await import('@hoko/paper-venue');
    const [meta] = await paperPerpInstruments(okxStub.client);
    expect(meta?.contractMultiplier).toBe('1');
    expect(meta?.perp?.maxLeverage).toBe(50);
    expect(typeof pub.getTicker).toBe('function');
  });

  test('market buy walks the book (slippage) and charges the taker fee', async () => {
    tick();
    defaultBook();
    const c = client(U_MKT);
    const id = cloid();
    const order = await c.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '2',
      marginMode: 'cross',
      clientOrderId: id,
    });
    expect(order.status).toBe('filled');
    expect(order.clientOrderId).toBe(id);
    expect(Number(order.avgFillPrice)).toBeCloseTo(100.15, 8);
    expect(order.kind).toBe('normal');

    const fills = await c.getFills({ since: 0 });
    expect(fills.map((f) => [f.price, f.quantity])).toEqual([
      ['100.1', '1'],
      ['100.2', '1'],
    ]);
    const fee = (100.1 + 100.2) * PAPER_FEE_RATES.taker;
    expect(fills.reduce((s, f) => s + Number(f.fee), 0)).toBeCloseTo(fee, 8);
    expect(fills.every((f) => f.clientOrderId === id)).toBe(true);

    const [pos] = await c.getPositions('perp');
    expect(pos?.side).toBe('long');
    expect(pos?.quantity).toBe('2');
    expect(Number(pos?.entryPrice)).toBeCloseTo(100.15, 8);
    expect(pos?.marginMode).toBe('cross');
    // Realized on the exchanges' basis (closing + funding + fee), with the
    // parts the chart's entry-line card and the positions panel break it
    // into: nothing closed yet, so it is the opening fee
    expect(Number(pos?.realizedPnl)).toBeCloseTo(-fee, 8);
    expect(Number(pos?.realizedPnlParts?.closingPnl)).toBe(0);
    expect(Number(pos?.realizedPnlParts?.funding)).toBe(0);
    expect(Number(pos?.realizedPnlParts?.fee)).toBeCloseTo(-fee, 8);

    const w = await ensureWallet(conn(), U_MKT);
    expect(await readBalance(conn(), w.id, w.epoch)).toBeCloseTo(
      PAPER_INITIAL_BALANCE - fee,
      8,
    );
    // Duplicate clientOrderId is a rejection, never a second order
    expect(
      await rejection(
        c.placeOrder({
          ref,
          side: 'buy',
          type: 'market',
          quantity: '1',
          clientOrderId: id,
        }),
      ),
    ).toBe('DUPLICATE_CLIENT_ORDER_ID');
  });

  test('reduceOnly: clipped to the position, refused without one', async () => {
    tick();
    defaultBook();
    const c = client(U_MKT);
    const closed = await c.placeOrder({
      ref,
      side: 'sell',
      type: 'market',
      quantity: '5',
      reduceOnly: true,
      clientOrderId: cloid(),
    });
    expect(closed.status).toBe('filled');
    expect(closed.quantity).toBe('2');
    expect(await c.getPositions('perp')).toEqual([]);
    expect(
      await rejection(
        c.placeOrder({
          ref,
          side: 'sell',
          type: 'market',
          quantity: '1',
          reduceOnly: true,
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('REDUCE_ONLY_CONFLICT');
  });

  test('limit: place → amend price and size → cancel', async () => {
    tick();
    defaultBook();
    const c = client(U_LMT);
    const placed = await c.placeOrder({
      ref,
      side: 'buy',
      type: 'limit',
      price: '95.04',
      priceRounding: 'down',
      quantity: '1',
      clientOrderId: cloid(),
    });
    expect(placed.status).toBe('open');
    expect(placed.price).toBe('95');
    await c.amendOrder({ ref, orderId: placed.orderId, newPrice: '96' });
    await c.amendOrder({ ref, orderId: placed.orderId, newQuantity: '2' });
    const amended = await c.getOrder(ref, { orderId: placed.orderId });
    expect([amended.price, amended.quantity, amended.status]).toEqual([
      '96',
      '2',
      'open',
    ]);
    expect(
      await rejection(
        c.amendOrder({ ref, orderId: placed.orderId, newPrice: '96' }),
      ),
    ).toBe('AMEND_NO_CHANGE');
    expect((await c.getOpenOrders('perp')).map((o) => o.orderId)).toEqual([
      placed.orderId,
    ]);
    // The resting order's margin is reserved: available drops by ~IM + fee
    const [bal] = await c.getBalances();
    expect(bal?.currency).toBe('USDT');
    expect(Number(bal?.available)).toBeLessThan(PAPER_INITIAL_BALANCE - 19);

    await c.cancelOrder(ref, { orderId: placed.orderId });
    const canceled = await c.getOrder(ref, { orderId: placed.orderId });
    expect(canceled.status).toBe('canceled');
    expect(await c.getOpenOrders('perp')).toEqual([]);
    expect(
      await rejection(c.cancelOrder(ref, { orderId: placed.orderId })),
    ).toBe('OrderGoneError');
    const history = await c.getOrderHistory?.({ since: 0 });
    expect(history?.map((o) => o.orderId)).toContain(placed.orderId);
  });

  test('amending a limit through the book takes liquidity at once', async () => {
    tick();
    defaultBook();
    const c = client(U_LMT);
    const placed = await c.placeOrder({
      ref,
      side: 'buy',
      type: 'limit',
      price: '99',
      quantity: '1',
      clientOrderId: cloid(),
    });
    await c.amendOrder({ ref, orderId: placed.orderId, newPrice: '100.1' });
    const after = await c.getOrder(ref, { orderId: placed.orderId });
    expect(after.status).toBe('filled');
    expect(after.avgFillPrice).toBe('100.1');
  });

  test('attached TP/SL: legs, readback, position TP/SL amend & cancel', async () => {
    tick();
    defaultBook();
    const c = client(U_TPSL);
    const parentCloid = cloid();
    const order = await c.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '1',
      clientOrderId: parentCloid,
      attached: {
        takeProfit: {
          triggerPrice: '110',
          source: 'last',
          execution: 'market',
        },
        stopLoss: { triggerPrice: '90', source: 'mark', execution: 'market' },
      },
    });
    expect(await c.getAttachedTpslState?.(ref, order.orderId)).toEqual({
      takeProfit: true,
      stopLoss: true,
    });
    // Wrong side is refused before anything is stored
    expect(
      await rejection(
        c.placeOrder({
          ref,
          side: 'buy',
          type: 'market',
          quantity: '1',
          clientOrderId: cloid(),
          attached: {
            stopLoss: {
              triggerPrice: '120',
              source: 'last',
              execution: 'market',
            },
          },
        }),
      ),
    ).toBe('TRIGGER_PRICE_INVALID');
    // Untriggered legs are not orders
    expect((await c.getOpenOrders('perp')).length).toBe(0);

    const [group] = (await c.getPositionTpsl?.('perp')) ?? [];
    expect(group?.symbol).toBe(SYMBOL);
    expect(group?.positionSide).toBeUndefined();
    const legs = group?.legs ?? [];
    expect(legs.map((l) => [l.leg, l.triggerPrice, l.source, l.scope])).toEqual(
      [
        ['takeProfit', '110', 'last', 'order'],
        ['stopLoss', '90', 'mark', 'order'],
      ],
    );
    expect(legs.every((l) => l.orderId === order.orderId)).toBe(true);
    expect(legs.every((l) => l.clientOrderId === parentCloid)).toBe(true);

    await c.amendPositionTpsl?.({
      ref,
      orderId: order.orderId,
      takeProfit: { triggerPrice: '115', execution: 'limit', price: '114.5' },
    });
    await c.cancelPositionTpsl?.({
      ref,
      orderId: order.orderId,
      legs: ['stopLoss'],
    });
    const [after] = (await c.getPositionTpsl?.('perp')) ?? [];
    expect(
      after?.legs.map((l) => [
        l.leg,
        l.triggerPrice,
        l.execution,
        l.orderPrice,
      ]),
    ).toEqual([['takeProfit', '115', 'limit', '114.5']]);
    expect(await c.getAttachedTpslState?.(ref, order.orderId)).toEqual({
      takeProfit: true,
      stopLoss: false,
    });
    expect(await c.getConditionalOrderState?.(ref, order.orderId)).toBe('live');
  });

  test('attached TP/SL on a resting order: amend adds / removes, cancel takes legs along', async () => {
    tick();
    defaultBook();
    const c = client(U_TPSL);
    const order = await c.placeOrder({
      ref,
      side: 'buy',
      type: 'limit',
      price: '95',
      quantity: '1',
      clientOrderId: cloid(),
      attached: {
        stopLoss: { triggerPrice: '90', source: 'last', execution: 'market' },
      },
    });
    await c.amendAttachedTpsl?.({
      ref,
      orderId: order.orderId,
      side: 'buy',
      takeProfit: { triggerPrice: '105', source: 'last', execution: 'market' },
      stopLoss: 'remove',
    });
    expect(await c.getAttachedTpslState?.(ref, order.orderId)).toEqual({
      takeProfit: true,
      stopLoss: false,
    });
    // Removing what is not there is a success (removal-only)
    await c.amendAttachedTpsl?.({
      ref,
      orderId: order.orderId,
      side: 'buy',
      stopLoss: 'remove',
    });
    // A resting entry's legs are not position protection yet
    const groups = (await c.getPositionTpsl?.('perp')) ?? [];
    expect(groups.flatMap((g) => g.legs).map((l) => l.orderId)).not.toContain(
      order.orderId,
    );
    await c.cancelOrder(ref, { orderId: order.orderId });
    expect(await c.getAttachedTpslState?.(ref, order.orderId)).toEqual({
      takeProfit: false,
      stopLoss: false,
    });
  });

  test('plan orders: add → amend → cancel', async () => {
    tick();
    defaultBook();
    const c = client(U_PLAN);
    const id = cloid();
    const plan = await c.placeConditionalOrder({
      ref,
      side: 'buy',
      quantity: '1',
      trigger: { source: 'last', price: '105.04', direction: 'risesTo' },
      execution: { type: 'market' },
      marginMode: 'cross',
      clientOrderId: id,
    });
    expect(plan.status).toBe('active');
    // Rising trigger rounds up (never fires before the user's price)
    expect(plan.request.trigger.price).toBe('105.1');
    expect(
      (await c.getOpenConditionalOrders('perp')).map((o) => o.clientOrderId),
    ).toEqual([id]);
    expect(
      await rejection(
        c.placeConditionalOrder({
          ref,
          side: 'buy',
          quantity: '1',
          trigger: { source: 'index', price: '105', direction: 'risesTo' },
          execution: { type: 'market' },
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('UNKNOWN');

    await c.amendConditionalOrder?.({
      ref,
      conditionalOrderId: plan.conditionalOrderId,
      newTriggerPrice: '106',
      newExecution: 'limit',
      newPrice: '106.5',
      quantity: '1',
      execution: 'market',
    });
    const [amended] = await c.getOpenConditionalOrders('perp');
    expect(amended?.request.trigger.price).toBe('106');
    expect(amended?.request.execution).toEqual({
      type: 'limit',
      price: '106.5',
    });

    await c.cancelConditionalOrder(ref, plan.conditionalOrderId);
    expect(await c.getOpenConditionalOrders('perp')).toEqual([]);
    expect(
      await c.getConditionalOrderState?.(ref, plan.conditionalOrderId),
    ).toBe('canceled');
  });

  test('leverage & margin mode: setting read back, isolated margin add / reduce', async () => {
    tick();
    defaultBook();
    const c = client(U_ISO);
    expect((await c.getLeverage?.(ref, 'isolated'))?.long).toBeUndefined();
    await c.setLeverage(ref, 10, 'isolated');
    expect(await c.getLeverage?.(ref, 'isolated')).toMatchObject({
      long: 10,
      short: 10,
      perSide: false,
    });
    expect(await rejection(c.setLeverage(ref, 51, 'isolated'))).toBe(
      'LEVERAGE_EXCEEDED',
    );
    await c.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '1',
      marginMode: 'isolated',
      clientOrderId: cloid(),
    });
    const [pos] = await c.getPositions('perp');
    expect(pos?.marginMode).toBe('isolated');
    expect(pos?.leverage).toBe(10);
    expect(Number(pos?.marginUsed)).toBeCloseTo(10.01, 8);
    expect(Number(pos?.liquidationPrice)).toBeGreaterThan(80);

    // An opening order in the other margin mode would mix two positions
    expect(
      await rejection(
        c.placeOrder({
          ref,
          side: 'buy',
          type: 'market',
          quantity: '1',
          marginMode: 'cross',
          clientOrderId: cloid(),
        }),
      ),
    ).toBe('UNKNOWN');

    await c.adjustPositionMargin?.(ref, {
      positionSide: 'long',
      type: 'add',
      amount: '5',
    });
    await c.adjustPositionMargin?.(ref, {
      positionSide: 'long',
      type: 'reduce',
      amount: '3',
    });
    const [after] = await c.getPositions('perp');
    expect(Number(after?.marginUsed)).toBeCloseTo(12.01, 8);
    expect(
      await rejection(
        c.adjustPositionMargin?.(ref, {
          positionSide: 'long',
          type: 'reduce',
          amount: '50',
        }) ?? Promise.resolve(),
      ),
    ).toBe('MARGIN_ADJUST_EXCEEDED');
    expect(
      await rejection(
        c.adjustPositionMargin?.(ref, {
          positionSide: 'short',
          type: 'add',
          amount: '1',
        }) ?? Promise.resolve(),
      ),
    ).toBe('POSITION_NOT_FOUND');

    // Leverage change on the open isolated position resizes its margin
    await c.setLeverage(ref, 5, 'isolated');
    const [relevered] = await c.getPositions('perp');
    expect(relevered?.leverage).toBe(5);
    expect(Number(relevered?.marginUsed)).toBeCloseTo(20.02, 6);
    expect(await c.getPerpPositionMode?.()).toBe('one_way');
  });

  test('flip: a sell bigger than the long closes it and opens a short', async () => {
    tick();
    defaultBook();
    const c = client(U_FLIP);
    await c.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '1',
      clientOrderId: cloid(),
    });
    tick();
    defaultBook();
    await c.placeOrder({
      ref,
      side: 'sell',
      type: 'market',
      quantity: '3',
      clientOrderId: cloid(),
    });
    const [pos] = await c.getPositions('perp');
    expect([pos?.side, pos?.quantity]).toEqual(['short', '2']);
    const fills = await c.getFills({ since: 0 });
    // The flipping fill realized the long's PnL: (99.9 − 100.1) × 1
    const realized = fills
      .filter((f) => f.realizedPnl)
      .reduce((s, f) => s + Number(f.realizedPnl), 0);
    expect(realized).toBeCloseTo(-0.2, 8);
  });

  test('streams: position changes resync first, then follow fills', async () => {
    tick();
    defaultBook();
    const c = client(U_FLIP);
    const sub = c.watchPositionChanges?.();
    if (!sub) throw new Error('watchPositionChanges missing');
    const it = sub[Symbol.asyncIterator]();
    expect((await it.next()).value).toMatchObject({ kind: 'resync' });
    await c.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '2',
      reduceOnly: true,
      clientOrderId: cloid(),
    });
    // Two fills (100.1 × 1, then 100.2 × 1): one frame each, in order, the
    // last one the close-out the consumer cares about most
    expect((await it.next()).value).toMatchObject({
      kind: 'update',
      quantity: '1',
    });
    expect((await it.next()).value).toMatchObject({
      kind: 'update',
      quantity: '0',
    });
    sub.unsubscribe();
  });

  test('engine operations: a fired stop becomes a claimable child order, its OCO sibling goes', async () => {
    tick();
    defaultBook();
    const c = client(U_ENGINE);
    const parentCloid = cloid();
    const parent = await c.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: '1',
      clientOrderId: parentCloid,
      attached: {
        takeProfit: {
          triggerPrice: '110',
          source: 'last',
          execution: 'market',
        },
        stopLoss: { triggerPrice: '95', source: 'last', execution: 'market' },
      },
    });
    const [group] = (await c.getPositionTpsl?.('perp')) ?? [];
    expect(group?.legs).toHaveLength(2);
    const w = await ensureWallet(conn(), U_ENGINE);
    const legRows = await conn()
      .select()
      .from(paperOrders)
      .where(eq(paperOrders.parentOrderId, parent.orderId));
    const sl = legRows.find((l) => l.tpslRole === 'sl');
    if (!sl) throw new Error('sl leg missing');

    // The price falls through the stop
    tick();
    okxStub.setBook([['94.9', '100']], [['95.1', '100']]);
    const meta = await venue?.market.instrument('okx', SYMBOL);
    if (!meta) throw new Error('no meta');
    const fired = await withWalletLock(conn(), U_ENGINE, (tx, wallet) =>
      fireTrigger(tx, wallet, sl.id, {
        book: { ref, bids: [['94.9', '100']], asks: [['95.1', '100']], ts: 0 },
        instrument: meta,
        marks: new Map(),
        now: clock,
      }),
    );
    expect(fired?.order.status).toBe('filled');
    expect(await c.getPositions('perp')).toEqual([]);

    const history = await c.getOrderHistory?.({ since: 0 });
    const child = history?.find((o) => o.orderId === sl.id);
    expect(child).toMatchObject({
      clientOrderId: '',
      algoClientOrderId: parentCloid,
      kind: 'trigger',
      triggerLeg: 'sl',
      reduceOnly: true,
      status: 'filled',
    });
    expect(await c.getConditionalOrderChildren?.(ref, parent.orderId)).toEqual({
      state: 'triggered',
      childOrderIds: [sl.id],
    });
    // The TP sibling was canceled (OCO)
    expect(await c.getPositionTpsl?.('perp')).toEqual([]);
    const fills = await c.getFills({ since: 0 });
    const childFill = fills.find((f) => f.orderId === sl.id);
    expect(childFill?.kind).toBe('trigger');
    expect(childFill?.clientOrderId).toBeUndefined();

    // A replay of the same trigger is a no-op
    const again = await withWalletLock(conn(), U_ENGINE, (tx, wallet) =>
      fireTrigger(tx, wallet, sl.id, {
        book: { ref, bids: [['94.9', '100']], asks: [['95.1', '100']], ts: 0 },
        instrument: meta,
        marks: new Map(),
        now: clock,
      }),
    );
    expect(again).toBeNull();

    // Resting limit fills (maker) once the book crosses it
    tick();
    defaultBook();
    const resting = await c.placeOrder({
      ref,
      side: 'buy',
      type: 'limit',
      price: '99',
      quantity: '1',
      clientOrderId: cloid(),
    });
    const crossed = {
      ref,
      bids: [['98.7', '10']],
      asks: [['98.9', '10']],
      ts: 0,
    } as const;
    const filled = await withWalletLock(conn(), U_ENGINE, (tx, wallet) =>
      fillRestingOrder(tx, wallet, resting.orderId, {
        book: {
          ref,
          bids: crossed.bids.map((l) => [...l]) as [string, string][],
          asks: crossed.asks.map((l) => [...l]) as [string, string][],
          ts: 0,
        },
        instrument: meta,
        now: clock,
      }),
    );
    expect(filled?.order.status).toBe('filled');
    const makerFill = (await c.getFills({ since: 0 })).find(
      (f) => f.orderId === resting.orderId,
    );
    expect(makerFill).toMatchObject({ price: '99', liquidity: 'maker' });
    expect(Number(makerFill?.fee)).toBeCloseTo(99 * PAPER_FEE_RATES.maker, 8);

    // Funding books once per (position, settlement)
    const position = await readOpenPositionOf(conn(), w.id, 'okx', SYMBOL);
    if (!position) throw new Error('position missing');
    const fundingTs = clock + 1;
    const settle = () =>
      withWalletLock(conn(), U_ENGINE, (tx, wallet) =>
        settleFunding(tx, wallet, position, {
          fundingTs,
          rate: 0.0001,
          markPrice: 100,
        }),
      );
    expect((await settle()).applied).toBe(true);
    expect((await settle()).applied).toBe(false);
    const funding = await c.getFundingHistory?.({ since: 0 });
    expect(funding?.map((f) => Number(f.amount))).toEqual([-0.01]);
  });
});
