import type {
  ActivityTriggerOrdersResult,
  ConditionalAmendRequest,
  ConditionalOrderView,
  PerpPanelPosition,
  PerpPositionsResult,
} from '@hoko/schemas';
import type { Query, QueryClient } from '@tanstack/react-query';
import { breakevenFloorOf, floorHeldAt } from './breakeven-floor-hint';

/**
 * After amending a protection leg, write the new value **into the cache in
 * place** instead of waiting for the refetch round.
 *
 * ## Why this step is required
 * Trigger prices on the same screen come from **two different queries** with
 * refresh cadences three times apart:
 * - The numbers on list rows and position rows ← `['perp-positions']`
 *   (positions tab 3s polling + private WS change notifications + the
 *   server's 2.5s fast path);
 * - The numbers **prefilled** in the amend form ←
 *   `['activity','trigger-orders',…]` (10s polling, with no server-side
 *   stale auto-reconciliation path).
 *
 * And the amend dialogs' draft (`PerpRowTpslAmendDialog`) is frozen **at
 * the moment it mounts** (on purpose: it's also the CAS comparison baseline, and following the polling
 * would silently override someone else's change). Together the two give
 * exactly the shape users reported — **the list already shows the new price,
 * but opening "修改" (Amend) still shows the old one**, and once opened it's
 * locked on the old price until closed and reopened.
 *
 * Invalidate alone can't close this window: invalidate only marks stale +
 * starts a refetch, and the cache still holds the old value for the few
 * hundred ms before the refetch lands; worse, **a GET already in flight
 * before the amend** (the 3s/10s polls each keep one resident) carries
 * pre-amend data and overwrites the new value when it lands. Hence the two
 * steps `cancelQueries` → `setQueryData`, same approach as the optimistic
 * watchlist update in user-preferences.
 *
 * ## Two limits of the optimistic value
 * 1. **Only write the fields the user actually changed this time**; anything
 *    not sent stays as is: the server's amend rule is "fields not provided
 *    are sent back from the exchange's live reading", so writing an extra
 *    field here would invent a value on that path's behalf that it never
 *    promised.
 * 2. **May differ from the server's final value by one tick**: the server
 *    runs trigger prices through directional alignment (`alignTriggerAway`;
 *    a price hugging the current price is pushed to the side away from it).
 *    The form already aligns to the grid before submitting, so normally the
 *    two are equal; when not, the next refetch (3s/10s at the latest)
 *    corrects it. Showing a new price at most one tier off beats showing a
 *    price that's definitely old.
 *
 * No rollback: these functions are only called in `onSuccess` — the change
 * has already happened on the exchange, so there's no "amend failed, revert".
 * The failure path uses each hook's original invalidate.
 */

/**
 * The conditional-order cache has three variants (product all/perp/option,
 * with or without terminal rows); patch the whole prefix
 */
const TRIGGER_ORDERS_PREFIX = ['activity', 'trigger-orders'] as const;
const POSITIONS_KEY = ['perp-positions'] as const;

/**
 * Display fields that can be amended on a leg (each of the three carriers
 * takes what it needs)
 */
export type TpslLegCachePatch = {
  triggerPrice?: string;
  source?: 'last' | 'mark' | 'index';
  execution?: 'market' | 'limit';
  /**
   * Order price after triggering; when switched to market, null explicitly
   * means "this cell is gone"
   */
  orderPrice?: string | null;
};

/**
 * Data versions of each cache before the cancel (`queryHash →
 * dataUpdatedAt`).
 *
 * Why record them: `cancelQueries` only stops the requests **in flight right
 * now**, and the caller fires another one with `invalidate()` right after —
 * that one hits **after** the change has landed and returns authoritative
 * data. If it lands before we write the optimistic value (a window of a few
 * ms, but it really happens), an unconditional write overwrites the fact just
 * read back with an estimate that may be one tier off, and it isn't corrected
 * until the next polling round (3s / 10s).
 *
 * So compare the version once before writing: if it changed, newer data has
 * landed, and that wins.
 */
type CacheStamps = ReadonlyMap<string, number>;

