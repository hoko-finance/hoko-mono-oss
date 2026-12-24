import { createHash } from 'node:crypto';
import { schema } from '@hoko/db';
import {
  AuthError,
  type ConditionalOrder,
  derivedClientOrderId,
  type ExchangeCredentials,
  generateClientOrderId,
  getAdapter,
  InvalidOrderError,
  OrderGoneError,
  PermissionError,
  type PrivateTradingClient,
  UnsupportedError,
} from '@hoko/exchange-adapters';
import type {
  AmendPerpPlanOrderRequest,
  AmendPerpPlanOrderTpslRequest,
  CancelPerpPlanOrderRequest,
  ConditionalSpec,
  ExchangeId,
  InstrumentRef,
  PerpPlanAttachedTpsl,
  PerpPlanOrder,
  PerpPlanOrderRequest,
  PerpPlanOrderResult,
  PerpPlanTriggerSource,
  PerpTpslLeg,
} from '@hoko/schemas';
import {
  alignTriggerAwayFromAnchor,
  limitOnFillSide,
  perpPlanOrderDigestInput,
  tpslAnchorPrice,
} from '@hoko/schemas';
import { LIVE_LEG_STATUSES } from '@hoko/tpsl-domain';
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { authFailureCode } from './auth-failure';
import { insertTpslLegs } from './conditional-orders';
import { db } from './db';
import {
  decimalString,
  gridDecimalString,
  PRICE_DP,
  snapDecimals,
} from './decimal';
import { isDuplicateClientOrderId } from './duplicate-clordid';
import type { LockRenewFailure } from './lock';
import { cached, getPublicClient, marketEnvTag } from './market';
import { notifyProtectionLegReaped } from './notify-events';
import {
  type Fail,
  isUniqueViolation,
  marketCircuitOpen,
  optionAdapterConfig,
  resolveOptionAccount,
  upstreamMsg,
  withTimeout,
} from './option-order';
import {
  captureLeverageFailure,
  InstrumentNotFound,
  isInversePerp,
  isPerpTradeExchange,
  leverageFailure,
  leveragePosSide,
  type PerpTradeExchange,
  perpInstrumentMeta,
  readPerpLeverage,
} from './perp-order';
import { planPerpTemplateTpsl, type planPerpTpsl } from './perp-tpsl';
import {
  amendAckUnknown,
  amendFailureOutcome,
  planAttachedAmendAuditRows,
  recordPerpTpslAmendments,
} from './perp-tpsl-amendments';
import {
  type OpeningCarrierConflict,
  openingCarrierConflict,
} from './perp-tpsl-carrier-gate';
import {
  isPreWriteTimeout,
  PRE_WRITE_TIMEOUT,
  PRE_WRITE_TIMEOUT_STATUS,
  rejectedReplayStatus,
} from './pre-write-timeout';
import { redis } from './redis';
import { markMirrorPatched } from './snapshot-watermark';

const {
  conditionalOrders,
  perpPlanOrderRequests,
  perpPlanOrders,
  tpslTemplates,
} = schema;

/**
 * Orchestration of perp plan orders (exchange-native trigger orders).
 *
 * One deliberate difference from the main order path (perp-order.ts): **no
 * local order row**. A trigger order isn't an order before it fills, and the
 * ordinary order produced after the fill is registered on the exchange side.
 * The local carriers are two other tables — the idempotency ledger
 * perp_plan_order_requests and the panel snapshot perp_plan_orders (division
 * of labor in the schema comment); the orders table never has plan order
 * rows.
 *
 * Idempotency **can't** rely on exchange-side clientOid uniqueness: Bitget's
 * place-strategy-order (type=trigger) explicitly doesn't guarantee clientOid
 * idempotency, and resending the same id places a second plan order; and the
 * local 10-second timeout throws an ordinary Error while the exchange may
 * already have accepted — both paths can turn into duplicate orders. Hence a
 * separate ledger table (perp_plan_order_requests):
 * placeholder → place → write back final state; replays read back the first
 * result; unknowns always go ackUnknown for reconciliation, never
 * auto-resent. The ledger is also the **ownership criterion** of snapshot
 * sync (perp-activity buildPlanRows only recognizes orders whose
 * clientOrderId is in the ledger), so **every** plan order goes into the
 * ledger — including those without an Idempotency-Key (no key just means no
 * replay entry). The panel list reads the perp_plan_orders snapshot table and
 * cancels hit the exchange live; neither reads this ledger.
 *
 * Trigger direction isn't sent: OKX / Bitget both infer it from "the trigger
 * price's position relative to the current price at order time" — which is
 * exactly why tick alignment of the trigger price must be **directional**
 * (see alignTriggerAway): nearest rounding pushes a trigger hugging the
 * current price to the other side, and the inferred direction flips
 * entirely.
 */

const fail = (status: Fail['status'], error: string): Fail => ({
  ok: false,
  status,
  error,
});

/**
 * The ledger insert returned 0 rows. It's a separate type because the
 * placeholder now runs inside a transaction: a direct `return fail(...)` would
 * leave the transaction half open, and throwing an error **distinguishable
 * from a unique constraint conflict** keeps the catch's `isUniqueViolation`
 * from misjudging it as a replay.
 */
class LedgerPersistFailed extends Error {
  constructor() {
    super('order_persist_failed');
    this.name = 'LedgerPersistFailed';
  }
}

const PLACE_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 8_000;

export type PlacePerpPlanOrderResult =
  | { ok: true; result: PerpPlanOrderResult }
  | Fail;

/**
 * Reference price on the same basis as the trigger source: mark triggers
 * compare against mark price, last against last trade price, index against
 * index price.
 *
 * Index price **doesn't fall back** to another price (the other two fall back
 * on each other because they almost always have values): index and last
 * often differ by dozens of points, and passing last off as index to judge
 * "which side of the current price the trigger is on" would judge an order
 * meant to trigger upward as downward — better to return
 * trigger_ref_price_unavailable and let the user retry.
 */
export function refPriceOf(
  ticker: { last?: string; markPrice?: string; indexPrice?: string },
  source: PerpPlanTriggerSource,
): number {
  if (source === 'index') return Number(ticker.indexPrice);
  return Number(
    source === 'mark'
      ? (ticker.markPrice ?? ticker.last)
      : (ticker.last ?? ticker.markPrice),
  );
}

export function perpRef(
  exchange: PerpTradeExchange,
  symbol: string,
): InstrumentRef {
  return { exchange, marketType: 'perp', symbol };
}

export function privateClient(
  exchange: PerpTradeExchange,
  credentials: ExchangeCredentials,
): PrivateTradingClient {
  return getAdapter(exchange).createPrivateClient(
    credentials,
    optionAdapterConfig(exchange),
  );
}

/**
 * Aligns the trigger price to the tick grid, **rounding directionally by
 * "which side of the current price it's on"**.
 *
 * Neither exchange accepts a sent trigger direction; both infer rises-to /
 * falls-to from the relative position of "trigger price vs current price" at
 * order time. The adapter's nearest rounding (roundToStep) would push a
 * trigger hugging the current price to the other side — the user's "buy when
 * it rises to X" instantly becomes "buy when it falls to X", triggering the
 * next second. So above the current price always ceil, below always floor;
 * if equal to the current price after alignment, push one more tick.
 *
 * A raw trigger price equal to the current price has no direction to speak
 * of (`trigger_price_at_market`); the order is rejected.
 *
 * The rounding itself is the shared `alignTriggerAwayFromAnchor` (#1486; it
 * used to be a copy here). What this wrapper adds: the direction is inferred
 * from the current price, an exact tie is rejected, missing tick metadata
 * passes the price through as is, and the result is snapped to the tick's
 * decimals.
 */
export function alignTriggerAway(
  raw: number,
  refPrice: number,
  tick: number,
): number | undefined {
  if (raw === refPrice) return undefined;
  const up = raw > refPrice;
  if (!(tick > 0)) return raw;
  const aligned = alignTriggerAwayFromAnchor(raw, refPrice, up, tick);
  // Pin the result back to the tick's decimal grid: `ceil(x/0.1)*0.1` computes
  // 81987.700000000012 in floating point, and that tail would travel all the
  // way into the ack, the ledger, and the "local vs exchange" comparison
  return aligned === undefined ? undefined : snapDecimals(aligned, tick);
}

interface PlaceOpts {
  idempotencyKey?: string;
  /**
   * OCO group id (audit R4-3): the TP/SL legs of the same batch of positions
   * pass the same value, stored as the ledger's `oco_group_id`. Once one leg
   * goes, the per-round sync reaper cancels the sibling; see that column's
   * comment. Not passed for single-leg cases.
   */
  ocoGroupId?: string;
  /**
   * **Intended direction** (audit H2, 2026-09-02): passed when the caller
   * knows which direction this order should trigger.
   *
   * Plan orders have no direction field; `triggerDirection` is inferred from
   * "which side of the current price the trigger falls on" (see the
   * alignTriggerAway section below), the same rule on both exchanges. For entry
   * trigger orders typed by the user that's fine — they typed the price
   * looking at the current price, so the inference is what they want.
   *
   * But **protection legs converted from a strategy** aren't: long batch cost
   * 100, template SL −5% gives a trigger of 95, while the current price at
   * attach time is already 93 (the position is down 7%, exactly when a stop is
   * most needed). Inferring `risesTo` → the exchange registers "sell when it
   * rises to 95": no stop below at all, and a bounce to 95 sells the position
   * locking in the loss, while the ack says ok:true and the panel shows a sell
   * order at 95.
   *
   * With an intent, compare: if the inferred direction doesn't match the
   * intent, reject the whole order with `trigger_price_crossed`, **never**
   * silently placing it in the inferred direction. Not passed = keep the
   * inference (existing behavior for entry trigger orders).
   */
  expectTriggerDirection?: 'risesTo' | 'fallsTo';
  /**
   * **The last gate before submitting** (#555): called once right before
   * `client.placeConditionalOrder`; returning false (or throwing) means don't
   * send, the ledger lands `rejected` / `lock_lost`, and 409 is returned.
   *
   * For lock-holding callers (position attach holds `lock:close`) to renew the
   * lock here. After attach's per-leg renewal, this function still reads the
   * contract table and ticker (each ≤ PUBLIC_REST_TIMEOUT_MS), queries the
   * idempotency ledger, and writes the ledger transaction; counting all of
   * that as "slow calls between renewal points" leaves only a few seconds of
   * slack; renewing once more here brings the lock's remaining life before
   * submitting back to ≥ TTL − TTL/3, which only needs to fit the adapter's
   * pre-write reads (≤ PRE_WRITE_READ_TIMEOUT_MS) and this order's race
   * (PLACE_TIMEOUT_MS). Nothing has been written on the exchange side yet, so
   * rejecting means definitely not placed.
   */
  beforeSubmit?: (() => Promise<boolean>) & {
    /**
     * Rejection reason when returning false (carried by `LockRenew`);
     * defaults to `lock_lost`
     */
    readonly failure?: LockRenewFailure;
  };
}

/**
 * The direction this plan order must trigger in, if anyone stated one. The
 * caller's intent (strategy-derived protection legs) wins over the request
 * field (#1154, the user's pick on the chart); internal callers never set the
 * request field, so the two don't meet in practice.
 */
export function expectedPlanDirection(
  req: Pick<PerpPlanOrderRequest, 'triggerDirection'>,
  opts: Pick<PlaceOpts, 'expectTriggerDirection'>,
): 'risesTo' | 'fallsTo' | undefined {
  return opts.expectTriggerDirection ?? req.triggerDirection;
}

/**
 * Creates a plan order. Execution order same as main orders:
 * exchange support → market data circuit breaker → account and credentials →
 * contract rule validation → set leverage → TP/SL conversion (insufficient
 * capability / can't be placed rejects the whole order) → place.
 *
 * Leverage is set at creation (failure rejects): the trigger happens in the
 * future and fills under the contract settings at that time — if the user
 * changes leverage after creation, the fill multiplier follows the
 * exchange-side latest setting, consistent with the exchange app's behavior.
 */
