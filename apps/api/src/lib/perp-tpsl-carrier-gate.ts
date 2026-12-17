import { schema } from '@hoko/db';
import type {
  PerpPositionMode,
  PrivateTradingClient,
} from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';
import { LIVE_LEG_STATUSES } from '@hoko/tpsl-domain';
import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { db } from './db';
import { withTimeout } from './option-order';

const { conditionalOrders, perpPlanOrderRequests } = schema;

/**
 * Carrier exclusivity gate (plan §2) — **one copy shared by three paths**:
 * position attach (perp-position-tpsl), regular attached orders
 * (perp-order), and plan orders (perp-plan).
 *
 * It's a separate module because of dependency direction: the attach module
 * imports both order paths (contract metadata, reusing locks and idempotency
 * derivation), so the order paths importing the attach module would form a
 * cycle. The gate itself depends only on db and the adapter's read
 * interfaces, so all three can reach it here.
 *
 * Before 2026-09-14 only attach went through the gate: attached and plan
 * orders still placed legs when the same contract and side **already had
 * protection on another carrier** — attached platform legs coexisting with
 * exchange-side position TP/SL, each closing once after triggering (it was
 * then believed Bitget's attached presets were position-level; #1012
 * measured them to be per-order, so native attachments on regular orders are
 * no longer exclusive with platform legs; see nativeAttachIsOrderScoped).
 */

const READ_TIMEOUT_MS = 8_000;

/**
 * The gate uses only two read interfaces of the private client; narrowed to a
 * Pick so unit tests can use a fake client
 */
export type ProtectionProbeClient = Pick<
  PrivateTradingClient,
  'getPositionTpsl' | 'getOpenConditionalOrders'
>;

/**
 * The two halves of the carrier exclusivity hard reject (plan §2 / Phase
 * 2.9).
 *
 * The plan's basis is "same batch", but the native ledger
 * (perp_plan_order_requests) has no batch dimension to query, so it can only
 * be scoped by **position range** (account + contract + close side) —
 * stricter than the plan, in the fail-closed direction: platform legs left
 * behind after a native SL closes the position would close a same-side
 * position opened later, so the residual risk of mixing is position-level
 * anyway. Stacking within one carrier (native+native / platform+platform) is
 * unaffected — the existing "attach stacks" semantics still hold within a
 * carrier.
 *
 * The native side uses a **live exchange read** rather than the local
 * snapshot: the snapshot is maintained by sync, leaving a window between a
 * native leg being placed and the next sync round; a live read has none.
 * Orders read are then claimed by the ledger's dual keys (clientOrderId /
 * planOrderId; see bitget-plan-clientoid for the ownership basis) — only
 * reduceOnly close-side plan orders **we placed on the user's behalf** count
 * as conflicts; orders the user placed themselves in the exchange app aren't
 * blocked (we can't stop them placing more later, and semantically they
 * aren't our carrier).
 */
