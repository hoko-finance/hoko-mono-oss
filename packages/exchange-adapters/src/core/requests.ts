import type { Decimal, ExchangeId, InstrumentRef } from '@hoko/schemas';
import type { NativeTriggerPriceSource } from './capabilities';
import { InvalidOrderError } from './errors';

/**
 * Order request. quantity is always in base-asset units (number of BTC); the
 * adapter converts to/from "contracts" internally, throwing
 * InvalidOrderError('QTY_NOT_REPRESENTABLE') when not evenly divisible.
 * clientOrderId is a pure business ID; the Broker prefix is injected by the
 * adapter and stripped back out in reports.
 */
export interface PlaceOrderRequest {
  ref: InstrumentRef;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  quantity: Decimal;
  price?: Decimal; // Required for limit
  timeInForce?: 'gtc' | 'ioc' | 'fok' | 'postOnly'; // Default gtc
  reduceOnly?: boolean;
  positionSide?: 'long' | 'short'; // Required in hedge mode
  /**
   * cash = OKX non-margin mode (option buyer / closing long in spot and
   * futures modes); options only
   */
  marginMode?: 'cross' | 'isolated' | 'cash';
  clientOrderId: string; // Required; platform-generated idempotency key
  /**
   * Rounding direction when snapping the order price to the tick grid (audit
   * R4-11). Default `nearest`.
   *
   * Round-to-nearest can push the order price **past the bound** the user
   * gave: a buy may be pushed up half a tick (fill above the user's cap), a
   * sell pushed down (below the floor). Half a tick is usually small, but
   * "never cross the price the user wrote" is the whole point of a limit
   * order — and on coarse-tick instruments it isn't small.
   *
   * Decided by **the caller, according to the price's origin**; the adapter
   * doesn't guess:
   * - user-entered limit price → buy `down` / sell `up` (conservative, never
   *   crosses);
   * - counterparty / book-crossing prices the platform picks itself
   *   (marketable limit, IOC close) → keep `nearest`; those prices are meant
   *   to "get filled", and pushing them conservative would leave them
   *   resting unfilled.
   * Trigger prices don't use this field; they have their own directional
   * snapping (see roundTriggerToStep).
   */
  priceRounding?: 'nearest' | 'down' | 'up';
  attached?: {
    // capability: orders.attachedTpSl
    takeProfit?: AttachedTpSl;
    stopLoss?: AttachedTpSl;
  };
}

export interface AttachedTpSl {
  triggerPrice: Decimal;
  source: NativeTriggerPriceSource;
  execution: 'market' | 'limit';
  /** Required when `execution: 'limit'` (see attachedLimitPrice) */
  price?: Decimal;
}

/**
 * Order price of an attached leg with limit execution; if missing,
 * **reject** — never fall back to the trigger price (Issue #390).
 *
 * Both exchanges' attached-leg builders used to read `price ?? triggerPrice`:
 * a limit leg that lost its order price was silently placed at the trigger
 * price. Every upstream path supplies a price (perp-tpsl / tpsl-attach /
 * resting-order amend / plan-order attached amend), so this fallback was
 * never a feature; it only made "the price got lost in some layer" and "the
 * user really wanted the trigger price" look identical on the exchange —
 * indistinguishable at reconciliation after triggering. A missing price is
 * an upstream bug; blowing up before the request goes out is cheaper than
 * placing an exit price the user never saw.
 *
 * Position-level amends (amendPositionTpsl) on both exchanges have long used
 * this basis (switching to limit without a price is rejected locally); this
 * brings placement / resting-order amend / plan-order attached in line.
 */
export function attachedLimitPrice(
  exchange: ExchangeId,
  leg: 'tp' | 'sl',
  spec: AttachedTpSl,
): Decimal {
  if (spec.price === undefined || !(Number(spec.price) > 0)) {
    throw new InvalidOrderError(
      exchange,
      'UNKNOWN',
      `attached ${leg}: limit execution requires a positive price`,
    );
  }
  return spec.price;
}

