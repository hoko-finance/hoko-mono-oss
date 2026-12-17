/**
 * Real-DB cases for the engine's paper matcher (#1900) and the paper
 * venue's liquidation; the group skips when the DB (or, for the executor
 * case, Redis) is unreachable — REQUIRE_TEST_INFRA=1 makes that red.
 *
 * The matcher runs against a fake ticker feed (the test sets bid / ask /
 * last / mark) and stub public clients (book, funding, candles —
 * helpers/paper-stub.ts), with an injected clock and an in-memory bus. It is
 * scoped to this file's symbol, so other paper rows in the dev database are
 * neither read nor written.
 *
 * Pinned here:
 * 1. A resting limit fills only once the book is **strictly** through it.
 * 2. A plan order fires on its trigger source.
 * 3. A platform TP/SL leg in `conditional_orders`, executed by the
 *    **existing** engine executor (unchanged; only its client seam returns
 *    the paper client), closes a paper position.
 * 4. Isolated liquidation: loss capped at the margin, reduce-only orders
 *    canceled, `close_reason = 'liquidated'`.
 * 5. Cross liquidation across sources: an OKX-priced loss alone is not
 *    enough, the Bitget-priced one tips the shared wallet; wallet floored
 *    at 0.
 * 6. Funding settles once per fundingTs, with the settled rate.
 * 7. Downtime replay fires a stop the price passed while the engine was
 *    down, at the stop's price and the candle's time.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  paperFills,
  paperLedger,
  paperLiquidityConsumption,
  paperMarketCursors,
  paperOrders,
  paperPositions,
  paperWallets,
} from '@hoko/db/paper';
import {
  type ExchangeAdapterFactory,
  getAdapter,
  type PrivateTradingClient,
  registerAdapter,
} from '@hoko/exchange-adapters';
import {
  advanceMarketCursor,
  ensureWallet,
  type InstalledPaperVenue,
  installPaperAdapters,
  memoryPaperBus,
  memoryPaperKv,
  type PaperSource,
  paperCredentials,
  readBalance,
  readMarketCursor,
  readOpenPositionOf,
} from '@hoko/paper-venue';
import type { Candle, Ticker } from '@hoko/schemas';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { PaperMatcher as PaperMatcherT } from '../apps/engine/src/paper/matcher';
import { createDb } from '../packages/db/src/client';
import { stubPublicClient } from './helpers/paper-stub';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-matcher',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group:
    '模拟盘 engine 撮合模块（限价 / 触发 / 强平 / 资金费 / 回放）的真库用例',
});

const REDIS_UP = await infraUp({
  tag: 'paper-matcher',
  probe: async () =>
    (await import('../apps/engine/src/lib/redis')).redis.ping(),
  what: 'Redis',
  group: '现有 executor 平模拟仓（平仓锁走 Redis）',
});

/** Id range owned by this file: ...-00000019000x */
const USERS = [
  '00000000-0000-4000-8000-000000190001',
  '00000000-0000-4000-8000-000000190002',
  '00000000-0000-4000-8000-000000190003',
  '00000000-0000-4000-8000-000000190004',
  '00000000-0000-4000-8000-000000190005',
  '00000000-0000-4000-8000-000000190006',
  '00000000-0000-4000-8000-000000190007',
] as const;
const [U_LMT, U_PLAN, U_EXEC, U_ISO, U_CROSS, U_FUND, U_REPLAY] = USERS;
const ACC_EXEC = '00000000-0000-4000-8000-0000001900a3';
const SYMBOL = 'TEST1900-USDT-PERP';
const refOf = (exchange: PaperSource) => ({
  exchange,
  marketType: 'perp' as const,
  symbol: SYMBOL,
});

const stubs = {
  okx: stubPublicClient('okx', SYMBOL),
  bitget: stubPublicClient('bitget', SYMBOL),
  // Options only (epic #1997): never traded here, present so every
  // PaperSource has a stub
  deribit: stubPublicClient('deribit', SYMBOL),
};

