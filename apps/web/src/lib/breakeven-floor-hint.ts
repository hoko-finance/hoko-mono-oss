import {
  breakevenFloorHolds,
  type ConditionalOrderView,
  legFavorableUp,
} from '@hoko/schemas';
// Relative path rather than `@/i18n`: chart-overlays imports this, and the
// repo-root tests/ load chart-overlays
import { t } from '../i18n';

/**
 * "Your new stop is held at the breakeven floor" (#1511), one definition for
 * every place a fixed stop can be moved: the amend dialogs, the protection
 * set editors (perp and option, row note and change preview) and the chart
 * line drag.
 *
 * Since #1487 a breakeven-lifted fixed stop fires on whichever of the user's
 * price and the engine's floor exits earlier, and an amend only rewrites the
 * user's price. Moving the stop to the worse side of the floor is therefore
 * accepted but changes nothing that fires — and every surface showed the
 * effective line (the floor), so it read as "my change didn't take". The
 * rule itself is `breakevenFloorHolds` in `@hoko/schemas` (defined through
 * the same `fixedTriggerLevel` engine evaluates); this file only adapts it to
 * the views and words it.
 */

/** A fixed SL's breakeven floor, with the side it guards */
export interface BreakevenFloor {
  /** The floor as the view carries it (stored text, never re-formatted) */
  price: string;
  /**
   * Favorable direction of the leg (`legFavorableUp`): up = long / option
   * buyer, so the floor is a lower bound
   */
  favorableUp: boolean;
}

/**
 * The floor under a fixed stop-loss leg, from the conditional-order view's
 * read-only `breakevenFloorPrice`. `undefined` for take-profits, trailing
 * legs (their floor is a different line, `effectiveTriggerPrice`), the
 * backstop (the view never carries it) and legs the ratchet hasn't lifted.
 */
export function breakevenFloorOf(
  v: Pick<
    ConditionalOrderView,
    'kind' | 'positionSide' | 'trigger' | 'trailing' | 'breakevenFloorPrice'
  >,
): BreakevenFloor | undefined {
  if (v.kind !== 'sl' || v.trailing) return undefined;
  const price = v.breakevenFloorPrice;
  if (price === undefined || !(Number(price) > 0)) return undefined;
  return { price, favorableUp: legFavorableUp(v) };
}

/**
 * The floor's price when a stop moved to `target` would be held at it, else
 * `undefined` (no floor, target on the tighter side, equal, or unreadable)
 */
export function floorHeldAt(
  floor: BreakevenFloor | undefined,
  target: string | number | undefined,
): string | undefined {
  if (!floor || target === undefined || target === '') return undefined;
  return breakevenFloorHolds({
    favorableUp: floor.favorableUp,
    target: Number(target),
    floor: Number(floor.price),
  })
    ? floor.price
    : undefined;
}

/**
 * The hint for a stop held at the floor, or `undefined` when it isn't.
 * `fmt` formats the price by the caller's grid (tick-based truncation on
 * perps, the option premium format on options) — this file doesn't pick one
 */
export function breakevenFloorHint(
  floor: BreakevenFloor | undefined,
  target: string | number | undefined,
  fmt: (price: string) => string,
): string | undefined {
  const held = floorHeldAt(floor, target);
  if (held === undefined || !floor) return undefined;
  return t(
    floor.favorableUp
      ? 'tpsl-breakeven-floor-holds-below'
      : 'tpsl-breakeven-floor-holds-above',
    { floor: fmt(held) },
  );
}

/**
 * The user's own stop price when the floor, not that price, is the line in
 * effect — the panel then prints both numbers. `undefined` otherwise (no
 * floor, or the user's price is the tighter one and already what's shown).
 *
 * The view's `trigger.price` is the effective line, which the shared reader
 * returns as one of the stored strings verbatim — equal to the floor text
 * exactly when the floor governs
 */
export function userPriceUnderFloor(
  v: Pick<
    ConditionalOrderView,
    'trigger' | 'breakevenFloorPrice' | 'userTriggerPrice'
  >,
): string | undefined {
  const floor = v.breakevenFloorPrice;
  const user = v.userTriggerPrice;
  if (!floor || !user || user === floor) return undefined;
  return v.trigger?.price === floor ? user : undefined;
}

/**
 * The full explanation behind a breakeven-floor note (#1536): what the floor
 * is, why the user's own price isn't the one firing, and that it isn't the
 * exchange's break-even price. Shown in an ⓘ tooltip — the surfaces
 * themselves only carry the short tag ("（保本线）" / "保本线 X 生效中").
 * Both prices come pre-formatted by the caller's grid
 */
export function breakevenFloorExplain(
  floor: string,
  user?: string | undefined,
): string {
  return user
    ? t('tpsl-breakeven-floor-explain-v0-v1', { v0: floor, v1: user })
    : t('tpsl-breakeven-floor-explain-v0', { v0: floor });
}

/**
 * What a panel cell appends after a fixed leg's trigger price (the effective
 * line) when that line is the breakeven floor: the short tag " (break-even
 * floor)", for both a #1511 row (floor and user's price readable) and a
 * legacy row (lifted, floor not readable). The two numbers and the why go
 * in the ⓘ (`fixedLegFloorTip`) — #1536 moved them off the cell. Else ''.
 */
export function fixedLegFloorSuffix(
  v: Pick<
    ConditionalOrderView,
    | 'trigger'
    | 'trailing'
    | 'effectiveTriggerPrice'
    | 'breakevenFloorPrice'
    | 'userTriggerPrice'
  >,
): string {
  if (v.trailing) return '';
  return userPriceUnderFloor(v) || v.effectiveTriggerPrice
    ? t('tpsl-break-even-floor-tag')
    : '';
}

/**
 * The ⓘ text for `fixedLegFloorSuffix`'s tag, `undefined` exactly when the
 * tag is empty. `fmt` formats both prices the same way — the sentence form
 * (perps: padded to the tick), never a table cell's trimmed form: "yours
 * 1,800" next to the editor's "1,800.00" read as two different numbers
 */
export function fixedLegFloorTip(
  v: Pick<
    ConditionalOrderView,
    | 'trigger'
    | 'trailing'
    | 'effectiveTriggerPrice'
    | 'breakevenFloorPrice'
    | 'userTriggerPrice'
  >,
  fmt: (price: string) => string,
): string | undefined {
  if (v.trailing) return undefined;
  const user = userPriceUnderFloor(v);
  if (user && v.breakevenFloorPrice) {
    return breakevenFloorExplain(fmt(v.breakevenFloorPrice), fmt(user));
  }
  return v.effectiveTriggerPrice
    ? breakevenFloorExplain(fmt(v.effectiveTriggerPrice))
    : undefined;
}
