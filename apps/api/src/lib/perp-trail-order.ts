import { createHash } from 'node:crypto';
import { schema } from '@hoko/db';
import type {
  ConditionalSpec,
  PerpTrailOrderRequest,
  PerpTrailOrderResult,
} from '@hoko/schemas';
import {
  absDistanceWithinBound,
  alignTriggerAwayFromAnchor,
  perpLegTriggerSource,
  perpTrailOrderDigestInput,
  slBeyondLiquidation,
} from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
import { insertTpslLegs } from './conditional-orders';
import { db } from './db';
import { decimalString, gridDecimalString, QTY_DP } from './decimal';
import { cached, getPublicClient, marketEnvTag } from './market';
import { resolveOptionAccount } from './option-order';
import {
  isInversePerp,
  isPerpTradeExchange,
  perpInstrumentMeta,
} from './perp-order';
import { refPriceOf } from './perp-plan';
import { snapshotLiquidationPrice } from './perp-position-tpsl';

const { conditionalOrders, perpPositions } = schema;

/**
 * Standalone trailing orders (Trail Stop / Trail Stop Limit): attach to an
 * existing position a trailing close leg not tied to a template (reduceOnly,
 * executed as an engine platform-side conditional order).
 *
 * Relation to "template trailing": the same engine state machine (activate →
 * track extreme → trigger on pullback), two entry points — the strategy entry
 * anchors on the entry price and converts the activation price from a
 * percentage; here the user gives the parameters directly (Link source /
 * offset / size / post-trigger execution), and the default activation price
 * = current price = active as soon as placed (matching IB behavior).
 *
 * Deliberate difference from position attach: **no lot ledger**. A trailing
 * trigger line anchors on the post-activation extreme, unrelated to entry
 * cost, so splitting per batch is meaningless; the size is simply "how much
 * to protect", defaulting to the whole-position snapshot.
 */

type Fail = { ok: false; status: 409 | 422 | 500 | 502; error: string };
const fail = (status: Fail['status'], error: string): Fail => ({
  ok: false,
  status,
  error,
});

export type PlacePerpTrailOrderResult =
  | { ok: true; result: PerpTrailOrderResult }
  | Fail;

/**
 * Idempotent identity: isomorphic to entry conditional orders' client_ref,
 * with a prefix separating the value space
 */
function derivedTrailClientRef(userId: string, key: string): string {
  const digest = createHash('sha256')
    .update(`${key}:${userId}`)
    .digest('hex')
    .slice(0, 12);
  return `tr${digest}`;
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as {
    code?: string;
    message?: string;
    cause?: { code?: string };
  } | null;
  if (e?.code === '23505' || e?.cause?.code === '23505') return true;
  return (
    typeof e?.message === 'string' &&
    e.message.includes('duplicate key value violates unique constraint')
  );
}

type ConditionalRow = typeof conditionalOrders.$inferSelect;

/**
 * Whether the **activation condition is already met** at the moment of
 * placing.
 *
 * The check is verbatim the same source as engine's `evaluateTrailing`
 * (`favorableUp ? price >= activation : price <= activation`), direction
 * taken from the position side — a standalone trailing order's activation
 * price is always on the favorable side (up for longs); that and how
 * `direction` is written are two expressions of the same fact.
 *
 * Why not "was an activation price passed" (the original check): **if the
 * user passes a price that's already been crossed, the condition is met just
 * the same**. Long at 2394 with activation 2203 (e.g. a negative activation
 * ROE in a custom rule): engine's first round sees `2394 >= 2203` on the spot
 * and starts trailing immediately; the original check only recognized "not
 * passed", so this order was stored without pre-activation, the ack returned
 * `immediateActivation: false`, and the frontend toast printed
 * "激活价 2203.58" (activation price 2203.58) — all three saying "it will
 * wait", when it doesn't.
 *
 * Both already-crossed directions count: the position having risen past the
 * user's activation price ("trail once it rises to 110" with current at 112)
 * and "entered a price on the losing side" are numerically the same thing;
 * the server can't tell them apart and needn't — **both mean "start trailing
 * now"**, so just say so. Expressing "start trailing once it falls to X" is a
 * different thing (reversed activation direction); see the passage next to
 * perpTrailOrderRequest.kind and the docs: in this system a trailing leg's
 * activation price is always on the favorable side.
 */
