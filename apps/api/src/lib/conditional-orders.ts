import { createHash, randomUUID } from 'node:crypto';
import type { Db, Tx } from '@hoko/db';
import { schema } from '@hoko/db';
import {
  generateClientOrderId,
  NormalizedError,
} from '@hoko/exchange-adapters';
import {
  type ConditionalOrderView,
  type ConditionalSpec,
  type ConditionalState,
  type ConditionalTrigger,
  type EntryOrderSnapshot,
  type EntryTriggerSource,
  type ExchangeId,
  effectiveTtlMinutes,
  formatDecimal,
  type InstrumentRef,
  isBreakevenBackstop,
  isPremiumAxisSource,
  legActivationPrice,
  legBreakevenFloor,
  legEffectiveTriggerPrice,
  type MarketType,
  type NoviceOrderTpslDeferred,
  type OptionRefSource,
  type OptionUnderlying,
  optionPerpRefSymbol,
  optionRuleListVerdict,
  optionStrategyHasAbsolutePrice,
  optionStrategyLegSources,
  optionStrategyOfTemplateRow,
  type PerpTpslRule,
  type ProOrderRequest,
  type ProOrderScheduledResult,
  planStoredOptionStrategy,
  type StoredOptionStrategyRead,
  type Ticker,
  type TpslRule,
  type TpslSkippedStage,
  withBreakevenBackstop,
} from '@hoko/schemas';
import {
  AMENDABLE_STATUSES,
  closedSoFarForLegs,
  trailingHardStopCrossed,
} from '@hoko/tpsl-domain';
import { and, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from './db';
import { type TimeRange, timeRange } from './keyset';
import { cached, getPublicClient, marketEnvTag } from './market';
import {
  backstopUseful,
  ladderRungsByGroup,
  tpFilledRows,
} from './perp-backstop';

const { conditionalOrders, exchangeAccounts, orders, perpPlanOrderRequests } =
  schema;

/**
 * The **creation side** of platform-side conditional orders (engine is the
 * consumer):
 * - option TP/SL deferred legs: after a successful order, convert the
 *   template rules into an absolute trigger price snapshot and store it;
 * - pro-mode entry trigger price: no immediate order; store an entry
 *   conditional order (with an order param snapshot);
 * - timed close: store a timed_close conditional order (triggerAt = closeAt).
 *
 * Design constraints: rules are snapshotted whole at creation, and engine
 * executes only by the snapshot; this module doesn't import option-order
 * (keeping the one-way option-order → this module dependency).
 *
 * Trigger source definitions: underlying and spot currently share a source
 * (the underlying's USD index price) — the underlying price on OKX's option
 * chain is the index (idxPx) to begin with; Deribit's synthetic forward
 * differs from the index by <1% in near months, to be split once a forward
 * price source is integrated. perp is the coin's perpetual (OKX takes
 * USDT-margined, Deribit coin-margined PERPETUAL). The reference price at
 * creation shares a source with the price engine monitors, so "the trigger
 * price computed from the reference price" and "the monitored price" are
 * comparable.
 */

type AccountRow = typeof exchangeAccounts.$inferSelect;

type Fail = {
  ok: false;
  /**
   * 409: same Idempotency-Key with different request content (not a
   * "duplicate request")
   */
  status: 409 | 422 | 500 | 501 | 502;
  error: string;
};
const fail = (status: Fail['status'], error: string): Fail => ({
  ok: false,
  status,
  error,
});

/** Number → decimal string (no scientific notation, trailing zeros trimmed) */
function dec(n: number, dp = 8): string {
  // Implementation consolidated into the shared formatDecimal (#399); don't
  // write another toFixed-and-trim copy
  return formatDecimal(n, dp);
}

/**
 * Unified ref for the coin's perpetual (which perp is taken: see schemas'
 * optionPerpRefSymbol)
 */
export function perpRefFor(
  exchange: ExchangeId,
  underlying: OptionUnderlying,
): InstrumentRef {
  return {
    exchange,
    marketType: 'perp',
    symbol: optionPerpRefSymbol(exchange, underlying),
  };
}

// ---------- Reference price fetching ----------

/**
 * Reference prices at creation for cross-contract trigger sources.
 * underlying/spot both take the underlying's USD index; perp takes the
 * corresponding perpetual's last price, perp_mark the mark price from the
 * same ticker (Discussion #260).
 * A missing mark price **doesn't fall back** to last: the two tracks differ
 * by the basis, and anchoring a mark-price leg with last price posing as mark
 * skews the trigger line from the start — if missing, let that leg honestly
 * skip with `no_ref_price`.
 * Environment bucketing and market cache conventions as in lib/market.ts.
 * Also used by GET /options/ref-prices (the amend dialog needs reference
 * prices on the same basis to compute percentages for non-premium legs).
 */
export async function fetchRefPrices(
  exchange: ExchangeId,
  simulated: boolean,
  underlying: OptionUnderlying,
  needs: Set<OptionRefSource>,
): Promise<Partial<Record<OptionRefSource, string>>> {
  const tag = marketEnvTag(exchange, simulated);
  const out: Partial<Record<OptionRefSource, string>> = {};
  if (needs.has('underlying') || needs.has('spot')) {
    try {
      // With a timeout (review item 19): the re-attach path calls here inside
      // lock:close + lock:tpsl-order (TTL 30s); a hung public REST call would
      // let the locks silently expire, and after a close slips in this side
      // would build legs as usual
      const px = await withTimeout(
        cached(`idx:${exchange}${tag}:${underlying}`, 3_000, () =>
          getPublicClient(exchange, { simulated }).getIndexPrice(underlying),
        ),
        REF_PRICE_TIMEOUT_MS,
      );
      if (needs.has('underlying')) out.underlying = px;
      if (needs.has('spot')) out.spot = px;
    } catch (e) {
      console.warn(
        `[conditional] index price unavailable ${exchange}/${underlying}: ${errMsg(e)}`,
      );
    }
  }
  if (needs.has('perp') || needs.has('perp_mark')) {
    try {
      const ref = perpRefFor(exchange, underlying);
      const t = await withTimeout(
        cached(`tkr:${exchange}${tag}:${ref.symbol}`, 3_000, () =>
          getPublicClient(exchange, { simulated }).getTicker(ref),
        ),
        REF_PRICE_TIMEOUT_MS,
      );
      if (needs.has('perp')) out.perp = t.last;
      if (needs.has('perp_mark') && t.markPrice) out.perp_mark = t.markPrice;
    } catch (e) {
      console.warn(
        `[conditional] perp price unavailable ${exchange}/${underlying}: ${errMsg(e)}`,
      );
    }
  }
  return out;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const REF_PRICE_TIMEOUT_MS = 8_000;

/**
 * Same as option-order's withTimeout. Not imported from there: option-order
 * already imports this module (createDeferredTpslConditionals), and
 * importing back would form a cycle.
 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

/** Unified symbol → option type (…-C / …-P) */
export function optionTypeOf(symbol: string): 'call' | 'put' {
  return symbol.endsWith('-P') ? 'put' : 'call';
}

/**
 * Unified symbol → underlying (first segment with the linear suffix
 * stripped: BTC_USD / BTC_USDC → BTC)
 */
export function underlyingOf(symbol: string): OptionUnderlying {
  const head = symbol.split('-')[0] ?? '';
  return (head.split('_')[0] ?? 'BTC') as OptionUnderlying;
}

/**
 * Trigger source → **which field to price this source by right now** (one
 * `getTicker` snapshot → one number).
 *
 * It's an exported pure function with **one case per source and no catch-all
 * else** because this table really did go wrong once, when `premium_last`
 * was added on 2026-09-20: it was a chain of ternaries, and the final else
 * served both the `premium` and `last` sources; changing that else to "mark
 * price first" (what premium needed) also switched `last` (**the perp leg's
 * default source**, `PERP_RULES_DEFAULT_TRIGGER_SOURCE`) to mark price. The
 * classic "change one branch, silently change another source" — one case
 * per source makes it impossible to write.
 *
 * Each case's definition must match **the track engine actually judges by**
 * verbatim, otherwise the crossing verdict this gate allows and what engine
 * will do next aren't the same thing (allowing a leg that closes the moment
 * it's placed, or rejecting a legitimate price amend):
 *
 * - `index` (perp index price) **doesn't fall back** (same as perp-plan's
 *   refPriceOf and engine's perpIndexPrice): index and last often differ by
 *   tens of points, and last posing as index judges backwards — a long's
 *   stop-loss amended to a level not yet breached gets rejected as breached,
 *   or conversely a leg that closes the moment it's placed gets through;
 * - `premium_last` (option last price) **doesn't fall back**, same reason:
 *   mark price posing as trade price can differ several-fold on illiquid
 *   strikes (same as engine's premium_last branch);
 * - `premium` (option mark price) **mark price first**, same source as
 *   engine's `premiumPrice` (audit H9);
 * - `mark` (perp mark price) mark price first, falling back to last if
 *   missing, consistent with engine's perp mark branch;
 * - `last` (perp last price) just reads last, falling back to mark if missing
 *   (a number beats none, and the two differ only moderately on perps).
 *
 * Unavailable (or ≤0) returns undefined = **no check**, the same failure
 * direction as perp-position-tpsl's currentRefPrice: failing to read market
 * data shouldn't also shut the price amend entry.
 */
export function refPriceOfSource(
  source: 'premium' | 'premium_last' | 'last' | 'mark' | 'index',
  ticker: Pick<Ticker, 'last' | 'markPrice' | 'indexPrice' | 'lastTradePrice'>,
): number | undefined {
  let raw: string | undefined;
  switch (source) {
    case 'index':
      raw = ticker.indexPrice;
      break;
    case 'premium_last':
      raw = ticker.lastTradePrice;
      break;
    case 'premium':
    case 'mark':
      raw = ticker.markPrice ?? ticker.last;
      break;
    case 'last':
      raw = ticker.last ?? ticker.markPrice;
      break;
  }
  const n = Number(raw);
  return n > 0 ? n : undefined;
}

/**
 * Premium-axis legs filled with an **absolute price** (`trigger.absolute` +
 * premium / premium_last) get a second crossing check against **current
 * market data** when "the source order is already filled and the leg goes
 * straight to active".
 *
 * `planRulesToSpecs`' crossing criterion is "trigger price vs anchor" —
 * enough for legs created with the order (anchor = order price; the leg
 * waits pending for the fill to activate; with a limit buy resting below
 * spot, judging by spot would wrongly reject a TP that's legitimate at fill
 * time). But on re-attach / rebind the anchor is the order's fill average
 * from **days ago**: bought at 0.040, now at 0.080, TP set at 0.060 —
 * `0.060 > 0.040` passes → the leg is active as soon as stored → engine's
 * first round sees `0.080 ≥ 0.060` and closes — exactly the "leg that
 * triggers on the next frame" the schema comment says can't be placed.
 * Cross-contract sources aren't affected: their refPrices are already the
 * spot at creation.
 *
 * Current price unavailable (`currentOf` returns undefined) **doesn't
 * block**, falling back to the anchor criterion — the same failure direction
 * as legRefPrice. A trailing leg's trigger.price is the activation price and
 * isn't judged (see planLegAmend), but if it carries a **hard stop line** (a
 * trailing stop tracking from open, perp #698 / option #734) that line is
 * judged: line = fill average from days ago × (1 − drawdown%), and if the
 * premium has long since fallen through it, placing it as is closes on the
 * spot (`trailingHardStopCrossed`, the same criterion as engine propagation's
 * crossing guard).
 * Pure function with market data injected by the caller, for unit tests.
 */
export function dropCrossedAbsoluteLegs(
  specs: ConditionalSpec[],
  currentOf: (source: 'premium' | 'premium_last') => number | undefined,
): {
  specs: ConditionalSpec[];
  skipped: { leg: NoviceOrderTpslDeferred['leg']; reason: string }[];
} {
  const kept: ConditionalSpec[] = [];
  const skipped: { leg: NoviceOrderTpslDeferred['leg']; reason: string }[] = [];
  for (const spec of specs) {
    if (spec.kind !== 'tp' && spec.kind !== 'sl') {
      kept.push(spec);
      continue;
    }
    const trigger = spec.trigger;
    const source = trigger?.source;
    if (source !== 'premium' && source !== 'premium_last') {
      kept.push(spec);
      continue;
    }
    if (spec.trailing) {
      const now = currentOf(source);
      if (now !== undefined && trailingHardStopCrossed(spec, now)) {
        skipped.push({
          leg: spec.kind === 'tp' ? 'takeProfit' : 'stopLoss',
          reason: 'hard_stop_crossed_now',
        });
      } else {
        kept.push(spec);
      }
      continue;
    }
    if (!trigger?.absolute) {
      kept.push(spec);
      continue;
    }
    const ref = currentOf(source);
    const level = Number(trigger.price);
    if (ref === undefined || !(level > 0)) {
      kept.push(spec);
      continue;
    }
    // Touching the current price (equal) also counts as crossed: engine
    // compares with ≥ / ≤
    const crossed =
      trigger.direction === 'risesTo' ? ref >= level : ref <= level;
    if (!crossed) {
      kept.push(spec);
      continue;
    }
    skipped.push({
      leg: spec.kind === 'tp' ? 'takeProfit' : 'stopLoss',
      reason:
        spec.stageIndex !== undefined
          ? `stage_${spec.stageIndex}_price_crossed_now`
          : 'trigger_price_crossed_now',
    });
  }
  return { specs: kept, skipped };
}

// ---------- Creation side (called by option-order in the order path) -------

export interface CreateDeferredArgs {
  userId: string;
  account: AccountRow;
  ref: InstrumentRef;
  /** Owning local order row (hoko.orders.id), also used as groupId */
  orderId: string;
  /**
   * The stored option strategy (the rule list, #1491), planned through
   * `planStoredOptionStrategy`
   */
  template: StoredOptionStrategyRead;
  deferred: NoviceOrderTpslDeferred[];
  anchorPremium: string;
  expiryTs?: number;
  /**
   * Initial leg status: defaults to pending (activated by the opening order's
   * first fill); pass active when re-attaching to an already filled order
   */
  legStatus?: 'pending' | 'active';
  /**
   * Fixed quantity base (in base units, written into each tp/sl leg's
   * `spec.baseQty`; 2026-09-25 review item 16). Option legs used to lack it,
   * so executor's target base = the source order's **entire** filled qty,
   * ignoring the user's manual partial closes: orders A 0.5 and B 0.5 each
   * with SL 100%; after manually closing 0.3 of A, A's stop-loss triggers →
   * target 0.5, closable 0.7 → closes 0.3 of B too many. A re-attach
   * (`scope:'all'`) has the order's **lots with remaining qty** from the
   * ledger at hand and can freeze them in; at creation with the order the
   * filled qty isn't known yet, so not passed.
   */
  baseQty?: string;
  /**
   * Manual close qty on the order's lots when baseQty was frozen (Issue
   * #521). Written only together with baseQty: anything the user manually
   * closes after the frozen value is deducted from the base by the ledger
   * delta when executor triggers
   */
  baseManualClosed?: string;
  /**
   * **Platform legs of a plan order**: ownership hangs on the idempotency
   * ledger row (`perp_plan_order_requests.id`) rather than an `orders` row —
   * a plan order has no source order at placement; the exchange only places
   * the execution order when triggered, and that order enters the DB only
   * once claimed (see claimChildOrders in @hoko/tpsl-domain).
   *
   * Legs given this: `source_order_id` left empty, `plan_request_id` pointing
   * back to the ledger, `group_id` taking the ledger row id. The `orderId`
   * field is also passed the ledger row id, but it only goes into audit logs,
   * not the DB.
   */
  planRequestId?: string;
}

/**
 * After a successful order, store conditional orders for the deferred TP/SL
 * legs (engine takes over execution).
 * sl_beyond_max_loss needs no execution (going to zero is the max loss) and
 * stores no row.
 * Failure doesn't roll back the main order (it's already on the exchange),
 * only alerts — protection legs failing to attach must be visible in logs.
 *
 * Audit A1: legs whose spec can't be computed (an out-of-bounds offset giving
 * a trigger price ≤0, a cross-contract source without a reference price) are
 * returned to the caller, and the order path turns them into rule_unusable in
 * the ack — with only a console.error, the user would still see "平台侧接手"
 * (Taken over by platform) while the protection leg doesn't exist at all.
 */
/**
 * Rules → executable conditional order specs (including fetching reference
 * prices for cross-contract trigger sources), **not stored**.
 *
 * Extracted because rebind must "cancel old legs + build new legs" in **one
 * transaction**, while this planning step hits market data (can't wait on the
 * network inside a transaction). Re-attach and the order path go through
 * createDeferredTpslConditionals (plan + store); rebind plans first, then
 * inserts inside the transaction.
 */
/**
 * The option's live ticker for crossing checks (3s shared cache, bounded
 * wait). `undefined` when unavailable: callers fall back to the anchor,
 * never to "no check"
 */
async function liveOptionTicker(
  args: CreateDeferredArgs,
): Promise<Ticker | undefined> {
  try {
    const tag = marketEnvTag(args.ref.exchange, args.account.simulated);
    return await withTimeout(
      cached(`tkr:${args.ref.exchange}${tag}:${args.ref.symbol}`, 3_000, () =>
        getPublicClient(args.ref.exchange, {
          simulated: args.account.simulated,
        }).getTicker(args.ref),
      ),
      REF_PRICE_TIMEOUT_MS,
    );
  } catch (e) {
    console.warn(
      `[conditional] option ticker unavailable ${args.ref.exchange}/${args.ref.symbol}（绝对价腿退回按锚点判越线）: ${errMsg(e)}`,
    );
    return undefined;
  }
}

export async function planTpslLegs(args: CreateDeferredArgs): Promise<{
  specs: ConditionalSpec[];
  unusable: NoviceOrderTpslDeferred['leg'][];
  /**
   * Skip reasons verbatim (per leg); when "nothing was stored at all" the
   * caller returns a specific error code from these
   */
  skippedReasons: string[];
  /**
   * Single stages skipped while their leg still stored other stages (#1479);
   * legs in `unusable` are excluded (already reported whole)
   */
  skippedStages: TpslSkippedStage[];
}> {
  const actionable = args.deferred.filter(
    (d) => d.reason !== 'sl_beyond_max_loss',
  );
  if (!actionable.length) {
    return { specs: [], unusable: [], skippedReasons: [], skippedStages: [] };
  }

  // The two premium-axis sources (premium option mark price / premium_last
  // option last price) anchor on anchorPremium and **don't** take
  // cross-contract reference prices; the check uses the predicate rather than
  // `!== 'premium'` (missing one place means the whole premium_last leg skips
  // with no_ref_price = protection vanishes out of nowhere)
  const needs = new Set<OptionRefSource>();
  const legSources = optionStrategyLegSources(args.template);
  for (const d of actionable) {
    const source = legSources[d.leg] ?? 'premium';
    if (!isPremiumAxisSource(source)) needs.add(source);
  }
  const underlying = underlyingOf(args.ref.symbol);
  const refPrices = needs.size
    ? await fetchRefPrices(
        args.ref.exchange,
        args.account.simulated,
        underlying,
        needs,
      )
    : {};

  /**
   * Live option ticker, fetched only for legs that go active on storing
   * (filled position) and carry an absolute premium price: the planner's
   * side check then uses the live premium (a profit-locking stop above the
   * entry is fine), and dropCrossedAbsoluteLegs below re-checks with the
   * same snapshot. Unavailable → both fall back to the anchor (stricter)
   */
  const absolutePremium = (leg: NoviceOrderTpslDeferred['leg']) => {
    const source = legSources[leg];
    if (!source || !isPremiumAxisSource(source)) return false;
    return optionStrategyHasAbsolutePrice(args.template, leg);
  };
  const ticker =
    args.legStatus === 'active' &&
    actionable.some((d) => absolutePremium(d.leg))
      ? await liveOptionTicker(args)
      : undefined;
  const currentPremium: Partial<Record<'premium' | 'premium_last', string>> =
    {};
  if (ticker) {
    for (const src of ['premium', 'premium_last'] as const) {
      const v = refPriceOfSource(src, ticker);
      if (v !== undefined && v > 0) currentPremium[src] = String(v);
    }
  }

  const planned = planStoredOptionStrategy(
    args.template,
    {
      anchorPremium: args.anchorPremium,
      optionType: optionTypeOf(args.ref.symbol),
      refPrices,
      currentPremium,
    },
    { legs: actionable.map((d) => d.leg), ref: `order ${args.orderId}` },
  );
  const skipped = [...planned.skipped];
  const stageSkips = plannerStageSkips(planned.skipped);
  let specs = planned.specs;
  if (args.baseQty !== undefined && Number(args.baseQty) > 0) {
    const basis = {
      baseQty: args.baseQty,
      ...(args.baseManualClosed !== undefined
        ? { baseManualClosed: args.baseManualClosed }
        : {}),
    };
    specs = specs.map((s) =>
      s.kind === 'tp' || s.kind === 'sl' ? { ...s, ...basis } : s,
    );
  }
  // Legs active as soon as stored (re-attach / rebind of filled orders):
  // absolute-price premium-axis legs get a second crossing check against
  // current market data; reason in dropCrossedAbsoluteLegs. Pending legs
  // created with the order aren't checked
  if (
    args.legStatus === 'active' &&
    specs.some(
      (s) =>
        (s.kind === 'tp' || s.kind === 'sl') &&
        (s.trigger?.absolute || s.trailing?.hardStopPrice !== undefined) &&
        isPremiumAxisSource(s.trigger?.source),
    )
  ) {
    const live = ticker ?? (await liveOptionTicker(args));
    if (live) {
      const t = live;
      const dropped = dropCrossedAbsoluteLegs(specs, (source) =>
        refPriceOfSource(source, t),
      );
      const kept = new Set(dropped.specs);
      stageSkips.push(
        ...droppedStageSkips(
          specs.filter((s) => !kept.has(s)),
          args.template,
        ),
      );
      // A dropped stop stage changes the stops' coverage: the backstop
      // follows the stops that are really stored (#1488). Built off a TP
      // only when the list had no stop to begin with (#1645): stops that
      // were all dropped don't turn into a breakeven-only strategy
      const stopless = !specs.some(
        (s) => s.kind === 'sl' && !isBreakevenBackstop(s),
      );
      specs = withBreakevenBackstop(dropped.specs, {
        breakeven: stopless && specs.some((s) => isBreakevenBackstop(s)),
      });
      skipped.push(...dropped.skipped);
    }
  }
  for (const s of skipped) {
    console.error(
      `[ALERT][conditional] deferred leg skipped order=${args.orderId} leg=${s.leg} reason=${s.reason}`,
    );
  }
  // Audit A1: skipped legs must be returned to the caller (protection is
  // missing; the user must know). Judged by "not a single spec of this leg was
  // stored" — when a laddered leg skips just one tier the other tiers are
  // still monitored, and reporting the whole leg as not in effect would scare
  // the user into closing manually. Such partial tier skips are returned
  // separately as `skippedStages` (#1479): the ack used to say "placed" while
  // a tier was silently missing.
  const produced = new Set(specs.map((s) => s.kind));
  const unusable = [...new Set(skipped.map((s) => s.leg))].filter(
    (leg) => !produced.has(leg === 'takeProfit' ? 'tp' : 'sl'),
  );
  const skippedStages = stageSkips
    .filter((s) => !unusable.includes(s.leg))
    .sort((a, b) => a.leg.localeCompare(b.leg) || a.stage - b.stage);
  return {
    specs,
    unusable,
    skippedReasons: skipped.map((s) => s.reason),
    skippedStages,
  };
}

/**
 * The planner's per-stage skip reasons (`stage_${i}_price_crossed` /
 * `stage_${i}_beyond_zero`) → caller-facing entries (#1479). `i` is the
 * stage's position among its side's stages **as the user entered them**
 * (#1551: the rules planner used to give its distance-sorted position, so
 * "第 N 档" could name another row); `stage` is that + 1. Other reasons are
 * whole-leg and reported via `unusable`.
 */
export function plannerStageSkips(
  skipped: { leg: NoviceOrderTpslDeferred['leg']; reason: string }[],
): TpslSkippedStage[] {
  const out: TpslSkippedStage[] = [];
  for (const s of skipped) {
    const m = /^stage_(\d+)_(price_crossed|beyond_zero)$/.exec(s.reason);
    if (!m) continue;
    out.push({
      leg: s.leg,
      stage: Number(m[1]) + 1,
      reason: m[2] === 'beyond_zero' ? 'invalid_price' : 'price_crossed',
    });
  }
  return out;
}

/**
 * Stage specs dropped by the second crossing check (dropCrossedAbsoluteLegs)
 * → caller-facing entries (#1479). The spec's stageIndex is ordered by
 * distance from the anchor, **not** the order the stages are numbered in, so
 * "第 N 档" (tier N) is recovered by matching the absolute price back to the
 * side's stages (`optionRuleListVerdict`'s staged shape) and numbering it by
 * its `inputIndex`: the position the user entered it at, the same numbering
 * the planner's own skips use (`plannerStageSkips`, #1551). Numbering by the
 * shape's near → far position instead made the two disagree whenever stages
 * were entered in another order — "第 1 档" for the row typed second. The
 * stored index is only a fallback.
 */
export function droppedStageSkips(
  dropped: ConditionalSpec[],
  strategy: StoredOptionStrategyRead,
): TpslSkippedStage[] {
  const verdict = strategy.optionRules
    ? optionRuleListVerdict(strategy.optionRules)
    : undefined;
  const shapeOf = (side: 'tp' | 'sl') => {
    const shape = verdict?.ok ? verdict[side] : undefined;
    return shape?.mode === 'staged' ? shape : undefined;
  };
  const out: TpslSkippedStage[] = [];
  for (const spec of dropped) {
    if (spec.kind !== 'tp' && spec.kind !== 'sl') continue;
    if (spec.stageIndex === undefined || !spec.trigger?.absolute) continue;
    const leg = spec.kind === 'tp' ? 'takeProfit' : 'stopLoss';
    const level = Number(spec.trigger.price);
    const shape = shapeOf(spec.kind);
    const sorted = (shape?.stages ?? []).findIndex(
      (st) =>
        st.basis === 'price' &&
        Math.abs(Number(st.value) - level) <=
          1e-9 * Math.max(1, Math.abs(level)),
    );
    const input = sorted >= 0 ? shape?.inputIndex[sorted] : undefined;
    out.push({
      leg,
      stage: (input !== undefined && input >= 0 ? input : spec.stageIndex) + 1,
      reason: 'price_crossed',
    });
  }
  return out;
}

/**
 * Error code returned to the user when "not a single leg was stored"
 * (2026-09-25 review item 4). It used to always be `template_invalid`
 * ("所选策略规则暂不可用" (The selected strategy rules are unavailable)):
 * custom rules with prices filled backwards (trigger_price_crossed) and
 * cross-contract sources without a reference price (no_ref_price:*) all
 * showed as "template invalid", and the user could switch through ten
 * templates to no avail.
 */
export function tpslPlanFailureCode(skippedReasons: string[]): string {
  if (skippedReasons.some((r) => /price_crossed/.test(r))) {
    return 'trigger_price_crossed';
  }
  if (skippedReasons.some((r) => r.startsWith('no_ref_price'))) {
    return 'ref_price_unavailable';
  }
  return 'template_invalid';
}

/**
 * After the position is **fully closed**, cancel the option tp/sl legs still
 * managed under that (account, contract) (2026-09-25 review item 16).
 *
 * Previously manual closes didn't touch conditional_orders: option legs
 * always returned active on `no_position` until expiry, the panel kept
 * showing "监控中" (Monitoring) (a false protection signal), and every time
 * price was reached a failure notification was pushed; when the user opened
 * a new position on the same contract, the old legs would close the new
 * position by the old anchor. Callers invoke this only after **confirming**
 * the position is zero (accepted ≠ filled: market IOC read-back fully filled,
 * and filled for the whole position), holding lock:close.
 *
 * Only touches pending/active: triggered legs are being handled by executor;
 * let it close out by its live position check. revision +1 makes engine's
 * in-memory stale snapshot miss its CAS, and the next poll sees canceled and
 * runs cleanupLocal.
 */
export async function cancelLegsAfterPositionClosed(args: {
  exchangeAccountId: string;
  marketType: MarketType;
  symbol: string;
}): Promise<string[]> {
  const rows = await db
    .update(conditionalOrders)
    .set({
      status: 'canceled',
      error: 'position_closed',
      revision: sql`${conditionalOrders.revision} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(conditionalOrders.exchangeAccountId, args.exchangeAccountId),
        eq(conditionalOrders.marketType, args.marketType),
        eq(conditionalOrders.symbol, args.symbol),
        inArray(conditionalOrders.kind, ['tp', 'sl']),
        inArray(conditionalOrders.status, [...AMENDABLE_STATUSES]),
      ),
    )
    .returning({ id: conditionalOrders.id });
  if (rows.length) {
    console.log(
      `[audit] tpsl legs canceled after position closed account=${args.exchangeAccountId} symbol=${args.symbol} legs=${rows.length}`,
    );
  }
  return rows.map((r) => r.id);
}

/**
 * The perp counterpart of `cancelLegsAfterPositionClosed` (#1583): once a
 * perp position side is confirmed closed in full, cancel the platform tp/sl
 * legs that protected it.
 *
 * Without it they stayed `active` until their price came (engine's
 * `no_position` → `position_gone` is the only other way out), the panel
 * attached them to the next position on that side (legs are keyed by
 * account × contract × side), and a new position opened in between got
 * closed at the old leg's price, up to its old base: a position-level leg
 * (#1492) has no ledger basis to shrink by, and a close made in the
 * exchange app doesn't shrink an order leg's base on perps either
 * (ledger-basis.ts).
 *
 * Scope: this account × contract × position side × margin mode (legs
 * without a mode match either, as everywhere). Left alone:
 * - `pending` legs — they wait for an opening order / plan order and
 *   protect what that brings, not the closed position;
 * - legs whose opening order is still open: its later fills are a new
 *   position that leg is meant to protect;
 * - `triggered` legs: the executor is on them and finalizes by its live
 *   position check.
 * Revision +1 makes engine's in-memory snapshot miss its CAS; its next poll
 * sees canceled and cleans up.
 */
export async function cancelPerpLegsAfterPositionClosed(args: {
  exchangeAccountId: string;
  symbol: string;
  positionSide: 'long' | 'short';
  marginMode?: 'cross' | 'isolated' | undefined;
}): Promise<string[]> {
  const rows = await db
    .update(conditionalOrders)
    .set({
      status: 'canceled',
      error: 'position_closed',
      revision: sql`${conditionalOrders.revision} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(conditionalOrders.exchangeAccountId, args.exchangeAccountId),
        eq(conditionalOrders.marketType, 'perp'),
        eq(conditionalOrders.symbol, args.symbol),
        inArray(conditionalOrders.kind, ['tp', 'sl']),
        eq(conditionalOrders.status, 'active'),
        sql`coalesce(${conditionalOrders.spec}->>'positionSide', 'long') = ${args.positionSide}`,
        ...(args.marginMode
          ? [
              sql`coalesce(${conditionalOrders.spec}->>'marginMode', ${args.marginMode}) = ${args.marginMode}`,
            ]
          : []),
        sql`not exists (
          select 1 from hoko.orders o
           where o.id = ${conditionalOrders.sourceOrderId}
             and o.status in ('pending', 'open', 'partiallyFilled'))`,
      ),
    )
    .returning({ id: conditionalOrders.id });
  if (rows.length) {
    console.log(
      `[audit] perp tpsl legs canceled after position closed account=${args.exchangeAccountId} symbol=${args.symbol} side=${args.positionSide} mode=${args.marginMode ?? '-'} legs=${rows.length}`,
    );
  }
  return rows.map((r) => r.id);
}

/** Who the legs belong to and how they start (see insertTpslLegs) */
export interface TpslLegInsertArgs {
  userId: string;
  account: { id: string };
  ref: Pick<InstrumentRef, 'exchange' | 'marketType' | 'symbol'>;
  /**
   * Owning local order row (hoko.orders.id): written as source_order_id and,
   * unless `groupId` says otherwise, as group_id. Absent for legs protecting
   * an existing position (no source order)
   */
  orderId?: string;
  /** See CreateDeferredArgs.planRequestId */
  planRequestId?: string;
  /** Initial status; defaults to pending (activated by the first fill) */
  legStatus?: 'pending' | 'active';
  expiryTs?: number;
  /**
   * Explicit OCO group, overriding `planRequestId ?? orderId`; `null` = a
   * standalone leg with no group
   */
  groupId?: string | null;
  /**
   * `false` skips the generic audit line, for callers that log their own
   * (with context this function doesn't have)
   */
  audit?: boolean;
}

/** One leg plus the per-row columns only some callers set */
export interface TpslLegInsert {
  spec: ConditionalSpec;
  /** Idempotency key of the request that created the leg */
  clientRef?: string;
  /** Digest of that request (same client_ref + different payload = 409) */
  requestDigest?: string;
  /** Initial engine state (absent = none) */
  state?: ConditionalState;
}

export type TpslLegRow = ConditionalRow & { kind: 'tp' | 'sl' };

/**
 * Planned specs → conditional order rows, **with an injectable transaction
 * handle**.
 *
 * The re-attach path must put "building legs" and "writing order attribution
 * (orders.tpsl / templateId / history)" in **the same transaction**: with two
 * commits, a failure in step two leaves a set of really live legs without the
 * post_attach snapshot, anchor and template attribution — the panel shows
 * "未设置" (Not set), and a retry gets blocked by `tpsl_already_active`, so
 * the user can neither see the protection nor cancel it.
 *
 * The one place TP/SL leg rows are built (#1486): option legs, perp legs
 * attached with an order or a plan order, perp position attach, the perp
 * protection set and standalone trailing orders all insert through here, so
 * the common columns (status, group, fresh clientOrderId, revision left at
 * its default 0) can't drift between copies. One multi-row INSERT: all legs
 * land or none do. Conflict handling stays with the caller — a unique
 * violation (client_ref, client_order_id) throws out of here unchanged.
 *
 * Returns the stored tp/sl rows (whole rows). Don't rely on their order to
 * match them back to inputs — key by client_ref.
 */
export async function insertTpslLegs(
  handle: Db | Tx,
  args: TpslLegInsertArgs,
  legs: readonly (ConditionalSpec | TpslLegInsert)[],
): Promise<TpslLegRow[]> {
  if (!legs.length) return [];
  const items = legs.map((l): TpslLegInsert => ('kind' in l ? { spec: l } : l));
  // An explicit groupId (even null) wins; otherwise the source the legs hang
  // on doubles as their group
  const groupId =
    args.groupId !== undefined
      ? args.groupId
      : (args.planRequestId ?? args.orderId);
  /**
   * A plan order's platform legs have **no source order** at this point
   * (backfilled on trigger claim, when `plan_request_id` is their only
   * ownership key). Writing `args.orderId` would violate the `orders.id`
   * foreign key — the ledger row id isn't in the orders table.
   */
  const sourceOrderId = args.planRequestId ? null : args.orderId;
  const created = await handle
    .insert(conditionalOrders)
    .values(
      items.map(({ spec, clientRef, requestDigest, state }) => ({
        userId: args.userId,
        exchangeAccountId: args.account.id,
        exchange: args.ref.exchange,
        // Product follows ref: the option path is always option (historical
        // behavior unchanged); perp platform legs pass a ref with
        // marketType:'perp' (engine's DB scan already dispatches executors
        // per row)
        marketType: args.ref.marketType,
        symbol: args.ref.symbol,
        kind: spec.kind,
        // Activated by engine after the opening order's first fill; on the
        // re-attach path the source order may long since be filled, and legs
        // protecting an existing position have no entry to wait for, so those
        // callers explicitly set active (otherwise checkActivation would wait
        // another round)
        status: args.legStatus ?? ('pending' as const),
        ...(sourceOrderId !== undefined ? { sourceOrderId } : {}),
        ...(args.planRequestId ? { planRequestId: args.planRequestId } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
        clientOrderId: generateClientOrderId(),
        ...(clientRef ? { clientRef } : {}),
        ...(requestDigest ? { requestDigest } : {}),
        spec,
        ...(state ? { state } : {}),
        ...(args.expiryTs ? { expiresAt: new Date(args.expiryTs) } : {}),
      })),
    )
    .returning();
  if (args.audit !== false) {
    console.log(
      `[audit] conditional tpsl created ${args.planRequestId ? `planRequest=${args.planRequestId}` : `order=${args.orderId}`} legs=${items.map(({ spec: s }) => `${s.kind}${'stageIndex' in s && s.stageIndex !== undefined ? `#${s.stageIndex}` : ''}`).join(',')}`,
    );
  }
  return created.filter(
    (r): r is TpslLegRow => r.kind === 'tp' || r.kind === 'sl',
  );
}

export async function createDeferredTpslConditionals(
  args: CreateDeferredArgs,
): Promise<{
  unusable: NoviceOrderTpslDeferred['leg'][];
  /**
   * Legs actually stored (the re-attach path uses them to write history and
   * the ack)
   */
  created: { id: string; kind: 'tp' | 'sl' }[];
  /** Partial stage skips (#1479), see planTpslLegs */
  skippedStages: TpslSkippedStage[];
}> {
  const { specs, unusable, skippedStages } = await planTpslLegs(args);
  if (!specs.length) return { unusable, created: [], skippedStages };
  return {
    unusable,
    created: (await insertTpslLegs(db, args, specs)).map((r) => ({
      id: r.id,
      kind: r.kind,
    })),
    skippedStages,
  };
}

/**
 * Timed-close conditional order (immediate order path: created with the main
 * order, attached to the order row)
 */
export async function createTimedCloseConditional(args: {
  userId: string;
  account: AccountRow;
  ref: InstrumentRef;
  orderId: string;
  closeAt: number;
  expiryTs?: number;
}): Promise<string | undefined> {
  const [row] = await db
    .insert(conditionalOrders)
    .values({
      userId: args.userId,
      exchangeAccountId: args.account.id,
      exchange: args.ref.exchange,
      marketType: 'option' as const,
      symbol: args.ref.symbol,
      kind: 'timed_close' as const,
      status: 'active' as const,
      sourceOrderId: args.orderId,
      groupId: args.orderId,
      clientOrderId: generateClientOrderId(),
      spec: { kind: 'timed_close' as const },
      triggerAt: new Date(args.closeAt),
      ...(args.expiryTs ? { expiresAt: new Date(args.expiryTs) } : {}),
    })
    .returning({ id: conditionalOrders.id });
  console.log(
    `[audit] timed close scheduled order=${args.orderId} closeAt=${new Date(args.closeAt).toISOString()}`,
  );
  return row?.id;
}

/**
 * Request-level trigger source (one of four) → snapshot-level
 * `ConditionalTrigger.source`. **This is the only mapping table**.
 *
 * Since `mark` was removed (#308) this table **no longer produces `basis`**:
 * `mark → (perp, mark)` was the only entry using that slot. The
 * snapshot-level `basis` itself stays — existing plan orders and `perp_mark`
 * templates are evaluated by it; it's a field of another layer (not the same
 * thing as the request-level enum value of the same name).
 *
 * Why `conditionalTrigger.basis` wasn't extended with premium/last back then:
 * engine's currentPrice dispatches only on `trigger.source`, and basis is
 * used only with `source='perp'` to choose mark/last. Adding values to basis
 * would create a batch of **expressible but meaningless** combinations (what
 * is basis when source=premium?). That constraint still holds: to add another
 * source, add a row to this table; don't go back and touch basis.
 *
 * `premium_last` (Discussion #294) is the only entry that needed engine to add
 * a source in sync: it's on the same axis as premium but reads a different
 * price (the option's own trade price vs mark price).
 */
const ENTRY_SOURCE_MAP: Record<
  EntryTriggerSource,
  ConditionalTrigger['source']
> = {
  // Underlying index price (spot and underlying currently share a source)
  index: 'spot',
  // Underlying last trade price = perp last (spot has no separate last source)
  last: 'perp',
  // Option mark price (engine: mark first, last as fallback)
  premium: 'premium',
  // Option last price: engine reads only the option ticker's lastTradePrice,
  // no fallback to mark price
  premium_last: 'premium_last',
};

/**
 * Plan order idempotency identity: `(userId, Idempotency-Key)` → a
 * deterministic `client_ref`.
 * Isomorphic to orders' derivedClientOrderId (first 12 of sha256), with **a
 * prefix distinguishing kind** to avoid sharing a value space with order
 * idempotency keys. Hitting `UNIQUE(client_ref) WHERE NOT NULL` = replay.
 */
function derivedClientRef(userId: string, key: string): string {
  const digest = createHash('sha256')
    .update(`${key}:${userId}`)
    .digest('hex')
    .slice(0, 12);
  return `ce${digest}`;
}

/**
 * Unique constraint violation (Postgres 23505): the basis for judging an
 * idempotent replay (same definition as option-order)
 */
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
 * `ProOrderScheduledResult` is **always rebuilt from persisted rows** (not
 * assembled from request variables): only when first submission and replay
 * run the same code can the acks match verbatim; a replay also can't produce
 * a timedCloseId absent from the request.
 */
function scheduledResultFrom(
  group: ConditionalRow[],
  simulated: boolean,
): { ok: true; scheduled: ProOrderScheduledResult } | Fail {
  const entryRow = group.find((r) => r.kind === 'entry');
  const spec = entryRow?.spec;
  if (!entryRow || spec?.kind !== 'entry') return fail(500, 'internal_error');
  const timedClose = group.find((r) => r.kind === 'timed_close');
  return {
    ok: true,
    scheduled: {
      scheduled: true,
      conditionalId: entryRow.id,
      ...(timedClose ? { timedCloseId: timedClose.id } : {}),
      exchange: entryRow.exchange,
      symbol: entryRow.symbol,
      quantity: spec.order.quantity,
      trigger: spec.trigger,
      ...(timedClose?.triggerAt
        ? { closeAt: timedClose.triggerAt.getTime() }
        : {}),
      simulated,
      ...(spec.order.template ? { templateId: spec.order.template.id } : {}),
    },
  };
}

/**
 * Pro mode "place only when price is reached": no immediate order; store an
 * entry conditional order (with order params and template snapshot).
 * When closeAt is also set, create a timed_close in the same group (if entry
 * hasn't triggered by then engine cancels the entry; if it has, the order's
 * position is closed).
 *
 * **Idempotent**: `client_ref` (derived from userId + Idempotency-Key)
 * hitting the unique constraint = replay; read back the existing group and
 * return the **identical** acceptance ack; a digest mismatch returns 409.
 * Without this layer, a double click or client retry means two entry
 * conditional orders each opening a position at the price, and nobody can
 * tell it's a duplicate until fills (this path stores no orders row, so
 * orders.request_digest doesn't apply).
 *
 * **entry and its same-group timed_close must be in one transaction**: a
 * crash between two separate inserts leaves an entry without a timed close,
 * and a retry hits the unique constraint and is judged "already exists" — the
 * timed close is permanently missing and nobody knows.
 */
export async function createEntryConditional(args: {
  userId: string;
  account: AccountRow;
  req: ProOrderRequest;
  template?: {
    id: string;
    version: number;
    name: string;
    mode: 'novice' | 'pro' | 'all';
    scope: 'option' | 'perp';
    takeProfit?: TpslRule | null;
    stopLoss?: TpslRule | null;
    breakevenAfterTp: boolean;
    /** The option rule list lives here on template rows (#1491 phase ②) */
    rules?: PerpTpslRule[] | null;
  };
  /** Audit M1: client idempotency key (Idempotency-Key request header) */
  idempotencyKey?: string;
  /**
   * Idempotent request digest (same definition as orders.request_digest; see
   * @hoko/schemas' idempotency)
   */
  requestDigest?: string;
  /**
   * This option contract's on-chain mark price (the quote the order chain
   * already fetched; passed in to avoid refetching the chain):
   * with `source='premium'` (option mark price) it's the reference price for
   * the direction decision; unavailable → fail-fast 422.
   * `source='premium_last'` separately takes the contract ticker's
   * `lastTradePrice` (see below) and doesn't use this value.
   */
  optionMarkPrice?: string;
}): Promise<{ ok: true; scheduled: ProOrderScheduledResult } | Fail> {
  const { req, account } = args;
  const entry = req.entryTrigger;
  if (!entry) return fail(500, 'internal_error');
  const exchange = req.exchange;
  const source = entry.source;
  const mapped = ENTRY_SOURCE_MAP[source];
  const clientRef = args.idempotencyKey
    ? derivedClientRef(args.userId, args.idempotencyKey)
    : undefined;

  // Early return: an existing client_ref = replay (no need to fetch market
  // data/create again)
  if (clientRef) {
    const replay = await replayEntryGroup(
      args.userId,
      clientRef,
      account.simulated,
      args.requestDigest,
    );
    if (replay) return replay;
  }

  // Trigger direction is set by the current reference price: above spot =
  // trigger on rise (breakout buy), below = trigger on fall (pullback buy)
  let current: number;
  try {
    const tag = marketEnvTag(exchange, account.simulated);
    if (source === 'premium') {
      // Option mark price basis: on-chain quotes have no last field, so the
      // mark price is the reference at creation
      // (after audit H9 engine's monitoring also goes by mark price, with
      //   last only as a fallback when mark is missing; both ends fully share
      //   a source)
      if (!(Number(args.optionMarkPrice) > 0)) {
        return fail(422, 'premium_reference_unavailable');
      }
      current = Number(args.optionMarkPrice);
    } else if (source === 'premium_last') {
      /**
       * Option last price (Discussion #294): take **the option contract's
       * own** latest trade price as the reference, same source as engine's
       * `premium_last` branch (`Ticker.lastTradePrice`).
       *
       * Three things that can't be fudged:
       * 1. **Don't read `ticker.last`** — in Deribit's adapter that slot is
       *    `last_price ?? mark_price`; setting direction with it means using
       *    mark price to set the direction of an order judged by trade
       *    price, and the trigger direction may be reversed on the spot
       *    (`risesTo` ↔ `fallsTo`).
       * 2. **No fallback to mark price**; if missing, fail-fast 422. The
       *    reference price only sets direction, and guessing wrong costs an
       *    order that never triggers (or triggers the moment it's placed),
       *    far worse than having the user retry once.
       * 3. **A separate** reject code: `premium_reference_unavailable` says
       *    "mark price unavailable", while here it's "this contract has never
       *    traded" — the frontend's advice differs (switching to option mark
       *    price lets it go through; not "try again later").
       */
      const t = await cached(`tkr:${exchange}${tag}:${req.symbol}`, 3_000, () =>
        getPublicClient(exchange, { simulated: account.simulated }).getTicker({
          exchange,
          marketType: 'option',
          symbol: req.symbol,
        }),
      );
      if (!(Number(t.lastTradePrice) > 0)) {
        return fail(422, 'premium_last_reference_unavailable');
      }
      current = Number(t.lastTradePrice);
    } else if (source === 'index') {
      current = Number(
        await cached(`idx:${exchange}${tag}:${req.underlying}`, 3_000, () =>
          getPublicClient(exchange, {
            simulated: account.simulated,
          }).getIndexPrice(req.underlying),
        ),
      );
    } else {
      const ref = perpRefFor(exchange, req.underlying);
      const t = await cached(`tkr:${exchange}${tag}:${ref.symbol}`, 3_000, () =>
        getPublicClient(exchange, { simulated: account.simulated }).getTicker(
          ref,
        ),
      );
      // The last source takes the latest trade price (may be missing;
      // fail-fast if so)
      current = Number(t.last);
    }
  } catch (e) {
    return fail(
      502,
      e instanceof NormalizedError ? e.message : 'exchange upstream error',
    );
  }
  if (!(current > 0)) return fail(502, 'exchange upstream error');

  // No basis: none of the four request-level sources maps to
  // `(perp, mark)` (see ENTRY_SOURCE_MAP)
  const trigger: ConditionalTrigger = {
    source: mapped,
    direction: Number(entry.price) >= current ? 'risesTo' : 'fallsTo',
    price: entry.price,
    refPrice: dec(current),
  };
  // Market execution is stored as snapshot-level 'taker_limit' (**deliberately
  // not called market**: a tp/sl leg's market is IOC that must sweep and
  // fill, while entry's market is a GTC at the counterparty price that may
  // rest — opposite semantics)
  const execution =
    entry.execution === 'market'
      ? ('taker_limit' as const)
      : ('limit' as const);
  // TTL is normalized **at creation** (not left for executor to compute at
  // trigger time — the trigger may come days later, by which time the default
  // may have changed, and what the user saw would differ from what executes)
  const ttl = effectiveTtlMinutes(req);
  const order: EntryOrderSnapshot = {
    underlying: req.underlying,
    settle: req.settle,
    expiryTs: req.expiryTs,
    symbol: req.symbol,
    ...(execution === 'taker_limit'
      ? {}
      : { priceOption: req.priceOption ?? 'ask' }),
    ...(req.customPrice !== undefined ? { customPrice: req.customPrice } : {}),
    quantity: req.quantity,
    execution,
    ...(ttl !== undefined && ttl !== null ? { ttlMinutes: ttl } : {}),
    // Freeze the STP choice: it was already in the idempotency digest but at
    // one point not in the snapshot — engine, at the price, couldn't see that
    // the user had chosen "cancel conflicting sell orders before placing",
    // placed the buy as usual, and self-trade prevention cancelled both sides
    ...(req.cancelConflicts === true ? { cancelConflicts: true } : {}),
    ...(args.template
      ? {
          template: {
            id: args.template.id,
            version: args.template.version,
            // Snapshot name/scope too: at trigger time engine writes it as is
            // into the orders.tpsl of the order it places, so later template
            // renames or soft deletes don't affect this order's attribution
            name: args.template.name,
            mode: args.template.mode,
            // The stored rule list (`optionRules`, #1491); the template was
            // already refused upstream if it had none (resolveTemplateRow)
            ...optionStrategyOfTemplateRow(args.template),
          },
        }
      : {}),
  };

  const groupId = randomUUID();
  const base = {
    userId: args.userId,
    exchangeAccountId: account.id,
    exchange,
    marketType: 'option' as const,
    symbol: req.symbol,
    groupId,
    expiresAt: new Date(req.expiryTs),
  };
  let group: ConditionalRow[];
  try {
    group = await db.transaction(async (tx) => {
      const [entryRow] = await tx
        .insert(conditionalOrders)
        .values({
          ...base,
          kind: 'entry' as const,
          status: 'active' as const,
          clientOrderId: generateClientOrderId(),
          spec: { kind: 'entry' as const, trigger, order },
          ...(clientRef ? { clientRef } : {}),
          ...(args.requestDigest ? { requestDigest: args.requestDigest } : {}),
        })
        .returning();
      if (!entryRow) throw new Error('entry_persist_failed');
      const rows = [entryRow];
      if (req.closeAt !== undefined) {
        const [closeRow] = await tx
          .insert(conditionalOrders)
          .values({
            ...base,
            kind: 'timed_close' as const,
            status: 'active' as const,
            clientOrderId: generateClientOrderId(),
            spec: { kind: 'timed_close' as const },
            triggerAt: new Date(req.closeAt),
          })
          .returning();
        if (!closeRow) throw new Error('timed_close_persist_failed');
        rows.push(closeRow);
      }
      return rows;
    });
  } catch (err) {
    // Hitting client_ref or UNIQUE(group_id, kind) = replay; read back the
    // whole group and return the identical ack
    if (isUniqueViolation(err) && clientRef) {
      const replay = await replayEntryGroup(
        args.userId,
        clientRef,
        account.simulated,
        args.requestDigest,
      );
      if (replay) return replay;
    }
    console.error(
      `[ALERT][conditional] entry create FAILED user=${args.userId} symbol=${req.symbol}: ${errMsg(err)}`,
    );
    return fail(500, 'internal_error');
  }

  console.log(
    `[audit] entry conditional created user=${args.userId} exchange=${exchange} symbol=${req.symbol} trigger=${trigger.direction}@${trigger.price}(${source}) execution=${execution} qty=${req.quantity} closeAt=${req.closeAt ? new Date(req.closeAt).toISOString() : '-'} simulated=${account.simulated}`,
  );
  return scheduledResultFrom(group, account.simulated);
}

/**
 * Idempotent replay **pre-check** entry (plan order version): same
 * definition as lib/option-order's `replayIfAlreadyPlaced` — the replay check
 * must run before any precondition that can fail for external reasons
 * (market circuit breaker, on-chain validation, premium reference price),
 * otherwise a legitimate retry with the same key gets a "definite failure"
 * while the first plan order was actually created; the caller then retries
 * with a new key = two positions opened at the price, and nobody can tell
 * it's a duplicate until fills.
 *
 * Returns undefined when no idempotency key is set or nothing matches, and
 * the caller proceeds as usual (a truly concurrent first submission is
 * backstopped by the client_ref unique constraint).
 */
export async function replayEntryConditional(args: {
  userId: string;
  idempotencyKey: string | undefined;
  simulated: boolean;
  requestDigest?: string;
}): Promise<
  { ok: true; scheduled: ProOrderScheduledResult } | Fail | undefined
> {
  if (!args.idempotencyKey) return undefined;
  return replayEntryGroup(
    args.userId,
    derivedClientRef(args.userId, args.idempotencyKey),
    args.simulated,
    args.requestDigest,
  );
}

/**
 * Idempotent replay: read back the whole group by client_ref (entry + the
 * timed_close with the same groupId).
 * Digest mismatch = the same key with different request content → 409 (not a
 * silent return of the old ack).
 * Returns undefined on no match (the caller proceeds with normal creation).
 */
async function replayEntryGroup(
  userId: string,
  clientRef: string,
  simulated: boolean,
  requestDigest?: string,
): Promise<
  { ok: true; scheduled: ProOrderScheduledResult } | Fail | undefined
> {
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
    console.warn(
      `[conditional] idempotency conflict user=${userId} clientRef=${clientRef} id=${existing.id}`,
    );
    return fail(409, 'idempotency_conflict');
  }
  const group = existing.groupId
    ? await db.query.conditionalOrders.findMany({
        where: and(
          eq(conditionalOrders.groupId, existing.groupId),
          eq(conditionalOrders.userId, userId),
        ),
      })
    : [existing];
  console.log(
    `[audit] entry conditional idempotent replay user=${userId} clientRef=${clientRef} id=${existing.id}`,
  );
  return scheduledResultFrom(group, simulated);
}

// ---------- Panel reads / cancel ----------

const VISIBLE_STATUSES = ['pending', 'active', 'triggered'] as const;

/**
 * Audit E12: list pagination default and cap (without params the behavior
 * matches pre-pagination)
 */
export const CONDITIONAL_LIST_DEFAULT_LIMIT = 100;
export const CONDITIONAL_LIST_MAX_LIMIT = 200;

/**
 * Audit E12: cursor = `${createdAt ms}:${id}` (same order as orderBy
 * createdAt desc, id desc), so multiple rows created in the same millisecond
 * aren't skipped when paging. Parse failures are treated as "no cursor".
 */
export function parseConditionalCursor(
  cursor: string | undefined,
): { createdAt: Date; id: string } | undefined {
  if (!cursor) return undefined;
  const at = cursor.indexOf(':');
  if (at <= 0) return undefined;
  const ms = Number(cursor.slice(0, at));
  const id = cursor.slice(at + 1);
  if (!Number.isFinite(ms) || !id) return undefined;
  return { createdAt: new Date(ms), id };
}

/**
 * Environment of each row's account (id → simulated). Environment is **a row
 * attribute**: the panel's tabs share one header, and with mixed bindings
 * (one exchange demo, one live) a single badge for the whole table can't
 * express "this one is demo, that one is live". Conditional orders have no
 * frozen column, so take the owning account's current environment — a
 * cross-environment rebind clears local in-flight data (see the rebind
 * guard), so stale rows from before an environment flip don't stay in these
 * lists.
 */
export type AccountEnvMap = ReadonlyMap<string, boolean>;

const EMPTY_ENV: AccountEnvMap = new Map();

async function loadAccountEnv(userId: string): Promise<AccountEnvMap> {
  const rows = await db.query.exchangeAccounts.findMany({
    where: eq(exchangeAccounts.userId, userId),
    columns: { id: true, simulated: true },
  });
  return new Map(rows.map((a) => [a.id, a.simulated]));
}

/**
 * The two segments one panel poll needs: managed conditional orders + the
 * few recently terminated rows.
 *
 * Combined into one function to **share that one account environment
 * query**: both segments must judge demo/live per account when hydrating,
 * and querying separately would fire two identical SELECTs at the same table
 * within one 10s poll. The two segments still run in parallel.
 */
export async function listPanelConditionals(
  userId: string,
  opts: {
    limit?: number;
    cursor?: string;
    marketType?: MarketType;
    symbol?: string;
    /**
     * Whether to include the second segment (recently terminated). Without it
     * this equals calling listConditionalOrders directly
     */
    includeTerminated?: boolean;
  },
): Promise<{
  items: ConditionalOrderView[];
  nextCursor?: string;
  terminated: ConditionalOrderView[];
}> {
  const env = await loadAccountEnv(userId);
  const [live, terminated] = await Promise.all([
    listConditionalOrders(userId, { ...opts, env }),
    opts.includeTerminated
      ? listRecentTerminatedConditionals(userId, { ...opts, env })
      : Promise.resolve([]),
  ]);
  return { ...live, terminated };
}

/**
 * What a tp/sl leg protects (#1492, conditionalOrderView.scope): an owning
 * order — claimed (`sourceOrderId`) or a plan order not triggered yet
 * (`planRequestId`) — makes it order-scoped; with neither it protects the
 * position as a whole. Exported for tests only.
 */
export function conditionalScopeOf(row: {
  sourceOrderId: string | null;
  planRequestId: string | null;
}): 'order' | 'position' {
  return row.sourceOrderId || row.planRequestId ? 'order' : 'position';
}

/**
 * Conditional order row → panel view (environment badge, plan order ledger
 * summary, spec expansion).
 *
 * A separate function because **managed and terminated rows use the same
 * rendering**: the panel keeps freshly terminated rows in the plan order
 * column and the order history column collects them, and the rows both get
 * must be shaped verbatim like managed rows — missing `simulated` or
 * `trigger` would force the same table to grow another branch for
 * "terminated rows".
 */
/**
 * Does the view of this row need its source order's filled qty
 * (`sourceFilledQty`)? A ratio leg attached with an order and without its own
 * `baseQty` closes `ratioPct`% of that fill (the executor's base, and the
 * base `optionCurrentOf` / the perp editor CAS against), so the fill is the
 * only way to show it in coins.
 *
 * The panel only gets the ratio, while the protection set editors and the
 * chart × (#1045) need a real quantity when seeding: seeding by "the whole
 * position" re-tiered a 50% TP into a full close after submit.
 *
 * Both market types (#1540): this used to be perp-only, so an option leg
 * attached at entry reached the option protection-set editor with no
 * readable size and was held read-only (`qty_unknown`). Since #1530 routes
 * that row's amend / cancel into the editor, the user then had no way to
 * change or cancel it, and legs added next to it stacked on top (TP total
 * 150%, two backstops) instead of adopting it.
 */
export function needsSourceFilledQty(
  r: Pick<ConditionalRow, 'spec' | 'sourceOrderId'>,
): boolean {
  return (
    (r.spec.kind === 'tp' || r.spec.kind === 'sl') &&
    r.spec.baseQty === undefined &&
    Boolean(r.sourceOrderId)
  );
}

/**
 * What the live tp/sl legs of a page already closed, per leg and per group
 * (#1679) — the deductions the engine executor applies before sizing a close
 * (close-sizing.ts): a ratio-100 whole leg closes `base × ratio − group
 * closed`, a staged leg `base × ratio − own closed`, capped at `base − group
 * closed` (capToGroupRemaining, #695). Without them the panel printed a
 * staged group's SL at the frozen base after TP1 filled (0.02 on a 0.01
 * position), and the protection-set editor seeded that size.
 *
 * Same closed-qty criterion as the executor (`closedSoFarForLegs`), summed
 * over **every** tp/sl leg of the group, terminal ones included — the TP
 * that filled is done and no longer on the page. Only live legs are asked
 * for: history rows don't size anything. Two batched reads per page.
 * Entries are written only when > 0 (absent = nothing closed).
 */
async function liveLegClosedQty(page: readonly ConditionalRow[]): Promise<{
  byLeg: Map<string, string>;
  byGroup: Map<string, string>;
}> {
  const byLeg = new Map<string, string>();
  const byGroup = new Map<string, string>();
  const live = page.filter(
    (r) =>
      (r.kind === 'tp' || r.kind === 'sl') &&
      (r.status === 'pending' ||
        r.status === 'active' ||
        r.status === 'triggered'),
  );
  if (!live.length) return { byLeg, byGroup };
  const groupIds = [
    ...new Set(live.map((r) => r.groupId).filter((g): g is string => !!g)),
  ];
  const groupOf = new Map<string, string>();
  if (groupIds.length) {
    const siblings = await db
      .select({ id: conditionalOrders.id, groupId: conditionalOrders.groupId })
      .from(conditionalOrders)
      .where(
        and(
          inArray(conditionalOrders.groupId, groupIds),
          inArray(conditionalOrders.kind, ['tp', 'sl']),
        ),
      );
    for (const s of siblings) if (s.groupId) groupOf.set(s.id, s.groupId);
  }
  const ids = [...new Set([...live.map((r) => r.id), ...groupOf.keys()])];
  const closed = await closedSoFarForLegs(db, ids);
  const groupSum = new Map<string, number>();
  for (const [id, qty] of closed) {
    if (!(qty > 0)) continue;
    byLeg.set(id, formatDecimal(qty, 12));
    const g = groupOf.get(id);
    if (g) groupSum.set(g, (groupSum.get(g) ?? 0) + qty);
  }
  for (const [g, qty] of groupSum) byGroup.set(g, formatDecimal(qty, 12));
  return { byLeg, byGroup };
}

async function hydrateConditionalViews(
  userId: string,
  page: ConditionalRow[],
  env?: AccountEnvMap,
): Promise<ConditionalOrderView[]> {
  const accountEnv =
    env ?? (page.length === 0 ? EMPTY_ENV : await loadAccountEnv(userId));
  /**
   * Ownership summary of plan order platform legs (plan §7).
   *
   * These legs are pre-built as pending when the plan order is placed, and
   * the source order only appears on trigger claim — in the panel it's a
   * "等待触发" (Awaiting trigger) row, and **what it's waiting for** only the
   * ledger can answer. Without this segment the user sees a protection leg
   * with no explanation, unable to tell which order it's waiting on or
   * whether to cancel it.
   *
   * Query everything in one batch (page size is capped), not per row: this is
   * a paginated list.
   */
  const planIds = [
    ...new Set(
      page.map((r) => r.planRequestId).filter((v): v is string => !!v),
    ),
  ];
  type PlanOrderSummary = NonNullable<ConditionalOrderView['planOrder']>;
  const planById = new Map<string, PlanOrderSummary>();
  if (planIds.length) {
    const ledgers = await db.query.perpPlanOrderRequests.findMany({
      where: inArray(perpPlanOrderRequests.id, planIds),
      columns: { id: true, request: true, result: true },
    });
    for (const l of ledgers) {
      /**
       * Intent snapshot first, ack as fallback: the intent is **written at
       * placeholder time** (since 0023), the ack only exists when `placed`.
       * Direction (triggerDirection) is **only in the intent** — the ack
       * doesn't carry it, which is also the existing definition on the
       * PerpPlanOrder side.
       */
      const intent = l.request as Partial<PlanOrderSummary> | null;
      const result = l.result as Partial<
        Pick<PlanOrderSummary, 'side' | 'triggerPrice'>
      > | null;
      const triggerPrice = intent?.triggerPrice ?? result?.triggerPrice;
      const side = intent?.side ?? result?.side;
      if (!triggerPrice) continue;
      planById.set(l.id, {
        triggerPrice,
        ...(intent?.triggerDirection
          ? { triggerDirection: intent.triggerDirection }
          : {}),
        ...(side ? { side } : {}),
      });
    }
  }

  /**
   * Quantity base for proportional legs attached with an order (see
   * `needsSourceFilledQty`). Queried in one batch.
   */
  const sourceIds = [
    ...new Set(
      page.filter(needsSourceFilledQty).map((r) => r.sourceOrderId as string),
    ),
  ];
  const filledById = new Map<string, string>();
  if (sourceIds.length) {
    const rows = await db
      .select({ id: orders.id, filled: orders.filledQuantity })
      .from(orders)
      .where(inArray(orders.id, sourceIds));
    for (const r of rows) {
      if (Number(r.filled) > 0) filledById.set(r.id, r.filled);
    }
  }

  const closedQty = await liveLegClosedQty(page);

  // Live backstops with no job left (#1539 re-review B; the rule is
  // @hoko/schemas' breakevenBackstopRetired, read through the same api
  // helper the protection sets use). Armed ones answer without a read
  const retiredBackstops = new Set<string>();
  for (const row of page) {
    if (
      isBreakevenBackstop(row.spec) &&
      (row.status === 'pending' || row.status === 'active') &&
      !(await backstopUseful(row))
    ) {
      retiredBackstops.add(row.id);
    }
  }
  // A TP of the leg's position already filled (#1539 re-review B)
  const tpFilled = await tpFilledRows(
    userId,
    page
      .filter(
        (r) =>
          (r.kind === 'tp' || r.kind === 'sl') &&
          (r.status === 'pending' || r.status === 'active'),
      )
      .map((r) => r.id),
  );
  /**
   * The ladder's rungs per group (#2244), read once for the page's live
   * ladder stops: the chart's "next TP moves the stop to X" preview
   */
  const ladderRungs = await ladderRungsByGroup(userId, [
    ...new Set(
      page
        .filter(
          (r) =>
            r.spec.kind === 'sl' &&
            r.spec.breakevenAfterTp &&
            r.spec.breakevenMode === 'ladder' &&
            (r.status === 'pending' || r.status === 'active'),
        )
        .flatMap((r) => (r.groupId ? [r.groupId] : [])),
    ),
  ]);
  const items = page.map((row) => {
    const spec = row.spec;
    const tpsl = spec.kind === 'tp' || spec.kind === 'sl' ? spec : undefined;
    /**
     * The lines come from the shared readers (#1487), which also read
     * legacy-shape rows: a fixed leg's effective line (user price combined
     * with the breakeven floor), a trailing leg's activation price and
     * breakeven floor. The view keeps its pre-#1487 shape (see
     * conditionalOrderView.trigger) so cached web builds read it unchanged.
     */
    const shownPrice = tpsl
      ? tpsl.trailing
        ? legActivationPrice(tpsl)
        : legEffectiveTriggerPrice(tpsl, row.state)
      : undefined;
    const trigger =
      spec.kind === 'entry'
        ? spec.trigger
        : tpsl?.trigger && shownPrice !== undefined
          ? {
              ...tpsl.trigger,
              // Audit E9: a trailing leg shows its activation price here and
              // never the breakeven floor (otherwise the panel conflates two
              // completely different meanings into one price)
              price: shownPrice,
            }
          : undefined;
    // Audit E9: a trailing leg's trigger.price is the **activation price**,
    // not the trigger price — pass the trailing params and runtime extreme to
    // the panel together, so it can honestly distinguish "not activated /
    // activated"
    const trailing =
      spec.kind === 'tp' || spec.kind === 'sl' ? spec.trailing : undefined;
    const trailingExtreme = row.state?.trailingExtreme;
    /**
     * Audit W-L2: output the effective line raised by the breakeven ratchet
     * separately. A fixed leg's trigger.price has already been replaced with
     * the effective price above; give another copy only when it differs from
     * the original trigger (panel labels it "保本线" (break-even floor)); a
     * trailing leg's trigger.price is the activation price and can't be
     * replaced, so the effective line can only go through this field —
     * previously it was dropped entirely, the panel computed the drawdown
     * line from the extreme alone, and the reported stop level was worse than
     * where it would actually trigger.
     */
    const effective = tpsl
      ? tpsl.trailing
        ? legBreakevenFloor(row.state)
        : shownPrice
      : undefined;
    const effectiveOut =
      tpsl &&
      effective &&
      (tpsl.trailing ? true : effective !== tpsl.trigger?.price)
        ? { effectiveTriggerPrice: effective }
        : {};
    /**
     * #1511: a fixed SL's breakeven floor and the user's own price, side by
     * side. `trigger.price` above is the line in effect (floor or user
     * price, whichever exits earlier), so without these the panel can't say
     * "your stop is X, the floor Y is what fires" and the editors can't warn
     * that moving the stop past the floor won't take effect. The backstop
     * (#1488) has no user price and isn't edited, so it gets neither.
     */
    const floor =
      tpsl && tpsl.kind === 'sl' && !tpsl.trailing && !tpsl.role
        ? legBreakevenFloor(row.state)
        : undefined;
    const floorOut =
      floor !== undefined && Number(floor) > 0
        ? {
            breakevenFloorPrice: floor,
            ...(tpsl?.trigger?.price
              ? { userTriggerPrice: tpsl.trigger.price }
              : {}),
          }
        : {};
    return {
      id: row.id,
      exchange: row.exchange,
      accountId: row.exchangeAccountId,
      simulated: accountEnv.get(row.exchangeAccountId) ?? false,
      symbol: row.symbol,
      marketType: row.marketType,
      // The group stored by one placement: the panel uses it to merge the
      // legs one template produced into one row. Not an order id (rebind /
      // reshape / position legs use other ids); see conditionalOrderView.groupId
      ...(row.groupId ? { groupId: row.groupId } : {}),
      // Which order the leg protects, and whether it protects an order or
      // the whole position (#1492): readers match legs to orders by this,
      // never by groupId
      ...(row.sourceOrderId ? { sourceOrderId: row.sourceOrderId } : {}),
      ...(tpsl ? { scope: conditionalScopeOf(row) } : {}),
      kind: row.kind,
      status: row.status,
      ...(trigger ? { trigger } : {}),
      ...(row.triggerAt ? { triggerAt: row.triggerAt.getTime() } : {}),
      // What price to place at after triggering: the panel's "委托价格" (Order
      // price) column prints market/limit from this (see the schema comment)
      ...(spec.kind === 'tp' || spec.kind === 'sl'
        ? { execution: spec.execution }
        : {}),
      ...(spec.kind === 'sl' && spec.breakevenAfterTp
        ? { breakevenAfterTp: true }
        : {}),
      // The ladder (#2232): the editors seed its switch from this, and the
      // panel says which rung the stop was last moved for
      ...(spec.kind === 'sl' &&
      spec.breakevenAfterTp &&
      spec.breakevenMode === 'ladder'
        ? {
            breakevenMode: 'ladder' as const,
            ...(row.state?.ladderRungApplied
              ? { ladderRungApplied: row.state.ladderRungApplied }
              : {}),
            ...(row.groupId && ladderRungs.has(row.groupId)
              ? { ladderRungs: ladderRungs.get(row.groupId) }
              : {}),
            ladderAnchorPrice: spec.anchorPremium,
          }
        : {}),
      // Breakeven backstop (#1488): additive, so web can tell it from a user
      // stop; dormant ones carry no `trigger` above (no line yet)
      ...(spec.kind === 'sl' && spec.role ? { role: spec.role } : {}),
      ...(tpFilled.has(row.id) ? { breakevenTpFilled: true as const } : {}),
      ...(retiredBackstops.has(row.id)
        ? { backstopRetired: true as const }
        : {}),
      quantity:
        spec.kind === 'entry'
          ? spec.order.quantity
          : spec.kind === 'timed_close'
            ? undefined
            : spec.ratioPct,
      // The amend dialog (#1454) seeds the price row from this; see the
      // schema comment for why it isn't folded into `execution`
      ...(spec.kind === 'entry'
        ? {
            entryOrder: {
              ...(spec.order.priceOption
                ? { priceOption: spec.order.priceOption }
                : {}),
              ...(spec.order.customPrice
                ? { customPrice: spec.order.customPrice }
                : {}),
              ...(spec.order.execution
                ? { execution: spec.order.execution }
                : {}),
            },
          }
        : {}),
      ...(row.expiresAt ? { expiresAt: row.expiresAt.getTime() } : {}),
      createdAt: row.createdAt.getTime(),
      revision: row.revision,
      ...(row.amendedAt ? { amendedAt: row.amendedAt.getTime() } : {}),
      ...(row.error ? { error: row.error } : {}),
      ...(trailing ? { trailing } : {}),
      ...(trailing && row.state?.trailingActivated && trailingExtreme
        ? { trailingExtreme }
        : {}),
      ...effectiveOut,
      ...floorOut,
      // Quantity base for perp legs: when present, the real protected qty =
      // baseQty × ratioPct% (standalone trailing orders always have
      // ratioPct=100, with the real qty here); the panel shows quantity from
      // it rather than a constant 100%
      ...((spec.kind === 'tp' || spec.kind === 'sl') && spec.baseQty
        ? { baseQty: spec.baseQty }
        : {}),
      // Legs attached with an order without baseQty: the base is the source
      // order's filled qty (see filledById above)
      ...(row.sourceOrderId && filledById.has(row.sourceOrderId)
        ? { sourceFilledQty: filledById.get(row.sourceOrderId) }
        : {}),
      // What this leg / its group already closed (#1679, see
      // liveLegClosedQty)
      ...(closedQty.byLeg.has(row.id)
        ? { closedQty: closedQty.byLeg.get(row.id) }
        : {}),
      ...(row.groupId && closedQty.byGroup.has(row.groupId)
        ? { groupClosedQty: closedQty.byGroup.get(row.groupId) }
        : {}),
      // Side of the position a perp leg protects: the panel's "方向" (Side)
      // column writes close long/close short (see the schema comment)
      ...((spec.kind === 'tp' || spec.kind === 'sl') && spec.positionSide
        ? { positionSide: spec.positionSide }
        : {}),
      // Plan order platform legs: ownership key + the order it's waiting for
      // (the panel's "等待触发" (Awaiting trigger) row)
      ...(row.planRequestId ? { planRequestId: row.planRequestId } : {}),
      ...(row.planRequestId && planById.has(row.planRequestId)
        ? { planOrder: planById.get(row.planRequestId) }
        : {}),
    };
  });
  return items;
}

/**
 * Panel rows: managed conditional orders (including TP/SL legs awaiting
 * activation; the user must be able to see whether protection is in place)
 */
export async function listConditionalOrders(
  userId: string,
  opts?: {
    limit?: number;
    cursor?: string;
    /**
     * Only a given product / contract. The cross-product "委托" (Orders) tab
     * filters by product, and the conditional order table already has a
     * `market_type` column — filter in SQL rather than querying and filtering
     * in memory: this is a paginated list, and post-filtering would produce an
     * empty page that still has a next page.
     */
    marketType?: MarketType;
    symbol?: string;
    /**
     * Account environments prefetched by the caller (see
     * listPanelConditionals); queried here if not given
     */
    env?: AccountEnvMap;
  },
): Promise<{ items: ConditionalOrderView[]; nextCursor?: string }> {
  const limit = Math.min(
    Math.max(Math.trunc(opts?.limit ?? CONDITIONAL_LIST_DEFAULT_LIMIT), 1),
    CONDITIONAL_LIST_MAX_LIMIT,
  );
  const after = parseConditionalCursor(opts?.cursor);
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.userId, userId),
      inArray(conditionalOrders.status, [...VISIBLE_STATUSES]),
      ...(opts?.marketType
        ? [eq(conditionalOrders.marketType, opts.marketType)]
        : []),
      ...(opts?.symbol ? [eq(conditionalOrders.symbol, opts.symbol)] : []),
      // Cursor: strictly earlier than the last row of the previous page (same
      // millisecond continues by id descending)
      ...(after
        ? [
            or(
              lt(conditionalOrders.createdAt, after.createdAt),
              and(
                eq(conditionalOrders.createdAt, after.createdAt),
                lt(conditionalOrders.id, after.id),
              ),
            ),
          ]
        : []),
    ),
    orderBy: (t, { desc }) => [desc(t.createdAt), desc(t.id)],
    // One extra row to tell whether there's a next page
    limit: limit + 1,
  });
  const page = rows.slice(0, limit);
  const items = await hydrateConditionalViews(userId, page, opts?.env);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last
      ? `${last.createdAt.getTime()}:${last.id}`
      : undefined;
  return { items, ...(nextCursor ? { nextCursor } : {}) };
}

