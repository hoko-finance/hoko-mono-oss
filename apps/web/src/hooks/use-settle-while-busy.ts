import { useEffect, useRef } from 'react';

/** How often an in-flight line re-checks its 20s timeout */
export const SETTLE_TICK_MS = 1000;

/**
 * While something is in flight on the chart ("改单中" (Amending), "撤单中"
 * (Canceling), "平仓中" (Closing), "挂单中" (Placing)…), run `settle` every
 * second: each line settles when the list shows the result, and this tick is
 * what still ends it on the 20s timeout when the list never catches up.
 *
 * One hook for what six chart hosts each wrote out (order lines, plan lines,
 * entry lines, TP/SL drag-out / amend / cancel; 2026-10-21 review). `settle`
 * is read fresh on every tick, so it may close over the latest render; the
 * timer only restarts when `busy` flips.
 */
export function useSettleWhileBusy(busy: boolean, settle: () => void): void {
  const ref = useRef(settle);
  ref.current = settle;
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => ref.current(), SETTLE_TICK_MS);
    return () => clearInterval(id);
  }, [busy]);
}
