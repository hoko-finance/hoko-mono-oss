import type {
  ConditionalOrderView,
  PerpPanelPosition,
  PerpPlanOrder,
  PositionTpslLeg,
} from '@hoko/schemas';
import type { PerpLegAmendTarget } from './perp-leg-drafts';

/**
 * A row of the order tab's "止盈止损" (TP/SL) list → the position it protects
 * and its legs as amend targets, for `PerpRowTpslAmendDialog` (2026-11-13).
 *
 * The match is **by id, never by contract / side**: a position row lists its
 * own legs (`planTpsl[].planOrderId`, `platformTpsl[].conditionalId`, as the
 * server's planLegsFor / platform protection assembled them), and the
 * TP / SL label comes from there too — recomputing it from the entry price
 * here could contradict the label the list shows (see PerpLegAmendTarget).
 *
 * `undefined` = not every leg of the row is on one position (the position
 * was just closed and the reduce-only orders linger, the positions read
 * failed, a platform leg still waiting to take over). The caller then keeps
 * the old per-row dialog: those legs are still amendable, they just have no
 * position to draw the editor's ROE / PnL against.
 */
export interface RowAmend {
  position: PerpPanelPosition;
  targets: PerpLegAmendTarget[];
}

export function exchangeRowAmend(
  position: PerpPanelPosition,
  legs: readonly PositionTpslLeg[],
): RowAmend {
  return {
    position,
    targets: legs.map((leg) => ({ carrier: 'exchange', leg })),
  };
}

export function planRowAmend(
  positions: readonly PerpPanelPosition[],
  legs: readonly PerpPlanOrder[],
): RowAmend | undefined {
  const head = legs[0];
  if (!head) return undefined;
  const position = positions.find(
    (p) =>
      p.ref.exchange === head.exchange &&
      p.planTpsl?.some((l) => l.planOrderId === head.planOrderId),
  );
  if (!position) return undefined;
  const targets: PerpLegAmendTarget[] = [];
  for (const order of legs) {
    const mine = position.planTpsl?.find(
      (l) => l.planOrderId === order.planOrderId,
    );
    if (!mine) return undefined;
    targets.push({ carrier: 'plan', order, leg: mine.leg });
  }
  return { position, targets };
}

export function platformRowAmend(
  positions: readonly PerpPanelPosition[],
  legs: readonly ConditionalOrderView[],
): RowAmend | undefined {
  const head = legs[0];
  if (!head) return undefined;
  const position = positions.find(
    (p) =>
      p.ref.exchange === head.exchange &&
      p.platformTpsl?.some((l) => l.conditionalId === head.id),
  );
  if (!position) return undefined;
  const targets: PerpLegAmendTarget[] = [];
  for (const item of legs) {
    const mine = position.platformTpsl?.find(
      (l) => l.conditionalId === item.id,
    );
    if (!mine) return undefined;
    targets.push({ carrier: 'platform', item, leg: mine.leg });
  }
  return { position, targets };
}

/**
 * Size of the position a group of platform legs protects, for sizing them
 * (`platformLegQty`'s position cap, #1679). Same id match as
 * `platformRowAmend`, but any one leg on the position is enough: a leg still
 * waiting to take over doesn't make the others unsizable. 0 = no position
 * found (platformLegQty then leaves the size uncapped).
 */
export function platformLegsPositionQty(
  positions: readonly PerpPanelPosition[],
  legs: readonly ConditionalOrderView[],
): number {
  const ids = new Set(legs.map((l) => l.id));
  const position = positions.find((p) =>
    p.platformTpsl?.some((l) => ids.has(l.conditionalId)),
  );
  const qty = Number(position?.quantity);
  return Number.isFinite(qty) && qty > 0 ? qty : 0;
}
