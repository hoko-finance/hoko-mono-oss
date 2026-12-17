/**
 * Position protection tri-state and coverage quantity.
 *
 * ## Why by covered quantity rather than order count
 * One naked order of 100 contracts + one 1-contract order with legs is
 * "1/2 partial" by count, but actual coverage is about 1%.
 *
 * ## Numerator basis
 * Uses **the executor's target close quantity basis** (`srcFilled ×
 * ratioPct/100 − closedSoFar`, the same arithmetic the executor uses for
 * target) — that is "how much these legs will really still sell". Using the
 * local filled quantity as numerator comes from a different source than the
 * exchange position snapshot: open 10 contracts with legs, manually close 6,
 * and the denominator is 4 while the numerator is still 10, so the panel
 * shows "已保护 10/4" (Protected 10/4). Hence an **explicit clamp** to the
 * position size.
 *
 * ## Units
 * **Base quantity throughout**; "contracts" appear only in the output's
 * display layer (`orders.quantity/filled_quantity` store baseQty, and
 * `option_positions.quantity` uses the same basis, so the arithmetic is
 * unit-consistent). Internal fields are always explicitly named
 * `*BaseQty`; a unitless `coveredQty` is forbidden.
 */

/** One live leg of a given kind (laddered stages have several) */
export interface CoverageLegInput {
  kind: 'tp' | 'sl';
  /** This leg's close ratio % (of the opening filled quantity) */
  ratioPct: number;
  /**
   * Quantity this leg has already closed (base) — accumulated over retries /
   * multiple child generations
   */
  closedSoFar: number;
}

export interface CoverageOrderInput {
  localOrderId: string;
  /** orders.filled_quantity (base) */
  filledBaseQty: number;
  /**
  /**
   * Non-empty `orders.tpsl.attached` = protection sits **on the exchange
   * side** and is really in effect. This phase has no OKX algo
   * reconciliation and no exchangeStatus, so it is counted most
   * conservatively as "still fully in effect": ratioPct takes the frozen
   * original from `orders.tpsl.rules`, and `closedSoFar` is always 0.
   */
  exchangeAttached: boolean;
  /** Frozen ratio when exchangeAttached (absent treated as 100%) */
  attachedRatioPct?: { tp?: number; sl?: number };
  /**
   * Platform-side live legs (pending/active, or done with placed child
   * orders still in flight)
   */
  legs: CoverageLegInput[];
}

/**
 * A live **position-level** leg (#1492): a TP/SL that protects the position
 * as a whole rather than one opening order (`source_order_id IS NULL`, group
 * = a position group), the shape perps' protection set already writes.
 *
 * Why its own input rather than a pseudo order in `orders`: it has no
 * opening order, so it must never become an attach candidate
 * (`gapOrderIds`) nor count toward "what local orders explain"
 * (`foreignPosition`); and its base isn't any order's fill — it is the
 * position size frozen when the set was written (`spec.baseQty`), the same
 * base the executor closes against (`loadCloseBase`: frozen base first).
 */
export interface CoveragePositionLegInput extends CoverageLegInput {
  /** spec.baseQty (base). Legs without one never close (see the caller) */
  baseQty: number;
}

/**
 * Same arithmetic as the per-order legs (`legBaseQty`), with each leg's own
 * frozen base in place of the order's fill.
 */
function positionLegsBaseQty(
  legs: readonly CoveragePositionLegInput[],
  kind: 'tp' | 'sl',
): number {
  let sum = 0;
  for (const l of legs) {
    if (l.kind !== kind) continue;
    sum += Math.max(0, (l.baseQty * l.ratioPct) / 100 - l.closedSoFar);
  }
  return sum;
}

/**
 * "Does this order count as protected" — **the attach candidate set and the
 * covered judgment share one helper**. If the two wrote their own
 * definitions you'd get "the gate lets it through but attach finds nothing"
 * (or the reverse).
 *
 * Exchange-side attached orders must count as covered: they have no legs at
 * all in conditional_orders, and without explicitly recognizing them they'd
 * enter the attach candidates and then be rejected one by one as
 * `exchange_attached_tpsl`.
 */
export function isOrderCovered(o: CoverageOrderInput): boolean {
  return o.exchangeAttached || o.legs.length > 0;
}

