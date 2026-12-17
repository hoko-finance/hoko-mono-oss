import type { FundingRate } from '@hoko/schemas';

/**
 * Criterion for today's opportunities rule #2 "funding rate turns negative"
 * (#220): latest settled rate ≥ 0 and the predicted rate for the next
 * settlement < 0 (and negative enough to display; see FUNDING_NEGATIVE_EPS).
 *
 * The definition is "turns" rather than "is negative" (confirmed with
 * product): a negative rate can persist for days in a one-sided market, and
 * pushing the same card every day carries no information; turning from
 * positive to negative is an event lasting at most one settlement period.
 * Without a latest settled rate (exchange didn't provide it / new contract
 * never settled) "turns" can't be judged, so no card.
 * Any non-number → no card — better to miss a push than push on bad data.
 */
/**
 * The predicted rate must be at least this negative to count as "turned
 * negative": -1e-6 = -0.0001%, exactly the frontend's funding rate display
 * precision (percentage with 4 decimals). Measured (2026-09-28): BTC's
 * prediction was -0.0000002297 — just past zero, shown on the card as
 * "-0.0000%", which doesn't read as negative at all; and with the prediction
 * jittering around zero, the card kept flickering in and out. This is the
 * **lower bound** for the card to be self-consistent, not a product
 * threshold; raise the bar here.
 */
export const FUNDING_NEGATIVE_EPS = -0.000001;

export function isFundingTurnedNegative(
  f: Pick<FundingRate, 'rate' | 'lastSettledRate'>,
): boolean {
  // Empty string also counts as missing: Number('') is 0 and would be read as
  // "previous period was 0"
  if (!f.lastSettledRate || !f.rate) return false;
  const next = Number(f.rate);
  const last = Number(f.lastSettledRate);
  if (!Number.isFinite(next) || !Number.isFinite(last)) return false;
  return last >= 0 && next <= FUNDING_NEGATIVE_EPS;
}