/**
 * **Terminated rows**: conditional orders the user placed that never managed
 * to send a single order.
 *
 * The definition has two parts, neither drawn arbitrarily:
 * - `failed` / `expired` take all kinds — protection leg or plan order, "an
 *   order that should have gone out didn't" is always something the user
 *   needs to know;
 * - `canceled` takes only entry / timed_close. The vast majority of tp/sl
 *   legs' canceled are routine close-outs along with the position or source
 *   order (position closed, order cancelled, account unbound); every trade
 *   produces a few, and putting them into history would only drown the real
 *   terminated rows; whereas a plan order's canceled is the one the user
 *   cancelled themselves, synonymous with "已撤销的委托" (Cancelled order).
 *
 * `done` is never collected: the order it placed is itself in order history,
 * and collecting it would print the same thing twice.
 */
const TERMINATED_STATUSES = ['failed', 'expired'] as const;
const CANCELABLE_ARCHIVE_KINDS = ['entry', 'timed_close'] as const;

function terminatedFilter() {
  return or(
    inArray(conditionalOrders.status, [...TERMINATED_STATUSES]),
    and(
      eq(conditionalOrders.status, 'canceled'),
      inArray(conditionalOrders.kind, [...CANCELABLE_ARCHIVE_KINDS]),
    ),
  );
}

