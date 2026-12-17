import { useEffect, useReducer } from 'react';

/**
 * Forces a re-render every `ms` while `active`, **so time-dependent checks
 * actually get recomputed**.
 *
 * ## Why it's needed
 *
 * Checks like "is this data still fresh" read `Date.now()` (see `isFresh` in
 * stores/market), and React doesn't re-render just because time passes.
 * Normally that's fine: every WS frame and every REST response pushes a render
 * along the way. **But in exactly the failure case, both drivers disappear at
 * once**:
 *
 * - WS stops feeding → zustand gets no new frames;
 * - REST keeps failing → react-query **doesn't notify observers** of repeated
 *   failures with "structurally identical results" (same error, same data;
 *   structural sharing swallows the notification).
 *
 * So "is the WS still supplying data" stays stuck at the last computed value,
 * and the UI holds stale data while claiming all is well. Measured (#337,
 * dashboard market overview): the WS entry was 109 seconds stale and REST
 * failed another round in between (`errorUpdatedAt` advanced 30s), yet the
 * error line still didn't show; forcing one re-render by hand flipped it
 * immediately.
 *
 * **Don't count on "the query is polling anyway, so it'll re-render"**: that
 * statement is wrong. I wrote it once in a #336 comment; the option chain
 * happening to flip was only because that page has many queries and something
 * else was driving renders — coincidence.
 *
 * ## Trade-off
 *
 * Only on for the stretch where it's really needed (`active` is usually "this
 * query is in a failed state"); when healthy it produces not a single render —
 * the same trade-off as the perps page's stale heartbeat (#332). Use the
 * corresponding freshness threshold as the period: the check flips at most one
 * period late.
 */
export function useStaleTick(active: boolean, ms: number): void {
  // Nobody reads the value itself; all we want is "dispatch = re-render"
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(bump, ms);
    return () => clearInterval(timer);
  }, [active, ms]);
}
