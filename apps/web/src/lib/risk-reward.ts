import { t } from '@/i18n';
import { truncFixed } from '@/lib/truncate';

/**
 * Risk-reward ratio (reward ÷ risk) of a position's TP vs SL, measured from
 * the entry price. One definition for the drag preview (lib/vela/tpsl-drag)
 * and the placed TP / SL labels (chart-overlays' protectionLevels); it lives
 * here rather than in tpsl-drag because chart-overlays can't import that file
 * back (tpsl-drag reads priceLevelText from chart-overlays).
 *
 * Several legs on a side are judged conservatively: the TP nearest the entry
 * (the least reward) against the SL farthest from it (the most risk).
 * Undefined when either side is missing or isn't on its own side of the
 * entry — an SL moved past the entry (breakeven / locked-in profit) risks
 * nothing, and a ratio over zero would read as infinite
 */
export function riskReward(args: {
  long: boolean;
  entry: number;
  tp: readonly number[];
  sl: readonly number[];
}): number | undefined {
  const { long, entry } = args;
  if (!(entry > 0)) return undefined;
  const dir = long ? 1 : -1;
  const rewards = args.tp.filter(Number.isFinite).map((x) => (x - entry) * dir);
  const risk = riskOf(long, entry, args.sl);
  if (rewards.length === 0 || risk === undefined) return undefined;
  const reward = Math.min(...rewards);
  if (!(reward > 0)) return undefined;
  return reward / risk;
}

/**
 * The SL label's figure when TP is staged (≥ 2 tiers): each tier's own ratio
 * weighted by the share of the position that tier closes — the ratio the
 * whole plan earns if every tier fills and nothing else stops it out.
 *
 * Every tier must be on the reward side and have a known size: a tier with
 * an unknown size (a plan-order leg whose details haven't arrived) has no
 * weight to give, and dropping it would report the ratio of a different plan
 * — undefined instead, never a guess. Same risk as riskReward (farthest SL)
 */
export function weightedRiskReward(args: {
  long: boolean;
  entry: number;
  tp: readonly { price: number; qty: number | undefined }[];
  sl: readonly number[];
}): number | undefined {
  const { long, entry } = args;
  if (!(entry > 0)) return undefined;
  const risk = riskOf(long, entry, args.sl);
  if (risk === undefined || args.tp.length === 0) return undefined;
  const dir = long ? 1 : -1;
  let weighted = 0;
  let total = 0;
  for (const { price, qty } of args.tp) {
    const reward = (price - entry) * dir;
    if (qty === undefined || !(qty > 0) || !(reward > 0)) return undefined;
    weighted += (reward / risk) * qty;
    total += qty;
  }
  return total > 0 ? weighted / total : undefined;
}

/**
 * `盈亏比 2.5` / `R:R 2.5`: truncated to two places like every other ratio on
 * the chart; the label suffix and the drag preview share it
 */
export function riskRewardText(rr: number): string {
  return t('perp-chart-risk-reward', { v: truncFixed(rr, 2) });
}

/** Risk per unit from the farthest SL on the loss side; undefined if none */
function riskOf(
  long: boolean,
  entry: number,
  sl: readonly number[],
): number | undefined {
  const dir = long ? 1 : -1;
  const risks = sl.filter(Number.isFinite).map((x) => (entry - x) * dir);
  if (risks.length === 0) return undefined;
  const risk = Math.max(...risks);
  return risk > 0 ? risk : undefined;
}
