import { schema } from '@hoko/db';
import type {
  ExchangeCredentials,
  PerpPositionMode,
} from '@hoko/exchange-adapters';
import {
  AuthError,
  getAdapter,
  InvalidOrderError,
  OrderGoneError,
  PermissionError,
  UnsupportedError,
} from '@hoko/exchange-adapters';
import type {
  AmendPerpOrderTpslRequest,
  AttachedTpslLegPatch,
  ExchangeId,
  PerpTpslLeg,
} from '@hoko/schemas';
import {
  alignTriggerAwayFromAnchor,
  limitOnFillSide,
  perpLegUp,
  slBeyondLiquidation,
} from '@hoko/schemas';
import { and, eq, sql } from 'drizzle-orm';
import { authFailureCode } from './auth-failure';
import { db } from './db';
import { gridDecimalString } from './decimal';
import {
  LockUnavailableError,
  tpslOrderLockKey,
  withRequiredLock,
} from './lock';
import {
  optionAdapterConfig,
  resolveOptionAccount,
  upstreamMsg,
  withTimeout,
} from './option-order';
import {
  isPerpTradeExchange,
  type PerpTradeExchange,
  perpInstrumentMeta,
  readFrozenTpslLegs,
} from './perp-order';
import {
  currentRefPrice,
  snapshotLiquidationPrice,
} from './perp-position-tpsl';
import {
  amendAckUnknown,
  amendFailureOutcome,
  attachedAmendAuditRows,
  recordPerpTpslAmendments,
} from './perp-tpsl-amendments';
import {
  nativeAttachIsOrderScoped,
  platformProtectionLive,
} from './perp-tpsl-carrier-gate';

const { orders } = schema;

const AMEND_TIMEOUT_MS = 10_000;
/**
 * Read-back verification timeout: same as the order path's
 * TPSL_VERIFY_TIMEOUT_MS; on timeout, treated as unverified
 */
const VERIFY_TIMEOUT_MS = 4_000;
/**
 * Per-order amend lock TTL: enough for one amend (10s) + one read-back (4s)
 */
const AMEND_LOCK_TTL_MS = 20_000;

type Fail = {
  ok: false;
  status: 409 | 422 | 500 | 501 | 502 | 503;
  error: string;
  /** Amend call timed out / dropped: may have taken effect (amendAckUnknown) */
  ackUnknown?: true;
};
const fail = (status: Fail['status'], error: string): Fail => ({
  ok: false,
  status,
  error,
});

export type AmendPerpOrderTpslResult = { ok: true; legs: PerpTpslLeg[] } | Fail;

/** A leg's target: aligned spec / delete / untouched / reject */
export type AttachedLegPlan =
  | { kind: 'set'; leg: PerpTpslLeg; price?: string }
  | { kind: 'remove' }
  /**
   * Only clears the local `registered:false` phantom leg, **without hitting
   * the exchange** (see planAttachedLeg)
   */
  | { kind: 'remove_local' }
  | { kind: 'keep' }
  | { kind: 'reject'; error: string };

/**
 * The change plan for one attached leg (pure function, the conversion core
 * of `amendPerpOrderTpsl`).
 *
 * It's extracted as a pure function so the checks below can be pinned by unit
 * tests — they're all of the "no error, just quietly places the wrong order"
 * kind (see perp-order-tpsl.test.ts):
 * - **Check direction on the raw value first, then align**:
 *   `alignTriggerAwayFromAnchor` "pushes" a price on the wrong side of the
 *   anchor one tick beyond it, so doing it the other way round launders a
 *   wrong-direction input into a valid value;
 * - Identical to the local frozen leg = `keep` (Bitget re-sending the same
 *   preset hits 25571, and it's pointless on OKX too);
 * - But a leg with `registered === false` **doesn't count as existing**: it
 *   means "main order accepted, this leg not registered" — protection is
 *   missing. Resubmitting the original values is the user's most natural
 *   remedy, and blocking it as keep would leave them stuck on "确定"
 *   (Confirm) staying grayed out forever (4c review #4);
 * - Deleting a `registered === false` leg = `remove_local`: the exchange
 *   has no such leg at all; sending `0` to OKX without an attachAlgoId is
 *   treated as a parameter error and the whole amend is rejected, so the
 *   local phantom leg could never be cleared — and clearing it is exactly
 *   the remedy #4 leaves the user. So only clear locally, don't hit the
 *   exchange (second review round #2);
 * - Deleting a leg that doesn't exist locally = `keep` (same as above; OKX
 *   would treat it as a parameter error).
 */
