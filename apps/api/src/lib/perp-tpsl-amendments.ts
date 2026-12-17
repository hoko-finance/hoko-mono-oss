import { schema } from '@hoko/db';
import type { AttachedTpSl } from '@hoko/exchange-adapters';
import {
  AuthError,
  InvalidOrderError,
  OrderGoneError,
  PermissionError,
  PreWriteTimeoutError,
  RateLimitError,
  UnsupportedError,
} from '@hoko/exchange-adapters';
import type { PerpTpslLeg, PositionTpslLeg } from '@hoko/schemas';
import { db } from './db';

const { perpTpslAmendments } = schema;
type PerpTpslAmendmentLegState = schema.PerpTpslAmendmentLegState;

/**
 * Writes amend audits for native perp TP/SL legs (Issue #390; for the
 * table's semantics and "why not write back to raw.tpsl", see the
 * perp_tpsl_amendments comment in packages/db).
 */
export type PerpTpslAmendmentRow = typeof perpTpslAmendments.$inferInsert;

/**
 * When an amend request fails, **could** the change already have taken
 * effect on the exchange?
 *
 * Explicit rejections (bad params / order gone / permission / rate limit /
 * unsupported) = nothing changed on the exchange; returns undefined and no
 * audit row is written. Everything else is `ack_unknown`: timeouts
 * (withTimeout throws a bare Error), network, upstream unavailable, unseen
 * errors — the request may already have reached matching. Better to record
 * one extra "don't know whether it took" than to let a price amend that
 * really took effect be untraceable locally: that is exactly the hole #390
 * plugs.
 *
 * ⚠️ This is an **over-recording** definition: `ack_unknown` only says "can't
 * rule out that it took effect", **not** "the request was definitely sent".
 * Steps the adapter takes before sending can also land here (e.g. a
 * NetworkError while fetching instrument metadata), in which case the
 * exchange actually received nothing. During reconciliation it can only be
 * read as "to be verified", never as "amended".
 *
 * The one class that is **certainly** not sent is already split out: a
 * pre-write read cut off by the deadline (PreWriteTimeoutError, #560) — the
 * amend POST never left, so like explicit rejections it is not recorded.
 * Timeouts / network errors after the POST went out are still recorded as
 * ack_unknown.
 */
export function amendFailureOutcome(e: unknown): 'ack_unknown' | undefined {
  if (
    e instanceof PreWriteTimeoutError ||
    e instanceof InvalidOrderError ||
    e instanceof OrderGoneError ||
    e instanceof PermissionError ||
    e instanceof AuthError ||
    e instanceof RateLimitError ||
    e instanceof UnsupportedError
  ) {
    return undefined;
  }
  return 'ack_unknown';
}

/**
 * Position-level protection leg read back from the exchange → "before" in
 * the audit
 */
export function positionLegState(
  leg: PositionTpslLeg,
): PerpTpslAmendmentLegState {
  return {
    triggerPrice: leg.triggerPrice,
    source: leg.source,
    execution: leg.execution,
    ...(leg.execution === 'limit' && leg.orderPrice
      ? { orderPrice: leg.orderPrice }
      : {}),
    ...(leg.quantity ? { quantity: leg.quantity } : {}),
  };
}

/**
 * The payload sent by a position-level amend (amendPerpPositionTpsl's
 * legPayload) layered on the pre-amend leg → "after" in the audit. Fields not
 * sent = unchanged on the exchange; take the pre-amend value.
 */
export function positionLegAfter(
  before: PositionTpslLeg,
  payload: {
    triggerPrice: string;
    triggerSource?: PositionTpslLeg['source'];
    execution?: PositionTpslLeg['execution'];
    price?: string;
    /**
     * Size sent back on amend; differs from before if clamped (#566),
     * absent = untouched
     */
    quantity?: string | undefined;
  },
): PerpTpslAmendmentLegState {
  const execution = payload.execution ?? before.execution;
  // When the target is market, legPayload carries no price at all, and the
  // order price left over from before no longer means anything
  const orderPrice =
    execution === 'limit' ? (payload.price ?? before.orderPrice) : undefined;
  return {
    triggerPrice: payload.triggerPrice,
    source: payload.triggerSource ?? before.source,
    execution,
    ...(orderPrice ? { orderPrice } : {}),
    ...((payload.quantity ?? before.quantity)
      ? { quantity: payload.quantity ?? before.quantity }
      : {}),
  };
}

