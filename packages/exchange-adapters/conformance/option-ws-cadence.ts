/**
 * Live measurement of option chain WS quote **cadence** (read-only, no
 * credentials, no orders):
 *   bun packages/exchange-adapters/conformance/option-ws-cadence.ts
 *   bun packages/exchange-adapters/conformance/option-ws-cadence.ts --seconds 180 --underlying ETH
 *
 * Written for Issue #335, which asks: when `/options/chain` REST is down,
 * should the options pro view **keep** the existing chain like the perp
 * order book does (since WS quotes may still be alive), or replace the
 * whole block with a single line "期权链暂时取不到" (option chain
 * temporarily unavailable).
 *
 * ## Why this number is measured
 *
 * "The WS stays connected" is an uninformative conclusion — a live
 * connection doesn't mean **the numbers on screen are live**. The frontend
 * merges as "REST chain snapshot as the base, overlaid per instrument with
 * **fresh** WS quotes", the criterion being `isFresh(entry,
 * FRESH_MS.option)`, i.e. the instrument got a frame within 15s. And OKX's
 * implementation is "per-instrument tickers, emit on push" — strikes nobody
 * touches don't get pushed. Deep OTM instruments may go minutes without a
 * single quote change.
 *
 * So what really decides "is keeping the chain meaningful" is: **at any
 * moment, what fraction of instruments in the whole chain pass
 * `isFresh`**. High → keeping the chain lets users keep seeing most live
 * quotes, worth changing to match perps; low → what's kept is "a stale
 * chain with a few scattered live quotes", and honestly saying it's
 * unavailable is better.
 *
 * This script subscribes directly to the upstream public WS to measure this
 * fraction, with no need for api / engine / web or a browser: the hop in
 * between (engine → Redis → api → browser) only forwards and doesn't change
 * cadence. The denominator is the instrument count of the REST chain
 * snapshot, the same basis as the table the page actually renders.
 *
 * Note: needs a network that can reach the exchange domains directly (when a
 * proxy intercepts wss, no frames arrive at all).
 * Bitget options aren't integrated (`watchOptionQuotes` throws directly), so
 * only OKX / Deribit streams.
 */

import type { OptionQuote, OptionUnderlying } from '@hoko/schemas';
import { deribitAdapter, okxAdapter } from '../src';

const args = process.argv.slice(2);
const argOf = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
if (args.includes('--help')) {
  console.log(
    'usage: bun option-ws-cadence.ts [--seconds 120] [--underlying BTC|ETH] [--kill-rest-after 30] [--only okx|deribit]',
  );
  process.exit(0);
}

const SECONDS = Number(argOf('seconds') ?? 120);
/**
 * At second N, **kill REST** (only `fetch` is intercepted; WebSocket doesn't
 * go through fetch, so the connection stays alive), then keep watching
 * whether frames still come — exactly what #335 asks, and equivalent to the
 * browser-side "falsely judged offline / only the REST path is down"
 * scenario. 0 = don't kill.
 */
const KILL_REST_AFTER = Number(argOf('kill-rest-after') ?? 0);
const UNDERLYING = (argOf('underlying') ?? 'BTC') as OptionUnderlying;
/** Same value as apps/web's FRESH_MS.option — change both together */
const FRESH_MS = 15_000;
const SAMPLE_MS = 5_000;

interface Probe {
  label: string;
  client: ReturnType<typeof okxAdapter.createPublicClient>;
}

const ONLY = argOf('only');
const probes: Probe[] = [
  { label: 'okx', client: okxAdapter.createPublicClient() },
  { label: 'deribit', client: deribitAdapter.createPublicClient() },
].filter((p) => ONLY === undefined || p.label === ONLY);