export async function nativeProtectionLive(
  client: ProtectionProbeClient,
  accountId: string,
  symbol: string,
  positionSide: 'long' | 'short',
  closeSide: 'buy' | 'sell',
  opts: {
    /**
     * Our plan orders that don't count as conflicts (by ledger
     * clientOrderId). Attach's same-carrier gate (audit M1) passes **the set
     * of keys this strategy itself would derive** (release #721 review):
     * batch A placed, B failed, then retried with the same strategy — A's legs
     * are on the exchange, and without excluding them the whole order is
     * rejected as `tpsl_already_active`, so the failed batch can never be
     * filled in; with them excluded, A replays via the idempotency key to get
     * the same order back and B is really placed — exactly where the two
     * semantics "attach stacks, repeated clicks don't" meet. The cross-carrier
     * half (perp-order / perp-plan calls) doesn't pass it: any native leg of
     * ours conflicts with platform legs.
     */
    ignoreClientOrderIds?: ReadonlySet<string>;
    /**
     * Exchange order ids that don't count as conflicts: position-level
     * protection orders' `orderId` (OKX oco / Bitget preset) and plan orders'
     * `planOrderId` (#957 protection set editor).
     *
     * Within one request the protection set "places platform stand-ins first,
     * then cancels native legs" (native → platform migration): the gate runs
     * before the stand-ins are placed, while those native legs are still on
     * the exchange, so without excluding them the whole request fails with
     * `carrier_conflict_native` and migration can never happen. Only the legs
     * **this plan itself cancels / migrates** are excluded (under the same
     * close lock as execution); anything outside the set is still rejected.
     *
     * Position-level protection orders are excluded **per order**: the two
     * legs of one OKX oco order share an orderId, and the caller adds it only
     * when both legs are to be canceled / migrated (if only one moves, the
     * other stays on the exchange — a real conflict).
     */
    ignoreOrderIds?: ReadonlySet<string>;
    /**
     * **Per-order** protection legs in layer ① (`PositionTpslLeg.scope ===
     * 'order'`) don't count as conflicts (#1016). Passed only by the three
     * sites that "write platform legs" (opening orders with a platform
     * template, attach on the platform carrier, new platform legs in the
     * protection set editor), and only for exchange × position mode cells
     * registered in `platformCoexistsWithOrderScoped`; the same-carrier
     * stacking side (native+native, `tpsl_already_active`) doesn't pass it —
     * that gate guards against stacking a second set by switching strategies,
     * unrelated to slices.
     */
    allowOrderScoped?: boolean;
  } = {},
): Promise<boolean> {
  const ignoreIds = opts.ignoreOrderIds;
  // ① Position-level protection legs (OKX oco/conditional algo, Bitget tpsl
  // rows): native attached protection lands here once filled, **not** in the
  // plan order ledger — checking only the ledger would miss "attached native
  // + later platform attach", the shape plan §2 names explicitly. This layer
  // does no ownership check: a position-level stop the user placed in the
  // exchange app and one we placed carry exactly the same double-close risk
  // when mixed with platform legs, so both are blocked (the error copy tells
  // the user to cancel the exchange-side protection first).
  // The only exception is the per-order kind under allowOrderScoped (#1016):
  // it manages only a fixed size, and it and platform legs each manage their
  // own slice — at execution a platform leg checks the position live under
  // the lock, clamps to "in position − in-flight reduce-only usage" and places
  // reduceOnly (engine `placeClose`, perp profile), so it never over-closes;
  // the same reasoning as the half of #1012 that opened up native attached
  // orders.
  // Whole-position ones (OKX closeFraction=1) and unreadable ones (Bitget qty
  // exactly equal to the position, missing fields, old snapshots) are still
  // blocked.
  if (client.getPositionTpsl) {
    const groups = await withTimeout(
      client.getPositionTpsl('perp'),
      READ_TIMEOUT_MS,
    );
    const hit = groups.some(
      (g) =>
        g.symbol === symbol &&
        // In net mode the exchange gives no side (there's only one
        // position): absent counts as this position's
        (g.positionSide === undefined || g.positionSide === positionSide) &&
        g.legs.some(
          (l) =>
            !ignoreIds?.has(l.orderId) &&
            !(opts.allowOrderScoped && l.scope === 'order'),
        ),
    );
    if (hit) return true;
  }
  // ② Plan orders (native attach goes this way): claim the reduceOnly close
  // orders we placed, by the ledger's dual keys
  const live = await withTimeout(
    client.getOpenConditionalOrders('perp'),
    READ_TIMEOUT_MS,
  );
  const ignore = opts.ignoreClientOrderIds;
  const onSymbol = live.filter(
    (o) =>
      o.ref.symbol === symbol &&
      (o.status === 'active' || o.status === 'triggered') &&
      // Exchange read-backs carrying clientOrderId (OKX) can be excluded right
      // here; Bitget plan order read-backs don't carry clientOid (see
      // bitget-plan-clientoid), so they're excluded by the ledger's
      // clientOrderId after being claimed by planOrderId below
      !(o.clientOrderId && ignore?.has(o.clientOrderId)) &&
      !ignoreIds?.has(o.conditionalOrderId),
  );
  if (onSymbol.length === 0) return false;
  const clientIds = onSymbol.map((o) => o.clientOrderId).filter(Boolean);
  const planIds = onSymbol.map((o) => o.conditionalOrderId).filter(Boolean);
  const keys = [
    ...(clientIds.length
      ? [inArray(perpPlanOrderRequests.clientOrderId, clientIds)]
      : []),
    ...(planIds.length
      ? [inArray(perpPlanOrderRequests.planOrderId, planIds)]
      : []),
  ];
  if (keys.length === 0) return false;
  const ours = await db.query.perpPlanOrderRequests.findMany({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, accountId),
      or(...keys),
    ),
    columns: { request: true, clientOrderId: true },
  });
  return ours.some((r) => {
    if (ignore?.has(r.clientOrderId)) return false;
    const req = r.request as { reduceOnly?: boolean; side?: string } | null;
    return req?.reduceOnly === true && req?.side === closeSide;
  });
}

