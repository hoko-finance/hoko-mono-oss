import {
  type ConditionalOrderView,
  ladderNextTarget,
  type PerpPanelPosition,
  perpBreakevenFeePct,
} from '@hoko/schemas';
import { t } from '@/i18n';
import { fmtPrice } from '@/lib/price-format';

/**
 * The breakeven ladder's preview (#2244): where the stop goes when the
 * position's **next** TP fills — "TP2 成交后止损移到 X" on the entry-line
 * card, the stop line's hover and a faint line on the chart.
 *
 * The rungs and the anchor come from api (`ladderRungs` /
 * `ladderAnchorPrice` on the stop's view: engine's own reading of the group,
 * including a TP that just filled — those legs aren't on the chart any
 * more), the arithmetic from `ladderNextTarget` (the ratchet's
 * `ladderTarget`). Nothing is guessed here except one number: the
 * fee-adjusted breakeven. Engine takes the open side's real rate from the
 * lot ledger, the chart only has the account's taker rate (#2225), so TP1's
 * line — which *is* that breakeven — is an estimate and says so
 * (`estimate`). TP2 onward is TP(k−1) less two ticks: exact.
 */
export interface LadderPreview {
  /** 1-based rung that has to fill (TP1, TP2…) */
  rung: number;
  /** That TP's trigger price */
  tpPrice: number;
  /** Where the stop's line will be after it fills */
  line: number;
  /** The line is the fee-adjusted breakeven, estimated from the taker rate */
  estimate: boolean;
}

export function ladderPreviewOf(
  p: Pick<PerpPanelPosition, 'side' | 'platformTpsl' | 'platformBackstops'>,
  platformSide: readonly ConditionalOrderView[] | undefined,
  opts: { feeRate?: number | undefined; tick?: string | undefined },
): LadderPreview | undefined {
  if (!platformSide) return undefined;
  const stopIds = new Set(
    (p.platformTpsl ?? [])
      .filter((l) => l.leg === 'stopLoss')
      .map((l) => l.conditionalId),
  );
  const backstopIds = new Set(
    (p.platformBackstops ?? []).map((b) => b.conditionalId),
  );
  const ladder = (v: ConditionalOrderView) =>
    v.breakevenMode === 'ladder' &&
    v.ladderRungs !== undefined &&
    v.ladderAnchorPrice !== undefined &&
    // A trailing stop's trigger price is its activation price, not a line
    // the ratchet raises: nothing to compare the target with
    !v.trailing;
  // The user's own stop when there is one: the backstop retires once a user
  // stop guards the position, and a dormant one has no line yet
  const view =
    platformSide.find((v) => stopIds.has(v.id) && ladder(v)) ??
    platformSide.find((v) => backstopIds.has(v.id) && ladder(v));
  if (!view?.ladderRungs || !view.ladderAnchorPrice) return undefined;
  const anchor = Number(view.ladderAnchorPrice);
  if (!(anchor > 0)) return undefined;
  const favorableUp = p.side === 'long';
  const feePct = perpBreakevenFeePct({
    openRate: opts.feeRate,
    closeRate: opts.feeRate,
  });
  const tick = Number(opts.tick);
  // The line the stop has now (`trigger.price` is the effective one: user
  // price or floor, whichever exits earlier); the target only ever moves it
  // the favorable way, so "after" = max(now, target) like the ratchet
  const held = Number(view.trigger?.price ?? 0);
  const next = ladderNextTarget({
    rungs: view.ladderRungs.map((r) => ({
      price: Number(r.price),
      filled: r.filled,
    })),
    anchor,
    favorableUp,
    tick: tick > 0 ? tick : undefined,
    breakeven: anchor * (favorableUp ? 1 + feePct / 100 : 1 - feePct / 100),
    held: held > 0 ? held : 0,
  });
  if (!next) return undefined;
  const line = Number(next.line);
  // Already at (or past) it: the next fill doesn't move the stop
  if (held > 0 && line === held) return undefined;
  return {
    rung: next.rung,
    tpPrice: next.tpPrice,
    line,
    estimate: next.rung === 1,
  };
}

/** Key prefix of the preview line (chart-overlays' protectionLevels) */
export const LADDER_NEXT_KEY_PREFIX = 'ladder-next:';

/**
 * "第 2 档止盈 1,900.0 成交后，止损移到 1,849.98" — the one wording of the
 * entry card's row, the stop's hover and the preview line's own hover / tap;
 * TP1's line (the estimated breakeven) says "约" and why
 */
export function ladderPreviewText(
  next: LadderPreview,
  tick: string | undefined,
): string {
  const vars = {
    rung: next.rung,
    tp: fmtPrice(next.tpPrice, tick),
    line: fmtPrice(next.line, tick),
  };
  return next.estimate
    ? `${t('perp-chart-info-ladder-next-est-v', vars)} · ${t('perp-chart-ladder-next-est-hint')}`
    : t('perp-chart-info-ladder-next-v', vars);
}
