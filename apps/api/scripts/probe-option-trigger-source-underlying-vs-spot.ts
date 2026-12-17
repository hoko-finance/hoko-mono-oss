/**
 * Probe: are option "trigger price sources" `underlying` (underlying price)
 * and `spot` (spot price) really the same price — **verified against live
 * market data, not comments**.
 *
 * ## Why this deserves its own check
 * The two options sit side by side in the UI, and users reasonably expect
 * them to be two different price tracks. If they share one source in the
 * implementation, "switching source" has no effect on the trigger line — and
 * that passes every static check and every unit test (both enum values exist,
 * can be saved, can be read).
 *
 * ## What each section verifies
 * - ① **Creation side** (product path `planTpslLegs`, both sources side by side
 *   in one call): TP leg uses `underlying`, SL leg uses `spot`; compare
 *   `trigger.refPrice` in the two legs' snapshots. Comparing within one call
 *   rules out "the market moved between two calls" as a confounder.
 * - ② **Creation side** (two independent calls, waiting past the 3s market
 *   data cache in between): each call uses a single source throughout, and
 *   the upstream index price is fetched once bypassing the cache as a
 *   reference — verifying "differences come only from time, not source".
 * - ③ **engine price-read side** (real `PriceBus` +
 *   `ConditionalOrderMonitor.currentPrice`): two in-memory legs differing only
 *   in `spec.trigger.source`, fed the same real WS subscription; compare the
 *   prices obtained.
 * - ④ **Sensitivity**: also print the `perp` source, real spot market data,
 *   and the underlying price carried by the option chain. If the probe can't
 *   even tell "index price ≠ perp price" apart, ③'s equality isn't evidence —
 *   so if this one fails the whole probe fails.
 *
 * ## Safety boundary
 * Read-only: no DB writes, no orders, no cancels, no state changes; hits only
 * public market data endpoints.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run \
 *     scripts/probe-option-trigger-source-underlying-vs-spot.ts okx [--underlying=BTC] [--simulated]
 *   bun --env-file=../../.env run \
 *     scripts/probe-option-trigger-source-underlying-vs-spot.ts deribit
 */

import { marketEnvFor } from '@hoko/exchange-adapters';
import type {
  ExchangeId,
  InstrumentRef,
  OptionUnderlying,
  TpslRule,
} from '@hoko/schemas';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import type { AccountRow } from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { planTpslLegs } from '../src/lib/conditional-orders';
import { getPublicClient } from '../src/lib/market';

const EXCHANGE = (process.argv.slice(2).find((a) => !a.startsWith('--')) ??
  'okx') as ExchangeId;
const UNDERLYING = (process.argv
  .find((a) => a.startsWith('--underlying='))
  ?.slice('--underlying='.length) ?? 'BTC') as OptionUnderlying;
const SIMULATED = process.argv.includes('--simulated');

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bps = (a: number, b: number) => ((a - b) / b) * 10_000;

/**
 * Only the `simulated` column is read by the product path (it decides the
 * market data environment); the rest plays no part
 */
const account = { simulated: SIMULATED } as AccountRow;
const marketEnv = marketEnvFor(EXCHANGE, SIMULATED);
const pub = getPublicClient(EXCHANGE, { simulated: SIMULATED });

console.log(
  `\n== 期权触发价格源探针 underlying vs spot · ${EXCHANGE} / ${UNDERLYING} / env=${marketEnv} ==\n`,
);

// ---------- Fetch a real live option contract (no synthetic symbol) ----------
const now = Date.now();
const expiries = (await pub.getOptionExpiries(UNDERLYING))
  .filter((ts) => ts > now)
  .sort((a, b) => a - b);
if (!expiries.length) {
  console.error('取不到在世到期日，无法继续');
  process.exit(1);
}
const expiryTs = expiries[0] as number;
const chain = await pub.getOptionChain(UNDERLYING, expiryTs);
const calls = chain.quotes.filter(
  (q) => q.ref.symbol.endsWith('-C') && Number(q.markPrice) > 0,
);
const quote = calls[Math.floor(calls.length / 2)];
if (!quote) {
  console.error('该到期日没有可用的看涨报价，无法继续');
  process.exit(1);
}
const ref: InstrumentRef = quote.ref;
const anchorPremium = quote.markPrice;
console.log(
  `合约 ${ref.symbol}（到期 ${new Date(expiryTs).toISOString()}）· 标记价=${anchorPremium} · settle=${chain.settle}\n`,
);