export function planAttachedLeg(args: {
  leg: 'takeProfit' | 'stopLoss';
  patch: AttachedTpslLegPatch | undefined;
  /** Local frozen leg (the protection this order declares right now) */
  current: PerpTpslLeg[];
  /** Main order side (buy = open long) */
  side: 'buy' | 'sell';
  /** Anchor: the main order's price */
  anchor: number;
  /**
   * Contract minimum price increment; 0 = unavailable, the adapter rounds to
   * the contract grid
   */
  tick: number;
}): AttachedLegPlan {
  const { leg, patch, current, side, anchor, tick } = args;
  if (!patch) return { kind: 'keep' };
  if ('remove' in patch) {
    // Deletion looks at **whether the leg exists locally**: not local at all →
    // keep; local but not registered on the exchange (registered:false) →
    // clear locally only; present on both → really delete
    const local = current.find((l) => l.leg === leg);
    if (!local) return { kind: 'keep' };
    return local.registered === false
      ? { kind: 'remove_local' }
      : { kind: 'remove' };
  }
  /**
   * Does the exchange **really** have this leg (registered:false = not
   * registered; treated as absent in comparisons)
   */
  const cur = current.find((l) => l.leg === leg && l.registered !== false);
  const up = perpLegUp(leg, side);
  const invalid =
    leg === 'takeProfit'
      ? 'tp_trigger_side_invalid'
      : 'sl_trigger_side_invalid';
  // Check direction on the raw value first (order must not be reversed; see
  // above)
  const rawPx = Number(patch.triggerPrice);
  if (up ? rawPx <= anchor : rawPx >= anchor) {
    return { kind: 'reject', error: invalid };
  }
  const aligned = alignTriggerAwayFromAnchor(rawPx, anchor, up, tick);
  if (aligned === undefined) return { kind: 'reject', error: invalid };
  /**
   * Pin back to the tick grid's decimal places (the basis and both iron rules
   * are in the comment on gridDecimalString: 12-digit fixed point prints
   * 61422.800000000003; when the tick is unavailable not a single digit may be
   * truncated, otherwise a 0.18 stop-loss becomes `0` — both exchanges'
   * dialect for "delete this leg"). The fallback precision here is 8 rather
   * than the default PRICE_DP: attached legs are USDT-margined perp prices,
   * and 8 digits is plenty.
   */
  const snapPx = (n: number): string => gridDecimalString(n, tick, 8);
  const triggerPrice = snapPx(aligned);
  /**
   * The order price must also land on the tick grid before being frozen (4c
   * review #8). Trigger prices have a directional constraint, order prices
   * don't, so nearest rounding is enough (same as perp-tpsl's alignNearest).
   * Without alignment the next comparison breaks: the frozen value is the
   * user's raw one while the exchange stores its own aligned value, so the
   * user resubmitting the aligned value is judged "changed" and wastes an
   * exchange call (Bitget hits 25571).
   */
  const rawOrderPx =
    patch.execution === 'limit' && patch.price
      ? Number(patch.price)
      : undefined;
  /**
   * The order price has no "current price" side, but it does have one
   * relative to its own trigger (`limitOnFillSide`, #2041): this is where a
   * TP moved from 39.33 to 37.65 kept its 39.33 sell limit — a take-profit
   * that waits for a price it already turned away from. Judged on the raw
   * pair, like the direction check above
   */
  if (
    rawOrderPx !== undefined &&
    !limitOnFillSide(side === 'buy' ? 'long' : 'short', rawPx, rawOrderPx)
  ) {
    return { kind: 'reject', error: 'limit_price_beyond_trigger' };
  }
  const nextOrderPrice =
    rawOrderPx === undefined
      ? undefined
      : snapPx(tick > 0 ? Math.round(rawOrderPx / tick) * tick : rawOrderPx);
  if (
    cur &&
    Number(cur.triggerPrice) === Number(triggerPrice) &&
    cur.source === patch.source &&
    (cur.orderPrice === undefined) === (nextOrderPrice === undefined) &&
    (nextOrderPrice === undefined ||
      Number(cur.orderPrice) === Number(nextOrderPrice))
  ) {
    return { kind: 'keep' };
  }
  return {
    kind: 'set',
    leg: {
      leg,
      triggerPrice,
      source: patch.source,
      carrier: 'native',
      ...(nextOrderPrice !== undefined ? { orderPrice: nextOrderPrice } : {}),
    },
    ...(nextOrderPrice !== undefined ? { price: nextOrderPrice } : {}),
  };
}

