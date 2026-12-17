/**
 * Smoke test (Issue #1515, item 2): an option platform **limit** stop whose
 * order price lands outside the exchange price band is retried and, once the
 * hard-retry budget is spent, returns to active monitoring — it is never
 * written `failed`. Real demo trading only; Deribit Test by default (OKX demo
 * option books are the live book, so a close there may never fill — see the
 * okx-api skill's gotchas).
 *
 * ## What part it verifies
 * The option GTC limit close is deliberately **not** clamped into the band
 * (option.ts optionPriceAndPlace / clampToPriceBand), so a big concession is
 * sent as-is and the exchange refuses it (Deribit 10005 price_too_low, OKX
 * 51006 — both PRICE_OUT_OF_RANGE). Before #1515 that reject was
 * `retriable:false` and the monitor wrote the SL leg `failed` on the first
 * attempt; now it is a hard retry, and an exhausted tp/sl leg reactivates.
 *
 * Steps:
 *   1. pick a contract whose band floor (`minSell`) sits well above one
 *      tick, so trigger × (1 − 95%) is outside the band even after the
 *      adapter rounds it to tick;
 *   2. open one lot long through the product path (IOC, no template);
 *   3. set a lone SL through the option protection set: premium axis, limit
 *      exec with a 95% concession, trigger below the mark (not crossed);
 *   4. C (control): send that unclamped price straight to the exchange as a
 *      reduce-only GTC sell — must be PRICE_OUT_OF_RANGE (if it is accepted
 *      the premise is gone: cancel it and stop);
 *   5. T (trigger): feed the monitor a premium below the trigger. Everything
 *      after that (CAS → position read → real order → reject → backoff
 *      retries) is the real engine path. Wait for the budget (MAX_ATTEMPTS
 *      with 2 / 5 / 15 / 60 s backoff, ~1.5 min) and assert: every child
 *      order rejected with PRICE_OUT_OF_RANGE, more than one attempt made,
 *      the leg never `failed`, and it ends `active` again;
 *   6. cleanup (always): cancel the control order if it was accepted,
 *      cancel the leg this run wrote, close the position this run opened.
 *
 * ## Why drive the monitor ourselves (same as smoke-perp-limit-close-price-band)
 * `poll()` scans the whole DB and would act on every user's legs. This
 * script builds its own Tracked, stubs PriceBus with an injectable premium,
 * and calls `checkActivation` / `evaluate` only on the row it created.
 *
 * ## Safety boundaries
 * - `--account` required, prod DB refused, live rows refused even with
 *   `--allow-live` (this script really trades);
 * - **Stop any external engine first**: its poll would race this script
 *   into double execution of the same leg;
 * - the contract must have no position or resting order on this account at
 *   startup — cleanup closes "this contract's long", so it must start clean;
 * - `--fill` must be given explicitly, otherwise it only picks the contract;
 * - the leg's failure notifications reach the account owner (the same as a
 *   real exhausted stop); prints no key material.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/smoke-option-close-price-band.ts \
 *     --account=<uuid> --fill [--symbol=<symbol>]
 */
import { schema } from '@hoko/db';
import {
  generateClientOrderId,
  getAdapter,
  InvalidOrderError,
} from '@hoko/exchange-adapters';
import type { OptionProtectionSetRequest } from '@hoko/schemas';
import { eq } from 'drizzle-orm';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import type { AccountRow } from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { cancelConditionalOrder } from '../src/lib/conditional-orders';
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
import { setOptionPositionProtection } from '../src/lib/option-protection-set';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders, orders } = schema;