/**
 * Amend the attached TP/SL of a **resting order** (capability:
 * `orders.amendAttachedTpSl`).
 *
 * Before the main order fills, protection declared with it is not a separate
 * algo order on the exchange side, and can only be added/changed/removed by
 * amending the main order: OKX `amend-order`'s `attachAlgoOrds` (changing an
 * existing one needs attachAlgoId, which the adapter reads from the order
 * itself), Bitget `modify-order`'s `takeProfit`/`stopLoss` group (tested on
 * both exchanges' demo trading 2026-09-09/10: sending only the protection
 * fields suffices, no price change needed alongside).
 *
 * Each leg has three states: a spec = set it to this (change if present, add
 * if not); `'remove'` = delete; omitted = leave alone. Both exchanges are
 * natively incremental; the adapter sends only the named legs.
 */
export interface AmendAttachedTpslRequest {
  ref: InstrumentRef;
  orderId: string;
  /**
   * Main order side (needed for directional trigger rounding: TP on the
   * profit side, SL on the loss side)
   */
  side: 'buy' | 'sell';
  reduceOnly?: boolean;
  positionSide?: 'long' | 'short';
  takeProfit?: AttachedTpSl | 'remove';
  stopLoss?: AttachedTpSl | 'remove';
}

/**
 * Is this attached-leg amend **removal only** (each leg either not named or
 * named for removal)?
 *
 * Both exchanges' adapters need this check, for the same reason: when what
 * is to be removed doesn't exist on the exchange, the codes differ (OKX
 * returns the generic param error 51000 without attachAlgoId, and 51527 when
 * the id exists but the leg is gone; Bitget returns 25571 "no change"), but
 * **the terminal state is the same** — the leg isn't there. Treating
 * removal-only as success is what lets the caller clear the local phantom
 * leg that "shows on the panel but doesn't exist on the exchange"; reporting
 * it as a fault makes the user retry forever while the phantom leg stays.
 *
 * If any leg in the request is a **set** (add / reprice), it must never be
 * treated as success: that leg didn't take effect.
 */
export function isRemovalOnlyAttachedTpsl(
  req: Pick<AmendAttachedTpslRequest, 'takeProfit' | 'stopLoss'>,
): boolean {
  return (
    (req.takeProfit === undefined || req.takeProfit === 'remove') &&
    (req.stopLoss === undefined || req.stopLoss === 'remove')
  );
}

export interface AmendOrderRequest {
  ref: InstrumentRef;
  orderId?: string;
  clientOrderId?: string;
  newPrice?: Decimal;
  newQuantity?: Decimal;
  /**
   * Rounding direction of the new order price; same semantics as
   * PlaceOrderRequest.priceRounding
   */
  priceRounding?: 'nearest' | 'down' | 'up';
}

export interface PlaceConditionalOrderRequest {
  ref: InstrumentRef;
  side: 'buy' | 'sell';
  quantity: Decimal;
  trigger: {
    source: NativeTriggerPriceSource;
    price: Decimal;
    /**
     * Trigger direction. Note that neither OKX's nor Bitget's native trigger
     * orders **accept a direction parameter** — the exchange infers it from
     * "the trigger price's position relative to the current price at
     * placement"; this field only expresses the caller's intent (used by
     * engine's platform-side conditional orders), and native implementations
     * may ignore it.
     */
    direction: 'risesTo' | 'fallsTo';
  };
  execution: { type: 'market' | 'limit'; price?: Decimal };
  trailingOffset?: Decimal; // Trailing stop; capability-gated
  reduceOnly?: boolean;
  /**
   * Required for perps (OKX tdMode / Bitget marginMode); options use each
   * exchange's default
   */
  marginMode?: 'cross' | 'isolated' | 'cash';
  /**
   * Position side in hedge mode; when omitted, the adapter derives it from
   * position mode and open/close direction
   */
  positionSide?: 'long' | 'short';
  /**
   * TP/SL placed with the child order once triggered and filled
   * (capability: conditional.attachedTpSl)
   */
  attached?: {
    takeProfit?: AttachedTpSl;
    stopLoss?: AttachedTpSl;
  };
  clientOrderId: string;
}

