import { schema } from '@hoko/db';
import {
  breakevenFloorOnGrid,
  breakevenTriggerPrice,
  type ConditionalState,
  type ConditionalTriggerSource,
  groupHeldFloor,
  isBreakevenBackstop,
  isPerpTriggerSource,
  isPremiumAxisSource,
  ladderRungsOf,
  ladderTarget,
  legFavorableUp,
  lotsOpenFeeRate,
  PERP_BREAKEVEN_FEE_BUFFER_PCT,
  perpBreakevenFeePct,
  perpBreakevenHold,
  type TriggerLineSpec,
  type TriggerLineState,
  withHeldFloor,
} from '@hoko/schemas';
import { breakevenLotsOpenRate, closedSoFarForLegs } from '@hoko/tpsl-domain';
import { and, asc, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm';
import {
  type AccountRow,
  ownedAccount,
  privateClientFor,
} from '../lib/clients';
import { db } from '../lib/db';
import { errMsg, withTimeout } from '../lib/util';
import type { ConditionalRow } from './executor';
import { marketProfileOf } from './market-profile';

const { conditionalOrders } = schema;

// Moved to @hoko/tpsl-domain (#1586: api checks the line the ratchet will
// write with the same arithmetic); re-exported for engine's callers
export {
  breakevenFloorOnGrid,
  groupHeldFloor,
  lotsOpenFeeRate,
  PERP_BREAKEVEN_FEE_BUFFER_PCT,
  perpBreakevenFeePct,
  withHeldFloor,
};

/**
 * Breakeven ratchet (split out of monitor.ts, #1482): the pure fee / price
 * functions and the `BreakevenRatchet` that applies them — settle's
 * immediate ratchet and the catch-up sweep both go through the monitor's
 * `applyBreakeven` / `breakevenSweep`, which delegate here.
 */

/**
 * ` role=backstop` for the breakeven backstop leg (#1488), empty otherwise:
 * appended to audit lines (here and in the monitor) so a backstop can be told
 * from a user stop in the logs — the table kind of both is `sl`.
 */
export function roleTag(row: { spec: unknown }): string {
  return isBreakevenBackstop(row.spec) ? ' role=backstop' : '';
}

/**
 * Cap on candidate SL legs per catch-up sweep: the round's work stays
 * bounded; the next round continues after the last one read
 * (`nextSweepCursor`, #1552)
 */
export const BREAKEVEN_SWEEP_BATCH = 500;

/** A catch-up sweep candidate (what one page reads) */
export interface SweepCandidate {
  id: string;
  groupId: string | null;
  state: ConditionalState | null;
}

/**
 * Where the next sweep round starts (#1552): after the last id of a full
 * page, or from the beginning once a page comes back short (the end of the
 * candidates was reached).
 *
 * Without it every round read the first `BREAKEVEN_SWEEP_BATCH` rows the
 * planner happened to return, with no ORDER BY. Stops whose group's TP hasn't
 * filled stay candidates for good and are never processed, so past 500 of
 * them the same rows filled every page and a group already due could wait
 * forever. Paging by id visits every candidate within ⌈candidates / batch⌉
 * rounds, and a round's work is the same as before.
 */
export function nextSweepCursor(
  page: readonly { id: string }[],
  batch: number,
): string | undefined {
  return page.length < batch ? undefined : page[page.length - 1]?.id;
}

/**
 * The spec key the catch-up sweep's candidate predicate reads as jsonb. Typed
 * against the SL spec so a rename of the field fails to compile instead of
 * silently turning the sweep's predicate into "never matches".
 */
const BREAKEVEN_AFTER_TP_KEY = 'breakevenAfterTp' satisfies keyof Extract<
  ConditionalRow['spec'],
  { kind: 'sl' }
>;
/** Same, for the ladder's mode key (#2232) */
const BREAKEVEN_MODE_KEY = 'breakevenMode' satisfies keyof Extract<
  ConditionalRow['spec'],
  { kind: 'sl' }
>;

/**
 * Is this stop on the breakeven ladder (#2232)? Perps only: options refuse
 * the mode at the schema, and a row that slipped through anyway runs as
 * plain breakeven (their own clamp-to-entry rule, never a TP price on a
 * premium axis).
 */
export function isLadderLeg(row: {
  marketType: string;
  spec: ConditionalRow['spec'];
}): boolean {
  return (
    row.marketType === 'perp' &&
    row.spec.kind === 'sl' &&
    row.spec.breakevenAfterTp === true &&
    row.spec.breakevenMode === 'ladder'
  );
}

/**
 * The position's ladder rungs as the ratchet sees them (#2232): moved to
 * `@hoko/schemas` (#2244) so api's preview reads them the same way;
 * re-exported for this module's callers and tests.
 */
export { ladderRungsOf };

/**
 * The rung a ladder stop has been moved for: `ladderRungApplied`, or 1 for a
 * stop ratcheted before it had one (plain breakeven is rung 1)
 */
export function appliedLadderRung(
  state: { breakevenApplied?: boolean; ladderRungApplied?: number } | null,
): number {
  return state?.ladderRungApplied ?? (state?.breakevenApplied ? 1 : 0);
}

/**
 * The rung now due for a ladder stop: `ladderTarget`'s, or rung 1 when the
 * group is due on the regroup marker alone (`breakevenTpFilled` written by
 * an api that predates `ladderFilledRungs`: a TP filled, its price unknown)
 */
export function dueLadderRung(args: {
  rungs: readonly { price: number; filled: boolean }[];
  anchor: number;
  favorableUp: boolean;
  tpFilledMarker: boolean;
}): number {
  const t = ladderTarget({
    rungs: args.rungs,
    anchor: args.anchor,
    favorableUp: args.favorableUp,
    tick: undefined,
    breakeven: 0,
  });
  return t?.rung ?? (args.tpFilledMarker ? 1 : 0);
}

/**
 * Premium cap on option fees (one side, %). Both exchanges charge option
 * fees as `min(underlying notional × rate, premium × cap ratio)`: OKX 7%,
 * Deribit 12.5%. Actual charges on local demo trading confirmed OKX's tier:
 * a 0.02 BTC trade at premium 0.0037 was charged 0.00000518 BTC = 7% of the
 * premium (by notional it would be 0.000006, capped).
 *
 * So the one-side fee on any option fill **never exceeds** premium × cap
 * ratio — independent of VIP tier, notional and current price, it's the only
 * defensible upper bound when the actual rate can't be read.
 *
 * Previously (from audit M5 until #728) option breakeven adjusted by a
 * constant 0.1%, on the basis "option taker 0.03%, 0.06% round trip" — but
 * that 0.03% is a share of **underlying notional**, and the code treated it
 * as a share of **premium**. For a contract with premium 0.0155 BTC, the
 * actual one-side charge is 1.94% of premium; a cheap OTM option hitting the
 * cap pays 7% / 12.5%. A "breakeven" exit placed at 0.1% actually loses the
 * round-trip fees.
 */
export const OPTION_FEE_PREMIUM_CAP_PCT: Readonly<Record<string, number>> = {
  okx: 7,
  deribit: 12.5,
};
/**
 * Exchanges missing from the table use the widest known cap: when
 * unreadable, err conservative rather than assume a low rate
 */
const OPTION_FEE_PREMIUM_CAP_FALLBACK_PCT = 12.5;
export function optionFeePremiumCapPct(exchange: string): number {
  return (
    OPTION_FEE_PREMIUM_CAP_PCT[exchange] ?? OPTION_FEE_PREMIUM_CAP_FALLBACK_PCT
  );
}

/**
 * Round-trip fee % for option breakeven (Issue #728), applied to the anchor:
 * breakeven line = anchor × (1 + returned %).
 *
 * The **open side** uses the lot's actual open fee rate (lot ledger, see
 * lotsOpenFeeRate) as a share of the opening premium; when unreadable, the
 * cap ratio (upper bound, see OPTION_FEE_PREMIUM_CAP_PCT).
 *
 * **The close side is estimated symmetrically to the open side**, with no
 * separate rate read: at a breakeven exit the premium is near the anchor,
 * and at that price option fees are the same number on both sides —
 * uncapped, the one-side fee = notional × rate, independent of premium;
 * capped, it's premium × cap, and exit price ≈ anchor gives the same. The
 * only bias is when the open filled as maker and the account's VIP tier has
 * maker below taker: the close side is slightly underestimated (on regular
 * tiers both exchanges' options have maker = taker = 0.03%). Options have no
 * adapter fee-rate capability (OKX getTakerFeeRate only covers perps), and
 * wiring up both exchanges' option fee-rate endpoints isn't worth that bias.
 *
 * The conversion isn't simply 2r: if the close fee is on the exit price (the
 * capped branch), `P − r·P = A + r·A`, i.e. P = A(1+r)/(1−r). Uncapped, the
 * true value is A(1+2r), slightly lower — the one formula isn't too loose
 * for either branch, so it's used for both. A ratio r ≥ 1 is meaningless
 * (bad data) and is treated as unreadable.
 */
export function optionBreakevenFeePct(args: {
  /**
   * Open side's actual rate (as a fraction of opening premium); undefined =
   * unreadable
   */
  openRate?: number | undefined;
  /** The exchange's premium cap (one side, %) */
  capPct: number;
}): number {
  const r = args.openRate;
  const side =
    r !== undefined && Number.isFinite(r) && r > 0 && r < 1
      ? r
      : args.capPct / 100;
  return ((1 + side) / (1 - side) - 1) * 100;
}

/**
 * Quote currency of option premium (and fees): coin-margined = the
 * underlying coin (`BTC-…`), USD-margined = a USD stablecoin (leading segment
 * `BTC_USD` is OKX's `-USD_UM` family, `BTC_USDC` is Deribit). OKX
 * USD-margined settles nominally in USD but actually charges USDC; both are
 * 1:1 for a USD-quoted premium, so both are accepted.
 */
export function optionPremiumCcys(symbol: string): readonly string[] {
  const [base, quote] = (symbol.split('-')[0] ?? '').split('_');
  if (!base) return [];
  return quote ? ['USD', 'USDC'] : [base];
}

/**
 * Option breakeven line (Issue #728): when the real breakeven price is
 * already past the current price, fall back to the entry price.
 *
 * At real rates, round-trip fees on a cheap OTM option can reach 14% (OKX) /
 * 25% (Deribit) of premium. When the first TP tier's gain is smaller than
 * that (premium 0.0037, first tier +10%), the real breakeven price is above
 * the current price the moment the first tier fills — placing it as is, the
 * SL triggers on the next frame and the remaining position is closed on the
 * spot, turning the user's "breakeven after first TP" into "clear out after
 * first TP" (same shape as audit H4). At that moment no stop line can
 * guarantee no loss; the user's call (#728): fall back to the entry price
 * (breakeven excluding fees), don't clear out.
 *
 * When the current price is unreadable, likewise fall back to the entry
 * price first: if we can't judge, take the side that won't close on the
 * spot. But unlike "really crossed", this is **provisional**
 * (`provisional`, Issue #743): previously both wrote breakevenApplied and
 * ended breakeven for good, never raised again even when market data
 * recovered seconds later, so exiting at the entry price needlessly lost the
 * round-trip fees. Callers record breakevenProvisional on state based on
 * provisional, and breakevenSweep retries next round. Really crossed is
 * still final (#728, the user's call).
 *
 * The ratchet still holds — an existing stop line above the entry price
 * doesn't drop. If the entry price itself is above the current price (price
 * fell through the anchor right after the first tier filled), place it
 * anyway: that's where the original stop should have triggered, not
 * something this change introduced.
 */
export function optionBreakevenTrigger(args: {
  anchor: number;
  currentTrigger: number;
  feePct: number;
  /**
   * Price on the current trigger source (premium axis); undefined =
   * unreadable
   */
  price: number | undefined;
}): { price: number; clamped: boolean; provisional: boolean } {
  const full = breakevenTriggerPrice(
    args.anchor,
    args.currentTrigger,
    args.feePct,
  );
  if (args.price !== undefined && args.price > full) {
    return { price: full, clamped: false, provisional: false };
  }
  return {
    price: Math.max(args.anchor, args.currentTrigger),
    clamped: true,
    provisional: args.price === undefined,
  };
}

/**
 * The floor a re-ratchet must not go below (#1487): the ratchet "only moves
 * in the direction better for the position", and since the floor no longer
 * shares a field with the user's price this is the **previous floor**, not
 * the leg's current trigger line — the user's price is combined on read
 * (`legEffectiveTriggerPrice`), so folding it in here would freeze a
 * user-set price as a floor the user could never loosen again.
 *
 * A re-ratchet only happens while breakeven isn't settled: never applied,
 * reset by fill re-anchoring (floor cleared → 0), or provisional (floor =
 * the entry-price stopgap, which the real breakeven price only raises).
 *
 * Trailing legs: always 0, as before #1487 (audit H4: their trigger price is
 * the activation price, never a stop line).
 */
export function ratchetPreviousFloor(
  spec: TriggerLineSpec,
  state: TriggerLineState,
): number {
  if (spec.trailing) return 0;
  if (state.breakevenFloor !== undefined) {
    const floor = Number(state.breakevenFloor);
    return floor > 0 ? floor : 0;
  }
  return 0;
}

/**
 * Is this SL leg's breakeven **final** (nothing more to do): ratcheted and
 * not provisional (Issue #743). applyBreakeven's two "already at breakeven"
 * skips and breakevenSweep's candidate predicate both use it — provisional
 * breakeven must be picked up and recomputed.
 */
export function breakevenSettled(
  state:
    | { breakevenApplied?: boolean; breakevenProvisional?: boolean }
    | null
    | undefined,
): boolean {
  return (
    state?.breakevenApplied === true && state.breakevenProvisional !== true
  );
}

/**
 * **Which set of lots** the breakeven fee rate is computed from (#956). Three
 * kinds of leg, three bases, same sources as the executor's base:
 * - attached legs (attached per lot, `spec.baseLotId`) = that named lot;
 * - order-attached legs (`sourceOrderId`) = the lots the source order
 *   opened;
 * - **position-level legs** (protection set editor #957: neither of the
 *   above) = **all open lots** of the position (account, market,
 *   instrument, side, margin mode). It protects the whole position, the
 *   anchor is the position's average price, and the rate should be the
 *   lots' actual open fee rates weighted by notional — previously this
 *   returned no lots and the breakeven line fell back to the constant
 *   (measured on demo trading: OKX actual 0.05%+0.05%, fallback 0.11%).
 *   The side comes from the market profile (`positionLotSide`): perps read
 *   the spec's `positionSide`, options are always long (#1492 phase 3: the
 *   option protection set, same fallback problem with a far bigger
 *   constant — the premium cap).
 * If nothing matches (legacy perp rows without a side), returns undefined =
 * unreadable, and the caller falls back to the constant.
 */
export type BreakevenLotBasis =
  | { by: 'lot'; lotId: string }
  | { by: 'order'; orderId: string }
  | {
      by: 'position';
      marketType: 'option' | 'perp';
      exchangeAccountId: string;
      symbol: string;
      side: 'long' | 'short';
      marginMode?: 'cross' | 'isolated';
    };

export function breakevenLotBasis(
  row: Pick<
    ConditionalRow,
    'spec' | 'sourceOrderId' | 'exchangeAccountId' | 'symbol' | 'marketType'
  >,
): BreakevenLotBasis | undefined {
  const spec = row.spec;
  if (spec.kind !== 'tp' && spec.kind !== 'sl') return undefined;
  if (spec.baseLotId) return { by: 'lot', lotId: spec.baseLotId };
  if (row.sourceOrderId) return { by: 'order', orderId: row.sourceOrderId };
  const profile = marketProfileOf(row);
  const side = profile.positionLotSide(row);
  if (!side) return undefined;
  return {
    by: 'position',
    marketType: profile.marketType,
    exchangeAccountId: row.exchangeAccountId,
    symbol: row.symbol,
    side,
    ...(spec.marginMode ? { marginMode: spec.marginMode } : {}),
  };
}

/**
 * In-process cache duration for the account taker rate: fee tiers adjust
 * monthly and don't change within hours
 */
const TAKER_FEE_CACHE_MS = 60 * 60_000;
/**
 * Fetching the rate is a private read on the breakeven ratchet path: on
 * timeout fall back to the constant; don't let breakeven hang on the network
 */
const TAKER_FEE_TIMEOUT_MS = 5_000;

/**
 * Is the trigger price **on the same axis as the average fill price** —
 * `rescaleSpecByFill` uses this to decide whether to scale the trigger
 * price, `applyBreakeven` whether to move the stop line.
 *
 * Same axis = the option premium axis (`premium` option mark price /
 * `premium_last` option last price) and the three perp sources
 * (`last`/`mark`/`index`). The former share a basis with option fill prices
 * (two price tracks, one anchor); the latter's trigger prices are derived by
 * the creating side from the **contract anchor** (`planRulesToSpecs`:
 * anchor × (1 ± pct)) and must move proportionally with the anchor,
 * regardless of which price track they're compared against. An option's
 * cross-instrument sources (underlying/spot/perp) are USD price levels of
 * the underlying with no conversion to the premium anchor: only the anchor
 * is updated, the trigger price is left alone.
 *
 * The check uses `isPremiumAxisSource` / `isPerpTriggerSource` rather than
 * a list: this once hard-coded premium/last/mark, so after index prices
 * were enabled, index-source legs **re-anchored on fill only the anchor, not
 * the trigger price** (the protection line stayed at the old spot computed
 * from the estimated anchor, the pct quietly changed), and **the breakeven
 * ratchet was skipped entirely** — while the "breakeven + index price"
 * combination only became creatable by removing `index_requires_native`.
 * `premium_last` (Discussion #294) was the next chance to fall into the
 * same hole: it differs from premium by just one price track, with the
 * exact same anchor.
 */
export function isFillAxisSource(source: string | undefined): boolean {
  return (
    isPremiumAxisSource(source) ||
    isPerpTriggerSource(source as ConditionalTriggerSource | undefined)
  );
}

/**
 * Which groups breakevenSweep ratchets this round, and on whose account
 * (`by`, audit log only). Pure, so the selection is testable without the
 * DB-wide sweep.
 *
 * 1. A TP leg in the group really has fills (> 0). With several staged TP
 *    legs, take **the first with fills**: the ratchet happens once
 *    (idempotency flag), and which tier triggers it doesn't matter (breakeven
 *    depends only on the entry anchor).
 * 2. Otherwise, a candidate SL carries `breakevenTpFilled` (#1474): api's
 *    protection-set editor regrouped it after a TP of the same position had
 *    already filled in an **earlier** group (each submit makes a fresh group;
 *    the filled TP stays behind), so (1) would stay false until the *next* TP
 *    fills — a stop added after TP1 would sit below breakeven for a whole
 *    tier, and if every old stop was removed nothing in the new group would
 *    remember TP1 at all. The marker stands in for that fill. Group-level is
 *    enough: only that one editor transaction writes into a protection group
 *    (its id includes the idempotency key), and it marks every leg it writes.
 *    applyBreakeven still skips legs already at breakeven and only ever moves
 *    a stop in the favorable direction, so a user price above breakeven stays.
 */
export function breakevenDueGroups(args: {
  pendingSl: readonly {
    groupId: string | null;
    state: ConditionalState | null;
  }[];
  tpRows: readonly { id: string; groupId: string | null }[];
  closedByTp: ReadonlyMap<string, number>;
}): { groupId: string; by: string }[] {
  const out: { groupId: string; by: string }[] = [];
  const done = new Set<string>();
  for (const tp of args.tpRows) {
    if (!tp.groupId || done.has(tp.groupId)) continue;
    if (!((args.closedByTp.get(tp.id) ?? 0) > 0)) continue;
    done.add(tp.groupId);
    out.push({ groupId: tp.groupId, by: tp.id });
  }
  for (const sl of args.pendingSl) {
    if (!sl.groupId || done.has(sl.groupId)) continue;
    if (sl.state?.breakevenTpFilled !== true) continue;
    done.add(sl.groupId);
    out.push({ groupId: sl.groupId, by: 'carried' });
  }
  return out;
}

/**
 * Write base for conditional-order state: memory first (trusted only when
 * the revision matches), otherwise the DB row, **and always a copy**.
 *
 * "Always a copy" isn't style, it's this logic's correctness: the caller
 * (applyBreakeven) mutates fields on the base first, then CASes, and gives
 * up if the CAS fails. If the base aliased `t.state`, those assignments would
 * land in memory on the spot — a breakevenApplied the DB never accepted
 * stays in memory, the next retry is skipped by
 * `if (state.breakevenApplied) continue`, and worse, reactivate writes the
 * whole t.state back to the DB, persisting the phantom.
 *
 * The reason for using the DB row when the revision mismatches is separate
 * (go-live audit #3): writing stale memory state back with a new revision
 * would silently overwrite the manualOverrideFields a user amend just wrote,
 * bypassing the provenance mechanism entirely.
 */
export function conditionalStateBasis(
  memory: { revision: number; state: ConditionalState } | undefined,
  row: { revision: number; state: ConditionalState | null },
): ConditionalState {
  const base =
    memory && memory.revision === row.revision ? memory.state : row.state;
  return { ...(base ?? {}) };
}

/**
 * A tracked leg as the ratchet sees it: the monitor's in-memory row and
 * runtime state (synced only after a successful CAS, see applyBreakeven)
 */
export interface BreakevenLeg {
  row: ConditionalRow;
  state: ConditionalState;
}

/** What the ratchet needs from the monitor that owns it */
export interface BreakevenDeps<T extends BreakevenLeg> {
  /** Account rows by id, fetched once and deduped (the monitor's accountsFor) */
  accountsFor(ids: string[]): Promise<Map<string, AccountRow>>;
  /** Current price on the leg's trigger source (in-memory market data only) */
  currentPrice(t: T, account: AccountRow): number | undefined;
  /**
   * The perp contract's price tick (the monitor's cached `perpTick`);
   * undefined = unknown
   */
  perpTick(
    row: ConditionalRow,
    account: AccountRow,
  ): Promise<number | undefined>;
  /** The monitor is shutting down: start no new sweep */
  isStopping(): boolean;
}

export class BreakevenRatchet<T extends BreakevenLeg> {
  private breakevenSweeping = false;
  /** Last candidate id the previous sweep round read (`nextSweepCursor`) */
  private sweepCursor: string | undefined;
  /**
   * Account taker rate cache (key = exchangeAccountId:symbol, #697 breakeven
   * close side). Keys ≤ accounts × contracts that used breakeven; breakeven
   * is a low-frequency event, so no cap.
   */
  private readonly takerFeeCache = new Map<
    string,
    { rate: number; exp: number }
  >();

  constructor(
    /** The monitor's tracked legs (same Map instance, read-only here) */
    private readonly tracked: ReadonlyMap<string, T>,
    private readonly deps: BreakevenDeps<T>,
  ) {}

  /**
   * Breakeven ratchet (audit M2-7): once the first TP settles, raise the
   * effective trigger price of the group's **premium-axis** SL legs (option
   * mark price / option last price) to the anchor premium (moving only in
   * the favorable direction — those already above the anchor don't drop).
   * Cross-instrument-source SLs have no premium anchor to compare and don't
   * take part (noted on the creating side).
   */
  /**
   * **Catch-up** sweep for the breakeven ratchet (audit R4-6).
   *
   * At trigger time only market/IOC TP legs can confirm fill qty on the spot;
   * GTC limit TP legs usually have zero fills on acceptance, so settle's
   * immediate ratchet skips them. This sweep fills in what "filled later":
   * pick SL legs still in effect and not yet ratcheted, look at the child
   * order placed for the group's TP leg, and ratchet only if it **really has
   * fill qty** — or if the group was regrouped after an earlier group's TP
   * filled (`state.breakevenTpFilled`, #1474; see breakevenDueGroups).
   *
   * Two jsonb predicates shrink the candidates to very few (the vast majority
   * of conditional orders either have breakeven off or are already
   * ratcheted); the rest re-query the order rows once per group.
   * applyBreakeven has its own `breakevenApplied` idempotency flag and
   * revision CAS, so repeated sweeps never raise the price twice.
   */
  async breakevenSweep(): Promise<void> {
    if (this.breakevenSweeping || this.deps.isStopping()) return;
    this.breakevenSweeping = true;
    try {
      const pendingSl = await this.sweepCandidates(
        this.sweepCursor,
        BREAKEVEN_SWEEP_BATCH,
      );
      this.sweepCursor = nextSweepCursor(pendingSl, BREAKEVEN_SWEEP_BATCH);
      const groupIds = [
        ...new Set(
          pendingSl
            .map((r) => r.groupId)
            .filter((g): g is string => g !== null),
        ),
      ];
      if (groupIds.length === 0) return;

      /**
       * **Cumulative child order fill qty** of the group's TP legs (audit
       * P-L3, 2026-09-02).
       *
       * This used to find the close order via `triggered_order_id`: a
       * single-value pointer written only on done / reactivate. IOC partly
       * filled, retries exhausted → reactivate **without** triggeredOrderId
       * (the failOrRetry path); the leg returns to active with the pointer
       * still empty — half already sold, yet the ratchet never comes. There
       * is exactly one child order ↔ leg linkage check in the whole repo
       * (tpsl-domain child-orders' CHILD_OF_LEG: the new conditional_order_id
       * column + legacy rows' clientOrderId lineage); closedSoFarForLegs sums
       * fill qty over child orders of **all generations** of the leg, so
       * partial fills count naturally.
       * The check's meaning is unchanged: "any TP leg in the group really has
       * fills (> 0)" → ratchet.
       */
      const tpRows = await db.query.conditionalOrders.findMany({
        where: and(
          inArray(conditionalOrders.groupId, groupIds),
          eq(conditionalOrders.kind, 'tp'),
        ),
        columns: { id: true, groupId: true },
      });
      const closedByTp = await closedSoFarForLegs(
        db,
        tpRows.map((r) => r.id),
      );

      for (const due of breakevenDueGroups({ pendingSl, tpRows, closedByTp })) {
        await this.applyBreakeven(due.groupId, due.by).catch((e) => {
          console.warn(
            `[monitor] breakeven sweep apply failed group=${due.groupId} by=${due.by}: ${errMsg(e)}`,
          );
        });
      }
    } finally {
      this.breakevenSweeping = false;
    }
  }

  /**
   * One page of catch-up sweep candidates, in id order after `after`
   * (#1552). The predicate is unchanged: SL legs still in effect with
   * breakeven on, not yet ratcheted or only provisionally (#743: fell back to
   * the entry price when the current price was unreadable — recompute at the
   * real breakeven price once a price is readable). Paging on the primary
   * key reads a stable order the jsonb predicates can't give.
   */
  async sweepCandidates(
    after: string | undefined,
    limit: number,
  ): Promise<SweepCandidate[]> {
    return db.query.conditionalOrders.findMany({
      where: and(
        inArray(conditionalOrders.marketType, ['option', 'perp']),
        eq(conditionalOrders.kind, 'sl'),
        inArray(conditionalOrders.status, ['pending', 'active']),
        isNotNull(conditionalOrders.groupId),
        sql`${conditionalOrders.spec}->>${sql.raw(`'${BREAKEVEN_AFTER_TP_KEY}'`)} = 'true'`,
        or(
          sql`coalesce(${conditionalOrders.state}->>'breakevenApplied', 'false') <> 'true'`,
          sql`${conditionalOrders.state}->>'breakevenProvisional' = 'true'`,
          // #2232: a ladder stop stays a candidate for its whole life — every
          // later TP fill is another move. applyBreakeven skips it cheaply
          // (no fee read) while the rung due is the one already applied
          sql`${conditionalOrders.spec}->>${sql.raw(`'${BREAKEVEN_MODE_KEY}'`)} = 'ladder'`,
        ),
        ...(after ? [gt(conditionalOrders.id, after)] : []),
      ),
      columns: { id: true, groupId: true, state: true },
      orderBy: asc(conditionalOrders.id),
      limit,
    });
  }

  /**
   * The group's ladder rungs (#2232, `ladderRungsOf`): its TP legs of any
   * status with their cumulative fills, plus the rungs carried on the
   * group's legs from earlier groups.
   */
  private async groupLadderRungs(
    groupId: string,
    slRows: readonly { state: ConditionalState | null }[],
  ): Promise<{ price: number; filled: boolean }[]> {
    const tpRows = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.groupId, groupId),
        eq(conditionalOrders.kind, 'tp'),
      ),
      columns: { id: true, spec: true, state: true },
    });
    const closedByTp = await closedSoFarForLegs(
      db,
      tpRows.map((r) => r.id),
    );
    return ladderRungsOf({
      tpRows,
      closedByTp,
      carried: [...slRows, ...tpRows].map((r) => r.state?.ladderFilledRungs),
    });
  }

  /**
   * Round-trip fee % for this SL leg's breakeven (#697; basis in
   * perpBreakevenFeePct). Each side falls back on its own failure, and the
   * whole never throws — the breakeven ratchet must not fail to apply just
   * because fetching the rate failed.
   */
  private async perpBreakevenFee(sl: ConditionalRow): Promise<number> {
    const openRate = await this.lotsOpenRate(sl, sl.symbol.split('-')[1] ?? '');
    const closeRate = await this.takerFeeRate(sl);
    const pct = perpBreakevenFeePct({ openRate, closeRate });
    console.log(
      `[audit] breakeven fee sl=${sl.id} open=${openRate ?? 'fallback'} close=${closeRate ?? 'fallback'} roundTripPct=${pct}`,
    );
    return pct;
  }

  /**
   * Round-trip fee % for an option SL leg's breakeven (#728; basis in
   * optionBreakevenFeePct): reads only the lot ledger, never the exchange;
   * falls back to the exchange's premium cap when unreadable. Never throws.
   */
  private async optionBreakevenFee(sl: ConditionalRow): Promise<number> {
    const openRate = await this.lotsOpenRate(sl, optionPremiumCcys(sl.symbol));
    const capPct = optionFeePremiumCapPct(sl.exchange);
    const pct = optionBreakevenFeePct({ openRate, capPct });
    console.log(
      `[audit] option breakeven fee sl=${sl.id} open=${openRate ?? `fallback(cap ${capPct}%)`} roundTripPct=${pct}`,
    );
    return pct;
  }

  /**
   * Actual open fee rate of the lots this SL leg protects (see
   * lotsOpenFeeRate); undefined on read failure
   */
  private async lotsOpenRate(
    sl: ConditionalRow,
    ccys: string | readonly string[],
  ): Promise<number | undefined> {
    try {
      // Basis in breakevenLotBasis (attached leg = the named lot /
      // order-attached leg = the source order's lots / position-level leg =
      // all the position's lots)
      const basis = breakevenLotBasis(sl);
      return basis ? await breakevenLotsOpenRate(db, basis, ccys) : undefined;
    } catch (e) {
      console.warn(
        `[monitor] breakeven open fee read failed sl=${sl.id}: ${errMsg(e)}`,
      );
      return undefined;
    }
  }

  /** The option crossed check's price (#728): the leg's current price */
  private async optionBreakevenMarkPrice(
    sl: ConditionalRow,
  ): Promise<number | undefined> {
    return this.legCurrentPrice(sl);
  }

  /**
   * Current price on the leg's trigger source: the option breakeven
   * "crossed" check (#728, see optionBreakevenTrigger) and perp rule C
   * (#1586). Reads only in-memory market data; the account only determines
   * the market env (demo / live); any unreadable step returns undefined —
   * both callers then take the side that never closes the rest on the spot
   * (options fall back to the entry price, perps hold the line). Never
   * throws.
   */
  private async legCurrentPrice(
    sl: ConditionalRow,
  ): Promise<number | undefined> {
    try {
      const t = this.tracked.get(sl.id);
      if (!t) return undefined;
      const account = ownedAccount(
        (await this.deps.accountsFor([sl.exchangeAccountId])).get(
          sl.exchangeAccountId,
        ),
        sl,
      );
      return account ? this.deps.currentPrice(t, account) : undefined;
    } catch (e) {
      console.warn(
        `[monitor] option breakeven price read failed sl=${sl.id}: ${errMsg(e)}`,
      );
      return undefined;
    }
  }

  /**
   * Price grid the breakeven floor is written on (#1542): the perp
   * contract's tick; options have none here (their legs compare against the
   * premium and never send this line to the exchange, see the market
   * profile's `reanchorAlignsToContractTick`). Undefined = unknown → the floor
   * is stored unrounded, as before.
   */
  async contractTick(row: ConditionalRow): Promise<number | undefined> {
    if (!marketProfileOf(row).reanchorAlignsToContractTick) return undefined;
    const account = (await this.deps.accountsFor([row.exchangeAccountId])).get(
      row.exchangeAccountId,
    );
    return account ? this.deps.perpTick(row, account) : undefined;
  }

  /**
   * The account's taker rate on the contract (fraction), with an in-process
   * cache; undefined when unreadable
   */
  private async takerFeeRate(sl: ConditionalRow): Promise<number | undefined> {
    const key = `${sl.exchangeAccountId}:${sl.symbol}`;
    const hit = this.takerFeeCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.rate;
    let client: ReturnType<typeof privateClientFor> | undefined;
    try {
      // The account read is inside the try too: perpBreakevenFee promises
      // never to throw, and a DB error escaping here would abort
      // applyBreakeven midway through its SL row loop (release #721 review)
      const account = ownedAccount(
        (await this.deps.accountsFor([sl.exchangeAccountId])).get(
          sl.exchangeAccountId,
        ),
        sl,
      );
      if (!account) return undefined;
      client = privateClientFor(account);
      if (!client.getTakerFeeRate) return undefined;
      const rate = await withTimeout(
        client.getTakerFeeRate({
          exchange: account.exchange,
          marketType: 'perp',
          symbol: sl.symbol,
        }),
        TAKER_FEE_TIMEOUT_MS,
      );
      // Don't cache a failed read: retry on the next breakeven; don't pin one
      // blip for an hour
      if (rate !== undefined) {
        this.takerFeeCache.set(key, {
          rate,
          exp: Date.now() + TAKER_FEE_CACHE_MS,
        });
      }
      return rate;
    } catch (e) {
      console.warn(
        `[monitor] taker fee read failed sl=${sl.id} account=${sl.exchangeAccountId}: ${errMsg(e)}`,
      );
      return undefined;
    } finally {
      await client?.close().catch(() => {});
    }
  }

  /**
   * `by` is only for the audit log: the TP leg id whose fill triggered it, or
   * `'carried'` when breakevenSweep applies it from the regroup marker
   * (`state.breakevenTpFilled`, #1474)
   */
  async applyBreakeven(groupId: string | null, by: string): Promise<void> {
    if (!groupId) return;
    const slRows = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.groupId, groupId),
        eq(conditionalOrders.kind, 'sl'),
        inArray(conditionalOrders.status, ['pending', 'active']),
      ),
    });
    // Floors the group holds (groupHeldFloor), updated as this pass writes
    const heldRows: { id: string; spec: unknown; state: unknown }[] =
      slRows.map((r) => ({ id: r.id, spec: r.spec, state: r.state }));
    // #2232: the ladder needs every rung of the position, read once per group
    const rungs = slRows.some(isLadderLeg)
      ? await this.groupLadderRungs(groupId, slRows)
      : [];
    /** Rung due for a ladder stop (0 = none / not a ladder stop) */
    const dueRung = (row: {
      marketType: string;
      spec: ConditionalRow['spec'];
      state: ConditionalState | null;
    }): number =>
      isLadderLeg(row) && row.spec.kind === 'sl'
        ? dueLadderRung({
            rungs,
            anchor: Number(row.spec.anchorPremium),
            favorableUp: legFavorableUp(row.spec),
            tpFilledMarker:
              by === 'carried' || row.state?.breakevenTpFilled === true,
          })
        : 0;
    for (const stale of slRows) {
      const spec0 = stale.spec;
      if (spec0.kind !== 'sl' || !spec0.breakevenAfterTp) continue;
      // Only comparable when the trigger source is on the anchor's axis (see
      // isFillAxisSource): an option's cross-instrument trigger prices are
      // the underlying's USD levels with no conversion to the premium anchor,
      // so they don't take part (noted on the creating side)
      if (spec0.trigger && !isFillAxisSource(spec0.trigger.source)) continue;
      // Don't read the fee rate for legs already at breakeven (the read below
      // has a REST round trip)
      const tracked0 = this.tracked.get(stale.id);
      const basis0 = conditionalStateBasis(
        tracked0 && {
          revision: tracked0.row.revision,
          state: tracked0.state,
        },
        stale,
      );
      // A ladder stop at breakeven still has work while a higher rung is due
      // (#2232); otherwise this is the same cheap skip as before
      if (
        breakevenSettled(basis0) &&
        dueRung(stale) <= appliedLadderRung(basis0)
      ) {
        continue;
      }
      /**
       * The fee rate (#697) is computed **before** taking the state base, then
       * the row is re-read fresh (release #721 review).
       *
       * Reading the rate takes a DB + REST round trip (up to
       * TAKER_FEE_TIMEOUT_MS). It used to sit between the "in-memory
       * snapshot" and the CAS below: if persistState (once per
       * STATE_PERSIST_MS) advanced the revision in between, the CAS was bound
       * to fail and breakeven slipped to the next sweep — failed rate reads
       * aren't cached, so every retry lost another window, and an account
       * whose fee endpoint kept timing out might never get breakeven while
       * the market moved; if no persist came, the CAS succeeded and
       * `t.state = state` wrote the snapshot from **before** the await back to
       * memory, wiping the extreme a trailing SL leg (#710) had advanced in
       * the meantime — the stop line stayed lower and exited later.
       * The rate depends only on lots and account (unchanged across the
       * await), so compute it first; then re-read the row by id and take the
       * latest revision as the base, leaving only pure arithmetic between the
       * await and the CAS.
       *
       * The current price needed by the option "crossed" check (#728) is
       * fetched first for the same reason: its await reads the account to
       * determine the market env.
       */
      const profile = marketProfileOf(stale);
      const { feePct: fee, crossCheckPrice: optionPrice } =
        await profile.breakevenInputs(
          {
            perpBreakevenFee: (r) => this.perpBreakevenFee(r),
            optionBreakevenFee: (r) => this.optionBreakevenFee(r),
            optionBreakevenMarkPrice: (r) => this.optionBreakevenMarkPrice(r),
          },
          stale,
        );
      // The contract tick, read before the state base for the same reason as
      // the fee above (an await between base and CAS loses the window)
      const tick = await this.contractTick(stale);
      // #1586 rule C: a perp stop whose group already holds a breakeven line
      // is only raised further while the price is on the safe side of the
      // new line — read the price here, before the state base, for the same
      // reason. The first raise after TP1 (nothing held yet) reads none.
      const favorableUp0 = legFavorableUp(spec0);
      const perpPrice =
        !profile.breakevenClampsToEntry &&
        !spec0.trailing &&
        withHeldFloor(
          ratchetPreviousFloor(spec0, stale.state ?? {}),
          groupHeldFloor(heldRows, favorableUp0),
          favorableUp0,
        ) > 0
          ? await this.legCurrentPrice(stale)
          : undefined;
      const sl = await db.query.conditionalOrders.findFirst({
        where: eq(conditionalOrders.id, stale.id),
      });
      if (!sl || (sl.status !== 'pending' && sl.status !== 'active')) continue;
      const spec = sl.spec;
      if (spec.kind !== 'sl') continue;
      const t = this.tracked.get(sl.id);
      // Go-live audit #3: in-memory state may lag behind a row **just amended
      // by api** (refreshed only on the next poll), while the CAS below uses
      // the freshly read row's revision — writing stale memory state back
      // with the new revision would silently overwrite the
      // manualOverrideFields / trigger price the user's amend just
      // wrote (bypassing the provenance mechanism entirely). Trust memory
      // (including not-yet-persisted trailing extremes) only when the
      // revision matches; otherwise always base on the DB row.
      // Always take a copy: using t.state directly would let the two
      // assignments below rewrite memory before the CAS (a phantom
      // breakevenApplied can be persisted via reactivate, see
      // conditionalStateBasis)
      const state = conditionalStateBasis(
        t && { revision: t.row.revision, state: t.state },
        sl,
      );
      const rungDue = dueRung({ ...sl, spec });
      const ladder = rungDue > 0;
      if (breakevenSettled(state) && rungDue <= appliedLadderRung(state))
        continue;
      // Already provisional breakeven and the current price is still
      // unreadable: recomputing yields the same line; don't bump the revision
      // for nothing every sweep
      if (
        state.breakevenProvisional &&
        (profile.breakevenClampsToEntry ? optionPrice : perpPrice) === undefined
      ) {
        continue;
      }
      const anchor = Number(spec.anchorPremium);
      /**
       * **A trailing SL leg has no "current trigger price"** (audit H4,
       * 2026-09-02).
       *
       * Its `trigger.price` is the **activation price** — "start tracking once
       * price rises here", not "close once price falls here". The ratchet took
       * it as the current stop line for the max, pushing the breakeven floor
       * up to the activation price: anchor 100, TP +5%/+10%, SL trailing
       * activation +8%; after the first tier fills at 105 the floor becomes
       * 108, while the current price 105 is already below it →
       * `trailingHit(favorableUp, price, floor)` in evaluateTrailing holds on
       * the spot, and the remaining 50% is closed at market immediately. The
       * user set "breakeven after the first TP" and got "clear out after the
       * first TP".
       *
       * Passing 0 = no comparable existing trigger line, so the breakeven
       * floor is just `anchor × (1 ± fee)`, combined with the pullback line in
       * trailingTriggerLevel by taking the side that "exits earlier" — that
       * step is the right way to combine for trailing legs.
       */
      // #1487: the previous floor, not the leg's trigger line — the user's
      // price stays in spec and is combined on read (see
      // ratchetPreviousFloor). Same effective line as before: max(user,
      // max(breakeven, prev)) = the old max(breakeven, max(user, prev)).
      const favorableUp = legFavorableUp(spec);
      // #1539 re-review B: never below the line the group already holds
      const current = spec.trailing
        ? ratchetPreviousFloor(spec, state)
        : withHeldFloor(
            ratchetPreviousFloor(spec, state),
            groupHeldFloor(heldRows, favorableUp),
            favorableUp,
          );
      // Audit M5: the breakeven price is adjusted for round-trip fees (the
      // bare anchor actually loses a little, while both the template comments
      // and the frontend copy promise "breakeven adjusted for fees"). Ratchet:
      // only moves in the direction better for the position — up for option
      // buyers/perp longs (Math.max), down for perp shorts (Math.min)
      /**
       * Options: real round-trip fees can reach 10–20% of premium; when the
       * breakeven price is past the current price, fall back to the entry price
       * (#728, see optionBreakevenTrigger). A perp round trip is ≈0.1%, and a
       * first TP tier can't be that close, so perps don't take this branch.
       */
      const option = !profile.breakevenClampsToEntry
        ? undefined
        : optionBreakevenTrigger({
            anchor,
            currentTrigger: current,
            feePct: fee,
            price: optionPrice,
          });
      /**
       * The ladder (#2232): rung 1 is exactly the breakeven line below; a
       * higher rung moves to TP(k−1) less the tick buffer (`ladderTarget`,
       * never under breakeven), and like every raise only the favorable way
       * from the floor already held.
       */
      const ladderAt = ladder
        ? ladderTarget({
            rungs,
            anchor,
            favorableUp,
            tick,
            breakeven: breakevenTriggerPrice(anchor, 0, fee, favorableUp),
          })
        : undefined;
      const next =
        option?.price ??
        (ladderAt && ladderAt.rung >= 2
          ? withHeldFloor(current, ladderAt.line, favorableUp)
          : breakevenTriggerPrice(anchor, current, fee, favorableUp));
      if (option?.clamped) {
        console.log(
          `[audit] option breakeven clamped to entry sl=${sl.id} anchor=${anchor} feePct=${fee} price=${optionPrice ?? 'unknown'}${option.provisional ? ' (provisional, sweep retries)' : ''}`,
        );
      }
      // #1586 rule C (perps; options have their own clamp above): a later
      // raise whose line is already past the price holds at the line the
      // group has — raised, the stop fires on the spot and closes the whole
      // rest, an add included. Provisional: the sweep raises it once the
      // price is back on the safe side. The line is never lowered.
      const hold =
        !profile.breakevenClampsToEntry &&
        !spec.trailing &&
        perpBreakevenHold({ current, next, price: perpPrice, favorableUp });
      if (hold) {
        const held = breakevenFloorOnGrid(current, favorableUp, tick);
        // Already holding at this line: nothing to write this sweep
        if (
          state.breakevenApplied === true &&
          state.breakevenProvisional === true &&
          state.breakevenFloor === held
        ) {
          continue;
        }
        console.log(
          `[audit] breakeven held sl=${sl.id}${roleTag(sl)} by=${by} line ${current} kept, ${next} would cross price=${perpPrice ?? 'unknown'} (provisional, sweep retries)`,
        );
      }
      state.breakevenApplied = true;
      // The rung is only recorded once its line is in place: a held raise
      // (rule C) stays provisional and the sweep retries the same rung
      if (ladder && !hold) state.ladderRungApplied = rungDue;
      /**
       * Falling back to the entry price because the current price was
       * unreadable is provisional (#743): record it so breakevenSweep picks it
       * up again; recompute here once a price is readable — current is always
       * 0 for trailing legs and the previous provisional line for fixed legs,
       * and both only go up, never down. Only really crossed (price read) is
       * final, which clears the flag.
       */
      state.breakevenProvisional =
        hold || option?.provisional ? true : undefined;
      // Through decStr (#399): ratchet price = anchor × (1±fee rate), and
      // `String()` would store 84572.49535600001 verbatim in state, which then
      // gets returned to the panel and notifications as the leg's trigger
      // price.
      // #1487: the ratchet's only output field; engine combines it with the
      // user's spec.trigger.price on every read. The only writer of
      // breakevenFloor (tests/tpsl-breakeven-floor-guard.test.ts).
      // #1542: on the contract's tick grid, rounded **protectively** — a long
      // stop up, a short stop down (`alignTriggerToGrid` with the favorable
      // direction), so the line stays on the profit side of breakeven. Every
      // exit reads this one value: the panel / editor prefill (the leg's
      // effective trigger), the backstop notice's trigger price and engine's
      // own trigger check; unrounded, the notice said 1832.666564 and the
      // editor prefilled 1823.65183, a price a resubmit would send off grid.
      state.breakevenFloor = breakevenFloorOnGrid(
        hold ? current : next,
        favorableUp,
        tick,
      );
      // The freshly read row carries its own revision: CAS as well (the user
      // may be amending this SL leg during the ratchet, and an overwrite would
      // clobber the trigger price they just set)
      const [bumped] = await db
        .update(conditionalOrders)
        .set({
          state,
          revision: sl.revision + 1,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(conditionalOrders.id, sl.id),
            eq(conditionalOrders.revision, sl.revision),
          ),
        )
        .returning({ revision: conditionalOrders.revision });
      if (!bumped) {
        console.warn(
          `[monitor] breakeven skipped (revision moved) sl=${sl.id} by=${by}`,
        );
        continue;
      }
      // Sync memory only **after the CAS succeeds**: the failure path must not
      // leave breakevenApplied in memory (that would make the next retry get
      // skipped by continue)
      if (t) {
        t.state = state;
        t.row = { ...t.row, revision: bumped.revision };
      }
      const held = heldRows.find((r) => r.id === sl.id);
      if (held) held.state = state;
      console.log(
        `[audit] breakeven applied sl=${sl.id}${roleTag(sl)} by=${by}${ladder ? ` rung=${hold ? `${appliedLadderRung(state)} (due ${rungDue}, held)` : rungDue}` : ''} trigger ${current} -> ${hold ? current : next}`,
      );
    }
  }
}
