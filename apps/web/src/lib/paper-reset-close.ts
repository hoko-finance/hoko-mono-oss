/**
 * Paper host, review tab (#1902): which closed positions a **reset** voided.
 *
 * A reset closes paper positions without a fill (paper-venue `resetWallet`),
 * so the follow-up sync force-closes their lots as `pnl_basis = unknown`
 * (#1909) and the review would print "PnL unattributable" — true for a live
 * account whose close we never saw, misleading here, where we know exactly
 * what happened. Paper positions never outlive a reset, so a row whose life
 * spans a reset (opened before it, closed at or after it) is one of those.
 * The PnL must still be unknown: a row with an attributed PnL closed by a
 * fill and keeps its number.
 */
export function isResetClosed(
  r: { realizedPnlUsd?: string; openedAt: number; closedAt: number },
  resets: readonly number[],
): boolean {
  if (r.realizedPnlUsd !== undefined) return false;
  return resets.some((b) => r.openedAt < b && r.closedAt >= b);
}