/**
 * Frozen leg of a resting order → leg state in the audit. `PerpTpslLeg` has
 * no execution field: an order price means limit, none means market (the same
 * rule as the conversion amendLocked sends to the adapter).
 */
export function attachedLegState(leg: PerpTpslLeg): PerpTpslAmendmentLegState {
  return {
    triggerPrice: leg.triggerPrice,
    source: leg.source,
    execution: leg.orderPrice ? 'limit' : 'market',
    ...(leg.orderPrice ? { orderPrice: leg.orderPrice } : {}),
  };
}

/**
 * Writes the audit. **Never throws**: the amend already took effect on the
 * exchange (or its outcome is unknown); failing to write the audit can only
 * raise an alert, never report a successful amend as failed — that would
 * make the user click again and amend a second time.
 */
/**
 * Audit row for amending attached legs of a plan order
 * (amendPerpPlanOrderTpsl) (review item 21). Empty `before` = this adds a
 * new leg (built on the fly by legOf); execution mode and order price come
 * from the attached leg's original values read back from the exchange — this
 * form offers no way to change them.
 */
export function planAttachedAmendAuditRows(args: {
  userId: string;
  exchangeAccountId: string;
  exchange: PerpTpslAmendmentRow['exchange'];
  simulated: boolean;
  symbol: string;
  positionSide: 'long' | 'short' | undefined;
  planOrderId: string;
  changes: {
    leg: PerpTpslLeg['leg'];
    before: AttachedTpSl | undefined;
    /** Absent = the leg was removed (in-flight protection set, #1666) */
    after: AttachedTpSl | undefined;
  }[];
  outcome: PerpTpslAmendmentRow['outcome'];
}): PerpTpslAmendmentRow[] {
  const state = (l: AttachedTpSl): PerpTpslAmendmentLegState => ({
    triggerPrice: String(l.triggerPrice),
    source: l.source,
    execution: l.execution,
    ...(l.execution === 'limit' && l.price !== undefined
      ? { orderPrice: String(l.price) }
      : {}),
  });
  return args.changes.map((c) => ({
    userId: args.userId,
    exchangeAccountId: args.exchangeAccountId,
    exchange: args.exchange,
    simulated: args.simulated,
    symbol: args.symbol,
    positionSide: args.positionSide ?? null,
    target: 'plan_attached' as const,
    exchangeOrderId: args.planOrderId,
    leg: c.leg,
    before: c.before ? state(c.before) : null,
    after: c.after ? state(c.after) : null,
    outcome: args.outcome,
  }));
}

export async function recordPerpTpslAmendments(
  rows: PerpTpslAmendmentRow[],
): Promise<void> {
  if (rows.length === 0) return;
  try {
    await db.insert(perpTpslAmendments).values(rows);
  } catch (e) {
    console.error(
      `[perp-tpsl-amend-audit] insert failed account=${rows[0]?.exchangeAccountId} ex=${rows[0]?.exchangeOrderId} legs=${rows
        .map((r) => `${r.leg}:${r.after?.triggerPrice ?? '-'}`)
        .join(',')}: ${e instanceof Error ? e.message : e}`,
    );
  }
}

/**
 * Audit row for a position-level amend (amendPerpPositionTpsl): **only the
 * leg that actually changed is recorded**.
 *
 * That path always sends both legs (the unchanged one echoes its current
 * values; see the comment there for why). Recording what was sent would add
 * an empty "TP A → A" change every time the SL is amended, which then has to
 * be weeded out by hand during reconciliation. Whether a leg changed is
 * decided by the caller (tpChanged / slChanged already include source and
 * execution-mode changes).
 */