/**
 * Stored form of the activation price + whether to pre-activate; a pure
 * function for unit testing (see the comment at the call site in
 * placePerpTrailOrder for the check). `activateNow` is always judged on the
 * **raw** activation price; only prices "still waiting" are snapped to the
 * tick grid.
 */
export function resolveTrailActivation(args: {
  side: 'long' | 'short';
  current: number;
  activationPrice: string | undefined;
  tickSize: number | undefined;
}): { activation: string; activateNow: boolean } {
  if (args.activationPrice === undefined) {
    return { activation: decimalString(args.current, 12), activateNow: true };
  }
  const activateNow = activationAlreadyMet({
    side: args.side,
    refPrice: args.current,
    activationPrice: Number(args.activationPrice),
  });
  if (activateNow || args.tickSize === undefined || !(args.tickSize > 0)) {
    return { activation: args.activationPrice, activateNow };
  }
  const aligned = alignTriggerAwayFromAnchor(
    Number(args.activationPrice),
    args.current,
    args.side === 'long',
    args.tickSize,
  );
  return {
    activation:
      aligned === undefined
        ? args.activationPrice
        : gridDecimalString(aligned, args.tickSize),
    activateNow,
  };
}

/**
 * Stored form of the hard stop line (#225); a pure function for unit
 * testing.
 *
 * The checks mirror the fixed SL leg one by one — it **is** a fixed
 * stop-loss, just hung on a trailing leg:
 * - It must be on the **losing side** of the current price (long < current,
 *   short > current), otherwise it triggers as soon as placed: engine honors
 *   this line before activation too (`trailingEffectiveFloor`), so the first
 *   round's `trailingHit` holds and the whole position is closed. No separate
 *   check against the activation price: an uncrossed activation price is
 *   always on the favorable side, so a losing-side line is naturally on its
 *   other side; an already crossed activation price (active as soon as
 *   placed) is irrelevant to the floor.
 * - It may not lie beyond the liquidation price (`slBeyondLiquidation`, the
 *   same copy as the five attach / amend sites): the position is liquidated
 *   before price gets there, so the line never gets its turn, yet the panel
 *   shows "has a stop-loss".
 * - Snapped to the tick grid: aligned **farther from the current price**
 *   (down for longs, up for shorts), the same ruler as other trigger prices on
 *   the create side; nearest rounding could push a line hugging the current
 *   price across it. With no tick available it's stored as is (same as the
 *   activation price).
 */
export function resolveTrailHardStop(args: {
  side: 'long' | 'short';
  current: number;
  hardStopPrice: string;
  tickSize: number | undefined;
  liquidationPrice: number | undefined;
}):
  | { ok: true; hardStopPrice: string }
  | { ok: false; error: 'hard_stop_crossed' | 'sl_beyond_liquidation' } {
  const raw = Number(args.hardStopPrice);
  const crossed =
    args.side === 'long' ? raw >= args.current : raw <= args.current;
  if (crossed) return { ok: false, error: 'hard_stop_crossed' };
  if (
    slBeyondLiquidation({
      triggerPrice: raw,
      liquidationPrice: args.liquidationPrice,
      side: args.side,
    })
  ) {
    return { ok: false, error: 'sl_beyond_liquidation' };
  }
  if (args.tickSize === undefined || !(args.tickSize > 0)) {
    return { ok: true, hardStopPrice: args.hardStopPrice };
  }
  const aligned = alignTriggerAwayFromAnchor(
    raw,
    args.current,
    args.side === 'short',
    args.tickSize,
  );
  if (aligned === undefined) return { ok: false, error: 'hard_stop_crossed' };
  // Check the liquidation line again after aligning: rounding away from the
  // current price may push it just past the liquidation price
  if (
    slBeyondLiquidation({
      triggerPrice: aligned,
      liquidationPrice: args.liquidationPrice,
      side: args.side,
    })
  ) {
    return { ok: false, error: 'sl_beyond_liquidation' };
  }
  return {
    ok: true,
    hardStopPrice: gridDecimalString(aligned, args.tickSize),
  };
}

