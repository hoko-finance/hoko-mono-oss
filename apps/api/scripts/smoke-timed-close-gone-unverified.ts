/**
 * Smoke test: when a timed close's source-order cancel hits OrderGone **and
 * the read-back fails**, it must not be closed out as "nothing filled" (#520).
 *
 * Regression shape: at the scheduled time engine first cancels the source
 * order's unfilled remainder. The source order happens to be fully filled
 * already → the exchange returns OrderGone → executor reads back the filled
 * qty; when the read-back also failed it used to return 'gone' anyway, and
 * monitor then read the local filled_quantity (reconciliation hadn't caught
 * up; stale value 0) → `nothing_filled` → done. timed_close is terminal, so
 * the position already bought is never closed by anyone.
 *
 * Method (in-process monitor, tracking only the one timed_close created this
 * run; no full-DB poll):
 * 1. Buy 1 option contract via the product path (crossing IOC) with closeAt,
 *    yielding a same-group timed_close;
 * 2. **Manually recreate the window**: flip the local source order back to
 *    "in flight, filled 0" — i.e. the moment "filled on the exchange,
 *    reconciliation not yet caught up" (AGENTS.md: smoke tests must construct
 *    the window by hand, otherwise they're no-ops);
 * 3. Inject a fault into this process's executor read-back
 *    (`readBackOrderOrThrow` always throws) and fire this timed_close
 *    directly: the cancel really hits the exchange and really returns
 *    OrderGone; the read-back fails by injection;
 * 4. Criterion A: the row stays triggered, lastError = source_fill_unverified,
 *    no close order placed — **before the fix it closed out as done /
 *    nothing_filled here** (a control run on pre-fix main should be red);
 * 5. Remove the fault and wait for the backoff retry: cancel again →
 *    OrderGone → read-back succeeds and writes back the real filled qty →
 *    close by it;
 *    Criterion B: row done, source order filled qty written back, close child
 *    order qty = bought qty, exchange-side position at zero.
 *
 * Safety boundaries:
 * - Must name `--account=<uuid>`; runs only on simulated=true rows, asserted
 *   before running;
 * - Only picks contracts with **no position / resting orders on the
 *   account**, and only ones that "can be opened and closed" (lower edge of
 *   the limit band not above the best bid; see the contract-selection comment
 *   in smoke-option-order-types);
 * - **Stop any external engine before running**: this script writes real
 *   conditional_orders rows, and a resident engine's poll would compete to
 *   execute them (closeAt is an hour out, so poll normally won't trigger it,
 *   but triggered rows in the retry window get picked up by the crash-recovery
 *   branch);
 * - Cleanup converges only by "this account + this contract + ids recorded
 *   this run": cancel this run's conditional order rows, close the contract's
 *   remaining position (the startup gate guarantees the contract had no
 *   position to begin with).
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-timed-close-gone-unverified.ts \
 *         --account=<exchange_accounts.id> [--exchange=okx|deribit]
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
  console.error(
    '需要 --account=<uuid>（凭据取自 exchange_accounts 行，不指认会落到别的账户上）',
  );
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

const toTickCeil = (p: number) => {
  const t =
    optionPriceTick({ tickSize: P.tick, tickSizeSteps: P.tickSteps }, p) ||
    P.tick;
  const steps = Math.ceil(p / t - 1e-9);
  const decs = String(t).includes('e')
    ? 8
    : (String(t).split('.')[1]?.length ?? 4);
  return (steps * t).toFixed(decs).replace(/0+$/, '').replace(/\.$/, '');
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
  return toTickCeil(Math.min(want, cap));
}

async function livePosition(): Promise<number> {
  const ps = await retry('查仓', () => client.getPositions('option'));
  return ps
    .filter((p) => p.ref.symbol === P.symbol)
    .reduce((s, p) => s + Number(p.quantity), 0);
}

// ---------- In-process monitor (no start, no poll; drives only this run's
// one row) ----------
const executor = new ConditionalExecutor();
const monitor = new ConditionalOrderMonitor(new PriceBus(), executor);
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
};
const ex = executor as unknown as {
  readBackOrderOrThrow: (...a: unknown[]) => Promise<unknown>;
};

const createdConditionals: string[] = [];
let sourceOrderId: string | undefined;
let tracked: Tracked | undefined;
const originalReadBack = ex.readBackOrderOrThrow;

try {
  // —— 1. Buy + timed close (product path) ——
  console.log('\n--- 1. IOC 穿越买入 1 张，带 closeAt（一小时后） ---');
  const buy = await placeProOptionOrder(userId, {
    exchange: EXCHANGE,
    underlying: 'BTC',
    settle: 'coin',
    expiryTs: P.expiryTs,
    symbol: P.symbol,
    quantity: EXCHANGE === 'deribit' ? '0.1' : '1',
    priceOption: 'custom',
    customPrice: await crossingBuyPx(),
    orderType: 'limit',
    timeInForce: 'ioc',
    closeAt: Date.now() + 3600_000,
  } as never);
  if (!buy.ok || 'scheduled' in buy) throw new Error(`买入失败 ${j(buy)}`);
  const res = buy.result as { orderId: string; filledQuantity?: string };
  sourceOrderId = res.orderId;
  check(
    '买入成交',
    Number(res.filledQuantity ?? 0) > 0,
    `filled=${res.filledQuantity}`,
  );

  const tc = await db.query.conditionalOrders.findFirst({
    where: and(
      eq(conditionalOrders.sourceOrderId, res.orderId),
      eq(conditionalOrders.kind, 'timed_close'),
    ),
  });
  if (tc) createdConditionals.push(tc.id);
  check(
    '同组 timed_close 已建且 active',
    tc?.status === 'active',
    `${tc?.id} ${tc?.status}`,
  );
  if (!tc) throw new Error('没有 timed_close 行');
  const src0 = await db.query.orders.findFirst({
    where: eq(orders.id, res.orderId),
  });
  check(
    '源单有交易所单号（到点会真去撤）',
    Boolean(src0?.exchangeOrderId),
    `${src0?.exchangeOrderId} status=${src0?.status} filled=${src0?.filledQuantity}`,
  );
  /**
   * The baseline is the **local row's** filled qty (in base units): the ack's
   * filledQuantity is in contracts (OKX 1 contract = 0.01 BTC), so comparing
   * it to the local row and close child order would be off by a multiplier.
   */
  const boughtBase = Number(src0?.filledQuantity ?? 0);
  if (!(boughtBase > 0)) throw new Error('没成交，场景不成立');
  const posBefore = await livePosition();
  check('交易所侧已有仓位', posBefore > 0, `qty=${posBefore}`);

  // —— 2. Manually recreate the window: filled on the exchange, still in
  // flight locally with a stale filled qty ——
  await db
    .update(orders)
    .set({ status: 'open', filledQuantity: '0', avgFillPrice: null })
    .where(eq(orders.id, res.orderId));

  // —— 3. Inject the read-back fault, fire ——
  console.log('\n--- 2. 回读注入故障后触发定时平仓（撤单真打交易所） ---');
  let injected = 0;
  ex.readBackOrderOrThrow = async () => {
    injected += 1;
    throw new Error('smoke #520 injected read-back failure');
  };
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
  tracked = t;
  m.fire(t, account);
  await Promise.allSettled([...m.inflight]);
  // Remove the fault before asserting: the retry timer fires 1.6s later at the
  // earliest, and the round after that must be able to read
  ex.readBackOrderOrThrow = originalReadBack;

  const afterA = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, tc.id),
  });
  const kidsA = await db.query.orders.findMany({
    where: eq(orders.conditionalOrderId, tc.id),
  });
  check(
    '注入的回读故障打到了（场景前提）',
    injected > 0,
    `回读 ${injected} 次`,
  );
  check(
    'A 回读失败不收口：行停在 triggered、lastError=source_fill_unverified',
    afterA?.status === 'triggered' &&
      (afterA.state as { lastError?: string } | null)?.lastError ===
        'source_fill_unverified',
    `status=${afterA?.status} error=${afterA?.error ?? ''} lastError=${(afterA?.state as { lastError?: string } | null)?.lastError ?? ''}`,
  );
  check(
    'A 没有按旧成交量 0 下单或收口',
    kidsA.length === 0,
    `子单 ${kidsA.length}`,
  );

  // —— 4. Backoff retry: real read-back → close by the real filled qty ——
  console.log('\n--- 3. 故障撤掉，等退避重试按真实成交量平仓 ---');
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await sleep(1_000);
    await Promise.allSettled([...m.inflight]);
    const row = await db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, tc.id),
    });
    if (row?.status !== 'triggered' && row?.status !== 'active') break;
  }
  await Promise.allSettled([...m.inflight]);
  const afterB = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, tc.id),
  });
  const srcB = await db.query.orders.findFirst({
    where: eq(orders.id, res.orderId),
  });
  const kidsB = await db.query.orders.findMany({
    where: eq(orders.conditionalOrderId, tc.id),
  });
  const closed = kidsB.reduce((s, k) => s + Number(k.filledQuantity ?? 0), 0);
  check(
    'B 重试后行收成 done（不是 nothing_filled）',
    afterB?.status === 'done' && afterB.error !== 'nothing_filled',
    `status=${afterB?.status} error=${afterB?.error ?? ''}`,
  );
  check(
    'B 源单的真实成交量已回写',
    Number(srcB?.filledQuantity ?? 0) === boughtBase,
    `local=${srcB?.filledQuantity} status=${srcB?.status} vs 买入 ${boughtBase}`,
  );
  check(
    'B 平仓子单成交量 = 买入量',
    kidsB.length > 0 && Math.abs(closed - boughtBase) < 1e-9,
    kidsB
      .map((k) => `${k.side} ${k.quantity}/${k.filledQuantity} ${k.status}`)
      .join('; '),
  );
  await sleep(1_500);
  const posAfter = await livePosition();
  check('B 交易所侧该合约仓位归零', posAfter === 0, `qty=${posAfter}`);
} finally {
  console.log('\n--- 收尾（只动本账户 + 本合约 + 本次记下的 id） ---');
  ex.readBackOrderOrThrow = originalReadBack;
  if (tracked?.retryTimer) clearTimeout(tracked.retryTimer);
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
  const left = await livePosition().catch(() => 0);
  if (left > 0) {
    console.log(`  仍有仓位 ${left}，市价平掉（启动闸保证它全是本次买入的）`);
    const r = await closeOptionPosition(userId, {
      exchange: EXCHANGE,
      symbol: P.symbol,
      positionSide: 'long',
      baseQty: String(left),
      execution: 'market',
    });
    console.log(`  平仓: ${r.ok ? 'ok' : j(r)}`);
  }
  await syncOptionActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  }).catch(() => {});
  const posEnd = await livePosition().catch(() => Number.NaN);
  const openEnd = (
    await retry('查挂单', () => client.getOpenOrders('option')).catch(() => [])
  ).filter((o) => o.ref.symbol === P.symbol);
  const legsEnd = createdConditionals.length
    ? await db.query.conditionalOrders.findMany({
        where: and(
          inArray(conditionalOrders.id, createdConditionals),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      })
    : [];
  check(
    '收尾：本合约无仓位、无挂单、本次条件单无在管行',
    posEnd === 0 && openEnd.length === 0 && legsEnd.length === 0,
    `pos=${posEnd} open=${openEnd.length} legs=${legsEnd.length} source=${sourceOrderId}`,
  );
  await client.close().catch(() => {});
}

console.log(`\n=== ${pass} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
