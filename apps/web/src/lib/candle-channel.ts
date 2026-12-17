import type { CandleInterval } from '@hoko/schemas';

/**
 * Market environment (same meaning as market-live's MarketEnv; not imported
 * here — see the note at the end of the file for why)
 */
type Env = 'live' | 'demo';

/**
 * Exchanges with candle pushes (#601): engine's publisher only opens
 * upstreams for exchanges that implement watchCandles (OKX / Bitget).
 * Exchanges not in the set aren't subscribed — a subscription would just be
 * a channel that never pushes; the chart still relies on REST polling, and
 * it would waste one of the connection's subscription slots (hub caps each
 * connection at 32).
 */
export const WS_CANDLE_EXCHANGES: ReadonlySet<string> = new Set([
  'okx',
  'bitget',
]);

/**
 * md:candle:{exchange}:{env}:{symbol}:{interval} (#601). Three-party
 * contract: the api hub's allowlist and engine's parseDemand both recognize
 * this format, guarded by tests/candle-channel-contract.test.ts.
 * Returns undefined when env is unknown or the exchange has no candle push
 * (the caller uses REST only).
 */
export function candleChannel(
  exchange: string,
  env: Env | undefined,
  symbol: string | undefined,
  interval: CandleInterval,
): string | undefined {
  if (env === undefined || symbol === undefined) return undefined;
  if (!WS_CANDLE_EXCHANGES.has(exchange)) return undefined;
  return `md:candle:${exchange}:${env}:${symbol}:${interval}`;
}

/*
 * Why a separate file that imports no `@/` modules:
 * tests/candle-channel-contract.test.ts cross-checks the channel format
 * across web / api hub / engine and imports this from the repo root; the
 * root tests/ tsconfig doesn't know apps/web's `@/` alias, so going through
 * the market-live → store chain would fail to resolve.
 */
