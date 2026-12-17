import type { PerpOrderResult, PerpReverseResult } from '@hoko/schemas';
import { playSound } from '@/lib/sounds';
import { fillSoundNow } from '@/lib/trade-prefs';

/**
 * The perp fill sound: a short chime when an order / close / reverse ack
 * **proves** it filled.
 *
 * Accepted ≠ filled: a resting limit order's ack only says the exchange took
 * it, so it stays silent — a chime there would read as "done" while nothing
 * traded. Only acks that went through the server's terminal-state lookup
 * carry `filledQuantity` (market orders, market close, reverse), and those
 * are what ring. A resting order filling later is deliberately not covered
 * (user decision 2026-10-28): spotting it means diffing the polled order /
 * fill lists, which is a different, noisier signal.
 *
 * Hooked into the three mutations in lib/perp-orders.ts rather than each
 * entry point: the order panel, chart pick / quick-trade overlay, the
 * positions panel and the chart's position actions all go through them.
 *
 * The chime was two live-synthesized sine notes until #2021; the user found
 * it thin, so it is now a baked mp3 we synthesize ourselves
 * (scripts/sounds/generate.ts) played through lib/sounds.ts. Still plays in
 * a background tab (user decision 2026-10-28) — the ack may land after the
 * user switched away, and that's when the sound is most useful.
 */

/** The ack proves at least part of the order filled */
export function ackShowsFill(r: PerpOrderResult): boolean {
  return r.status === 'filled' || Number(r.filledQuantity ?? 0) > 0;
}

/** Either leg of a reverse filled — the position changed either way */
export function reverseShowsFill(r: PerpReverseResult): boolean {
  return (
    ackShowsFill(r.close) || (r.open !== undefined && ackShowsFill(r.open))
  );
}

/**
 * Rings only behind the account toggle; the sound itself (a baked mp3,
 * gesture unlock, background-tab playback, silent failure) is lib/sounds.ts
 */
export function playFillSound(): void {
  if (fillSoundNow()) playSound('fill');
}
