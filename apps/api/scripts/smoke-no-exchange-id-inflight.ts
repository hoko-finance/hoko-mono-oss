/**
 * Smoke test: both cancel paths for **in-flight rows with no exchange order
 * id** (#539).
 *
 * The local row is in flight but `exchange_order_id` is empty — the order
 * result is unknown (ack_unknown) or the id write-back was lost. Normally the
 * api's activity sync fills the id back by clientOrderId every 60s; when api
 * is down or sync keeps failing, these two engine paths are the only
 * fallback:
 *
 * S1 ttlScan's expired rows without an order id (`ttlExpireOrphan` →
 *    `cancelLocalOrderByClientId`): filled on the exchange, the cancel returns
 *    OrderGone, and the order query by clientOrderId hits a **transient
 *    failure**. Before the fix: a bare catch treated it as "never accepted",
 *    writing the local row expired with filled qty 0, losing the fill
 *    forever. Criterion: when the query fails the row stays in flight and the
 *    filled qty is untouched; after the fault is removed, the next round
 *    writes back the real fill.
 * S2 Timed close whose source order has no order id and is **already
 *    filled** on the exchange:
 *    Before the fix: cancel only ran if `src.exchangeOrderId &&` → the whole
 *    section was skipped, the stale filled qty 0 was read → closed out as
 *    `nothing_filled`, and nobody closed the position already bought.
 *    Criterion: cancel / read back by clientOrderId gets the real filled qty,
 *    closes by it, position goes to zero.
 * S3 Timed close whose source order has no order id and is **still resting**
 *    on the exchange (a GTC buy far from the book):
 *    Before the fix: the cancel was skipped → that buy order stayed alive on
 *    the exchange after the timed close "completed" (the shape audit R4-5
 *    guards against). Criterion: after the scheduled time the order is gone
 *    from the exchange.
 *
 * Method: in-process monitor (no start, no poll), driving only rows created
 * this run; **manually recreate the window** (set the local row to "in
 * flight, no order id, filled 0"); fault injection is at the **adapter
 * layer** (wrapping that exchange factory's `createPrivateClient` so only the
 * named clientOrderId's order query fails), so the same script run as is on
 * pre-fix main serves as the control group.
 *
 * Safety boundaries same as smoke-timed-close-gone-unverified: must name
 * `--account`, runs only on simulated=true rows; only picks contracts with no
 * position / resting orders on the account that can be opened and closed;
 * stop any external engine before running; cleanup converges only by "this
 * account + this contract + ids recorded this run".
 * Before the fix S1 sends an "委托到期" (Order expired) notification (demo
 * trading account; part of the control group).
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-no-exchange-id-inflight.ts \
 *         --account=<exchange_accounts.id> [--exchange=okx|deribit] [--only=S1|S2|S3]
 */
import { schema } from '@hoko/db';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, eq, inArray } from 'drizzle-orm';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import type { AccountRow } from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncOptionActivity } from '../src/lib/option-activity';
import {
  closeOptionPosition,
  optionAdapterConfig,
  optionPriceTick,
  placeProOptionOrder,
  resolveOptionAccount,
} from '../src/lib/option-order';

const { conditionalOrders, exchangeAccounts, orders } = schema;

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const EXCHANGE = (arg('exchange') ?? 'okx') as 'okx' | 'deribit';
const ACCOUNT_ID = arg('account');
const ONLY = arg('only');

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const j = (v: unknown) => JSON.stringify(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * OKX demo trading often returns 50004 timeout: retry reads before drawing a
 * conclusion
 */
async function retry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 4; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      console.log(
        `  （${label} 第 ${i + 1} 次失败：${e instanceof Error ? e.message : e}，重试）`,
      );
      await sleep(1_500);
    }
  }
  throw last;
}

if (!ACCOUNT_ID) {
  console.error('需要 --account=<uuid>（凭据取自 exchange_accounts 行）');
  process.exit(1);
}
const account = (await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.simulated, true),
    eq(exchangeAccounts.status, 'active'),
  ),
})) as AccountRow | undefined;
// Redundant assertion: the query already includes simulated=true; this is the
// last gate for never running on live
if (account?.simulated !== true) {
  console.error('账户不存在 / 不是模拟盘 / 未激活');
  process.exit(1);
}
const userId = account.userId;
const resolved = await resolveOptionAccount(userId, EXCHANGE, account.id);
if ('ok' in resolved) {
  console.error(j(resolved));
  process.exit(1);
}