/**
 * Retention window for **freshly terminated** rows in the "当前委托" (Open
 * orders) column.
 *
 * Terminated rows vanish from the managed list without a trace
 * (`VISIBLE_STATUSES` excludes terminal states); when the user's plan order
 * gets rejected by the exchange at the trigger price, looking back at the
 * panel shows only blankness — not even confirmation that "it once existed".
 * Keep it for a day, so next time the user opens the panel they can still
 * see **in the column where they placed it** how it ended; for anything older,
 * check the order history column.
 *
 * The window goes by `updated_at` (the close-out moment) rather than
 * `created_at`: for a plan order that rested three days before failing, the
 * user cares that "it just went away", not "it was placed three days ago".
 */
export const TERMINATED_VISIBLE_MS = 24 * 60 * 60_000;
/**
 * Row cap for this segment (just the tail of "the last day", unpaginated;
 * cut at the cap, no truncated returned)
 */
const TERMINATED_VISIBLE_CAP = 50;

/**
 * Recently terminated conditional orders (the tail of each "当前委托" (Open
 * orders) column in the panel).
 *
 * No pagination, no cursor: it's a bounded little tail (rows terminated
 * within a day); if there are really enough to truncate, something else went
 * wrong, and the order history column covers it.
 */
export async function listRecentTerminatedConditionals(
  userId: string,
  opts?: { marketType?: MarketType; symbol?: string; env?: AccountEnvMap },
): Promise<ConditionalOrderView[]> {
  const since = new Date(Date.now() - TERMINATED_VISIBLE_MS);
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.userId, userId),
      terminatedFilter(),
      gte(conditionalOrders.updatedAt, since),
      ...(opts?.marketType
        ? [eq(conditionalOrders.marketType, opts.marketType)]
        : []),
      ...(opts?.symbol ? [eq(conditionalOrders.symbol, opts.symbol)] : []),
    ),
    orderBy: (t, { desc }) => [desc(t.updatedAt), desc(t.id)],
    limit: TERMINATED_VISIBLE_CAP,
  });
  return hydrateConditionalViews(userId, rows, opts?.env);
}

