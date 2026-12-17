import type { Position } from '@hoko/schemas';

/**
 * Stable list row key for a position (Issue #458):
 * `${scope}:${symbol}:${side}:${marginMode}`.
 *
 * **The margin-mode dimension is mandatory**: the same account, contract and
 * side can hold a cross and an isolated position at the same time (the unique
 * index on `perp_positions` is exactly
 * `(exchange_account_id, symbol, side, margin_mode)`). Without it the two rows
 * collide on one React key and the list can only pair them by **position**:
 * once the sort changes (the workbench sorts by |PnL|), stateful subtrees jump
 * to the other position — the close form under the perp panel's "平仓" (Close)
 * tab is such a subtree, and a quantity typed into the cross row ends up on the
 * isolated one.
 *
 * A missing margin mode becomes an empty segment rather than dropping the
 * segment: positions without a mode (options, spot) never collide with ones
 * that have one, and a fixed segment count avoids edge coincidences like `a:b`
 * vs `a:b:`.
 *
 * `scope` is the dimension that tells accounts apart in this list (account id
 * for cross-account lists, exchange is enough for single-account lists). Don't
 * build the key separately at each call site — dropping a dimension there is
 * exactly where this bug came from.
 */
export function positionRowKey(
  scope: string,
  p: Pick<Position, 'ref' | 'side' | 'marginMode'>,
): string {
  return `${scope}:${p.ref.symbol}:${p.side}:${p.marginMode ?? ''}`;
}