export function positionAmendAuditRows(args: {
  userId: string;
  exchangeAccountId: string;
  exchange: PerpTpslAmendmentRow['exchange'];
  simulated: boolean;
  symbol: string;
  positionSide: 'long' | 'short' | undefined;
  orderId: string;
  changes: {
    before: PositionTpslLeg;
    payload: Parameters<typeof positionLegAfter>[1];
  }[];
  outcome: PerpTpslAmendmentRow['outcome'];
}): PerpTpslAmendmentRow[] {
  return args.changes.map(({ before, payload }) => ({
    userId: args.userId,
    exchangeAccountId: args.exchangeAccountId,
    exchange: args.exchange,
    simulated: args.simulated,
    symbol: args.symbol,
    positionSide: args.positionSide ?? null,
    target: 'position_leg' as const,
    exchangeOrderId: args.orderId,
    legClientOrderId: before.clientOrderId ?? null,
    leg: before.leg,
    before: positionLegState(before),
    after: positionLegAfter(before, payload),
    outcome: args.outcome,
  }));
}

/**
 * Audit row for amending attached legs of a resting order
 * (amendPerpOrderTpsl). That path writes back `raw.tpsl` as a whole group
 * and keeps only the latest version; here we record **every** change named
 * to the exchange (`set` / `remove`). `keep` (untouched) and `remove_local`
 * (never hit the exchange) are not recorded.
 */
export function attachedAmendAuditRows(args: {
  userId: string;
  order: {
    id: string;
    exchangeAccountId: string;
    exchange: PerpTpslAmendmentRow['exchange'];
    simulated: boolean;
    symbol: string;
  };
  exchangeOrderId: string;
  changes: {
    leg: PerpTpslLeg['leg'];
    before: PerpTpslLeg | undefined;
    after: PerpTpslLeg | undefined;
  }[];
  outcome: PerpTpslAmendmentRow['outcome'];
}): PerpTpslAmendmentRow[] {
  /**
   * A frozen leg with `registered: false` is recorded as "absent before":
   * the exchange never registered that leg, so this set is an **addition**
   * on the exchange side. Recording the local snapshot as "A → B" would make
   * reconciliation think A was in effect right before the amend (same basis
   * as planAttachedLeg's `cur`).
   */
  const beforeState = (l: PerpTpslLeg | undefined) =>
    l && l.registered !== false ? attachedLegState(l) : null;
  return args.changes.map((c) => ({
    userId: args.userId,
    exchangeAccountId: args.order.exchangeAccountId,
    exchange: args.order.exchange,
    simulated: args.order.simulated,
    symbol: args.order.symbol,
    // The main order's side can't tell the position side (in net mode a buy
    // may be reducing a short); better to leave it empty
    positionSide: null,
    target: 'order_attached' as const,
    exchangeOrderId: args.exchangeOrderId,
    localOrderId: args.order.id,
    leg: c.leg,
    before: beforeState(c.before),
    after: c.after ? attachedLegState(c.after) : null,
    outcome: args.outcome,
  }));
}

/**
 * The `ackUnknown` flag an amend endpoint's 502 must carry when the amend
 * call itself failed with an outcome-unknown error (same classification as
 * {@link amendFailureOutcome}).
 *
 * Without it the 502 reads as "definitely failed": the 2026-11-13 Bitget
 * paper-trading run timed out on a plan order amend (withTimeout 10s), the
 * dialog said "1 条没改上" and the toast "请稍后重试" — but the exchange had
 * already moved the trigger to 96000. Accepted ≠ done: the frontend must say
 * "result unknown, refreshed, please check" instead, so the user neither
 * retries blindly nor thinks the protection is missing.
 *
 * Only spread it into a failure that came from **the amend call itself**:
 * a timeout on a read before the call (live order, instrument meta) means
 * nothing was sent, and flagging it would cry wolf.
 */
export function amendAckUnknown(e: unknown): { ackUnknown?: true } {
  return amendFailureOutcome(e) ? { ackUnknown: true } : {};
}