/**
 * Terminated conditional orders collected in the order history column
 * (**merged with `orders` into one paginated stream**; the merge happens in
 * activity.listActivityOrderHistory).
 *
 * ## Why the sort key uses date_trunc
 *
 * The merge requires both tables to use **the same** sort key, and the
 * cursor's timestamp has only milliseconds (see the "precision contract" in
 * keyset.ts). `orders.created_at` is timestamptz(3), aligned by nature, but
 * `conditional_orders.created_at` has default precision (microseconds) — two
 * rows in the same millisecond order differently by microseconds than by
 * milliseconds + id, and a cursor landing between them skips whole rows.
 * So here both ORDER BY and the predicate use the millisecond-truncated
 * value, matching the cursor definition exactly.
 *
 * The predicate is written in range form (`< c`, or id smaller within
 * `[c, c+1ms)`) rather than `date_trunc(...) = c`: the former can use the
 * index on created_at, the latter computes per row.
 */
export async function listTerminatedConditionalsPage(
  userId: string,
  opts: {
    limit: number;
    cursor?: { ts: Date | null; id: string } | undefined;
    marketType?: MarketType | undefined;
    symbol?: string | undefined;
    /** The agent API's exchange filter (#2183) */
    exchange?: ExchangeId | undefined;
  } & TimeRange,
): Promise<{ items: ConditionalOrderView[]; hasMore: boolean }> {
  const msKey = sql`date_trunc('milliseconds', ${conditionalOrders.createdAt})`;
  const cursorTs = opts.cursor?.ts;
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.userId, userId),
      terminatedFilter(),
      ...(opts.marketType
        ? [eq(conditionalOrders.marketType, opts.marketType)]
        : []),
      ...(opts.symbol ? [eq(conditionalOrders.symbol, opts.symbol)] : []),
      ...(opts.exchange ? [eq(conditionalOrders.exchange, opts.exchange)] : []),
      // On the raw column, not the ms-truncated sort key: the bounds are
      // whole ms, and a row inside [c, c+1ms) is on the same side of `c`
      // either way
      ...timeRange(conditionalOrders.createdAt, opts),
      ...(opts.cursor && cursorTs
        ? [
            or(
              lt(conditionalOrders.createdAt, cursorTs),
              and(
                gte(conditionalOrders.createdAt, cursorTs),
                lt(
                  conditionalOrders.createdAt,
                  new Date(cursorTs.getTime() + 1),
                ),
                lt(conditionalOrders.id, opts.cursor.id),
              ),
            ),
          ]
        : []),
    ),
    orderBy: () => [sql`${msKey} desc`, sql`${conditionalOrders.id} desc`],
    // One extra row to tell whether there's a next page (same as
    // listOrdersPage)
    limit: opts.limit + 1,
  });
  const page = rows.slice(0, opts.limit);
  return {
    items: await hydrateConditionalViews(userId, page),
    hasMore: rows.length > opts.limit,
  };
}

