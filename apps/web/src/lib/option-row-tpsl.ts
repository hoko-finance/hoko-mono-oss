import type { ConditionalOrderView, OptionPanelPosition } from '@hoko/schemas';

/**
 * What a conditional-order row's TP/SL amend / cancel goes through (#1492
 * phase 6, "converge"; decisions b and d):
 *
 * - `set`: the **position's protection set editor** for this long position
 *   (`OptionProtectionSetDialog`; a cancel opens it with the row's legs
 *   taken out). Every leg a filled opening order gave a live long position
 *   lands here, and so does every position-level leg: option TP/SL is no
 *   longer edited per order (d), and the first edit adopts the order's legs
 *   into the set (b). The api refuses single-leg writes on position-level
 *   legs (`position_protection_active`), so the old path isn't an option
 *   for them anyway.
 * - `legacy`: the per-leg amend / cancel (`AmendConditionalDialog`, the
 *   shared trigger-order PATCH and cancel; since #1492 stage 7 there is no
 *   per-order TP/SL dialog any more), where the set can't take the legs —
 *   a leg still `pending` (its opening order hasn't filled), an opening
 *   order still filling (the set would show its legs read-only:
 *   the base would move under the frozen size), a plan order's legs before
 *   it fires, a short position (the set endpoint is a buyer's,
 *   `short_position_unsupported`), no position on the panel, or rows that
 *   aren't option TP/SL at all. `amendable: false` when the row holds
 *   position-level legs but no long position is on the panel: their amend
 *   would only 409; their cancel stays (with the position gone the api lets
 *   the per-leg cancel through — it's the only way left to remove them).
 *
 * `openOrderIds`: this panel's open option orders (`undefined` = the list
 * isn't readable): an order-scoped leg whose order is still open, or can't
 * be told, keeps the per-leg path, which can still act on it (decision b:
 * legs attached at entry stay order-scoped until the position is edited).
 */
export type OptionRowTpslTarget =
  | { kind: 'set'; position: OptionPanelPosition }
  | { kind: 'legacy'; amendable: boolean };

export function optionRowTpslEditTarget(
  legs: readonly ConditionalOrderView[],
  positions: readonly OptionPanelPosition[],
  openOrderIds: ReadonlySet<string> | undefined,
): OptionRowTpslTarget {
  const live = legs.filter(
    (l) => l.status === 'pending' || l.status === 'active',
  );
  const head = live[0];
  if (
    !head ||
    live.some(
      (l) => l.marketType !== 'option' || (l.kind !== 'tp' && l.kind !== 'sl'),
    )
  ) {
    return { kind: 'legacy', amendable: true };
  }
  const positionScoped = live.some((l) => l.scope === 'position');
  const position = positions.find(
    (p) =>
      p.side === 'long' &&
      Number(p.quantity) > 0 &&
      p.accountId === head.accountId &&
      p.ref.exchange === head.exchange &&
      p.ref.symbol === head.symbol,
  );
  if (!position) return { kind: 'legacy', amendable: !positionScoped };
  if (positionScoped) return { kind: 'set', position };
  const setCanTake = live.every(
    (l) =>
      l.status === 'active' &&
      l.sourceOrderId !== undefined &&
      openOrderIds !== undefined &&
      !openOrderIds.has(l.sourceOrderId),
  );
  return setCanTake
    ? { kind: 'set', position }
    : { kind: 'legacy', amendable: true };
}