export async function placePerpPlanOrder(
  userId: string,
  req: PerpPlanOrderRequest,
  opts: PlaceOpts = {},
): Promise<PlacePerpPlanOrderResult> {
  const { exchange, symbol } = req;
  if (!isPerpTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  if (req.execution === 'limit' && !(Number(req.price) > 0)) {
    return fail(422, 'limit_price_required');
  }
  if (!(Number(req.triggerPrice) > 0)) {
    return fail(422, 'trigger_price_required');
  }
  const resolved = await resolveOptionAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const { row: account, credentials } = resolved;

  // — Idempotent replay first (before every pre-check that can fail for
  // external reasons) —
  // The circuit breaker, trigger reference price and template lookup can all
  // 422 for external reasons on retry; if these checks ran before the replay
  // check, a legitimate retry after ack_unknown would be told "definite
  // failure" while the first plan order may already be placed — the ledger's
  // conservative semantics (pending → never resend) only take effect once
  // replay is reached.
  // Concurrent first requests that miss are still caught by the ledger insert
  // hitting the unique constraint.
  if (opts.idempotencyKey) {
    const clOrdId = derivedClientOrderId(userId, opts.idempotencyKey);
    const existing = await db.query.perpPlanOrderRequests.findFirst({
      where: and(
        eq(perpPlanOrderRequests.clientOrderId, clOrdId),
        eq(perpPlanOrderRequests.userId, userId),
      ),
    });
    if (existing) {
      return replayPerpPlanOrder(
        userId,
        clOrdId,
        createHash('sha256')
          .update(perpPlanOrderDigestInput(req))
          .digest('hex'),
      );
    }
  }

  if (await marketCircuitOpen(exchange)) {
    return fail(422, 'exchange_market_unavailable');
  }

  const ref = perpRef(exchange, symbol);
  let meta: Awaited<ReturnType<typeof perpInstrumentMeta>>;
  try {
    meta = await perpInstrumentMeta(exchange, symbol, account.simulated);
  } catch (e) {
    if (e instanceof InstrumentNotFound) return fail(422, 'contract_not_found');
    return fail(502, upstreamMsg(e));
  }
  if (isInversePerp(meta)) return fail(422, 'inverse_contract_not_supported');
  const qty = Number(req.quantity);
  if (!(qty > 0)) return fail(422, 'invalid_quantity');
  if (meta.minTradeSize > 0 && qty < meta.minTradeSize) {
    return fail(422, 'MIN_SIZE_NOT_MET');
  }
  if (
    req.leverage !== undefined &&
    meta.maxLeverage > 0 &&
    req.leverage > meta.maxLeverage
  ) {
    return fail(422, 'LEVERAGE_EXCEEDED');
  }

  // — Trigger source support on both exchanges (schema already limits to
  // last/mark, both supported; this is defensive) —
  const caps = getAdapter(exchange).capabilities;
  if (!caps.conditional.triggerPriceSources.includes(req.triggerSource)) {
    return fail(422, 'trigger_source_not_supported');
  }

  // — Align the trigger price to the tick grid (directional; see
  // alignTriggerAway) —
  // Alignment must happen at **this layer**: only here is the current price
  // available, and "crossing the current price after rounding" can only be
  // judged with it. Without the current price, better not to place than to
  // place an order whose direction may be reversed.
  let triggerPrice = req.triggerPrice;
  /**
   * Trigger direction: set during alignment by "which side of the current
   * price the trigger is on"; without a current price, falls back to
   * guessing by side
   */
  let triggerDirection: 'risesTo' | 'fallsTo' =
    req.side === 'buy' ? 'risesTo' : 'fallsTo';
  /**
   * The direction check isn't nested under the tick guard (audit re-review):
   * alignment can be skipped when tick metadata is missing, but when the
   * caller states an intended direction it must be compared against the
   * current price once — otherwise a direction guessed by side "happens to
   * match" the intent, and a stop that has crossed the current price still
   * gets placed.
   */
  const expectDirection = expectedPlanDirection(req, opts);
  if (meta.tickSize > 0 || expectDirection) {
    let refPrice: number;
    try {
      const ticker = await cached(
        `perp:mark:${exchange}${marketEnvTag(exchange, account.simulated)}:${symbol}`,
        1_500,
        () =>
          getPublicClient(exchange, { simulated: account.simulated }).getTicker(
            ref,
          ),
      );
      refPrice = refPriceOf(ticker, req.triggerSource);
    } catch {
      return fail(422, 'trigger_ref_price_unavailable');
    }
    if (!(refPrice > 0)) return fail(422, 'trigger_ref_price_unavailable');
    let aligned = Number(req.triggerPrice);
    if (meta.tickSize > 0) {
      const a = alignTriggerAway(aligned, refPrice, meta.tickSize);
      if (a === undefined) return fail(422, 'trigger_price_at_market');
      aligned = a;
      // Stringified at **the tick's decimal places**, not PRICE_DP: 12-digit
      // fixed point would print 46130.3 as 46130.300000000003, and this string
      // is exactly the one in the ledger's intent snapshot — the notification
      // for a reaping cancel uses it directly to identify "which one was
      // canceled", so the tail would land right in front of the user.
      triggerPrice = gridDecimalString(aligned, meta.tickSize);
    } else if (aligned === refPrice) {
      return fail(422, 'trigger_price_at_market');
    }
    triggerDirection = aligned > refPrice ? 'risesTo' : 'fallsTo';
    /**
     * The current price has already crossed the trigger price (audit H2). The
     * caller stated an intended direction, and the inferred one is the other
     * — placing it would be an order with the opposite meaning (a stop-loss
     * turned into "sell after bouncing to X"). Reject the whole order and let
     * the caller decide whether to change the price or close at market now.
     */
    if (expectDirection && expectDirection !== triggerDirection) {
      return fail(422, 'trigger_price_crossed');
    }
  }

  // — TP/SL strategy (split by carrier: native attached or Hoko platform
  // legs) —
  let template: typeof tpslTemplates.$inferSelect | undefined;
  let tpslPlan: ReturnType<typeof planPerpTpsl> | undefined;
  /**
   * Platform-side carrier (plan §4): the plan order carries **no** attached;
   * legs are pre-built as pending in the same transaction as the ledger
   * placeholder, and engine activates them after the exchange triggers and
   * produces the first fill.
   *
   * `reduceOnly` plan orders (those placed by position attach) never get
   * here: schema's refine already rejects `reduceOnly + templateId` (decision
   * D5) — with reduce-only a buy closes a short, so the long/short direction
   * inferred from the same side is exactly reversed, and TP would be computed
   * as SL.
   */
  let platformSpecs: ConditionalSpec[] | undefined;
  let platformLegs: PerpTpslLeg[] | undefined;
  if (req.templateId) {
    const found = await db.query.tpslTemplates.findFirst({
      where: and(
        eq(tpslTemplates.id, req.templateId),
        eq(tpslTemplates.userId, userId),
      ),
    });
    if (!found || found.deletedAt) return fail(422, 'template_not_found');
    if (found.scope !== 'perp') return fail(422, 'template_scope_mismatch');
    /**
     * Anchor = the best estimate of the post-trigger fill price. For market
     * execution it's the trigger price itself (the trigger price is the
     * expected fill region, much closer than "the mark price at creation").
     *
     * Limit execution can't take the order price directly: if the order price
     * falls on the fill side of the trigger (buy order price above the
     * trigger), it's a marketable order the moment it triggers, and the
     * actual fill is near the trigger rather than at the order price — a stop
     * converted from the order price would land on the wrong side of the fill
     * price, triggering as soon as placed. So take min(order price, trigger
     * price) (max for sells): resting-style limit execution is unchanged.
     *
     * Platform legs freeze it in their spec (`anchorPremium`), so
     * troubleshooting can tell what price they were computed from.
     */
    const anchor = decimalString(
      tpslAnchorPrice(
        req.side,
        req.execution === 'limit' ? Number(req.price) : undefined,
        Number(triggerPrice),
      ),
      PRICE_DP,
    );
    /**
     * The template → TP/SL step shared with regular orders (verdict,
     * leverage, carrier decision, both carriers' fail-closed conversion; see
     * planPerpTemplateTpsl). PnL-amount basis converts by this order's
     * notional (#927): this order's size × the anchor above — so the anchor
     * must be computed first. ROE basis converts by this order's leverage
     * (#924; same lookup as regular orders).
     *
     * The carrier decision (the frontend dropdown uses the same function to
     * decide whether to show the "由 Hoko 承接" (Handled by Hoko) note): OKX
     * goes native when it can, trailing/breakeven/staged land as platform
     * legs, and Bitget plan orders don't accept tpsl on the exchange side, so
     * always platform legs. "Place the plan now, add protection later" would
     * make the user think there's a stop after the trigger, while that leg
     * doesn't exist at all — hence fail-closed on both carriers.
     */
    const planned = await planPerpTemplateTpsl({
      template: found,
      side: req.side,
      qty,
      anchorPrice: anchor,
      tickSize: meta.tickSize,
      marginMode: req.marginMode,
      // `attachedTpSl` absent is treated as false (see the capabilities
      // comment) — exchanges that don't declare it always go platform legs,
      // rather than being treated as "can attach" and sending attachment
      // parameters doomed to be dropped
      nativeAvailable: caps.conditional.attachedTpSl === true,
      leverage: {
        known: req.leverage,
        side: leveragePosSide(req),
        read: () =>
          readPerpLeverage(exchange, credentials, ref, req.marginMode),
      },
    });
    if (!planned.ok) return fail(planned.status, planned.reason);
    template = found;
    tpslPlan = planned.tpslPlan;
    platformSpecs = planned.platformSpecs;
    platformLegs = planned.platformLegs;
  }

  /**
   * Carrier exclusivity assertion (plan §2; same basis as the section of the
   * same name in perp-order.ts).
   *
   * `platformSpecs` and `tpslPlan` are built mutually exclusive by the
   * if/else above — one plan order must never both carry native `attached`
   * and store engine legs; that's exactly the shape that stacks into double
   * closes. If anyone breaks the routing in the future, it must blow up
   * **before the placeholder**: nothing has side effects here yet, while
   * further down it would be "ledger + legs stored, and a native protection
   * resting on the exchange too".
   */
  if (platformSpecs && tpslPlan?.ok) {
    console.error(
      `[ALERT][perp-plan] tpsl carrier invariant violated template=${template?.id} user=${userId} symbol=${symbol}`,
    );
    return fail(422, 'tpsl_carrier_conflict');
  }

  /**
   * Carrier exclusivity gate (audit fix 2026-09-14; the same implementation
   * as attach / attached orders): reject if the same contract and side
   * already has protection on another carrier. The plan order's side is
   * inferred from the opening side (reduceOnly with a template is already
   * rejected by schema). Placed before the placeholder, with no side effects
   * yet; if exchange-side protection can't be read, reject with 502.
   */
  if (template) {
    const probe = privateClient(exchange, credentials);
    let carrierConflict: OpeningCarrierConflict | undefined;
    try {
      carrierConflict = await openingCarrierConflict({
        client: probe,
        accountId: account.id,
        exchange,
        vehicle: 'plan',
        positionMode: account.perpPositionMode,
        symbol,
        openSide: req.side,
        carrier: platformSpecs ? 'platform' : 'native',
      });
    } finally {
      await probe.close().catch(() => {});
    }
    if (carrierConflict) {
      return fail(
        carrierConflict === 'carrier_check_unavailable' ? 502 : 422,
        carrierConflict,
      );
    }
  }

  const clientOrderId = opts.idempotencyKey
    ? derivedClientOrderId(userId, opts.idempotencyKey)
    : generateClientOrderId();
  const requestDigest = createHash('sha256')
    .update(perpPlanOrderDigestInput(req))
    .digest('hex');

  // — Idempotent placeholder (before any exchange side effect) —
  // The order is a fund-safety constraint: setting leverage is an
  // exchange-side per-contract write; placing it before the duplicate check
  // means a replay that "changed the contract under the same key" really
  // changes the new contract's leverage before being rejected with 409.
  //
  // **The ledger is written even without an Idempotency-Key** (perp audit
  // M-3): besides idempotent replay, the ledger is also the snapshot sync's
  // **ownership criterion** — buildPlanRows only recognizes orders "whose
  // clientOrderId is in the ledger". Platform orders not in the ledger would
  // be dropped as other-client orders: really resting on the exchange, never
  // visible on the panel, impossible to cancel in-product. Without a key the
  // idempotent identity is the randomly generated clientOrderId (no replay
  // entry exists; hitting the unique constraint can only be a random
  // collision, and reading back via replay is harmless), and the status flow
  // (pending → placed / rejected / ack_unknown) is identical to the keyed
  // case.
  //
  // The **order intent snapshot** is frozen as well (the third key of
  // ownership checks; see the comment on the request column in the schema):
  // Bitget trigger orders don't read back clientOid and ack_unknown rows have
  // no planOrderId; when both keys fail, only "same account + same contract +
  // same size + same trigger price" can claim the order back. It must be
  // written **before placing**: the one whose "ack never came back" is
  // exactly the one that needs it most.
  const intent: PerpPlanIntent = {
    symbol,
    side: req.side,
    quantity: req.quantity,
    triggerPrice,
    triggerSource: req.triggerSource,
    execution: req.execution,
    ...(req.execution === 'limit' && req.price ? { price: req.price } : {}),
    reduceOnly: req.reduceOnly ?? false,
    marginMode: req.marginMode,
    triggerDirection,
  };
  let ledgerId: string | undefined;
  let ttl: PlanTtlFields | undefined;
  try {
    /**
     * **Ledger placeholder and platform legs in the same transaction**
     * (decision D1).
     *
     * Deliberately opposite to the attached-order path (perp-order.ts) — there
     * it's "create legs after the exchange accepts, only ALERT on failure",
     * because a market main order may fill within milliseconds, and creating
     * legs before placing would let them activate while the position doesn't
     * exist yet. Plan orders have no such constraint: the trigger happens at
     * the earliest after the exchange accepts, so **protection lands first,
     * then the order is placed** is the safe order — if the process crashes
     * between the two steps, what's left is "Hoko has legs, the exchange has
     * no order" (the legs never see the ledger advance and are wrapped up by
     * engine's orphan criteria), not the reverse naked order.
     *
     * The second reason for the same transaction: failing to insert legs must
     * roll back the ledger too. With two separate commits, the ledger row
     * stored but the legs not, this plan order would become one whose "ack
     * says protected, actually zero legs", and the very existence of the
     * idempotency ledger would make retries get back the same deceptive ack.
     */
    const row = await db.transaction(async (tx) => {
      const [ledger] = await tx
        .insert(perpPlanOrderRequests)
        .values({
          userId,
          exchangeAccountId: account.id,
          exchange,
          symbol,
          clientOrderId,
          requestDigest,
          request: intent,
          ...(req.ttlMinutes !== undefined
            ? { ttlMinutes: req.ttlMinutes }
            : {}),
          ...(opts.ocoGroupId ? { ocoGroupId: opts.ocoGroupId } : {}),
        })
        .returning();
      if (!ledger) throw new LedgerPersistFailed();
      if (platformSpecs && template) {
        await insertTpslLegs(
          tx,
          {
            userId,
            account,
            ref,
            // Platform legs hang on the ledger row: the orderId field only goes
            // into the audit log (the source order appears only after the
            // trigger is claimed); the ownership key is planRequestId
            orderId: ledger.id,
            planRequestId: ledger.id,
          },
          platformSpecs,
        );
      }
      return ledger;
    });
    ledgerId = row.id;
    ttl = planTtlFields(row);
  } catch (err) {
    if (err instanceof LedgerPersistFailed)
      return fail(502, 'order_persist_failed');
    if (!isUniqueViolation(err)) throw err;
    return replayPerpPlanOrder(userId, clientOrderId, requestDigest);
  }

  const client = privateClient(exchange, credentials);
  try {
    // — Leverage (per-contract setting, takes effect first at creation;
    // failure rejects, avoiding a mismatch with fills at the old multiplier) —
    if (req.leverage !== undefined) {
      try {
        await withTimeout(
          // Plan orders are only for the opening direction, so the side is the
          // order side (basis in perp-order's leveragePosSide) — without naming
          // it, the multiplier the user set on the other side would change too
          client.setLeverage(
            ref,
            req.leverage,
            req.marginMode,
            req.side === 'buy' ? 'long' : 'short',
          ),
          READ_TIMEOUT_MS,
        );
      } catch (e) {
        console.warn(
          `[perp-plan] set leverage failed account=${account.id} symbol=${symbol}: ${e instanceof Error ? e.message : e}`,
        );
        const { status, reason } = leverageFailure(e);
        captureLeverageFailure(e, {
          reason,
          exchange,
          symbol,
          marginMode: req.marginMode,
          leverage: req.leverage,
        });
        // The plan order definitely didn't go out: store rejected, so the
        // replay gets the same reason instead of ackUnknown.
        // The legs were pre-built at the placeholder step and are wrapped up
        // along — left in place, the panel would show a "等待触发" (Awaiting
        // trigger) protection waiting for a plan order that was never placed
        await settleLedger(ledgerId, 'rejected', { error: reason });
        await cancelPlanPlatformLegs([ledgerId], 'plan_rejected');
        return fail(status, reason);
      }
    }

    if (opts.beforeSubmit) {
      const open = await opts.beforeSubmit().catch((e: unknown) => {
        console.warn(
          `[perp-plan] beforeSubmit failed clOrdId=${clientOrderId}: ${e instanceof Error ? e.message : e}`,
        );
        return false;
      });
      if (!open) {
        // The order definitely didn't go out (same wrap-up as a leverage
        // failure): the ledger says `rejected` + `lock_lost` (or
        // `lock_unavailable` when Redis is unavailable during renewal, #547
        // item 8). The per-lot attach read that pair to advance its
        // idempotency round (`nativeAttachKey`, removed in #1489); the
        // protection set derives a new key per submit and needs no round
        //
        // Both reasons return 409: the shared Fail has no 503 (adding it would
        // touch every route's response declaration), and beforeSubmit's only
        // caller (the protection set's new native legs) just takes error into
        // its per-leg receipt, so the status code never reaches HTTP; the reason code itself is where
        // "lock lost" is told apart from "Redis down"
        const reason = opts.beforeSubmit.failure ?? 'lock_lost';
        await settleLedger(ledgerId, 'rejected', { error: reason });
        await cancelPlanPlatformLegs([ledgerId], 'plan_rejected');
        return fail(409, reason);
      }
    }

    const placed = await withTimeout(
      client.placeConditionalOrder({
        ref,
        side: req.side,
        quantity: req.quantity,
        trigger: {
          source: req.triggerSource,
          price: triggerPrice,
          // The exchange still infers direction from the current price
          // (neither exchange takes this field), but the adapter uses it to
          // decide the trigger price's rounding direction — so it must be the
          // direction **measured against the current price**, not guessed by
          // side
          direction: triggerDirection,
        },
        execution: {
          type: req.execution,
          ...(req.execution === 'limit' ? { price: req.price } : {}),
        },
        marginMode: req.marginMode,
        ...(req.reduceOnly ? { reduceOnly: true } : {}),
        ...(tpslPlan?.ok && tpslPlan.plan.legs.length
          ? { attached: tpslPlan.plan.attached }
          : {}),
        clientOrderId,
      }),
      PLACE_TIMEOUT_MS,
    );

    if (template) {
      // Best-effort: the order is already placed. Flipping a successful ack
      // to ack_unknown (the catch block's default fate) over writing one "last
      // used at" row would bend a real money action to one bookkeeping failure,
      // and ack_unknown is final on replay — the user would be stuck in the
      // unknown state forever and have to check on the exchange themselves.
      await db
        .update(tpslTemplates)
        .set({ lastUsedAt: new Date() })
        .where(eq(tpslTemplates.id, template.id))
        .catch((e) => {
          console.warn(
            `[perp-plan] template lastUsedAt update failed id=${template.id}: ${e instanceof Error ? e.message : e}`,
          );
        });
    }
    console.log(
      `[audit] perp plan order placed user=${userId} exchange=${exchange} planOrdId=${placed.conditionalOrderId} clOrdId=${clientOrderId} symbol=${symbol} side=${req.side} qty=${req.quantity} trigger=${triggerPrice}@${req.triggerSource} exec=${req.execution} lev=${req.leverage ?? '-'} mode=${req.marginMode} reduceOnly=${req.reduceOnly ?? false} simulated=${account.simulated}`,
    );

    /**
     * The protection block in the ack. Each branch writes it out in full,
     * rather than sharing "the same attached with a different carrier" — the
     * semantics of carrier and `registered` differ between the two, and
     * merging them would miss one side on the next change.
     *
     * `carrier` is used in three places: the panel's badge, routing of the
     * protection-editing action (native goes amend-algos, platform goes
     * platform leg amend), and the sync side's decision whether this
     * declaration takes part in the "unreadable on the exchange = dropped"
     * read-back verification (see indexPlanLedger's declared).
     */
    let tpslResult: PerpPlanOrderResult['tpsl'];
    if (template && platformLegs) {
      tpslResult = {
        templateId: template.id,
        templateVersion: template.version,
        carrier: 'platform',
        /**
         * Platform legs' `registered` is always true: storage is in the same
         * transaction as the ledger placeholder, so reaching here means the
         * legs really are in the DB (if the transaction failed the plan order
         * wouldn't have been placed at all). Semantics carried over from
         * native legs — both answer "is the protection established on its
         * carrier".
         */
        attached: platformLegs.map((l) => ({ ...l, registered: true })),
      };
    } else if (template && tpslPlan?.ok) {
      tpslResult = {
        templateId: template.id,
        templateVersion: template.version,
        carrier: 'native',
        attached: tpslPlan.plan.legs,
      };
    }

    const result: PerpPlanOrderResult = {
      planOrderId: placed.conditionalOrderId,
      clientOrderId,
      exchange,
      symbol,
      side: req.side,
      quantity: req.quantity,
      triggerPrice,
      triggerSource: req.triggerSource,
      execution: req.execution,
      ...(req.execution === 'limit' && req.price ? { price: req.price } : {}),
      reduceOnly: req.reduceOnly ?? false,
      marginMode: req.marginMode,
      ...(req.leverage !== undefined ? { leverage: req.leverage } : {}),
      simulated: account.simulated,
      ...(tpslResult ? { tpsl: tpslResult } : {}),
    };
    await settleLedger(ledgerId, 'placed', { result });
    /**
     * Writes this order into the snapshot mirror immediately (the Bitget
     * timing gap recorded in §8.1, fix ①).
     *
     * Claiming's third key converges on "just vanished from the in-flight list
     * this round", and that difference is **last round's snapshot minus this
     * round's in-flight**. A plan order never seen by any sync round between
     * placement and trigger can't enter the difference at all; candidates fall
     * back to the loose criteria, hit a historical placed row with the same
     * parameters, aren't unique, and fail-closed don't claim — the child order
     * can't be claimed, the ledger stays at placed, platform legs stay pending
     * forever, while the position is already open. Seeding it into the mirror
     * here lets the next sync round's difference see it. As a bonus the panel
     * doesn't have to wait a sync round for this row to appear. Failures only
     * warn (the mirror is rebuilt wholesale next round; failing to store
     * affects no decision).
     */
    await seedPlanSnapshot(
      { id: account.id, userId, exchange },
      result,
      intent,
      ttl,
    );
    return { ok: true, result };
  } catch (err) {
    console.warn(
      `[perp-plan] place failed user=${userId} clOrdId=${clientOrderId} error=${err instanceof Error ? `${err.name}: ${err.message}` : err}`,
    );
    /**
     * `DUPLICATE_CLIENT_ORDER_ID` (OKX 51065, #568), though an
     * InvalidOrderError, is the exchange saying **this plan order already
     * exists** — first send accepted, second hit the key. It **doesn't count**
     * as an explicit rejection: the rejection branch below would mark the
     * ledger final and cancel platform legs, leaving the plan order really
     * resting on the exchange naked from then on and invisible on the panel.
     * Exclude it from `rejected` and let it fall to the final ack_unknown exit
     * (ledger left ack_unknown, platform legs left pending); the next sync
     * round recognizes it in the in-flight list, advances it to placed and
     * backfills planOrderId (confirmPlanOrderAcked) — exactly the same basis
     * as the timeout path. No re-query here: plan orders have no
     * query-by-clientOrderId API; the in-flight list is the reconciliation
     * source.
     */
    const duplicate = isDuplicateClientOrderId(err);
    // The exchange **explicitly rejected**: the order definitely isn't
    // placed; store rejected
    const rejected =
      !duplicate &&
      (err instanceof InvalidOrderError ||
        err instanceof AuthError ||
        err instanceof PermissionError);
    if (rejected) {
      const reason =
        err instanceof InvalidOrderError
          ? err.reason
          : err instanceof AuthError
            ? authFailureCode(err)
            : 'trade_permission_missing';
      await settleLedger(ledgerId, 'rejected', { error: reason });
      await cancelPlanPlatformLegs(ledgerId ? [ledgerId] : [], 'plan_rejected');
      return fail(422, reason);
    }
    /**
     * The adapter's pre-write read was cut off by the deadline (#560): the
     * POST never left, so the order **definitely isn't placed** — the same
     * wrap-up as the explicit rejection above: the ledger lands `rejected` /
     * `pre_write_timeout`, and platform legs are canceled along. It must not
     * fall into the ack_unknown below: that's final on replay and
     * reconciliation would only wrap it up as placed, so the same leg of the
     * same batch could never be attached again.
     *
     * Returns 409 (retryable), not 422: the exchange said nothing, this one
     * read was just too slow.
     */
    if (isPreWriteTimeout(err)) {
      await settleLedger(ledgerId, 'rejected', { error: PRE_WRITE_TIMEOUT });
      await cancelPlanPlatformLegs(ledgerId ? [ledgerId] : [], 'plan_rejected');
      return fail(PRE_WRITE_TIMEOUT_STATUS, PRE_WRITE_TIMEOUT);
    }
    // Everything else is "outcome unknown": timeouts (withTimeout throws an
    // **ordinary Error**, not a NetworkError — recognizing only NetworkError
    // would judge a local timeout as a definite failure), network drops, rate
    // limits… the plan order **may already have been accepted** by the
    // exchange. Store ack_unknown so replays stop here, leaving the user /
    // reconciliation to verify in the plan order list; never auto-resend.
    //
    // **Platform legs stay pending, not wrapped up** (the opposite of the
    // rejected path above): the order may really be placed, and canceling the
    // legs would turn a plan order already on the exchange into a naked one.
    // The legs follow the ledger — they take their place when
    // confirmPlanOrderAcked moves this row to placed, and if it never does,
    // §6's orphan criteria cover them.
    await settleLedger(ledgerId, 'ack_unknown', {
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    });
    return { ...fail(502, upstreamMsg(err)), ackUnknown: true };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Cancels a plan order's platform legs — **only those "pending and not bound
 * to a source order"** (plan §4.1).
 *
 * This where isn't an optimization, it's correctness:
 * - Legs other than `status = 'pending'` (active / triggered) mean this plan
 *   order **has already triggered and filled**, and those legs are protecting
 *   a real position. A user canceling the plan order (when the exchange
 *   returns order_gone) must never shovel away that protection with it;
 * - `source_order_id is null` is a second gate for the same thing: bound to a
 *   source order = claiming has already hung the triggered child order back,
 *   so the position is real. The two criteria come from the leg's own state
 *   machine and the claim path respectively; either one holding means "don't
 *   cancel", so only their intersection is canceled.
 *
 * Shared with the cancel/reject paths; bulk cancel (cancelAllPerpPositionTpsl)
 * goes through the same function and inherits it automatically.
 *
 * `revision + 1` is mandatory (same convention as monitor's casUpdate and
 * executor's linkEntryGroup): it makes a concurrent amend's CAS miss, rather
 * than "amend succeeded but the leg was actually already canceled".
 *
 * Never throws: the cancel/reject is already a done deal on the exchange
 * side, and flipping a successful ack to failure to wrap up a few legs would
 * bend a real money action to one bookkeeping failure. Legs that can't be
 * wrapped up never see the ledger advance and are covered by engine's orphan
 * criteria.
 */
export async function cancelPlanPlatformLegs(
  ledgerIds: string[],
  reason: 'plan_rejected' | 'plan_canceled',
): Promise<number> {
  if (!ledgerIds.length) return 0;
  try {
    const rows = await db
      .update(conditionalOrders)
      .set({
        status: 'canceled',
        error: reason,
        revision: sql`${conditionalOrders.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          inArray(conditionalOrders.planRequestId, ledgerIds),
          eq(conditionalOrders.status, 'pending'),
          isNull(conditionalOrders.sourceOrderId),
        ),
      )
      .returning({ id: conditionalOrders.id });
    if (rows.length) {
      console.log(
        `[audit] plan platform legs canceled reason=${reason} ledgers=${ledgerIds.join(',')} legs=${rows.length}`,
      );
    }
    return rows.length;
  } catch (e) {
    console.warn(
      `[perp-plan] cancel platform legs failed ledgers=${ledgerIds.join(',')}: ${e instanceof Error ? e.message : e}`,
    );
    return 0;
  }
}

/**
 * The ledger row id for this **exchange-side** plan order (the cancel path
 * only has planOrderId). Fetched by (account, planOrderId) — exactly the
 * second key of ownership checks, and the cross-account boundary.
 */
async function ledgerIdsOfPlanOrder(
  exchangeAccountId: string,
  planOrderId: string,
): Promise<string[]> {
  const rows = await db.query.perpPlanOrderRequests
    .findMany({
      where: and(
        eq(perpPlanOrderRequests.exchangeAccountId, exchangeAccountId),
        eq(perpPlanOrderRequests.planOrderId, planOrderId),
      ),
      columns: { id: true },
    })
    .catch(() => []);
  return rows.map((r) => r.id);
}

/**
 * Does this ledger row still have "in-flight" platform legs (for the amend's
 * fail-closed gate)
 */
async function hasLivePlanPlatformLegs(ledgerId: string): Promise<boolean> {
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.planRequestId, ledgerId),
      inArray(conditionalOrders.status, LIVE_LEG_STATUSES),
    ),
    columns: { id: true },
    limit: 1,
  });
  return rows.length > 0;
}

// ---------- Idempotency ledger ----------

/**
 * Ledger final-state write-back. **Failures only alert, never throw**: the
 * order has already gone out, and turning a successful ack into a failure
 * over writing one ledger row would bend a real money action to one
 * bookkeeping failure. The cost is that row staying pending, and replays
 * conservatively treat it as "outcome unknown" — the right direction to fail.
 */
async function settleLedger(
  ledgerId: string | undefined,
  status: 'placed' | 'rejected' | 'ack_unknown',
  patch: { result?: PerpPlanOrderResult; error?: string },
): Promise<void> {
  if (!ledgerId) return;
  await db
    .update(perpPlanOrderRequests)
    .set({
      status,
      ...(patch.result
        ? {
            result: patch.result,
            // The second key of ownership checks (see the plan_order_id comment
            // in the schema): Bitget trigger orders don't read back clientOid,
            // so this id is the only thing left to claim them by
            planOrderId: patch.result.planOrderId,
          }
        : {}),
      ...(patch.error ? { error: patch.error } : {}),
      updatedAt: new Date(),
    })
    .where(eq(perpPlanOrderRequests.id, ledgerId))
    .catch((e) => {
      console.warn(
        `[perp-plan] ledger settle failed id=${ledgerId} status=${status}: ${e instanceof Error ? e.message : e}`,
      );
    });
}

/**
 * Idempotency key replay: reads back this attempt's result from the ledger.
 *
 * - Digest mismatch → 409. The same key with a different contract/trigger
 *   price/size isn't a duplicate submission; silently returning the old ack
 *   would make the user think the new parameters took effect.
 * - placed → return the first ack as is (the planOrderId in the ack is the
 *   order on the exchange side).
 *   Exception: rows wrapped up as placed afterwards by confirmPlanOrderAcked
 *   have no result (the first ack never arrived) and still take the
 *   ackUnknown branch below — no fabricated ack; see that function's comment.
 * - rejected → return the first reason as is (the order definitely isn't
 *   placed).
 * - pending / ack_unknown → **don't resend**. The plan order may already be
 *   resting on the exchange, and resending means two orders. Honestly return
 *   ackUnknown and let the user verify in the plan order list.
 */
async function replayPerpPlanOrder(
  userId: string,
  clientOrderId: string,
  requestDigest: string,
): Promise<PlacePerpPlanOrderResult> {
  const existing = await db.query.perpPlanOrderRequests.findFirst({
    where: and(
      eq(perpPlanOrderRequests.clientOrderId, clientOrderId),
      eq(perpPlanOrderRequests.userId, userId),
    ),
  });
  if (!existing) return fail(502, 'order_persist_failed');
  if (existing.requestDigest !== requestDigest) {
    console.warn(
      `[perp-plan] idempotency conflict user=${userId} clOrdId=${clientOrderId} ledger=${existing.id}`,
    );
    return fail(409, 'idempotency_conflict');
  }
  console.log(
    `[audit] perp plan idempotent replay user=${userId} ledger=${existing.id} status=${existing.status}`,
  );
  if (existing.status === 'placed' && existing.result) {
    return { ok: true, result: existing.result as PerpPlanOrderResult };
  }
  if (existing.status === 'rejected') {
    // The two "definitely not placed, retryable" kinds that returned 409 on
    // the first send (pre_write_timeout / lock_lost) return 409 on replay too;
    // other reasons 422 (#560)
    return fail(
      rejectedReplayStatus(existing.error),
      existing.error ?? 'order_rejected',
    );
  }
  return { ...fail(502, 'plan_order_ack_unknown'), ackUnknown: true };
}

// ---------- Lists (sync pipeline building blocks) / cancel ----------

/**
 * Order intent snapshot (stored in perp_plan_order_requests.request).
 *
 * Stores only the fields **claiming and completion** need, not a copy of the
 * raw request: storing more would tempt other places to treat it as the
 * authoritative source of "what this order is", while the authoritative
 * source is the ack (result).
 */
export interface PerpPlanIntent {
  symbol: string;
  side: 'buy' | 'sell';
  quantity: string;
  /**
   * The value after tick alignment, actually sent to the exchange (what the
   * read-back compares against)
   */
  triggerPrice: string;
  triggerSource: PerpPlanTriggerSource;
  execution: 'market' | 'limit';
  price?: string;
  reduceOnly: boolean;
  marginMode: 'cross' | 'isolated';
  /**
   * The trigger direction inferred at order time (audit OT-L6). Neither the
   * snapshot nor the exchange read-back carries direction (the adapter's
   * direction is just a placeholder by side); when amending the trigger price
   * only this can detect "the direction flipped" — a "sell when it breaks
   * below 95" stop amended above the current price becomes "sell when it
   * breaks above 97". Old rows lack this field: if unreadable, no validation
   * (consistent with pre-amend behavior).
   */
  triggerDirection?: 'risesTo' | 'fallsTo';
}

/**
 * Numeric equality: both sides are decimal strings, so formatting differences
 * (0.1 vs 0.100) don't count as unequal
 */
export function sameDecimal(
  a: string | undefined,
  b: string | undefined,
): boolean {
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x === y) return true;
  // Last-digit error from contracts ↔ base conversion and tick alignment is
  // absorbed by a relative tolerance; the zero-magnitude case is covered above
  return Math.abs(x - y) <= Math.max(Math.abs(x), Math.abs(y)) * 1e-9;
}

/**
 * The third key's criterion: are the exchange's in-flight order and the order
 * intent in the ledger the same order. Pure function, exported for unit
 * tests.
 *
 * Requires "contract + size + trigger price" all equal. Why not side: Bitget
 * in-flight plan orders in net mode **don't read back side at all** (that's
 * what unknownFields marks); comparing against a type placeholder would judge
 * every claim a mismatch — the key would be useless.
 * The trigger price is the strongest of the three: it's user input aligned
 * directionally to the tick, and the probability of the same account,
 * contract and size also colliding on the same trigger price is negligible.
 */
export function planIntentMatches(
  intent: PerpPlanIntent,
  o: ConditionalOrder,
): boolean {
  return (
    intent.symbol === o.ref.symbol &&
    sameDecimal(intent.quantity, o.request.quantity) &&
    sameDecimal(intent.triggerPrice, o.request.trigger.price)
  );
}

/**
 * Claims in-flight plan orders from the idempotency ledger and backfills the
 * fields the exchange doesn't read back (direction / reduce-only).
 *
 * Two uses combined, because they query the same rows:
 * 1. **Ownership check** — if the ledger has this order, it was placed
 *    through this platform. Unmatched ones are orders the user placed
 *    themselves in the exchange app, which per product decision don't enter
 *    the local snapshot (same basis as the orders table).
 * 2. **Field completion** — Bitget's in-flight plan order endpoint in net mode
 *    doesn't read back side / reduceOnly, and any inference is unreliable; the
 *    ledger stores the original request ack we sent ourselves, the only
 *    trustworthy source. What can't be filled stays honestly empty: showing a
 *    sell-to-close order as "buy to open" is worse than showing no direction.
 *
 * **Dual-key claiming**: a hit on either clientOrderId or the exchange-side
 * planOrderId counts as ours. clientOrderId alone isn't enough — Bitget's
 * place-strategy-order docs state clientOid "Only valid when type=tpsl; not
 * supported for other strategy types"; we place the trigger type, so it has
 * no effect even when sent, and the in-flight list reads back clientOid as an
 * empty string. Under a single-key criterion every Bitget plan order would be
 * dropped as another client's: really resting on the exchange, never visible
 * on the panel, impossible to cancel in-product (cancel needs planOrderId,
 * which only comes from the snapshot table). planOrderId is the identifier
 * the order ack reliably returns, and once booked it becomes the second key.
 *
 * **Ownership ignores status; field completion uses it**. The two criteria
 * must stay separate: an `ack_unknown` order (placement timed out, locally
 * unknown whether placed) appearing in the exchange's in-flight list right
 * now is of course ours — clientOrderId is derived deterministically from
 * (userId, idempotency key), and the exchange can't conjure one up. Judging
 * ownership by `status='placed'` would drop it as another client's, so the
 * user can't see a really resting conditional order on the panel — exactly
 * the one they most need to see. Its side / reduceOnly can't be filled (no
 * result), so leave them honestly empty.
 *
 * **The third key: the order intent snapshot** (audit R11-5). The two keys
 * above fail together in one case: Bitget trigger plan orders don't read back
 * clientOid, and rows stuck at `pending` / `ack_unknown` (placement timed out,
 * or the process crashed at the placeholder step) never got an ack, so
 * planOrderId is empty too — the order really rests on the exchange yet can't
 * be claimed, never visible on the panel, impossible to cancel in-product. So
 * the ledger freezes the submitted parameters **at placeholder time** (the
 * `request` column), and when neither id matches it matches by "same account
 * + same contract + same size + same trigger price" (see planIntentMatches),
 * claiming only on a unique hit; with more than one, better not to claim this
 * round.
 *
 * Existing gap: `ack_unknown` rows stored before 0023 have no intent snapshot
 * and still require the user to verify on the exchange.
 */
export interface PlanLedgerEntry {
  /**
   * The ledger row's idempotency key; the caller writes back the final state
   * by it (see confirmPlanOrderAcked)
   */
  clientOrderId: string;
  side?: 'buy' | 'sell';
  reduceOnly?: boolean;
  /**
   * Margin mode / leverage multiplier declared at order time (unreadable on
   * the exchange side; reasoning at the same-named fields of `perpPlanOrder`
   * in schemas).
   *
   * **One source for both**: taken together from the same ledger row's ack;
   * when the ack is absent, fall back to the intent snapshot — which has only
   * the mode, not the multiplier, so honestly give only the mode. Never stitch
   * across sources "this order's frozen mode + a multiplier from elsewhere"
   * (same basis as the web side's all-or-nothing `orderLeverageBadge`).
   */
  marginMode?: 'cross' | 'isolated';
  leverage?: number;
  /**
   * The ledger row is still at `ack_unknown`: this order actually got placed,
   * and the caller backfills the final state on that basis.
   *
   * The criterion is the **literal status**, not "has a result": a
   * wrapped-up row is `placed` with result still null (the ack wasn't
   * received then and can't be backfilled); using `status==='placed' &&
   * result` as the criterion would re-queue it as pending wrap-up every round
   * (relying on the UPDATE's WHERE matching nothing as fallback), both hiding
   * the fact that it "was wrapped up" and making the logs never show the real
   * pending wrap-up count.
   */
  ackUnknown: boolean;
  /**
   * Which protection legs were **declared** at order time (from the ack's
   * `result.tpsl.attached`).
   *
   * Compared with the `attached` read back from the exchange's in-flight list,
   * it shows whether any leg was silently dropped — the read-back
   * verification on the plan order side, and stronger than the main order's:
   * the main order reads back once after placing, while this checks every
   * sync round.
   *
   * **Only placed rows (with a result) have a value**. ack_unknown rows have
   * no ack, so what was declared is unknown; absent then = unknown, never used
   * to judge "a leg was dropped" (same basis as perpTpslLeg.registered:
   * unknown and false are two different things).
   */
  declaredTpsl?: ('takeProfit' | 'stopLoss')[];
  /**
   * Platform-hosted attached protection (only with carrier='platform'; see
   * indexPlanLedger)
   */
  platformTpsl?: PerpPlanAttachedTpsl;
  /**
   * The OCO group id on the ledger row (the position attach path places one
   * order per leg, two legs in the same group; see perp-position-tpsl.ts).
   * Carried onto the snapshot row so the panel can merge the TP and SL from
   * one attach into one row. After the group is dissolved this column is
   * cleared and it's absent here too — faithfully reflecting that it's now a
   * standalone order.
   */
  ocoGroupId?: string;
  /**
   * The trigger direction inferred at order time (intent snapshot
   * `request.triggerDirection`). Exchange read-backs lack this dimension; it's
   * the only source that can say "is this reduce-only order a TP or an SL".
   */
  triggerDirection?: 'risesTo' | 'fallsTo';
  /** The order's TTL and when it runs out (see planTtlFields) */
  ttl?: PlanTtlFields;
}

type PlanTtlFields = Pick<PerpPlanOrder, 'ttlMinutes' | 'expiresTs'>;

/**
 * A ledger row's TTL as the panel row carries it; undefined = no TTL. Expiry
 * counts from the ledger row's `created_at`, the same basis as the scan that
 * cancels it (perp-plan-ttl.ts)
 */
export function planTtlFields(row: {
  ttlMinutes?: number | null;
  createdAt?: Date;
}): PlanTtlFields | undefined {
  if (!row.ttlMinutes || !row.createdAt) return undefined;
  return {
    ttlMinutes: row.ttlMinutes,
    expiresTs: row.createdAt.getTime() + row.ttlMinutes * 60_000,
  };
}

/**
 * Dual-key claim index: exchange in-flight order → ledger row (a hit = "we
 * placed this")
 */
export interface PlanLedger {
  claim(o: ConditionalOrder): PlanLedgerEntry | undefined;
}

export async function resolvePlanLedger(
  account: { id: string; userId: string },
  open: ConditionalOrder[],
): Promise<PlanLedger> {
  const clientIds = [
    ...new Set(
      open.map((o) => o.clientOrderId).filter((id): id is string => !!id),
    ),
  ];
  const planIds = [
    ...new Set(
      open.map((o) => o.conditionalOrderId).filter((id): id is string => !!id),
    ),
  ];
  const keys: SQL[] = [
    ...(clientIds.length
      ? [inArray(perpPlanOrderRequests.clientOrderId, clientIds)]
      : []),
    ...(planIds.length
      ? [inArray(perpPlanOrderRequests.planOrderId, planIds)]
      : []),
    /**
     * Candidate set for the third key: all `ack_unknown` rows of this
     * account. It uses exactly the reconciliation partial index
     * (perp_plan_order_requests_unknown_idx), so the row count is naturally
     * tiny — only placement timeouts leave them, and they leave the set once
     * claimed.
     *
     * **`pending` deliberately excluded**: that's the normal state "after the
     * placeholder, before the ack", which every order in flight passes through
     * briefly. Putting it into intent matching would let a concurrent sync
     * round claim an order we **haven't placed yet** — and what it claimed
     * could only be a same-parameter order the user placed themselves in the
     * exchange app, writing the wrong planOrderId. Orphan pending rows left by
     * a process crash at the placeholder step are fished out by the
     * reconciliation index for manual verification as usual, not via this
     * automatic claim.
     */
    eq(perpPlanOrderRequests.status, 'ack_unknown'),
  ];
  const rows = await db.query.perpPlanOrderRequests.findMany({
    where: and(
      eq(perpPlanOrderRequests.userId, account.userId),
      // All three keys only recognize this account's ledger rows (#829):
      // clientOrderId / planOrderId are unique only within an exchange, so with
      // several accounts on one exchange, don't claim another account's rows
      // into this round's snapshot
      eq(perpPlanOrderRequests.exchangeAccountId, account.id),
      or(...keys),
    ),
  });
  return indexPlanLedger(rows);
}

/**
 * Ledger rows → three-key claim index (pure function, exported for unit
 * tests).
 */
export function indexPlanLedger(
  rows: {
    clientOrderId: string;
    planOrderId: string | null;
    status: string;
    result: unknown;
    request?: unknown;
    ocoGroupId?: string | null;
    ttlMinutes?: number | null;
    createdAt?: Date;
  }[],
): PlanLedger {
  const byClientId = new Map<string, PlanLedgerEntry>();
  const byPlanId = new Map<string, PlanLedgerEntry>();
  /**
   * Candidates for the third key: outcome-unknown rows matched by neither id
   * (see planIntentMatches)
   */
  const unresolved: { intent: PerpPlanIntent; entry: PlanLedgerEntry }[] = [];
  for (const r of rows) {
    const result = r.result as PerpPlanOrderResult | null;
    const intent = (r.request ?? null) as PerpPlanIntent | null;
    const ackUnknown = r.status === 'ack_unknown';
    // Field completion looks at result (only placed writes result), ownership
    // / wrap-up decisions look at status — the two criteria must stay
    // separate; see the comment on PlanLedgerEntry.ackUnknown.
    // When result is absent fall back to the intent snapshot for side /
    // reduceOnly: those are the original parameters we sent ourselves, not
    // guessed from exchange responses, equally trustworthy (such rows used to
    // be left empty)
    // Margin mode/multiplier go with side, wholly following the same source
    // (see the PlanLedgerEntry comment): the ack has both, the intent snapshot
    // only the mode — the missing half stays honestly empty, never half from
    // the ack and half from the snapshot
    const fields = result
      ? {
          side: result.side,
          reduceOnly: result.reduceOnly,
          ...(result.marginMode ? { marginMode: result.marginMode } : {}),
          ...(result.leverage !== undefined
            ? { leverage: result.leverage }
            : {}),
        }
      : intent
        ? {
            side: intent.side,
            reduceOnly: intent.reduceOnly,
            ...(intent.marginMode ? { marginMode: intent.marginMode } : {}),
          }
        : {};
    // Declared protection legs trust only the ack: the intent snapshot has no
    // converted legs (template conversion happens at the server's order
    // step), and using it as the declared list would conflate "not declared"
    // with "not recorded".
    //
    // **Only the native carrier takes part** (absent treated as native, for
    // compatibility with historical rows from before this column shipped):
    // declaredTpsl's only use is the comparison in toPerpPlanOrder —
    // "declared, but unreadable in the exchange's in-flight list = silently
    // dropped". Platform legs don't rest on the exchange side at all, so being
    // unreadable is their norm; counting them would report every
    // platform-hosted plan order as missing protection.
    const declared =
      result?.tpsl && (result.tpsl.carrier ?? 'native') === 'native'
        ? result.tpsl.attached.map((l) => l.leg)
        : undefined;
    /**
     * The platform-hosted part (plan §7): **carried only when
     * carrier='platform'**.
     *
     * Platform legs don't rest on the exchange side at all, and `o.attached`
     * is always empty — the only data source for that panel cell is this
     * locally frozen declaration. Conversely, the native carrier **doesn't
     * carry it**: there the exchange's reading is authoritative (the user may
     * have changed it in the app), and carrying this local copy would only open
     * a door to "overwriting live values with stale ones".
     */
    const platformTpsl =
      result?.tpsl && result.tpsl.carrier === 'platform'
        ? result.tpsl
        : undefined;
    const ttl = planTtlFields(r);
    const entry: PlanLedgerEntry = {
      clientOrderId: r.clientOrderId,
      ...fields,
      ...(declared?.length ? { declaredTpsl: declared } : {}),
      ...(platformTpsl ? { platformTpsl } : {}),
      ...(r.ocoGroupId ? { ocoGroupId: r.ocoGroupId } : {}),
      // Direction lives only in the intent snapshot (the ack lacks it):
      // independent of where side/reduceOnly come from, taken separately
      ...(intent?.triggerDirection
        ? { triggerDirection: intent.triggerDirection }
        : {}),
      ...(ttl ? { ttl } : {}),
      ackUnknown,
    };
    byClientId.set(r.clientOrderId, entry);
    if (r.planOrderId) byPlanId.set(r.planOrderId, entry);
    if (ackUnknown && !r.planOrderId && intent) {
      unresolved.push({ intent, entry });
    }
  }
  /**
   * Rows already claimed by intent: one ledger row = one order placement, so
   * it can't claim two in-flight orders
   */
  const consumed = new Set<PlanLedgerEntry>();
  return {
    // clientOrderId first: it's the idempotency key, semantically the strongest
    // key; planOrderId second; only when neither id matches fall back to intent
    // matching (the only way out for Bitget trigger + ack_unknown)
    claim: (o) => {
      const byKey =
        (o.clientOrderId ? byClientId.get(o.clientOrderId) : undefined) ??
        byPlanId.get(o.conditionalOrderId);
      if (byKey) return byKey;
      const hits = unresolved.filter(
        (u) => !consumed.has(u.entry) && planIntentMatches(u.intent, o),
      );
      // More than one means give up: claiming the wrong row would permanently
      // write planOrderId onto the wrong row, far worse than "not claimed this
      // round" (there's still a chance next round when parameters don't
      // collide)
      if (hits.length !== 1) return undefined;
      const hit = hits[0] as (typeof unresolved)[number];
      consumed.add(hit.entry);
      console.log(
        `[perp-sync] plan order claimed by intent clOrdId=${hit.entry.clientOrderId} planOrdId=${o.conditionalOrderId} symbol=${o.ref.symbol}`,
      );
      return hit.entry;
    },
  };
}

/**
 * Wraps up "outcome unknown" ledger rows as placed — this order appearing in
 * the exchange's in-flight list is solid proof that it got placed. Without
 * wrap-up the row would lie in the reconciliation index
 * (perp_plan_order_requests_unknown_idx) forever, treated as an open case
 * awaiting manual verification.
 *
 * **planOrderId must be backfilled along with it**: it's the second key of
 * ownership checks (see the plan_order_id comment in the schema). At wrap-up
 * we happen to have the exchange-side id at hand (this order was recognized
 * in the in-flight list); not writing it leaves this row permanently claimable
 * by one key only — once the clientOid key fails (Bitget trigger orders never
 * read it back), the next sync round turns this order into an "other-client
 * order" and drops it: really resting on the exchange, invisible on the
 * panel, impossible to cancel in-product.
 *
 * Forward only, never back (`status='ack_unknown'` as a WHERE condition): a
 * concurrent order ack may have just written it as placed or rejected, and
 * that more accurate verdict shouldn't be overwritten here.
 *
 * Note that wrap-up **can't backfill result** (the first ack wasn't received
 * then and can't be reconstructed). So replays of the same idempotency key
 * still honestly return 502 ackUnknown — "confirmed placed" and "can restore
 * the first ack" are two different things, and papering over the latter with
 * a fabricated ack would be forging trade details. Users wanting to see this
 * order go to the plan order list (where it appears normally after
 * wrap-up).
 *
 * Best-effort throughout: this is reconciliation done on the side; failures
 * only warn, never throw — letting it drag down the whole snapshot sync would
 * leave the user's conditional orders tab stale because one bookkeeping row
 * didn't get written.
 */
export async function confirmPlanOrderAcked(
  acked: { clientOrderId: string; planOrderId: string }[],
): Promise<void> {
  if (acked.length === 0) return;
  let confirmed = 0;
  // Row-by-row UPDATE: each row writes its own planOrderId (the count is
  // naturally tiny — only orders that timed out at placement stay at
  // ack_unknown, and they leave once wrapped up)
  for (const { clientOrderId, planOrderId } of acked) {
    try {
      const updated = await db
        .update(perpPlanOrderRequests)
        .set({ status: 'placed', planOrderId, updatedAt: new Date() })
        .where(
          and(
            eq(perpPlanOrderRequests.clientOrderId, clientOrderId),
            eq(perpPlanOrderRequests.status, 'ack_unknown'),
          ),
        )
        .returning({ id: perpPlanOrderRequests.id });
      confirmed += updated.length;
    } catch (e) {
      console.warn(
        `[perp-sync] confirm ack_unknown plan order failed clOrdId=${clientOrderId}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
  if (confirmed) {
    console.log(
      `[perp-sync] confirmed ${confirmed} ack_unknown plan order(s) as placed (found live on exchange)`,
    );
  }
}

/**
 * Exchange in-flight plan order → panel row.
 *
 * Fields marked in `unknownFields` always follow the ledger; if the ledger
 * lacks them too, **leave empty** rather than taking the type placeholder from
 * `o.request` (that's a fake default direction, and users decide whether to
 * cancel by looking at the list).
 */
export function toPerpPlanOrder(
  exchange: ExchangeId,
  o: ConditionalOrder,
  local:
    | {
        side?: 'buy' | 'sell';
        reduceOnly?: boolean;
        marginMode?: 'cross' | 'isolated';
        leverage?: number;
        declaredTpsl?: ('takeProfit' | 'stopLoss')[];
        platformTpsl?: PerpPlanAttachedTpsl;
        ocoGroupId?: string;
        triggerDirection?: 'risesTo' | 'fallsTo';
        ttl?: PlanTtlFields;
      }
    | undefined,
): PerpPlanOrder {
  const unknown = new Set(o.unknownFields ?? []);
  const side = unknown.has('side') ? local?.side : o.request.side;
  const reduceOnly = unknown.has('reduceOnly')
    ? local?.reduceOnly
    : (o.request.reduceOnly ?? false);
  return {
    planOrderId: o.conditionalOrderId,
    ...(o.clientOrderId ? { clientOrderId: o.clientOrderId } : {}),
    exchange,
    symbol: o.ref.symbol,
    ...(side ? { side } : {}),
    quantity: o.request.quantity,
    triggerPrice: o.request.trigger.price,
    triggerSource: o.request.trigger.source,
    execution: o.request.execution.type,
    ...(o.request.execution.price ? { price: o.request.execution.price } : {}),
    ...(reduceOnly !== undefined ? { reduceOnly } : {}),
    /**
     * Margin mode / multiplier **come only from the ledger**: the exchanges'
     * in-flight plan order endpoints read back neither (see the perpPlanOrder
     * comment in schemas), and `o.request.marginMode` was never populated in
     * either exchange's mapping, so using it as a source would always be
     * absent.
     */
    ...(local?.marginMode ? { marginMode: local.marginMode } : {}),
    ...(local?.leverage !== undefined ? { leverage: local.leverage } : {}),
    ...(o.attached?.takeProfit
      ? { tpTriggerPrice: o.attached.takeProfit.triggerPrice }
      : {}),
    ...(o.attached?.stopLoss
      ? { slTriggerPrice: o.attached.stopLoss.triggerPrice }
      : {}),
    /**
     * Declared, but not readable in the exchange's in-flight list = silently
     * dropped.
     *
     * This comparison holds because both sides' data are at hand:
     * `local.declaredTpsl` is the declared list frozen in the order ack, and
     * `o.attached` is **read back from the exchange this round**. The main
     * order path can only read back once after placing (lists read the local
     * ledger), while this checks every sync round.
     *
     * When `declaredTpsl` is absent it's omitted entirely: that's "don't know
     * what was declared" (ack_unknown rows have no ack), not "nothing was
     * declared" — counting unknown as missing would put false alarms on every
     * timed-out plan order.
     */
    ...(local?.declaredTpsl?.length
      ? (() => {
          const missing = local.declaredTpsl.filter((leg) =>
            leg === 'takeProfit'
              ? !o.attached?.takeProfit
              : !o.attached?.stopLoss,
          );
          return missing.length ? { tpslMissing: missing } : {};
        })()
      : {}),
    ...(o.paused ? { paused: true } : {}),
    ...(o.createdTs ? { createdTs: o.createdTs } : {}),
    // Likewise only the ledger has these: the OCO group id and trigger
    // direction, which the panel's TP/SL column uses to merge the two orders
    // from an attach into one row and mark which is TP and which SL
    ...(local?.ocoGroupId ? { ocoGroupId: local.ocoGroupId } : {}),
    ...(local?.triggerDirection
      ? { triggerDirection: local.triggerDirection }
      : {}),
    /**
     * Platform-hosted attached protection: unreadable on the exchange side
     * (the legs aren't there), so this locally frozen declaration is the only
     * data source for that panel cell. The native carrier doesn't carry it
     * (see indexPlanLedger's platformTpsl).
     */
    ...(local?.platformTpsl ? { tpsl: local.platformTpsl } : {}),
    ...(local?.ttl ?? {}),
  };
}

/**
 * OCO reaping (audit R4-3): one leg no longer in the exchange's in-flight list
 * → cancel the sibling legs of the same group still resting.
 *
 * Called once per perp sync round, with **the full set of exchange in-flight
 * plan orders read this round** as input. Called only when that read is
 * confirmed successful (guaranteed by the caller): on a read failure "not in
 * the list" means nothing, and would cancel all of the user's still-resting
 * protection legs at once.
 *
 * Criteria and fault tolerance:
 * - Only `status='placed'` ledger rows — pending/ack_unknown rows aren't even
 *   known to be placed;
 * - An `OCO_REAP_GRACE_MS` grace period: freshly created legs may not yet
 *   appear in the exchange's in-flight list (propagation delay between the
 *   order ack and the list query), and judging them "gone" then would cancel
 *   a just-placed stop on the spot;
 * - Cancel failures only warn: the next sync round sees the same group and
 *   cancels again.
 *
 * After reaping the group's `oco_group_id` is cleared (**cleared only, not
 * deleted**: the ledger's idempotency semantics rely on the row itself; see
 * the dropPlanSnapshot comment), so processed groups aren't rescanned every
 * round.
 *
 * ## "Not in flight" doesn't mean "triggered" (audit H1, 2026-09-02)
 *
 * A leg vanishing from the in-flight list has two causes with completely
 * opposite consequences:
 * - **Triggered** → the sibling must be canceled, or it would close a
 *   same-side position opened later;
 * - **Canceled** (by the user in this platform, or directly in the exchange
 *   app) → the sibling must stay. "Cancel the TP to let profits run" is the
 *   most common manual action; canceling the SL along with it leaves the
 *   position naked on the spot, with the user getting no notice at all, only
 *   an audit log line.
 *
 * The two look identical in the single "in-flight list" dimension, so reaping
 * **needs positive evidence of a trigger**. The evidence used here is the
 * position snapshot: the group's legs are all `reduceOnly` with size equal to
 * the whole batch remaining, so a real trigger closes the position; if the
 * position is still intact, that leg can't have left by triggering.
 *
 * With insufficient evidence (position still there), don't cancel the
 * sibling, **and don't dissolve the group** either — keep the group and look
 * again every round; reap the remaining legs the moment that side's position
 * goes to zero, no matter which leg left first. This failure direction is
 * deliberate: leaving one extra reduceOnly protection order at worst gets it
 * rejected some day (reduceOnly itself guarantees "no reversed open"); leaving
 * one stop fewer at worst means liquidation. Previously this dissolved the
 * group along the way, treating "the departed leg was canceled" as settled —
 * with other same-side batches it may well have left by triggering, and once
 * dissolved, the sibling stop would forever watch another batch's position.
 *
 * In-product cancel takes another path (cancelPerpPlanOrder dissolves in
 * place): that path **knows for certain** it was the user canceling, so
 * dissolving is right.
 */
const OCO_REAP_GRACE_MS = 60_000;

/**
 * The minimal subset of a plan order request that can tell "which side of the
 * position this leg closes"
 */
function planRequestPositionSide(
  request: unknown,
): 'long' | 'short' | undefined {
  if (!request || typeof request !== 'object') return undefined;
  const side = (request as { side?: unknown }).side;
  if (side === 'sell') return 'long';
  if (side === 'buy') return 'short';
  return undefined;
}

/**
 * Platform legs of a plan order: ledger `placed`, no longer in flight on the
 * exchange side, yet the final state **can't be obtained** — alert once past
 * this duration (alert ② of plan §5, decision D6).
 *
 * Alerting without wrapping up is deliberate: `unknown` may come from "the
 * user canceled in the exchange app and that exchange's final-state endpoint
 * can't answer", or from "already triggered, claiming hasn't run yet". In the
 * former, keeping the legs only leaves a pending that will never come; in the
 * latter, canceling the legs shovels away a real position's protection.
 * Weighing the two harms, better to keep them and have someone take a look.
 */
const PLAN_GONE_UNKNOWN_ALERT_MS = 10 * 60_000;

/**
 * When "this ledger row was first found no longer in flight", for timing the
 * alert above.
 *
 * **In-process best-effort**: timing restarts after an api restart or
 * instance switch, and each instance keeps its own. This only affects when an
 * alert fires, not any wrap-up decision — making it persistent would need a
 * status column on the idempotency ledger, whose discipline is "read only,
 * never change" (see the dropPlanSnapshot comment).
 */
const planGoneSince = new Map<string, number>();

/**
 * **Orphan platform leg reaping** (plan §6 item 2).
 *
 * A plan order's platform legs are pre-built as pending at order time,
 * waiting for the exchange-side trigger. If the user cancels that plan order
 * **in the exchange app**, the in-product cancel cascade is never called — the
 * legs stay pending forever. This isn't just a dirty row: the carrier
 * exclusivity gate counts pending legs as "this side already has platform
 * protection" (decision D4), so from then on the user can't attach any
 * protection on this contract and side, while the UI just says
 * "已有平台监控的保护" (Platform-monitored protection already exists).
 *
 * Same criteria as `reapSpentOcoGroups`, not relaxed by a single word:
 * - **Not in this round's full in-flight set** is necessary, not sufficient;
 * - Ask the exchange for the final state once more
 *   (`getConditionalOrderState`): only an explicit `canceled` cascades to
 *   cancel legs; `triggered` does nothing (wait for claiming to hang the child
 *   order back and the legs to bind to the source and activate); `unknown` /
 *   `live` are always left alone with a timeout alert. **Never use unknown as
 *   canceled**.
 * - Newly stored rows get a 60s grace (same as OCO_REAP_GRACE_MS): the
 *   exchange's in-flight list has visibility delay, and just-placed orders may
 *   not show in it yet.
 *
 * Callers must call it **only when this round's in-flight list was read
 * successfully** (same as reapSpentOcoGroups): on a read failure the full set
 * is empty, and judging by it would cancel all accounts' platform legs at
 * once.
 */
export interface OrphanPlanLegCandidate {
  id: string;
  planOrderId: string;
  symbol: string;
}

/**
 * How candidate rows are picked (exported for real-DB unit tests): rows that
 * **still have pending platform legs not bound to a source order**, with
 * ledger `placed`, `planOrderId` backfilled, and **not in this round's full
 * in-flight set**.
 *
 * The two leg conditions align word for word with `cancelPlanPlatformLegs` —
 * only such legs can be canceled; others (active / bound to a source) mean
 * the plan order triggered and filled long ago and the legs are protecting a
 * real position. Picking them up would only waste an exchange call, and
 * worse, give the code below the illusion that "they can be canceled".
 *
 * Newly stored rows get a 60s grace (same as `OCO_REAP_GRACE_MS`): the
 * exchange's in-flight list has visibility delay, and just-placed orders may
 * not show in it yet, when "not in the list" proves nothing.
 */
export async function orphanPlanLegCandidates(
  exchangeAccountId: string,
  livePlanOrderIds: ReadonlySet<string>,
  now = Date.now(),
): Promise<{ gone: OrphanPlanLegCandidate[]; stillLive: string[] }> {
  const rows = await db
    .selectDistinct({
      id: perpPlanOrderRequests.id,
      planOrderId: perpPlanOrderRequests.planOrderId,
      symbol: perpPlanOrderRequests.symbol,
      createdAt: perpPlanOrderRequests.createdAt,
    })
    .from(perpPlanOrderRequests)
    .innerJoin(
      conditionalOrders,
      eq(conditionalOrders.planRequestId, perpPlanOrderRequests.id),
    )
    .where(
      and(
        eq(perpPlanOrderRequests.exchangeAccountId, exchangeAccountId),
        eq(perpPlanOrderRequests.status, 'placed'),
        isNotNull(perpPlanOrderRequests.planOrderId),
        eq(conditionalOrders.status, 'pending'),
        isNull(conditionalOrders.sourceOrderId),
      ),
    );
  const cutoff = now - OCO_REAP_GRACE_MS;
  const gone: OrphanPlanLegCandidate[] = [];
  const stillLive: string[] = [];
  for (const r of rows) {
    if (!r.planOrderId) continue;
    if (livePlanOrderIds.has(r.planOrderId)) {
      stillLive.push(r.id);
    } else if (r.createdAt.getTime() < cutoff) {
      gone.push({ id: r.id, planOrderId: r.planOrderId, symbol: r.symbol });
    }
  }
  return { gone, stillLive };
}

/**
 * The exchange's final state → what to do with this orphan candidate (pure
 * function, exported for unit tests).
 *
 * This table is all the judgment in this section; it's written as a function
 * so it has a name and can be pinned by unit tests: a missing branch raises no
 * error, it just quietly does the wrong thing on some user's account.
 */
export function orphanPlanLegAction(
  state: 'triggered' | 'canceled' | 'live' | 'unknown',
): 'cancel' | 'ignore' | 'alert' | 'awaitClaim' {
  switch (state) {
    // The user canceled in the exchange app: the legs can never trigger now;
    // wrap up
    case 'canceled':
      return 'cancel';
    /**
     * Triggered: wait for claiming to hang the child order back, then the
     * legs bind to the source and activate. **Canceling them shovels away a
     * real position's protection** — but it **can't wait silently** either
     * (audit fix 2026-09-14): the candidate's ledger is still `placed`,
     * meaning claiming hasn't claimed this child order yet; Bitget's intent
     * matching fails closed forever when the order "triggers within a minute of
     * placing" or "same-parameter candidates aren't unique", at which point the
     * position is open and the legs stay pending forever, and previously this
     * returned ignore with zero alerts on the whole path.
     * Now a separate tier: no wrap-up, alert past the threshold (see
     * alertIfTriggeredUnclaimed).
     */
    case 'triggered':
      return 'awaitClaim';
    // The in-flight list was incomplete this round, the order is actually
    // still resting — not an anomaly
    case 'live':
      return 'ignore';
    /**
     * Can't be determined. **Never use as canceled**: unknown may be
     * "canceled but the exchange can't answer", or "already triggered,
     * claiming hasn't run yet". In the former keeping the legs only leaves a
     * pending that never comes; in the latter canceling shovels away a real
     * position's protection. Keep them and alert.
     */
    default:
      return 'alert';
  }
}

export async function reapOrphanedPlanLegs(args: {
  account: { id: string; userId: string; exchange: ExchangeId };
  credentials: ExchangeCredentials;
  /** Full set of exchange in-flight plan order ids read this round */
  livePlanOrderIds: ReadonlySet<string>;
}): Promise<number> {
  const { account } = args;
  if (!isPerpTradeExchange(account.exchange)) return 0;
  // Check the tier unrelated to the in-flight set first: are
  // placeholder/outcome-unknown ledger rows stuck with legs
  await alertStuckUnackedPlanLegs(account.id);
  const { gone, stillLive } = await orphanPlanLegCandidates(
    account.id,
    args.livePlanOrderIds,
  );
  // Rows still in flight clear their alert timer: they never "vanished"
  for (const id of stillLive) {
    planGoneSince.delete(id);
    planTriggeredUnclaimedSince.delete(id);
  }
  if (gone.length === 0) return 0;

  const client = privateClient(
    account.exchange as PerpTradeExchange,
    args.credentials,
  );
  let canceled = 0;
  try {
    if (!client.getConditionalOrderState) {
      // The exchange can't answer final states = all unknown; only the alert
      // branch applies
      for (const r of gone) alertIfGoneTooLong(r.id, account.id, r.symbol);
      return 0;
    }
    for (const r of gone) {
      const ref = perpRef(account.exchange as PerpTradeExchange, r.symbol);
      const state = await withTimeout(
        client.getConditionalOrderState(ref, r.planOrderId),
        READ_TIMEOUT_MS,
      ).catch((e) => {
        console.warn(
          `[perp-sync] orphan plan leg state unavailable planOrdId=${r.planOrderId}: ${e instanceof Error ? e.message : e}`,
        );
        return 'unknown' as const;
      });
      switch (orphanPlanLegAction(state)) {
        case 'cancel':
          canceled += await cancelPlanPlatformLegs([r.id], 'plan_canceled');
          planGoneSince.delete(r.id);
          planTriggeredUnclaimedSince.delete(r.id);
          break;
        case 'ignore':
          planGoneSince.delete(r.id);
          planTriggeredUnclaimedSince.delete(r.id);
          break;
        case 'awaitClaim':
          planGoneSince.delete(r.id);
          alertIfTriggeredUnclaimed(r.id, account.id, r.symbol);
          break;
        default:
          alertIfGoneTooLong(r.id, account.id, r.symbol);
      }
    }
    return canceled;
  } finally {
    await client.close().catch(() => {});
  }
}

function alertIfGoneTooLong(
  ledgerId: string,
  accountId: string,
  symbol: string,
): void {
  const now = Date.now();
  const since = planGoneSince.get(ledgerId) ?? now;
  planGoneSince.set(ledgerId, since);
  if (now - since <= PLAN_GONE_UNKNOWN_ALERT_MS) return;
  console.error(
    `[ALERT][perp-sync] plan order gone from exchange but outcome unknown planRequest=${ledgerId} account=${accountId} symbol=${symbol} ageSec=${Math.round((now - since) / 1000)} —— 平台腿仍 pending，载体互斥闸门会挡住该方向的补挂`,
  );
}

/**
 * The exchange says this plan order **has triggered** while the ledger is
 * still at `placed` (claiming hasn't claimed the child order) — alert past
 * this duration (audit fix 2026-09-14).
 *
 * This is **the most dangerous silent state** on the whole path: the position
 * is already open, and protection legs are still pending waiting for a ledger
 * advance that will never come. Causes in §8.1: Bitget's intent matching
 * converges on "just vanished this round", and orders that trigger within a
 * minute of placing can't enter the difference; with non-unique
 * same-parameter candidates it also fails closed. The threshold is on the
 * same tier as engine's `PLAN_TRIGGERED_NO_CHILD_ALERT_MS`: claiming either
 * ran or it didn't, and not landing within three minutes means the path is
 * broken.
 */
const PLAN_TRIGGERED_UNCLAIMED_ALERT_MS = 3 * 60_000;
const planTriggeredUnclaimedSince = new Map<string, number>();

function alertIfTriggeredUnclaimed(
  ledgerId: string,
  accountId: string,
  symbol: string,
): void {
  const now = Date.now();
  const since = planTriggeredUnclaimedSince.get(ledgerId) ?? now;
  planTriggeredUnclaimedSince.set(ledgerId, since);
  if (now - since <= PLAN_TRIGGERED_UNCLAIMED_ALERT_MS) return;
  console.error(
    `[ALERT][perp-sync] plan order TRIGGERED on exchange but child order not claimed planRequest=${ledgerId} account=${accountId} symbol=${symbol} ageSec=${Math.round((now - since) / 1000)} —— 仓位可能已开出且没有保护：平台腿仍 pending，认领未把子单认回（意图匹配不唯一 / 挂出后一分钟内触发），需人工核对`,
  );
}

/**
 * Rows whose ledger is stuck at `pending` / `ack_unknown` with legs already
 * pre-built: alert if still not wrapped up past this duration (audit fix
 * 2026-09-14).
 *
 * Legs in these two states used to have **no exit at all**: orphan reaping
 * only takes `placed` rows, and `resolvePlanLedger` only wraps up ack_unknown
 * rows "found in the exchange's in-flight list". If the order really wasn't
 * placed (process crashed after the placeholder, or the ack timed out while
 * the exchange actually rejected), the legs stay pending forever — and the
 * carrier exclusivity gate (decision D4) then permanently blocks attach on
 * that contract and side, with the UI only saying "已有平台监控的保护"
 * (Platform-monitored protection already exists) and the logs all quiet.
 *
 * Alert only, no wrap-up: ack_unknown means "possibly accepted", and
 * auto-canceling the legs would turn a really resting plan order into a naked
 * one (same basis as §4 item 4). The user's self-help path is canceling legs
 * manually in the TP/SL column.
 * Fires only once per process per ledger row: it's a stuck state that won't
 * change on its own, so spamming every round is pointless.
 */
const PLAN_UNACKED_ALERT_MS = 10 * 60_000;
const unackedAlerted = new Set<string>();

export interface UnackedPlanLegCandidate {
  id: string;
  status: string;
  symbol: string;
  createdAt: Date;
}

/** How candidate rows are picked (exported for real-DB unit tests) */
export async function unackedPlanLegCandidates(
  exchangeAccountId: string,
  now = Date.now(),
): Promise<UnackedPlanLegCandidate[]> {
  return db
    .selectDistinct({
      id: perpPlanOrderRequests.id,
      status: perpPlanOrderRequests.status,
      symbol: perpPlanOrderRequests.symbol,
      createdAt: perpPlanOrderRequests.createdAt,
    })
    .from(perpPlanOrderRequests)
    .innerJoin(
      conditionalOrders,
      eq(conditionalOrders.planRequestId, perpPlanOrderRequests.id),
    )
    .where(
      and(
        eq(perpPlanOrderRequests.exchangeAccountId, exchangeAccountId),
        inArray(perpPlanOrderRequests.status, ['pending', 'ack_unknown']),
        eq(conditionalOrders.status, 'pending'),
        isNull(conditionalOrders.sourceOrderId),
        lt(
          perpPlanOrderRequests.createdAt,
          new Date(now - PLAN_UNACKED_ALERT_MS),
        ),
      ),
    );
}

async function alertStuckUnackedPlanLegs(accountId: string): Promise<void> {
  let rows: UnackedPlanLegCandidate[];
  try {
    rows = await unackedPlanLegCandidates(accountId);
  } catch (e) {
    console.warn(
      `[perp-sync] unacked plan leg scan failed account=${accountId}: ${e instanceof Error ? e.message : e}`,
    );
    return;
  }
  for (const r of rows) {
    if (unackedAlerted.has(r.id)) continue;
    unackedAlerted.add(r.id);
    console.error(
      `[ALERT][perp-sync] plan order ledger stuck in ${r.status} with platform legs pending planRequest=${r.id} account=${accountId} symbol=${r.symbol} ageSec=${Math.round((Date.now() - r.createdAt.getTime()) / 1000)} —— 单是否挂上未知，腿不会自动收口；载体互斥闸门会挡住该方向的补挂，需人工核对（用户可在止盈止损栏手动撤腿）`,
    );
  }
}

export async function reapSpentOcoGroups(args: {
  account: { id: string; userId: string; exchange: ExchangeId };
  credentials: ExchangeCredentials;
  /** Full set of exchange in-flight plan order ids read this round */
  livePlanOrderIds: ReadonlySet<string>;
  /**
   * This round's position snapshot: `${symbol}:${side}` → size (summed across
   * margin modes).
   * It's the only **positive evidence** of a trigger — see the H1 section of
   * the method comment. Callers must pass the snapshot actually read this
   * round; passing an empty Map means "all positions are gone" and would
   * cancel every sibling leg.
   */
  positionQty: ReadonlyMap<string, number>;
}): Promise<number> {
  const { account } = args;
  if (!isPerpTradeExchange(account.exchange)) return 0;
  const rows = await db.query.perpPlanOrderRequests.findMany({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, account.id),
      isNotNull(perpPlanOrderRequests.ocoGroupId),
    ),
    columns: {
      id: true,
      ocoGroupId: true,
      planOrderId: true,
      symbol: true,
      status: true,
      createdAt: true,
      request: true,
    },
  });
  if (rows.length === 0) return 0;

  const byGroup = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!r.ocoGroupId) continue;
    const list = byGroup.get(r.ocoGroupId) ?? [];
    list.push(r);
    byGroup.set(r.ocoGroupId, list);
  }

  const cutoff = Date.now() - OCO_REAP_GRACE_MS;
  const survivors: { id: string; symbol: string; planOrderId: string }[] = [];
  const settledGroups: string[] = [];
  // Open a connection only when actually asking the exchange (final state /
  // cancel); every sync round gets here, and most rounds touch no group
  let client: PrivateTradingClient | undefined;
  const clientOf = () => {
    client ??= privateClient(
      account.exchange as PerpTradeExchange,
      args.credentials,
    );
    return client;
  };
  /**
   * Final state of the departed leg (audit re-review):
   * `getConditionalOrderState` asks the exchange directly "did this order
   * trigger or get canceled" — the positive evidence reaping should have; the
   * position snapshot can only answer when that side goes to zero. Any read
   * failure / unrecognized value is unknown, falling back to position
   * evidence; never use unknown as canceled.
   */
  const verdictOf = async (
    symbol: string,
    gone: { planOrderId: string | null }[],
  ): Promise<'triggered' | 'canceled' | 'unknown'> => {
    const c = clientOf();
    if (!c.getConditionalOrderState) return 'unknown';
    const ref = perpRef(account.exchange as PerpTradeExchange, symbol);
    const states = await Promise.all(
      gone.map((l) =>
        l.planOrderId
          ? withTimeout(
              c.getConditionalOrderState?.(ref, l.planOrderId) ??
                Promise.resolve('unknown' as const),
              READ_TIMEOUT_MS,
            ).catch((e) => {
              console.warn(
                `[perp-sync] oco leg state unavailable planOrdId=${l.planOrderId}: ${e instanceof Error ? e.message : e}`,
              );
              return 'unknown' as const;
            })
          : Promise.resolve('unknown' as const),
      ),
    );
    if (states.includes('triggered')) return 'triggered';
    if (states.length > 0 && states.every((st) => st === 'canceled')) {
      return 'canceled';
    }
    return 'unknown';
  };
  try {
    for (const [groupId, legs] of byGroup) {
      /**
       * `triggered` is a final state written by claiming (claim-orders): the
       * exchange-issued child order has already been claimed back by this
       * leg's clOrdId / intent — harder evidence of a trigger than verdictOf.
       * It must count as "settled": otherwise once one leg triggers, the whole
       * group is skipped forever by "some legs not settled" below, and the
       * sibling stop stays on the exchange forever watching another batch.
       */
      const triggered = legs.filter((l) => l.status === 'triggered');
      const placed = legs.filter((l) => l.status === 'placed' && l.planOrderId);
      // Some legs in the group aren't settled (pending/ack_unknown): leave it
      // this round, wait for them to wrap up
      if (placed.length + triggered.length !== legs.length) continue;
      // Groups within the grace period are always skipped (propagation delay;
      // see the method comment)
      if (legs.some((l) => l.createdAt.getTime() > cutoff)) continue;
      const live = placed.filter(
        (l) => l.planOrderId && args.livePlanOrderIds.has(l.planOrderId),
      );
      // All still resting = nothing happened; all gone = the group is done,
      // just clear the marker
      if (triggered.length === 0 && live.length === placed.length) continue;
      if (live.length === 0) {
        settledGroups.push(groupId);
        continue;
      }

      /**
       * Some legs gone, some still resting (audit H1 + re-review). Two layers
       * of evidence, position first, then final state:
       * 1. That side's position is zero → whether the departed leg triggered or
       *    was canceled, the remaining reduceOnly close order has no position
       *    to close, and keeping it can only end in "cutting a new position
       *    later", so cancel.
       * 2. Position still there → ask the exchange's final state: departed by
       *    trigger (it closed its own batch; the rest belong to other batches)
       *    cancel the siblings; canceled (the user canceled the TP in the app)
       *    dissolve in place and keep the siblings; can't answer → do nothing
       *    and look again next round — never use unknown as canceled.
       *    Previously this tier dissolved along the way, treating "the
       *    departed leg was canceled" as settled; once dissolved, its sibling
       *    stop stayed on the exchange forever, watching another batch's
       *    position.
       */
      const symbol = legs[0]?.symbol ?? '';
      const positionSide = legs
        .map((l) => planRequestPositionSide(l.request))
        .find((v): v is 'long' | 'short' => Boolean(v));
      const remainingPosition = positionSide
        ? (args.positionQty.get(`${symbol}:${positionSide}`) ?? 0)
        : (args.positionQty.get(`${symbol}:long`) ?? 0) +
          (args.positionQty.get(`${symbol}:short`) ?? 0);
      if (remainingPosition > 0) {
        const gone = placed.filter(
          (l) => !(l.planOrderId && args.livePlanOrderIds.has(l.planOrderId)),
        );
        // Legs whose child order the ledger already claimed need no exchange
        // query: the claim itself is positive evidence of a trigger
        const verdict =
          triggered.length > 0 ? 'triggered' : await verdictOf(symbol, gone);
        if (verdict === 'canceled') {
          console.log(
            `[audit] oco group dissolved (exchange says leg canceled) account=${account.id} symbol=${symbol} group=${groupId} side=${positionSide ?? 'any'} positionQty=${remainingPosition}; sibling legs kept`,
          );
          settledGroups.push(groupId);
          continue;
        }
        if (verdict !== 'triggered') {
          console.log(
            `[audit] oco group kept (no trigger evidence yet) account=${account.id} symbol=${symbol} group=${groupId} side=${positionSide ?? 'any'} positionQty=${remainingPosition}; re-evaluate next round`,
          );
          continue;
        }
        console.log(
          `[audit] oco leg triggered (exchange state) account=${account.id} symbol=${symbol} group=${groupId}; position ${remainingPosition} remains (other lots), canceling ${live.length} sibling(s)`,
        );
      }
      settledGroups.push(groupId);

      for (const l of live) {
        if (l.planOrderId) {
          survivors.push({
            id: l.id,
            symbol: l.symbol,
            planOrderId: l.planOrderId,
          });
        }
      }
    }
    if (settledGroups.length === 0) return 0;

    let canceled = 0;
    if (survivors.length) {
      const trading = clientOf();
      for (const s of survivors) {
        try {
          await withTimeout(
            trading.cancelConditionalOrder(
              perpRef(account.exchange as PerpTradeExchange, s.symbol),
              s.planOrderId,
            ),
            READ_TIMEOUT_MS,
          );
          canceled += 1;
          console.log(
            `[audit] oco sibling canceled account=${account.id} symbol=${s.symbol} planOrdId=${s.planOrderId}`,
          );
        } catch (e) {
          // Already triggered / canceled count as done too (no longer in
          // flight anyway); the rest are left for the next round
          if (e instanceof OrderGoneError) continue;
          console.warn(
            `[perp-sync] oco sibling cancel failed planOrdId=${s.planOrderId}: ${e instanceof Error ? e.message : e}`,
          );
        }
        await dropPlanSnapshot(account.id, s.planOrderId);
      }
    }
    await db
      .update(perpPlanOrderRequests)
      .set({ ocoGroupId: null, updatedAt: new Date() })
      .where(
        and(
          eq(perpPlanOrderRequests.exchangeAccountId, account.id),
          inArray(perpPlanOrderRequests.ocoGroupId, settledGroups),
        ),
      );
    return canceled;
  } finally {
    await client?.close().catch(() => {});
  }
}
/**
 * "Positionless" must be observed continuously for this long before reaping.
 *
 * This one specifically guards the **position read**: if a transient empty
 * list from `getPositions` were taken as "the position is gone", what gets
 * canceled is a real position's stop-loss, leaving the user naked on the spot
 * — the one mistake this repo can least afford ("leaving one extra reduceOnly
 * protection order at worst gets it rejected some day; leaving one stop fewer
 * at worst means liquidation"; see the OCO_REAP_GRACE_MS comment). So the
 * first round only records without acting; **at least two independent
 * position reads** must both say none before that "none" is accepted.
 *
 * The two rounds needn't come from the same instance: the timer lives in
 * Redis (see `positionlessSinceKey`), and any round reading a position on
 * that side resets it, so the invariant "every position read in the window
 * said none" holds across instances too.
 */
const POSITIONLESS_CONFIRM_MS = 90_000;

/**
 * Ledger row id → the start of "continuously observed positionless on that
 * side", **stored in Redis**.
 *
 * ⚠️ Cross-process contract. This is **not the same thing** as the in-process
 * timers `planGoneSince` / `planTriggeredUnclaimedSince`; don't change it
 * back to a Map following them: those two only decide when an alert fires,
 * and restarting their timing at most makes someone see it later; **this one
 * gates an action**.
 *
 * Under multiple instances an in-process timer isn't "a round or two late" but
 * **never accumulates**: sync rounds rotate across instances (the scheduled
 * scan grabs the Redis leader lock, whoever wins scans; panel polling goes to
 * whichever instance it hits), each instance keeps its own, and none ever
 * reaches `POSITIONLESS_CONFIRM_MS` — reaping silently stops, and what it
 * covers is exactly the complaint of "after the stop-loss closed the
 * position, the leftover reduceOnly TP closed the user's later same-side
 * position". The first rolling deploy would hit it.
 *
 * Redis rather than "a ledger column": the close lock (`lock:close:*`) is
 * already the same cross-process approach, while a column would need a
 * migration (the lesson of the `orders` table-locking rewrite is still fresh;
 * see migration 0019's downtime window), and this timer doesn't merit a
 * downtime.
 */
export function positionlessSinceKey(ledgerId: string): string {
  return `perp-sync:positionless:${ledgerId}`;
}

/**
 * Max lifetime of a timer key, word for word the same basis as the
 * pre-change in-process prune: a start older than this is void and timing
 * restarts. Voiding errs in the safe direction (just observe two more
 * rounds).
 */
const POSITIONLESS_PRUNE_MS = 60 * 60_000;

/**
 * Wait cap per Redis operation: Redis jitter must not slow the whole sync
 * round (same value as lock.ts)
 */
const POSITIONLESS_REDIS_TIMEOUT_MS = 2_000;

/**
 * **Degraded storage** when Redis can't be read: used only when this round's
 * read throws, with the same basis as the pre-change in-process timer. The
 * degraded direction is still safe — each instance keeping its own can only
 * make reaping trigger **later**, never act early, which is the whole reason
 * it dares to fail open here.
 */
const positionlessSinceLocal = new Map<string, number>();

/**
 * When this process last **saw a position for this leg**.
 *
 * It takes no part in timing and does one thing only: **correct a dirty
 * shared timer**. Resetting goes through `DEL`, and `DEL` can fail (a Redis
 * blip); after a failure the key keeps a start earlier than "there clearly
 * was a position just now", and the next round hitting a transient empty list
 * from `getPositions` would immediately judge "positionless continuously for
 * 90s" — exactly what this gate is meant to stop. This process saw that "has
 * position" with its own eyes, so it restarts the shared start in place.
 *
 * It can only correct, never veto: a freshly started instance has an empty
 * table, and letting it veto would push timing back to in-process.
 */
const positionSeenAt = new Map<string, number>();

/**
 * "Should the shared start be trusted" (pure function, exported for unit
 * tests).
 *
 * `dirty` = the shared start is earlier than the "has position" this process
 * saw itself → that reset never reached Redis, the timer is dirty; treat it
 * as no timer and restart in place.
 */
export function positionlessStreakStart(args: {
  /** Start on Redis; undefined = no timer */
  shared: number | undefined;
  /**
   * When this process last saw a position; undefined = never seen
   */
  positionSeenAt: number | undefined;
}): { since: number | undefined; dirty: boolean } {
  const { shared, positionSeenAt: seen } = args;
  if (shared === undefined) return { since: undefined, dirty: false };
  if (seen !== undefined && seen > shared) {
    return { since: undefined, dirty: true };
  }
  return { since: shared, dirty: false };
}

/**
 * Parses each entry of the `MGET` result into a timer start (pure function,
 * exported for unit tests).
 *
 * **Missing ones must parse to "none", not 0**: `Number(null)` and
 * `Number('')` are both `0`, and 0 is a valid millisecond timestamp — `now -
 * 0` is always greater than the confirmation duration, so a leg seen for the
 * first time would be canceled on the spot, and the "first round only
 * observes" gate would fail completely. That's exactly how the OKX demo
 * trading smoke test went red on 2026-09-17: three just-placed legs were all
 * canceled in the first round. So only **non-empty strings** that parse to a
 * **positive number** are accepted.
 */
export function parsePositionlessClock(
  ids: readonly string[],
  vals: readonly (string | null)[],
): Map<string, number> {
  const out = new Map<string, number>();
  ids.forEach((id, i) => {
    const raw = vals[i];
    if (typeof raw !== 'string' || raw === '') return;
    const v = Number(raw);
    if (Number.isFinite(v) && v > 0) out.set(id, v);
  });
  return out;
}

/**
 * This round's timer read/write handle (on a Redis read failure the whole
 * round degrades to the in-process Map)
 */
interface PositionlessClock {
  /** This leg's timer start */
  since(id: string): number | undefined;
  /**
   * Record the start. `restart` = overwrite (correcting a dirty timer);
   * otherwise `NX`, not overriding an earlier arrival's start
   */
  mark(id: string, at: number, restart?: boolean): Promise<void>;
  /** Reset (position on that side / already reaped) */
  clear(id: string): Promise<void>;
  /**
   * This round couldn't read the shared timer (`since` is the in-process
   * copy): a reset must still go to Redis, see `positionlessResetClears`
   */
  degraded: boolean;
}

/**
 * Does a "position seen" round have to clear the timer (#1587)? The rule
 * below ("both paths must hit Redis, degraded or not") as the reset branch
 * applies it.
 *
 * #1584 skipped the write when there's nothing to clear — no timer running
 * (`since` undefined) and no stale shared start (`dirty`) — so a leg whose
 * position is there doesn't cost a Redis `DEL` every round. But in a
 * degraded round `since` is the in-process copy and `dirty` can't be known
 * (the shared value wasn't read), so both are blank exactly when the key may
 * still hold a start: the skip left it there, and after a restart (in-process
 * correction gone) one momentary empty read turned that old start into "no
 * position for 90s" and reaped a live stop. Degraded rounds always clear.
 */
export function positionlessResetClears(args: {
  since: number | undefined;
  dirty: boolean;
  degraded: boolean;
}): boolean {
  return args.degraded || args.since !== undefined || args.dirty;
}

/**
 * Reset: **both paths must hit Redis**, degraded or not.
 *
 * Degradation only means "this round can't read the shared timer", not "the
 * shared timer doesn't exist" — the key is very likely still there, and what
 * this round saw is **a position**. Deleting only the in-process copy and
 * leaving the start on Redis makes it a dirty start nobody knows to void:
 * this process can still correct it via `positionSeenAt`, but other instances
 * reading it would go straight to canceling. Reset is the safety-critical
 * direction and can't be downgraded along with the degradation.
 *
 * By contrast, `mark` **writes only in-process** when degraded: if we can't
 * even read, we shouldn't conjure up a start on the shared timer that other
 * instances would take as real. The asymmetry is deliberate; both directions
 * are "rather reap late".
 */
async function clearPositionlessClock(id: string): Promise<void> {
  try {
    await withTimeout(
      redis.del(positionlessSinceKey(id)),
      POSITIONLESS_REDIS_TIMEOUT_MS,
    );
  } catch (e) {
    // A start that couldn't be cleared is corrected by positionSeenAt as a
    // fallback (see that Map's comment)
    console.warn(
      `[perp-sync] positionless clock clear failed planRequest=${id}: ${e instanceof Error ? e.message : e}`,
    );
  }
  positionlessSinceLocal.delete(id);
}

async function positionlessClock(
  ids: string[],
  now: number,
): Promise<PositionlessClock> {
  // Both in-process tables are pruned here: entries written during a
  // degradation window are never touched by clear after Redis recovers (that
  // leg uses the shared timer from then on), and only periodic pruning can
  // drop them
  for (const [id, at] of positionSeenAt) {
    if (now - at > POSITIONLESS_PRUNE_MS) positionSeenAt.delete(id);
  }
  for (const [id, at] of positionlessSinceLocal) {
    if (now - at > POSITIONLESS_PRUNE_MS) positionlessSinceLocal.delete(id);
  }
  let shared: Map<string, number> | undefined;
  try {
    const vals = await withTimeout(
      redis.mget(...ids.map(positionlessSinceKey)),
      POSITIONLESS_REDIS_TIMEOUT_MS,
    );
    shared = parsePositionlessClock(ids, vals);
  } catch (e) {
    console.warn(
      `[perp-sync] positionless clock read failed, falling back to in-process timing: ${e instanceof Error ? e.message : e}`,
    );
  }
  if (!shared) {
    return {
      since: (id) => positionlessSinceLocal.get(id),
      mark: async (id, at) => {
        positionlessSinceLocal.set(id, at);
      },
      clear: clearPositionlessClock,
      degraded: true,
    };
  }
  const snapshot = shared;
  return {
    since: (id) => snapshot.get(id),
    mark: async (id, at, restart) => {
      const key = positionlessSinceKey(id);
      try {
        await withTimeout(
          restart
            ? redis.set(key, String(at), 'PX', POSITIONLESS_PRUNE_MS)
            : redis.set(key, String(at), 'PX', POSITIONLESS_PRUNE_MS, 'NX'),
          POSITIONLESS_REDIS_TIMEOUT_MS,
        );
      } catch (e) {
        // Failing to record only restarts timing from the next round — reaping
        // late, never early
        console.warn(
          `[perp-sync] positionless clock mark failed planRequest=${id}: ${e instanceof Error ? e.message : e}`,
        );
      }
    },
    clear: clearPositionlessClock,
    degraded: false,
  };
}

/**
 * **无仓保护腿收割** (**positionless protection leg reaping**): a `reduceOnly`
 * plan order whose side of the position it would close is already zero →
 * cancel.
 *
 * ## Why OCO reaping doesn't cover it (the cause of this complaint)
 * `reapSpentOcoGroups` scans by `oco_group_id`, and **groups are only created
 * when one attach places two legs at once** (`legs.length > 1` in
 * `attachPerpPositionTpsl`; the comment on the `oco_group_id` column in the
 * schema also says "single-leg placements don't join a group"). So the legs
 * placed by several of the most common paths are entirely outside the
 * reaper's view:
 * - attaching once with an SL-only template, then adding a TP later (both
 *   attaches **single-leg each**);
 * - re-placing a TP alone after it was canceled (that re-place has
 *   `legs.length === 1`);
 * - canceling one leg in-product — `dissolveOcoGroup` dissolves the rest of
 *   the group in place, and the remaining legs are groupless from then on;
 * - `reduceOnly` plan orders placed directly from the conditional orders
 *   panel (no sibling legs to begin with).
 *
 * After the SL closes the position, these legs keep resting on the exchange
 * as is. `reduceOnly` only guarantees "no reversed open" and **can't stop
 * them from closing a same-side position opened later**: the user opens again,
 * last round's leftover TP still waits at the old price, and the first touch
 * closes the new position — the user sees a close they never set. That's
 * exactly the consequence described in the `oco_group_id` comment, except
 * previously only grouped legs escaped it. In-product closes don't
 * cascade-cancel protection legs either (`closePerpPosition` only clears
 * ordinary orders that would self-trade), so "position closed manually, TP/SL
 * still resting" goes through this reaping too.
 *
 * ## Criteria (stricter than OCO reaping: there's no "sibling leg left"
 * precondition here)
 * 1. The leg is **still in this round's full in-flight set** — ones not in it
 *    already triggered or were canceled, irrelevant here;
 * 2. Ledger `placed` and `request.reduceOnly === true`. Only a reduce-only
 *    order with nothing to reduce is an orphan; **an opening order with no
 *    position is the normal state** and must never be touched;
 * 3. That side's position is 0 in the snapshot **actually read this round**
 *    (direction inferred from the intent snapshot's side: reduceOnly sell
 *    closes long, buy closes short; if direction can't be determined, both
 *    sides of the contract must be 0);
 * 4. Stored longer ago than `OCO_REAP_GRACE_MS`: the in-flight list has
 *    visibility delay, and just-placed orders may not show in it yet, when
 *    "not in the list / position mismatch" proves nothing;
 * 5. "Positionless" observed continuously for `POSITIONLESS_CONFIRM_MS` (see
 *    that constant's comment).
 *
 * Callers must call it **only when this round's in-flight list was read
 * successfully** (same as `reapSpentOcoGroups`), and `positionQty` must be the
 * position snapshot actually read this round: on a read failure both sets are
 * empty, and judging by them would cancel all of the user's still-resting
 * protection legs at once.
 *
 * `getConditionalOrderState` isn't asked: the evidence here isn't "what
 * happened to that leg" but "there's no position on this side" — the leg
 * still being in flight is a precondition, and its final state has nothing to
 * say.
 */
export interface PositionlessLegCandidate {
  /** Ledger row id (key of the timer map) */
  id: string;
  planOrderId: string;
  symbol: string;
  /**
   * Which side of the position this leg closes; undefined when the intent
   * snapshot can't tell (then both sides must be 0 to reap)
   */
  positionSide: 'long' | 'short' | undefined;
  /**
   * Margin mode from the intent snapshot; with positionSide it names the
   * position this leg protected, which is the notification's thread
   * (protectionThreadKey). undefined when the snapshot is missing
   */
  marginMode: 'cross' | 'isolated' | undefined;
  /**
   * Trigger price from the intent snapshot, used only to identify "which one
   * was canceled" in notifications; omitted if missing
   */
  triggerPrice: string | undefined;
}

/**
 * How candidate rows are picked (exported for real-DB unit tests).
 *
 * The scan set is narrowed by `planOrderId ∈ this round's full in-flight
 * set`, not "all placed rows of this account": the latter grows linearly with
 * account history and runs every sync round; the in-flight set is a small set
 * of a few dozen, and it hits `perp_plan_order_requests_plan_order_id_idx`
 * exactly.
 */
export async function positionlessProtectionCandidates(
  exchangeAccountId: string,
  livePlanOrderIds: ReadonlySet<string>,
  now = Date.now(),
): Promise<PositionlessLegCandidate[]> {
  const live = [...livePlanOrderIds];
  if (live.length === 0) return [];
  const rows = await db.query.perpPlanOrderRequests.findMany({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, exchangeAccountId),
      eq(perpPlanOrderRequests.status, 'placed'),
      inArray(perpPlanOrderRequests.planOrderId, live),
      lt(perpPlanOrderRequests.createdAt, new Date(now - OCO_REAP_GRACE_MS)),
    ),
    columns: { id: true, planOrderId: true, symbol: true, request: true },
  });
  const out: PositionlessLegCandidate[] = [];
  for (const r of rows) {
    if (!r.planOrderId) continue;
    // Only reduce-only orders can become orphans; when the intent snapshot is
    // missing (old rows), **don't recognize** — rather miss a reap
    if (!planRequestReduceOnly(r.request)) continue;
    out.push({
      id: r.id,
      planOrderId: r.planOrderId,
      symbol: r.symbol,
      positionSide: planRequestPositionSide(r.request),
      marginMode: planRequestMarginMode(r.request),
      triggerPrice: planRequestTriggerPrice(r.request),
    });
  }
  return out;
}

/**
 * Margin mode from the intent snapshot (only for the notification's thread;
 * omitted if unrecognizable)
 */
function planRequestMarginMode(
  request: unknown,
): 'cross' | 'isolated' | undefined {
  if (!request || typeof request !== 'object') return undefined;
  const mode = (request as { marginMode?: unknown }).marginMode;
  return mode === 'cross' || mode === 'isolated' ? mode : undefined;
}

/**
 * `reduceOnly` from the intent snapshot; anything unrecognizable counts as
 * false (see the comment on candidate picking)
 */
function planRequestReduceOnly(request: unknown): boolean {
  if (!request || typeof request !== 'object') return false;
  return (request as { reduceOnly?: unknown }).reduceOnly === true;
}

/**
 * Trigger price from the intent snapshot (only for notification copy; omitted
 * if unrecognizable)
 */
function planRequestTriggerPrice(request: unknown): string | undefined {
  if (!request || typeof request !== 'object') return undefined;
  const px = (request as { triggerPrice?: unknown }).triggerPrice;
  return typeof px === 'string' && px ? px : undefined;
}

/**
 * What to do with this candidate (pure function, exported for unit tests).
 *
 * It's a named function because the boundaries of these three tiers are all
 * the judgment in this section: drop the `observe` tier and one transient
 * empty position cancels the user's live stop-loss, without any error.
 */
export function positionlessLegAction(args: {
  /**
   * Remaining position on that side (sum of both sides of the contract when
   * direction can't be determined)
   */
  positionQty: number;
  /**
   * How long "positionless" has been observed continuously; undefined = first
   * seen this round
   */
  positionlessForMs: number | undefined;
}): 'cancel' | 'observe' | 'reset' {
  // Position still there: this leg is protecting it; reset the timer
  if (args.positionQty > 0) return 'reset';
  if (args.positionlessForMs === undefined) return 'observe';
  return args.positionlessForMs >= POSITIONLESS_CONFIRM_MS
    ? 'cancel'
    : 'observe';
}

/**
 * The candidates whose position side has been seen empty for
 * `POSITIONLESS_CONFIRM_MS` across sync rounds (`positionlessLegAction`):
 * the "observe, then confirm" rule every positionless reaper shares — the
 * exchange-side plan legs here and the platform legs of a closed position
 * (#1583). One transient empty read only starts the timer; a round that sees
 * the position again resets it.
 *
 * `positionQty`: this round's snapshot, `${symbol}:${side}` → size summed
 * across margin modes; a candidate without a side needs both sides empty.
 * Timers are keyed by candidate id (shared through Redis, in-process when it
 * can't be read).
 */
export async function positionlessConfirmed<
  C extends {
    id: string;
    symbol: string;
    positionSide?: 'long' | 'short' | undefined;
  },
>(
  candidates: readonly C[],
  positionQty: ReadonlyMap<string, number>,
  now: number,
): Promise<C[]> {
  if (!candidates.length) return [];
  const clock = await positionlessClock(
    candidates.map((c) => c.id),
    now,
  );
  const doomed: C[] = [];
  for (const c of candidates) {
    const qty = c.positionSide
      ? (positionQty.get(`${c.symbol}:${c.positionSide}`) ?? 0)
      : (positionQty.get(`${c.symbol}:long`) ?? 0) +
        (positionQty.get(`${c.symbol}:short`) ?? 0);
    const { since, dirty } = positionlessStreakStart({
      shared: clock.since(c.id),
      positionSeenAt: positionSeenAt.get(c.id),
    });
    switch (
      positionlessLegAction({
        positionQty: qty,
        positionlessForMs: since === undefined ? undefined : now - since,
      })
    ) {
      case 'reset':
        // Record "position seen" before resetting: crashing in between leaves a
        // timer that observes two extra rounds; the other way round (reset
        // first, then record) leaves a dirty start nobody knows to void
        positionSeenAt.set(c.id, now);
        // Nothing to clear when no timer runs and no stale shared start is
        // left (the usual round of a leg whose position is there): no Redis
        // write per leg per round — except a degraded round, which can't
        // know that (#1587, positionlessResetClears)
        if (
          positionlessResetClears({ since, dirty, degraded: clock.degraded })
        ) {
          await clock.clear(c.id);
        }
        break;
      case 'observe':
        // `dirty` = the shared start is one last round failed to clear; it must
        // be overwritten, not NX
        if (since === undefined) await clock.mark(c.id, now, dirty);
        break;
      default:
        doomed.push(c);
    }
  }
  return doomed;
}

/** A reaped candidate's timers go with it (see positionlessConfirmed) */
export async function forgetPositionless(id: string): Promise<void> {
  await clearPositionlessClock(id);
  positionSeenAt.delete(id);
}

export async function reapPositionlessProtectionLegs(args: {
  /**
   * `simulated` is only for notifications (position-level events take the
   * account's current value)
   */
  account: {
    id: string;
    userId: string;
    exchange: ExchangeId;
    simulated: boolean;
  };
  credentials: ExchangeCredentials;
  /** Full set of exchange in-flight plan order ids read this round */
  livePlanOrderIds: ReadonlySet<string>;
  /**
   * This round's position snapshot: `${symbol}:${side}` → size (summed across
   * margin modes)
   */
  positionQty: ReadonlyMap<string, number>;
}): Promise<number> {
  const { account } = args;
  if (!isPerpTradeExchange(account.exchange)) return 0;
  const now = Date.now();
  const candidates = await positionlessProtectionCandidates(
    account.id,
    args.livePlanOrderIds,
    now,
  );
  if (candidates.length === 0) return 0;
  const doomed = await positionlessConfirmed(candidates, args.positionQty, now);
  if (doomed.length === 0) return 0;

  const client = privateClient(
    account.exchange as PerpTradeExchange,
    args.credentials,
  );
  let canceled = 0;
  try {
    for (const c of doomed) {
      /**
       * "This round really canceled it" and "it was no longer in flight
       * anyway" must be recorded separately: only the former is something the
       * user should be notified of. The notification sits outside the try also
       * so that if it throws, it isn't taken as a cancel failure — which would
       * also skip the group dissolve and snapshot delete below.
       */
      let justCanceled = false;
      try {
        await withTimeout(
          client.cancelConditionalOrder(
            perpRef(account.exchange as PerpTradeExchange, c.symbol),
            c.planOrderId,
          ),
          READ_TIMEOUT_MS,
        );
        justCanceled = true;
        canceled += 1;
        console.log(
          `[audit] positionless protection leg canceled account=${account.id} symbol=${c.symbol} side=${c.positionSide ?? 'any'} planOrdId=${c.planOrderId}`,
        );
      } catch (e) {
        // Already triggered / canceled count as done too (no longer in flight
        // anyway); the rest are left for the next round, timer not reset
        if (!(e instanceof OrderGoneError)) {
          console.warn(
            `[perp-sync] positionless leg cancel failed planOrdId=${c.planOrderId}: ${e instanceof Error ? e.message : e}`,
          );
          continue;
        }
      }
      /**
       * Notify only for **the one actually canceled**.
       *
       * Why OCO sibling reaping doesn't notify is in the comment on
       * notifyProtectionLegReaped: there, the canceled one is the other half of
       * the pair the user was just notified about executing, so voiding it is
       * within their expectations; here, the canceled one is an order they
       * think is still resting (most likely the TP added separately later), and
       * canceling it silently means the user just finds it gone out of nowhere
       * next time they open the panel.
       *
       * The `OrderGoneError` branch doesn't notify: that order was no longer in
       * flight anyway, and nothing happened that they need to know about.
       * Sending itself swallows exceptions (safeEmit), so it can't drag down
       * reaping.
       */
      if (justCanceled) {
        await notifyProtectionLegReaped({
          userId: account.userId,
          exchangeAccountId: account.id,
          exchange: account.exchange,
          simulated: account.simulated,
          symbol: c.symbol,
          planOrderId: c.planOrderId,
          positionSide: c.positionSide,
          marginMode: c.marginMode,
          triggerPrice: c.triggerPrice,
        });
      }
      await forgetPositionless(c.id);
      /**
       * If this leg still has a group, the group's remaining legs are most
       * likely also in doomed this round (same side's position, same
       * snapshot). Dissolving keeps OCO reaping from seeing "one leg not in
       * flight, one still resting" next round — that path would query final
       * states and run a completely unrelated judgment.
       */
      await db
        .update(perpPlanOrderRequests)
        .set({ ocoGroupId: null, updatedAt: new Date() })
        .where(eq(perpPlanOrderRequests.id, c.id))
        .catch(() => {});
      await dropPlanSnapshot(account.id, c.planOrderId);
    }
    return canceled;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Our exchange-side protective plan orders of a position side that **Hoko's
 * own close just flattened** — cancel them right after the close.
 *
 * Demo 2026-11-22 (Bitget, ETH long): a market close-all through Hoko left the
 * TP and SL dragged out on the chart (native reduce-only trigger orders)
 * resting until `reapPositionlessProtectionLegs` took them 2.5 and 4 minutes
 * later. In that window a new same-side position is closed by them — the
 * exact complaint the reaper exists for. The platform legs of that side were
 * already canceled at once (`cancelPerpLegsAfterPositionClosed`); the native
 * ones waited for two sync rounds.
 *
 * Runs after the close has answered (see `ClosePerpOpts` in perp-order), so
 * the leftover window is the few seconds the cancels take, not two sync
 * rounds.
 *
 * Why skipping the reaper's 90s confirmation is safe here: that window guards
 * against **one transient empty position read** canceling a live stop. The
 * caller only gets here with stronger evidence — our own close order read
 * back filled for the whole held quantity, **and** a live position read after
 * it showing that side flat (`perpSideFlatAfterClose`) — the same evidence the
 * platform-leg cancel already acts on.
 *
 * Scope, deliberately narrow: ledger rows of this account and contract in
 * `placed`, reduce-only, on this side (a reduce-only sell closes a long);
 * margin mode must match when both are known. Anything unrecognizable stays
 * for the reaper. No notification: the user just closed the position
 * themselves, and the reaper's notification is for a cancel they didn't ask
 * for. Never throws; returns how many were canceled.
 */
export async function cancelPlanLegsAfterPositionClosed(args: {
  credentials: ExchangeCredentials;
  account: { id: string; exchange: ExchangeId };
  symbol: string;
  positionSide: 'long' | 'short';
  marginMode?: 'cross' | 'isolated' | undefined;
}): Promise<number> {
  const { account } = args;
  if (!isPerpTradeExchange(account.exchange)) return 0;
  const rows = await db.query.perpPlanOrderRequests
    .findMany({
      where: and(
        eq(perpPlanOrderRequests.exchangeAccountId, account.id),
        eq(perpPlanOrderRequests.symbol, args.symbol),
        eq(perpPlanOrderRequests.status, 'placed'),
      ),
      columns: { id: true, planOrderId: true, request: true },
    })
    .catch((e) => {
      console.warn(
        `[perp] plan legs after full close: ledger read failed account=${account.id} symbol=${args.symbol}, left to the sync reaper: ${e instanceof Error ? e.message : e}`,
      );
      return [];
    });
  const doomed = closedSidePlanLegs(rows, args);
  if (doomed.length === 0) return 0;
  const client = privateClient(
    account.exchange as PerpTradeExchange,
    args.credentials,
  );
  let canceled = 0;
  // In parallel: each cancel is its own round trip, and the window this
  // closes is "the legs are still live after the position is gone"
  const cancelOne = async (c: { id: string; planOrderId: string }) => {
    try {
      await withTimeout(
        client.cancelConditionalOrder(
          perpRef(account.exchange as PerpTradeExchange, args.symbol),
          c.planOrderId,
        ),
        READ_TIMEOUT_MS,
      );
      canceled += 1;
      console.log(
        `[audit] plan leg canceled after full close account=${account.id} symbol=${args.symbol} side=${args.positionSide} planOrdId=${c.planOrderId}`,
      );
    } catch (e) {
      // Already triggered / canceled = no longer in flight: done too. Anything
      // else stays for the reaper (its timer is untouched)
      if (!(e instanceof OrderGoneError)) {
        console.warn(
          `[perp] plan leg cancel after full close failed planOrdId=${c.planOrderId}, left to the sync reaper: ${e instanceof Error ? e.message : e}`,
        );
        return;
      }
    }
    // Same bookkeeping as the reaper's: timer, OCO marker, snapshot
    await forgetPositionless(c.id).catch(() => {});
    await db
      .update(perpPlanOrderRequests)
      .set({ ocoGroupId: null, updatedAt: new Date() })
      .where(eq(perpPlanOrderRequests.id, c.id))
      .catch(() => {});
    await dropPlanSnapshot(account.id, c.planOrderId).catch(() => {});
  };
  try {
    await Promise.all(doomed.map(cancelOne));
  } finally {
    await client.close().catch(() => {});
  }
  return canceled;
}

/**
 * Which ledger rows `cancelPlanLegsAfterPositionClosed` cancels (pure, for
 * unit tests)
 */
export function closedSidePlanLegs(
  rows: readonly {
    id: string;
    planOrderId: string | null;
    request: unknown;
  }[],
  closed: {
    positionSide: 'long' | 'short';
    marginMode?: 'cross' | 'isolated' | undefined;
  },
): { id: string; planOrderId: string }[] {
  const out: { id: string; planOrderId: string }[] = [];
  for (const r of rows) {
    if (!r.planOrderId) continue;
    if (!planRequestReduceOnly(r.request)) continue;
    if (planRequestPositionSide(r.request) !== closed.positionSide) continue;
    const mode = planRequestMarginMode(r.request);
    if (mode && closed.marginMode && mode !== closed.marginMode) continue;
    out.push({ id: r.id, planOrderId: r.planOrderId });
  }
  return out;
}

export type PerpPlanMutationResult = { ok: true } | Fail;

/**
 * Cancel ack: if the canceled order belongs to an OCO group, the ack must say
 * what happened to the sibling legs. "Cancel the TP to let profits run" with
 * the SL still resting is something the user needs to **know right away** —
 * if the UI doesn't say it, users can only count it themselves from the next
 * sync round's list.
 */
export type PerpPlanCancelResult =
  | { ok: true; ocoSiblingsKept?: number }
  | Fail;

/**
 * Dissolve: after canceling one leg, clear `oco_group_id` on the group's
 * remaining legs too (audit H1).
 *
 * Without clearing, the next sync round's reaper sees "one leg not in
 * flight, one still resting" and cancels the still-resting sibling — the user
 * only wanted to cancel the TP, the SL is canceled along with it, and the
 * position is naked.
 *
 * **Clear only the marker; don't delete rows or cancel orders**: the ledger's
 * idempotency semantics rely on the row itself (see the dropPlanSnapshot
 * comment), and the remaining leg is downgraded to an ordinary plan order,
 * still resting on the exchange.
 *
 * Returns the number of sibling legs still resting (for the ack). Never
 * throws: the cancel has already taken effect on the exchange side, and
 * turning a successful ack into a failure over one bookkeeping row would bend
 * a real money action to bookkeeping.
 */
async function dissolveOcoGroup(
  exchangeAccountId: string,
  planOrderId: string,
): Promise<number> {
  try {
    const row = await db.query.perpPlanOrderRequests.findFirst({
      where: and(
        eq(perpPlanOrderRequests.exchangeAccountId, exchangeAccountId),
        eq(perpPlanOrderRequests.planOrderId, planOrderId),
      ),
      columns: { ocoGroupId: true },
    });
    const groupId = row?.ocoGroupId;
    if (!groupId) return 0;
    const siblings = await db.query.perpPlanOrderRequests.findMany({
      where: and(
        eq(perpPlanOrderRequests.exchangeAccountId, exchangeAccountId),
        eq(perpPlanOrderRequests.ocoGroupId, groupId),
      ),
      columns: { planOrderId: true },
    });
    await db
      .update(perpPlanOrderRequests)
      .set({ ocoGroupId: null, updatedAt: new Date() })
      .where(
        and(
          eq(perpPlanOrderRequests.exchangeAccountId, exchangeAccountId),
          eq(perpPlanOrderRequests.ocoGroupId, groupId),
        ),
      );
    const kept = siblings.filter(
      (s) => s.planOrderId && s.planOrderId !== planOrderId,
    ).length;
    console.log(
      `[audit] oco group dissolved by cancel account=${exchangeAccountId} group=${groupId} canceled=${planOrderId} siblingsKept=${kept}`,
    );
    return kept;
  } catch (e) {
    console.warn(
      `[perp] oco dissolve failed planOrdId=${planOrderId}: ${e instanceof Error ? e.message : e}`,
    );
    return 0;
  }
}

/**
 * Reads this plan order from the local snapshot.
 *
 * An amend **must** get it first: Bitget's modify-strategy-order requires
 * `qty`, and sending only a new trigger price is rejected outright (measured
 * on demo trading 2026-09-02: a limit-execution order sending only the
 * trigger price → `25200 orderPrice illegal validation error`; sending the
 * current order price along passes). The full target state is backfilled from
 * this snapshot, and if the snapshot isn't there, no amend — guessing a state
 * to send would break a really resting stop order.
 */
export async function planSnapshot(
  exchangeAccountId: string,
  planOrderId: string,
): Promise<PerpPlanOrder | undefined> {
  const row = await db.query.perpPlanOrders.findFirst({
    where: and(
      eq(perpPlanOrders.exchangeAccountId, exchangeAccountId),
      eq(perpPlanOrders.planOrderId, planOrderId),
    ),
  });
  return row?.data;
}

/**
 * The real state of this plan order on the exchange side right now (audit
 * M2, 2026-09-02).
 *
 * "Unchanged fields" must take **live values** rather than the local
 * snapshot: Bitget's amend requires the whole target state, and we'd echo the
 * snapshot's `quantity` as is — while the user may have just changed this
 * order from 1 to 0.5 in the Bitget app, before sync ran. If they then change
 * only a trigger price on the panel, we'd **quietly change the size back to
 * 1** (a reduceOnly order at most gets rejected or clamped; a non-reduceOnly
 * opening order really opens double).
 *
 * `amendPerpPositionTpsl` in the same repo argued this long ago and switched
 * to live reads; the plan order path never caught up. A read failure falls
 * back to the snapshot — the amend itself still has value, and a stale
 * snapshot is only a possibility, while failing to read is a certain failure.
 */
async function livePlanOrder(
  exchange: PerpTradeExchange,
  credentials: ExchangeCredentials,
  symbol: string,
  planOrderId: string,
): Promise<
  // "Read but not in flight" must be kept apart from "unreadable": the former
  // is order_gone, the latter just can't answer right now
  { ok: true; order: PerpPlanOrder | undefined } | { ok: false }
> {
  // Owns its client and closes it in finally: after this step come a string
  // of early-return branches (size/price validation, no_changes), and creating
  // the client before those branches would leak connections
  const client = privateClient(exchange, credentials);
  try {
    const list = await withTimeout(
      client.getOpenConditionalOrders('perp'),
      READ_TIMEOUT_MS,
    );
    const found = list.find(
      (o) => o.conditionalOrderId === planOrderId && o.ref.symbol === symbol,
    );
    if (!found) return { ok: true, order: undefined };
    return {
      ok: true,
      order: {
        planOrderId,
        symbol,
        exchange: found.ref.exchange,
        quantity: found.request.quantity,
        triggerPrice: found.request.trigger.price,
        triggerSource: found.request.trigger.source,
        execution: found.request.execution.type,
        ...(found.request.execution.price !== undefined
          ? { price: found.request.execution.price }
          : {}),
      } as PerpPlanOrder,
    };
  } catch {
    return { ok: false };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * After a successful amend, updates the snapshot row to the new values.
 *
 * Neither deleting the row nor waiting for the next sync: this path's
 * frontend pushes a sync and then invalidates, but sync failures are common,
 * and then the list would still show **the old trigger price** — the user
 * just amended the price, the ack says success, the number on screen hasn't
 * changed, so they can only conclude "it didn't take" and amend again.
 *
 * Never throws: the amend has already taken effect on the exchange side, and
 * turning a successful ack into a failure over one bookkeeping failure would
 * bend a real money action to bookkeeping (same basis as dropPlanSnapshot).
 */
export async function patchPlanSnapshot(
  exchangeAccountId: string,
  planOrderId: string,
  next: PerpPlanOrder,
): Promise<void> {
  // Raise the watermark before patching: the in-flight reconciliation round's
  // reading predates this amend, and its tail may not rebuild the whole table
  // from the old reading (see snapshot-watermark; leftover of #369)
  markMirrorPatched('plan', exchangeAccountId);
  await db
    .update(perpPlanOrders)
    .set({ data: next })
    .where(
      and(
        eq(perpPlanOrders.exchangeAccountId, exchangeAccountId),
        eq(perpPlanOrders.planOrderId, planOrderId),
      ),
    )
    .catch((e) => {
      console.warn(
        `[perp-plan] patch snapshot failed planOrdId=${planOrderId}: ${e instanceof Error ? e.message : e}`,
      );
    });
}

/**
 * "Are these two prices (sizes) the same tier".
 *
 * **Can't compare with `!==` directly**: trigger prices go through
 * alignTriggerAway, and aligning to the tick grid itself introduces float
 * glitches — aligning 48685.1 returned by the exchange gives
 * 48685.100000000006. A strict comparison then judges "changed", an untouched
 * value gets sent for amend, and the exchange answers with a "same as the
 * original order" rejection. A real change is at least one full tier, so half
 * a tier is the boundary.
 */
export const sameStep = (a: number, b: number, step: number): boolean =>
  Math.abs(a - b) < (step > 0 ? step / 2 : 1e-9);

/**
 * The ledger intent after an amend (pure, exported for unit tests): the
 * stored snapshot with this amend's changes laid over it. `null` when there
 * is no snapshot to patch (rows stored before 0023 have none — nothing to
 * keep in step, and inventing one from partial fields would make the third
 * key match on made-up values).
 *
 * Switching execution back to market drops the order price, as the panel
 * snapshot does (a price no longer in effect must not linger in either copy).
 */
export function amendedPlanIntent(
  intent: PerpPlanIntent | null,
  changes: {
    triggerPrice?: string;
    price?: string;
    quantity?: string;
    execution?: 'market' | 'limit';
    triggerSource?: PerpPlanTriggerSource;
    triggerDirection?: 'risesTo' | 'fallsTo';
  },
): PerpPlanIntent | null {
  if (!intent) return null;
  const next: PerpPlanIntent = { ...intent, ...changes };
  if (changes.execution !== 'market') return next;
  const { price: _dropped, ...withoutPrice } = next;
  return withoutPrice;
}

/**
 * Whether an amended reduce-only plan order keeps its limit on the side of
 * the trigger that can fill (`limitOnFillSide`, #2041). False = reject.
 *
 * Position TP / SL that live on the plan carrier are amended through
 * `amendPerpPlanOrder`, not through the protection set, so without this the
 * rule held on every write entry but one: drag such a leg's trigger past its
 * limit and the exchange accepts a close order that rests on the far side of
 * the price that fired it — a stop that triggers and then doesn't exit.
 *
 * Deliberately narrow:
 * - **reduce-only only**. An opening stop-limit below its trigger (buy the
 *   pullback after a breakout) is a real strategy; only an exit has a side
 *   that "cannot fill".
 * - **only when this amend moves the trigger, the order price or the
 *   execution**. A size-only amend of an order that already sits on the
 *   wrong side (placed before the rule, or edited in the exchange app) goes
 *   through — refusing it would name a field the user didn't touch.
 * - side / reduce-only unknown (old snapshot rows) → not judged, same as the
 *   direction check's treatment of rows without `triggerDirection`.
 *
 * `triggerPrice` is the value the user asked for, before `alignTriggerAway`:
 * alignment moves a stop one tick further from the market, which would put a
 * limit typed equal to the trigger on the wrong side by exactly that tick.
 */
export function planAmendLimitSide(args: {
  side: 'buy' | 'sell' | undefined;
  reduceOnly: boolean | undefined;
  execution: 'market' | 'limit';
  triggerPrice: string | undefined;
  price: string | undefined;
  changed: boolean;
}): boolean {
  if (!args.changed || args.reduceOnly !== true || !args.side) return true;
  if (args.execution !== 'limit') return true;
  if (args.triggerPrice === undefined || args.price === undefined) return true;
  return limitOnFillSide(
    // A reduce-only sell closes a long, a reduce-only buy closes a short
    args.side === 'sell' ? 'long' : 'short',
    Number(args.triggerPrice),
    Number(args.price),
  );
}

/**
 * Amends an in-flight plan order (trigger price / post-trigger order price /
 * size).
 *
 * **Why amend rather than cancel and re-place**: most of these orders are
 * position stop-losses (all reduceOnly plan orders placed by the attach path
 * are), and the position is naked for the few hundred ms between canceling
 * and re-placing; worse, the cancel succeeds and the re-place fails — the user
 * thinks they only changed a price, while the protection is actually gone.
 * Both exchanges have native amend, so use it: if the amend fails, the
 * original order is still there untouched.
 *
 * Directional trigger price alignment is the same as placing
 * (alignTriggerAway): the exchange re-infers rises-above/falls-below from
 * "new trigger vs current price at that time", and nearest rounding would push
 * a trigger hugging the current price to the other side, reversing the
 * direction on the spot.
 */
export async function amendPerpPlanOrder(
  userId: string,
  req: AmendPerpPlanOrderRequest,
): Promise<
  /**
   * `triggerPrice`: the trigger price **actually sent to the exchange** this
   * time (the string after directional alignment). The frontend no longer
   * aligns on its own (nearest alignment would flip direction, #404); it only
   * has the raw value the user typed, and after the amend it writes this value
   * back to the cache, so the list and amend form don't print an unaligned
   * price before the refetch lands.
   */
  { ok: true; triggerPrice?: string } | Fail
> {
  const { exchange, symbol } = req;
  if (!isPerpTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  if (!getAdapter(exchange).capabilities.conditional.amend) {
    // Never degrade into "cancel and re-place"; see the function comment for
    // why
    return fail(422, 'amend_not_supported');
  }
  const resolved = await resolveOptionAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const account = resolved.row;

  const snapshot = await planSnapshot(account.id, req.planOrderId);
  /**
   * The order intent in the ledger for this order (for the direction check,
   * and **patched after a successful amend**, see amendedPlanIntent below).
   * It's also the ownership criterion when
   * "the snapshot is missing" (audit OT-L4): the snapshot is written only by
   * sync, and sync has a 10s throttle, so amending right after placing hits
   * "no snapshot yet" — not that the order is gone, just that the snapshot
   * hasn't caught up. If the ledger has this order, read the exchange live and
   * amend as usual if found; only if the ledger doesn't have it either do we
   * truly not know it.
   */
  const ledgerRow = await db.query.perpPlanOrderRequests.findFirst({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, account.id),
      eq(perpPlanOrderRequests.planOrderId, req.planOrderId),
    ),
    columns: { id: true, request: true, status: true },
  });
  if (!snapshot && !ledgerRow) return fail(422, 'order_gone');
  /**
   * Plan orders carrying **platform-hosted protection legs** can't be amended
   * for now (plan §4.2's re-anchoring isn't implemented yet).
   *
   * Why fail-closed rather than "amend and see": the legs' trigger prices were
   * converted from the anchor at order time (`tpslAnchorPrice(side, order
   * price, trigger price)`) and **frozen in the spec**. Change the trigger
   * price and the anchor changes, while the legs still hang on the old anchor
   * — the user changes the trigger price from 90000 to 80000, yet the SL is
   * still −3% of 90000, landing **above** the new entry price, exiting at a
   * loss as soon as it triggers. That's far worse than "not allowed to amend".
   *
   * Native attached legs don't have this problem: they live on the exchange
   * side together with the plan order and are carried along by
   * `amend-algos` on amend.
   *
   * The right approach is to rescale the legs' spec proportionally to the new
   * anchor (skipping fields the user edited by hand), which requires
   * extracting monitor's `rescaleSpecByFill` into a shared pure function, as
   * a separate step. Until then users can cancel and re-place — the plan
   * order hasn't triggered, so canceling leaves no naked position.
   */
  if (ledgerRow && (await hasLivePlanPlatformLegs(ledgerRow.id))) {
    return fail(422, 'plan_amend_with_platform_tpsl');
  }
  /**
   * "Unchanged fields" take the exchange's live values (audit M2). The user
   * may have just changed the size in the exchange app before sync ran, and
   * echoing the stale snapshot as unchanged fields = quietly changing their
   * value back. A read failure falls back to the snapshot: the amend itself
   * still has value; a stale snapshot is only a possibility, while failing to
   * read is a certain failure.
   */
  const liveRead = await livePlanOrder(
    exchange,
    resolved.credentials,
    symbol,
    req.planOrderId,
  );
  const live = liveRead.ok ? liveRead.order : undefined;
  if (!snapshot) {
    // Snapshot missing, only the ledger knows it: the live read is the only
    // source of truth; if unreadable, no amend
    if (!liveRead.ok) return fail(502, 'plan_order_unverifiable');
    if (!liveRead.order) return fail(422, 'order_gone');
  }
  const current = live ?? snapshot;
  if (!current) return fail(422, 'order_gone');
  if (!live) {
    console.warn(
      `[perp-plan] amend falling back to local snapshot planOrdId=${req.planOrderId}（交易所实时读不到，不变字段可能陈旧）`,
    );
  }

  let meta: Awaited<ReturnType<typeof perpInstrumentMeta>>;
  try {
    meta = await perpInstrumentMeta(exchange, symbol, account.simulated);
  } catch (e) {
    if (e instanceof InstrumentNotFound) return fail(422, 'contract_not_found');
    return fail(502, upstreamMsg(e));
  }
  if (isInversePerp(meta)) return fail(422, 'inverse_contract_not_supported');

  // — Size —
  let newQuantity: string | undefined;
  if (req.quantity !== undefined) {
    const qty = Number(req.quantity);
    if (!(qty > 0)) return fail(422, 'invalid_quantity');
    if (meta.minTradeSize > 0 && qty < meta.minTradeSize) {
      return fail(422, 'MIN_SIZE_NOT_MET');
    }
    if (!sameStep(qty, Number(current.quantity), meta.lotSize)) {
      newQuantity = req.quantity;
    }
  }

  /**
   * — Execution mode (market ↔ limit) —
   *
   * Both exchanges accept it via **native amend** (OKX encodes it as `-1` in
   * `newOrdPx`, Bitget has a separate `triggerOrderType`), so there's no more
   * falling back to "cancel and re-place" here.
   * Same as the current value = unchanged (not sent; don't let it occupy a
   * change for nothing).
   */
  let newExecution: 'market' | 'limit' | undefined;
  if (req.execution !== undefined && req.execution !== current.execution) {
    newExecution = req.execution;
  }
  const execTarget = newExecution ?? current.execution;

  /**
   * — Trigger price source (last / mark / index) —
   *
   * Both exchanges' native amends accept it (OKX `newTriggerPxType`, Bitget
   * `triggerBy`), with all three sources measured to work. Same as the current
   * value = unchanged, not sent.
   *
   * **The price isn't changed along**: three lines of the same instrument;
   * switching source changes "which price to judge by", not where the line
   * is. But the direction check below must fetch the current price by the new
   * source — judging an order switched to mark price against the last-price
   * current price is a wrong check by construction.
   */
  let newTriggerSource: 'last' | 'mark' | 'index' | undefined;
  if (
    req.triggerSource !== undefined &&
    req.triggerSource !== current.triggerSource
  ) {
    newTriggerSource = req.triggerSource;
  }

  // — Post-trigger order price: only limit-execution orders have this field —
  let newPrice: string | undefined;
  if (req.price !== undefined) {
    if (execTarget === 'limit' && Number(req.price) > 0) {
      /**
       * When switching to limit, **the price must be sent**, even if it
       * happens to equal some old value: the order is currently market, and
       * `current.price` is either absent or leftover; using it for the
       * no_changes decision would judge the one required field as missing.
       * Compare only when it "was already limit".
       */
      if (
        newExecution === 'limit' ||
        !sameStep(Number(req.price), Number(current.price), meta.tickSize)
      ) {
        newPrice = req.price;
      }
    } else if (execTarget === 'market') {
      /**
       * Market orders have no order price to amend. The schema already blocks
       * "switch to market while carrying a price"; this covers the other case:
       * not changing execution mode and sending a price to a market order
       * alone — a stale value from a frontend draft; reject honestly on the
       * old basis, rather than letting the ack say success while nothing moves
       * on the exchange.
       */
      return fail(422, 'plan_execution_not_amendable');
    }
  } else if (newExecution === 'limit') {
    // Schema's refine already guarantees execution='limit' carries a price;
    // this is a second gate
    return fail(422, 'plan_limit_price_required');
  }

  // —— 触发价：定向对齐（与下单同一套，见 alignTriggerAway） ——
  // (Trigger price: directional alignment, same as placing; see
  // alignTriggerAway)
  let newTriggerPrice: string | undefined;
  let triggerDirection: 'risesTo' | 'fallsTo' | undefined;
  const amendIntent = (ledgerRow?.request ?? null) as PerpPlanIntent | null;
  /**
   * The price to judge direction with: the new price amended to, and **if the
   * price isn't changed, the one already on the order** — only on a source
   * change.
   *
   * A source change without a price change can't skip a single step of the
   * direction check: the existing trigger price was let through on the
   * **old** track, and the three tracks differ by basis and stablecoin premium
   * (dozens of points in fast markets). A stop-loss resting below the current
   * price on the last-price track, switched to index price at a moment when
   * the index is already below it, makes the exchange infer the opposite
   * trigger condition from "which side of the current price the new trigger
   * is on" — a same-side breakout order, or an immediate trigger. Previously
   * only the "source-only" path bypassed the OT-L6 gate below.
   *
   * Judge only, never change: the user didn't ask to move the price, and
   * silently moving it is harder to trace than rejecting.
   */
  const triggerPriceToCheck =
    req.triggerPrice ??
    (newTriggerSource !== undefined ? current.triggerPrice : undefined);
  if (triggerPriceToCheck !== undefined) {
    let aligned = Number(triggerPriceToCheck);
    /**
     * The same iron rule as the placing side (audit H2 re-review): **the
     * direction check isn't nested under the tick guard**. Alignment can be
     * skipped when tick metadata is missing, but as long as the ledger stores
     * the intended direction from order time, it must be compared against the
     * current price once — otherwise a stop moved to the other side of the
     * current price makes the exchange infer the opposite trigger condition
     * from the new position, while here, because `tickSize === 0` didn't even
     * fetch refPrice, `triggerDirection` is always undefined and the OT-L6 gate
     * below does nothing.
     */
    if (meta.tickSize > 0 || amendIntent?.triggerDirection) {
      let refPrice: number;
      try {
        const ticker = await cached(
          `perp:mark:${exchange}${marketEnvTag(exchange, account.simulated)}:${symbol}`,
          1_500,
          () =>
            getPublicClient(exchange, {
              simulated: account.simulated,
            }).getTicker(perpRef(exchange, symbol)),
        );
        // Fetch the price by the **post-amend** source: judging direction with
        // the old source's current price on a source change is a wrong check
        refPrice = refPriceOf(
          ticker,
          newTriggerSource ?? current.triggerSource,
        );
      } catch {
        return fail(422, 'trigger_ref_price_unavailable');
      }
      if (!(refPrice > 0)) return fail(422, 'trigger_ref_price_unavailable');
      if (meta.tickSize > 0) {
        const a = alignTriggerAway(
          Number(triggerPriceToCheck),
          refPrice,
          meta.tickSize,
        );
        if (a === undefined) return fail(422, 'trigger_price_at_market');
        aligned = a;
      } else if (aligned === refPrice) {
        return fail(422, 'trigger_price_at_market');
      }
      triggerDirection = aligned > refPrice ? 'risesTo' : 'fallsTo';
    }
    /**
     * Reject on direction flip (audit OT-L6): the exchange re-infers direction
     * from "which side of the current price the new trigger is on", so a stop
     * moved to the other side of the current price becomes a same-side
     * breakout order — still an exit, but with the trigger condition reversed,
     * and since neither the snapshot nor the output carries direction, the
     * frontend can't warn. The ledger stores the direction at order time; old
     * rows without it aren't validated (the refPrice fetch above is likewise
     * triggered on demand accordingly).
     *
     * The source-change path also goes through this gate, only it judges the
     * **existing** trigger price's direction on the new track.
     */
    const crossed =
      triggerDirection &&
      amendIntent?.triggerDirection &&
      amendIntent.triggerDirection !== triggerDirection;
    if (req.triggerPrice !== undefined) {
      const next = gridDecimalString(aligned, meta.tickSize);
      if (!sameStep(aligned, Number(current.triggerPrice), meta.tickSize)) {
        newTriggerPrice = next;
        if (crossed) return fail(422, 'trigger_price_crossed');
      }
    } else if (crossed) {
      // Source only: the price doesn't change by a byte, but on the new track
      // it already stands on the other side of the current price
      return fail(422, 'trigger_price_crossed');
    }
  }

  if (
    !planAmendLimitSide({
      side: current.side ?? amendIntent?.side,
      reduceOnly: current.reduceOnly ?? amendIntent?.reduceOnly,
      execution: execTarget,
      triggerPrice:
        newTriggerPrice !== undefined ? req.triggerPrice : current.triggerPrice,
      price: newPrice ?? current.price,
      changed:
        newTriggerPrice !== undefined ||
        newPrice !== undefined ||
        newExecution !== undefined,
    })
  ) {
    return fail(422, 'limit_price_beyond_trigger');
  }

  /**
   * If **nothing changed** after alignment, don't send. Both exchanges would
   * reject (OKX says "same as the original order", Bitget's copy varies by
   * version), but that rejection reaches the user as a baffling failure —
   * here we say "no changes" plainly, and it's most likely true: the tier the
   * user changed was eaten by tick alignment.
   */
  if (
    newTriggerPrice === undefined &&
    newPrice === undefined &&
    newQuantity === undefined &&
    newExecution === undefined &&
    newTriggerSource === undefined
  ) {
    return fail(422, 'no_changes');
  }

  const client = privateClient(exchange, resolved.credentials);
  /**
   * Limit-execution orders **must carry the order price**, even if the user
   * didn't change it (audit M1, measured 2026-09-02).
   *
   * Bitget's modify-strategy-order rejects a limit order sending only the
   * trigger price outright: `25200 orderPrice illegal validation error`;
   * sending the current order price along passes.
   * In other words, "can't amend the trigger price of a limit plan order on
   * Bitget" was a real functional gap — smoke tests never ran this path (step
   * 3 changes all three at once, step 4 is blocked locally by no_changes), so
   * it was always green.
   *
   * What's echoed is the **live value** (see live above), not the local
   * snapshot: the two must go together, otherwise "echo the order price so the
   * trigger price can be amended" would overwrite an order price the user
   * changed in the app. OKX receives a newOrdPx equal to the current value (a
   * harmless no-op that also better fits the adapter's "caller gives the full
   * target state" convention).
   */
  const echoPrice =
    execTarget === 'limit' && newPrice === undefined && current.price
      ? current.price
      : undefined;
  try {
    await withTimeout(
      client.amendConditionalOrder?.({
        ref: perpRef(exchange, symbol),
        conditionalOrderId: req.planOrderId,
        quantity: current.quantity,
        execution: current.execution,
        ...(newExecution !== undefined ? { newExecution } : {}),
        ...(newTriggerSource !== undefined ? { newTriggerSource } : {}),
        ...(newTriggerPrice !== undefined ? { newTriggerPrice } : {}),
        ...(newPrice !== undefined
          ? { newPrice }
          : echoPrice !== undefined
            ? { newPrice: echoPrice }
            : {}),
        ...(newQuantity !== undefined ? { newQuantity } : {}),
        ...(triggerDirection ? { triggerDirection } : {}),
      }) ?? Promise.reject(new Error('amendConditionalOrder unavailable')),
      PLACE_TIMEOUT_MS,
    );
    /**
     * The snapshot is written as "the original row + the fields changed this
     * time"; it **must not be wholesale overwritten with `current`**.
     *
     * On the normal path `current` is `live`, and livePlanOrder can only build
     * the fields the exchange returns: side / reduce-only / margin mode /
     * multiplier / attached protection legs / paused flag — fields **only the
     * local ledger has** (see toPerpPlanOrder) — it has none of them. A
     * wholesale overwrite means amending one price blanks those cells on the
     * row until the next sync rebuilds the snapshot — the user just changed a
     * trigger price and the side and multiplier are gone, which they'll take
     * as "the amend broke my order".
     *
     * So the snapshot row is the base, with only **what the exchange itself
     * says** in the live read (current values of unchanged fields; reasoning
     * in M2 above) laid over it, and this amend's changes on top. When the
     * snapshot is missing there are no local fields to preserve, and that row
     * isn't in the DB either (this UPDATE hits 0 rows), so falling back to
     * current is fine.
     */
    const patchBase = snapshot ? { ...snapshot, ...(live ?? {}) } : current;
    await patchPlanSnapshot(account.id, req.planOrderId, {
      ...patchBase,
      ...(newTriggerPrice !== undefined
        ? { triggerPrice: newTriggerPrice }
        : {}),
      ...(newPrice !== undefined ? { price: newPrice } : {}),
      ...(newQuantity !== undefined ? { quantity: newQuantity } : {}),
      // When switching back to market the order price must be wiped from the
      // snapshot too, or the panel keeps printing a price no longer in effect
      ...(newExecution !== undefined
        ? newExecution === 'market'
          ? { execution: 'market' as const, price: undefined }
          : { execution: 'limit' as const }
        : {}),
      ...(newTriggerSource !== undefined
        ? { triggerSource: newTriggerSource }
        : {}),
    });
    /**
     * The ledger's intent snapshot follows the amend too. It is the **third
     * ownership key**: when the plan order triggers, Bitget's child order
     * carries neither our clientOid nor the plan order id, and the claim
     * matches it by "same contract + same side + same size" against this
     * snapshot (claim-orders' matchPlanByIntent). A size amended here and not
     * there means the child order is never claimed — no order row, no
     * "止损已触发" (stop-loss triggered) push, and its fill lands as another
     * client's, so the review books the close as unattributable. Production
     * 2026-10-31 (Bitget BTC-USDT-PERP, hedge mode): after two staged
     * take-profits the user raised the stop-loss, the protection-set editor
     * amended its size down to the remaining position, and exactly that
     * happened. The reap notification also quotes the trigger price from this
     * snapshot, so a moved stop was announced at its old price.
     *
     * Only the intent fields move; `request_digest` stays — it answers "did
     * the **placement** request change" for idempotency replays, a different
     * question. Never throws, same basis as patchPlanSnapshot: the exchange
     * has already applied the amend.
     */
    if (ledgerRow) {
      const nextIntent = amendedPlanIntent(amendIntent, {
        ...(newTriggerPrice !== undefined
          ? { triggerPrice: newTriggerPrice }
          : {}),
        ...(newPrice !== undefined ? { price: newPrice } : {}),
        ...(newQuantity !== undefined ? { quantity: newQuantity } : {}),
        ...(newExecution !== undefined ? { execution: newExecution } : {}),
        ...(newTriggerSource !== undefined
          ? { triggerSource: newTriggerSource }
          : {}),
        ...(newTriggerPrice !== undefined && triggerDirection
          ? { triggerDirection }
          : {}),
      });
      if (nextIntent) {
        await db
          .update(perpPlanOrderRequests)
          .set({ request: nextIntent, updatedAt: new Date() })
          .where(eq(perpPlanOrderRequests.id, ledgerRow.id))
          .catch((e) => {
            console.warn(
              `[perp-plan] patch ledger intent failed planOrdId=${req.planOrderId}: ${e instanceof Error ? e.message : e}`,
            );
          });
      }
    }
    console.log(
      `[audit] perp plan order amended user=${userId} exchange=${exchange} planOrdId=${req.planOrderId} symbol=${symbol} trigger=${newTriggerPrice ?? '-'} px=${newPrice ?? '-'} qty=${newQuantity ?? '-'} exec=${newExecution ?? '-'} src=${newTriggerSource ?? '-'}`,
    );
    return {
      ok: true,
      ...(newTriggerPrice !== undefined
        ? { triggerPrice: newTriggerPrice }
        : {}),
    };
  } catch (e) {
    // Already triggered/canceled: this order is no longer in flight, so the
    // snapshot follows (same basis as cancelPerpPlanOrder)
    if (e instanceof OrderGoneError) {
      await dropPlanSnapshot(account.id, req.planOrderId);
      return fail(422, 'order_gone');
    }
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    // The try wraps only the amend call (the writes after it never throw),
    // so a timeout here is "maybe already amended", not a failure
    return { ...fail(502, upstreamMsg(e)), ...amendAckUnknown(e) };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * The **complete** shape of this plan order on the exchange side right now
 * (including the attached protection legs' specs).
 *
 * Separate from `livePlanOrder`: that one only builds `PerpPlanOrder` (panel
 * rows), and the attached legs' trigger source and execution mode don't exist
 * in that shape at all — amending attached protection must echo them as is
 * (OKX requires trigger price and order price in pairs), and filling in
 * defaults would change the execution mode on the user's behalf.
 */
export async function liveConditionalOrder(
  client: PrivateTradingClient,
  symbol: string,
  planOrderId: string,
): Promise<{ ok: true; order: ConditionalOrder | undefined } | { ok: false }> {
  try {
    const list = await withTimeout(
      client.getOpenConditionalOrders('perp'),
      READ_TIMEOUT_MS,
    );
    return {
      ok: true,
      order: list.find(
        (o) => o.conditionalOrderId === planOrderId && o.ref.symbol === symbol,
      ),
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Amends the trigger prices of the TP/SL **attached** to an in-flight plan
 * order.
 *
 * ## Division of labor with the other three amend paths
 * - `amendPerpPlanOrder`: this order's own trigger price / post-trigger order
 *   price / size;
 * - `amendPerpPositionTpsl`: the protection order already resting on the
 *   **position** (the parent filled long ago);
 * - `amendAttachedTpsl` (perp-order side): protection declared with an
 *   **ordinary resting order**;
 * - This one: protection attached to a **plan order** — right now it isn't a
 *   standalone order on the exchange side and can only be changed by amending
 *   the parent (OKX `amend-algos`'s `attachAlgoOrds`).
 *
 * ## Can amend and add, can't delete
 * Naming a leg the order doesn't currently have **adds** it (OKX accepts it,
 * measured; see schemas' `canAmendPlanAttachedTpsl`); the new leg's trigger
 * source and execution mode are filled in on the spot below.
 * Deleting legs isn't supported: to reduce, cancel and re-place (reasoning in
 * the request type comment in schemas).
 * This **deliberately diverges** from `amendPerpPositionTpsl`'s "amend only,
 * never add or remove" — that one amends an oco order already resting on the
 * position (sending one extra leg would grow a protection leg out of thin
 * air), while this one amends a parent's property, and a user wanting to add
 * a stop to a not-yet-triggered plan order is an entirely legitimate intent.
 *
 * ## The direction check's reference is the **trigger price**, not the
 * current price
 * Attached legs only exist after the triggered child order fills, and that
 * fill happens near the trigger price — so "TP on the profit side, SL on the
 * loss side" must be measured against the trigger price; measuring against
 * the current price is wrong: for a plan order "buy when it falls to 90", with
 * the current price at 100 its SL at 88 is below the current price and looks
 * like a TP.
 * The anchor basis is the same as template conversion at order time
 * (`tpslAnchorPrice`), otherwise the same leg would get different valid ranges
 * when placed and when its price is amended.
 */
export async function amendPerpPlanOrderTpsl(
  userId: string,
  req: AmendPerpPlanOrderTpslRequest,
): Promise<PerpPlanMutationResult> {
  const { exchange, symbol } = req;
  if (!isPerpTradeExchange(exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  // If this exchange's plan orders can't carry attached protection at all
  // (Bitget), reject honestly; never degrade into cancel and re-place
  if (!getAdapter(exchange).capabilities.conditional.amendAttachedTpSl) {
    return fail(422, 'plan_tpsl_amend_not_supported');
  }
  const resolved = await resolveOptionAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) return resolved;
  const account = resolved.row;

  /**
   * **Direct-call gate for carrier mismatch** (plan §4.2).
   *
   * When this plan order's protection is Hoko platform legs, reaching the
   * section below would be a disaster: the `attached` read back from the
   * exchange is of course empty, and the "naming a leg not currently there =
   * add" semantics would **place another native set of protection on the
   * exchange** — the same plan order then carrying protection on two
   * carriers, each closing once after triggering, exactly the shape the
   * carrier exclusivity invariant prevents.
   *
   * The frontend routes by carrier to the platform leg amend (PATCH
   * /conditional-orders/:id); this blocks direct API calls and broken
   * routing.
   */
  const legLedgerIds = await ledgerIdsOfPlanOrder(account.id, req.planOrderId);
  for (const id of legLedgerIds) {
    if (await hasLivePlanPlatformLegs(id)) {
      return fail(422, 'tpsl_carrier_mismatch');
    }
  }

  const client = privateClient(exchange, resolved.credentials);
  try {
    const liveRead = await liveConditionalOrder(
      client,
      symbol,
      req.planOrderId,
    );
    // Unreadable ≠ order gone: on a read failure nothing can be asserted, let
    // alone stitching a target state together from the local snapshot
    if (!liveRead.ok) return fail(502, 'plan_order_unverifiable');
    const live = liveRead.order;
    if (!live) return fail(422, 'order_gone');

    const tp = live.attached?.takeProfit;
    const sl = live.attached?.stopLoss;
    /**
     * Naming a leg the order doesn't currently have = **add** (OKX accepts
     * it, measured; see schemas' `canAmendPlanAttachedTpsl`). The two things
     * a new leg lacks are filled in here, so the user doesn't have to answer
     * two more questions on the form:
     * - The trigger source follows **the other leg** on this order, or the
     *   plan order's own trigger source if there's no other leg (two legs on
     *   one order triggering on different price sources can be configured,
     *   but nobody wants that);
     * - Execution is always **market**: a protection leg's first duty is to
     *   fill, and a limit leg would need yet another order price.
     *
     * Deleting legs is still not supported (to reduce, cancel and re-place;
     * reasoning in the request type comment in schemas).
     */
    const newLegSource =
      tp?.source ?? sl?.source ?? live.request.trigger.source;
    const legOf = (
      cur: typeof tp,
      wanted: string | undefined,
    ): typeof tp | undefined =>
      cur ??
      (wanted === undefined
        ? undefined
        : {
            triggerPrice: wanted,
            source: newLegSource,
            execution: 'market' as const,
          });

    let meta: Awaited<ReturnType<typeof perpInstrumentMeta>>;
    try {
      meta = await perpInstrumentMeta(exchange, symbol, account.simulated);
    } catch (e) {
      if (e instanceof InstrumentNotFound) {
        return fail(422, 'contract_not_found');
      }
      return fail(502, upstreamMsg(e));
    }
    if (isInversePerp(meta)) return fail(422, 'inverse_contract_not_supported');

    /**
     * Anchor = the best estimate of the post-trigger fill price (for market
     * execution it's the trigger price; for limit execution the more
     * conservative one; see the tpslAnchorPrice comment). The whole direction
     * check uses it as the reference.
     */
    const side = live.request.side;
    const long = live.request.reduceOnly ? side === 'sell' : side === 'buy';
    const anchor = tpslAnchorPrice(
      side,
      live.request.execution.type === 'limit'
        ? Number(live.request.execution.price)
        : undefined,
      Number(live.request.trigger.price),
    );

    /**
     * **Directionally** align to the tick first, then judge direction and
     * no_changes (same basis as amendPerpPositionTpsl's N-L2). Alignment
     * direction is per leg: TP pushed toward the profit side, SL toward the
     * loss side, the same set as the adapter's `attachedLegUp` — if the two
     * disagreed, local would judge "changed" while the exchange receives a
     * different price.
     */
    const tick = meta.tickSize;
    const alignLeg = (raw: string, up: boolean): string => {
      if (!(tick > 0)) return raw;
      const eps = 1e-9;
      const steps = Number(raw) / tick;
      return gridDecimalString(
        (up ? Math.ceil(steps - eps) : Math.floor(steps + eps)) * tick,
        tick,
      );
    };
    const tpNext =
      req.takeProfitTriggerPrice === undefined
        ? undefined
        : alignLeg(req.takeProfitTriggerPrice, long);
    const slNext =
      req.stopLossTriggerPrice === undefined
        ? undefined
        : alignLeg(req.stopLossTriggerPrice, !long);
    if (anchor > 0) {
      if (tpNext !== undefined && Number(tpNext) > anchor !== long) {
        return fail(422, 'tp_trigger_side_invalid');
      }
      if (slNext !== undefined && Number(slNext) < anchor !== long) {
        return fail(422, 'sl_trigger_side_invalid');
      }
    }

    const unchanged = (next: string, cur: string | undefined) =>
      tick > 0
        ? sameStep(Number(next), Number(cur), tick)
        : Number(next) === Number(cur);
    // A leg that didn't exist (added) always counts as "changed": there's no
    // current value to compare
    const tpChanged =
      tpNext !== undefined && (!tp || !unchanged(tpNext, tp.triggerPrice));
    const slChanged =
      slNext !== undefined && (!sl || !unchanged(slNext, sl.triggerPrice));
    // Nothing changed after alignment: the exchange would return a baffling
    // rejection, so say it plainly here (same as the amend path)
    if (!tpChanged && !slChanged) return fail(422, 'no_changes');

    /**
     * **Both legs are sent**, the changed one with the new price, the
     * unchanged one echoing the exchange's current value as is. Same reasoning
     * as amendPerpPositionTpsl: whether omitting a leg clears it has no sample,
     * and "thought I only changed the TP, and the SL vanished" is the most
     * expensive failure on this path. Trigger source and execution mode always
     * take the exchange's current values — this form offers no way to change
     * them, so they mustn't be changed in passing.
     */
    const legPayload = (leg: typeof tp, next: string | undefined) =>
      leg
        ? { ...leg, ...(next !== undefined ? { triggerPrice: next } : {}) }
        : undefined;
    /**
     * Carrier exclusivity gate (Issue #500): the `tpsl_carrier_mismatch` above
     * only checks whether **this plan order itself** has platform legs; when a
     * same-contract same-side position already carries platform-carrier
     * staged/trailing protection, **adding** an attached leg to a native plan
     * order turns it into position-level oco / preset after the trigger fills,
     * mixing with platform legs (double close). The template order path has
     * long had `openingCarrierConflict`; this after-the-fact leg-adding path is
     * now covered too; only additions are blocked, amending existing legs
     * isn't.
     */
    if ((!tp && tpNext !== undefined) || (!sl && slNext !== undefined)) {
      const conflict = await openingCarrierConflict({
        client,
        accountId: account.id,
        exchange,
        vehicle: 'plan_amend',
        positionMode: account.perpPositionMode,
        symbol,
        openSide: long ? 'buy' : 'sell',
        carrier: 'native',
      });
      if (conflict) return fail(422, conflict);
    }
    // The added leg is built on the fly by legOf (trigger source and execution
    // mode as above); existing ones are carried over as is
    const tpPayload = legPayload(legOf(tp, tpNext), tpNext);
    const slPayload = legPayload(legOf(sl, slNext), slNext);

    // Amend audit (review item 21, same basis as amendPerpPositionTpsl): after
    // the trigger, attached legs become position-level protection, and
    // claiming child orders looks these rows up by the ledger's plan_order_id;
    // record only the legs actually changed
    const auditRows = (outcome: 'accepted' | 'ack_unknown') =>
      planAttachedAmendAuditRows({
        userId,
        exchangeAccountId: account.id,
        exchange,
        simulated: account.simulated,
        symbol,
        positionSide: long ? 'long' : 'short',
        planOrderId: req.planOrderId,
        changes: [
          ...(tpChanged && tpPayload
            ? [{ leg: 'takeProfit' as const, before: tp, after: tpPayload }]
            : []),
          ...(slChanged && slPayload
            ? [{ leg: 'stopLoss' as const, before: sl, after: slPayload }]
            : []),
        ],
        outcome,
      });
    try {
      await withTimeout(
        client.amendConditionalAttachedTpsl?.({
          ref: perpRef(exchange, symbol),
          conditionalOrderId: req.planOrderId,
          side,
          ...(live.request.reduceOnly ? { reduceOnly: true } : {}),
          ...(live.request.positionSide
            ? { positionSide: live.request.positionSide }
            : {}),
          ...(tpPayload ? { takeProfit: tpPayload } : {}),
          ...(slPayload ? { stopLoss: slPayload } : {}),
        }) ??
          // UnsupportedError rather than a bare Error (Issue #523, same basis
          // as amendPerpPositionTpsl): nothing went out, and a bare Error would
          // be treated by amendFailureOutcome as "outcome unknown", recording
          // an ack_unknown audit. The capability gate above stops today's
          // exchanges; this guards against drift where "the capability table
          // declares it but the method isn't implemented"
          Promise.reject(
            new UnsupportedError(
              exchange,
              'amendConditionalAttachedTpsl',
              'amendConditionalAttachedTpsl unavailable',
            ),
          ),
        PLACE_TIMEOUT_MS,
      );
    } catch (e) {
      // "Don't know if it took" cases like timeout/network get a row too (the
      // price amend may have taken effect); explicit rejections aren't recorded
      const outcome = amendFailureOutcome(e);
      if (outcome) {
        await recordPerpTpslAmendments(auditRows(outcome));
        // Answer here rather than in the outer catch: that one also sees
        // timeouts of the reads before this call, where nothing was sent
        return { ...fail(502, upstreamMsg(e)), ackUnknown: true };
      }
      throw e;
    }
    await recordPerpTpslAmendments(auditRows('accepted'));

    /**
     * The snapshot follows one step: the next sync round rebuilds this row
     * from the exchange, but until then the user sees the old price — having
     * just amended, with the panel unmoved, they'll only amend again. The
     * change **overwrites only the amended leg** (same basis as
     * amendPerpPlanOrder's patchBase section: a wholesale overwrite from the
     * live read would blank ledger-only fields like side / multiplier / mode).
     */
    const snapshot = await planSnapshot(account.id, req.planOrderId);
    if (snapshot) {
      await patchPlanSnapshot(account.id, req.planOrderId, {
        ...snapshot,
        ...(tpChanged && tpNext !== undefined
          ? { tpTriggerPrice: tpNext }
          : {}),
        ...(slChanged && slNext !== undefined
          ? { slTriggerPrice: slNext }
          : {}),
      });
    }
    console.log(
      `[audit] perp plan order attached tpsl amended user=${userId} exchange=${exchange} planOrdId=${req.planOrderId} symbol=${symbol} tp=${tpChanged ? tpNext : '-'} sl=${slChanged ? slNext : '-'}`,
    );
    return { ok: true };
  } catch (e) {
    if (e instanceof OrderGoneError) {
      await dropPlanSnapshot(account.id, req.planOrderId);
      return fail(422, 'order_gone');
    }
    // Same code as the entry's capability gate: not sent means not an upstream
    // fault; don't report it as 502
    if (e instanceof UnsupportedError) {
      return fail(422, 'plan_tpsl_amend_not_supported');
    }
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    return fail(502, upstreamMsg(e));
  } finally {
    await client.close().catch(() => {});
  }
}

export async function cancelPerpPlanOrder(
  userId: string,
  req: CancelPerpPlanOrderRequest,
): Promise<PerpPlanCancelResult> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  const resolved = await resolveOptionAccount(
    userId,
    req.exchange,
    req.accountId,
  );
  if ('ok' in resolved) return resolved;
  const client = privateClient(req.exchange, resolved.credentials);
  try {
    return await cancelPlanOrderWithClient({
      client,
      userId,
      exchangeAccountId: resolved.row.id,
      exchange: req.exchange,
      symbol: req.symbol,
      planOrderId: req.planOrderId,
    });
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Cancels a plan order, **with the client and account row held by the
 * caller**.
 *
 * Extracted separately so bulk cancel (`cancelAllPerpPositionTpsl`: a
 * position's protection may be 20–40 orders placed per batch) can share
 * **one** private client for the whole batch — the entry above builds a
 * connection and signs once per call, and looping 40 times means 40
 * short-lived connections.
 *
 * What's extracted is the function, not the logic: the two local wrap-ups
 * after canceling (delete snapshot, dissolve OCO group) and the OrderGone
 * wrap-up basis all live here, one copy shared by both paths, with no separate
 * version allowed on the bulk side — lacking one `dissolveOcoGroup`, the
 * reaper would cancel that "sibling leg" next round, while it protects a
 * different batch (a recurrence of audit H1).
 */
export async function cancelPlanOrderWithClient(args: {
  client: PrivateTradingClient;
  userId: string;
  exchangeAccountId: string;
  exchange: PerpTradeExchange;
  symbol: string;
  planOrderId: string;
}): Promise<PerpPlanCancelResult> {
  const { client, userId, exchangeAccountId, exchange, symbol, planOrderId } =
    args;
  try {
    await withTimeout(
      client.cancelConditionalOrder(perpRef(exchange, symbol), planOrderId),
      READ_TIMEOUT_MS,
    );
    await dropPlanSnapshot(exchangeAccountId, planOrderId);
    // Dissolving must happen here, not wait for the reaper: next round it
    // would see "one leg not in flight, one still resting", which is exactly
    // its criterion for canceling the sibling (audit H1)
    const ocoSiblingsKept = await dissolveOcoGroup(
      exchangeAccountId,
      planOrderId,
    );
    /**
     * Platform leg cascade (plan §4.1). **Done only on the path where the
     * cancel really succeeded**: not in the `order_gone` branch below, because
     * "no longer in flight" may be canceled or **already triggered** — in the
     * latter the legs are protecting a real position, and canceling them means
     * the user clicked "cancel plan order" and shoveled away the position's
     * stop too. Telling the two apart needs exchange history reads, the job of
     * the claim path and engine; here, better to cancel less (the legs stay,
     * wrapped up by engine according to the ledger state).
     */
    await cancelPlanPlatformLegs(
      await ledgerIdsOfPlanOrder(exchangeAccountId, planOrderId),
      'plan_canceled',
    );
    // Canceled for good: its TTL needs no further look at expiry
    await settlePlanTtl({ exchangeAccountId, planOrderId });
    console.log(
      `[audit] perp plan order canceled user=${userId} exchange=${exchange} planOrdId=${planOrderId} symbol=${symbol}`,
    );
    return ocoSiblingsKept > 0 ? { ok: true, ocoSiblingsKept } : { ok: true };
  } catch (e) {
    // Already triggered/canceled/nonexistent: in either case this order is
    // **no longer in flight**, and this table mirrors exactly "in-flight plan
    // orders", so wrap up the same as a successful cancel. Not a fault for the
    // user; return 422 so the frontend refreshes
    if (e instanceof OrderGoneError) {
      await dropPlanSnapshot(exchangeAccountId, planOrderId);
      return fail(422, 'order_gone');
    }
    if (e instanceof InvalidOrderError) return fail(422, e.reason);
    // Insufficient permission and invalid Key must be kept apart: for the
    // former, rebinding a Key with the same permissions does nothing
    if (e instanceof PermissionError) {
      return fail(422, 'trade_permission_missing');
    }
    if (e instanceof AuthError) return fail(422, authFailureCode(e));
    return fail(502, upstreamMsg(e));
  }
}

/**
 * Marks a plan order's TTL as needing no more attention (see `ttl_settled_at`
 * in the schema). Rows without a TTL aren't touched. Never throws: a missed
 * mark only means the expiry scan asks the exchange once more.
 */
export async function settlePlanTtl(
  row: { id: string } | { exchangeAccountId: string; planOrderId: string },
): Promise<void> {
  await db
    .update(perpPlanOrderRequests)
    .set({ ttlSettledAt: new Date() })
    .where(
      and(
        isNotNull(perpPlanOrderRequests.ttlMinutes),
        isNull(perpPlanOrderRequests.ttlSettledAt),
        ...('id' in row
          ? [eq(perpPlanOrderRequests.id, row.id)]
          : [
              eq(
                perpPlanOrderRequests.exchangeAccountId,
                row.exchangeAccountId,
              ),
              eq(perpPlanOrderRequests.planOrderId, row.planOrderId),
            ]),
      ),
    )
    .catch((e) => {
      console.warn(
        `[perp-plan] settle ttl failed ${JSON.stringify(row)}: ${e instanceof Error ? e.message : e}`,
      );
    });
}

/**
 * Local wrap-up after canceling a plan order. **Same structure as the main
 * order path (perp-order.settleGonePerpOrder) but a different basis; don't
 * copy it** — plan orders involve two tables with different roles:
 *
 * - `perp_plan_orders` (read source of the panel's "条件单" (Conditional
 *   orders) tab) is the **mirror of in-flight plan orders**, rebuilt wholesale
 *   every sync round, with **no status column**: an order is either in flight
 *   or not in the table. So wrap-up **deletes the row**, rather than changing
 *   status as with orders; and there's no "query the order for its final
 *   state first" — the mirror only answers "what's resting now", and whether
 *   it triggered or was canceled is registered by the ordinary order produced
 *   after the trigger.
 *   Without deleting, after a successful cancel the frontend's
 *   invalidate-and-refetch still gets the old snapshot and the row stays (this
 *   path's frontend **only invalidates, never pushes a sync**, so it covers
 *   even less than main orders).
 *
 * - `perp_plan_order_requests` is the **idempotency ledger**, answering "have
 *   I processed this Idempotency-Key, and what was the last result"; **not a
 *   single thing may be changed here**:
 *   · Deleting the row = a same-key replay is treated as a first request and
 *     places another order — exactly what the ledger prevents;
 *   · Status needn't change either. The only intermediate state in the
 *     ledger that needs later wrap-up is ack_unknown, and that's already
 *     wrapped up in buildPlanRows: this order appearing on the panel means it
 *     entered the exchange's in-flight list and confirmPlanOrderAcked already
 *     moved that row to placed and backfilled planOrderId. Doing it again in
 *     cancel would spin idle.
 *   · `placed` means "the exchange accepted it", which still holds after
 *     canceling; there's no canceled state to land in.
 *
 * The locating key is (exchangeAccountId, planOrderId) — exactly this table's
 * unique index, and the cross-account ownership boundary (one user can bind
 * several accounts, and planOrderId is unique only within an account).
 *
 * Never throws: the cancel has already taken effect on the exchange side, and
 * turning a successful ack into a failure to delete one snapshot row would
 * bend a real money action to one bookkeeping failure; rows that fail to
 * delete vanish naturally when the next sync round rebuilds the table.
 */
/**
 * The row written into the snapshot mirror as soon as the order ack lands as
 * `placed` (pure function, exported for unit tests).
 *
 * Same table and same `data` type as `buildPlanRows`: the mirror is rebuilt
 * wholesale by the next sync round, and this row only lives until then. The
 * native carrier projects the two legs' trigger prices into
 * `tpTriggerPrice`/`slTriggerPrice` (exactly what that panel cell reads,
 * until exchange readings arrive and overwrite them); the platform carrier
 * carries only `tpsl` (same basis as `indexPlanLedger`'s platformTpsl — the
 * exchange side can't read it, so this local copy is the only source).
 */
export function planSnapshotSeedRow(
  account: { id: string; userId: string; exchange: ExchangeId },
  result: PerpPlanOrderResult,
  intent: PerpPlanIntent,
  now = Date.now(),
  ttl?: PlanTtlFields,
): typeof perpPlanOrders.$inferInsert {
  const nativeLegs =
    result.tpsl && (result.tpsl.carrier ?? 'native') === 'native'
      ? result.tpsl.attached
      : undefined;
  const tp = nativeLegs?.find((l) => l.leg === 'takeProfit');
  const sl = nativeLegs?.find((l) => l.leg === 'stopLoss');
  const data: PerpPlanOrder = {
    planOrderId: result.planOrderId,
    clientOrderId: result.clientOrderId,
    exchange: account.exchange,
    symbol: result.symbol,
    side: result.side,
    quantity: result.quantity,
    triggerPrice: result.triggerPrice,
    triggerSource: result.triggerSource,
    execution: result.execution,
    ...(result.price ? { price: result.price } : {}),
    reduceOnly: result.reduceOnly,
    marginMode: result.marginMode,
    ...(result.leverage !== undefined ? { leverage: result.leverage } : {}),
    ...(tp ? { tpTriggerPrice: tp.triggerPrice } : {}),
    ...(sl ? { slTriggerPrice: sl.triggerPrice } : {}),
    createdTs: now,
    ...(intent.triggerDirection
      ? { triggerDirection: intent.triggerDirection }
      : {}),
    ...(result.tpsl?.carrier === 'platform' ? { tpsl: result.tpsl } : {}),
    ...(ttl ?? {}),
  };
  return {
    userId: account.userId,
    exchangeAccountId: account.id,
    exchange: account.exchange,
    symbol: result.symbol,
    planOrderId: result.planOrderId,
    clientOrderId: result.clientOrderId,
    simulated: result.simulated,
    data,
    exchangeCreatedAt: new Date(now),
    syncedAt: new Date(now),
  };
}

/**
 * See the comment at the call site in placePerpPlanOrder. Hitting the
 * (account, planOrderId) unique key (sync happened to write first) does
 * nothing; failures only warn. Exported for a real-DB guard (#226: what it
 * writes must be the table `spentPlanOrderIdsFor` reads).
 */
export async function seedPlanSnapshot(
  account: { id: string; userId: string; exchange: ExchangeId },
  result: PerpPlanOrderResult,
  intent: PerpPlanIntent,
  ttl?: PlanTtlFields,
): Promise<void> {
  try {
    // Raise the watermark before inserting: the in-flight reconciliation round
    // rebuilding the whole table from old readings would wipe this row for a
    // beat (#509)
    markMirrorPatched('plan', account.id);
    await db
      .insert(perpPlanOrders)
      .values(planSnapshotSeedRow(account, result, intent, Date.now(), ttl))
      .onConflictDoNothing();
  } catch (e) {
    console.warn(
      `[perp-plan] seed plan snapshot failed planOrdId=${result.planOrderId}: ${e instanceof Error ? e.message : e}`,
    );
  }
}

async function dropPlanSnapshot(
  exchangeAccountId: string,
  planOrderId: string,
): Promise<void> {
  // Raise the watermark before deleting: the in-flight reconciliation round
  // rebuilding the whole table from old readings would reinsert this row for
  // a beat (#509)
  markMirrorPatched('plan', exchangeAccountId);
  await db
    .delete(perpPlanOrders)
    .where(
      and(
        eq(perpPlanOrders.exchangeAccountId, exchangeAccountId),
        eq(perpPlanOrders.planOrderId, planOrderId),
      ),
    )
    .catch((e) => {
      console.warn(
        `[perp-plan] drop snapshot failed planOrdId=${planOrderId}: ${e instanceof Error ? e.message : e}`,
      );
    });
}