/** The same rule, differing only in trigger price source */
const rule = (source: 'underlying' | 'spot' | 'perp'): TpslRule => ({
  triggerType: 'market_trigger',
  triggerPriceSource: source,
  value: '10',
  execution: 'market',
});
const deferred = [
  { leg: 'takeProfit' as const, reason: 'cross_instrument_source' as const },
  { leg: 'stopLoss' as const, reason: 'cross_instrument_source' as const },
];
async function plan(
  tpSource: 'underlying' | 'spot' | 'perp',
  slSource: 'underlying' | 'spot' | 'perp',
) {
  const { specs, unusable } = await planTpslLegs({
    userId: 'probe',
    account,
    ref,
    orderId: 'probe',
    template: {
      takeProfit: rule(tpSource),
      stopLoss: rule(slSource),
      breakevenAfterTp: false,
    },
    deferred,
    anchorPremium,
  });
  if (unusable.length) console.log(`  （unusable: ${unusable.join(',')}）`);
  const tp = specs.find((s) => s.kind === 'tp');
  const sl = specs.find((s) => s.kind === 'sl');
  return { tp, sl };
}

// ---------- ① Creation side: both sources side by side in one call ----------
console.log('① 创建端 planTpslLegs（一次调用内 tp=underlying / sl=spot）');
const one = await plan('underlying', 'spot');
console.log(
  `  tp: source=${one.tp?.trigger.source} refPrice=${one.tp?.trigger.refPrice} price=${one.tp?.trigger.price}`,
);
console.log(
  `  sl: source=${one.sl?.trigger.source} refPrice=${one.sl?.trigger.refPrice} price=${one.sl?.trigger.price}`,
);
check(
  '① 两条腿的源字段各自保留（快照没被折叠成同一个值）',
  one.tp?.trigger.source === 'underlying' && one.sl?.trigger.source === 'spot',
);
check(
  '① 两条腿的参照价**逐字相同**（underlying 与 spot 取到同一个数）',
  !!one.tp?.trigger.refPrice &&
    one.tp.trigger.refPrice === one.sl?.trigger.refPrice,
  `${one.tp?.trigger.refPrice} vs ${one.sl?.trigger.refPrice}`,
);

// ---------- ② Creation side: two independent calls, across the 3s market
// data cache ----------
console.log(
  '\n② 创建端：两次独立调用（中间等过 3s 行情缓存），旁路缓存对照上游',
);
const idxA = Number(await pub.getIndexPrice(UNDERLYING));
const runA = await plan('underlying', 'underlying');
await sleep(3_500);
const idxB = Number(await pub.getIndexPrice(UNDERLYING));
const runB = await plan('spot', 'spot');
const refA = Number(runA.tp?.trigger.refPrice);
const refB = Number(runB.tp?.trigger.refPrice);
console.log(
  `  第一次（全 underlying）refPrice=${refA}；同时刻直连上游指数=${idxA}`,
);
console.log(
  `  第二次（全 spot）     refPrice=${refB}；同时刻直连上游指数=${idxB}`,
);
check(
  '② underlying 源的参照价 = 直连上游的标的 USD 指数价（相对差 < 5bp）',
  Math.abs(bps(refA, idxA)) < 5,
  `${bps(refA, idxA).toFixed(2)}bp`,
);
check(
  '② spot 源的参照价 = 同一个标的 USD 指数价（相对差 < 5bp）',
  Math.abs(bps(refB, idxB)) < 5,
  `${bps(refB, idxB).toFixed(2)}bp`,
);
console.log(
  `  两次之间的差异 ${bps(refB, refA).toFixed(2)}bp，与指数自身在这 3.5s 的移动 ${bps(idxB, idxA).toFixed(2)}bp 同量级 → 差异来自时间，不来自源`,
);

