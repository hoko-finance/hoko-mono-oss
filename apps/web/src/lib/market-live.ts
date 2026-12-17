import { channelFresh } from '@/stores/market';

/**
 * Shared helpers for "WS fanout first, REST polling as fallback" (public
 * REST polling retired).
 * The uniform pattern for migrating page data sources:
 *   1. useMarketChannel(s) subscribes to md:* channels (engine fans out via
 *      Redis, api forwards);
 *   2. useQuery keeps the original REST polling, but refetchInterval uses
 *      restInterval() — slowing to the fallback cadence while the channel has
 *      fresh pushes (the first-screen snapshot + disconnect fallback still
 *      rely on it);
 *   3. merged at render: fresh WS data in the store overrides REST results.
 * Contract metadata like expiries/strikes isn't covered here and still goes
 * through REST + cache.
 */

/** Fallback polling interval REST drops to while WS is fresh */
export const REST_FALLBACK_MS = 30_000;

/**
 * Cadence market queries drop to while the tab is hidden.
 *
 * Why not "stop when hidden": these pages allow placing orders right after
 * switching back, and stopping polling would mean stale prices the moment
 * the tab returns to the foreground (the `refetchOnWindowFocus` catch-up
 * takes an RTT to come back). 30s is the compromise of "don't burn the
 * server while unwatched, yet have a not-too-stale number on return".
 *
 * Why this tier is needed: market queries all use
 * `refetchIntervalInBackground: true` (refreshing in the background too), so
 * a forgotten background tab keeps hitting at foreground cadence — at
 * `/perps/market`'s 2s that's 30 req/min, growing linearly with every extra
 * tab. Browsers throttle timers on hidden pages themselves, but policies
 * differ by vendor and whether pages holding a WebSocket are exempt is
 * uncertain, so it can't be a design assumption.
 */
export const HIDDEN_MS = 30_000;

/**
 * Whether the tab is currently hidden (SSR / non-browser environments count
 * as visible).
 *
 * Local debugging note: Claude Code's preview browser tab has
 * `visibilityState` **always hidden**, so in the preview the page always
 * runs the slowed tier (market data every 30s, WS disconnecting after five
 * minutes). That's not a bug. To verify foreground behavior in the preview,
 * override `document.visibilityState` in the page and dispatch a
 * `visibilitychange`.
 */
function hidden(): boolean {
  return (
    typeof document !== 'undefined' && document.visibilityState === 'hidden'
  );
}

/**
 * Market environment (same values as the server's adapters
 * core/market-env): demo trading and live are two independent matching
 * books, and channel names and store keys both carry this dimension, so a
 * demo account never reads live quotes.
 */
export type MarketEnv = 'live' | 'demo';

/**
 * The bound account's demo flag → market environment. undefined = account
 * environment not loaded yet; no subscription then (subscribing to the
 * wrong environment is far worse than subscribing a few hundred ms late),
 * and the page uses the REST first screen as usual.
 */
export function marketEnvOf(
  simulated: boolean | undefined,
): MarketEnv | undefined {
  if (simulated === undefined) return undefined;
  return simulated ? 'demo' : 'live';
}

/**
 * md:option:{exchange}:{env}:{underlying}:{expiryTs}; undefined when env is
 * unknown
 */
export function optionChannel(
  exchange: string,
  env: MarketEnv | undefined,
  underlying: string,
  expiryTs: number | undefined,
): string | undefined {
  if (env === undefined || expiryTs === undefined) return undefined;
  return `md:option:${exchange}:${env}:${underlying}:${expiryTs}`;
}

/** md:book:{exchange}:{env}:{symbol}; undefined when env is unknown */
export function bookChannel(
  exchange: string,
  env: MarketEnv | undefined,
  symbol: string | undefined,
): string | undefined {
  if (env === undefined || symbol === undefined) return undefined;
  return `md:book:${exchange}:${env}:${symbol}`;
}