let clock = Date.UTC(2026, 11, 3, 0, 0, 0);
const now = () => clock;
/** Past the liquidity window, so each step sees the full book */
const tick = (ms = 60_000) => {
  clock += ms;
};

/** The fake feed: what the PriceBus would hold for each instrument */
const tickers = new Map<string, Ticker>();
function setTicker(
  source: PaperSource,
  p: { bid: string; ask: string; last?: string; mark?: string },
): void {
  tickers.set(`${source}:${SYMBOL}`, {
    ref: refOf(source),
    last: p.last ?? p.bid,
    lastTradePrice: p.last ?? p.bid,
    bid: p.bid,
    ask: p.ask,
    markPrice: p.mark ?? p.bid,
    volume24h: '0',
    change24hPct: '0',
    ts: clock,
  });
}

let venue: InstalledPaperVenue | undefined;
let matcher: PaperMatcherT;
const logs: string[] = [];
const originals: ExchangeAdapterFactory[] = [];

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

function client(userId: string, source: PaperSource = 'okx') {
  return getAdapter(source).createPrivateClient(
    paperCredentials(source, userId),
  );
}

const cloid = () => `t1900-${crypto.randomUUID().slice(0, 12)}`;

function setBook(source: PaperSource, bid: string, ask: string, size = '1000') {
  stubs[source].setBook([[bid, size]], [[ask, size]]);
}

async function walletOf(userId: string) {
  return ensureWallet(conn(), userId);
}

async function position(userId: string, source: PaperSource = 'okx') {
  const w = await walletOf(userId);
  return readOpenPositionOf(conn(), w.id, source, SYMBOL);
}