/**
 * Amend a resting **plan order** (trigger type).
 *
 * The difference from cancel-and-replace isn't saving a request; it's that
 * **there is no unprotected window in between**: some of these orders are a
 * position's stop-loss, and in the few hundred ms between cancel and
 * re-place the position is unprotected. Both exchanges have native amend
 * (OKX amend-algos / Bitget modify-strategy-order), so use it.
 */
export interface AmendConditionalOrderRequest {
  ref: InstrumentRef;
  conditionalOrderId: string;
  /** New trigger price; omitted = unchanged */
  newTriggerPrice?: Decimal;
  /**
   * New "order price after trigger" (meaningful only for limit execution);
   * omitted = unchanged
   */
  newPrice?: Decimal;
  /** New quantity (in base); omitted = unchanged */
  newQuantity?: Decimal;
  /**
   * The order's **current** quantity (in base).
   *
   * Not optional: Bitget's modify-strategy-order requires `qty`, echoed back
   * unchanged even when the quantity isn't changing — the caller supplies it
   * from the local snapshot, and the adapter doesn't fetch the order just for
   * one amend. OKX only sends newSz when `newQuantity` is set (sending a
   * self-computed "current value" would silently change the quantity through
   * contract rounding).
   */
  quantity: Decimal;
  /**
   * The order's **current** post-trigger execution type (not "change to";
   * that's `newExecution`): Bitget's modify relies on it to decide whether to
   * include the order price, OKX uses it to judge whether `newPrice` means
   * anything.
   */
  execution: 'market' | 'limit';
  /**
   * **Change** the execution type to this; omitted = unchanged.
   *
   * A different thing from `execution`, don't mix them up: that one is the
   * current state (basis for echoing unchanged fields), this one is the
   * target. The two exchanges express it differently too: OKX via the order
   * price `newOrdPx` (`-1` = market order; see the `amend-algos` plan-order
   * parameter table), Bitget has a separate `triggerOrderType`, and its docs
   * note `triggerOrderPrice` can only be changed when
   * `triggerOrderType=limit`.
   *
   * With `newExecution: 'limit'` on an order that is currently market,
   * `newPrice` is required — a market order has no order price to inherit.
   */
  newExecution?: 'market' | 'limit';
  /**
   * Change the plan order's own trigger price type (OKX `newTriggerPxType` /
   * Bitget `triggerBy`); omitted = unchanged
   */
  newTriggerSource?: NativeTriggerPriceSource;
  /**
   * Trigger direction. Directional rounding when snapping the trigger price
   * to the tick grid (rising breakout rounds up, falling rounds down), same
   * basis as the placement side's roundTriggerToStep — round-to-nearest
   * could push the trigger price to the other side of the user's intent.
   */
  triggerDirection?: 'risesTo' | 'fallsTo';
}