/**
 * Reverse check on the platform side: the local conditional orders table is
 * the authoritative read source, with no window problem
 */
export async function platformProtectionLive(
  accountId: string,
  symbol: string,
  positionSide: 'long' | 'short',
  opts: {
    /**
     * Platform legs that don't count as conflicts (conditional row ids): the
     * ones the protection set editor cancels in this request (#957). Same
     * reason as nativeProtectionLive's ignoreOrderIds — the plan places new
     * then cancels old under the same lock, the gate runs before placing new,
     * and the old legs to be canceled are still live at that moment.
     */
    ignoreConditionalIds?: ReadonlySet<string>;
  } = {},
): Promise<boolean> {
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, accountId),
      eq(conditionalOrders.marketType, 'perp'),
      eq(conditionalOrders.symbol, symbol),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
      inArray(conditionalOrders.status, LIVE_LEG_STATUSES),
      /**
       * Standalone trailing orders (no groupId) don't count as "platform-side
       * protection" (audit P-L6): plan §8.3 states that the exclusivity
       * invariant constrains **template rule sets**, and the platform attach
       * side deliberately doesn't block trailing orders; counting them here
       * would make attaching a native template to "a position with a trailing
       * stop" always 422, an asymmetry between the two directions. Template
       * legs always have a non-empty groupId (order id or batch-derived group
       * id).
       */
      isNotNull(conditionalOrders.groupId),
    ),
    columns: { id: true, spec: true },
  });
  return rows.some((r) => {
    if (opts.ignoreConditionalIds?.has(r.id)) return false;
    const spec = r.spec as { positionSide?: 'long' | 'short' } | null;
    // Default to long: same basis as the executor's position-selection
    // default (historical rows)
    return (spec?.positionSide ?? 'long') === positionSide;
  });
}

/**
 * Whether the platform carrier may coexist with exchange-side **per-order**
 * native protection (`PositionTpslLeg.scope === 'order'`) (#1016; see
 * nativeProtectionLive's allowOrderScoped). Registered cell by cell per
 * "exchange × position mode" where the scope check was measured (probe report
 * §8.4, 2026-10-16 demo trading) — all four net / hedge mode cells of OKX and
 * Bitget were tested:
 *
 * - **OKX** (net_mode and long_short_mode, cross / isolated): whole-position
 *   oco reads back `closeFraction="1"` with empty `sz`; sized orders and oco
 *   from filled attached orders read back `sz=order size` with empty
 *   `closeFraction`; in hedge mode orders on the long and short sides each
 *   carry their own `posSide`, and adding / reducing one side doesn't change
 *   the other side's orders. Docs for 51329 say closeFraction "仅适用于买卖模式"
 *   (applies only to buy/sell mode), yet it's accepted in long/short mode as
 *   well.
 * - **Bitget** (one_way_mode and hedge_mode, cross / isolated): read-backs
 *   have no tpslMode; a whole-position order's qty tracks only the
 *   **same-side** position while per-order ones stay fixed; the adapter
 *   decides scope by pairing contract + side + margin mode.
 *
 * Unknown mode (column empty, sync hasn't read it yet) is still blocked —
 * same basis as nativeAttachIsOrderScoped. Other exchanges' adapters carry no
 * scope, so registered or not they'd never pass; they're still spelled out by
 * exchange here so that if some adapter one day starts carrying scope, it
 * won't pass without anyone having measured it.
 */