/**
 * Whether a native leg added to a resting order after the fact covers only
 * this order's size once filled (#1015) — if so, it is not mutually
 * exclusive with same-side platform legs and `amendPerpOrderTpsl`'s carrier
 * gate doesn't block it. The registry and the measurement sources are in
 * `nativeAttachIsOrderScoped` (carrier `order_amend`).
 *
 * Holds only for **completely unfilled** (`open`) orders: #1015 only tested
 * adding legs while unfilled, followed by a full fill. Adding legs after a
 * partial fill was never tested — on OKX the filled part instantly becomes a
 * position-level oco, and how an added leg combines with it was never read
 * back, so it's still blocked. `orderStatus` is synced locally, so the window
 * where the exchange just partially filled while local still says `open`
 * slips through; the worst case of slipping through is merely "position-level
 * attached + platform legs", and platform legs clamp against a live position
 * read at execution and place reduceOnly, so they never over-close (same as
 * the note on `nativeAttachIsOrderScoped`).
 */
export function amendedAttachIsOrderScoped(args: {
  exchange: ExchangeId;
  positionMode: PerpPositionMode | null | undefined;
  orderStatus: string;
}): boolean {
  return (
    args.orderStatus === 'open' &&
    nativeAttachIsOrderScoped(args.exchange, 'order_amend', args.positionMode)
  );
}

/**
 * Amends the TP/SL declared with a **resting order** (add / amend / delete).
 *
 * ## Why "amend the main order" and nothing else
 * Before the main order fills, attached protection isn't a standalone algo
 * order on the exchange: OKX's attachAlgoOrds and Bitget's preset tp/sl are
 * both **properties of the main order**. There are only two ways to change it
 * — amend the main order (`amend-order` / `modify-order`), or cancel and
 * re-place. The latter loses queue priority, and attached legs are discarded
 * together with a canceled parent (stated explicitly in the OKX docs), so
 * protection would silently vanish; hence only the former is used, and an
 * adapter without that capability honestly rejects
 * (`amend_attached_not_supported`), never downgrades.
 *
 * ## Validation basis
 * - Trigger prices are aligned directionally with the **main order price** as
 *   anchor (TP farther toward profit, SL farther toward loss; perpLegUp /
 *   alignTriggerAwayFromAnchor share their source with order conversion);
 *   landing on the wrong side of the anchor is rejected
 *   (`tp_trigger_side_invalid` / `sl_trigger_side_invalid`) — such protection
 *   would trigger the moment the order fills;
 * - Orders on the platform carrier (engine conditional orders) don't come
 *   here: those legs are conditional_orders rows handled by the conditional
 *   order amend path (`tpsl_carrier_platform`);
 * - Reduce-only orders may not carry protection (same basis as placing:
 *   `tpsl_reduce_only_unsupported`).
 *
 * ## Serialization (4c review #3)
 * The whole "read frozen legs → call adapter → recompute leg set → write
 * back" sequence holds the order-level TP/SL orchestration lock
 * (`lock:tpsl-order:{localOrderId}`, the same one used by option attach /
 * rebind). Both exchanges have **incremental** semantics (only named legs are
 * touched), while the local write-back **overwrites the whole group**:
 * concurrent "amend tp" and "delete sl" each read the same old snapshot, and
 * the later write erases the earlier result; `raw.tpsl` is a frozen value
 * that no path syncs back from the exchange — once forked it stays forked and
 * the panel lies from then on. Failing to take the lock returns 409
 * (`amend_in_progress`).
 *
 * **Only the order lock, no close lock on top**: the `lock:close →
 * lock:tpsl-order` lock order constrains operations that "change the leg set
 * of some (account, contract)" — that rule guards against "creating legs for
 * a position that's vanishing while a close is in flight". What's changed
 * here is **the main order's own property**; the legs don't exist at all
 * before the main order fills, unrelated to positions and closes. Since the
 * close lock is never taken first, the locks can never stack in reverse
 * order, so no deadlock. Orchestration is always fail-closed (Redis
 * unavailable returns 503; never fail-open and run unguarded).
 *
 * ## Write-back
 * Once the exchange accepts, the frozen legs in `orders.raw.tpsl` are
 * recomputed on the spot (the panel's "当前委托" (Open orders) reads them),
 * then `getAttachedTpslState` reads back to verify the three-state
 * `registered` — if it can't be read, leave it absent; the same three
 * invariants as the order path's verifyAttachedTpsl (no re-judging / no
 * rollback / absent ≠ false).
 */