/**
 * Amend the attached TP/SL of a resting **plan order** (capability:
 * `conditional.amendAttachedTpSl`).
 *
 * Separate from `AmendAttachedTpslRequest`: that one amends the attached
 * protection of a **regular resting order** (OKX `amend-order`), this one a
 * **plan order**'s (OKX `amend-algos`'s `attachAlgoOrds`). Two endpoints, two
 * field sets, and different parent order types.
 *
 * Separate from `AmendConditionalOrderRequest` for the same reason as
 * `amendPositionTpsl`: on the same `amend-algos`, "the plan order's own
 * trigger price" and "its attached protection legs" are two unrelated
 * parameter sets; mixing them in one request type makes every caller work
 * out which half it is amending.
 *
 * **Removal** (`'remove'`, #1666): the in-flight protection set moves a plan
 * order's native legs to the platform carrier, and the native ones must come
 * off first-hand, not by cancelling and re-placing the plan order. Measured on
 * OKX demo trading 2026-11-23 (`scripts/probe-1666-native-attach-removal.ts`
 * P1–P3): `newXxTriggerPx:'0'` + `newXxOrdPx:'0'` removes that leg and keeps
 * the other, `sCode=0` and read back empty; the documented
 * `newXxTriggerRatio:'0'` spelling does the same. Callers only name for removal
 * a leg they just read back as present (a removal of an absent leg has no
 * measured ack shape here, unlike amendAttachedTpsl's 51000/51527).
 * Each leg: a spec = set it to this; `'remove'` = take it off; omitted =
 * leave alone.
 *
 * ## 2026-09-13 OKX demo trading test (scripts/probe-okx-amend-algos-attach.ts)
 * All six shapes returned `sCode=0` and readback confirmed the change:
 * - tp only (or sl only) → **the other leg is kept as is** (the costliest
 *   failure on this path; this is what was tested);
 * - both together → both changed;
 * - omitting `newXxTriggerPxType` → trigger price type kept (we still send
 *   it; the caller has it anyway);
 * - `newTpTriggerPx` without `newTpOrdPx` → also accepted (the docs'
 *   "required" doesn't hold, but sending them as a pair matches the docs
 *   better, and a market leg's `-1` has to come from somewhere anyway);
 * - adding a leg to a trigger order **with no attached legs** → accepted by
 *   the exchange. So "amend only, never add" is a product decision (don't
 *   change the number of protection legs without the user knowing), **not**
 *   an exchange restriction.
 */
export interface AmendConditionalAttachedTpslRequest {
  ref: InstrumentRef;
  conditionalOrderId: string;
  /**
   * Parent order side and open/close semantics. Attached legs only exist
   * **after the triggered child order fills**, and that fill's side is the
   * parent's side — directional trigger rounding uses it to decide which
   * way to push (TP on the profit side, SL on the loss side; same basis as
   * `attachedLegUp`).
   */
  side: 'buy' | 'sell';
  reduceOnly?: boolean;
  positionSide?: 'long' | 'short';
  /**
   * Target state; the caller gives a **complete leg** (trigger price +
   * trigger source + execution), not a delta
   */
  takeProfit?: AttachedTpSl | 'remove';
  stopLoss?: AttachedTpSl | 'remove';
}

/**
 * Cancel a set of resting **position-level protection legs** (OKX's
 * oco/conditional, Bitget's preset-style tpsl rows).
 *
 * Separate from `cancelConditionalOrder`, for the same reason as
 * `AmendPositionTpslRequest`: both exchanges treat "plan orders used for
 * entry" and "a position's protection legs" as two kinds of order, and the
 * cancel method can differ. On OKX the difference is real — protection legs
 * go through **amend with `0`** (`newTpTriggerPx`/`newSlTriggerPx` = 0
 * deletes that leg, stated in OKX's amend docs); tested in two phases on
 * 2026-09-09: removable on a resting order and on the post-fill oco order,
 * and one leg can be removed while the other is kept as is.
 *
 * `legs` omitted = cancel both legs (equivalent to cancelling the whole
 * protection order, consistent with Bitget's cancel semantics).
 */
export interface CancelPositionTpslRequest {
  ref: InstrumentRef;
  /**
   * Exchange-side protection order id (shared by both legs, as in
   * AmendPositionTpslRequest.orderId)
   */
  orderId: string;
  /** Cancel only these legs; omitted = all */
  legs?: ('takeProfit' | 'stopLoss')[];
}

/**
 * Amend a set of resting **position-level protection legs** (OKX's
 * oco/conditional algo, Bitget's tpsl strategy order). On both sides it is
 * **one order carrying two legs**, so amends are per order, and `orderId` is
 * `PositionTpslLeg.orderId`.
 *
 * Only trigger price / order price / execution type: adding a leg that
 * didn't exist doesn't go through here (that's "re-attach"; see the API
 * layer's positions/tpsl), nor does cancelling a leg (that cancels the whole
 * order).
 */