export function platformCoexistsWithOrderScoped(
  exchange: ExchangeId,
  positionMode: PerpPositionMode | null | undefined,
): boolean {
  return (
    (positionMode === 'one_way' || positionMode === 'hedge') &&
    (exchange === 'okx' || exchange === 'bitget')
  );
}

export type OpeningCarrierConflict =
  | 'carrier_conflict_native'
  | 'carrier_conflict_platform'
  | 'carrier_check_unavailable';

/**
 * The four carriers of native attachments: carried at order time (`order` /
 * `plan`), and legs added by amending a resting order after the fact
 * (`order_amend`: perp-order-tpsl.ts; `plan_amend`: adding legs to plan
 * orders in perp-plan.ts). Whether attachments added via amend are the same
 * kind of order as those carried at order time had to be measured separately
 * (#1015), hence separate registration.
 */
export type NativeAttachVehicle =
  | 'order'
  | 'plan'
  | 'order_amend'
  | 'plan_amend';

/**
 * Cells measured to be "per order", registered per position mode. Exchanges /
 * carriers / modes not listed are all treated as position-level.
 * - Bitget plan orders don't parse presets (capability
 *   `conditional.attachedTpSl=false`), so there are no `plan` / `plan_amend`
 *   cells to register;
 * - Deribit perps don't use attached orders.
 */
const ORDER_SCOPED: Record<
  PerpPositionMode,
  Partial<Record<ExchangeId, ReadonlySet<NativeAttachVehicle>>>
> = {
  one_way: {
    okx: new Set(['order', 'order_amend', 'plan', 'plan_amend']),
    bitget: new Set(['order', 'order_amend']),
  },
  hedge: {
    okx: new Set(['order', 'order_amend', 'plan', 'plan_amend']),
    bitget: new Set(['order', 'order_amend']),
  },
};