export async function amendPerpOrderTpsl(
  userId: string,
  req: AmendPerpOrderTpslRequest,
  opts: {
    /**
     * The caller already holds `tpslOrderLockKey(row.id)` (the in-flight
     * protection set, #1666, runs its native branch through here under its
     * own hold of the same lock; the lock isn't reentrant, so taking it again
     * would 409 against itself)
     */
    lockHeld?: boolean;
  } = {},
): Promise<AmendPerpOrderTpslResult> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  // Keep a separate copy of the narrowed exchange: property narrowing doesn't
  // hold inside closures (the lock-holding callback below)
  const exchange: PerpTradeExchange = req.exchange;
  const caps = getAdapter(exchange).capabilities;
  if (!caps.orders.amendAttachedTpSl) {
    return fail(501, 'amend_attached_not_supported');
  }
  const resolved = await resolveOptionAccount(
    userId,
    req.exchange,
    req.accountId,
  );
  // Pass the status through, don't flatten everything to 422: undecryptable
  // ciphertext is a **server** problem (master key rotation/mismatch), and
  // reporting it as 4xx would make such incidents vanish entirely from
  // monitoring that filters on 5xx
  if ('ok' in resolved) return fail(resolved.status, resolved.error);
  const account = resolved.row;

  // — Local row: only orders placed through this platform have frozen legs to
  // amend (orders from other clients don't show in "当前委托" (Open orders)) —
  const row = await db.query.orders.findFirst({
    where: and(
      eq(orders.userId, userId),
      eq(orders.exchangeAccountId, account.id),
      eq(orders.exchange, req.exchange),
      eq(orders.marketType, 'perp'),
      eq(orders.exchangeOrderId, req.orderId),
    ),
  });
  if (!row) return fail(422, 'order_not_found');
  /**
   * The contract must match the local row (second review round #5): tick and
   * the adapter's contract metadata are both looked up by `req.symbol`, and
   * Bitget modify-order deliberately doesn't send symbol — a wrong contract
   * isn't caught by the exchange; the trigger price just gets rounded to
   * another contract's grid and silently sent.
   */
  if (row.symbol !== req.symbol) return fail(422, 'order_not_found');
  if (row.status !== 'open' && row.status !== 'partiallyFilled') {
    return fail(422, 'order_gone');
  }
  if (row.reduceOnly) return fail(422, 'tpsl_reduce_only_unsupported');
  const raw = (row.raw ?? {}) as { tpslCarrier?: string };
  if (raw.tpslCarrier === 'platform') {
    return fail(422, 'tpsl_carrier_platform');
  }
  /**
   * Carrier exclusivity gate (Issue #500): `openingCarrierConflict` used to
   * run only when **placing with a template**, and this "add a native leg to
   * a resting order after the fact" path bypassed it — on a position that
   * already had platform staged TP + SL on the same contract and side, place
   * another add-to-position order without a template (legal), add a native SL
   * to it in the order dialog before it fills, and after the fill OKX turns
   * it into a position-level oco / Bitget into a position-level preset, mixed
   * with platform legs — exactly the double-close shape carrier exclusivity
   * prevents.
   * (#1012 measured: attachments carried **at order time** on both exchanges
   * apply to the order's size after fill, so the opening gate is already open
   * for regular orders; #1015 measured: in net mode, attachments added via
   * this "amend after the fact" path likewise cover only this order's size
   * after fill on both exchanges, registered as `order_amend`.)
   * Only **new** legs are gated (not in the local frozen legs, or phantom
   * legs with registered:false): only amending existing legs' prices adds no
   * carrier. reduceOnly orders are already rejected above, so openSide =
   * row.side.
   */
  const frozen = readFrozenTpslLegs(row.raw) ?? [];
  const addsLeg = (['takeProfit', 'stopLoss'] as const).some((leg) => {
    const patch = req[leg];
    if (!patch || 'remove' in patch) return false;
    return !frozen.some((l) => l.leg === leg && l.registered !== false);
  });
  if (
    addsLeg &&
    !amendedAttachIsOrderScoped({
      exchange: req.exchange,
      positionMode: account.perpPositionMode,
      orderStatus: row.status,
    })
  ) {
    const conflict = await platformProtectionLive(
      account.id,
      req.symbol,
      row.side === 'buy' ? 'long' : 'short',
    );
    if (conflict) return fail(422, 'carrier_conflict_platform');
  }
  const anchor = Number(row.price);
  if (!(anchor > 0)) return fail(422, 'tpsl_anchor_unavailable');

  for (const leg of [req.takeProfit, req.stopLoss]) {
    if (leg && !('remove' in leg)) {
      if (!caps.conditional.triggerPriceSources.includes(leg.source)) {
        return fail(422, 'trigger_source_not_supported');
      }
    }
  }

  let tick = 0;
  try {
    tick = (
      await perpInstrumentMeta(req.exchange, req.symbol, account.simulated)
    ).tickSize;
  } catch {
    // A missing tick only affects local alignment; the adapter still rounds
    // to the contract grid
  }

  /**
   * The lock covers the whole "read current → call exchange → recompute →
   * write back". **The read must be inside the lock**: a snapshot read
   * outside it may no longer match the DB state at write-back, and the lock
   * would be pointless.
   */
  const run = () =>
    amendLocked({
      userId,
      req: { ...req, exchange },
      row,
      credentials: resolved.credentials,
      anchor,
      tick,
      simulated: account.simulated,
    });
  if (opts.lockHeld) return run();
  let outcome:
    | { acquired: true; value: AmendPerpOrderTpslResult }
    | { acquired: false };
  try {
    outcome = await withRequiredLock(
      tpslOrderLockKey(row.id),
      AMEND_LOCK_TTL_MS,
      run,
    );
  } catch (e) {
    if (e instanceof LockUnavailableError) return fail(503, 'lock_unavailable');
    throw e;
  }
  if (!outcome.acquired) return fail(409, 'amend_in_progress');
  return outcome.value;
}