/**
 * Non-empty `orders.tpsl.attached` = protection sits **on the exchange
 * side** and is really in effect (native attach).
 *
 * It sits in the domain layer alongside `hasInFlightChildOrders` /
 * `isOrderCovered` because three chains each need this check once (api's
 * attach/cancel/rebind orchestration, the propagation list's inflight
 * filter, the propagation item's execution body); previously all three
 * wrote `(order.tpsl?.attached?.length ?? 0) > 0` themselves. The check is
 * written against the **snapshot**, not hard-coded per exchange: switching
 * to another exchange that supports attach needs no caller changes.
 *
 * ## For options this check is currently always false — it's an interface,
 * not dead code
 *
 * Probed on both exchanges 2026-09-02: neither options exchange this product
 * supports has an exchange-side protection carrier. Deribit's capability
 * declares `orders.attachedTpSl.option = false` outright; OKX options don't
 * parse `attachAlgoOrds` at all (invalid values raise no error, real fills
 * register nothing), and from the same day capability was changed to
 * `option: false` too, so **the option chain never sends attach to the
 * exchange anymore**, and `orders.tpsl.attached` is always an empty array
 * for options (verified against all historical data: of 32 OKX option
 * orders with templates and 1 Deribit, 0 have non-empty attached).
 *
 * So the six call sites below are unreachable for options — but **don't
 * delete them for that reason**:
 * - The check reads snapshot data, not exchange identity; the day an
 *   exchange that truly supports option attach is added (or OKX changes
 *   behavior), it must take effect immediately — it guards against the
 *   double close of "exchange-side TP and engine TP each closing once", and
 *   deleting it means rethinking all four orchestration points;
 * - The perp side has a separate `orders.raw.tpsl` + `registered` tri-state
 *   (verifyAttachedTpsl in perp-order.ts); the two are independent, don't
 *   mix them.
 *
 * Recurrence/invalidation check: if non-empty `orders.tpsl.attached` rows
 * ever appear on options, some exchange's capability or behavior changed,
 * and this comment should be rewritten then.
 */
export function hasExchangeAttachedLegs(order: {
  tpsl?: { attached?: unknown[] } | null;
}): boolean {
  return (order.tpsl?.attached?.length ?? 0) > 0;
}

function legBaseQty(o: CoverageOrderInput, kind: 'tp' | 'sl'): number {
  if (o.exchangeAttached) {
    const pct = (
      kind === 'tp' ? o.attachedRatioPct?.tp : o.attachedRatioPct?.sl
    ) as number | undefined;
    // Absent treated as 100%: legacy snapshots may not have recorded rules,
    // and counting 0 would show "unprotected" and push the user to attach —
    // exactly the entry to "exchange-side TP and engine TP each closing
    // once". When the other leg has an explicit ratio, this leg truly isn't
    // configured (not "unknown"), so count 0.
    if (pct === undefined) {
      const other =
        kind === 'tp' ? o.attachedRatioPct?.sl : o.attachedRatioPct?.tp;
      return other === undefined ? o.filledBaseQty : 0;
    }
    return (o.filledBaseQty * pct) / 100; // closedSoFar always 0 (no algo)
  }
  let sum = 0;
  for (const l of o.legs) {
    if (l.kind !== kind) continue;
    sum += Math.max(0, (o.filledBaseQty * l.ratioPct) / 100 - l.closedSoFar);
  }
  return sum;
}

/**
 * Covered quantity (base) of a single opening order.
 * Laddered stages of the same kind are summed; **tp and sl take the max,
 * not the sum** — the two legs are mutually exclusive exits, and summing
 * would count "has both TP and SL" as 200% coverage.
 */
export function orderCoveredBaseQty(o: CoverageOrderInput): number {
  return Math.min(
    o.filledBaseQty,
    Math.max(legBaseQty(o, 'tp'), legBaseQty(o, 'sl')),
  );
}

export interface CoverageResult {
  protection: 'full' | 'partial' | 'none';
  partialReasons: ('order_gaps' | 'within_order_partial')[];
  coveredBaseQty: number;
  totalBaseQty: number;
  coveredContracts?: number;
  totalContracts?: number;
  tp: { baseQty: number; contracts?: number };
  sl: { baseQty: number; contracts?: number };
  /**
   * Local opening orders can't explain the current position size (opened
   * elsewhere / manually closed)
   */
  foreignPosition: boolean;
  /**
   * Opening orders with no live legs that can be attached (the gaps
   * candidate set, same definition as isOrderCovered)
   */
  gapOrderIds: string[];
}

