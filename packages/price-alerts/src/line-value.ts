import type { PriceAlertLineTarget, PriceAlertTarget } from '@hoko/schemas';

/**
 * The price of an alert's line at `time` (ms), or `undefined` where the
 * line has no value: beyond an end that does not extend.
 *
 * Computed from the anchors stored on the alert, not by asking the Vela
 * chart (`drawings.valueAt`): alerts are evaluated with no chart mounted,
 * and in phase 2 by engine, which has no chart at all. To keep the alert on
 * the line the user sees, this follows Vela 0.11.1's `lineValueAt`:
 *
 * - Left / right are the chart's (earlier / later time), whichever order the
 *   two anchors were placed in.
 * - Vela draws the line straight **on screen**. On a log price scale that
 *   means straight in log(price), so the price moves geometrically between
 *   the anchors; we interpolate ln(price) for `scale: 'log'`.
 * - Vela's x axis is per bar, ours is per millisecond. On a 24/7 market the
 *   two agree; a feed with session gaps would bend the line slightly between
 *   them. Every venue this repo quotes trades around the clock, so the
 *   simpler, chart-free form wins.
 */
export function lineValueAt(
  target: PriceAlertLineTarget,
  time: number,
): number | undefined {
  const [p1, p2] = target.anchors;
  if (!p1 || !Number.isFinite(time)) return undefined;
  const { left, right } = target.extend;

  if (!p2) {
    // One-point tools (hline / hray) are horizontal from their anchor
    const price = Number(p1.price);
    if (time < p1.time && !left) return undefined;
    if (time > p1.time && !right) return undefined;
    return price;
  }

  if (p1.time === p2.time) return undefined;
  const [a, b] = p1.time < p2.time ? [p1, p2] : [p2, p1];
  const along = (time - a.time) / (b.time - a.time);
  if (along < 0 && !left) return undefined;
  if (along > 1 && !right) return undefined;

  const pa = Number(a.price);
  const pb = Number(b.price);
  if (target.scale === 'log') {
    // Prices are schema-guaranteed positive; guard anyway so a bad record
    // yields "no value" instead of NaN reaching a comparison
    if (!(pa > 0 && pb > 0)) return undefined;
    return Math.exp(Math.log(pa) + (Math.log(pb) - Math.log(pa)) * along);
  }
  return pa + (pb - pa) * along;
}

/**
 * The level an alert compares the price with at `time`. A channel (#2051)
 * has two, so no single level: undefined (`channelLevels` gives both)
 */
export function targetLevelAt(
  target: PriceAlertTarget,
  time: number,
): number | undefined {
  if (target.kind === 'price') return Number(target.price);
  if (target.kind === 'channel') return undefined;
  return lineValueAt(target, time);
}

/** A channel target's bounds, lower first; undefined for other kinds */
export function channelLevels(
  target: PriceAlertTarget,
): readonly [lower: number, upper: number] | undefined {
  return target.kind === 'channel'
    ? [Number(target.lower), Number(target.upper)]
    : undefined;
}
