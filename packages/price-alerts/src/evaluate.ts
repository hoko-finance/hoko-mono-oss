import { barBucketStart, parseBarTimeframe } from '@hoko/market-hours';
import type { PriceAlert, PriceAlertCondition } from '@hoko/schemas';
import { targetLevelAt } from './line-value';
import { alertActiveAt } from './window';

/** One price observation: tick time (ms) and last price */
export interface PricePoint {
  time: number;
  price: number;
}

export type EvaluateResult =
  | {
      fired: false;
      /** The alert, unchanged (same object) */
      alert: PriceAlert;
    }
  | {
      fired: true;
      /**
       * The alert after firing: new lastTriggeredAt / triggerCount (and
       * lastBarStart for `perBar`); `triggered` when this was its last
       */
      alert: PriceAlert;
      direction: 'up' | 'down';
      /**
       * What the price reached: the line's level at `cur.time`, the channel
       * bound it crossed / is past, or the price itself inside a channel
       */
      level: number;
      /**
       * Time between the two ticks that straddle the level. Large after the
       * computer slept or the feed dropped: the crossing happened somewhere
       * inside it, so the caller can say the alert may be late rather than
       * pretend it rang on time.
       */
      gapMs: number;
    };

function crossing(
  condition: PriceAlertCondition,
  prev: number,
  l0: number,
  cur: number,
  l1: number,
): 'up' | 'down' | undefined {
  // Touching counts as reaching (`>=` / `<=` on the current side), while the
  // previous side is strict: a tick that lands exactly on the line fires
  // once, and the next tick moving on from the line does not fire again.
  if (condition !== 'crossDown' && prev < l0 && cur >= l1) return 'up';
  if (condition !== 'crossUp' && prev > l0 && cur <= l1) return 'down';
  return undefined;
}

interface Hit {
  direction: 'up' | 'down';
  level: number;
}

/** A channel's bounds, touching counting as inside (as touching a line) */
const inside = (p: number, lo: number, hi: number) => p >= lo && p <= hi;

/**
 * The channel conditions (#2051). Entering / leaving need the tick before
 * (an event, like a crossing); inside / outside hold on every tick (a
 * state). The direction says which bound: up = the upper side
 */
function channelHit(
  condition: PriceAlertCondition,
  prev: number | undefined,
  cur: number,
  lo: number,
  hi: number,
): Hit | undefined {
  const upper = { direction: 'up', level: hi } as const;
  const lower = { direction: 'down', level: lo } as const;
  switch (condition) {
    case 'enterChannel':
      if (prev === undefined || inside(prev, lo, hi) || !inside(cur, lo, hi))
        return undefined;
      // From below it came up through the lower bound, and the other way
      return prev < lo
        ? { direction: 'up', level: lo }
        : { direction: 'down', level: hi };
    case 'exitChannel':
      if (prev === undefined || !inside(prev, lo, hi) || inside(cur, lo, hi))
        return undefined;
      return cur > hi ? upper : lower;
    case 'insideChannel':
      return inside(cur, lo, hi)
        ? { direction: cur - lo <= hi - cur ? 'down' : 'up', level: cur }
        : undefined;
    case 'outsideChannel':
      return cur > hi ? upper : cur < lo ? lower : undefined;
    default:
      return undefined;
  }
}

/** What the condition says about these ticks, or undefined (no firing) */
function hitOf(
  alert: PriceAlert,
  prev: PricePoint | undefined,
  cur: PricePoint,
): Hit | undefined {
  const t = alert.target;
  if (t.kind === 'channel') {
    return channelHit(
      alert.condition,
      prev?.price,
      cur.price,
      Number(t.lower),
      Number(t.upper),
    );
  }
  const l1 = targetLevelAt(t, cur.time);
  if (l1 === undefined || !Number.isFinite(l1)) return undefined;
  // A state: the current tick alone. Strict — "above 100" isn't met at 100
  if (alert.condition === 'above')
    return cur.price > l1 ? { direction: 'up', level: l1 } : undefined;
  if (alert.condition === 'below')
    return cur.price < l1 ? { direction: 'down', level: l1 } : undefined;
  if (!prev) return undefined;
  const l0 = targetLevelAt(t, prev.time);
  if (l0 === undefined || !Number.isFinite(l0)) return undefined;
  const direction = crossing(alert.condition, prev.price, l0, cur.price, l1);
  return direction ? { direction, level: l1 } : undefined;
}