/**
 * Lock-holding section: read frozen legs → call adapter → recompute leg set →
 * write back (see amendPerpOrderTpsl's description)
 */
async function amendLocked(args: {
  userId: string;
  /**
   * Request already past isPerpTradeExchange (narrowed exchange, adapter
   * directly available)
   */
  req: AmendPerpOrderTpslRequest & { exchange: PerpTradeExchange };
  row: typeof orders.$inferSelect;
  credentials: ExchangeCredentials;
  anchor: number;
  tick: number;
  /**
   * Account environment (for fetching the current price; current price /
   * liquidation-line checks on partially filled orders)
   */
  simulated: boolean;
}): Promise<AmendPerpOrderTpslResult> {
  const { userId, req, row, anchor, tick } = args;
  // Re-read inside the lock: the previous holder may have just written
  // raw.tpsl while we waited
  const fresh = await db.query.orders.findFirst({
    where: eq(orders.id, row.id),
  });
  if (!fresh) return fail(422, 'order_not_found');
  if (fresh.status !== 'open' && fresh.status !== 'partiallyFilled') {
    return fail(422, 'order_gone');
  }
  const current = readFrozenTpslLegs(fresh.raw) ?? [];
  const side = fresh.side;

  const plan = (leg: 'takeProfit' | 'stopLoss') =>
    planAttachedLeg({
      leg,
      patch: leg === 'takeProfit' ? req.takeProfit : req.stopLoss,
      current,
      side,
      anchor,
      tick,
    });
  const tpPlan = plan('takeProfit');
  if (tpPlan.kind === 'reject') return fail(422, tpPlan.error);
  const slPlan = plan('stopLoss');
  if (slPlan.kind === 'reject') return fail(422, slPlan.error);
  if (tpPlan.kind === 'keep' && slPlan.kind === 'keep') {
    return fail(422, 'no_changes');
  }
  /**
   * **Partially filled** orders are checked once more against the current
   * price and the liquidation line (review item 7): planAttachedLeg only
   * checks direction against anchor = order price, which suffices for
   * completely unfilled orders; but the filled part is already a position
   * (OKX immediately turns the filled part of attached legs into a
   * position-level oco), and moving the SL beyond the liquidation line or to
   * the other side of the current price would be accepted (or trigger
   * immediately) by the exchange. Same basis as amendPerpPositionTpsl: an
   * unavailable current / liquidation price doesn't block (a broken market
   * data read shouldn't close the price-amend entry along with it).
   */
  if (fresh.status === 'partiallyFilled') {
    const positionSide =
      side === 'buy' ? ('long' as const) : ('short' as const);
    const liquidationPrice = await snapshotLiquidationPrice(
      fresh.exchangeAccountId,
      req.symbol,
      positionSide,
    );
    for (const [leg, p] of [
      ['takeProfit', tpPlan],
      ['stopLoss', slPlan],
    ] as const) {
      if (p.kind !== 'set') continue;
      const price = Number(p.leg.triggerPrice);
      const refNow = await currentRefPrice(
        req.exchange,
        req.symbol,
        args.simulated,
        p.leg.source,
      );
      const up = perpLegUp(leg, side);
      if (refNow !== undefined && (up ? price <= refNow : price >= refNow)) {
        return fail(
          422,
          leg === 'takeProfit'
            ? 'tp_trigger_side_invalid'
            : 'sl_trigger_side_invalid',
        );
      }
      if (
        leg === 'stopLoss' &&
        slBeyondLiquidation({
          triggerPrice: price,
          liquidationPrice,
          side: positionSide,
        })
      ) {
        return fail(422, 'sl_beyond_liquidation');
      }
    }
  }

  /**
   * What's handed to the exchange: neither `keep` nor `remove_local` is
   * named (incremental semantics, untouched)
   */
  const toAdapter = (p: AttachedLegPlan) =>
    p.kind === 'remove'
      ? ('remove' as const)
      : p.kind === 'set'
        ? {
            triggerPrice: p.leg.triggerPrice,
            source: p.leg.source,
            execution: p.price ? ('limit' as const) : ('market' as const),
            ...(p.price ? { price: p.price } : {}),
          }
        : undefined;
  const tpReq = toAdapter(tpPlan);
  const slReq = toAdapter(slPlan);
  /**
   * Only remove_local means nothing to do on the exchange side: no
   * connection, no request
   */
  const exchangeTouched = tpReq !== undefined || slReq !== undefined;

  const ref = {
    exchange: req.exchange,
    marketType: 'perp' as const,
    symbol: req.symbol,
  };
  const client = getAdapter(req.exchange).createPrivateClient(
    args.credentials,
    optionAdapterConfig(req.exchange),
  );
  /**
   * Amend audit (#390): `raw.tpsl` is overwritten below as a whole group with
   * the latest version, so the history of changes lives only here. Only legs
   * named to the exchange (set / remove) are recorded.
   */
  const auditRows = (outcome: 'accepted' | 'ack_unknown') =>
    attachedAmendAuditRows({
      userId,
      order: fresh,
      exchangeOrderId: req.orderId,
      changes: (
        [
          ['takeProfit', tpPlan],
          ['stopLoss', slPlan],
        ] as const
      ).flatMap(([leg, p]) =>
        p.kind === 'set' || p.kind === 'remove'
          ? [
              {
                leg,
                before: current.find((l) => l.leg === leg),
                after: p.kind === 'set' ? p.leg : undefined,
              },
            ]
          : [],
      ),
      outcome,
    });
  try {
    if (exchangeTouched) {
      try {
        await withTimeout(
          client.amendAttachedTpsl?.({
            ref,
            orderId: req.orderId,
            side,
            ...(tpReq !== undefined ? { takeProfit: tpReq } : {}),
            ...(slReq !== undefined ? { stopLoss: slReq } : {}),
          }) ??
            // UnsupportedError rather than a bare Error: nothing went out, so
            // it shouldn't be recorded as an "outcome unknown" ack_unknown
            // (amendFailureOutcome skips it)
            Promise.reject(
              new UnsupportedError(
                req.exchange,
                'amendAttachedTpsl',
                'amendAttachedTpsl unavailable',
              ),
            ),
          AMEND_TIMEOUT_MS,
        );
      } catch (e) {
        // Record outcome-unknown ones too (same basis as position-level amend;
        // see amendFailureOutcome)
        const outcome = amendFailureOutcome(e);
        if (outcome) await recordPerpTpslAmendments(auditRows(outcome));
        throw e;
      }
      await recordPerpTpslAmendments(auditRows('accepted'));
    }

    // — Recompute frozen legs: the exchange has accepted, so the local row
    // follows on the spot (the panel reads the local snapshot) —
    let legs: PerpTpslLeg[] = [];
    for (const leg of ['takeProfit', 'stopLoss'] as const) {
      const p = leg === 'takeProfit' ? tpPlan : slPlan;
      if (p.kind === 'remove' || p.kind === 'remove_local') continue;
      if (p.kind === 'set') legs.push(p.leg);
      else {
        const kept = current.find((l) => l.leg === leg);
        if (kept) legs.push(kept);
      }
    }
    // Read-back verification (the three invariants are in perp-order.ts
    // verifyAttachedTpsl); no read-back when the exchange wasn't hit — the
    // remaining legs' registered states have no reason to change
    if (exchangeTouched && legs.length && client.getAttachedTpslState) {
      try {
        const state = await withTimeout(
          client.getAttachedTpslState(ref, req.orderId),
          VERIFY_TIMEOUT_MS,
        );
        legs = legs.map((l) =>
          state[l.leg] === undefined ? l : { ...l, registered: state[l.leg] },
        );
        const missing = legs.filter((l) => l.registered === false);
        if (missing.length) {
          console.error(
            `[perp-order-tpsl] exchange did not register attached tpsl order=${row.id} legs=${missing
              .map((l) => l.leg)
              .join(',')}`,
          );
        }
      } catch (e) {
        console.warn(
          `[perp-order-tpsl] tpsl verify failed order=${row.id}: ${
            e instanceof Error ? e.message : e
          }`,
        );
      }
    }
    await db
      .update(orders)
      .set({
        // Add, never overwrite (same as the order path): raw is frozen
        // incrementally
        raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify({
          tpsl: legs.length ? legs : null,
          // Write-only, kept as an audit trail: when something goes wrong the
          // DB must distinguish "legs frozen at order time" from "legs amended
          // afterwards"; frozen values carry no timestamp
          tpslAmendedAt: Date.now(),
        })}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, row.id))
      .catch((e) => {
        console.warn(
          `[perp-order-tpsl] local sync failed order=${row.id}: ${e instanceof Error ? e.message : e}`,
        );
      });
    console.log(
      `[audit] perp order tpsl amended user=${userId} exchange=${req.exchange} exOrdId=${req.orderId} tp=${
        tpPlan.kind === 'set' ? tpPlan.leg.triggerPrice : tpPlan.kind
      } sl=${slPlan.kind === 'set' ? slPlan.leg.triggerPrice : slPlan.kind}`,
    );
    return { ok: true, legs };
  } catch (e) {
    if (e instanceof OrderGoneError) return fail(422, 'order_gone');
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    // Only the amend call throws in this try (the read-back and the row write
    // swallow their own errors), so a timeout here is "maybe already amended"
    return { ...fail(502, upstreamMsg(e)), ...amendAckUnknown(e) };
  } finally {
    await client.close().catch(() => {});
  }
}
