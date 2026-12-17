import {
  type ConditionalOrderView,
  legFavorableUp,
  trailingEffectiveFloor,
  trailingTriggerLevel,
} from '@hoko/schemas';

/**
 * The "line that would actually close the position right now" for a platform
 * trailing leg (pure function). The "止盈止损" (TP/SL) column in the position
 * panel and the TP/SL lines on the candlestick chart (#1021) read the same
 * one — compute it in two places and the chart line and table number will
 * eventually disagree.
 *
 * Computed by the very functions engine trades on (`@hoko/schemas`
 * trailing-line, #1484), not a re-statement of them:
 * - **Floor**: of the effective line raised by the breakeven ratchet
 *   (`effectiveTriggerPrice`) and the user's hard stop line (#225), take the
 *   side that **exits earlier** (higher for longs, lower for shorts);
 * - **Callback line**: after activation, computed from the extreme by the
 *   callback amount, then the more protective of it and the floor;
 * - Before activation the callback line doesn't exist yet; only the floor (if
 *   any). **The activation price is not a trigger line** — passing it off as
 *   one makes users think touching the activation price closes the position
 *   (that moment only starts tracking).
 *
 * `up` = the favorable direction is up (`legFavorableUp`: a long, activation
 * price above, callback downward).
 */
export type TrailingView = Pick<
  ConditionalOrderView,
  'trailing' | 'trailingExtreme' | 'effectiveTriggerPrice' | 'trigger'
> &
  Partial<Pick<ConditionalOrderView, 'kind' | 'positionSide'>>;

export interface TrailingFloor {
  px: number;
  kind: 'breakeven' | 'hardStop';
}

export function trailingFloorOf(o: TrailingView): TrailingFloor | undefined {
  if (!o.trailing) return undefined;
  const breakeven = o.effectiveTriggerPrice
    ? Number(o.effectiveTriggerPrice)
    : undefined;
  const px = trailingEffectiveFloor({
    favorableUp: legFavorableUp(o),
    ...(o.trailing.hardStopPrice
      ? { hardStop: Number(o.trailing.hardStopPrice) }
      : {}),
    ...(breakeven !== undefined ? { breakevenFloor: breakeven } : {}),
  });
  if (px === undefined) return undefined;
  // On a tie the breakeven line is named (it was listed first)
  return { px, kind: px === breakeven ? 'breakeven' : 'hardStop' };
}

/**
 * Callback line after activation (already the more protective of it and the
 * floor); undefined before activation
 */
export function trailingLineOf(
  o: TrailingView,
  floor: TrailingFloor | undefined = trailingFloorOf(o),
): { price: string; floorWins: boolean } | undefined {
  if (!o.trailing || !o.trailingExtreme) return undefined;
  const pct = o.trailing.callbackPct;
  const line = {
    favorableUp: legFavorableUp(o),
    extreme: Number(o.trailingExtreme),
    ...(pct !== undefined
      ? { callbackPct: Number(pct) }
      : { callbackAbs: Number(o.trailing.callbackAbs ?? 0) }),
  };
  const level = trailingTriggerLevel(line);
  const f = floor?.px;
  const protective =
    f !== undefined
      ? trailingTriggerLevel({ ...line, breakevenFloor: f })
      : level;
  return {
    price: String(protective),
    floorWins: f !== undefined && protective !== level,
  };
}
