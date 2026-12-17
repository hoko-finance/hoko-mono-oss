/**
 * Aligns a number to the exchange's **step grid** (tickSize for prices,
 * lotSize for quantities).
 *
 * The four functions differ only in "how to pick the step" and "whether 0 is
 * allowed", and neither is a matter of style: they decide **the number sent
 * to the exchange**. Off-grid prices get silently adjusted or the whole
 * order rejected (the OKX 51006 family), and a price of 0 is illegal on both
 * exchanges and, on Deribit, even means "delete this leg". So the three live
 * together, and changing one shows you the other two — this family used to
 * be scattered across three copies and already drifted once (see the
 * usePerpPriceGrid comment in lib/perp-orders, issue #179).
 *
 * All end with one `toFixed(dp)`: `Math.round(v/step)*step` in floating point
 * yields long tails like 0.011499999999999999, which would travel all the way
 * into order params and ack comparisons. `dp` is the step's own decimal
 * places (see decimalsOf in lib/price-format).
 *
 * Pure functions; behavior locked by tests/web-grid.test.ts.
 */

/**
 * Align to the step grid: floor to the nearest step (order size: one step
 * too few is fine, one too many is not)
 */
export function floorToStep(v: number, step: number, dp: number): number {
  if (!(step > 0) || !Number.isFinite(v)) return v;
  // A hard floor would shave a step off values already on the grid:
  // 0.29/0.01 = 28.999999999999996. The close path judges "close all" by
  // q >= held, so losing a step degrades into a partial close that still
  // reports closed — within 1e-9 relative deviation of the nearest integer
  // step counts as on the grid; only otherwise floor.
  return Number((gridIndex(v, step, Math.floor) * step).toFixed(dp));
}

/**
 * Align to the step grid: ceil to the nearest step. **Only for cases that
 * "must cover some amount"** — the close form's 100% prefill must be ≥ the
 * position size to take the "close all" path (when `q >= held` no quantity
 * is sent and the server closes the live position), and when the position
 * size is off-grid (old positions from before a step change, ADL leftovers)
 * flooring would leave a remnant that can't be closed (Issue #484). Never
 * use it for open size: one step more exceeds available margin.
 */
export function ceilToStep(v: number, step: number, dp: number): number {
  if (!(step > 0) || !Number.isFinite(v)) return v;
  return Number((gridIndex(v, step, Math.ceil) * step).toFixed(dp));
}

/**
 * Which step v falls on: on a grid point (relative deviation < 1e-9) take
 * that step, otherwise round with `round`
 */
function gridIndex(
  v: number,
  step: number,
  round: (r: number) => number,
): number {
  const r = v / step;
  const near = Math.round(r);
  return Math.abs(r - near) < 1e-9 * Math.max(1, Math.abs(near))
    ? near
    : round(r);
}

/**
 * Align to the step grid: round to the nearest step (for prices).
 *
 * Positive values below half a step round to **0**, deliberately: perp
 * prices are five or six orders of magnitude above the tick (BTC quoted at
 * 60k, tick 0.1), so input in that range can only be a typo, and lifting it
 * to one tick is more dangerous — a limit **sell** at 0.1 would sweep the
 * whole bid side and fill at market, far worse than sending 0 and getting a
 * clear rejection. The option side has a different scale and uses
 * `snapToStepAtLeastOne`.
 */
export function snapToStep(v: number, step: number, dp: number): number {
  if (!(step > 0) || !Number.isFinite(v)) return v;
  return Number((Math.round(v / step) * step).toFixed(dp));
}

/**
 * Same as `snapToStep`, but the result is **never below one step** (for
 * option premiums): when the result is under one step — including 0 and
 * negatives — it's always one step, never 0.
 *
 * Why options need their own: option premiums are only one or two orders of
 * magnitude above their tick (BTC coin-margined premium 0.0015, tick
 * 0.0001), so input in the "under half a step" range is a **normal edge
 * value** rather than a typo, and the nearest legal price is one step; and 0
 * isn't a legal order price on OKX/Deribit, with Deribit even reading 0 as
 * "delete this leg" (the api side's alignOptionPrice has a guard in the same
 * direction, which passes the value through as is and lets the exchange
 * give the real rejection reason).
 *
 * Lifting 0 and negatives too isn't incidental: the two dialogs' "minus one
 * step" buttons rely on exactly this as the floor — pressing ▼ with the
 * order price at one step computes exactly **0**, and without the lift that
 * button would push the order price down to 0.
 */
export function snapToStepAtLeastOne(
  v: number,
  step: number,
  dp: number,
): number {
  if (!(step > 0) || !Number.isFinite(v)) return v;
  const snapped = Math.round(v / step) * step;
  return Number((snapped < step ? step : snapped).toFixed(dp));
}
