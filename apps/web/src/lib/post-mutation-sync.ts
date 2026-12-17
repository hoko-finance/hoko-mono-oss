/**
 * "Which mutations trigger a reconciliation round with the exchange on
 * success" — the single criterion.
 *
 * The open orders / current positions tables both read **local snapshots**
 * (what the server stores after reconciling with the exchange). If a write
 * only invalidates the cache, the refetch returns the same old snapshot: the
 * canceled order is still there, the just-closed position is still there, and
 * it converges only after the read endpoint's staleness threshold (20s) plus
 * the panel's 10s polling, half a minute later. So every write has to be
 * followed by "push a sync round".
 *
 * This used to be **written separately in each hook**: perps had it in
 * `usePerpInvalidate`, options in `useOrderInvalidate`, while plan-order
 * cancel/amend, attached-TP/SL amend, option TP/SL attach/rebind/cancel, and
 * platform-side conditional-order cancel only invalidated the cache — in the
 * same "当前委托" (Open orders) table, a canceled limit order vanished in half
 * a second while a canceled plan order took half a minute, and users could
 * only conclude "this panel works sometimes". Missing one among thirty-odd
 * mutations raises no error and leaves no trace.
 *
 * The criterion lives here and is executed uniformly by the MutationCache-level
 * onSuccess in providers.tsx (the same exit as error reporting; reasons in the
 * comment there): **new mutations are covered by default**, as long as their
 * mutationKey follows the existing prefixes. It's a separate file so tests can
 * pin it down (tests/web-post-mutation-sync.test.ts), hence this file imports
 * nothing (including the `@/` alias; see apps/web/AGENTS.md).
 */

/**
 * Product types to reconcile. Each endpoint syncs all of the user's syncable
 * accounts for that product type
 */
export type SyncMarket = 'perp' | 'option';

/**
 * Mutations that explicitly do **not** push a sync (prefix match, checked
 * before the positive criteria).
 *
 * The criterion is "does this write change orders/positions on the exchange",
 * not "is it important":
 * - TP/SL template create/delete/update and set-default: they change our own
 *   strategy library; not a single exchange order moves, so a sync only wastes
 *   a round of private REST (the two endpoints' 30/min quotas each must also
 *   serve real trading actions);
 * - Template propagation (propagate) likewise: it changes platform-side
 *   strategy legs, and the real execution is an async run; at acceptance
 *   nothing has happened on the exchange yet, so a sync would find nothing;
 * - Unbinding an exchange account: the account is gone, there's nothing to
 *   reconcile.
 */
const NO_SYNC_PREFIXES = [
  'tpsl_template_',
  'tpsl_propagate',
  'exchange_unbind',
] as const;

/**
 * Mutations that push **both product types** (prefix match). The criterion is
 * that one hook is shared by two product lines, and the endpoint it hits only
 * takes an id — at this layer the frontend can't tell which product type it
 * belongs to. Pushing the wrong side costs one deduplicated reconciliation
 * request; missing one side leaves that table frozen for half a minute.
 *
 * - `activity_*`: platform-side conditional-order cancels on the
 *   cross-product table of the position management page;
 * - `tpsl_amend`: amending a managed platform monitoring leg
 *   (`useAmendConditional`). It lives in the options closed-loop file and its
 *   name follows `tpsl_`, **but perp platform legs use the same hook**
 *   (the platform branch of PerpRowTpslAmendDialog, opened from the perp
 *   panel's "止盈止损" (TP/SL) tab). When `tpsl_*` pushed options only, amending a perp platform leg never invalidated `perp-positions`:
 *   the list and the position row still printed the old trigger price until
 *   the panel's 10s poll caught up — users thought it didn't take and amended
 *   again.
 */
const BOTH_MARKETS_PREFIXES = ['activity_', 'tpsl_amend'] as const;

/**
 * First segment of mutationKey → product types to push.
 *
 * Prefixes rather than enumeration: enumeration just moves the old "missed
 * one" problem elsewhere — a new `perp_*` / `option_*` that someone forgets
 * to register behaves exactly as today (the panel waits half a minute after
 * that action). Conversely, an extra sync round costs only one deduplicated
 * reconciliation request.
 */
export function syncMarketsFor(mutationKey: unknown): SyncMarket[] {
  const name = Array.isArray(mutationKey) ? mutationKey[0] : undefined;
  // No declared mutationKey → excluded (notification read, terms consent and
  // the like; the two "同步" (Sync) buttons on the panel have no key either —
  // adding a rule for them would sync again right after syncing)
  if (typeof name !== 'string') return [];
  if (NO_SYNC_PREFIXES.some((p) => name.startsWith(p))) return [];
  // Shared-hook ones first: their names also match the per-product prefixes
  // below
  if (BOTH_MARKETS_PREFIXES.some((p) => name.startsWith(p))) {
    return ['perp', 'option'];
  }
  if (name.startsWith('perp_')) return ['perp'];
  // Remaining `tpsl_*` (the post-order TP/SL closed loop, lib/tpsl-orders.tsx)
  // are all option endpoints
  if (name.startsWith('option_') || name.startsWith('tpsl_')) return ['option'];
  return [];
}