export interface AmendPositionTpslRequest {
  ref: InstrumentRef;
  /** Exchange-side protection order id (shared by both legs) */
  orderId: string;
  takeProfit?: AmendPositionTpslLeg;
  stopLoss?: AmendPositionTpslLeg;
  /**
   * The order's current quantity (in base); same reason as
   * AmendConditionalOrderRequest.quantity
   */
  quantity?: Decimal;
}

/**
 * A protection leg's **target state** (not a delta).
 *
 * `execution` is "change to what", not "what it is now" — the two exchanges
 * express it differently, and the adapter is the only layer that knows the
 * difference:
 * - OKX encodes the execution type in the **order price**
 *   (`newTpOrdPx = -1` means market TP; see `amend-algos`' TP/SL parameter
 *   table). So `execution: 'market'` goes on the wire as `-1`, and
 *   `'limit'` as that price. ⚠️ `0` in the same field **deletes the leg**
 *   and must never be computed under any circumstances;
 * - Bitget has separate `tpOrderType` / `slOrderType`, with the order price
 *   in `tpLimitPrice` / `slLimitPrice`, and its docs note it **can only be
 *   changed when `=limit`** — when switching back to market, that price must
 *   not be sent.
 *
 * With `execution: 'limit'`, `price` is required (a market leg has no order
 * price to inherit; if the caller can't supply one, this amend can't be
 * done); with `'market'`, `price` is ignored. Omitted = execution type
 * unchanged, in which case `price` still applies on its own under the old
 * basis (reprice a limit leg).
 */
export interface AmendPositionTpslLeg {
  triggerPrice?: Decimal;
  price?: Decimal;
  execution?: 'market' | 'limit';
  /**
   * Change the trigger price type (`last` / `mark` / `index`); omitted =
   * unchanged.
   *
   * Both exchanges support all three sources. Bitget's docs list only
   * market/mark on **every table**, but demo-trading tests on 2026-09-08 and
   * 09-10 disproved that (see `bitgetTriggerBy`'s comment and
   * `probe-bitget-tpsl-trigger-source.ts`: index is accepted and read back
   * as is, and illegal values return 40020, showing the field really is
   * parsed). To narrow it again, first produce a counterexample with the
   * probe.
   */
  triggerSource?: NativeTriggerPriceSource;
}

export interface ConditionalOrder {
  ref: InstrumentRef;
  conditionalOrderId: string;
  clientOrderId: string;
  status: 'active' | 'triggered' | 'canceled' | 'failed';
  request: PlaceConditionalOrderRequest; // Original params, read back
  /**
   * Fields the exchange **doesn't read back**, whose current value in
   * request is only a type placeholder.
   *
   * Bitget's resting plan-order list doesn't return side / tradeSide /
   * reduceOnly (in net mode not even posSide), so direction can't be derived
   * from any field. Fields carrying this flag must not be trusted by the
   * display layer — showing a sell-to-close plan order as "buy to open" is
   * worse than showing no direction: users decide whether to cancel based
   * on exactly this list. Callers should fill these in from the local ledger
   * instead, and leave them blank if they can't.
   */
  unknownFields?: Array<'side' | 'reduceOnly'>;
  /**
   * The exchange has marked this resting order as **paused** (OKX algo
   * `state='pause'`).
   *
   * It stays in the "resting" list, but the exchange itself says it isn't in
   * effect right now. Semantics vary by exchange and the docs are
   * incomplete, so it is **not translated into any status on our own** (that
   * would be drawing conclusions for the exchange); the fact is passed as is
   * to the display layer: the panel must let the user see "this protection
   * leg is paused right now" — mixing it into normal resting orders shown as
   * "protection online" is the most dangerous misreport on this path.
   */
  paused?: boolean;
  triggeredOrderId?: string; // Regular order created on trigger
  /**
   * TP/SL attached after trigger (read back from the exchange; omitted when
   * none)
   */
  attached?: {
    takeProfit?: AttachedTpSl;
    stopLoss?: AttachedTpSl;
  };
  createdTs?: number;
}