const USAGE =
  'bun --env-file=../../.env run scripts/smoke-option-close-price-band.ts --account=<uuid> --fill [--symbol=<symbol>]';
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const FILL = process.argv.includes('--fill');
const SYMBOL_OVERRIDE = arg('symbol');
/** Concession %: the schema allows < 100; 95 puts the price at 5% of the line */
const OFFSET_PCT = '95';
/** Trigger as a fraction of the current premium (below it = not crossed) */
const TRIGGER_FRACTION = 0.8;

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const j = (v: unknown) => JSON.stringify(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- Account (named, demo only) ----------
const [account] = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['deribit', 'okx'],
});
if (!account) process.exit(2);
if (!account.simulated || account.status !== 'active') {
  console.error('本脚本会真实成交，只对状态正常的模拟盘账户行运行');
  process.exit(2);
}
const EXCHANGE = account.exchange as 'deribit' | 'okx';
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
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} fill=${FILL} ===\n`);

// ---------- 1. Pick a contract whose band floor is above the raw price ----------
console.log('--- 1 选合约（价格带下沿须明显高于让价后的价） ---');
const dirty = new Set<string>();
for (const p of await client.getPositions('option')) {
  if (Number(p.quantity) !== 0) dirty.add(p.ref.symbol);
}
for (const o of await client.getOpenOrders('option')) dirty.add(o.ref.symbol);
const now = Date.now();
const cands = (await pub.getInstruments('option'))
  .filter((i) => {
    const parts = i.ref.symbol.split('-');
    if (parts[0] !== 'BTC' || parts.length !== 4) return false;
    if (dirty.has(i.ref.symbol)) return false;
    if (SYMBOL_OVERRIDE) return i.ref.symbol === SYMBOL_OVERRIDE;
    const exp = i.option?.expiryTs ?? 0;
    return exp - now > 3 * 86_400_000 && exp - now < 45 * 86_400_000;
  })
  .sort((a, b) => (a.option?.expiryTs ?? 0) - (b.option?.expiryTs ?? 0));

type Picked = {
  symbol: string;
  expiryTs: number;
  tick: number;
  tickSteps: { abovePrice: number; tickSize: number }[];
  lotSize: number;
  multiplier: number;
};
const tickOf = (p: Picked, px: number) =>
  optionPriceTick({ tickSize: p.tick, tickSizeSteps: p.tickSteps }, px) ||
  p.tick;
const decs = (t: number) =>
  String(t).includes('e') ? 8 : (String(t).split('.')[1]?.length ?? 4);
const toTick = (p: Picked, px: number, dir: 'floor' | 'ceil' = 'floor') => {
  const t = tickOf(p, px);
  const steps =
    dir === 'floor' ? Math.floor(px / t + 1e-9) : Math.ceil(px / t - 1e-9);
  return (steps * t).toFixed(decs(t)).replace(/0+$/, '').replace(/\.$/, '');
};

let picked: Picked | undefined;
let scanned = 0;
for (const inst of cands) {
  if (scanned >= 60) break;
  const ref = {
    exchange: EXCHANGE,
    marketType: 'option' as const,
    symbol: inst.ref.symbol,
  };
  const p: Picked = {
    symbol: inst.ref.symbol,
    expiryTs: inst.option?.expiryTs ?? 0,
    tick: Number(inst.tickSize),
    tickSteps: (inst.tickSizeSteps ?? []).map((s) => ({
      abovePrice: Number(s.abovePrice),
      tickSize: Number(s.tickSize),
    })),
    lotSize: Number(inst.lotSize),
    multiplier: Number(
      inst.contractMultiplier ?? (EXCHANGE === 'deribit' ? 1 : 0.01),
    ),
  };
  const band = pub.getPriceLimit
    ? await pub.getPriceLimit(ref).catch(() => undefined)
    : undefined;
  scanned++;
  const minSell = Number(band?.minSell ?? 0);
  const maxBuy = Number(band?.maxBuy ?? 0);
  // Cheap filter first: a floor of one tick can't be undercut after rounding
  if (!(minSell >= 5 * p.tick)) continue;
  const bk = await pub.getOrderBook(ref, 3).catch(() => undefined);
  const bid = Number(bk?.bids?.[0]?.[0] ?? 0);
  const ask = Number(bk?.asks?.[0]?.[0] ?? 0);
  if (!(bid > 0 && ask > 0)) continue;
  // Openable and closable inside the band, a tight-enough book to exit
  if ((maxBuy > 0 && ask > maxBuy) || bid < minSell) continue;
  if (ask > bid * 1.5) continue;
  const trig = Number(toTick(p, bid * TRIGGER_FRACTION));
  const raw = trig * (1 - Number(OFFSET_PCT) / 100);
  // Out of band even if the adapter rounds up by a tick
  if (!(raw + tickOf(p, raw) < minSell)) continue;
  picked = p;
  console.log(
    `  合约: ${p.symbol} bid=${bid} ask=${ask} 带=[${minSell}, ${maxBuy}] lot=${p.lotSize}`,
  );
  break;
}
if (!picked) {
  console.error(
    `扫描 ${scanned} 个合约，找不到价格带下沿足够高、可开可平、且本账户上干净的合约（或 --symbol 不满足）`,
  );
  process.exit(2);
}
const P = picked;
if (!FILL) {
  console.log(
    `\n未给 --fill：本脚本会真实成交，确认后加 --fill 重跑\n${USAGE}`,
  );
  process.exit(0);
}
const ref = {
  exchange: EXCHANGE,
  marketType: 'option' as const,
  symbol: P.symbol,
};
/** One exchange lot, in the product path's quantity unit */
const LOTS = String(
  (P.lotSize > 0 ? P.lotSize : EXCHANGE === 'deribit' ? 0.1 : 1) /
    (EXCHANGE === 'deribit' ? 1 : P.multiplier || 1),
);
const sync = () =>
  syncOptionActivity(userId, EXCHANGE, { force: true, accountId: account.id });

const runTag = Date.now().toString(36);
let legId: string | undefined;
let opened = false;
const controlOrders: string[] = [];

try {
  // ---- 2. Open one lot long through the product path ----
  console.log('\n--- 2 产品路径开仓（IOC 穿越盘口，无模板） ---');
  const bk0 = await pub.getOrderBook(ref, 5);
  const ask = Number(bk0.asks?.[0]?.[0] ?? 0);
  const band0 = pub.getPriceLimit
    ? await pub.getPriceLimit(ref).catch(() => undefined)
    : undefined;
  const maxBuy0 = Number(band0?.maxBuy ?? 0);
  const openPx = toTick(
    P,
    maxBuy0 > 0 ? Math.min(ask * 1.05, maxBuy0) : ask * 1.05,
    'ceil',
  );
  const b1 = await placeProOptionOrder(userId, {
    exchange: EXCHANGE,
    accountId: account.id,
    underlying: 'BTC',
    settle: 'coin',
    expiryTs: P.expiryTs,
    symbol: P.symbol,
    quantity: LOTS,
    priceOption: 'custom',
    customPrice: openPx,
    orderType: 'limit',
    timeInForce: 'ioc',
    cancelConflicts: true,
  } as never);
  check('2 下单受理', b1.ok, j(b1).slice(0, 300));
  if (!b1.ok || 'scheduled' in b1) throw new Error('开仓失败');
  const filled = Number(
    (b1.result as { filledQuantity?: string }).filledQuantity ?? 0,
  );
  opened = filled > 0;
  check('2 回执带成交量（受理≠成交）', opened, `filled=${filled}@${openPx}`);
  if (!opened) throw new Error('零成交，后续无意义：重跑或换合约');
  await sleep(1000);
  await sync();
  const live = (await client.getPositions('option')).filter(
    (p) => p.ref.symbol === P.symbol && p.side === 'long',
  );
  const qty = live.reduce((n, p) => n + Number(p.quantity), 0);
  check('2 实时仓位存在', qty > 0, `qty=${qty}`);

  // ---- 3. A lone limit SL with a 95% concession ----
  console.log(`\n--- 3 保护集：单条限价止损，让价 ${OFFSET_PCT}% ---`);
  const ticker = await pub.getTicker(ref);
  const mark = Number(ticker.markPrice ?? ticker.last ?? 0);
  const bid1 = Number((await pub.getOrderBook(ref, 1)).bids?.[0]?.[0] ?? 0);
  const trigger = toTick(P, Math.min(mark, bid1) * TRIGGER_FRACTION);
  const req: OptionProtectionSetRequest = {
    exchange: EXCHANGE,
    accountId: account.id,
    symbol: P.symbol,
    legs: [
      {
        ref: 'sl',
        side: 'sl',
        kind: 'fixed',
        trigger,
        qty: String(qty),
        exec: { type: 'limit', offsetPct: OFFSET_PCT },
        src: 'premium',
        origin: { type: 'new' },
      },
    ],
    remove: [],
    breakeven: false,
    idempotencyKey: `smoke-ocb-${runTag}`,
  };
  const r3 = await setOptionPositionProtection(userId, req);
  const item = r3.ok ? r3.receipt.items.find((i) => i.ref === 'sl') : undefined;
  legId = item?.id ?? undefined;
  check('3 回执 ok、止损腿落地', !!legId, j(r3).slice(0, 300));
  if (!legId) throw new Error('止损腿没落地');
  const id = legId;
  const legRow = () =>
    db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, id),
    });
  const row3 = await legRow();
  const spec3 = row3?.spec as
    | {
        execution?: { type?: string; limitOffsetPct?: string };
        trigger?: { price?: string; source?: string };
      }
    | undefined;
  check(
    `3 腿 active、限价执行、让价 ${OFFSET_PCT}、权利金轴`,
    row3?.status === 'active' &&
      spec3?.execution?.type === 'limit' &&
      spec3.execution.limitOffsetPct === OFFSET_PCT &&
      spec3.trigger?.source === 'premium',
    `${row3?.status} ${j(spec3?.execution)} ${j(spec3?.trigger)}`,
  );

  // ---- 4. Control: the raw price straight to the exchange ----
  console.log('\n--- 4 对照：未压价的单直接下给交易所 ---');
  const trig = Number(spec3?.trigger?.price ?? trigger);
  const rawPx = toTick(P, trig * (1 - Number(OFFSET_PCT) / 100));
  const bandC = pub.getPriceLimit
    ? await pub.getPriceLimit(ref).catch(() => undefined)
    : undefined;
  const control = await client
    .placeOrder({
      ref,
      side: 'sell',
      type: 'limit',
      quantity: String(qty),
      price: rawPx,
      timeInForce: 'gtc',
      clientOrderId: generateClientOrderId(),
      ...(getAdapter(EXCHANGE).capabilities.orders.optionReduceOnly
        ? { reduceOnly: true }
        : {}),
      ...(EXCHANGE === 'okx' ? { marginMode: 'cash' as const } : {}),
    })
    .then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, e }),
    );
  if (control.ok) controlOrders.push(control.r.orderId);
  check(
    `4 价 ${rawPx}（带下沿 ${bandC?.minSell ?? '-'}）直接下单被拒 PRICE_OUT_OF_RANGE`,
    !control.ok &&
      control.e instanceof InvalidOrderError &&
      control.e.reason === 'PRICE_OUT_OF_RANGE',
    control.ok
      ? `意外受理 ${control.r.orderId} status=${control.r.status}`
      : `${(control.e as Error).name}: ${(control.e as Error).message}`,
  );
  if (control.ok) throw new Error('前提不成立：带外价被受理');

  // ---- 5. Trigger through the real monitor → executor ----
  console.log(
    '\n--- 5 触发：真实 monitor → executor（约 1.5 分钟重试预算） ---',
  );
  let stubPremium = mark;
  const bus = new PriceBus();
  const busStub = bus as unknown as {
    lastTicker: (...a: unknown[]) => unknown;
    subscribeTicker: (...a: unknown[]) => () => void;
  };
  busStub.lastTicker = () => ({
    ref,
    last: String(stubPremium),
    bid: String(stubPremium),
    ask: String(stubPremium),
    markPrice: String(stubPremium),
    volume24h: '0',
    change24hPct: '0',
    ts: Date.now(),
  });
  busStub.subscribeTicker = () => () => {};
  const monitor = new ConditionalOrderMonitor(bus, new ConditionalExecutor());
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
  };
  const m = monitor as unknown as {
    tracked: Map<string, Tracked>;
    inflight: Set<Promise<void>>;
    evaluate(t: Tracked, a: AccountRow): void;
    checkActivation(t: Tracked, a: AccountRow): Promise<void>;
  };
  const t: Tracked = {
    row: row3 as typeof conditionalOrders.$inferSelect,
    state: (row3?.state ?? {}) as Record<string, unknown>,
    unsubs: [],
    executing: false,
    lastStatePersist: 0,
    cycleAttempts: 0,
    rearms: 0,
    rearmUntil: 0,
    entryWaits: 0,
  };
  m.tracked.set(id, t);
  // Protection-set legs are born active (no source order, no plan request);
  // poll only runs checkActivation on `pending` rows — calling it on this
  // one would finalize it `no_source_order` (the first run of this script
  // did exactly that)
  if (t.row.status === 'pending') {
    await m.checkActivation(t, account as AccountRow);
  }
  stubPremium = Number(toTick(P, trig * 0.9));
  m.evaluate(t, account as AccountRow);

  const seen = new Set<string>();
  const deadline = Date.now() + 240_000;
  let last: Awaited<ReturnType<typeof legRow>>;
  let sawFailed = false;
  let leftTriggered = false;
  for (;;) {
    await sleep(3_000);
    last = await legRow();
    if (last) seen.add(last.status);
    if (last?.status === 'failed') sawFailed = true;
    if (last?.status === 'triggered') leftTriggered = true;
    // Back to active after having been triggered = the round is over
    if (leftTriggered && last?.status !== 'triggered') break;
    if (Date.now() > deadline) break;
  }
  await Promise.allSettled([...m.inflight]);
  const kids = await db.query.orders.findMany({
    where: eq(orders.conditionalOrderId, id),
    orderBy: (o, { asc }) => [asc(o.createdAt)],
  });
  console.log(
    `  子单: ${kids.map((k) => `${k.price}/${k.status}/${k.rejectReason ?? '-'}`).join(', ')}`,
  );
  check(
    '5 子单 GTC 限价、按让价后的价下（未被压进带内）',
    kids.length > 0 &&
      kids.every(
        (k) =>
          k.type === 'limit' &&
          k.timeInForce === 'gtc' &&
          Number(k.price) < Number(bandC?.minSell ?? 0),
      ),
    kids.map((k) => `${k.type}/${k.timeInForce}@${k.price}`).join(','),
  );
  check(
    '5 每张子单都被交易所以 PRICE_OUT_OF_RANGE 拒',
    kids.length > 0 &&
      kids.every(
        (k) =>
          k.status === 'rejected' && k.rejectReason === 'PRICE_OUT_OF_RANGE',
      ),
  );
  check(
    '5 拒单后重试（不是首次即判死）',
    kids.length > 1,
    `尝试 ${kids.length} 次`,
  );
  check('5 腿从未写成 failed', !sawFailed, `经历状态: ${[...seen].join('→')}`);
  check(
    '5 重试耗尽后回到 active 继续监控',
    last?.status === 'active',
    `${last?.status} error=${last?.error ?? '-'} lastError=${(last?.state as { lastError?: string } | null)?.lastError ?? '-'}`,
  );
  await monitor.stop?.().catch(() => {});
} catch (e) {
  console.error(`  ⚠️ 中止: ${e instanceof Error ? e.message : e}`);
  failed++;
} finally {
  console.log('\n--- 6 收尾：只撤本轮的对照单与腿、只平本轮开的仓 ---');
  for (const exId of controlOrders) {
    await client
      .cancelOrder(ref, { orderId: exId })
      .then(() => console.log(`  撤对照单 ${exId}: ok`))
      .catch((e: Error) => console.log(`  撤对照单 ${exId}: ${e.message}`));
  }
  if (legId) {
    const r = await cancelConditionalOrder(userId, legId).catch((e: Error) => ({
      ok: false as const,
      error: e.message,
    }));
    console.log(`  撤腿 ${legId.slice(-6)}: ${r.ok ? 'ok' : r.error}`);
  }
  if (opened) {
    const pos = (await client.getPositions('option')).filter(
      (p) => p.ref.symbol === P.symbol && p.side === 'long',
    );
    const q = pos.reduce((n, p) => n + Number(p.quantity), 0);
    if (q > 0) {
      const cl = await closeOptionPosition(userId, {
        exchange: EXCHANGE,
        accountId: account.id,
        symbol: P.symbol,
        positionSide: 'long',
        baseQty: String(q),
        execution: 'market',
      } as never);
      console.log(`  市价平仓: ${j(cl).slice(0, 200)}`);
      const done = cl.ok
        ? Number((cl.result as { filledQuantity?: string }).filledQuantity ?? 0)
        : 0;
      if (done < q - 1e-9) {
        const bk = await pub.getOrderBook(ref, 3);
        const bid = Number(bk.bids?.[0]?.[0] ?? 0);
        if (bid > 0) {
          const l2 = await closeOptionPosition(userId, {
            exchange: EXCHANGE,
            accountId: account.id,
            symbol: P.symbol,
            positionSide: 'long',
            baseQty: String(q - done),
            execution: 'limit',
            price: toTick(P, bid),
          } as never);
          console.log(
            `  兜底限价平仓@${toTick(P, bid)}: ${j(l2).slice(0, 200)}`,
          );
        }
      }
      await sleep(1500);
    }
    await sync();
    const left = (await client.getPositions('option')).filter(
      (p) => p.ref.symbol === P.symbol && Number(p.quantity) !== 0,
    );
    check('6 本轮仓位已平', left.length === 0, j(left.map((p) => p.quantity)));
  }
  await client.close?.().catch(() => {});
  console.log(`\n=== 通过 ${pass} / 失败 ${failed} ===`);
  process.exit(failed ? 1 : 0);
}
