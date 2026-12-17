import { formatDecimal } from '../decimal-format';

// ---------- deferred TP/SL legs → conditional order specs ----------
// (pure functions; shared by api's order chain and engine's entry trigger)

/**
 * Number → decimal string (no scientific notation, trailing zeros removed).
 * Implementation consolidated into decimal-format's `formatDecimal` (#399):
 * this used to carry its own "toPrecision(15) then toFixed(12)", but
 * `Number()` turns it back into the same double, and 12-digit fixed point
 * prints the tail as is (84471.13 → '84471.130000000005'), not removing the
 * noise at all.
 *
 * Audit W-L6 (2026-09-02)'s constraint still holds: 12 decimals, so a
 * low-priced coin with tick down to 1e-9 isn't squashed to 0. Prices in the
 * perp planner that **land on the tick grid** go through
 * `formatGridDecimal(x, tick)`, stringified to the tick's decimals; this is
 * only for values without a grid (reference prices, option-side prices
 * computed from percentages).
 */
export function decStr(n: number, dp = 12): string {
  return formatDecimal(n, dp);
}