/**
 * Is this row a **position-level option TP / SL leg** (#1492): an option
 * tp/sl leg with neither an owning order nor a plan request, i.e. one of
 * the legs `PUT /options/positions/protection` owns (adopted legacy legs
 * included — adoption clears both columns). Perp position-level legs are
 * deliberately not matched: their per-leg paths are unchanged.
 */
export function isOptionPositionLeg(row: {
  marketType: string;
  kind: string;
  sourceOrderId: string | null;
  planRequestId: string | null;
}): boolean {
  return (
    row.marketType === 'option' &&
    (row.kind === 'tp' || row.kind === 'sl') &&
    conditionalScopeOf(row) === 'position'
  );
}

/**
 * Does the local snapshot hold a **long** option position on this
 * (account, contract)? The option protection set is a buyer's and needs a
 * live long position (it answers `position_gone` otherwise), so this asks
 * "could the user edit these legs through the set right now".
 */
export async function optionLongPositionHeld(
  exchangeAccountId: string,
  symbol: string,
): Promise<boolean> {
  const snap = await db.query.optionPositions.findFirst({
    where: and(
      eq(schema.optionPositions.exchangeAccountId, exchangeAccountId),
      eq(schema.optionPositions.symbol, symbol),
      eq(schema.optionPositions.side, 'long'),
    ),
    columns: { data: true },
  });
  return Number(snap?.data?.quantity ?? 0) > 0;
}