async function orderRow(id: string) {
  const [row] = await conn()
    .select()
    .from(paperOrders)
    .where(eq(paperOrders.id, id));
  return row;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`delete from hoko.orders where user_id in ${[...USERS]}`);
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id in ${[...USERS]}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id in ${[...USERS]}`,
  );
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
    await db.execute(
      sql`delete from hoko.paper_equity_snapshots where wallet_id in ${ids}`,
    );
    await db.execute(
      sql`delete from hoko.paper_orders where wallet_id in ${ids} and parent_order_id is not null`,
    );
    await db.delete(paperOrders).where(inArray(paperOrders.walletId, ids));
    await db.delete(paperWallets).where(inArray(paperWallets.id, ids));
  }
  await db
    .delete(paperLiquidityConsumption)
    .where(eq(paperLiquidityConsumption.symbol, SYMBOL));
  await db
    .delete(paperMarketCursors)
    .where(eq(paperMarketCursors.symbol, SYMBOL));
  await db.execute(sql`delete from hoko.users where id in ${[...USERS]}`);
}

async function marketBuy(
  c: PrivateTradingClient,
  qty: string,
  extra: Record<string, unknown> = {},
) {
  return c.placeOrder({
    ref: refOf(c.exchange as PaperSource),
    side: 'buy',
    type: 'market',
    quantity: qty,
    clientOrderId: cloid(),
    ...extra,
  } as Parameters<PrivateTradingClient['placeOrder']>[0]);
}

describe.skipIf(!DB_UP)('paper matcher (#1900)', () => {
  beforeAll(async () => {
    await cleanup();
    await conn().execute(
      testUsersInsert(
        ...USERS.map((id, i) => ({ id, privyDid: `test:paper-1900-${i}` })),
      ),
    );
    // The engine's own public clients (executor: instruments, ticker,
    // book) must hit the stubs too: put stub factories under the paper
    // install, which wraps whatever is registered
    for (const source of ['okx', 'bitget'] as const) {
      const real = getAdapter(source);
      originals.push(real);
      registerAdapter({
        ...real,
        createPublicClient: () => stubs[source].client,
      });
    }
    venue = installPaperAdapters({
      db: conn(),
      bus: memoryPaperBus(),
      kv: memoryPaperKv(),
      now,
      publicClients: { okx: stubs.okx.client, bitget: stubs.bitget.client },
    });
    const { closePublicClients } = await import(
      '../apps/engine/src/lib/clients'
    );
    await closePublicClients();
    const { PaperMatcher } = await import('../apps/engine/src/paper/matcher');
    matcher = new PaperMatcher({
      db: conn(),
      bus: venue.bus,
      market: venue.market,
      publicClient: (s) => stubs[s].client,
      feed: {
        subscribe: () => () => {},
        last: (s, sym) => tickers.get(`${s}:${sym}`),
      },
      now,
      log: (l) => logs.push(l),
      scope: (_s, sym) => sym === SYMBOL,
    });
    for (const s of ['okx', 'bitget'] as const) {
      setBook(s, '99.9', '100.1');
      setTicker(s, { bid: '99.9', ask: '100.1', mark: '100' });
      stubs[s].setMark('100');
    }
  });

  afterAll(async () => {
    await matcher?.stop();
    venue?.uninstall();
    for (const f of originals) registerAdapter(f);
    const { closePublicClients } = await import(
      '../apps/engine/src/lib/clients'
    );
    await closePublicClients();
    await cleanup();
  });

  test('resting limit fills only when the book is strictly through it', async () => {
    tick();
    setBook('okx', '99.9', '100.1');
    const c = client(U_LMT);
    const placed = await c.placeOrder({
      ref: refOf('okx'),
      side: 'buy',
      type: 'limit',
      price: '99',
      quantity: '1',
      clientOrderId: cloid(),
    });
    expect(placed.status).toBe('open');
    await matcher.refresh({ subscribe: false });

    // Ask above the limit: rests
    setTicker('okx', { bid: '99.0', ask: '99.1' });
    await matcher.evaluateInstrument('okx', SYMBOL);
    expect((await orderRow(placed.orderId))?.status).toBe('open');

    // Ask exactly at the limit: still rests (strict crossing)
    tick();
    setBook('okx', '98.9', '99');
    setTicker('okx', { bid: '98.9', ask: '99' });
    await matcher.evaluateInstrument('okx', SYMBOL);
    expect((await orderRow(placed.orderId))?.status).toBe('open');

    // Ask through the limit: the whole order fills at its price, maker
    tick();
    setBook('okx', '98.8', '98.9');
    setTicker('okx', { bid: '98.8', ask: '98.9' });
    await matcher.evaluateInstrument('okx', SYMBOL);
    const row = await orderRow(placed.orderId);
    expect(row?.status).toBe('filled');
    expect(Number(row?.avgFillPrice)).toBe(99);
    const [fill] = await conn()
      .select()
      .from(paperFills)
      .where(eq(paperFills.orderId, placed.orderId));
    expect(fill?.liquidity).toBe('maker');
    expect((await position(U_LMT))?.position).toMatchObject({
      side: 'long',
      qty: 1,
      entryPrice: 99,
    });
    expect(logs.some((l) => l.includes(`order=${placed.orderId}`))).toBe(true);
  });

  test('a plan order fires on its trigger source', async () => {
    tick();
    setBook('okx', '103.9', '104.1');
    setTicker('okx', { bid: '103.9', ask: '104.1', last: '104' });
    const c = client(U_PLAN);
    const plan = await c.placeConditionalOrder({
      ref: refOf('okx'),
      side: 'buy',
      quantity: '1',
      trigger: { source: 'last', price: '105', direction: 'risesTo' },
      execution: { type: 'market' },
      marginMode: 'cross',
      clientOrderId: cloid(),
    });
    await matcher.refresh({ subscribe: false });
    await matcher.evaluateInstrument('okx', SYMBOL);
    expect((await orderRow(plan.conditionalOrderId))?.status).toBe('pending');

    tick();
    setBook('okx', '105.4', '105.6');
    setTicker('okx', { bid: '105.4', ask: '105.6', last: '105.5' });
    await matcher.evaluateInstrument('okx', SYMBOL);
    const row = await orderRow(plan.conditionalOrderId);
    expect(row?.status).toBe('filled');
    expect(row?.triggeredAt).not.toBeNull();
    expect((await position(U_PLAN))?.position).toMatchObject({
      side: 'long',
      qty: 1,
      entryPrice: 105.6,
    });
  });

  test.skipIf(!REDIS_UP)(
    'a platform TP/SL leg runs through the existing executor and closes the paper position',
    async () => {
      tick();
      setBook('okx', '99.9', '100.1');
      setTicker('okx', { bid: '99.9', ask: '100.1', mark: '100' });
      const c = client(U_EXEC);
      await marketBuy(c, '1');
      expect((await position(U_EXEC))?.position.qty).toBe(1);

      await conn().execute(sql`
        insert into hoko.exchange_accounts
          (id, user_id, exchange, status, credentials_ciphertext,
           dek_ciphertext, kms_key_id, simulated)
        values (${ACC_EXEC}, ${U_EXEC}, 'okx', 'active', 'x', 'x', 'test',
                false)`);
      const legId = crypto.randomUUID();
      await conn().execute(sql`
        insert into hoko.conditional_orders
          (id, user_id, exchange_account_id, exchange, market_type, symbol,
           kind, status, group_id, client_order_id, spec)
        values (${legId}, ${U_EXEC}, ${ACC_EXEC}, 'okx', 'perp', ${SYMBOL},
                'sl', 'triggered', ${crypto.randomUUID()},
                ${`hk1900${legId.slice(-6)}`},
                ${JSON.stringify({
                  kind: 'sl',
                  ratioPct: '100',
                  baseQty: '1',
                  positionSide: 'long',
                  marginMode: 'cross',
                  execution: { type: 'market' },
                  trigger: { source: 'perp_mark', price: '95' },
                })}::jsonb)`);

      // The price falls through the stop
      tick();
      setBook('okx', '94.9', '95.1');
      stubs.okx.setMark('95');
      const { ConditionalExecutor } = await import(
        '../apps/engine/src/conditional-orders/executor'
      );
      const executor = new ConditionalExecutor();
      // The executor's own client seam (as in last-stage-self-pending): the
      // account row carries no real ciphertext, so hand it the paper client
      // the decrypted paper credentials would build
      (executor as unknown as Record<string, unknown>).closeClientFor = () =>
        client(U_EXEC);
      const [leg] = (await conn().execute(
        sql`select * from hoko.conditional_orders where id = ${legId}`,
      )) as unknown as Record<string, unknown>[];
      const { schema } = await import('../packages/db/src/index');
      const [legRow] = await conn()
        .select()
        .from(schema.conditionalOrders)
        .where(eq(schema.conditionalOrders.id, legId));
      const [account] = await conn()
        .select()
        .from(schema.exchangeAccounts)
        .where(eq(schema.exchangeAccounts.id, ACC_EXEC));
      expect(leg).toBeDefined();
      if (!legRow || !account) throw new Error('rows missing');
      const out = await executor.executeClose({
        row: legRow,
        account,
        ratioPct: 100,
        execution: { type: 'market' } as never,
        attempt: 0,
        reason: 'sl',
      });
      expect(out).toMatchObject({ ok: true, placed: true });
      expect(await position(U_EXEC)).toBeNull();
      // The close went through the paper venue: a taker fill at the book
      const w = await walletOf(U_EXEC);
      const fills = await conn()
        .select()
        .from(paperFills)
        .where(and(eq(paperFills.walletId, w.id), eq(paperFills.side, 'sell')));
      expect(fills).toHaveLength(1);
      expect(Number(fills[0]?.price)).toBe(94.9);
    },
  );

  test('isolated liquidation: loss capped at the margin, reduce-only orders canceled', async () => {
    tick();
    setBook('okx', '99.9', '100.1');
    setTicker('okx', { bid: '99.9', ask: '100.1', mark: '100' });
    const c = client(U_ISO);
    await marketBuy(c, '1', { marginMode: 'isolated' });
    const before = await position(U_ISO);
    expect(before?.position).toMatchObject({
      marginMode: 'isolated',
      qty: 1,
      entryPrice: 100.1,
      isolatedMargin: 10.01,
    });
    const tp = await c.placeOrder({
      ref: refOf('okx'),
      side: 'sell',
      type: 'limit',
      price: '120',
      quantity: '1',
      reduceOnly: true,
      marginMode: 'isolated',
      clientOrderId: cloid(),
    });
    const w = await walletOf(U_ISO);
    const balanceBefore = await readBalance(conn(), w.id, w.epoch);
    await matcher.refresh({ subscribe: false });

    // Above the liquidation price (~90.45): nothing
    tick();
    setTicker('okx', { bid: '91', ask: '91.1', mark: '91' });
    await matcher.evaluateInstrument('okx', SYMBOL);
    expect(await position(U_ISO)).not.toBeNull();

    // A gap far through it: closed at mark, loss capped at 10.01
    tick();
    setTicker('okx', { bid: '85', ask: '85.1', mark: '85' });
    await matcher.evaluateInstrument('okx', SYMBOL);
    expect(await position(U_ISO)).toBeNull();
    const [closed] = await conn()
      .select()
      .from(paperPositions)
      .where(eq(paperPositions.id, before?.id ?? ''));
    expect(closed?.closeReason).toBe('liquidated');
    const liq = await conn()
      .select()
      .from(paperLedger)
      .where(
        and(
          eq(paperLedger.walletId, w.id),
          eq(paperLedger.type, 'liquidation'),
        ),
      );
    expect(liq.map((l) => Number(l.amount))).toEqual([-10.01]);
    expect(await readBalance(conn(), w.id, w.epoch)).toBeCloseTo(
      balanceBefore - 10.01,
      8,
    );
    const tpRow = await orderRow(tp.orderId);
    expect(tpRow?.status).toBe('canceled');
    expect(tpRow?.statusReason).toBe('liquidation');
    // The liquidation order + fill are visible to the fills / history reads
    const fills = await c.getFills({ since: 0 });
    expect(fills.some((f) => f.price === '85' && f.side === 'sell')).toBe(true);
    expect(logs.some((l) => l.includes('liquidated isolated'))).toBe(true);

    // A second pass books nothing more (idempotent)
    await matcher.evaluateInstrument('okx', SYMBOL);
    const again = await conn()
      .select()
      .from(paperLedger)
      .where(
        and(
          eq(paperLedger.walletId, w.id),
          eq(paperLedger.type, 'liquidation'),
        ),
      );
    expect(again).toHaveLength(1);
  });

  test('cross liquidation spans sources: one wallet, floored at 0', async () => {
    tick();
    for (const s of ['okx', 'bitget'] as const) {
      setBook(s, '99.9', '100', '100000');
      setTicker(s, { bid: '99.9', ask: '100', mark: '100' });
    }
    await marketBuy(client(U_CROSS, 'okx'), '400');
    await marketBuy(client(U_CROSS, 'bitget'), '400');
    expect((await position(U_CROSS, 'okx'))?.position.qty).toBe(400);
    expect((await position(U_CROSS, 'bitget'))?.position.qty).toBe(400);
    await matcher.refresh({ subscribe: false });

    // The OKX-priced position alone loses 8,000 of the 10,000: not enough
    tick();
    setTicker('okx', { bid: '80', ask: '80.1', mark: '80' });
    await matcher.evaluateInstrument('okx', SYMBOL);
    expect(await position(U_CROSS, 'okx')).not.toBeNull();

    // The Bitget-priced one tips the shared wallet: both close
    tick();
    setTicker('bitget', { bid: '85', ask: '85.1', mark: '85' });
    await matcher.evaluateInstrument('bitget', SYMBOL);
    expect(await position(U_CROSS, 'okx')).toBeNull();
    expect(await position(U_CROSS, 'bitget')).toBeNull();
    const w = await walletOf(U_CROSS);
    // Never owes money: the shortfall was absorbed
    expect(await readBalance(conn(), w.id, w.epoch)).toBe(0);
    const reasons = await conn()
      .select({ r: paperPositions.closeReason })
      .from(paperPositions)
      .where(eq(paperPositions.walletId, w.id));
    expect(reasons.map((x) => x.r)).toEqual(['liquidated', 'liquidated']);
  });

  test('funding settles once per fundingTs, with the settled rate', async () => {
    tick();
    setBook('okx', '99.9', '100.1');
    setTicker('okx', { bid: '99.9', ask: '100.1', mark: '100' });
    await marketBuy(client(U_FUND), '1');
    await matcher.refresh({ subscribe: false });
    const fundingTs = clock + 30_000;
    // Predicted 0.0003 before the settlement…
    stubs.okx.setFunding('0.0003', fundingTs);
    await matcher.fundingRound();
    // …the venue settled at 0.0001 and moved on to the next period
    tick();
    stubs.okx.setFunding('0.0002', fundingTs + 8 * 3_600_000, '0.0001');
    await matcher.fundingRound();
    const w = await walletOf(U_FUND);
    const rows = async () =>
      conn()
        .select()
        .from(paperLedger)
        .where(
          and(eq(paperLedger.walletId, w.id), eq(paperLedger.type, 'funding')),
        );
    // A long pays: 1 × 100 × 0.0001
    expect((await rows()).map((r) => Number(r.amount))).toEqual([-0.01]);

    // The same settlement again (another instance, a retry): nothing new
    const booked = await matcher.settleFundingAt('okx', SYMBOL, {
      fundingTs,
      rate: 0.0001,
      markPrice: 100,
    });
    expect(booked).toBe(0);
    await matcher.fundingRound();
    expect(await rows()).toHaveLength(1);
  });

  test('downtime replay fires a stop the price passed while the engine was down', async () => {
    tick();
    setBook('okx', '99.9', '100.1');
    setTicker('okx', { bid: '99.9', ask: '100.1', mark: '100' });
    const c = client(U_REPLAY);
    const entry = await marketBuy(c, '1', {
      attached: {
        takeProfit: {
          triggerPrice: '110',
          source: 'last',
          execution: 'market',
        },
        stopLoss: { triggerPrice: '95', source: 'last', execution: 'market' },
      },
    });
    const legs = await conn()
      .select()
      .from(paperOrders)
      .where(eq(paperOrders.parentOrderId, entry.orderId));
    const sl = legs.find((l) => l.tpslRole === 'sl');
    const tp = legs.find((l) => l.tpslRole === 'tp');
    if (!sl || !tp) throw new Error('legs missing');

    // The engine last saw this minute, then went down for 15 minutes
    const minute = Math.floor(clock / 60_000) * 60_000;
    await conn()
      .delete(paperMarketCursors)
      .where(eq(paperMarketCursors.symbol, SYMBOL));
    await advanceMarketCursor(conn(), 'okx', SYMBOL, minute);
    const candles: Candle[] = [];
    for (let i = 1; i <= 15; i++) {
      // Minute 7 dips through the stop; minute 12 would reach the TP
      const low = i === 7 ? '94' : '99';
      const high = i === 12 ? '111' : '101';
      candles.push({
        ts: minute + i * 60_000,
        open: '100',
        high,
        low,
        close: '100',
        volume: '1',
      });
    }
    stubs.okx.setCandles(candles);
    tick(16 * 60_000);
    await matcher.refresh({ subscribe: false });
    await matcher.replayDowntime();

    expect(await position(U_REPLAY)).toBeNull();
    const slRow = await orderRow(sl.id);
    expect(slRow?.status).toBe('filled');
    expect(Number(slRow?.avgFillPrice)).toBe(95);
    const [fill] = await conn()
      .select()
      .from(paperFills)
      .where(eq(paperFills.orderId, sl.id));
    expect(fill?.ts.getTime()).toBe(minute + 7 * 60_000);
    // Its OCO sibling went with it; the later TP touch changed nothing
    expect((await orderRow(tp.id))?.status).toBe('canceled');
    // The cursor moved to the replayed end
    const cursor = await readMarketCursor(conn(), 'okx', SYMBOL);
    expect(cursor).toBe(Math.floor(clock / 60_000) * 60_000);
  });
});