/**
 * Protection orders produced by native attached orders after fill **cover
 * only this order's size**, not the whole position — if so, they and the
 * platform legs already on the position each manage their own slice, no
 * double close, and the "native vs platform" half of the opening gate can let
 * them through (#1012). Registered cell by cell per "exchange × carrier ×
 * position mode" by **measurement**; unmeasured cells are all treated as
 * position-level (probe report §8 / §9).
 * 2026-10-15 demo trading, adding 0.01 at market to an existing 0.02
 * position with single-tier tp+sl, tested in both cross / isolated:
 *
 * - **OKX regular order** (`attachAlgoOrds` on `trade/order`): produces an
 *   `oco` with `sz=0.01`, empty `closeFraction`, `reduceOnly=true` (net_mode;
 *   `scripts/probe-okx-attach-oco-scope.ts`).
 * - **Bitget regular order** (`place-order` preset takeProfit/stopLoss):
 *   produces one `tpsl` with `qty=0.01`; the whole-position tpsl already on
 *   the position is untouched (qty follows the position 0.03 → 0.04, id
 *   unchanged), and adding again yields another `qty=0.01` (one_way_mode;
 *   `scripts/probe-bitget-preset-add-on-scope.ts`). The 09-10 probe report
 *   §2's "becomes one whole-position tpsl after fill" was a misreading from
 *   opening on an empty position, where the two can't be told apart.
 *
 * 2026-10-16 demo trading follow-up for the remaining cells (#1015, likewise
 * "base position + this add-on order", tested in both cross / isolated):
 *
 * - **OKX plan order** (`order-algo ordType=trigger` with single-tier
 *   tp+sl): after trigger produces an `oco` with `sz=this order's size` and
 *   empty `closeFraction`
 *   (`scripts/probe-okx-attach-scope-remaining.ts --cells=plan`).
 * - **OKX plan order with legs added later** (placed with tp only, sl added
 *   via `amend-algos`): same after trigger (`--cells=plan_amend`).
 * - **OKX resting order with legs added later** (`amend-order` +
 *   `attachAlgoOrds`: both adding sl to a tp-only order and adding tp+sl to
 *   one with none): same after fill (`--cells=amend`).
 * - **Bitget resting order with legs added later** (`modify-order` sending
 *   only preset fields, same two shapes): after fill one `tpsl` with
 *   `qty=this order's size` (`scripts/probe-bitget-preset-amend-scope.ts`).
 * - **Deribit**: perps don't use attached orders; no such carrier.
 *
 * The two amend cells only tested **completely unfilled** orders: adding legs
 * after a partial fill (on OKX the filled part instantly becomes an oco)
 * wasn't tested, so callers must keep it out themselves
 * (perp-order-tpsl.ts only opens up for `open` orders).
 *
 * **Hedge mode** (same day, probe report §9.3): OKX was temporarily switched
 * to long_short_mode and back after testing; all four cells above, cross /
 * isolated, gave `oco sz=this order's size`, empty `closeFraction`,
 * `posSide=long`; on Bitget in hedge_mode both presets at order time and legs
 * added later gave one `tpsl qty=this order's size` (`posSide=long`), with
 * the already resting whole-position tpsl still growing with the position.
 * Both exchanges are per-order likewise, registered under `hedge`. Unknown
 * mode (`exchange_accounts.perp_position_mode` empty, sync hasn't read it
 * yet) is still blocked.
 * If an untested cell were actually position-level, the consequence isn't
 * over-closing (the clamp below catches that), but that after the native SL
 * closes the whole side, the platform legs only wrap up once `no_position`
 * soft-failure retries are exhausted, and meanwhile a new same-side position
 * the user opens gets closed by them — exactly the residual risk in the file
 * header, which shouldn't be taken on the user's behalf without measurement.
 * The mode is read from the DB rather than queried live: this gate only
 * matters on an **existing position** (with in-flight platform legs on the
 * same side), and OKX requires positions and orders to be cleared before
 * switching position mode (59000), so with a position open the column value
 * is the current mode; Bitget's switching threshold hasn't been measured, and
 * if the column lags, the error can only be "block more" (empty blocks) or
 * keeping the old mode.
 *
 * The two edges of the mixed shape once opened up are each already covered by
 * existing mechanisms (not new here):
 * - OCO reaping after a platform SL executes a whole leg (engine
 *   `reapOcoSiblings`) only touches same-group rows in the local
 *   conditional_orders; native legs aren't in that table and can't be
 *   touched.
 * - After the native SL closes its own share first, a platform leg at
 *   execution **checks the position live** under the lock, clamps to "in
 *   position − in-flight reduce-only usage" and places reduceOnly (engine
 *   `placeClose`, perp profile), so it never over-closes.
 *
 * The reverse direction (platform carrier meeting existing exchange-side
 * native protection) isn't here: that relies on the adapter's read-back
 * `PositionTpslLeg.scope` to judge per-order / whole-position order by order
 * (#1016; see platformCoexistsWithOrderScoped).
 */
