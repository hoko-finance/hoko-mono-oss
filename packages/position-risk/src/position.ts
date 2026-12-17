import type { Position } from '@hoko/schemas';
import {
  liquidationBucket,
  liquidationBufferUsedPct,
  liquidationDistance,
} from './liquidation';
import { isUsdQuoted } from './quote';

/**
 * Derived risk metrics per position.
 *
 * Iron rule (locked by tests): **every field may be absent, and absent means
 * "can't compute", not 0**. A 0 on the position risk panel reads as a
 * definite conclusion (0x leverage, zero notional exposure, sitting on the
 * liquidation price), whereas every absence here comes from "the exchange
 * didn't provide this number" or "coin-margined can't be converted to USD".
 */
export interface PositionRisk {
  /**
   * Notional exposure (USD). Prefers the exchange's pre-converted
   * `notionalUsd`; when missing, computes |mark price × quantity| **only for
   * USD-quoted instruments**.
   *
   * Coin-margined instruments are not computed: that product is in the
   * underlying coin, not dollars, and mixing it into portfolio totals would
   * treat 0.4 BTC as $0.4 (or a 0.03 BTC premium as $0.03 of exposure).
   */
  notionalUsd?: number;
  /** Margin used (USD). As above, trusts `marginUsed` only on USD-quoted */
  marginUsedUsd?: number;
  /**
   * **Effective** leverage = notional exposure / margin used.
   *
   * Distinct from `Position.leverage` (the user-set tier); both are shown: on
   * a cross account set to 20x but using little margin, this number reflects
   * the real risk. Absent when the denominator is unavailable (exchange gave
   * no marginUsed, or coin-margined) — **do not** fall back to the set tier;
   * that would display "unknown" as a precise number.
   */
  effectiveLeverage?: number;
  /**
   * Percent distance to liquidation price (direction-aware; absent when moving
   * away from danger or data is missing, see liquidationDistance)
   */
  liquidationDistancePct?: number;
  /**
   * Alert tier hit (margin buffer consumption 50/70/85, plus the absolute
   * fallback tier 100 for <2% from liquidation); the same function as
   * engine's liquidation alert.
   *
   * **It has different dimensions from the field above**: distance to
   * liquidation is "how far is left"; the tier says "what share of the
   * buffer from entry price to liquidation price is already used up". The
   * same 3x position can be both "16% from liquidation" and "50% of buffer
   * consumed" — fixed-percent tiers were replaced precisely because they
   * meant different things at different leverage (see the tier comment in
   * liquidation.ts).
   */
  liquidationBucketPct?: number;
  /**
   * Share of margin buffer consumed (%, continuous): the fraction of the
   * entry price → liquidation price span already covered.
   *
   * It is the **continuous version** of the tier above — the same function's
   * number, which the tier just cuts into 50/70/85. Both are needed: the tier
   * drives coloring and dedupe (only a discrete value can be part of a dedupe
   * key), the continuous value drives **sorting**. Sorting by tier loses the
   * order within a tier (the 50 tier holds both just-past-50% and 69%), while
   * sorting by "distance to liquidation %" openly contradicts the tier
   * coloring: a 3x position 16% from liquidation has consumed 51% of its
   * buffer (colored), a 10x position 5% away only 47% (not colored), yet
   * sorting by distance puts the latter first.
   *
   * Absent under the same conditions as the same-named function in
   * liquidation.ts (moving away from danger, missing prices, entry price on
   * the dangerous side of liquidation price). In that case
   * `liquidationDistancePct` **may still be present**, and even
   * `liquidationBucketPct` — the absolute <2% fallback tier was written for
   * exactly this "one of the three prices is dirty" case. The sort side must
   * handle these segments separately rather than compare them mixed (see
   * web's `sortByLiquidationRisk`; that equivalence is locked by tests).
   */
  liquidationBufferUsedPct?: number;
  /**
   * Unrealized PnL (USD). **Only the exchange's pre-converted value**; never
   * multiplied here
   */
  unrealizedPnlUsd?: number;
  /**
   * Whether the position has a complete USD basis (false = marked "未计入"
   * (Not included) in totals)
   */
  usdMeasurable: boolean;
}

function num(v: string | number | undefined | null): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Keep only finite positives; everything else counts as "can't compute" */
function positive(v: number | undefined): number | undefined {
  return v !== undefined && v > 0 ? v : undefined;
}

export function positionRisk(p: Position): PositionRisk {
  const usdQuoted = isUsdQuoted(p.ref);
  const mark = num(p.markPrice);
  const qty = num(p.quantity);

  const notionalUsd =
    positive(num(p.notionalUsd)) ??
    (usdQuoted && mark !== undefined && qty !== undefined
      ? positive(Math.abs(mark * qty))
      : undefined);

  const marginUsedUsd = usdQuoted ? positive(num(p.marginUsed)) : undefined;

  const effectiveLeverage =
    notionalUsd !== undefined && marginUsedUsd !== undefined
      ? notionalUsd / marginUsedUsd
      : undefined;

  const liqInput = {
    side: p.side,
    markPrice: p.markPrice,
    liquidationPrice: p.liquidationPrice,
    entryPrice: p.entryPrice,
  };
  const distance = liquidationDistance(liqInput);
  const bucket = liquidationBucket(liqInput);
  const bufferUsed = liquidationBufferUsedPct(liqInput);

  const unrealizedPnlUsd = num(p.unrealizedPnlUsd);

  return {
    ...(notionalUsd !== undefined ? { notionalUsd } : {}),
    ...(marginUsedUsd !== undefined ? { marginUsedUsd } : {}),
    ...(effectiveLeverage !== undefined ? { effectiveLeverage } : {}),
    ...(distance !== undefined ? { liquidationDistancePct: distance } : {}),
    ...(bucket !== undefined ? { liquidationBucketPct: bucket } : {}),
    ...(bufferUsed !== undefined
      ? { liquidationBufferUsedPct: bufferUsed }
      : {}),
    ...(unrealizedPnlUsd !== undefined ? { unrealizedPnlUsd } : {}),
    // "Counts toward totals" depends only on whether **PnL** converts to USD:
    // notional is a separate column, and when only it is absent the row's PnL
    // still belongs in the total (see the two counters in portfolioRisk)
    usdMeasurable: unrealizedPnlUsd !== undefined,
  };
}