/**
 * Perp exchanges wired into public WS fanout (a subset of the engine
 * publisher's DEMAND_EXCHANGES). Both the perp page's market snapshot and
 * the position panel's live PnL use it to decide "subscribe to the ticker
 * channel or not": subscribing on an exchange with no publisher just writes
 * a useless demand key, leaving it purely on REST / snapshots.
 *
 * ⚠️ The env in the channel name comes from marketEnvOf(simulated), which
 * **ignores the exchange** — the server's marketEnvFor returns demo only for
 * exchanges "with separate demo public market data". The two agree today
 * (these exchanges are all in DEMO_PUBLIC in adapters core/market-env);
 * check both when adding an exchange, or we'd subscribe to a `:demo`
 * channel that engine never publishes.
 */
export const WS_TICKER_EXCHANGES: ReadonlySet<string> = new Set([
  'okx',
  'bitget',
]);

// Candle channel names (#601) live in their own file: the root tests/
// three-party contract test imports them directly, while this file is linked
// to the store via the `@/` alias, which that tsconfig can't resolve
export { candleChannel, WS_CANDLE_EXCHANGES } from './candle-channel';

/** md:ticker:{exchange}:{env}:{symbol}; undefined when env is unknown */
export function tickerChannel(
  exchange: string,
  env: MarketEnv | undefined,
  symbol: string | undefined,
): string | undefined {
  if (env === undefined || symbol === undefined) return undefined;
  return `md:ticker:${exchange}:${env}:${symbol}`;
}

/**
 * The tier in effect (keyed by "channel group + both thresholds"), with the
 * time it took effect. See "hold the gear on shifts" at the end of
 * restInterval. Keys are built per call and switching contracts leaves old
 * keys behind, so the whole map is dropped once it overflows — it's pure
 * optimization state; losing it at most makes the next shift one beat
 * early, without affecting correctness.
 */
const gearLatch = new Map<string, { value: number; at: number }>();
const GEAR_LATCH_MAX = 200;

/**
 * Dynamic polling interval with two slowdown tiers:
 *   1. tab hidden → HIDDEN_MS (this tier takes priority, regardless of
 *      channel freshness);
 *   2. all listed channels have fresh pushes → REST_FALLBACK_MS fallback;
 *      otherwise full speed.
 * An undefined channel (not subscribed this time, e.g. account environment
 * unknown) counts as not fresh and keeps full speed.
 *
 * react-query re-evaluates this function each round, and on returning to the
 * foreground `refetchOnWindowFocus` first sends a catch-up request and
 * recomputes the timer on success — so switching back never gets stuck on
 * the 30s tier.
 *
 * max rather than returning HIDDEN_MS directly: queries whose full speed is
 * already slower than 30s (e.g. every 60s) shouldn't speed up when hidden.
 *
 * **On a shift, hold the previous tier for one period** (gearLatch):
 * react-query re-evaluates this function on every render, and **clears and
 * rebuilds the timer whenever the value changes**
 * (QueryObserver#updateRefetchInterval, which acts only when
 * `nextRefetchInterval !== currentRefetchInterval`). When a channel's push
 * cadence hovers around maxAgeMs (e.g. a ticker frame every 7s, maxAge 6s),
 * the value flips between 30s and 2s, and the 2s tier lives only a second
 * each time before being cleared and rebuilt — **it never gets to fire**,
 * and the REST fallback stalls completely. The symptom is subtle: the path
 * still pushed over WS (e.g. book levels) keeps ticking, while only fields
 * from the REST snapshot (e.g. perp last/mark price) freeze, with no error
 * in the UI.
 *
 * The hold lasts `min(previous tier, fastMs)`: the fast tier must run one
 * full period of its own (so it fires at least once), while the slow tier
 * needn't — when the WS feed stops and it must return to the fast tier, it's
 * at most fastMs late.
 */
export function restInterval(
  channels: readonly (string | undefined)[],
  maxAgeMs: number,
  fastMs: number,
): () => number {
  const key = `${channels.join(',')}|${maxAgeMs}|${fastMs}`;
  return () => {
    const want = hidden()
      ? Math.max(fastMs, HIDDEN_MS)
      : channels.length > 0 && channels.every((c) => channelFresh(c, maxAgeMs))
        ? REST_FALLBACK_MS
        : fastMs;
    const now = Date.now();
    const prev = gearLatch.get(key);
    if (prev !== undefined && prev.value !== want) {
      // The previous tier hasn't lived one full period of its own: keep it
      // so its timer gets a chance to fire once
      if (now - prev.at < Math.min(prev.value, fastMs)) return prev.value;
    }
    if (prev?.value !== want) {
      if (gearLatch.size >= GEAR_LATCH_MAX) gearLatch.clear();
      gearLatch.set(key, { value: want, at: now });
    }
    return want;
  };
}