async function run(p: Probe): Promise<void> {
  const expiries = await p.client.getOptionExpiries(UNDERLYING, 'coin');
  const expiryTs = expiries.find((ts) => ts > Date.now());
  if (expiryTs === undefined) {
    console.log(`[${p.label}] 没有未来到期日，跳过`);
    return;
  }
  const when = new Date(expiryTs).toISOString().slice(0, 10);

  /**
   * The denominator is **split by settlement family**. The first version
   * used the `getOptionChain(..., 'coin')` family as the denominator and got
   * "fresh fractions" of 180%/200% — numerator larger than denominator. The
   * reason is in OKX's `watchOptionQuotes` comment: **both settlement
   * families are merged into one stream**, and consumers tell them apart by
   * `ref.symbol`. The page renders only one family at a time (the pro view
   * has a settlement selector), so splitting by family matches "the table on
   * screen"; symbols outside both families aren't counted (they're what
   * pushed the fraction past 100%).
   */
  const chains = new Map<string, Set<string>>();
  for (const settle of ['coin', 'usd'] as const) {
    try {
      const c = await p.client.getOptionChain(UNDERLYING, expiryTs, settle);
      chains.set(settle, new Set(c.quotes.map((q) => q.ref.symbol)));
    } catch {
      // A whole family not existing is normal (e.g. Deribit has no
      // USD-margined family)
    }
  }
  const known = new Set<string>();
  for (const set of chains.values()) for (const s of set) known.add(s);
  console.log(
    `[${p.label}] ${UNDERLYING} @ ${when}：` +
      [...chains].map(([k, v]) => `${k} ${v.size} 个`).join(' / ') +
      `，订 WS 观察 ${SECONDS}s…`,
  );

  /** symbol → arrival time of the latest frame */
  const lastAt = new Map<string, number>();
  /**
   * symbol → frames received (to tell "constant heartbeat pushes" from
   * "push on change")
   */
  const frames = new Map<string, number>();
  let outside = 0;
  let totalFrames = 0;
  const sub = p.client.watchOptionQuotes(UNDERLYING, expiryTs);

  const freshOf = (set: Set<string>, now: number): number => {
    let n = 0;
    for (const sym of set) {
      const at = lastAt.get(sym);
      if (at !== undefined && now - at < FRESH_MS) n += 1;
    }
    return n;
  };

  const samples: {
    settle: string;
    fresh: number;
    total: number;
    afterKill: boolean;
  }[] = [];
  const timer = setInterval(() => {
    const now = Date.now();
    const parts: string[] = [];
    for (const [settle, set] of chains) {
      const fresh = freshOf(set, now);
      samples.push({
        settle,
        fresh,
        total: set.size,
        afterKill: killedAt > 0 && now > killedAt,
      });
      parts.push(
        `${settle} ${String(fresh).padStart(3)}/${set.size} (${((fresh / set.size) * 100).toFixed(0)}%)`,
      );
    }
    console.log(
      `[${p.label}] +${String(samples.length && Math.round((samples.length / Math.max(chains.size, 1)) * (SAMPLE_MS / 1000))).padStart(3)}s  ` +
        `15s 内来过帧: ${parts.join('  ')}   帧总数 ${totalFrames}`,
    );
  }, SAMPLE_MS);

  const stop = setTimeout(() => sub.unsubscribe(), SECONDS * 1000);
  /**
   * When REST was killed (used to split samples into "before / after the
   * kill")
   */
  let killedAt = 0;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Restoring fetch **must hang off finally, not a separate timer** — the
   * first version did that, and the restore time collided with this stream
   * finishing, so the next stream (deribit) started while REST was still
   * blocked and reported "get_instruments 失败" (failed) straight away,
   * looking like "the deribit probe can't connect" when the probe itself had
   * killed it. Such false reds are worse than no test: they get taken as
   * conclusions.
   */
  let restoreFetch: (() => void) | undefined;
  if (KILL_REST_AFTER > 0) {
    killTimer = setTimeout(() => {
      const real = globalThis.fetch;
      let blocked = 0;
      const stub = () => {
        blocked += 1;
        return Promise.reject(new TypeError('Failed to fetch (probe)'));
      };
      // Copy non-call properties like preconnect, so fetch isn't replaced by
      // an incompletely shaped function
      globalThis.fetch = Object.assign(stub, real) as unknown as typeof fetch;
      killedAt = Date.now();
      console.log(
        `[${p.label}] >>> 已切断 REST（拦 fetch），WS 连接不动。继续观察…`,
      );
      restoreFetch = () => {
        globalThis.fetch = real;
        console.log(`[${p.label}] <<< 已恢复 REST（期间拦下 ${blocked} 次）`);
        restoreFetch = undefined;
      };
    }, KILL_REST_AFTER * 1000);
  }

  try {
    for await (const q of sub as AsyncIterable<OptionQuote>) {
      totalFrames += 1;
      if (!known.has(q.ref.symbol)) {
        outside += 1;
        continue;
      }
      lastAt.set(q.ref.symbol, Date.now());
      frames.set(q.ref.symbol, (frames.get(q.ref.symbol) ?? 0) + 1);
    }
  } catch (e) {
    console.warn(
      `[${p.label}] 订阅中断: ${e instanceof Error ? e.message : e}`,
    );
  } finally {
    clearInterval(timer);
    clearTimeout(stop);
    if (killTimer) clearTimeout(killTimer);
    restoreFetch?.();
    sub.unsubscribe();
  }

  // Average seconds per frame per instrument: far below 15s ≈ constant
  // heartbeat pushes (everything always fresh); near or above 15s = push on
  // change (only the few active ones pass isFresh)
  const counts = [...frames.values()].sort((a, b) => a - b);
  const median = counts.length
    ? (counts[Math.floor(counts.length / 2)] ?? 0)
    : 0;
  const gapS = median > 0 ? (SECONDS / median).toFixed(1) : '∞';
  const stat = (rows: typeof samples, set: Set<string>) => {
    if (!rows.length) return '—';
    const avg = rows.reduce((a, b) => a + b.fresh, 0) / rows.length;
    const low = Math.min(...rows.map((x) => x.fresh));
    return `平均 ${avg.toFixed(1)}/${set.size}（${((avg / set.size) * 100).toFixed(0)}%）、最低 ${low}`;
  };
  for (const [settle, set] of chains) {
    const mine = samples.filter((x) => x.settle === settle);
    const before = mine.filter((x) => !x.afterKill);
    const after = mine.filter((x) => x.afterKill);
    console.log(
      `[${p.label}] === ${settle} 本位「15s 内新鲜」：` +
        `REST 正常时 ${stat(before, set)}` +
        (KILL_REST_AFTER > 0 ? `  ｜  REST 打死后 ${stat(after, set)}` : ''),
    );
  }
  console.log(
    `[${p.label}] === 帧总数 ${totalFrames}（其中不在两族链内、已忽略: ${outside}）；` +
      `中位合约约 ${gapS}s 一帧 → ${
        median > 0 && SECONDS / median < FRESH_MS / 1000
          ? '近似心跳恒推'
          : '变动才推'
      }`,
  );
}

for (const p of probes) {
  try {
    await run(p);
  } catch (e) {
    console.warn(
      `[${p.label}] 整路失败: ${e instanceof Error ? e.message : e}`,
    );
  }
}
process.exit(0);