// ---------- Adapter-layer fault injection: only the named clientOrderId's
// order query fails ----------
/**
 * The injection point is the factory, not executor: before the fix
 * `cancelLocalOrderByClientIdIn` called `privateClientFor` directly, with no
 * replaceable instance method; the factory is a singleton within the process,
 * engine and api get the same one, so both versions of the code pass through
 * here.
 */
const failGetOrderFor = new Set<string>();
let injectedHits = 0;
{
  const factory = getAdapter(EXCHANGE) as unknown as {
    createPrivateClient: (...a: unknown[]) => Record<string, unknown>;
  };
  const orig = factory.createPrivateClient.bind(factory);
  factory.createPrivateClient = (...a: unknown[]) => {
    const c = orig(...a);
    const getOrder = (c.getOrder as (...x: unknown[]) => Promise<unknown>).bind(
      c,
    );
    c.getOrder = (ref: unknown, id: { clientOrderId?: string }) => {
      if (id?.clientOrderId && failGetOrderFor.has(id.clientOrderId)) {
        injectedHits += 1;
        return Promise.reject(
          new Error('smoke #539 injected getOrder timeout'),
        );
      }
      return getOrder(ref, id);
    };
    return c;
  };
}
const client = getAdapter(EXCHANGE).createPrivateClient(
  resolved.credentials,
  optionAdapterConfig(EXCHANGE),
);
const pub = getPublicClient(EXCHANGE, { simulated: true });
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} ===\n`);

// ---------- Pick a contract: a BTC call that's clean on the account and can
// be opened and closed ----------
const dirty = new Set<string>();
for (const p of await retry('查仓', () => client.getPositions('option'))) {
  if (Number(p.quantity) !== 0) dirty.add(p.ref.symbol);
}
for (const o of await retry('查挂单', () => client.getOpenOrders('option'))) {
  dirty.add(o.ref.symbol);
}
const index = Number(await pub.getIndexPrice('BTC'));
const now = Date.now();
const cands = (await pub.getInstruments('option')).filter((i) => {
  const [u, , k, cp] = i.ref.symbol.split('-');
  const exp = i.option?.expiryTs ?? 0;
  const strike = Number(k);
  return (
    u === 'BTC' &&
    cp === 'C' &&
    !dirty.has(i.ref.symbol) &&
    exp - now > 5 * 86_400_000 &&
    exp - now < 200 * 86_400_000 &&
    strike > index * 0.8 &&
    strike < index * 4
  );
});
type Picked = {
  symbol: string;
  expiryTs: number;
  tick: number;
  tickSteps: { abovePrice: number; tickSize: number }[];
  bid: number;
};
let picked: Picked | undefined;
const expiries = [...new Set(cands.map((i) => i.option?.expiryTs ?? 0))]
  .sort((a, b) => a - b)
  .slice(0, 3);
for (const exp of expiries) {
  if (picked) break;
  const chain = await pub
    .getOptionChain('BTC', exp, 'coin')
    .catch(() => undefined);
  const quotes = (chain?.quotes ?? [])
    .filter((q) => cands.some((c) => c.ref.symbol === q.ref.symbol))
    .map((q) => ({
      q,
      bid: Number((q.bid as { price?: string } | undefined)?.price ?? 0),
      ask: Number((q.ask as { price?: string } | undefined)?.price ?? 0),
    }))
    .filter((x) => x.bid > 0 && x.ask > 0)
    .sort(
      (a, b) =>
        Math.abs(Number(a.q.ref.symbol.split('-')[2]) - index) -
        Math.abs(Number(b.q.ref.symbol.split('-')[2]) - index),
    );
  for (const cand of quotes.slice(0, 24)) {
    const band = pub.getPriceLimit
      ? await pub.getPriceLimit(cand.q.ref).catch(() => undefined)
      : undefined;
    const minSell = Number(
      (band as { minSell?: string } | undefined)?.minSell ?? 0,
    );
    const maxBuy = Number(
      (band as { maxBuy?: string } | undefined)?.maxBuy ?? 0,
    );
    const openable = !(maxBuy > 0) || cand.ask <= maxBuy;
    const closable = !(minSell > 0) || cand.bid >= minSell;
    if (!openable || !closable) continue;
    const inst = cands.find((c) => c.ref.symbol === cand.q.ref.symbol);
    if (!inst) continue;
    picked = {
      symbol: inst.ref.symbol,
      expiryTs: exp,
      tick: Number(inst.tickSize),
      tickSteps: (inst.tickSizeSteps ?? []).map((st) => ({
        abovePrice: Number(st.abovePrice),
        tickSize: Number(st.tickSize),
      })),
      bid: cand.bid,
    };
    break;
  }
}
if (!picked) {
  console.error(`没找到能开也能平的干净合约 cands=${cands.length}`);
  process.exit(1);
}
const P = picked;
const ref = {
  exchange: EXCHANGE,
  marketType: 'option' as const,
  symbol: P.symbol,
};
console.log(`合约 ${P.symbol}（跳过账户上已有仓位/挂单的 ${dirty.size} 张）`);

const tickAt = (p: number) =>
  optionPriceTick({ tickSize: P.tick, tickSizeSteps: P.tickSteps }, p) ||
  P.tick;
const toTick = (p: number, dir: 'floor' | 'ceil') => {
  const t = tickAt(p);
  const steps =
    dir === 'ceil' ? Math.ceil(p / t - 1e-9) : Math.floor(p / t + 1e-9);
  const decs = String(t).includes('e')
    ? 8
    : (String(t).split('.')[1]?.length ?? 4);
  return (Math.max(steps, 1) * t)
    .toFixed(decs)
    .replace(/0+$/, '')
    .replace(/\.$/, '');
};
/**
 * A buy price certain to cross the book: min(maxBuy, max(ask×1.05, minSell)),
 * same as smoke-option-order-types
 */
async function crossingBuyPx(): Promise<string> {
  const bk = await pub.getOrderBook(ref, 5);
  const bestAsk = Number(bk.asks?.[0]?.[0] ?? 0);
  let want = bestAsk * 1.05;
  let cap = bestAsk * 1.1;
  const band = pub.getPriceLimit
    ? await pub.getPriceLimit(ref).catch(() => undefined)
    : undefined;
  const maxBuy = Number((band as { maxBuy?: string } | undefined)?.maxBuy ?? 0);
  const minSell = Number(
    (band as { minSell?: string } | undefined)?.minSell ?? 0,
  );
  if (minSell > 0) want = Math.max(want, minSell);
  if (maxBuy > 0) cap = maxBuy;
  return toTick(Math.min(want, cap), 'ceil');
}
/**
 * A buy price far from the book that rests without filling (40% of the best
 * bid; the limit band only constrains the buy-price cap and sell-price floor)
 */
function restingBuyPx(): string {
  return toTick(P.bid * 0.4, 'ceil');
}

async function livePosition(): Promise<number> {
  const ps = await retry('查仓', () => client.getPositions('option'));
  return ps
    .filter((p) => p.ref.symbol === P.symbol)
    .reduce((s, p) => s + Number(p.quantity), 0);
}
async function liveOpenOrders(): Promise<{ orderId: string }[]> {
  const os = await retry('查挂单', () => client.getOpenOrders('option'));
  return os.filter((o) => o.ref.symbol === P.symbol);
}

// ---------- In-process monitor (no start, no poll; drives only this run's
// rows) ----------
const executor = new ConditionalExecutor();
const monitor = new ConditionalOrderMonitor(new PriceBus(), executor);
type OrderRow = typeof orders.$inferSelect;
type Tracked = {
  row: typeof conditionalOrders.$inferSelect;
  state: Record<string, unknown>;
  unsubs: (() => void)[];
  executing: boolean;
  lastStatePersist: number;
  cycleAttempts: number;
  rearms: number;
  rearmUntil: number;
  entryWaits: number;
  retryTimer?: ReturnType<typeof setTimeout>;
};
const m = monitor as unknown as {
  tracked: Map<string, Tracked>;
  inflight: Set<Promise<void>>;
  fire(t: Tracked, a: AccountRow): void;
  /** The TTL sweeper the monitor owns (order-ttl-sweeper.ts, #1482) */
  ttlSweeper: {
    ttlExpireOrphan(row: OrderRow, a: AccountRow): Promise<void>;
  };
};

const createdConditionals: string[] = [];
const createdOrders: string[] = [];
const trackedRows: Tracked[] = [];

/** Place an order (product path); returns the local row */
async function buy(
  label: string,
  req: Record<string, unknown>,
): Promise<OrderRow | undefined> {
  const r = await placeProOptionOrder(userId, {
    exchange: EXCHANGE,
    underlying: 'BTC',
    settle: 'coin',
    expiryTs: P.expiryTs,
    symbol: P.symbol,
    quantity: EXCHANGE === 'deribit' ? '0.1' : '1',
    ...req,
  } as never);
  if (!r.ok || 'scheduled' in r) {
    check(`${label} 下单受理`, false, j(r));
    return undefined;
  }
  const id = (r.result as { orderId: string }).orderId;
  createdOrders.push(id);
  return db.query.orders.findFirst({ where: eq(orders.id, id) });
}

/**
 * Manually recreate the window: flip the local row back to "in flight, no
 * order id, filled 0"
 */
async function stripExchangeId(
  id: string,
  extra: Partial<OrderRow> = {},
): Promise<OrderRow | undefined> {
  await db
    .update(orders)
    .set({
      status: 'open',
      exchangeOrderId: null,
      filledQuantity: '0',
      avgFillPrice: null,
      ...extra,
    })
    .where(eq(orders.id, id));
  return db.query.orders.findFirst({ where: eq(orders.id, id) });
}

async function timedCloseOf(orderId: string) {
  return db.query.conditionalOrders.findFirst({
    where: and(
      eq(conditionalOrders.sourceOrderId, orderId),
      eq(conditionalOrders.kind, 'timed_close'),
    ),
  });
}

async function fireTimedClose(
  tc: typeof conditionalOrders.$inferSelect,
): Promise<Tracked> {
  const t: Tracked = {
    row: tc,
    state: (tc.state ?? {}) as Record<string, unknown>,
    unsubs: [],
    executing: false,
    lastStatePersist: 0,
    cycleAttempts: 0,
    rearms: 0,
    rearmUntil: 0,
    entryWaits: 0,
  };
  m.tracked.set(tc.id, t);
  trackedRows.push(t);
  m.fire(t, account as AccountRow);
  // Backoff retry (if any) waits up to 45s to settle
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await Promise.allSettled([...m.inflight]);
    const row = await db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, tc.id),
    });
    if (row?.status !== 'triggered' && row?.status !== 'active') break;
    await sleep(1_000);
  }
  await Promise.allSettled([...m.inflight]);
  return t;
}

/**
 * Clean up this contract's position and this run's resting orders (touches
 * only this contract and orders recorded this run)
 */
async function flatten(label: string): Promise<void> {
  for (const o of await liveOpenOrders()) {
    const mine = await db.query.orders.findFirst({
      where: and(
        eq(orders.exchangeOrderId, o.orderId),
        inArray(orders.id, createdOrders.length ? createdOrders : ['-']),
      ),
    });
    if (!mine) continue;
    await client
      .cancelOrder(ref, { orderId: o.orderId })
      .catch((e: Error) => console.log(`  撤单 ${o.orderId}: ${e.message}`));
  }
  const left = await livePosition().catch(() => 0);
  if (left > 0) {
    const r = await closeOptionPosition(userId, {
      exchange: EXCHANGE,
      symbol: P.symbol,
      positionSide: 'long',
      baseQty: String(left),
      execution: 'market',
    });
    console.log(`  （${label} 收尾平仓 ${left}: ${r.ok ? 'ok' : j(r)}）`);
  }
  await syncOptionActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  }).catch(() => {});
}

// =====================================================================
async function scenarioS1(): Promise<void> {
  console.log(
    '\n--- S1 ttlScan 无单号到期行：已成交 + 撤单 OrderGone + 按 clientOrderId 查单暂时失败 ---',
  );
  const row0 = await buy('S1', {
    priceOption: 'custom',
    customPrice: await crossingBuyPx(),
    orderType: 'limit',
    timeInForce: 'ioc',
  });
  if (!row0) return;
  const bought = Number(row0.filledQuantity ?? 0);
  check('S1 前提：买入成交', bought > 0, `filled=${row0.filledQuantity}`);
  if (!(bought > 0)) return;
  // Window: no order id, in flight, filled 0, TTL long expired
  const row = await stripExchangeId(row0.id, {
    ttlMinutes: 1,
    createdAt: new Date(Date.now() - 10 * 60_000),
  });
  if (!row) return;
  failGetOrderFor.add(row.clientOrderId);
  injectedHits = 0;
  await m.ttlSweeper.ttlExpireOrphan(row, account as AccountRow);
  const a = await db.query.orders.findFirst({ where: eq(orders.id, row.id) });
  check(
    'S1 注入的查单故障打到了（场景前提）',
    injectedHits > 0,
    `hits=${injectedHits}`,
  );
  check(
    'S1a 查单失败时不当成「从未受理」：行保持在途、成交量不动',
    a?.status === 'open' && a.exchangeOrderId === null,
    `status=${a?.status} filled=${a?.filledQuantity} exOrdId=${a?.exchangeOrderId}`,
  );

  failGetOrderFor.delete(row.clientOrderId);
  /**
   * Call the next round only if **ttlScan would really select it**: it only
   * picks rows that are in flight, without an order id, and past TTL. If the
   * previous round already wrote the row terminal, the real sweep won't touch
   * it again — calling the handler directly would "rescue" it, a false green
   * of the smoke test's own making (the first version went green that way
   * once).
   */
  const eligible =
    a !== undefined &&
    ['pending', 'open', 'partiallyFilled'].includes(a.status) &&
    a.exchangeOrderId === null;
  if (eligible) await m.ttlSweeper.ttlExpireOrphan(a, account as AccountRow);
  const b = await db.query.orders.findFirst({ where: eq(orders.id, row.id) });
  check(
    'S1b 故障撤掉后下一轮按真实成交回写（单号 + 成交量）',
    eligible &&
      b?.status === 'filled' &&
      Number(b.filledQuantity) === bought &&
      Boolean(b.exchangeOrderId),
    eligible
      ? `status=${b?.status} filled=${b?.filledQuantity} vs ${bought} exOrdId=${b?.exchangeOrderId}`
      : `上一轮已写成 ${a?.status}，ttlScan 不会再选中它：成交 ${bought} 永久丢失`,
  );
  await flatten('S1');
}

async function scenarioS2(): Promise<void> {
  console.log('\n--- S2 定时平仓：源单无单号、交易所侧已成交 ---');
  const row0 = await buy('S2', {
    priceOption: 'custom',
    customPrice: await crossingBuyPx(),
    orderType: 'limit',
    timeInForce: 'ioc',
    closeAt: Date.now() + 3600_000,
  });
  if (!row0) return;
  const bought = Number(row0.filledQuantity ?? 0);
  const tc = await timedCloseOf(row0.id);
  if (tc) createdConditionals.push(tc.id);
  check(
    'S2 前提：买入成交且 timed_close 已建',
    bought > 0 && tc?.status === 'active',
    `filled=${row0.filledQuantity} tc=${tc?.status}`,
  );
  if (!tc || !(bought > 0)) return;
  await stripExchangeId(row0.id);
  await fireTimedClose(tc);
  const after = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, tc.id),
  });
  const kids = await db.query.orders.findMany({
    where: eq(orders.conditionalOrderId, tc.id),
  });
  const closed = kids.reduce((s, k) => s + Number(k.filledQuantity ?? 0), 0);
  check(
    'S2 定时平仓没有按旧成交量 0 收口',
    after?.status === 'done' && after.error !== 'nothing_filled',
    `status=${after?.status} error=${after?.error ?? ''}`,
  );
  check(
    'S2 平仓子单成交量 = 买入量',
    Math.abs(closed - bought) < 1e-9,
    `closed=${closed} vs ${bought}`,
  );
  await sleep(1_500);
  const pos = await livePosition();
  check('S2 交易所侧仓位归零', pos === 0, `qty=${pos}`);
  await flatten('S2');
}

async function scenarioS3(): Promise<void> {
  console.log(
    '\n--- S3 定时平仓：源单无单号、交易所侧仍挂着（远离盘口的 GTC 买单） ---',
  );
  const row0 = await buy('S3', {
    priceOption: 'custom',
    customPrice: restingBuyPx(),
    orderType: 'limit',
    closeAt: Date.now() + 3600_000,
  });
  if (!row0) return;
  const tc = await timedCloseOf(row0.id);
  if (tc) createdConditionals.push(tc.id);
  const liveBefore = await liveOpenOrders();
  check(
    'S3 前提：买单挂在交易所上且 timed_close 已建',
    liveBefore.some((o) => o.orderId === row0.exchangeOrderId) &&
      tc?.status === 'active',
    `open=${liveBefore.length} tc=${tc?.status}`,
  );
  if (!tc) return;
  await stripExchangeId(row0.id);
  await fireTimedClose(tc);
  const after = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, tc.id),
  });
  const liveAfter = await liveOpenOrders();
  const src = await db.query.orders.findFirst({
    where: eq(orders.id, row0.id),
  });
  check(
    'S3 到点后买单已不在交易所上（先停止继续买入）',
    !liveAfter.some((o) => o.orderId === row0.exchangeOrderId),
    `仍挂着 ${liveAfter.length} 张`,
  );
  check(
    'S3 零成交按 nothing_filled 收口、源单本地收成终态',
    after?.status === 'done' &&
      after.error === 'nothing_filled' &&
      src?.status === 'canceled',
    `tc=${after?.status}/${after?.error ?? ''} src=${src?.status} exOrdId=${src?.exchangeOrderId}`,
  );
  await flatten('S3');
}

try {
  const all = { S1: scenarioS1, S2: scenarioS2, S3: scenarioS3 };
  if (ONLY) {
    const one = all[ONLY as keyof typeof all];
    if (!one) throw new Error(`--only 只认 S1 / S2 / S3，收到 ${ONLY}`);
    await one();
  } else {
    await scenarioS1();
    await scenarioS2();
    await scenarioS3();
  }
} finally {
  console.log('\n--- 收尾（只动本账户 + 本合约 + 本次记下的 id） ---');
  failGetOrderFor.clear();
  for (const t of trackedRows) if (t.retryTimer) clearTimeout(t.retryTimer);
  await Promise.allSettled([...m.inflight]);
  if (createdConditionals.length) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(
        and(
          inArray(conditionalOrders.id, createdConditionals),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      );
  }
  await flatten('收尾').catch((e) => console.log(`  收尾失败 ${e}`));
  /**
   * Rows whose order id this run erased, if still "in flight, no order id"
   * (S2/S3 end up like this when the control group runs pre-fix code): api
   * reconciliation deliberately skips id-less rows created less than 60s ago
   * (ACK_GRACE_MS, so an order just placed whose ack hasn't been written back
   * isn't misjudged as not found), and the sync above most likely fell inside
   * that window. Wait out the window and run the product-path sync once more,
   * so it fills back the order id and fill by clientOrderId, leaving no dirty
   * rows.
   */
  const stuck = createdOrders.length
    ? (
        await db.query.orders.findMany({
          where: inArray(orders.id, createdOrders),
        })
      ).filter(
        (o) =>
          ['pending', 'open', 'partiallyFilled'].includes(o.status) &&
          o.exchangeOrderId === null,
      )
    : [];
  if (stuck.length) {
    const wait = Math.max(
      ...stuck.map((o) => o.createdAt.getTime() + 65_000 - Date.now()),
      0,
    );
    console.log(
      `  ${stuck.length} 行仍无单号在途，等 ${Math.ceil(wait / 1000)}s 过对账宽限窗再同步`,
    );
    await sleep(wait);
    await syncOptionActivity(userId, EXCHANGE, {
      force: true,
      accountId: account.id,
    }).catch(() => {});
  }
  const leftRows = createdOrders.length
    ? (
        await db.query.orders.findMany({
          where: inArray(orders.id, createdOrders),
        })
      ).filter((o) => ['pending', 'open', 'partiallyFilled'].includes(o.status))
    : [];
  const posEnd = await livePosition().catch(() => Number.NaN);
  const openEnd = await liveOpenOrders().catch(() => []);
  check(
    '收尾：本合约无仓位、无挂单、本次的本地行无在途',
    posEnd === 0 && openEnd.length === 0 && leftRows.length === 0,
    `pos=${posEnd} open=${openEnd.length} 在途行=${leftRows.map((o) => o.id).join(',') || 0} orders=${createdOrders.join(',')}`,
  );
  await client.close().catch(() => {});
}

console.log(`\n=== ${pass} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