/**
 * base → contracts: converted by the ratio of **the same position
 * snapshot**, introducing no second source of truth.
 *
 * **First floor the base quantity to the contract's lot step, then convert
 * to contracts** (the intent of 2026-09-25 review item 5: 50% of 3
 * contracts = 1.5, the executor can actually close only 1, so the panel
 * mustn't print 1.5). The ruler must be the executor's — `alignCloseQty`
 * floors by lot step (in base) — not the display unit "contracts": an OKX
 * contract is ctMult base with a step of one contract; Deribit contracts are
 * base quantity with a step of 0.1. Batch five once changed it to "floor
 * only if the full position's contract count is an integer", guessing the
 * exchange from the **shape** of the count: a Deribit position of 1 BTC
 * (contracts=1) × 50% was still floored to 0 (2026-09-26 release re-review).
 * Shape can't reveal the step; the step has to be passed in.
 *
 * `lotBaseQty` absent (metadata unavailable) = no flooring, linear: better
 * to print half a contract extra than print real protection as 0. The base
 * quantity path is always linear (that's the target-quantity basis before
 * executor alignment).
 */
function toContracts(
  baseQty: number,
  totalBaseQty: number,
  contracts: number | undefined,
  lotBaseQty: number | undefined,
): number | undefined {
  if (contracts === undefined || !(totalBaseQty > 0)) return undefined;
  // 1e-9 guard by step count: a 3-contract position 0.03 / 0.01 comes back
  // as 2.9999999999999996 steps and must not floor to 2
  const aligned =
    lotBaseQty !== undefined && lotBaseQty > 0
      ? Math.floor(baseQty / lotBaseQty + 1e-9) * lotBaseQty
      : baseQty;
  // Strip conversion float noise (0.01 × 3 / 0.03 × 3 etc.); the output is
  // a display value
  return Number(((aligned / totalBaseQty) * contracts).toFixed(10));
}

/**
 * Ledger-basis "what this position is made of".
 *
 * Absent = **the ledger hasn't been opened for this account yet** (first
 * projection hasn't run), falling back to order-basis inference. The
 * fallback must exist and must go this way: reading "ledger not opened" as
 * "no lots at all" would show every normal position as `foreignPosition`
 * ("非本平台建立", not opened on this platform) and shut the attach entry
 * entirely.
 */
export interface CoverageLedgerInput {
  /**
   * Remainder attributable to fills (sum of remaining_qty in position_lots
   * where source ≠ 'genesis')
   */
  knownBaseQty: number;
  /**
   * Remainder of unknown origin (source = 'genesis'): we genuinely don't know
   * this part's cost price
   */
  genesisBaseQty: number;
}