/** The bar `time` falls in for a `perBar` alert, or undefined */
function barOf(alert: PriceAlert, time: number): number | undefined {
  if (alert.frequency.kind !== 'perBar') return undefined;
  const tf = parseBarTimeframe(alert.frequency.timeframe);
  return tf ? barBucketStart(time, tf.unit, tf.count) : undefined;
}

/**
 * Whether `alert` fires between two price observations, and its state after.
 *
 * - `prev` undefined (first tick since the alert was created, edited or the
 *   page loaded): an event condition (crossing, entering / leaving a
 *   channel) only primes — price already sitting on one side of a new
 *   alert has not crossed anything. A state condition (above, below,
 *   inside / outside a channel) is judged on this tick alone, so "above
 *   100" made at 105 rings at once.
 * - The previous price is compared with the line **at the previous tick's
 *   time** and the current price with the line at the current time. A
 *   trend line moves; comparing both prices with one level would invent or
 *   miss crossings on a steep line, most visibly across a long gap.
 * - Where the line has no value at either time (before a ray starts, past a
 *   segment's end) nothing fires: there is no line there to cross.
 * - Outside its active window, or past its end time, nothing fires.
 * - Frequency: `every` holds a cooldown since the last firing — firings
 *   from before the alert was last moved (`armedAt`) don't count; `perBar`
 *   fires at most once in each bar of its interval (the tick's bar).
 * - Every firing counts (`triggerCount`); a `once` alert, or one whose end
 *   count is reached, becomes `triggered`.
 * - Long gaps are evaluated like any other pair of ticks; `gapMs` lets the
 *   caller flag the alert as possibly delayed.
 * - `now` is wall-clock time for the cooldown, the end time and the
 *   timestamps written on the alert; tick times position the line, the
 *   bar and the active window.
 */
export function evaluate(
  alert: PriceAlert,
  prev: PricePoint | undefined,
  cur: PricePoint,
  now: number,
): EvaluateResult {
  const idle: EvaluateResult = { fired: false, alert };
  if (alert.status !== 'active') return idle;
  if (!Number.isFinite(cur.price)) return idle;
  if (prev && !Number.isFinite(prev.price)) return idle;
  if (alert.end?.kind === 'at' && now >= alert.end.at) return idle;
  if (!alertActiveAt(alert, cur.time)) return idle;

  const hit = hitOf(alert, prev, cur);
  if (!hit) return idle;

  const f = alert.frequency;
  if (
    f.kind === 'every' &&
    alert.lastTriggeredAt !== undefined &&
    alert.lastTriggeredAt >= (alert.armedAt ?? 0) &&
    now - alert.lastTriggeredAt < f.cooldownSec * 1000
  ) {
    return idle;
  }
  const bar = barOf(alert, cur.time);
  if (f.kind === 'perBar') {
    if (bar === undefined || bar === alert.lastBarStart) return idle;
  }

  const count = (alert.triggerCount ?? 0) + 1;
  const done =
    f.kind === 'once' ||
    (alert.end?.kind === 'count' && count >= alert.end.count);
  const next: PriceAlert = {
    ...alert,
    lastTriggeredAt: now,
    triggerCount: count,
    ...(bar !== undefined ? { lastBarStart: bar } : {}),
    ...(done ? { status: 'triggered', triggeredAt: now } : {}),
  };

  return {
    fired: true,
    alert: next,
    direction: hit.direction,
    level: hit.level,
    gapMs: prev ? Math.max(0, cur.time - prev.time) : 0,
  };
}

/**
 * The alert as `expired` once its end time has passed (#2051), or undefined
 * while it hasn't (or it has no end time, or it is already done). Separate
 * from `evaluate`: an alert expires on the clock, whether or not its
 * contract ticks, so the caller checks it on its own schedule
 */
export function expireIfDue(
  alert: PriceAlert,
  now: number,
): PriceAlert | undefined {
  if (alert.status !== 'active' && alert.status !== 'paused') return undefined;
  if (alert.end?.kind !== 'at' || now < alert.end.at) return undefined;
  return { ...alert, status: 'expired' };
}