export function nativeAttachIsOrderScoped(
  exchange: ExchangeId,
  vehicle: NativeAttachVehicle,
  positionMode: PerpPositionMode | null | undefined,
): boolean {
  if (!positionMode) return false;
  return ORDER_SCOPED[positionMode][exchange]?.has(vehicle) ?? false;
}

/**
 * The gate before an **opening order** (attached / plan order) lands its
 * protection (audit fix 2026-09-14).
 *
 * Scope basis same as attach: account + contract + the position side derived
 * from the opening side.
 * - Going with platform legs (staged/trailing/breakeven, Bitget plan orders):
 *   the exchange side already has position-level TP/SL or reduceOnly plan
 *   orders **we placed** → `carrier_conflict_native` (per-order
 *   position-level protection in cells registered in
 *   `platformCoexistsWithOrderScoped` doesn't count, #1016); unreadable →
 *   fail-closed `carrier_check_unavailable` (mixed carriers double-close, so
 *   better to block wrongly — same basis as attach).
 * - Going with native attachment: there are already in-flight platform legs
 *   on that side locally (including attached legs of plan orders **not yet
 *   triggered**, decision D4) → `carrier_conflict_platform`. The local table
 *   is the authoritative read source; there's no read-failure tier.
 *   Exchange × carrier × position mode cells whose attachments cover only
 *   this order's size after fill (`nativeAttachIsOrderScoped`) aren't
 *   blocked.
 *
 * Same-carrier stacking (native+native / platform+platform) isn't blocked
 * here: consistent with attach's existing semantics.
 *
 * **No lock**, deliberately unlike the attach side: attach holds the check and
 * leg creation under the same close lock because the two steps are only
 * milliseconds apart; on the opening path, leg creation happens **after** the
 * exchange accepts (attached) or inside the placeholder transaction (plan
 * orders), and holding the lock until then would make closes wait on order
 * placement — not worth it. The residual window is another carrier's attach
 * passing concurrently within the second or two between "check passed" and
 * "legs stored", the same order of magnitude as attach's own 60s visibility
 * grace; recorded honestly in plan §11.
 */
export async function openingCarrierConflict(args: {
  client: ProtectionProbeClient;
  accountId: string;
  exchange: ExchangeId;
  /**
   * Carrier of the native attachment: regular order / plan order, and legs
   * added to a plan order after the fact (`plan_amend`)
   */
  vehicle: NativeAttachVehicle;
  /**
   * The account's perp position mode (`exchange_accounts.perp_position_mode`);
   * empty = unknown, blocked as position-level
   */
  positionMode: PerpPositionMode | null | undefined;
  symbol: string;
  /**
   * Opening side (reduceOnly orders carry no template, already rejected by
   * schema; so buy = long, sell = short)
   */
  openSide: 'buy' | 'sell';
  carrier: 'native' | 'platform';
}): Promise<OpeningCarrierConflict | undefined> {
  const positionSide = args.openSide === 'buy' ? 'long' : 'short';
  const closeSide = args.openSide === 'buy' ? 'sell' : 'buy';
  if (args.carrier === 'platform') {
    try {
      if (
        await nativeProtectionLive(
          args.client,
          args.accountId,
          args.symbol,
          positionSide,
          closeSide,
          {
            allowOrderScoped: platformCoexistsWithOrderScoped(
              args.exchange,
              args.positionMode,
            ),
          },
        )
      ) {
        return 'carrier_conflict_native';
      }
    } catch (e) {
      console.warn(
        `[tpsl-carrier-gate] native check unavailable account=${args.accountId} symbol=${args.symbol}: ${e instanceof Error ? e.message : e}`,
      );
      return 'carrier_check_unavailable';
    }
    return undefined;
  }
  if (
    nativeAttachIsOrderScoped(args.exchange, args.vehicle, args.positionMode)
  ) {
    return undefined;
  }
  if (await platformProtectionLive(args.accountId, args.symbol, positionSide)) {
    return 'carrier_conflict_platform';
  }
  return undefined;
}