/**
 * Cancel a conditional order (pending/active cancellable; triggered means the
 * order placement is already in flight, not cancellable).
 * Concurrent triggering by engine is backstopped by conditional status
 * updates: engine setting triggered and this setting canceled are both
 * CAS-style (effective only when status is in the set); first come, first
 * served.
 *
 * `refusePositionSet` (#1492 phase 6; only the user-facing per-leg route
 * passes it): a position-level option leg belongs to a protection set while
 * its long position lives, and cancelling one leg on its own leaves the set
 * in a shape the set endpoint would refuse — the sharp case is cancelling
 * the only stop while breakeven is on, which leaves the breakeven backstop
 * armed with no stop beside it (only a set submit reaps orphaned
 * backstops). Such a leg answers 409 `position_protection_active`; the
 * set's `remove` is the way. With the long position gone the set endpoint
 * refuses (`position_gone`), so the per-leg cancel is the only way left and
 * stays open: engine keeps option legs monitoring through `no_position`,
 * and a later buy of the same contract would inherit them. Internal callers
 * (the protection set's own removals, smoke cleanups) don't pass the flag.
 */
export async function cancelConditionalOrder(
  userId: string,
  id: string,
  opts?: { refusePositionSet?: boolean },
): Promise<
  | { ok: true; canceledSiblings?: number }
  | { ok: false; status: 409; error: 'position_protection_active' }
  | { ok: false; status: 422; error: string }
