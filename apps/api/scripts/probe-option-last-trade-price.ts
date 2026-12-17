/**
 * Probe: what the option ticker's `lastTradePrice` (the real last trade
 * price), `last`, and `markPrice` each are in **real exchange payloads**
 * (Discussion #294 / Issue #297).
 *
 * Why it's needed: engine's `premium_last` (option last price) trigger source
 * reads only `lastTradePrice` with no fallback, while the `last` field carries
 * a fallback on both exchanges —
 * · Deribit adapter: `last = last_price ?? mark_price`; for never-traded
 *   contracts `last_price` is null;
 * · OKX: the `tickers` channel returns an empty string for never-traded
 *   contracts, and the base frame of the `mark-price` backfill frame sets
 *   `last` to `'0'`.
 * Both fallbacks are right for the market data panel and wrong for trigger
 * decisions. Whether the fields are wired correctly only shows on a chain
 * that **really has a batch of never-traded contracts** (demo trading's
 * illiquid strikes have plenty).
 *
 * Read-only public market data: no credentials, no account, no orders, so no
 * `--account` either.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-option-last-trade-price.ts \
 *     [--exchange=okx|deribit] [--underlying=BTC] [--simulated=1] [--limit=12]
 */
import type { OptionSettle, OptionUnderlying } from '@hoko/schemas';
import { getPublicClient } from '../src/lib/market';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const EXCHANGE = (arg('exchange') ?? 'deribit') as 'okx' | 'deribit';
const UNDERLYING = (arg('underlying') ?? 'BTC') as OptionUnderlying;
const SIMULATED = arg('simulated') !== '0';
const LIMIT = Number(arg('limit') ?? 12);
// Deribit options are coin-margined; on OKX demo trading also look at the
// coin-margined chain first (same basis as the smoke scripts)
const SETTLE: OptionSettle = 'coin';

const pub = getPublicClient(EXCHANGE, { simulated: SIMULATED });
const expiries = await pub.getOptionExpiries(UNDERLYING, SETTLE);
// Farthest expiry: the most never-traded strikes
const expiryTs = expiries.at(-1);
if (expiryTs === undefined) {
  console.error('取不到到期日');
  process.exit(1);
}
const chain = await pub.getOptionChain(UNDERLYING, expiryTs, SETTLE);
console.log(
  `=== ${EXCHANGE} ${SIMULATED ? '模拟盘' : '实盘'} ${UNDERLYING} ${new Date(expiryTs).toISOString().slice(0, 10)} 共 ${chain.quotes.length} 张 ===\n`,
);

let traded = 0;
let never = 0;
let leaked = 0;
/**
 * **Sample evenly** across the whole chain rather than taking the first LIMIT
 * contracts: never-traded contracts cluster at the deep OTM strikes on both
 * ends, so looking only at the head of the chain would be all "traded" — the
 * one way this probe would verify nothing.
 */
const stride = Math.max(1, Math.floor(chain.quotes.length / LIMIT));
const sample = chain.quotes.filter((_, i) => i % stride === 0).slice(0, LIMIT);
for (const q of sample) {
  const t = await pub.getTicker(q.ref);
  const has = t.lastTradePrice !== undefined;
  if (has) traded++;
  else never++;
  // Criterion: without a trade price, lastTradePrice must be **absent** —
  // neither 0 nor substituted by the mark price
  const bad =
    (has && !(Number(t.lastTradePrice) > 0)) ||
    (!has && Number(t.last) > 0 && t.last !== '0' && t.last !== t.markPrice);
  if (bad) leaked++;
  console.log(
    `${bad ? '❌' : '  '} ${q.ref.symbol.padEnd(26)} lastTradePrice=${(t.lastTradePrice ?? '(缺省)').padEnd(10)} last=${String(t.last).padEnd(10)} mark=${t.markPrice ?? '-'}`,
  );
}

console.log(
  `\n成交过 ${traded} 张 / 从未成交 ${never} 张 / 形态不对 ${leaked} 张`,
);
console.log(
  never === 0
    ? '（本链全部成交过：换 --underlying / --exchange 或更远的到期再抓一次，「缺省」那一半才验得到）'
    : '（从未成交的那几张：last 是 adapter 的兜底值，lastTradePrice 如实缺省 = engine 的 premium_last 腿本轮无价、不触发）',
);
process.exit(leaked ? 1 : 0);