export function activationAlreadyMet(args: {
  /**
   * Absent = direction can't be determined (old rows' spec has no
   * positionSide). In that case **don't claim** "immediate activation" —
   * falling back to `'long'` would invert old short rows: an activation price
   * below the current price means "wait for it to fall" for a short (not
   * met), but read as a long it becomes "already crossed".
   */
  side: 'long' | 'short' | undefined;
  refPrice: number;
  activationPrice: number;
}): boolean {
  if (!(args.refPrice > 0) || !(args.activationPrice > 0)) return false;
  // Activation price = reference price: direction-independent, always met on
  // both sides (the blank-activation-price shape). Placed before the
  // direction check so the original behavior of old rows (no positionSide)
  // stays exactly the same
  if (args.refPrice === args.activationPrice) return true;
  if (args.side === undefined) return false;
  return args.side === 'long'
    ? args.refPrice >= args.activationPrice
    : args.refPrice <= args.activationPrice;
}

/**
 * The ack is always rebuilt from the persisted row (first call and replay
 * share one code path, so acks match verbatim)
 */
function resultFrom(
  row: ConditionalRow,
  simulated: boolean,
): { ok: true; result: PerpTrailOrderResult } | Fail {
  const spec = row.spec;
  /**
   * **Both** tp and sl must pass. This used to accept only `'sl'` — a
   * leftover from when kind was hard-coded, shaped like a guard but really an
   * assertion. Once kind was opened up it became the last trapdoor on this
   * path: the row was already inserted, yet the ack returned 500
   * internal_error, the user saw "placement failed" while the leg was in fact
   * placed, and cleanup couldn't find it either (the script had no id).
   *
   * Unit tests couldn't catch it (they check the spec's shape); it blew up
   * on real demo trading when the first tp leg ran.
   */
  if (
    (spec.kind !== 'tp' && spec.kind !== 'sl') ||
    !spec.trailing ||
    !spec.trigger
  ) {
    return fail(500, 'internal_error');
  }
  const callback =
    spec.trailing.callbackAbs !== undefined
      ? { type: 'abs' as const, value: spec.trailing.callbackAbs }
      : { type: 'pct' as const, value: spec.trailing.callbackPct ?? '0' };
  return {
    ok: true,
    result: {
      conditionalId: row.id,
      exchange: row.exchange,
      symbol: row.symbol,
      positionSide: spec.positionSide ?? 'long',
      quantity: spec.baseQty ?? '0',
      activationPrice: spec.trailing.activationPrice,
      /**
       * Active as soon as placed. Derived from **the two numbers at creation**
       * (`trigger.refPrice` is the reference price at the moment of placing,
       * `trailing.activationPrice` is the activation price), not from the
       * row's `state.trailingActivated`: the latter is changed by engine,
       * while a replayed ack must match the first verbatim — if engine
       * activated the leg between the two calls, the replay must not change
       * its story.
       */
      immediateActivation: activationAlreadyMet({
        // No `?? 'long'`: that's a display fallback for the ack's positionSide
        // cell; using it to determine direction would invert old short rows
        // without positionSide (see the comment on the function)
        side: spec.positionSide,
        refPrice: Number(spec.trigger.refPrice ?? 0),
        activationPrice: Number(spec.trailing.activationPrice),
      }),
      ...(spec.trailing.hardStopPrice !== undefined
        ? { hardStopPrice: spec.trailing.hardStopPrice }
        : {}),
      triggerSource: perpLegTriggerSource(spec.trigger.source),
      callback,
      execution: spec.execution.type,
      simulated,
    },
  };
}