// ---------- ③ engine price-read side: real PriceBus + monitor.currentPrice
// ----------
console.log(
  '\n③ engine 读价端（真实 WS 订阅 + ConditionalOrderMonitor.currentPrice）',
);
const bus = new PriceBus();
const monitor = new ConditionalOrderMonitor(bus, new ConditionalExecutor());
type Tracked = Record<string, unknown>;
const m = monitor as unknown as {
  subscribeFeeds(t: Tracked, a: AccountRow): void;
  currentPrice(t: Tracked, a: AccountRow): number | undefined;
};
const tracked = (source: string): Tracked => ({
  row: {
    exchange: EXCHANGE,
    marketType: 'option',
    symbol: ref.symbol,
    spec: {
      kind: 'sl',
      trigger: { source, direction: 'fallsTo', price: '1' },
      execution: { type: 'market' },
    },
  },
  state: {},
  unsubs: [],
  executing: false,
  lastStatePersist: 0,
  cycleAttempts: 0,
  rearms: 0,
  rearmUntil: 0,
  entryWaits: 0,
});
const legs = {
  underlying: tracked('underlying'),
  spot: tracked('spot'),
  perp: tracked('perp'),
  premium: tracked('premium'),
};
for (const t of Object.values(legs)) m.subscribeFeeds(t, account);
// Wait for the first WS frame (on OKX the index is "pushed once a minute when
// unchanged", so allow plenty of time)
for (let i = 0; i < 60; i++) {
  await sleep(1_000);
  if (
    m.currentPrice(legs.underlying, account) &&
    m.currentPrice(legs.spot, account) &&
    m.currentPrice(legs.perp, account)
  )
    break;
}
const pxUnderlying = m.currentPrice(legs.underlying, account);
const pxSpot = m.currentPrice(legs.spot, account);
const pxPerp = m.currentPrice(legs.perp, account);
const pxPremium = m.currentPrice(legs.premium, account);
console.log(
  `  underlying=${pxUnderlying}  spot=${pxSpot}  perp=${pxPerp}  premium=${pxPremium}`,
);
check(
  '③ 两条腿只差 source，取到的价**严格相等**（===，不是近似）',
  pxUnderlying !== undefined && pxUnderlying === pxSpot,
  `${pxUnderlying} vs ${pxSpot}`,
);
check(
  '③ 该值与创建端参照价同源（相对差 < 20bp，容行情移动）',
  pxUnderlying !== undefined && Math.abs(bps(pxUnderlying, idxB)) < 20,
  pxUnderlying ? `${bps(pxUnderlying, idxB).toFixed(2)}bp` : '无价',
);

// ---------- ④ Sensitivity + numeric comparison ----------
console.log('\n④ 灵敏度（探针分辨得出不同源吗）与数字对照');
check(
  '④ perp 源取到的是另一个数（否则 ③ 的相等不构成证据）',
  pxPerp !== undefined && pxPerp !== pxUnderlying,
  pxPerp !== undefined && pxUnderlying !== undefined
    ? `相差 ${bps(pxPerp, pxUnderlying).toFixed(1)}bp`
    : '取不到 perp 价',
);
let spotTicker: string | undefined;
try {
  const t = await pub.getTicker({
    exchange: EXCHANGE,
    marketType: 'spot',
    symbol: `${UNDERLYING}-USDT`,
  });
  spotTicker = t.last;
} catch (e) {
  spotTicker = `（取不到：${e instanceof Error ? e.message : String(e)}）`;
}
console.log(`  标的 USD 指数（underlying / spot 源实际取的数）：${idxB}`);
console.log(`  对应永续最新价（perp 源）：${pxPerp}`);
console.log(`  真实现货行情 ${UNDERLYING}-USDT：${spotTicker}`);
console.log(`  期权链自带的标的价 underlyingPrice：${quote.underlyingPrice}`);
if (typeof spotTicker === 'string' && Number(spotTicker) > 0) {
  console.log(
    `  → 真现货 vs 指数 相差 ${bps(Number(spotTicker), idxB).toFixed(1)}bp：「现货价格」这个选项当前取的并不是现货行情`,
  );
}

console.log(`\n结果：${pass} 过 / ${failed} 不过\n`);
await pub.close().catch(() => {});
process.exit(failed ? 1 : 0);
