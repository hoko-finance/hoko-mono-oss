import {
  aggregateRth,
  type RthSession,
  type RthTimeframe,
  rthBuckets,
  spansOf,
} from './rth-bars';

/**
 * Stored RTH daily bars (#1927): what makes a stored row still right, and how
 * weekly / monthly bars come out of daily ones.
 *
 * The api keeps one row per closed session day (apps/api/src/lib/rth-daily.ts,
 * table `hoko.rth_daily_bars`) and every user's chart reads them. A row is
 * only as right as the session spans it was cut on, and those change when the
 * session table or a calendar changes (a holiday added, an early close fixed,
 * the 15m grid floor). So each row stores its day's spans, written by
 * `rthDaySignature`, plus `RTH_DAILY_VERSION`; on read a row counts only when
 * both still match what this code computes for that day — otherwise it is
 * rebuilt. Only the days that changed are rebuilt, not the whole series.
 */

/**
 * Bump when the aggregation itself changes in a way the spans don't show
 * (how a bar is cut from its rows): every stored row is then rebuilt
 */
export const RTH_DAILY_VERSION = 1;

/**
 * A session day's spans as text (`start-end` in ms, comma-joined): equal
 * exactly when the day would be cut the same way
 */
export function rthDaySignature(session: RthSession): string {
  return session.spans.map(([a, b]) => `${a}-${b}`).join(',');
}

/**
 * 1D RTH bars (ascending, each stamped with its session's first open, as
 * `aggregateRth` stamps them) → bars of `tf` (N days, weeks, months).
 *
 * Exact, not an approximation: open / high / low / close / volume compose
 * across a partition, and the 1D buckets partition every multi-day bucket
 * (`rthBuckets` groups whole session days), so folding the 15m rows into days
 * and the days into weeks gives the same bar as folding the rows into weeks
 * directly. A day bar sits at its session's open, inside the session's first
 * span, which is what `aggregateRth` keys on. `sessions` must cover the bars.
 */
export function rthDailyToBuckets<
  T extends {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number | undefined;
  },
>(daily: readonly T[], tf: RthTimeframe, sessions: readonly RthSession[]): T[] {
  return aggregateRth(daily, spansOf(sessions), rthBuckets(tf, sessions));
}