/**
 * For market queries with no WS channel to rely on (candles, the OKX book
 * and others still purely on REST): only the "slow down when hidden" tier.
 * These queries also have `refetchIntervalInBackground: true`, and without
 * this tier they'd be the busiest ones in background tabs.
 */
export function livePollInterval(fastMs: number): () => number {
  return () => (hidden() ? Math.max(fastMs, HIDDEN_MS) : fastMs);
}

/**
 * When the REST path fails, should a **live table** (perp order book /
 * option chain) be replaced **wholesale** by a "暂时取不到" (Temporarily
 * unavailable) line.
 *
 * The criterion is **whether the numbers on screen are still real right
 * now**, not "did the query error":
 *
 * - For a table relying entirely on REST, a failed path means frozen stale
 *   values, so replacing it wholesale and saying it's unavailable is right
 *   (e.g. the OKX perp order book: the free public WS only has books5, not
 *   enough DEPTH; see `WS_BOOK_EXCHANGES`).
 * - A table fed by WS must not be replaced. WS is an **already established
 *   connection**, unaffected by whether REST is alive; wiping real data
 *   being pushed live and replacing it with an error line throws away real
 *   data. Instead, "keep the table + one inline error line at the top" —
 *   the inline line can't be omitted; see the rules in lib/load-errors.tsx.
 * - If it never succeeded once (`hasSnapshot` false) there's nothing to
 *   draw: WS frames only cover the quote fields, while the skeleton (which
 *   levels / which strikes), funding rate and index price exist only in the
 *   REST snapshot. Then it must be replaced wholesale however fresh WS is.
 *
 * This branch didn't exist before #330: on a false offline reading queries
 * were **paused** (`fetchStatus='paused'`, no error), `error` was always
 * null, and that branch was unreachable. It surfaced only after #330
 * switched networkMode to 'always' site-wide, making them actually fail —
 * neither PR on its own would reveal it.
 *
 * The option chain (#335) and the perp order book share this one check
 * rather than each writing their own: both ask the same question. The only
 * difference is how `liveFromWs` is computed — the book comes wholesale from
 * one frame, a natural boolean, while the option chain is per contract and
 * takes "most contracts fresh right now"; reasoning in `optionQuotesLive`.
 */
export function shouldBlankLiveTable(s: {
  /** This table's query is currently in the failed state */
  failed: boolean;
  /**
   * The numbers on screen currently come from fresh WS frames (not the REST
   * snapshot's)
   */
  liveFromWs: boolean;
  /** At least one REST snapshot was fetched successfully */
  hasSnapshot: boolean;
}): boolean {
  if (!s.failed) return false;
  return !s.liveFromWs || !s.hasSnapshot;
}

/**
 * Whether the option chain counts as "live" right now: **most contracts**
 * received a WS frame within `FRESH_MS.option`.
 *
 * Why "most" rather than "any one" or some tuned ratio — measured (#335,
 * script `packages/exchange-adapters/conformance/option-ws-cadence.ts`):
 * both exchanges push option quotes **near-constantly like a heartbeat**, a
 * median of one frame per 1.0–1.4s, and the whole chain's fresh ratio is
 * either 100% (its minimum never dropped below full over hundreds of
 * seconds) or 0% when WS is down entirely. In other words, real states
 * have only two levels, with the middle ground appearing only during the
 * second or two of a cold-start subscription fan-out.
 *
 * So this 0.5 **isn't a tuned parameter but the midpoint between the two
 * levels** — it only needs to separate 100% from 0%; anywhere works, and
 * the middle is farthest from both. Don't "tune" it as a threshold; if
 * measurements ever stop being bimodal (e.g. an exchange switches to
 * push-on-change), it's this whole check that must change, not the number.
 */
export function optionQuotesLive(freshCount: number, total: number): boolean {
  if (total === 0) return false;
  return freshCount * 2 > total;
}
