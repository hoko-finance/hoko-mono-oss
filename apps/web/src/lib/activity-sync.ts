import type { QueryClient } from '@tanstack/react-query';
import { invalidateActivity } from '@/lib/activity';
import { api } from '@/lib/api';
import type { SyncMarket } from '@/lib/post-mutation-sync';

/**
 * Execution layer for **data sync** after writes: push one reconciliation
 * round with the exchange, then invalidate the open-orders / open-positions
 * caches.
 *
 * The rules (which mutations push, for which product) are in
 * lib/post-mutation-sync.ts, and execution happens in providers.tsx's
 * MutationCache.onSuccess — the single global exit. This file handles only
 * the "push" itself: dedupe, the follow-up round, and which lists to refresh
 * once a sync round settles.
 *
 * Perps and options each used to have a nearly identical implementation
 * (one with dedupe and follow-up, the other with neither), so the same
 * action converged at different speeds on the two panels. Merged into one,
 * both sides' timing is decided by the same code.
 */

/**
 * Delay of the follow-up sync (ms). Why one round isn't enough: the
 * exchange's fill/position reports occasionally lag the order ack a bit, so
 * the first round right after a write may come up empty (order resting,
 * position not yet visible); and since the first round just refreshed
 * `synced_at`, the read endpoints' staleness threshold (20s) won't trigger
 * automatically after it, leaving the user waiting a full staleness window
 * to see the position.
 */
const FOLLOW_UP_DELAY_MS = 3_000;

/**
 * Shared at module level (each panel row's cancel/amend/close holds its own
 * hook instance, but sync is account-level and once is enough): if a round
 * is already in flight, **queue behind it**; only the last follow-up round
 * is kept.
 *
 * Not an optimization but a quota issue: each of the two sync endpoints
 * allows 30/minute (see syncRoute in api/routes/{perps,options}.ts), one
 * click pushes two rounds, and cancelling a dozen orders in a row would
 * exhaust the quota — exactly when reconciliation is needed most. So
 * "queue behind" queues at most one (`queued`), and a run of consecutive
 * successful mutations shares the same follow-up round.
 */
const inflight = new Map<SyncMarket, Promise<void>>();
/**
 * The round queued behind the in-flight one and not yet started (at most one
 * per product, see syncOnce)
 */
const queued = new Map<SyncMarket, Promise<void>>();
const followUpTimer = new Map<SyncMarket, ReturnType<typeof setTimeout>>();

/**
 * All lists the product's next reconciliation round changes (all local
 * reads; invalidating doesn't hit the exchange)
 */
const MARKET_KEYS: Record<SyncMarket, readonly string[]> = {
  perp: [
    'perp-positions',
    'perp-fills',
    // Placing an order writes leverage on the exchange side (see the
    // server's placePerpOrder), and the cached value predates the write:
    // without invalidation, switching away and back shows the old multiplier
    'perp-leverage',
    'perp-account',
    // Exchange-defined max open size (#460): fills/orders/cancels all change
    // it, so it moves with perp-account
    'perp-max-open',
  ],
  option: ['option-positions'],
};

/**
 * Changed by both products: workspace total assets, the cross-product
 * position view
 */
const COMMON_KEYS = ['portfolio', 'positions'] as const;

/**
 * Invalidates open orders / open positions and their surrounding caches.
 *
 * Orders / order history / fill history / conditional orders are all under
 * the `['activity']` prefix and invalidated wholesale: one cancel changes
 * both the in-flight list (one row fewer) and the history list (one row
 * more), and missing either shows the user a self-contradicting page.
 */
export function invalidateActivityData(
  queryClient: QueryClient,
  market: SyncMarket,
): void {
  invalidateActivity(queryClient);
  for (const key of [...MARKET_KEYS[market], ...COMMON_KEYS]) {
    void queryClient.invalidateQueries({ queryKey: [key] });
  }
}

/**
 * Pushes one reconciliation round for the product and refreshes lists once
 * it settles. Concurrent calls for the same account run only one round (the
 * server also has inflight dedupe and a cooldown as fallback; what's saved
 * here is the request itself).
 *
 * **Failures are swallowed**: this refresh is a nice-to-have, and an error
 * would only obscure the cancel/close ack itself; the panel's "同步" (Sync)
 * button, the read endpoints' stale auto-reconciliation and the server's
 * scheduled fallback are all still there. Caches are invalidated even on
 * failure — refetching the old snapshot beats not refetching at all.
 */
function syncOnce(queryClient: QueryClient, market: SyncMarket): Promise<void> {
  const running = inflight.get(market);
  if (running) {
    /**
     * **Queue behind it, don't piggyback** (Issue #369).
     *
     * The problem with piggybacking isn't one fewer request but that **that
     * round's reads predate this write**: the server's snapshot is rebuilt
     * wholesale (`perp_plan_orders` delete + insert per account,
     * `perp_positions.tpsl` overwritten whole), so the new value an amend
     * just put into the mirror gets written back to the old one, which in
     * the UI looks like "changes to new, then jumps back to old". The server
     * side likewise forbids force from piggybacking (see syncPerpActivity in
     * api/lib/perp-activity.ts) — both sides must change: if this side
     * piggybacks, a second POST is never sent, and the server's rule never
     * gets a chance to apply.
     *
     * At most one queued: several consecutive successful mutations (cancelling
     * a batch of protection legs) share one follow-up round instead of
     * queuing a chain that exhausts the quota.
     */
    const next =
      queued.get(market) ??
      running
        .catch(() => {})
        .then(() => {
          if (queued.get(market) === next) queued.delete(market);
          return syncOnce(queryClient, market);
        });
    queued.set(market, next);
    return next;
  }
  const run = (async () => {
    try {
      await (market === 'perp'
        ? api.perps.sync.$post()
        : api.options.sync.$post());
    } catch {
      // See above: sync failures don't bother the user
    } finally {
      inflight.delete(market);
    }
    invalidateActivityData(queryClient, market);
  })();
  inflight.set(market, run);
  return run;
}

/**
 * Unified data sync after any successful write: refresh locally first, then
 * push one reconciliation round, with a follow-up 3 seconds later.
 *
 * Local refresh first: order rows are persisted within the place/cancel
 * path, so they're visible as soon as the ack returns, without waiting for
 * the reconciliation round trip.
 */
export function syncActivityAfterMutation(
  queryClient: QueryClient,
  markets: readonly SyncMarket[],
): void {
  for (const market of markets) {
    invalidateActivityData(queryClient, market);
    void syncOnce(queryClient, market);
    clearTimeout(followUpTimer.get(market));
    followUpTimer.set(
      market,
      setTimeout(() => {
        followUpTimer.delete(market);
        void syncOnce(queryClient, market);
      }, FOLLOW_UP_DELAY_MS),
    );
  }
}
