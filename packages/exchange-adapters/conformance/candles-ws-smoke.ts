/**
 * Live candle WS smoke test (read-only public channels, no credentials
 * involved; #601):
 *   bun packages/exchange-adapters/conformance/candles-ws-smoke.ts
 *
 * For OKX / Bitget live and demo trading, subscribe watchCandles for BTC perp
 * at 1m and 1D, collect for WAIT_MS seconds, and check each stream:
 *   - there are pushes (OKX candles are on the business connection; the
 *     wrong connection quietly pushes nothing);
 *   - pushed ts match REST's latest candle (same open-time basis for the
 *     same candle; daily also opens at UTC+8);
 *   - 1m and 1D streams don't cross (Bitget's routing key once lacked the
 *     interval).
 */
import { type CandleInterval, candleIntervalMs } from '@hoko/schemas';
import { bitgetAdapter, okxAdapter } from '../src';
import { marketEnvFor, publicEnvConfig } from '../src/core/market-env';

const WAIT_MS = 12_000;
const SYMBOL = 'BTC-USDT-PERP';
const INTERVALS: CandleInterval[] = ['1m', '1D'];

let failed = 0;

async function check(exchange: 'okx' | 'bitget', simulated: boolean) {
  const adapter = exchange === 'okx' ? okxAdapter : bitgetAdapter;
  const client = adapter.createPublicClient(
    publicEnvConfig(exchange, marketEnvFor(exchange, simulated)),
  );
  const ref = { exchange, marketType: 'perp' as const, symbol: SYMBOL };
  const label = `${exchange}${simulated ? '(demo)' : ''}`;
  const got = new Map<CandleInterval, { n: number; ts: Set<number> }>();
  const subs = INTERVALS.map((iv) => {
    got.set(iv, { n: 0, ts: new Set() });
    const sub = client.watchCandles?.(ref, iv);
    if (!sub) throw new Error(`${label} 没有 watchCandles`);
    void (async () => {
      for await (const c of sub) {
        const g = got.get(iv);
        if (!g) continue;
        g.n += 1;
        g.ts.add(c.ts);
      }
    })();
    return sub;
  });
  await Bun.sleep(WAIT_MS);
  for (const s of subs) s.unsubscribe();

  for (const iv of INTERVALS) {
    const g = got.get(iv);
    const rest = await client.getCandles(ref, iv, 2);
    const restTs = new Set(rest.map((c) => c.ts));
    const problems: string[] = [];
    if (!g || g.n === 0) problems.push('没有推送');
    const wsTs = [...(g?.ts ?? [])];
    if (wsTs.length && !wsTs.some((t) => restTs.has(t))) {
      problems.push(
        `WS ts ${wsTs.map((t) => new Date(t).toISOString()).join(',')} 与 REST 最近两根对不上`,
      );
    }
    // Crossed intervals: a ts off the minute boundary in the 1m stream, or a
    // non-daily open time in the 1D stream
    const step = candleIntervalMs[iv];
    const offset = iv === '1D' ? 16 * 3_600_000 : 0;
    if (wsTs.some((t) => (t - offset) % step !== 0)) {
      problems.push(`推出了不属于 ${iv} 的 ts（串周期？）`);
    }
    if (problems.length) {
      failed += 1;
      console.log(`✗ ${label} ${iv}  ${problems.join('；')}`);
    } else {
      console.log(
        `✓ ${label} ${iv}  ${g?.n} 帧，K 线 ${wsTs.map((t) => new Date(t).toISOString()).join(', ')}`,
      );
    }
  }
  await client.close?.();
}

for (const exchange of ['okx', 'bitget'] as const) {
  for (const simulated of [false, true]) {
    try {
      await check(exchange, simulated);
    } catch (e) {
      failed += 1;
      console.log(
        `✗ ${exchange}${simulated ? '(demo)' : ''}  ${e instanceof Error ? e.message : e}`,
      );
    }
  }
}
console.log(failed ? `\n${failed} 项未通过` : '\n全部通过');
process.exit(failed ? 1 : 0);
