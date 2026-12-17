import type { RulesSideShape } from '@hoko/schemas';

/**
 * Pure arithmetic for the small-position hint (no i18n / template types,
 * imported directly by root tests/).
 *
 * Target size per tier = base × close ratio. For tiers below the minimum
 * executable size the engine **rounds up to the minimum executable size**
 * (executor.alignCloseQty: better to close a bit more in this tier than let
 * the protection leg die because the size is inexpressible) rather than
 * dropping them — so on a small position a 5% tier closes 1 lot when it
 * triggers, not 5%. This finds such tiers so the order panel / attach dialog
 * can explain it in place.
 *
 * The base is a base-denominated size: attached to an order = this order's
 * size; attach-later places per lot, so the base is **a single lot's** size
 * (the caller divides by lot count before passing it; it's an estimate, so the
 * copy should say "约" (approx.)).
 * Minimum executable size = max(minSize, lotSize), same basis as the
 * executor's minBase.
 */

export interface PerpSubLotStage {
  kind: 'tp' | 'sl';
  /** Staged tier index (0-based) / trailing tail / whole leg */
  stage: number | 'tail' | 'whole';
  ratio: number;
  /** Target size for this tier, base × ratio (base-denominated, unaligned) */
  qty: number;
}

export function perpSubLotStagesOf(
  shape: { tp: RulesSideShape; sl: RulesSideShape },
  baseQty: number,
  lotSize: number,
  minSize = 0,
): PerpSubLotStage[] {
  if (!(baseQty > 0) || !(lotSize > 0)) return [];
  const minBase = Math.max(minSize, lotSize);
  const out: PerpSubLotStage[] = [];
  const push = (
    kind: 'tp' | 'sl',
    stage: PerpSubLotStage['stage'],
    ratio: number,
  ) => {
    if (!(ratio > 0)) return;
    const qty = (baseQty * ratio) / 100;
    const floored = Math.floor((qty / lotSize) * (1 + 1e-9)) * lotSize;
    if (floored + 1e-12 < minBase) out.push({ kind, stage, ratio, qty });
  };
  for (const kind of ['tp', 'sl'] as const) {
    const side = shape[kind];
    if (side.mode === 'none') continue;
    if (side.mode === 'staged') {
      side.stages.forEach((st, i) => {
        push(kind, i, Number(st.ratio));
      });
      if (side.tail) push(kind, 'tail', Number(side.tail.ratio));
    } else {
      // A whole-leg rule closes 100%; a lone trailing rule its own ratio
      // when it doesn't close fully (#929)
      push(
        kind,
        'whole',
        side.mode === 'trailing' && side.partial
          ? Number(side.rule.ratio)
          : 100,
      );
    }
  }
  return out;
}
