import { createHash } from 'node:crypto';

/**
 * The **single derivation** of platform-leg OCO group ids (api writes,
 * engine finds siblings by group, tests verify).
 *
 * Why here and not `@hoko/schemas`: derivation needs sha256, and schemas is
 * bundled into web, which has no `node:crypto`; this package is only used by
 * api and engine, both on Bun.
 *
 * Why deterministic rather than a random uuid: repeated submissions for the
 * same lot / position (double clicks, timeout retries) share one idempotency
 * key; if the group id were freshly generated each time, the replay would
 * stamp a new group on the same legs, the ledger would show two groups each
 * holding some legs, and the reaper's per-group judgment would never line up
 * again. The first 32 hex chars of sha256 laid out as a uuid suffice
 * (`group_id` is a uuid column) — it only needs to be stable and not collide
 * with random uuids.
 */
function uuidShapedSha256(input: string): string {
  const h = createHash('sha256').update(input).digest('hex');
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    h.slice(12, 16),
    h.slice(16, 20),
    h.slice(20, 32),
  ].join('-');
}

/**
 * The per-lot attach (`POST /perps/positions/tpsl`, removed in #1489)
 * derived its groups here as `oco:{lot}:{template}:{version}`. Rows it wrote
 * keep those group ids, and engine still finds their siblings by them — so
 * **don't reuse the `oco:` prefix** for a new derivation, or a new group could
 * land on an old one.
 */

/**
 * Group for a position-level protection set (#954,
 * `PUT /perps/positions/protection`): (account, contract, side, margin mode,
 * **this submission's idempotency key**). Same derivation as the retired lot
 * groups (above) with a different prefix (`pos:`), so the two kinds of group
 * id never collide.
 *
 * ## Why include the idempotency key (demo-trading probe, #956)
 * It was originally derived from the position 4-tuple only — "one protection
 * set per position at a time". But the 4-tuple is unchanged across **position
 * lifecycles**: close, reopen on the same side, and the new position's legs
 * land in the old group, where the child-order fills of already-terminal legs
 * still count toward engine's "closed so far for this group"
 * (closedSoFarForLegs ignores status). Observed: in the second smoke round
 * the first TP stage closed only 0.001 (the group's remainder had been eaten
 * by the previous round's fills), the group was immediately judged fully
 * closed, and the SL and the other TP stage were reaped together —
 * protection vanished entirely on the first fill.
 *
 * With the idempotency key each submission is a new group: the editor always
 * **merges all retained platform legs into this submission's group** and
 * resets the base to the current position size, so "legs alive at the same
 * moment share a group" still holds, and past fills no longer mix in.
 * Replaying the same key yields the same group (a replay after a lost ack can
 * still reclaim the legs already written).
 *
 * Absent side (net mode) and absent margin mode are both written as `-`: in
 * net mode the exchange gives no side, callers get undefined, and without
 * normalizing the same position would derive two groups.
 */
export function positionProtectionGroupId(scope: {
  accountId: string;
  symbol: string;
  positionSide?: 'long' | 'short' | undefined;
  marginMode?: 'cross' | 'isolated' | undefined;
  /** This submission's idempotency key (see above) */
  idempotencyKey: string;
}): string {
  return uuidShapedSha256(
    `pos:${scope.accountId}:${scope.symbol}:${scope.positionSide ?? '-'}:${scope.marginMode ?? '-'}:${scope.idempotencyKey}`,
  );
}

/**
 * Group for an **option** position's protection set (#1492,
 * `PUT /options/positions/protection`): (account, contract, **this
 * submission's idempotency key**), prefix `opos:`.
 *
 * Why not `positionProtectionGroupId` with side / margin mode omitted: that
 * derives `pos:{account}:{symbol}:-:-:{key}`, the string a perp net-mode
 * submission on a same-named symbol with the same key derives too. Symbols
 * don't collide across markets today, but a group id is the reapers' whole
 * notion of "siblings", so the two editors get disjoint prefixes instead of
 * relying on symbol formats. Option positions here are long only (a buyer's
 * position; the editor refuses shorts) and have no margin mode, so the
 * position is just (account, contract). The idempotency key is in for the
 * same reason as on perps: a contract closed and reopened must not land in
 * the old group, whose terminal legs' fills would count as "closed so far"
 * for the new one.
 */
export function optionPositionProtectionGroupId(scope: {
  accountId: string;
  symbol: string;
  /** This submission's idempotency key */
  idempotencyKey: string;
}): string {
  return uuidShapedSha256(
    `opos:${scope.accountId}:${scope.symbol}:${scope.idempotencyKey}`,
  );
}
