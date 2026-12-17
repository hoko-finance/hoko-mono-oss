/**
 * Waiting out a throttled candle page, shared by both charts' data sources:
 * Vela's provider (lib/vela/provider.ts) and the TradingView datafeed
 * (lib/tv/datafeed.ts). It sits outside both because lib/tv is stripped from
 * the source-available edition while the Vela chart ships in it.
 *
 * Why every history page needs it: deep loads chain pages back to back, and
 * the whole site shares one egress IP. Bitget's history-candles answers
 * `rate limited` (the api wraps it as 502) after 7–20 consecutive pages
 * (measured 2026-10-21 on TradingView, 2026-11-14 on Vela: a 22m page is ~16
 * one-minute pages and broke at the 8th), while the same page alone is fine.
 * Unretried, Vela reads the failed page as "nothing earlier" and ends the
 * backfill as `genesis` a day into history.
 */

/**
 * The candles endpoint answered with an error status. Thrown by the caller's
 * fetchCandles so the data source can tell "wait and retry" from "won't
 * work": a throttled upstream surfaces as 502 (the api wraps every upstream
 * error, Bitget's `rate limited` included) or our own 429, while a 400 (bad
 * symbol / interval / price basis) fails the same on every try — retrying it
 * only held the first screen's error back by 3.5s
 */
export class CandlesHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'CandlesHttpError';
  }
}

/**
 * Worth retrying: throttling, server / upstream errors, and anything without
 * a status (network failure, timeout)
 */
export function isRetriableCandleError(e: unknown): boolean {
  if (!(e instanceof CandlesHttpError)) return true;
  return e.status === 429 || e.status >= 500;
}

/** Retries per failed page, after the first try */
export const CANDLE_PAGE_RETRIES = 3;

/** Backoff before retry `attempt` (from 0): 500 / 1000 / 2000 ms */
export const candleRetryDelayMs = (attempt: number): number =>
  500 * 2 ** attempt;

/**
 * One page, retried on retriable failures with backoff; a non-retriable one
 * or the last failure is thrown as is
 */
export async function fetchCandlePage<T>(
  fetchPage: () => Promise<T>,
  retryDelayMs: (attempt: number) => number = candleRetryDelayMs,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchPage();
    } catch (e) {
      if (attempt >= CANDLE_PAGE_RETRIES || !isRetriableCandleError(e)) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, retryDelayMs(attempt)));
    }
  }
}