function stampsOf(queryClient: QueryClient): CacheStamps {
  const stamps = new Map<string, number>();
  for (const key of [POSITIONS_KEY, TRIGGER_ORDERS_PREFIX]) {
    for (const q of queryClient.getQueryCache().findAll({ queryKey: key })) {
      stamps.set(q.queryHash, q.state.dataUpdatedAt);
    }
  }
  return stamps;
}

/**
 * This cache hasn't been replaced since its version was stamped.
 *
 * A query that **didn't exist yet** when stamping (`before === undefined`)
 * isn't written either: its data is necessarily later than this change and
 * newer than the optimistic value.
 */
function untouched(q: Query, stamps: CacheStamps): boolean {
  const before = stamps.get(q.queryHash);
  return before !== undefined && before === q.state.dataUpdatedAt;
}

/**
 * An in-flight GET landing would overwrite the optimistic value, so cancel
 * first. Both caches are canceled together: this change has a projection in
 * both, and stopping just one leaves half the window open. **Versions are
 * stamped before the cancel** — the cancel itself waits a microtask, and data
 * landing during that time should win too.
 */
async function cancelInFlight(queryClient: QueryClient): Promise<CacheStamps> {
  const stamps = stampsOf(queryClient);
  await Promise.all([
    queryClient.cancelQueries({ queryKey: POSITIONS_KEY }),
    queryClient.cancelQueries({ queryKey: TRIGGER_ORDERS_PREFIX }),
  ]);
  return stamps;
}

/**
 * Run every row of the positions list through `fn`; if none changed, return
 * as is (no new reference)
 */
function patchPositions(
  queryClient: QueryClient,
  stamps: CacheStamps,
  fn: (p: PerpPanelPosition) => PerpPanelPosition,
): void {
  for (const q of queryClient
    .getQueryCache()
    .findAll({ queryKey: POSITIONS_KEY })) {
    if (!untouched(q, stamps)) continue;
    queryClient.setQueryData<PerpPositionsResult>(q.queryKey, (old) =>
      old ? { ...old, positions: old.positions.map(fn) } : old,
    );
  }
}

/** Patch all three variants of the conditional-order cache together */
function patchTriggerOrders(
  queryClient: QueryClient,
  stamps: CacheStamps,
  fn: (d: ActivityTriggerOrdersResult) => ActivityTriggerOrdersResult,
): void {
  for (const q of queryClient
    .getQueryCache()
    .findAll({ queryKey: TRIGGER_ORDERS_PREFIX })) {
    if (!untouched(q, stamps)) continue;
    queryClient.setQueryData<ActivityTriggerOrdersResult>(q.queryKey, (old) =>
      old ? fn(old) : old,
    );
  }
}

/**
 * Exchange-side position-level protection orders (one order, two legs,
 * sharing `orderId`).
 *
 * Projected only into `perp_positions.tpsl` — exchange legs have no matching
 * row in the conditional-order list (that table holds only plan orders and
 * platform legs).
 */
export async function patchExchangeTpslCache(
  queryClient: QueryClient,
  args: {
    orderId: string;
    legs: Partial<Record<'takeProfit' | 'stopLoss', TpslLegCachePatch>>;
  },
): Promise<void> {
  const stamps = await cancelInFlight(queryClient);
  patchPositions(queryClient, stamps, (p) => {
    // Tri-state: `tpsl` absent = protection legs weren't read this round
    // (unknown). **Add nothing at all** — adding a leg claims "it was read,
    // and this is the only one", and sibling legs would vanish out of nowhere
    // (same rule, word for word, as limit 1 of the server's
    // patchPositionTpslMirror)
    if (!p.tpsl) return p;
    let touched = false;
    const tpsl = p.tpsl.map((l) => {
      if (l.orderId !== args.orderId) return l;
      const n = args.legs[l.leg];
      if (!n) return l;
      touched = true;
      return {
        ...l,
        ...(n.triggerPrice !== undefined
          ? { triggerPrice: n.triggerPrice }
          : {}),
        ...(n.source !== undefined ? { source: n.source } : {}),
        ...(n.execution !== undefined ? { execution: n.execution } : {}),
        // null = switched to market, the cell should be gone anyway;
        // undefined = unchanged, left as is
        ...(n.orderPrice === null
          ? { orderPrice: undefined }
          : n.orderPrice !== undefined
            ? { orderPrice: n.orderPrice }
            : {}),
      };
    });
    return touched ? { ...p, tpsl } : p;
  });
}

