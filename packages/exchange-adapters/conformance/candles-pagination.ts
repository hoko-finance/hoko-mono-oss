/**
 * Live check of backward candle pagination (read-only public endpoints, no
 * credentials involved; #597):
 *   bun packages/exchange-adapters/conformance/candles-pagination.ts
 *
 * For OKX / Bitget live and demo trading, BTC perp, each interval: fetch the
 * latest stretch, then page back PAGES times using the earliest candle as
 * the cursor, checking each page — ascending, strictly before the cursor,
 * pages joined end to end (adjacent candles exactly one interval apart, no
 * duplicates, no gaps). Exits 0 if all pass.
 *
 * Why live rather than relying on tests alone: neither exchange's docs make
 * the history endpoints' bound semantics clear (cursor inclusive or not,
 * cut by open or close time), and the adapter's conversion was written per
 * testing on 2026-09-27; if an upstream ever changes its basis, the unit
 * tests' fake upstream still answers the old way, and only this script goes
 * red.
 *
 * The demo environment must take the same path as the product
 * (publicEnvConfig); `createPublicClient({ simulated })` is a no-op and
 * actually hits live.
 */
import {
  type CandleInterval,
  candleInterval,
  candleIntervalMs,
  type ExchangeId,
} from '@hoko/schemas';
import { bitgetAdapter, okxAdapter } from '../src';
import { marketEnvFor, publicEnvConfig } from '../src/core/market-env';

const PAGES = 3;
/**
 * Bitget's history endpoint was measured to start returning 429 at 8–10
 * requests/second (docs say 20/second), so the script must not knock itself
 * red: pause between shots. OKX's history endpoint is 20 / 2s; pause too
 */
const GAP_MS = 400;
const LIMIT = 300;
const SYMBOL = 'BTC-USDT-PERP';

let failed = 0;

async function check(
  exchange: ExchangeId,
  simulated: boolean,
  interval: CandleInterval,
): Promise<void> {
  const adapter = exchange === 'okx' ? okxAdapter : bitgetAdapter;
  const client = adapter.createPublicClient(
    publicEnvConfig(exchange, marketEnvFor(exchange, simulated)),
  );
  const ref = { exchange, marketType: 'perp' as const, symbol: SYMBOL };
  const step = candleIntervalMs[interval];
  const label = `${exchange}${simulated ? '(demo)' : ''} ${interval}`;
  const problems: string[] = [];

  const head = await client.getCandles(ref, interval, LIMIT);
  let series = head.map((c) => c.ts);
  let cursor = series[0];
  let pages = 0;
  const sizes: number[] = [];
  while (pages < PAGES && cursor !== undefined) {
    await Bun.sleep(GAP_MS);
    const page = (
      await client.getCandles(ref, interval, LIMIT, { before: cursor })
    ).map((c) => c.ts);
    if (page.length === 0) break;
    if (page.some((t) => t >= (cursor as number))) {
      problems.push(`page ${pages + 1}: 含不早于游标的 K 线`);
    }
    sizes.push(page.length);
    series = [...page, ...series];
    cursor = page[0];
    pages += 1;
  }
  for (let i = 1; i < series.length; i++) {
    const gap = (series[i] as number) - (series[i - 1] as number);
    if (gap !== step) {
      problems.push(
        `@${new Date(series[i - 1] as number).toISOString()} 相邻间隔 ${gap / 60_000}min（应为 ${step / 60_000}）`,
      );
      if (problems.length > 5) break;
    }
  }
  const span = `${new Date(series[0] as number).toISOString()} → ${new Date(series.at(-1) as number).toISOString()}`;
  if (pages < PAGES) problems.push(`只翻出 ${pages}/${PAGES} 页`);
  if (problems.length) {
    failed += 1;
    console.log(`✗ ${label}  ${series.length} 根 ${span}`);
    for (const p of problems) console.log(`    ${p}`);
  } else {
    console.log(
      `✓ ${label}  首屏 ${head.length} + 翻页 [${sizes.join(', ')}] = ${series.length} 根  ${span}`,
    );
  }
}

for (const exchange of ['okx', 'bitget'] as const) {
  for (const simulated of [false, true]) {
    for (const interval of candleInterval.options) {
      try {
        await check(exchange, simulated, interval);
      } catch (e) {
        failed += 1;
        console.log(
          `✗ ${exchange}${simulated ? '(demo)' : ''} ${interval}  ${e instanceof Error ? e.message : e}`,
        );
      }
    }
  }
}
console.log(failed ? `\n${failed} 项未通过` : '\n全部通过');
process.exit(failed ? 1 : 0);
