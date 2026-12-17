/**
 * Replaying a downtime window over 1m candles (Discussion #1895).
 *
 * When the paper engine was down, triggers, resting limits and
 * liquidations still "happened" on the venue's tape. On restart the engine
 * fetches the missed 1m candles and asks this module which levels were
 * crossed, in which order, at which price.
 *
 * A candle only says open / high / low / close, not which extreme came
 * first. We assume the **adverse** one did (for a long: low before high),
 * so a stop or liquidation inside the same candle as a take-profit wins.
 * The optimistic order would turn downtime into free money: every candle
 * that touched both legs would book the profit. Within each leg, levels
 * are crossed in price order.
 *
 * The candle series decides the price basis: pass mark-price candles for
 * mark triggers and liquidation, trade candles for last triggers and
 * resting limits (`CandlePriceType` in @hoko/schemas). This module does not
 * mix them.
 */

import type { Candle } from '@hoko/schemas';
import type { PositionSide } from './matching';
import type { TriggerDirection } from './triggers';

export interface ReplayLevel {
  id: string;
  price: number;
  /** `rise`: hit when price goes ≥ (or > for limits) the level */
  direction: TriggerDirection;
  /**
   * `trigger`: fires at the level (≥ / ≤); a candle **opening** beyond it
   * (gap) fires at the open — the stop could not have filled at a price
   * the market skipped.
   * `limit`: a resting limit; needs the price strictly through the level
   * (matching.ts' crossing rule) and always fills at the level (a resting
   * order's price does not improve on a gap; the improvement goes to the
   * taker).
   */
  kind: 'trigger' | 'limit';
}

export interface ReplayHit {
  id: string;
  /** Open time of the candle in which the level was hit */
  ts: number;
  price: number;
  /** Global order of hits (0-based) */
  seq: number;
}

/** Which way a candle is assumed to move first. */
export type AdverseMove = 'down' | 'up';

/** Adverse move for a position: down for a long, up for a short. */
export function adverseMoveFor(side: PositionSide): AdverseMove {
  return side === 'long' ? 'down' : 'up';
}

/**
 * The assumed intra-candle path: open → adverse extreme → other extreme →
 * close.
 */
export function candlePath(
  candle: Pick<Candle, 'open' | 'high' | 'low' | 'close'>,
  adverse: AdverseMove,
): number[] {
  const open = Number(candle.open);
  const high = Number(candle.high);
  const low = Number(candle.low);
  const close = Number(candle.close);
  return adverse === 'down'
    ? [open, low, high, close]
    : [open, high, low, close];
}

function satisfiedAt(level: ReplayLevel, price: number): boolean {
  if (level.kind === 'limit') {
    return level.direction === 'rise'
      ? price > level.price
      : price < level.price;
  }
  return level.direction === 'rise'
    ? price >= level.price
    : price <= level.price;
}

/**
 * Walks `candles` (any order; sorted by `ts` here) and returns every level
 * hit, in the order the assumed path hits them. Each level hits at most
 * once.
 *
 * The result is the raw order of events; cancel-on-other-fill (OCO between
 * TP and SL, a liquidation voiding the position's legs) is the caller's
 * job, processing hits in `seq` order and skipping those already void.
 */
export function replayCandles(params: {
  candles: readonly Candle[];
  levels: readonly ReplayLevel[];
  adverse: AdverseMove;
}): ReplayHit[] {
  const pending = new Map(params.levels.map((l) => [l.id, l]));
  const hits: ReplayHit[] = [];
  const candles = [...params.candles].sort((a, b) => a.ts - b.ts);

  const emit = (level: ReplayLevel, ts: number, price: number) => {
    pending.delete(level.id);
    hits.push({ id: level.id, ts, price, seq: hits.length });
  };

  for (const candle of candles) {
    if (pending.size === 0) break;
    const path = candlePath(candle, params.adverse);
    const open = path[0] as number;
    // Gap: already beyond the level at the open.
    for (const level of [...pending.values()]) {
      if (satisfiedAt(level, open)) {
        emit(level, candle.ts, level.kind === 'limit' ? level.price : open);
      }
    }
    for (let i = 0; i + 1 < path.length; i++) {
      const from = path[i] as number;
      const to = path[i + 1] as number;
      if (from === to) continue;
      const goingUp = to > from;
      const crossed = [...pending.values()].filter(
        (l) => (l.direction === 'rise') === goingUp && satisfiedAt(l, to),
      );
      // Nearer levels are crossed first along the leg.
      crossed.sort(
        (a, b) => Math.abs(a.price - from) - Math.abs(b.price - from),
      );
      for (const level of crossed) emit(level, candle.ts, level.price);
    }
  }
  return hits;
}