/**
 * Exchange-side plan orders (including the reduceOnly orders placed by
 * attach-later).
 *
 * Both caches must be patched: the position row's `planTpsl` and the
 * conditional-order list's `exchangeSide` read the same table
 * (`perp_plan_orders`), just cached under different queryKeys — patching only
 * one side is exactly where "list new, dialog old" comes from.
 */
export async function patchPlanOrderCache(
  queryClient: QueryClient,
  args: {
    planOrderId: string;
    triggerPrice?: string;
    triggerSource?: 'last' | 'mark' | 'index';
    execution?: 'market' | 'limit';
    /** Order price after triggering; null when switched to market */
    price?: string | null;
    quantity?: string;
  },
): Promise<void> {
  const stamps = await cancelInFlight(queryClient);
  if (args.triggerPrice !== undefined) {
    const next = args.triggerPrice;
    patchPositions(queryClient, stamps, (p) =>
      p.planTpsl?.some((l) => l.planOrderId === args.planOrderId)
        ? {
            ...p,
            planTpsl: p.planTpsl.map((l) =>
              l.planOrderId === args.planOrderId
                ? { ...l, triggerPrice: next }
                : l,
            ),
          }
        : p,
    );
  }
  patchTriggerOrders(queryClient, stamps, (d) => ({
    ...d,
    exchangeSide: d.exchangeSide.map((o) =>
      o.planOrderId === args.planOrderId
        ? {
            ...o,
            ...(args.triggerPrice !== undefined
              ? { triggerPrice: args.triggerPrice }
              : {}),
            ...(args.triggerSource !== undefined
              ? { triggerSource: args.triggerSource }
              : {}),
            ...(args.execution !== undefined
              ? { execution: args.execution }
              : {}),
            ...(args.price === null
              ? { price: undefined }
              : args.price !== undefined
                ? { price: args.price }
                : {}),
            ...(args.quantity !== undefined ? { quantity: args.quantity } : {}),
          }
        : o,
    ),
  }));
}

/**
 * Platform-side conditional-order legs (the ones the engine triggers on our
 * behalf: single-tier legs, staged tiers, trailing legs).
 *
 * `revision` is written too: it's the CAS precondition for the next amend; if
 * the cache keeps the old version number, the second of two consecutive
 * amends is rejected by the server with 409 and the user only sees "修改失败"
 * (amend failed).
 *
 * **`effectiveTriggerPrice` is not guessed**: it's engine runtime state (the
 * effective line after the breakeven ratchet raised it), not a value written
 * by this amend; guessing one would announce on the engine's behalf what it
 * did. A beat of lag is corrected by the refetch.
 *
 * The one exception is a fixed stop whose breakeven floor the view carries
 * (`breakevenFloorPrice`, #1511): there the line is not a guess but the
 * shared rule applied to two known numbers (the floor, which this amend
 * never touches, and the new user price). Patching only the user price
 * there showed the looser stop as the line for a beat — then the refetch
 * put the floor back, which is exactly the "my change didn't take" this
 * issue is about.
 */
