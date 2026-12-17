/** engine general-purpose helpers (same semantics as api's same-name ones) */

import { formatDecimal } from '@hoko/schemas';

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms),
    ),
  ]);
}

/**
 * Number → decimal string (no scientific notation, trailing zeros stripped).
 * Implementation consolidated into @hoko/schemas `formatDecimal` (#399):
 * previously this was "toPrecision(15) then toFixed(12)"; `Number()` turned it
 * back into the same double, and 12-digit fixed point printed the tail as is
 * (84471.13 → '84471.130000000005'), which landed in orders.price,
 * conditional-order specs and notification copy. The 12-decimal constraint
 * (audit W-L6: don't squash contracts with tick < 1e-8 to '0') is unchanged.
 */
export function decStr(n: number, dp = 12): string {
  return formatDecimal(n, dp);
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