> {
  let guarded = false;
  if (opts?.refusePositionSet) {
    const row = await db.query.conditionalOrders.findFirst({
      where: and(
        eq(conditionalOrders.id, id),
        eq(conditionalOrders.userId, userId),
      ),
      columns: {
        marketType: true,
        kind: true,
        exchangeAccountId: true,
        symbol: true,
      },
    });
    // Judged on market type and kind only, not on the scope read here: a
    // leg read as order-scoped can be adopted into the set before the UPDATE
    // below, so the scope half of the test sits in its WHERE
    guarded =
      row?.marketType === 'option' &&
      (row.kind === 'tp' || row.kind === 'sl') &&
      (await optionLongPositionHeld(row.exchangeAccountId, row.symbol));
  }
  const [updated] = await db
    .update(conditionalOrders)
    .set({
      status: 'canceled',
      // Every row change carries revision +1 (same convention as engine's
      // casUpdate): if engine is advancing this leg, its CAS misses and
      // rereads rather than overwriting canceled
      revision: sql`${conditionalOrders.revision} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(conditionalOrders.id, id),
        eq(conditionalOrders.userId, userId),
        inArray(conditionalOrders.status, [...AMENDABLE_STATUSES]),
        // Position-scoped = neither owner column (conditionalScopeOf), held
        // at the instant of the write
        ...(guarded
          ? [
              or(
                sql`${conditionalOrders.sourceOrderId} is not null`,
                sql`${conditionalOrders.planRequestId} is not null`,
              ),
            ]
          : []),
      ),
    )
    .returning({
      id: conditionalOrders.id,
      kind: conditionalOrders.kind,
      groupId: conditionalOrders.groupId,
    });
  if (!updated) {
    if (guarded) {
      const fresh = await db.query.conditionalOrders.findFirst({
        where: and(
          eq(conditionalOrders.id, id),
          eq(conditionalOrders.userId, userId),
        ),
        columns: {
          marketType: true,
          kind: true,
          status: true,
          sourceOrderId: true,
          planRequestId: true,
        },
      });
      if (
        fresh &&
        (AMENDABLE_STATUSES as readonly string[]).includes(fresh.status) &&
        isOptionPositionLeg(fresh)
      ) {
        return { ok: false, status: 409, error: 'position_protection_active' };
      }
    }
    // A breakeven backstop the system already cancelled answers as done
    // (#1539 re-review C): the order tab cancels a group leg by leg, and
    // cancelling its stop first reconciles the backstop away — "撤销失败"
    // (cancel failed) for the leg the user wanted gone would be false
    const gone = await db.query.conditionalOrders.findFirst({
      where: and(
        eq(conditionalOrders.id, id),
        eq(conditionalOrders.userId, userId),
      ),
      columns: { status: true, spec: true },
    });
    if (gone?.status === 'canceled' && isBreakevenBackstop(gone.spec)) {
      return { ok: true };
    }
    return { ok: false, status: 422, error: 'not_cancelable' };
  }
  console.log(
    `[audit] conditional canceled user=${userId} id=${id} kind=${updated.kind}`,
  );
  const canceledSiblings = await cancelOrphanTimedClose(userId, updated);
  return canceledSiblings ? { ok: true, canceledSiblings } : { ok: true };
}

/**
 * Audit T4: when cancelling an entry trigger order, also cancel the
 * same-group timed close that **has nothing to close**.
 *
 * `entryTrigger + closeAt` creates two rows in one request (entry +
 * timed_close). After the entry is cancelled the timed_close stays, leaving
 * an orphan leg on the panel that lives until closeAt before closing itself
 * out via `entry_never_fired` — it never had a position to close, the wait
 * means nothing to the user, and it just makes "I definitely cancelled it"
 * disagree with the panel.
 *
 * The criterion is **sourceOrderId is empty** (the entry never actually sent
 * an order), not "the entry was cancelled": when the entry triggered and sent
 * an order that was later cancelled, the timed close should stay (a position
 * may already have been built). This function is only reached when the entry
 * itself is cancelled from pending/active, in which case sourceOrderId is
 * necessarily empty — the extra predicate puts "can't cancel" into the query
 * rather than relying on call-site timing.
 */
async function cancelOrphanTimedClose(
  userId: string,
  entry: { id: string; kind: string; groupId: string | null },
): Promise<number> {
  if (entry.kind !== 'entry' || !entry.groupId) return 0;
  const rows = await db
    .update(conditionalOrders)
    .set({
      status: 'canceled',
      // Same as engine's casUpdate convention: every row change carries
      // revision +1
      revision: sql`${conditionalOrders.revision} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(conditionalOrders.userId, userId),
        eq(conditionalOrders.groupId, entry.groupId),
        eq(conditionalOrders.kind, 'timed_close'),
        isNull(conditionalOrders.sourceOrderId),
        inArray(conditionalOrders.status, [...AMENDABLE_STATUSES]),
      ),
    )
    .returning({ id: conditionalOrders.id })
    .catch((e: unknown) => {
      // A failed collateral cancel doesn't flip the main action's result: the
      // entry is already cancelled, and at worst this leg lingers until
      // closeAt and closes itself out (`entry_never_fired`), same as before
      // this change
      console.warn(
        `[audit] orphan timed_close cancel failed user=${userId} group=${entry.groupId}: ${e instanceof Error ? e.message : e}`,
      );
      return [] as { id: string }[];
    });
  if (rows.length) {
    console.log(
      `[audit] orphan timed_close canceled user=${userId} entry=${entry.id} group=${entry.groupId} n=${rows.length}`,
    );
  }
  return rows.length;
}