export async function patchConditionalLegCache(
  queryClient: QueryClient,
  args: { conditionalOrderId: string; patch: ConditionalAmendRequest },
  revision: number,
): Promise<void> {
  const stamps = await cancelInFlight(queryClient);
  const { patch } = args;
  if (patch.triggerPrice !== undefined) {
    const next = patch.triggerPrice;
    patchPositions(queryClient, stamps, (p) =>
      p.platformTpsl?.some((l) => l.conditionalId === args.conditionalOrderId)
        ? {
            ...p,
            platformTpsl: p.platformTpsl.map((l) => {
              if (l.conditionalId !== args.conditionalOrderId) return l;
              const floor =
                !l.trailing && l.breakevenFloorPrice
                  ? {
                      price: l.breakevenFloorPrice,
                      favorableUp: p.side !== 'short',
                    }
                  : undefined;
              if (!floor) return { ...l, triggerPrice: next };
              // #1511: the effective line from the floor and the new price
              const held = floorHeldAt(floor, next);
              const { effectiveTriggerPrice: _stale, ...rest } = l;
              return {
                ...rest,
                triggerPrice: next,
                ...(held ? { effectiveTriggerPrice: held } : {}),
              };
            }),
          }
        : p,
    );
  }
  patchTriggerOrders(queryClient, stamps, (d) => ({
    ...d,
    platformSide: d.platformSide.map((o) =>
      o.id === args.conditionalOrderId
        ? nextConditional(o, patch, revision)
        : o,
    ),
  }));
}

/**
 * Field-level merge of trailing-leg parameters. `hardStopPrice: null` means
 * "remove the hard stop line" (#225) and can't be spread in as is — this cell
 * in the view has only two states, "has value / absent", and a leftover null
 * would make the panel treat it as a line at price 0.
 */
function mergeTrailing(
  cur: NonNullable<ConditionalOrderView['trailing']>,
  patch: NonNullable<ConditionalAmendRequest['trailing']>,
): NonNullable<ConditionalOrderView['trailing']> {
  const { hardStopPrice, ...rest } = patch;
  const merged = { ...cur, ...rest };
  if (hardStopPrice === null) {
    const { hardStopPrice: _drop, ...without } = merged;
    return without;
  }
  return hardStopPrice !== undefined ? { ...merged, hardStopPrice } : merged;
}

/**
 * What a platform leg looks like after the amend (field-level merge; anything
 * not sent stays as is)
 */
function nextConditional(
  o: ConditionalOrderView,
  patch: ConditionalAmendRequest,
  revision: number,
): ConditionalOrderView {
  /**
   * `trigger` is a whole (source / direction / price). **Only legs that
   * already had a trigger get it merged in**: trailing legs have no fixed
   * trigger price (their line comes from the state machine), and conjuring a
   * trigger would make the panel draw it as a fixed leg.
   */
  const trigger =
    o.trigger &&
    (patch.triggerPrice !== undefined ||
      patch.triggerSource !== undefined ||
      patch.direction !== undefined)
      ? {
          ...o.trigger,
          ...(patch.triggerPrice !== undefined
            ? { price: patch.triggerPrice }
            : {}),
          ...(patch.triggerSource !== undefined
            ? { source: patch.triggerSource }
            : {}),
          ...(patch.direction !== undefined
            ? { direction: patch.direction }
            : {}),
        }
      : o.trigger;
  /**
   * #1511: with the floor known, `trigger.price` stays what the view means
   * by it — the line in effect — and the user's price goes to
   * `userTriggerPrice` (see patchConditionalLegCache for why this isn't a
   * guess)
   */
  const floor = breakevenFloorOf(o);
  const user = floor && trigger ? patch.triggerPrice : undefined;
  const held = user !== undefined ? floorHeldAt(floor, user) : undefined;
  const { effectiveTriggerPrice: _stale, ...withoutEffective } = o;
  return {
    ...(user !== undefined ? withoutEffective : o),
    ...(trigger
      ? {
          trigger:
            user !== undefined ? { ...trigger, price: held ?? user } : trigger,
        }
      : {}),
    ...(user !== undefined
      ? {
          userTriggerPrice: user,
          ...(held ? { effectiveTriggerPrice: held } : {}),
        }
      : {}),
    ...(patch.execution !== undefined ? { execution: patch.execution } : {}),
    ...(patch.ratioPct !== undefined ? { quantity: patch.ratioPct } : {}),
    ...(patch.triggerAt !== undefined ? { triggerAt: patch.triggerAt } : {}),
    // Trailing legs: activation price and callback merge field by field
    // (replacing `trailing` wholesale would wipe out the half not sent)
    ...(patch.trailing && o.trailing
      ? { trailing: mergeTrailing(o.trailing, patch.trailing) }
      : {}),
    revision,
    amendedAt: Date.now(),
  };
}
