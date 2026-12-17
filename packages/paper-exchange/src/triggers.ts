/**
 * Trigger decisions for plan orders and TP/SL (Discussion #1895).
 *
 * Paper supports `last` and `mark` as trigger sources. `index` is left out
 * on purpose: the paper engine only subscribes the venues' ticker / mark
 * streams, and accepting an index trigger that is never evaluated would be
 * a silently dead order. Callers validate against `PAPER_TRIGGER_SOURCES`.
 */

import type { PerpTriggerSource, Ticker } from '@hoko/schemas';
import type { PositionSide } from './matching';

export const PAPER_TRIGGER_SOURCES = [
  'last',
  'mark',
] as const satisfies readonly PerpTriggerSource[];
export type PaperTriggerSource = (typeof PAPER_TRIGGER_SOURCES)[number];

/** `rise`: fires when price ≥ trigger; `fall`: when price ≤ trigger. */
export type TriggerDirection = 'rise' | 'fall';

export function isPaperTriggerSource(
  source: string,
): source is PaperTriggerSource {
  return (PAPER_TRIGGER_SOURCES as readonly string[]).includes(source);
}

/**
 * The price a trigger of `source` reads from a ticker; `undefined` means
 * "skip this round", never "fall back to another source".
 *
 * `last` prefers `lastTradePrice` and only then `last`, and rejects
 * non-positive values: OKX backfills mark-price-only frames with
 * `last: '0'` (see `Ticker.lastTradePrice`), and a 0 would fire every
 * `fall` trigger on the book. `mark` has no fallback at all — judging a
 * mark-price stop by trade price is the switch-of-track the ticker schema
 * warns about.
 */
export function triggerPrice(
  ticker: Pick<Ticker, 'last' | 'lastTradePrice' | 'markPrice'>,
  source: PaperTriggerSource,
): number | undefined {
  const raw =
    source === 'mark'
      ? ticker.markPrice
      : (ticker.lastTradePrice ?? ticker.last);
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Direction of a plan order, fixed **at placement** from where the
 * reference price is relative to the trigger: above → waits for a fall,
 * below → waits for a rise. Fixing it once matters: re-deriving it on every
 * tick would make a trigger the price already passed "wait" in the other
 * direction instead of firing. Equal prices count as `rise` (the order
 * fires on the next tick at or above, which is what "trigger at the
 * current price" means to the user).
 */
export function planTriggerDirection(
  triggerAt: number,
  referencePrice: number,
): TriggerDirection {
  return referencePrice > triggerAt ? 'fall' : 'rise';
}

/**
 * Direction of a TP/SL leg on a position: a long takes profit on a rise
 * and stops on a fall; a short the reverse. Unlike plan orders this does
 * not depend on the current price — a stop already beyond mark fires on
 * the next evaluation, which is the protective outcome.
 */
export function tpslTriggerDirection(
  positionSide: PositionSide,
  kind: 'tp' | 'sl',
): TriggerDirection {
  const longRise = kind === 'tp';
  return positionSide === 'long'
    ? longRise
      ? 'rise'
      : 'fall'
    : longRise
      ? 'fall'
      : 'rise';
}

/** Whether `price` satisfies a trigger at `triggerAt` in `direction`. */
export function isTriggered(params: {
  direction: TriggerDirection;
  triggerAt: number;
  price: number | undefined;
}): boolean {
  const { direction, triggerAt, price } = params;
  if (price === undefined || !(price > 0)) return false;
  return direction === 'rise' ? price >= triggerAt : price <= triggerAt;
}