export function computeCoverage(args: {
  orders: CoverageOrderInput[];
  /** Position snapshot base quantity (option_positions.quantity) */
  totalBaseQty: number;
  /**
   * Position snapshot contract count (position.contracts); absent = the
   * market has no notion of contracts
   */
  contracts?: number;
  /**
   * The contract's quantity step (**in base**, = the lotSize from contract
   * trading rules, the same ruler as the executor's close alignment). Only
   * affects display rounding of contracts; absent = no rounding (see
   * toContracts).
   */
  lotBaseQty?: number;
  /** Dimensional tolerance: on the order of one minimum tick */
  tolerance?: number;
  /**
   * Lot-ledger-basis composition (absent = ledger not opened, fall back to
   * order basis).
   *
   * With it, `foreignPosition` turns from **inference** into **fact**: the
   * old check was "sum of local opening fills ≠ position size", and that gap
   * could come from a position opened elsewhere or from this platform's
   * orders having been partly closed manually (which isn't an "external
   * position", yet would be flagged as one). A `genesis` remainder in the
   * ledger has only one meaning: we truly can't explain that part of the
   * position.
   */
  ledger?: CoverageLedgerInput;
  /**
   * Live position-level legs (#1492; see CoveragePositionLegInput). Added on
   * top of the per-order numerator — they are different rows, so nothing is
   * counted twice — and the sum is clamped to the position like the rest:
   * an order-level stop and a position-level stop each on the whole
   * position still read as 100%, never 200%.
   */
  positionLegs?: readonly CoveragePositionLegInput[];
}): CoverageResult {
  const tol = args.tolerance ?? 1e-8;
  const total = args.totalBaseQty;
  let covered = 0;
  let tp = 0;
  let sl = 0;
  const gapOrderIds: string[] = [];
  let withinOrderPartial = false;
  let localKnown = 0;
  for (const o of args.orders) {
    localKnown += o.filledBaseQty;
    const c = orderCoveredBaseQty(o);
    covered += c;
    tp += Math.min(o.filledBaseQty, legBaseQty(o, 'tp'));
    sl += Math.min(o.filledBaseQty, legBaseQty(o, 'sl'));
    if (!isOrderCovered(o)) {
      if (o.filledBaseQty > tol) gapOrderIds.push(o.localOrderId);
      continue;
    }
    // Has legs but not fully covered: template ratioPct < 100 (or only some
    // stages configured) — such orders have **nothing** to attach, and
    // clicking "补全保护" (Complete protection) returns 0 orders
    if (c + tol < o.filledBaseQty) withinOrderPartial = true;
  }
  if (args.positionLegs?.length) {
    const posTp = positionLegsBaseQty(args.positionLegs, 'tp');
    const posSl = positionLegsBaseQty(args.positionLegs, 'sl');
    // tp and sl take the max for the same reason as per order: mutually
    // exclusive exits on the same quantity
    covered += Math.max(posTp, posSl);
    tp += posTp;
    sl += posSl;
  }
  const clamped = total > 0 ? Math.min(covered, total) : 0;
  const ratio = total > 0 ? clamped / total : 0;
  const protection = !(total > 0)
    ? 'none'
    : ratio >= 1 - 1e-9
      ? 'full'
      : ratio <= 1e-9
        ? 'none'
        : 'partial';
  const partialReasons: CoverageResult['partialReasons'] = [];
  if (protection !== 'full') {
    if (gapOrderIds.length) partialReasons.push('order_gaps');
    if (withinOrderPartial) partialReasons.push('within_order_partial');
  }
  return {
    protection,
    partialReasons,
    coveredBaseQty: clamped,
    totalBaseQty: total,
    coveredContracts: toContracts(
      clamped,
      total,
      args.contracts,
      args.lotBaseQty,
    ),
    totalContracts: args.contracts,
    tp: {
      baseQty: Math.min(tp, total),
      contracts: toContracts(
        Math.min(tp, total),
        total,
        args.contracts,
        args.lotBaseQty,
      ),
    },
    sl: {
      baseQty: Math.min(sl, total),
      contracts: toContracts(
        Math.min(sl, total),
        total,
        args.contracts,
        args.lotBaseQty,
      ),
    },
    // A position opened elsewhere has no local opening order row, so it
    // counts in the denominator but not the numerator — flag it honestly,
    // safer than silently treating it as full. Once the ledger is open this
    // reads the genesis remainder instead (see the ledger comment)
    foreignPosition: args.ledger
      ? args.ledger.genesisBaseQty > Math.max(tol, total * 1e-6)
      : Math.abs(localKnown - total) > Math.max(tol, total * 1e-6),
    gapOrderIds,
  };
}

/**
 * Bulk attach's **consistency gate**: can local opening orders explain the
 * current position size.
 *
 * `localKnown` = filledQuantity of **all non-terminal local buy orders** for
 * the (account, symbol) — **regardless of legs or coverage**. This question
 * is unrelated to protection coverage, and any ratio-based quantity in the
 * numerator causes false alarms: open 10 with a ratioPct=50 template, the
 * candidates are empty and 5 is covered; adding the two gives 5 ≠ 10 and the
 * gate trips, while that is exactly the case for "view/edit per order".
 */
export function positionLotsAmbiguous(args: {
  localKnownBaseQty: number;
  totalBaseQty: number;
  tolerance?: number;
}): boolean {
  const tol = args.tolerance ?? Math.max(1e-8, args.totalBaseQty * 1e-6);
  return Math.abs(args.localKnownBaseQty - args.totalBaseQty) > tol;
}

/**
 * The gate once the ledger is open: **how much of the position we can't
 * explain**.
 *
 * It and the (order-basis) gate above are two generations of the check, not
 * two dimensions:
 * - Order basis asks "can local opening fills add up to the position size"
 *   — when they can't, it can't tell "position opened elsewhere" from "this
 *   platform's order partly closed manually", and the latter is a false
 *   alarm;
 * - Ledger basis reads the `genesis` remainder directly, a number with only
 *   one meaning: we **genuinely don't know** the cost price of that part, and
 *   any cost-based TP/SL would be computed wrong.
 *
 * Returns the remainder rather than a boolean: a rejection must tell the
 * user how much is unaccounted for (error code
 * `position_partially_foreign`); just "doesn't match" gives them no way to
 * judge severity.
 */
export function foreignPositionRemainder(args: {
  genesisBaseQty: number;
  totalBaseQty: number;
  tolerance?: number;
}): number {
  const tol = args.tolerance ?? Math.max(1e-8, args.totalBaseQty * 1e-6);
  return args.genesisBaseQty > tol ? args.genesisBaseQty : 0;
}