async function replayByClientRef(
  userId: string,
  clientRef: string,
  simulated: boolean,
  requestDigest?: string,
): Promise<PlacePerpTrailOrderResult | undefined> {
  const existing = await db.query.conditionalOrders.findFirst({
    where: and(
      eq(conditionalOrders.clientRef, clientRef),
      eq(conditionalOrders.userId, userId),
    ),
  });
  if (!existing) return undefined;
  if (
    requestDigest &&
    existing.requestDigest &&
    existing.requestDigest !== requestDigest
  ) {
    return fail(409, 'idempotency_conflict');
  }
  console.log(
    `[audit] perp trail order idempotent replay user=${userId} clientRef=${clientRef} id=${existing.id}`,
  );
  return resultFrom(existing, simulated);
}

export async function placePerpTrailOrder(
  userId: string,
  req: PerpTrailOrderRequest,
  opts: { idempotencyKey?: string } = {},
): Promise<PlacePerpTrailOrderResult> {
  if (!isPerpTradeExchange(req.exchange)) {
    return fail(422, 'exchange_not_supported');
  }
  const resolved = await resolveOptionAccount(
    userId,
    req.exchange,
    req.accountId,
  );
  if ('ok' in resolved) return fail(422, resolved.error);
  const account = resolved.row;

  const clientRef = opts.idempotencyKey
    ? derivedTrailClientRef(userId, opts.idempotencyKey)
    : undefined;
  const requestDigest = opts.idempotencyKey
    ? createHash('sha256').update(perpTrailOrderDigestInput(req)).digest('hex')
    : undefined;
  // Idempotent replay first: the same iron rule as the other order paths
  // (before any check that can fail for external reasons)
  if (clientRef) {
    const replay = await replayByClientRef(
      userId,
      clientRef,
      account.simulated,
      requestDigest,
    );
    if (replay) return replay;
  }

  // — Position: read the local snapshot for side / margin mode / whole
  // position size (same basis as position attach) —
  const snapshots = await db.query.perpPositions.findMany({
    where: and(
      eq(perpPositions.exchangeAccountId, account.id),
      eq(perpPositions.symbol, req.symbol),
    ),
  });
  const matched = snapshots.filter(
    (s) =>
      (req.positionSide === undefined || s.side === req.positionSide) &&
      (req.marginMode === undefined || s.marginMode === req.marginMode),
  );
  if (matched.length === 0) return fail(422, 'no_position');
  if (new Set(matched.map((s) => s.side)).size > 1) {
    return fail(422, 'position_side_required');
  }
  if (new Set(matched.map((s) => s.marginMode)).size > 1) {
    return fail(422, 'margin_mode_required');
  }
  const side = matched[0]?.side;
  if (!side) return fail(422, 'no_position');
  // The single margin mode after designation (margin_mode_required above has
  // ruled out the coexistence ambiguity): goes into the spec; engine picks the
  // position by it at execution
  const marginMode = matched[0]?.marginMode;
  const totalBaseQty = matched.reduce(
    (n, s) => n + (Number((s.data as { quantity?: string }).quantity) || 0),
    0,
  );
  if (!(totalBaseQty > 0)) return fail(422, 'no_position');
  // Size clamped to the whole-position snapshot (engine clamps again at
  // execution by the live position and in-flight usage)
  const qty = Math.min(
    req.quantity !== undefined ? Number(req.quantity) : totalBaseQty,
    totalBaseQty,
  );
  if (!(qty > 0)) return fail(422, 'invalid_quantity');

  // Reject inverse (coin-margined) contracts: the whole chain's size basis is
  // linear base
  let grid: { tickSize: number; lotSize: number } | undefined;
  try {
    const meta = await perpInstrumentMeta(
      req.exchange,
      req.symbol,
      account.simulated,
    );
    if (isInversePerp(meta)) {
      return fail(422, 'inverse_contract_not_supported');
    }
    grid = { tickSize: meta.tickSize, lotSize: meta.lotSize };
  } catch {
    // Unavailable metadata doesn't block (engine fetches it again at
    // execution; placing a conditional order has no exchange side effects)
  }
  // Size snapped to the lot grid (review item 7): engine's alignCloseQty
  // aligns again at execution; aligning here first makes the size printed in
  // the panel and notifications exactly what will be closed, with no float
  // tail
  const qtyAligned =
    grid && grid.lotSize > 0
      ? Math.floor(qty / grid.lotSize + 1e-9) * grid.lotSize
      : qty;
  if (!(qtyAligned > 0)) return fail(422, 'invalid_quantity');

  /**
   * Current price (same basis as the Link source): default activation price
   * = current price = active as soon as placed.
   *
   * The price comes from `refPriceOf`; **don't write another ternary here**
   * (same basis as perp-position-tpsl's currentRefPrice): the homemade copy
   * lumped index into the mark branch — this order's activation check,
   * extreme starting point, and the `callback_abs` upper-bound reference
   * would all land on the mark price axis while engine advances it on the
   * index price, the two tracks differing by a basis (measured 41 points on
   * OKX). `refPriceOf` deliberately doesn't fall back for index price; if it
   * can't be read, the order is rejected below with
   * `reference_price_unavailable` rather than substituting mark price.
   */
  let current: number;
  try {
    const ticker = await cached(
      `perp:mark:${req.exchange}${marketEnvTag(req.exchange, account.simulated)}:${req.symbol}`,
      1_500,
      () =>
        getPublicClient(req.exchange, {
          simulated: account.simulated,
        }).getTicker({
          exchange: req.exchange,
          marketType: 'perp',
          symbol: req.symbol,
        }),
    );
    current = refPriceOf(ticker, req.triggerSource);
  } catch {
    return fail(502, 'reference_price_unavailable');
  }
  if (!(current > 0)) return fail(502, 'reference_price_unavailable');
  /**
   * Activation price snapped to the tick grid (review item 7): aligned in the
   * favorable direction **farther from the current price** (ceil for longs,
   * floor for shorts), the same ruler as other trigger prices on the create
   * side (alignTriggerAwayFromAnchor). Nearest rounding could push an
   * activation price hugging the current price to the other side, turning
   * "wait until it rises to X" into "active as soon as placed". Blank (=
   * current price, active as soon as placed) isn't aligned: it isn't a price
   * the user entered.
   */
  /**
   * **First judge "is the activation condition already met" on the raw
   * price; if met, don't align** (fifth review batch, item 1):
   * `alignTriggerAwayFromAnchor`'s contract is "if not past the anchor, push
   * one tick beyond it", so feeding it an already crossed activation price
   * (long at 2394, entered 2203) pushes it to 2394.1, `activationAlreadyMet`
   * below then judges false and there's no pre-activation — as the price
   * keeps falling this trailing stop can never activate, exactly the zero
   * protection shape fixed by audit H5. Only activation prices "still
   * waiting" need snapping, and must go in the favorable direction farther
   * from the current price (nearest rounding could push an activation price
   * hugging the current price to the other side, turning "wait until it rises
   * to X" into "active as soon as placed").
   */
  const { activation, activateNow } = resolveTrailActivation({
    side,
    current,
    activationPrice: req.activationPrice,
    tickSize: grid?.tickSize,
  });
  /**
   * **Blank = active as soon as placed** (audit H5, 2026-09-02).
   *
   * Previously "current price" was written as the activation price, relying
   * on engine's first round finding `price >= activation`. But between the
   * two price reads lie a DB write and a polling round; if the price drops
   * just one tick, this order **can never activate** — and it's a stop
   * order: before activation it doesn't track, doesn't close, does nothing;
   * the user thinks protection is in place while there's zero protection, and
   * no action is taken however far it falls.
   * Smoke tests always fed "the activation price itself" as the price,
   * neatly sidestepping this window, so they were always green.
   *
   * So when blank, **mark it activated on insert**, with the extreme set to
   * the creation price: the pullback starts counting from this moment,
   * matching the user's expectation of "a trailing stop effective
   * immediately".
   *
   * **The check is relaxed from "was an activation price passed" to "is the
   * activation condition already met"**: if the user passes an already crossed
   * price (long at 2394, activation 2203), engine's first round activates on
   * the spot anyway, yet the original check treated it as "wait" — no
   * pre-activation, ack returns false, toast prints "激活价 2203.58"
   * (activation price 2203.58). All three say "it will wait", and it doesn't.
   * Same window, same H5 reasoning, just with the entry widened from "blank"
   * to "already crossed": such orders are also stored as activated, so the
   * behavior matches the ack and no longer depends on the price still being
   * on the crossed side when engine's first polling round comes.
   *
   * An activation price not yet crossed is left alone — that's what "start
   * trailing once it rises to X" means.
   *
   * The `req.activationPrice === undefined` branch **short-circuits
   * explicitly instead of merging into the comparison below**: when blank,
   * the activation price is `decimalString(current, 12)`, and comparing it
   * would require a `number → decimal string → number` round trip. Today
   * every price on this path comes from exchange strings (`refPriceOf` only
   * parses, never computes) and tick ≥ 1e-8, so the round trip is exact; but
   * audit H5's "blank always activates" is a **guarantee** and shouldn't
   * hinge on a precision assumption.
   */
  // activateNow was computed above on the **raw** activation price (alignment
  // only applies to prices "still waiting")

  // Hard stop line (#225): see resolveTrailHardStop for the check. Uses the
  // same current price as the activation price (same source, same instant)
  let hardStopPrice: string | undefined;
  if (req.hardStopPrice !== undefined) {
    const hs = resolveTrailHardStop({
      side,
      current,
      hardStopPrice: req.hardStopPrice,
      tickSize: grid?.tickSize,
      liquidationPrice: await snapshotLiquidationPrice(
        account.id,
        req.symbol,
        side,
      ),
    });
    if (!hs.ok) return fail(422, hs.error);
    hardStopPrice = hs.hardStopPrice;
  }

  /**
   * Upper bound for the absolute amount (audits M1/M4, 2026-09-02).
   *
   * The percentage form has long been limited to `< 100`, with the reason
   * written on `perpTrailCallback`: a pullback line at ≥100% is ≤ 0 and never
   * triggers. The absolute form is **the same thing in another unit**, yet
   * only required "positive" — the schema layer can't stop it because it has
   * no price context; only here can.
   *
   * A long on DOGE at 0.20 entering a callback of "1.00" (meant as 1%):
   * `extreme − 1.00` is always negative, `trailingHit(price <= level)` is
   * always false, the panel keeps showing "监控中" (Monitoring), the user
   * thinks the stop is managing it, yet this leg will never move in its
   * lifetime. Same for limit offsets — `trigger − 1.00` ≤ 0 makes the
   * executor return `invalid_limit_price` (non-retryable) → the leg is
   * written failed at the very moment it's most needed.
   *
   * For a long the bound is `abs < reference price`. The reference price is
   * the activation price (current price by default) — both the pullback and
   * the concession are measured from that line. A short's lines are
   * `extreme + abs` and `trigger + abs` (closing buys): always positive, no
   * bound. The comparison is the shared `absDistanceWithinBound` (#1476) —
   * this used to bound both sides while the protection-set path bounded
   * longs only.
   */
  const absBound = {
    reference: Number(activation),
    lineBelow: side === 'long',
  };
  if (
    req.callback.type === 'abs' &&
    !absDistanceWithinBound({
      distance: Number(req.callback.value),
      ...absBound,
    })
  ) {
    return fail(422, 'callback_abs_too_large');
  }
  if (
    req.limitOffsetAbs !== undefined &&
    !absDistanceWithinBound({
      distance: Number(req.limitOffsetAbs),
      ...absBound,
    })
  ) {
    return fail(422, 'limit_offset_abs_too_large');
  }

  // Direction semantics match protection legs: favorable = the position's
  // profit direction (up for longs). Activation means "price crosses the
  // activation price into the favorable zone"; a long order whose activation
  // price is below the current price activates as soon as placed — the same
  // path as the default behavior, no special case needed.
  const direction =
    side === 'long' ? ('risesTo' as const) : ('fallsTo' as const);
  /**
   * The leg's type is a **label**, not a behavior switch (see the long
   * comment on perpTrailOrderRequest.kind): the default `'sl'` preserves the
   * hard-coded behavior and existing callers from before this field shipped,
   * and `'tp'` doesn't activate any branch in engine either — both tp/sl
   * forks there require `row.groupId`, and a standalone trailing order's
   * groupId is always null.
   *
   * Both places must be written: `spec.kind` feeds leg attribution in
   * `platformTpslViewLegs`, while the row's `kind` column feeds notification
   * titles (KIND_LABEL), panel rows and two other leg attributions
   * (perp-activity / tpsl-amend both read the row's column). Changing only
   * one would show the same leg as TP on the panel and SL in notifications.
   */
  const legKind = req.kind ?? 'sl';
  const spec: ConditionalSpec = {
    kind: legKind,
    trigger: {
      source: req.triggerSource,
      direction,
      // No price: the activation price lives only in
      // trailing.activationPrice (#1487)
      refPrice: decimalString(current, 12),
    },
    execution: {
      type: req.execution,
      ...(req.execution === 'limit' && req.limitOffsetPct !== undefined
        ? { limitOffsetPct: req.limitOffsetPct }
        : {}),
      ...(req.execution === 'limit' && req.limitOffsetAbs !== undefined
        ? { limitOffsetAbs: req.limitOffsetAbs }
        : {}),
    },
    ratioPct: '100',
    trailing: {
      activationPrice: activation,
      ...(req.callback.type === 'abs'
        ? { callbackAbs: req.callback.value }
        : { callbackPct: req.callback.value }),
      ...(hardStopPrice !== undefined ? { hardStopPrice } : {}),
    },
    anchorPremium: decimalString(current, 12),
    positionSide: side,
    ...(marginMode ? { marginMode } : {}),
    baseQty: decimalString(qtyAligned, QTY_DP),
  };

  let row: ConditionalRow | undefined;
  try {
    // spec.kind is legKind (the row's kind column comes from it)
    [row] = await insertTpslLegs(
      db,
      {
        userId,
        account,
        ref: { exchange: req.exchange, marketType: 'perp', symbol: req.symbol },
        // Protecting an existing position: active right away (there's no
        // "waiting for the entry to fill")
        legStatus: 'active',
        // A standalone trailing order belongs to no group
        groupId: null,
        // Logged below with the full parameters
        audit: false,
      },
      [
        {
          spec,
          // Blank activation price = effective immediately (audit H5):
          // doesn't rely on engine's first round re-checking the price
          ...(activateNow
            ? {
                state: {
                  trailingActivated: true,
                  trailingExtreme: decimalString(current, 12),
                },
              }
            : {}),
          ...(clientRef ? { clientRef } : {}),
          ...(requestDigest ? { requestDigest } : {}),
        },
      ],
    );
  } catch (err) {
    if (isUniqueViolation(err) && clientRef) {
      const replay = await replayByClientRef(
        userId,
        clientRef,
        account.simulated,
        requestDigest,
      );
      if (replay) return replay;
    }
    console.error(
      `[ALERT][perp-trail] create FAILED user=${userId} symbol=${req.symbol}: ${err instanceof Error ? err.message : err}`,
    );
    return fail(500, 'internal_error');
  }
  if (!row) return fail(500, 'internal_error');
  console.log(
    `[audit] perp trail order created user=${userId} id=${row.id} symbol=${req.symbol} side=${side} qty=${decimalString(qty, QTY_DP)} activation=${activation}${activateNow ? '(immediate)' : ''}${hardStopPrice !== undefined ? ` hardStop=${hardStopPrice}` : ''} callback=${req.callback.type}:${req.callback.value} execution=${req.execution} simulated=${account.simulated}`,
  );
  return resultFrom(row, account.simulated);
}
