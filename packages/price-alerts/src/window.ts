import {
  civilDay,
  DAY_MS,
  knownZone,
  rthSessions,
  sessionSpecOfBase,
  type TradFiSession,
  wallTime,
} from '@hoko/market-hours';
import type { PriceAlert, PriceAlertActiveWindow } from '@hoko/schemas';

/**
 * Whether an alert may fire at instant `t` (#2051, its `activeWindow`).
 * Outside the window nothing fires; the tick still primes the next one, so
 * a crossing that happened outside doesn't ring when the window opens.
 */

/**
 * The regular-hours table for a contract, by its base (`AAPL-USDT-PERP` →
 * `AAPL`). Crypto has none: 24 / 7 has no "trading hours", and the dialog
 * doesn't offer the choice there. BTC / ETH's borrowed ETF hours (the
 * chart's session option, #1950) are deliberately not used: an alert on
 * BTC "in trading hours" would silently mean "while IBIT trades"
 */
export function alertSessionSpec(symbol: string): TradFiSession | null {
  return sessionSpecOfBase(symbol.split('-')[0] ?? symbol);
}

/**
 * Regular sessions around a moment, cached per contract and UTC day: a
 * session table lookup walks calendars, and the evaluator asks on every
 * tick. Bounded: cleared wholesale past a size no session reaches in a day
 */
const sessionCache = new Map<
  string,
  ReadonlyArray<readonly [number, number]>
>();
const SESSION_CACHE_MAX = 512;

function spansAround(
  spec: TradFiSession,
  key: string,
  t: number,
): ReadonlyArray<readonly [number, number]> {
  const day = Math.floor(t / DAY_MS);
  const k = `${key}|${day}`;
  const hit = sessionCache.get(k);
  if (hit) return hit;
  // A day each side: a session that opened yesterday evening (futures) or
  // closes after UTC midnight (Asia)
  const spans = rthSessions(
    spec,
    (day - 1) * DAY_MS,
    (day + 2) * DAY_MS,
  ).flatMap((s) => s.spans);
  if (sessionCache.size >= SESSION_CACHE_MAX) sessionCache.clear();
  sessionCache.set(k, spans);
  return spans;
}

/** Inside the contract's regular hours; false without a session table */
export function inRegularSession(symbol: string, t: number): boolean {
  const spec = alertSessionSpec(symbol);
  if (!spec) return false;
  return spansAround(spec, symbol, t).some(([a, b]) => t >= a && t < b);
}

/** ISO weekday (1 = Monday) of a civil day (1970-01-01 was a Thursday) */
function isoWeekday(day: number): number {
  return ((((day + 3) % 7) + 7) % 7) + 1;
}

/** Inside a custom window; an unknown time zone counts as never inside */
export function inCustomWindow(
  w: Extract<PriceAlertActiveWindow, { kind: 'custom' }>,
  t: number,
): boolean {
  if (!knownZone(w.timeZone)) return false;
  const zone = { kind: 'iana', name: w.timeZone } as const;
  const day = civilDay(zone, t);
  const minute = (t - wallTime(zone, day, 0)) / 60_000;
  const days = new Set(w.days);
  if (w.endMin > w.startMin) {
    return (
      days.has(isoWeekday(day)) && minute >= w.startMin && minute < w.endMin
    );
  }
  // Past midnight: tonight's part belongs to today, the early hours to
  // yesterday's window
  return (
    (days.has(isoWeekday(day)) && minute >= w.startMin) ||
    (days.has(isoWeekday(day - 1)) && minute < w.endMin)
  );
}

/** Whether `alert` may fire at `t` */
export function alertActiveAt(
  alert: Pick<PriceAlert, 'activeWindow' | 'symbol'>,
  t: number,
): boolean {
  const w = alert.activeWindow;
  if (!w || w.kind === 'always') return true;
  if (w.kind === 'session') return inRegularSession(alert.symbol, t);
  return inCustomWindow(w, t);
}
