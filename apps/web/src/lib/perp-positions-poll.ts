/**
 * Polling tiers for the position snapshot (#352).
 *
 * When the panel is on the "当前仓位" (Current positions) tab and the browser
 * tab is in the foreground, use the **3s** fast tier: when the server read
 * endpoint sees a snapshot older than 3s it runs a read-only getPositions
 * fast path and soft-waits for it, so nearly every read at this tier is fresh
 * — position size changes (add / reduce, a chunk taken out by a stop) show up
 * on the row within one period plus one upstream round trip at most. Mark
 * price and PnL are computed live over WS (#351), independent of this.
 *
 * Other tabs 10s: those tabs don't show position rows at all; only the order
 * panel's position card and the position matching in "当前委托" (Open orders)
 * read it, and 10s is enough. Background browser tabs are stopped naturally by
 * react-query's `refetchIntervalInBackground` (default false); no extra tier
 * needed.
 *
 * Why not "3s whenever the page is visible": the positions tab is one of four,
 * and hitting upstream every 3s while one of the other three is open is pure
 * waste; "which tab is being viewed" is the real demand signal.
 */
export const POSITIONS_POLL_FAST_MS = 3_000;
export const POSITIONS_POLL_MS = 10_000;

/**
 * When a read is slower than the period, the next beat is at least this long
 * after the previous one **returns** (see {@link sendAnchoredBeat}). Also the
 * fixed value returned when "past due". Can't be 0: react-query treats
 * `refetchInterval === 0` as "polling off".
 */
export const POSITIONS_POLL_MIN_GAP_MS = 1_000;

/**
 * Schedule the next beat by "the moment the previous one was **sent**"
 * (#357).
 *
 * react-query 5's `refetchInterval` is nominally setInterval, but in fact the
 * observer clears and restarts the timer on every query state change (sent,
 * returned, errored) (query-core `queryObserver.js`'s
 * `onQueryUpdate → #updateTimers`). So the real cadence is "one period after
 * the previous one **returns**" = period + one read's duration: when upstream
 * is slow the read endpoint soft-waits the fast path for 1.5s, the 3s fast
 * tier becomes 4.5s, and "3s at most" doesn't hold. Measured in the browser
 * by injecting a 5s delay into `/perps/positions`: the next request always
 * went out 3.0s after the previous one returned.
 *
 * The fix passes `refetchInterval` as a function, re-evaluated on every
 * restart, returning "how long until the next beat's **absolute moment**".
 * Two constraints that can't be dropped:
 *
 * - **The return value either targets an absolute moment or is a fixed
 *   value**: `useQuery` calls `setOptions` on every render, and a value
 *   different from last time restarts the timer (end of setOptions in
 *   `queryObserver.js`). The position panel re-renders often with WS PnL: a
 *   countdown targeting an absolute moment still lands on the same point on
 *   each restart; a fixed value doesn't trigger restarts at all. Anything
 *   else (varying with now without pointing at a fixed moment) gets pushed
 *   back again and again.
 * - **When past due, return a fixed value (the floor)**: in a background tab
 *   beats keep going but send no request (`isFocused` false), so the moment
 *   stays "past due"; a fixed value means no restart however much it renders,
 *   and back in the foreground a request goes out within one floor at most.
 *   **Can't return 0**, see {@link POSITIONS_POLL_MIN_GAP_MS}.
 *
 * - **Within a grace period just after the due moment, reuse the last
 *   returned value** (#606). There's a window between the due moment and the
 *   timer callback: when the main thread is busy the callback arrives a few
 *   ms late, and a render evaluated then gets "past due". Returning the floor
 *   right then differs from the running countdown, so the timer is cleared
 *   and re-armed to fire one floor later — **this beat is pushed back by one
 *   floor** (the 3s fast tier becomes 4s). With a virtual clock, aligning a
 *   render to the due moment reproduces it deterministically (test
 *   "重渲染与到点同一时刻" (re-render at the due moment)). The last returned
 *   value is exactly the interval of that period's observer's current timer
 *   (react-query restarts as soon as the value changes, so the two are always
 *   equal); returning it unchanged means no restart, and the pending callback
 *   fires when due. The grace period is one floor: still not sent beyond it
 *   most likely means a "callback ran but didn't send" state like background
 *   / offline / in-flight dedupe, so fall back to the fixed value and stop
 *   spinning. Cost: what's pending during the grace period may be a tiny
 *   interval (a render landing a few ms before due); if the callback doesn't
 *   send, it re-fires at that interval, at most grace period / that interval
 *   times (test "长期过点" (long past due)); this isn't new — a render a few ms
 *   before due already shrinks the interval to a few ms.
 *   One record per period: observers of the fast and slow tiers share this
 *   one anchor, each with its own timer. With several observers on one tier
 *   (the order panel and the chart both read the slow tier) the record is the
 *   last one rendered, and other observers may still be restarted after due —
 *   harmless: it's the same query, the last recorded timer fires when due,
 *   and once sent onQueryUpdate realigns all observers to the next beat.
 *
 * The anchor is set by queryFn (`markSent` / `markSettled`) — refetches
 * triggered by pushes set it too, so a push isn't immediately followed by
 * another polling beat.
 */
export function sendAnchoredBeat(minGapMs = POSITIONS_POLL_MIN_GAP_MS) {
  let sentAt = Number.NEGATIVE_INFINITY;
  let settledAt = Number.NEGATIVE_INFINITY;
  /**
   * Period → last returned value, i.e. the interval of that period's
   * observer's current timer (see the #606 constraint)
   */
  const armed = new Map<number, number>();
  return {
    markSent(at: number = Date.now()): void {
      sentAt = at;
    },
    markSettled(at: number = Date.now()): void {
      settledAt = at;
    },
    /** How long until the next beat for period `periodMs` */
    remaining(periodMs: number, now: number = Date.now()): number {
      const due = Math.max(sentAt + periodMs, settledAt + minGapMs);
      const left = due - now;
      let next: number;
      if (left > 0) next = Math.min(periodMs, left);
      else if (-left < minGapMs) next = armed.get(periodMs) ?? minGapMs;
      else next = minGapMs;
      armed.set(periodMs, next);
      return next;
    },
  };
}

/**
 * Anchor for the single `['perp-positions']` query (observers of the fast and
 * slow tiers share the same send)
 */
export const positionsBeat = sendAnchoredBeat();

export function positionsPoll(fast: boolean): {
  staleTime: number;
  refetchInterval: () => number;
} {
  const period = fast ? POSITIONS_POLL_FAST_MS : POSITIONS_POLL_MS;
  return {
    staleTime: fast ? 1_000 : 5_000,
    refetchInterval: () => positionsBeat.remaining(period),
  };
}
