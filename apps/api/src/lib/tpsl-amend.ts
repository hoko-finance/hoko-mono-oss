import { schema } from '@hoko/db';
import { getAdapter } from '@hoko/exchange-adapters';
import type {
  ConditionalAmendRequest,
  ConditionalSpec,
  ExchangeId,
  InstrumentRef,
  OptionRefSource,
  OrderTpslAmendment,
  OrderTpslSnapshot,
  StoredOptionStrategy,
  StoredOptionStrategyRead,
  TpslCancelResult,
  TpslRulesUpsert,
  TpslSkippedStage,
} from '@hoko/schemas';
import {
  isRetiredSingleLegStrategy,
  optionStrategyLegSources,
  optionStrategyOfTemplateRow,
  slBeyondLiquidation,
  warnRetiredStrategy,
} from '@hoko/schemas';
import {
  applyLegAmend,
  classifyAmendMiss,
  hasExchangeAttachedLegs,
  hasInFlightChildOrders,
  hasTriggeringLegs,
  isProtectable,
  LIVE_LEG_STATUSES,
  optionExpiryTsFromSymbol,
  planLegAmend,
  protectableOrderSql,
} from '@hoko/tpsl-domain';
import { and, eq, gt, inArray, isNull, ne, type SQL, sql } from 'drizzle-orm';
import {
  type CreateDeferredArgs,
  fetchRefPrices,
  insertTpslLegs,
  isOptionPositionLeg,
  planTpslLegs,
  refPriceOfSource,
  tpslPlanFailureCode,
  underlyingOf,
} from './conditional-orders';
import { db } from './db';
import { pendingLegAnchor } from './inflight-legs';
import {
  closeLockKey,
  type LockRenew,
  LockUnavailableError,
  lockRenewer,
  tpslOrderLockKey,
  withRequiredLock,
} from './lock';
import { cached, getPublicClient, optionChainCacheKey } from './market';
import { setAckUnknownProtectionHook } from './option-activity';
import {
  isOptionTradeExchange,
  MIN_LOTS,
  type OptionTradeExchange,
  optionAdapterConfig,
  resolveOptionAccount,
  validateOptionBaseQty,
} from './option-order';
import { snapshotLiquidationPrice } from './perp-position-tpsl';
import { customStrategyOf } from './tpsl-strategy-write';

const { conditionalOrders, exchangeAccounts, orders, tpslTemplates } = schema;

/**
 * The **route orchestration layer** of the TP/SL loop (auth, input mapping,
 * locks, error codes). Domain logic such as planning and transaction bodies
 * lives in `@hoko/tpsl-domain` — the propagation worker in `apps/engine` uses
 * the same code, and engine **can't import apps/api** (sharing only goes
 * through packages).
 *
 * ## Two preconditions running through the whole file (implemented once in
 * `@hoko/tpsl-domain`, shared with the panel and the propagation worker)
 * 1. `hasInFlightChildOrders(localOrderId)`: **any generation** of child
 *    order placed by any leg of this order is still in flight. A hit =
 *    protection has already fired — re-attach treats it as already set,
 *    protection ratio counts it as covered. The check is keyed on `orders.conditional_order_id`.
 * 2. `hasExchangeAttachedLegs(order)`: non-empty `orders.tpsl.attached` =
 *    protection rests **on the exchange side** and is really in effect (OKX
 *    native attach). This phase has no algo reconciliation and can't get
 *    their exchangeStatus, so re-attach returns **422
 *    `exchange_attached_tpsl`** — not rejecting it → the exchange TP and
 *    engine TP **each close once**.
 *    Protection ratio **counts it as covered**, labelled "exchange side" —
 *    showing it unprotected would push the user to re-attach, directly
 *    triggering item 1 above.
 *
 * ## Locks
 * Any operation that changes the leg set of an (account, symbol) first
 * **holds** `lock:close`, then takes `lock:tpsl-order` (fixed lock order,
 * avoiding deadlock), via the **fail-closed** `withRequiredLock` — re-attach
 * isn't an exit action, so better make the user retry than open a
 * window between closing and building legs. Lock not acquired → 409, Redis
 * unavailable → 503 (**never fail open**).
 */

export type TpslFail = {
  ok: false;
  status: 404 | 409 | 422 | 500 | 502 | 503;
  error: string;
  /**
   * In-flight child orders (given on 409 tpsl_legs_in_flight; the UI must be
   * able to name them)
   */
  inFlight?: TpslCancelResult['inFlight'];
  /** Current revision on conflict (409 revision_conflict) */
  currentRevision?: number;
};

const fail = (
  status: TpslFail['status'],
  error: string,
  extra?: Omit<TpslFail, 'ok' | 'status' | 'error'>,
): TpslFail => ({ ok: false, status, error, ...extra });

const TPSL_LOCK_TTL_MS = 30_000;

type OrderRow = typeof orders.$inferSelect;
type LegRow = typeof conditionalOrders.$inferSelect;

function optionRefOf(row: OrderRow): InstrumentRef {
  return {
    exchange: row.exchange as ExchangeId,
    marketType: 'option',
    symbol: row.symbol,
  };
}

async function loadOrder(
  userId: string,
  localOrderId: string,
): Promise<OrderRow | undefined> {
  return db.query.orders.findFirst({
    where: and(eq(orders.id, localOrderId), eq(orders.userId, userId)),
  });
}

async function loadLegs(localOrderId: string): Promise<LegRow[]> {
  return db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.sourceOrderId, localOrderId),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
    ),
  });
}

/**
 * Managed leg = pending/active (same definition as protection ratio and
 * re-attach eligibility)
 */
const inManagement = (l: LegRow) =>
  l.status === 'pending' || l.status === 'active';

type TemplateRow = typeof tpslTemplates.$inferSelect;

/**
 * The **rule source** for building legs: a template, or custom rules the user
 * entered on the spot.
 *
 * The two are fully isomorphic at the leg-building step — `planTpslLegs`
 * only knows `{takeProfit, stopLoss, breakevenAfterTp}` and doesn't care
 * whether the rules came from a template row or the request body. The
 * difference is **only in attribution**: a template writes the
 * `orders.template_id/template_version` columns and freezes the strategy
 * name; custom nulls both columns and records the current state as
 * `tpsl.currentTemplate='custom'` + the `currentRules` text (identical to the
 * legacy shape after rebinding to custom).
 */
type TpslSource =
  | { template: TemplateRow; rules: StoredOptionStrategy }
  | { template?: undefined; rules: StoredOptionStrategy };

/**
 * The legs a stored strategy has, as `post_attach` deferred entries (read
 * off the stored rule list, #1491)
 */
function postAttachLegs(rules: StoredOptionStrategyRead) {
  const sources = optionStrategyLegSources(rules);
  return (['takeProfit', 'stopLoss'] as const)
    .filter((leg) => sources[leg] !== undefined)
    .map((leg) => ({ leg, reason: 'post_attach' as const }));
}

/**
 * Template id or custom rules → rule source, with the three template checks
 * (exists and not soft-deleted, scope=option, not a novice template) — a
 * template can be soft-deleted between the order and the rebuild.
 *
 * **Custom rules are validated at the schema layer** (`tpslRulesUpsert`'s
 * superRefine: at least one leg, risk/reward ratio needs a single-shot SL,
 * ...): callers hand in a parsed `TpslRulesUpsert`; not repeated here.
 */
async function resolveTpslSource(
  userId: string,
  args: { templateId?: string | undefined; custom?: TpslRulesUpsert },
): Promise<{ ok: true; source: TpslSource } | TpslFail> {
  if (args.templateId) {
    const template = await db.query.tpslTemplates.findFirst({
      where: and(
        eq(tpslTemplates.id, args.templateId),
        eq(tpslTemplates.userId, userId),
      ),
    });
    if (!template || template.deletedAt) return fail(422, 'template_not_found');
    if (template.scope !== 'option') {
      return fail(422, 'template_scope_mismatch');
    }
    if (template.mode === 'novice') return fail(422, 'template_mode_mismatch');
    // Legs but no rule list = the retired single-leg format (#1491 phase
    // ④): it plans as empty, so refuse rather than attach nothing (same as
    // placement)
    if (isRetiredSingleLegStrategy(template)) {
      warnRetiredStrategy(`template ${template.id}`);
      return fail(422, 'template_invalid');
    }
    return {
      ok: true,
      source: { template, rules: optionStrategyOfTemplateRow(template) },
    };
  }
  /**
   * Custom rules are stored as the rule list (#1491; a single-leg body is
   * refused, see customStrategyOf): this is what `currentRules` records and
   * what the legs are planned from
   */
  if (args.custom)
    return {
      ok: true,
      source: {
        rules: customStrategyOf(args.custom),
      },
    };
  // Neither given: not something the one caller sends (it always passes the
  // order's template); answered rather than thrown
  return fail(422, 'template_not_found');
}

/** Attribution ack: template id/version, or "custom" */
const attributionOf = (
  source: TpslSource,
): 'custom' | { id: string; version: number } =>
  source.template
    ? { id: source.template.id, version: source.template.version }
    : 'custom';

/**
 * Single entry point for the lock order `lock:close` → `lock:tpsl-order`.
 * Contention 409, Redis unavailable 503; there is **no "continue without the
 * lock" path**.
 */
async function withTpslLocks<T>(
  args: { accountId: string; symbol: string; localOrderId: string },
  fn: (renew: LockRenew) => Promise<T>,
): Promise<T | TpslFail> {
  const closeKey = closeLockKey(args.accountId, args.symbol);
  const orderKey = tpslOrderLockKey(args.localOrderId);
  try {
    const outer = await withRequiredLock(
      closeKey,
      TPSL_LOCK_TTL_MS,
      async (closeToken) => {
        const inner = await withRequiredLock(
          orderKey,
          TPSL_LOCK_TTL_MS,
          (orderToken) =>
            fn(
              lockRenewer(
                [
                  [closeKey, closeToken],
                  [orderKey, orderToken],
                ],
                TPSL_LOCK_TTL_MS,
              ),
            ),
        );
        return inner.acquired ? inner.value : fail(409, 'tpsl_order_busy');
      },
    );
    return outer.acquired ? outer.value : fail(409, 'close_in_progress');
  } catch (e) {
    if (e instanceof LockUnavailableError) {
      console.error(`[tpsl] lock unavailable: ${e.message}`);
      return fail(503, 'lock_unavailable');
    }
    throw e;
  }
}

export type AmendConditionalResult = { ok: true; revision: number } | TpslFail;

const AMEND_ERROR_STATUS: Record<string, TpslFail['status']> = {
  not_found: 404,
  revision_conflict: 409,
  invalid_status: 422,
  field_not_amendable: 422,
  trailing_activated: 422,
  invalid_callback: 422,
  trigger_price_crossed: 422,
  hard_stop_crossed: 422,
  // #1454: an entry's direction is derived from the current price, so not
  // being able to read it is an upstream failure, not a bad request
  trigger_reference_unavailable: 502,
  close_at_in_past: 422,
  close_at_after_expiry: 422,
  custom_price_required: 422,
  no_changes: 422,
};

/**
 * Whether this amend needs the current price to re-check "crossed right
 * after amending" (pure function; unit tests import it directly).
 *
 * Changing price or source both need a re-check, always priced on the **new
 * source** (see legRefPrice); setting / changing the hard stop line (#225)
 * needs it too — it's in effect before and after activation, and moving it
 * to the wrong side of the current price means an immediate close.
 *
 * **Amending only the trail distance can also move the hard stop line**
 * (Issue #737): for trailing stops that track from entry (perp #698, option
 * #734) the hard stop line is derived as "anchor × (1 ∓ trail%)", and
 * planLegAmend's derivedHardStop recomputes it when the trail changes.
 * Tightening the trail can push the line past the current price — previously
 * no current price was fetched here, so the domain layer's
 * `hard_stop_crossed` passed without a refPrice, the amend returned success,
 * and engine closed at the new line next round. The check matches the
 * preconditions of derivedHardStop exactly: grouped + SL + has a hard stop
 * line + amending a ratio trail.
 */
export function amendNeedsRefPrice(
  row: { groupId: string | null; spec: ConditionalSpec },
  patch: ConditionalAmendRequest,
): boolean {
  const newHardStop = patch.trailing?.hardStopPrice;
  const derivedHardStopMoves =
    patch.trailing?.callbackPct !== undefined &&
    row.groupId !== null &&
    row.spec.kind === 'sl' &&
    row.spec.trailing?.hardStopPrice !== undefined;
  return (
    patch.triggerPrice !== undefined ||
    patch.triggerSource !== undefined ||
    (newHardStop !== undefined && newHardStop !== null) ||
    derivedHardStopMoves
  );
}

/**
 * Current price on the leg's trigger-source basis (audit M3/H2).
 * `planLegAmend` uses it to check "has the new trigger price already been
 * crossed by the current price" — moving a long's SL from 95 to 105 (current
 * 100) would have engine close on its first round after persisting, while
 * the ack was 200.
 *
 * Covers only four sources, premium / last / mark / index: all answerable
 * from market data of **the leg's own contract** (both option premium tracks
 * are on the option ticker — premium takes markPrice, premium_last takes
 * lastTradePrice; all three perp sources are on its own ticker).
 * Cross-instrument sources (underlying/spot/perp) have trigger prices that
 * are another underlying's USD level and need separate market data, not
 * done here — **if unavailable, don't pass it and don't check**, the same
 * failure direction as perp-position-tpsl's currentRefPrice: being unable to
 * read market data shouldn't also shut the amend-price entry.
 */
// refPriceOfSource moved to conditional-orders.ts (the creation-side
// absolute-price crossing check needs it too, and conditional-orders can't
// import this file back); the export stays here so callers and tests don't
// change
export { refPriceOfSource } from './conditional-orders';

async function legRefPrice(
  row: LegRow,
  /**
   * The source being changed to (required when changing source). **Judging a
   * leg that has switched sources by the old source's current price is wrong
   * as a check**: mark and last can differ by several ticks in a fast market;
   * passing a leg changed to mark using last would see it cross under the new
   * source and close on the next round after persisting.
   */
  nextSource?: 'last' | 'mark' | 'index',
): Promise<number | undefined> {
  const spec = row.spec;
  const source =
    nextSource ??
    ('trigger' in spec && spec.trigger ? spec.trigger.source : undefined);
  const crossInstrument =
    source === 'underlying' || source === 'spot' || source === 'perp';
  if (
    !crossInstrument &&
    source !== 'premium' &&
    source !== 'premium_last' &&
    source !== 'last' &&
    source !== 'mark' &&
    source !== 'index'
  ) {
    return undefined;
  }
  try {
    const account = await db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, row.exchangeAccountId),
      columns: { simulated: true },
    });
    if (!account) return undefined;
    if (crossInstrument) {
      // Option cross-instrument sources (underlying index / perp): reference
      // price from the same fetchRefPrices as the creation side (review item
      // 8). Previously this returned undefined = no check, so an underlying SL
      // amended to an already-crossed level was persisted and closed next
      // round. The template layer's perp_mark is "perp source + basis=mark"
      // in the spec (planRulesToSpecs); restore it by basis to fetch the
      // price
      const basis =
        'trigger' in spec && spec.trigger ? spec.trigger.basis : undefined;
      const refKey: OptionRefSource =
        source === 'perp' && basis === 'mark' ? 'perp_mark' : source;
      const prices = await fetchRefPrices(
        row.exchange as ExchangeId,
        account.simulated,
        underlyingOf(row.symbol),
        new Set([refKey]),
      );
      const n = Number(prices[refKey]);
      return n > 0 ? n : undefined;
    }
    const ticker = await getPublicClient(row.exchange as ExchangeId, {
      simulated: account.simulated,
    }).getTicker({
      exchange: row.exchange as ExchangeId,
      marketType: row.marketType,
      symbol: row.symbol,
    });
    return refPriceOfSource(source, ticker);
  } catch {
    return undefined;
  }
}

const UPSTREAM_ERROR = 'exchange upstream error';

/**
 * Entry quantity check on amend (#1454): same rule and same chain source as
 * creation (`placeProOptionOrder`: contracts × chain multiplier, then
 * `validateOptionBaseQty`), against the environment of the leg's own account.
 * The chain call shares its cache key with GET /chain, so this is usually a
 * cache hit. Returns an error code, or `undefined` when the quantity passes.
 */
async function entryQuantityError(
  row: LegRow,
  quantity: string,
): Promise<string | undefined> {
  if (row.spec.kind !== 'entry') return undefined;
  const lots = Number(quantity);
  if (!(lots >= MIN_LOTS)) return 'invalid_quantity';
  const o = row.spec.order;
  const exchange = row.exchange as ExchangeId;
  try {
    const account = await db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, row.exchangeAccountId),
      columns: { simulated: true },
    });
    if (!account) return 'account_not_found';
    const chain = await cached(
      optionChainCacheKey(
        exchange,
        account.simulated,
        o.underlying,
        o.settle,
        o.expiryTs,
      ),
      3_000,
      () =>
        getPublicClient(exchange, {
          simulated: account.simulated,
        }).getOptionChain(o.underlying, o.expiryTs, o.settle),
    );
    const quote = chain.quotes.find((q) => q.ref.symbol === o.symbol);
    if (!quote) return 'contract_not_found';
    const multiplier = Number(quote.contractMultiplier ?? 0);
    if (!(multiplier > 0)) return UPSTREAM_ERROR;
    return validateOptionBaseQty(lots * multiplier, quote);
  } catch {
    return UPSTREAM_ERROR;
  }
}

/**
 * `PATCH /positions/trigger-orders/{conditionalOrderId}` (#1489; the legacy
 * `/options/conditional-orders/{conditionalOrderId}` alias went with #1492
 * stage 7).
 * Idempotency comes naturally from the revision CAS; no idempotency key
 * needed.
 *
 * Race convergence: amend wins first → engine's CAS on the old spec misses
 * and it evaluates the new spec next round (≤3s), at worst one sweep cycle;
 * engine wins first (already triggered) → amend returns 422 "刚刚触发，修改
 * 未生效" (Just triggered; the change didn't take effect). No cross-row
 * locks, no deadlock surface.
 */
export async function amendConditionalOrder(
  userId: string,
  conditionalOrderId: string,
  patch: ConditionalAmendRequest,
): Promise<AmendConditionalResult> {
  const row = await db.query.conditionalOrders.findFirst({
    where: and(
      eq(conditionalOrders.id, conditionalOrderId),
      eq(conditionalOrders.userId, userId),
    ),
  });
  if (!row) return fail(404, 'not_found');
  if (row.status !== 'pending' && row.status !== 'active') {
    return fail(422, 'invalid_status');
  }
  /**
   * A position-level option leg is one member of the position's protection
   * set (#1492 phase 6): the set is judged and written as a whole — shape
   * (one source per side, staged ratios against the frozen base), breakeven
   * and its backstop — and a single-leg PATCH would change one member
   * without any of that, behind the editor's back. Its edits go through
   * `PUT /options/positions/protection`. Order-scoped legs (attached at
   * entry, decision b) keep this path — since #1492 stage 7 it's the only
   * per-order edit left for them; perp legs are untouched.
   *
   * Unconditional, unlike the per-leg cancel: with the position gone there
   * is nothing to amend a stop for — the cancel stays open for that case.
   */
  if (isOptionPositionLeg(row)) {
    return fail(409, 'position_protection_active');
  }
  // A child order placed by this leg still in flight = the order is already
  // on the exchange; changing the trigger price can't affect it
  if (
    row.sourceOrderId &&
    (await hasInFlightChildOrders(db, row.sourceOrderId))
  ) {
    return fail(409, 'tpsl_legs_in_flight');
  }
  // Ladder detection: multiple steps with the same group and kind
  const siblings = row.groupId
    ? await db.query.conditionalOrders.findMany({
        where: and(
          eq(conditionalOrders.groupId, row.groupId),
          eq(conditionalOrders.kind, row.kind),
        ),
        columns: { id: true },
      })
    : [];
  const newHardStop = patch.trailing?.hardStopPrice;
  /**
   * A **pending** perp leg of an order that hasn't filled is judged against
   * its source order's anchor, not the current price (#1666; measured case
   * in `pendingLegAnchor`): it goes on duty only after the fill, which
   * happens near the anchor. The same planLegAmend rule then reads "crossed"
   * as "would close the moment the order fills". Once the source fills the
   * current price is the ruler again
   */
  const refPrice = amendNeedsRefPrice(row, patch)
    ? ((await pendingLegAnchor(row)) ??
      (await legRefPrice(row, patch.triggerSource)))
    : undefined;
  const planned = planLegAmend({
    spec: row.spec,
    state: row.state,
    patch,
    laddered: siblings.length > 1,
    grouped: row.groupId !== null,
    actor: 'user',
    marketType: row.marketType,
    ...(refPrice !== undefined ? { refPrice } : {}),
    ...(row.expiresAt ? { expiresAtMs: row.expiresAt.getTime() } : {}),
  });
  if (!planned.ok) {
    return fail(AMEND_ERROR_STATUS[planned.error] ?? 422, planned.error);
  }
  /**
   * An entry's new quantity is checked against the exchange's rules now,
   * like creation does (audit R4-12, see placeProOptionOrder): otherwise a
   * size below the minimum would sit quietly until the price is reached and
   * the exchange rejects it — by then the user isn't watching (#1454).
   */
  if (
    row.spec.kind === 'entry' &&
    planned.planned.fields.includes('order.quantity') &&
    planned.planned.nextSpec.kind === 'entry'
  ) {
    const bad = await entryQuantityError(
      row,
      planned.planned.nextSpec.order.quantity,
    );
    if (bad) {
      return fail(bad === UPSTREAM_ERROR ? 502 : 422, bad);
    }
  }
  /**
   * A perp SL leg moved beyond the liquidation line is rejected too (review
   * item 7): both re-attach carriers and position-level amend have this gate
   * (sl_beyond_liquidation); platform-leg PATCH didn't, leaving a way around
   * it. Liquidation price comes from the local snapshot (most conservative
   * across modes); if absent, don't block.
   */
  if (
    row.marketType === 'perp' &&
    row.kind === 'sl' &&
    patch.triggerPrice !== undefined &&
    row.spec.kind === 'sl' &&
    row.spec.positionSide
  ) {
    const liquidationPrice = await snapshotLiquidationPrice(
      row.exchangeAccountId,
      row.symbol,
      row.spec.positionSide,
    );
    if (
      slBeyondLiquidation({
        triggerPrice: Number(patch.triggerPrice),
        liquidationPrice,
        side: row.spec.positionSide,
      })
    ) {
      return fail(422, 'sl_beyond_liquidation');
    }
  }
  /**
   * Same gate for the hard stop line (#225): it is a stop-loss, regardless of
   * the leg's kind — a hard stop line on a trailing TP leg also means "close
   * if it falls here". Beyond the liquidation price it's never reached, yet
   * the panel shows a stop-loss.
   */
  if (
    row.marketType === 'perp' &&
    newHardStop !== undefined &&
    newHardStop !== null &&
    (row.spec.kind === 'tp' || row.spec.kind === 'sl') &&
    row.spec.positionSide
  ) {
    const liquidationPrice = await snapshotLiquidationPrice(
      row.exchangeAccountId,
      row.symbol,
      row.spec.positionSide,
    );
    if (
      slBeyondLiquidation({
        triggerPrice: Number(newHardStop),
        liquidationPrice,
        side: row.spec.positionSide,
      })
    ) {
      return fail(422, 'sl_beyond_liquidation');
    }
  }
  const done = await applyLegAmend(db, {
    conditionalOrderId,
    userId,
    expectedRevision: patch.expectedRevision,
    planned: planned.planned,
    actor: 'user',
    reason: 'manual_amend',
    prevSpec: row.spec,
  });
  if (!done) {
    const why = await classifyAmendMiss(db, {
      conditionalOrderId,
      userId,
      expectedRevision: patch.expectedRevision,
    });
    const fresh = await db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, conditionalOrderId),
      columns: {
        revision: true,
        marketType: true,
        kind: true,
        status: true,
        sourceOrderId: true,
        planRequestId: true,
      },
    });
    // Adopted into the position set between our read and the write (the
    // adoption bumps the revision, so it surfaces here as a miss): "edited
    // elsewhere, retry" would send the user straight into the 409 above
    if (
      fresh &&
      (fresh.status === 'pending' || fresh.status === 'active') &&
      isOptionPositionLeg(fresh)
    ) {
      return fail(409, 'position_protection_active');
    }
    return fail(AMEND_ERROR_STATUS[why] ?? 409, why, {
      ...(fresh ? { currentRevision: fresh.revision } : {}),
    });
  }
  // Order-level history: the panel's "已修改" (Modified) badge reads this
  // layer
  if (row.sourceOrderId) {
    await appendOrderAmendment(row.sourceOrderId, {
      at: Date.now(),
      kind: 'leg_amended',
      actor: 'user',
      legIds: [conditionalOrderId],
    });
  }
  console.log(
    `[audit] conditional amended user=${userId} id=${conditionalOrderId} fields=${planned.planned.fields.join(',')} fromRevision=${patch.expectedRevision}`,
  );
  return { ok: true, revision: patch.expectedRevision + 1 };
}

/**
 * Append an order-level history entry (the frozen rules/attached/deferred
 * text stays untouched).
 *
 * **Appended in SQL**, not reading the whole snapshot back into JS and
 * spreading it back: this column has three concurrent writers (PATCH amend
 * leg, re-attach/rebind, the template propagation worker), and the PATCH
 * path **doesn't hold the order lock**. Read-modify-write would wipe out the
 * history the other side just appended, producing long-lived inconsistencies
 * like "templateVersion is already v4, but the sync history and
 * currentTemplate are gone".
 */
/**
 * "Change current-state attribution + append history" on an existing
 * snapshot, **done entirely in SQL**: `orders.tpsl.amendments` is also
 * appended to by concurrent PATCH (appendOrderAmendment) and template
 * propagation, neither holding the order lock; reading a copy in JS,
 * spreading and writing the whole thing back would wipe out the entry the
 * other side just appended (propagation already switched to SQL append for
 * this; re-attach/rebind were still spreading). When `currentRules` is
 * undefined the key is **deleted** rather than written null: the panel reads
 * it by presence.
 */
export function attributionPatchSql(
  attribution: {
    currentTemplate: 'custom' | { id: string; version: number };
    currentRules: StoredOptionStrategy | undefined;
  },
  amendment: OrderTpslAmendment,
): SQL {
  const withTemplate = sql`jsonb_set(${orders.tpsl}, '{currentTemplate}', ${JSON.stringify(attribution.currentTemplate)}::jsonb, true)`;
  const withRules =
    attribution.currentRules === undefined
      ? sql`(${withTemplate}) - 'currentRules'`
      : sql`jsonb_set(${withTemplate}, '{currentRules}', ${JSON.stringify(attribution.currentRules)}::jsonb, true)`;
  return sql`jsonb_set(${withRules}, '{amendments}', coalesce(${orders.tpsl}->'amendments', '[]'::jsonb) || ${JSON.stringify([amendment])}::jsonb, true)`;
}

/**
 * Pass account-resolution failure statuses through (4c audit #3): an
 * undecryptable ciphertext is a **server-side** problem (master key
 * rotation/mismatch); squashing it to 422 would make such incidents vanish
 * from monitoring that filters on 5xx. 501 (exchange unsupported) isn't
 * declared on the option tpsl routes and still returns 422.
 */
function accountFail(resolved: { status: number; error: string }): TpslFail {
  const known: readonly TpslFail['status'][] = [404, 409, 422, 500, 502, 503];
  const status = known.find((s) => s === resolved.status) ?? 422;
  return fail(status, resolved.error);
}

async function appendOrderAmendment(
  localOrderId: string,
  amendment: OrderTpslAmendment,
): Promise<void> {
  await db.execute(sql`
    update hoko.orders
       set tpsl = jsonb_set(
             tpsl,
             '{amendments}',
             coalesce(tpsl->'amendments', '[]'::jsonb) || ${JSON.stringify([amendment])}::jsonb,
             true
           ),
           updated_at = now()
     where id = ${localOrderId}::uuid
       and tpsl is not null`);
}

/**
 * Does this option contract have a **position-level** protection set alive
 * (#1492: `PUT /options/positions/protection`, legs with no opening order
 * and no plan request)?
 *
 * While the position set exists, the internal order-level attach (the
 * ack_unknown rebuild, the last caller of `attachCore` since #1492 stage 7
 * retired the per-order routes) answers 409 `position_protection_active`
 * instead of building legs: they'd add a second layer of stops next to the
 * position set — each layer closes on its own, so the position would be
 * stopped twice over, and the editor shows only the position set. The
 * rebuild reads that answer as "already protected", not as a failure
 * (`rebuildProtectionAfterAckUnknown`). Attach-at-entry (new orders) is
 * deliberately not blocked (decision b: a new order's legs stay order-scoped
 * until the user edits the position). Backstops count: an orphaned one is
 * reaped within the same submit, so a live one means its group is live.
 *
 * Called under the close lock by every caller, the same lock the editor
 * writes under, so the answer can't change before the caller writes.
 */
async function optionPositionProtectionLive(order: {
  exchangeAccountId: string;
  symbol: string;
}): Promise<boolean> {
  const row = await db.query.conditionalOrders.findFirst({
    where: and(
      eq(conditionalOrders.exchangeAccountId, order.exchangeAccountId),
      eq(conditionalOrders.symbol, order.symbol),
      eq(conditionalOrders.marketType, 'option'),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
      isNull(conditionalOrders.sourceOrderId),
      isNull(conditionalOrders.planRequestId),
      inArray(conditionalOrders.status, [...LIVE_LEG_STATUSES]),
    ),
    columns: { id: true },
  });
  return row !== undefined;
}

// ---------- b) Re-attach (internal: protection for an order already on the
// exchange) ----------

export type AttachTpslResult =
  | {
      ok: true;
      localOrderId: string;
      legs: number;
      /**
       * Attribution: template `{id, version}`, or `'custom'` (custom rules
       * don't insert a template row)
       */
      to: 'custom' | { id: string; version: number };
      /**
       * Legs that couldn't be converted into an executable spec, leaving
       * protection actually missing (stated truthfully, not pretending to be
       * protected)
       */
      unusable: ('takeProfit' | 'stopLoss')[];
      /**
       * Single stages skipped while the rest of their leg was stored (#1479)
       */
      skippedStages: TpslSkippedStage[];
    }
  | TpslFail;

/**
 * Check for orders that can be re-attached — use `isProtectable`;
 * **don't go back to checking by status**.
 *
 * The original was `new Set(['open','partiallyFilled','filled'])`; status
 * alone missed IOC/FOK orders that ended `canceled` after a **partial fill**:
 * they opened a position but could never get protection. Criteria and
 * reasoning in `packages/tpsl-domain/src/order-eligibility.ts`.
 */
const attachable = (o: { status: string; filledQuantity: string }) =>
  isProtectable({ status: o.status, filledBaseQty: o.filledQuantity });

/**
 * Build an order's TP/SL after the fact. **Internal only** since #1492 stage
 * 7: its route `POST /options/orders/{localOrderId}/tpsl` was retired with
 * per-order option TP/SL editing (decision d); the one caller left is the
 * ack_unknown rebuild below, which needs exactly this path — the locks, the
 * in-lock re-checks, the live position lookup and the position-set gate.
 *
 * Takes a template id or custom rules (the snapshot's templateId is
 * optional; custom attribution is `currentTemplate='custom'` +
 * `currentRules`). The rebuild always passes the order's template.
 *
 * **Everything goes to platform-side conditional orders**: the order is
 * already on the exchange, so there's no "attach with the parent" moment;
 * and this phase has no OKX algo reconciliation.
 */
async function attachOrderTpsl(
  userId: string,
  localOrderId: string,
  args: { templateId?: string | undefined; custom?: TpslRulesUpsert },
): Promise<AttachTpslResult> {
  const order = await loadOrder(userId, localOrderId);
  if (!order) return fail(404, 'order_not_found');
  if (order.marketType !== 'option') return fail(422, 'not_option_order');
  if (order.side !== 'buy') return fail(422, 'not_open_position_order');
  if (!attachable(order)) {
    return fail(422, 'order_not_open_or_filled');
  }
  if (!isOptionTradeExchange(order.exchange)) {
    return fail(422, 'exchange_not_supported');
  }
  // Protection rests on the exchange: stacking a platform-side set = the
  // exchange TP and engine TP each close once
  if (hasExchangeAttachedLegs(order)) {
    return fail(422, 'exchange_attached_tpsl');
  }
  const legs = await loadLegs(localOrderId);
  if (legs.some(inManagement)) return fail(422, 'tpsl_already_active');
  // Legs done but the child order still resting on the exchange = protection
  // is still in place; can't stack another set
  if (await hasInFlightChildOrders(db, localOrderId)) {
    return fail(422, 'tpsl_already_active');
  }

  const resolvedSource = await resolveTpslSource(userId, args);
  if (!resolvedSource.ok) return resolvedSource;

  /**
   * The anchor definition is fixed here (trigger prices depend entirely on
   * it): **orders with filled qty use the fill avg price, zero-fill in-flight
   * orders use the order price**; the chosen source is written into the
   * snapshot too (anchorSource).
   */
  const filled = Number(order.filledQuantity);
  const useAvg = filled > 0 && Number(order.avgFillPrice) > 0;
  const anchorPremium = useAvg
    ? (order.avgFillPrice as string)
    : (order.price ?? '');
  if (!(Number(anchorPremium) > 0)) return fail(422, 'anchor_unavailable');
  const anchorSource = useAvg ? 'avg_fill' : 'order_price';

  const resolved = await resolveOptionAccount(
    userId,
    order.exchange as OptionTradeExchange,
    order.exchangeAccountId,
  );
  // Status passed through (4c audit #3): an undecryptable ciphertext is a
  // server problem; squashing it to 422 would hide it from 5xx-filtered
  // monitoring
  if ('ok' in resolved) return accountFail(resolved);

  return withTpslLocks(
    { accountId: order.exchangeAccountId, symbol: order.symbol, localOrderId },
    () =>
      attachCore({
        userId,
        order,
        source: resolvedSource.source,
        account: resolved.row,
        credentials: resolved.credentials,
        anchorPremium,
        anchorSource,
        filled,
      }),
  );
}

/**
 * Re-attach body, **always run inside `lock:close` + `lock:tpsl-order`**:
 * the caller holds the locks and this only builds legs and writes the
 * snapshot. (It used to also serve the position batch attach, which ran the
 * whole loop within one close lock; that entry went with #1492 stage 7.)
 */
async function attachCore(args: {
  userId: string;
  order: OrderRow;
  /**
   * Template or custom rules (see TpslSource): leg building is isomorphic,
   * only attribution differs
   */
  source: TpslSource;
  account: typeof schema.exchangeAccounts.$inferSelect;
  credentials: Parameters<
    ReturnType<typeof getAdapter>['createPrivateClient']
  >[0];
  anchorPremium: string;
  anchorSource: 'avg_fill' | 'order_price';
  filled: number;
}): Promise<AttachTpslResult> {
  const { order, source, userId } = args;
  const { template, rules } = source;
  const localOrderId = order.id;
  // —— Re-check inside the lock (**all three checks must rerun**) ——
  // Checks before taking the lock are stale: the typical timing is the
  // monitor holding `lock:close` to trigger a TP, placing a GTC sell and
  // turning the leg done, while we happen to block on the same lock; when we
  // get it, we still hold the old conclusion "no managed legs, no in-flight
  // child orders" → attach a whole new set → the exchange sell and the new
  // legs each close once. The hit rate isn't random: we're waiting here
  // precisely because the other side holds the lock.
  const fresh = await loadLegs(localOrderId);
  if (fresh.some(inManagement)) return fail(422, 'tpsl_already_active');
  if (await hasInFlightChildOrders(db, localOrderId)) {
    return fail(422, 'tpsl_already_active');
  }
  // Third: a leg is triggered but its child order isn't persisted yet (the
  // executor is blocked on **this very** close lock we hold). The first two
  // checks both say "none" right now; following them would attach a whole new
  // set, and after we release the lock the old executor sends its sell as
  // usual — see the timing diagram at hasTriggeringLegs
  if (await hasTriggeringLegs(db, localOrderId)) {
    return fail(409, 'tpsl_leg_triggering');
  }
  // Fourth: the position already has a position-level set (#1492). Checked
  // here, under the close lock the editor also writes under, so the answer
  // can't change before we write
  if (await optionPositionProtectionLive(order)) {
    return fail(409, 'position_protection_active');
  }

  // A filled order must still have a position: re-attaching while a close is
  // in flight would build legs for a disappearing position; the executor's
  // live position check stops a naked sell, but leaves a string of
  // no_position soft-retry legs while the user sees "已保护" (Protected).
  // Zero-fill in-flight orders have no position to check; skipped.
  if (args.filled > 0) {
    const client = getAdapter(order.exchange).createPrivateClient(
      args.credentials,
      optionAdapterConfig(order.exchange as OptionTradeExchange),
    );
    try {
      const positions = await withTimeout(client.getPositions('option'), 8_000);
      const pos = positions.find(
        (p) => p.ref.symbol === order.symbol && p.side === 'long',
      );
      if (!pos || !(Number(pos.quantity) > 0))
        return fail(422, 'position_gone');
    } catch (e) {
      // fail-closed: if the position can't be read, don't build legs (better
      // make the user retry)
      console.warn(`[tpsl] attach position check failed: ${errMsg(e)}`);
      return fail(502, 'exchange upstream error');
    } finally {
      await client.close().catch(() => {});
    }
  }

  const deferred = postAttachLegs(rules);
  if (!deferred.length) return fail(422, 'template_invalid');

  const expiryTs = optionExpiryTsFromSymbol(order.symbol);
  const legArgs: CreateDeferredArgs = {
    userId,
    account: args.account,
    ref: optionRefOf(order),
    orderId: order.id,
    template: rules,
    deferred,
    anchorPremium: args.anchorPremium,
    // On re-attach the source order is usually already filled: legs go
    // straight to active without waiting a checkActivation round
    legStatus: args.filled > 0 ? 'active' : 'pending',
    // Expiry close-out relies on expires_at: without it legs would stay in the
    // active set forever
    ...(expiryTs !== undefined ? { expiryTs } : {}),
  };
  // Planning hits market data (reference prices for cross-instrument trigger
  // sources), so it **must be outside the transaction**
  const { specs, unusable, skippedReasons, skippedStages } =
    await planTpslLegs(legArgs);
  if (!specs.length) return fail(422, tpslPlanFailureCode(skippedReasons));

  /**
   * Building legs and order attribution (tpsl snapshot / templateId /
   * templateVersion) happen in **the same transaction**.
   *
   * Committed in two steps, a failure in the second leaves a set of legs
   * **really in effect**: engine executes them as usual, while the order row
   * has no post_attach snapshot, no anchor, no template attribution — the
   * panel shows "未设置" (Not set), and clicking re-attach again is blocked by
   * `tpsl_already_active`; it can be neither seen nor cancelled.
   */
  const created = await db.transaction(async (tx) => {
    const rows = await insertTpslLegs(tx, legArgs, specs);
    if (!rows.length) return rows;
    const amendment: OrderTpslAmendment = {
      at: Date.now(),
      kind: 'tpsl_attached_later',
      actor: 'user',
      ...(template
        ? { templateId: template.id, templateVersion: template.version }
        : {}),
      to: template ? template.id : 'custom',
      legIds: rows.map((c) => c.id),
    };
    /**
     * **Current-state attribution must be rewritten on every re-attach**
     * (`currentTemplate` / `currentRules`), not only when the snapshot is
     * first created.
     *
     * "Cancel settings → re-attach from another source" is a normal path:
     * cancel after a custom re-attach, then attach by template — if only
     * history were appended and the current state untouched,
     * `currentTemplate` would stay at `'custom'`; the panel shows
     * "策略：自定义" (Strategy: Custom) from it, while the legs were built from
     * a template. The reverse (template → cancel → custom re-attach) is
     * worse: the attribution columns get nulled while the current state still
     * points to the old template, and the rebind form would pre-fill the old
     * template's rules over the set the user just entered by hand.
     */
    const attribution = {
      currentTemplate: template
        ? { id: template.id, version: template.version }
        : ('custom' as const),
      /**
       * Template sources don't keep `currentRules`: keeping it would be a
       * second source of truth, out of sync once the template is revised; and
       * **when switching back to a template, the previous custom text must
       * also be cleared** — spreading `order.tpsl` would carry it over, and
       * the panel's currentRules reads it first (option-activity's
       * currentRulesOf); when the new template only sets TP, that stale SL
       * rule would be shown as an active leg with no conditional order behind
       * it. Explicitly write undefined (JSON serialization drops the key when
       * persisting), not a "delete if present" branch — a branch would miss
       * the new-snapshot path.
       */
      currentRules: template ? undefined : rules,
    };
    // When this order **never had tpsl**, write a full snapshot
    // (origin='post_attach' — so stats don't count re-attached orders as
    // carrying a strategy at placement); with an existing snapshot only update
    // the current state + append history, leaving the frozen
    // rules/attached/deferred text byte-for-byte untouched
    const snapshot: OrderTpslSnapshot | SQL = order.tpsl
      ? // Existing snapshot: change current state + append history **in SQL**
        // (review item 6). Spreading in JS and writing back would wipe out
        // history just appended by concurrent PATCH / propagation (neither
        // path holds the order lock)
        attributionPatchSql(attribution, amendment)
      : {
          ...(template
            ? {
                templateId: template.id,
                templateVersion: template.version,
                name: template.name,
                mode: template.mode,
              }
            : {}),
          rules,
          ...attribution,
          anchorPremium: args.anchorPremium,
          origin: 'post_attach',
          anchorSource: args.anchorSource,
          attached: [],
          deferred: rows.map((c) => ({
            leg:
              c.kind === 'tp' ? ('takeProfit' as const) : ('stopLoss' as const),
            reason: 'post_attach' as const,
          })),
          amendments: [amendment],
        };
    await tx
      .update(orders)
      .set({
        tpsl: snapshot,
        // Custom rules don't insert a template row: attribution columns are
        // nulled (stats treat it as no template), same as rebind
        templateId: template ? template.id : null,
        templateVersion: template ? template.version : null,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, order.id));
    if (template) {
      await tx
        .update(tpslTemplates)
        .set({ lastUsedAt: new Date() })
        .where(eq(tpslTemplates.id, template.id));
    }
    return rows;
  });
  if (!created.length) return fail(422, 'template_invalid');
  console.log(
    `[audit] tpsl attached user=${userId} order=${order.id} template=${template ? `${template.id}@v${template.version}` : 'custom'} legs=${created.length} anchor=${args.anchorPremium}(${args.anchorSource})`,
  );
  return {
    ok: true as const,
    localOrderId,
    legs: created.length,
    to: attributionOf(source),
    unusable,
    skippedStages,
  };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Exchange calls while holding the lock **must have a timeout**: the TTL of
 * `lock:close` is 30s, and one position lookup stuck for 40s silently expires
 * the lock — a close takes the same lock and starts closing while this side,
 * after returning, keeps building legs for the remaining orders: exactly
 * "the first few orders got legs, the later orders' positions are already
 * gone".
 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms),
    ),
  ]);
}

/**
 * **Retry window** for rebuilding ack_unknown protection (from order time,
 * Issue #523).
 *
 * Transient failures within the window (see isTransientRebuildFailure) write
 * nothing and retry next sync round; only if still unrebuildable after the
 * window is `platform_create_failed` + ALERT written. Previously a single
 * failure wrote it permanently: the lock happened to be held by a close /
 * re-attach, Redis blipped, and the order had zero protection from then on,
 * while these failures almost certainly pass a round later. 30 minutes ≈
 * dozens of scheduled sync rounds, enough to get past lock conflicts and
 * brief upstream outages; if still failing, it should be visible to a human
 * rather than silently retried.
 */
export const ACK_UNKNOWN_REBUILD_RETRY_MS = 30 * 60_000;

/**
 * Lookback window for the candidate scan (from order time), **must be wider
 * than the retry window**: sync may pause for a while (api restart, account
 * temporarily out of the scan set), and after the last transient failure in
 * the window this row must be seen at least once more, which writes
 * `platform_create_failed` — otherwise it sits at "neither protected nor
 * marked missing", and the panel says nothing. Older orders aren't revisited:
 * protection arriving a day late is more surprising than truthfully marking
 * it missing.
 */
const ACK_UNKNOWN_REBUILD_LOOKBACK_MS = 24 * 3_600_000;

/**
 * An array key in the snapshot is "empty": a missing key, JSON null and an
 * empty array all count (same as JS-side `?.length ?? 0`). Key names only
 * come from this union type, so sql.raw is safe.
 */
const tpslArrayEmpty = (key: 'attached' | 'deferred' | 'amendments'): SQL =>
  sql`coalesce(${orders.tpsl}->${sql.raw(`'${key}'`)}, '[]'::jsonb) in ('[]'::jsonb, 'null'::jsonb)`;

/**
 * "Nobody has touched this order's protection yet": attached / deferred both
 * empty (= what option-order's catch branch writes) **and no history**.
 *
 * The first two arrays alone aren't enough: they stay empty after a
 * successful re-attach (attributionPatchSql only changes current state +
 * appends history). With the candidate scan running every round, a user
 * doing "cancel settings" on this order's protection would have it
 * automatically re-attached next round. Any history entry (re-attach,
 * cancel, rebind, propagation, ...) shows someone has taken over.
 */
const ackUnknownUntouched = (): SQL =>
  sql`(${tpslArrayEmpty('attached')} and ${tpslArrayEmpty('deferred')} and ${tpslArrayEmpty('amendments')})`;

/**
 * Whether a protection rebuild failure "may succeed if retried later" (Issue
 * #523):
 * - 409: lock held by a close/re-attach (close_in_progress /
 *   tpsl_order_busy), leg triggering (tpsl_leg_triggering) — passes once the
 *   other side closes out. Not `position_protection_active`: that 409 is no
 *   failure at all, and the rebuild settles it before asking this (see
 *   `rebuildProtectionAfterAckUnknown`);
 * - 503: lock service unavailable (lock_unavailable);
 * - 502: live position lookup inside the lock failed, account-side upstream
 *   error — fail-closed returns "couldn't read", not "doesn't exist".
 *
 * Other 4xx (position closed, template invalid, no legs planned, exchange
 * unsupported, ...) and 500 (ciphertext undecryptable, needs a human) give
 * the same result however many rounds are retried; write it immediately so
 * the panel truthfully shows the gap.
 */
export function isTransientRebuildFailure(r: TpslFail): boolean {
  return r.status === 409 || r.status === 502 || r.status === 503;
}

/**
 * Truthfully mark unrebuildable protection in the snapshot's `deferred`: the
 * panel shows the gap from it, and the candidate scan stops selecting it.
 *
 * **Only the `deferred` key is changed, in SQL** (Issue #523, same reasoning
 * as attributionPatchSql): previously the stale row read at reconciliation
 * start was spread and the whole `tpsl` written back, wiping out history just
 * appended by concurrent PATCH (appendOrderAmendment, which doesn't hold the
 * order lock) and template propagation. The WHERE carries the same "nobody
 * has touched it" condition as the candidate scan: if the user manually
 * re-attached successfully between the failure and this write, a "missing"
 * mark mustn't be stamped over it. Returns whether it actually wrote.
 */
export async function markAckUnknownProtectionFailed(
  orderId: string,
  rules: OrderTpslSnapshot['rules'] | undefined,
): Promise<boolean> {
  const sources = rules ? optionStrategyLegSources(rules) : {};
  const deferred: NonNullable<OrderTpslSnapshot['deferred']> = (
    ['takeProfit', 'stopLoss'] as const
  )
    .filter((leg) => sources[leg] !== undefined)
    .map((leg) => ({ leg, reason: 'platform_create_failed' as const }));
  if (!deferred.length) return false;
  const written = await db
    .update(orders)
    .set({
      tpsl: sql`jsonb_set(${orders.tpsl}, '{deferred}', ${JSON.stringify(deferred)}::jsonb, true)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(orders.id, orderId),
        sql`${orders.tpsl} is not null`,
        ackUnknownUntouched(),
      ),
    )
    .returning({ id: orders.id });
  return written.length > 0;
}

/**
 * Close out an ack_unknown order whose position is already protected by a
 * position-level set (#1492): the same write the protection set editor
 * makes when it adopts an order's legs (`detachSourceOrders` in
 * option-protection-set.ts — `template_rebound` to custom, template columns
 * cleared, reason `position_protection`), here as `actor: 'system'`.
 *
 * Why write anything instead of just skipping: the candidate scan picks the
 * row again every round for the whole 24h lookback (attached / deferred /
 * amendments all still empty), and each round would decrypt credentials,
 * take both locks and log the same skip. The history entry ends that
 * (`ackUnknownUntouched` no longer holds), and clearing the template columns
 * keeps a later template edit from rebuilding legs next to the position set
 * — decision a: a position the user edited is out of propagation.
 * Deliberately **not** `platform_create_failed`: the panel would show the
 * position as missing protection it has.
 *
 * Same `ackUnknownUntouched` guard as the failure mark: if someone took the
 * order over in between, their state wins. Returns whether it wrote.
 */
export async function markAckUnknownSuperseded(
  orderId: string,
): Promise<boolean> {
  const amendment: OrderTpslAmendment = {
    at: Date.now(),
    kind: 'template_rebound',
    actor: 'system',
    to: 'custom',
    reason: 'position_protection',
  };
  const written = await db
    .update(orders)
    .set({
      templateId: null,
      templateVersion: null,
      tpsl: attributionPatchSql(
        { currentTemplate: 'custom', currentRules: undefined },
        amendment,
      ),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(orders.id, orderId),
        sql`${orders.tpsl} is not null`,
        ackUnknownUntouched(),
      ),
    )
    .returning({ id: orders.id });
  return written.length > 0;
}

/**
 * Whether an ack_unknown row should have protection rebuilt now (status and
 * filled qty only; template and snapshot checks are separate).
 *
 * **Same criterion as the re-attach entry, `isProtectable`, with no separate
 * status allowlist** (Issue #545): previously this and the candidate scan
 * below each had their own `open / partiallyFilled / filled`, missing
 * `canceled` / `expired` orders with fills — IOC filling partly and the
 * exchange cancelling the remainder is routine (OKX IOC remainders land
 * expired); a position is held, yet protection was neither rebuilt nor
 * marked missing, and the panel gave no hint.
 *
 * Only one condition on top of `isProtectable`: **reconciliation has closed
 * it out (not `pending`)**. An ack_unknown row sits at pending from order
 * time (option-order's catch branch), when whether the order exists on the
 * exchange is itself unknown; `isProtectable` accepts pending (it asks "may
 * still fill"), but here we wait until reconcileOrders finds the exchange
 * facts and advances the row to open / final — "rebuild after
 * reconciliation" is this path's premise. Zero-fill canceled / expired /
 * rejected are still skipped (no position to protect).
 */
function ackUnknownRebuildable(row: {
  status: string;
  filledQuantity: string;
}): boolean {
  return (
    row.status !== 'pending' &&
    isProtectable({ status: row.status, filledBaseQty: row.filledQuantity })
  );
}

/**
 * SQL twin of `ackUnknownRebuildable`: both derived from the same pair of
 * predicates; don't write separate copies again
 */
const ackUnknownRebuildableSql = (): SQL =>
  and(ne(orders.status, 'pending'), protectableOrderSql()) as SQL;

/**
 * ack_unknown template orders under an account awaiting protection rebuild
 * (Issue #523).
 *
 * Rebuilding used to hang off reconcileOrders' per-row loop, which only
 * scans **in-flight** rows: once an order is advanced to filled this round
 * it never comes in again — the "retry next round" didn't exist; rows written
 * filled first by another path (IOC read-back, order ack write-back) never
 * came in even once. Now every round scans per account, reading the status's
 * current value from the DB.
 */
export async function ackUnknownRebuildCandidates(
  accountId: string,
  now: number = Date.now(),
): Promise<(typeof orders.$inferSelect)[]> {
  return db
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.exchangeAccountId, accountId),
        eq(orders.marketType, 'option'),
        eq(orders.rejectReason, 'ack_unknown'),
        eq(orders.side, 'buy'),
        sql`${orders.templateId} is not null`,
        sql`${orders.tpsl} is not null`,
        ackUnknownRebuildableSql(),
        gt(orders.createdAt, new Date(now - ACK_UNKNOWN_REBUILD_LOOKBACK_MS)),
        ackUnknownUntouched(),
      ),
    );
}

export type AckUnknownRebuildOutcome =
  | 'rebuilt'
  /**
   * Preconditions for rebuild not met, or managed legs already exist
   * (another path rebuilt them first)
   */
  | 'skipped'
  /**
   * The position already has a position-level protection set (#1492,
   * `position_protection_active`): the set protects it, so nothing is
   * missing. The order is detached from template propagation (decision a)
   * and leaves the candidate scan; no ALERT, no `platform_create_failed`
   */
  | 'superseded'
  /**
   * Transient failure still within the retry window: nothing written, retry
   * next round
   */
  | 'retry'
  /**
   * Deterministic failure, or retry window passed: snapshot marked
   * platform_create_failed
   */
  | 'failed';

/**
 * **Rebuild protection** after reconciliation for template orders whose
 * placement outcome was unknown (ack_unknown) (2026-09-25 review item 20).
 *
 * On order timeout/network blips, option-order's catch branch only clears
 * the snapshot's attached/deferred without creating conditional orders — the
 * user was told in the confirmation dialog "平台侧接手" (platform side takes
 * over), the order actually filled on the exchange, reconciliation advanced
 * the row to filled/open, yet no path came back to build legs: zero
 * protection, and the panel gives no hint.
 *
 * All checks come from the row itself: `rejectReason = ack_unknown` recorded
 * at order time (reconciliation doesn't clear it), template attributed, and
 * attached / deferred / amendments in the snapshot all empty (see
 * ackUnknownUntouched). It goes through `attachOrderTpsl` — **the same path**
 * the retired per-order re-attach route used (locks, the in-lock checks,
 * live position lookup and absolute-price crossing re-check are all
 * inside); legs of zero-fill in-flight orders stay pending until a fill
 * activates them. When the position already has a position-level set
 * (`position_protection_active`) the outcome is `superseded`, see
 * `markAckUnknownSuperseded`.
 *
 * Two kinds of failure (Issue #523): transient failures within the retry
 * window write nothing and retry next round; only deterministic failures or
 * a passed retry window write the snapshot's deferred as
 * `platform_create_failed` (the panel truthfully shows missing protection,
 * and the candidate scan stops selecting it).
 *
 * `attach` is injected only for tests (a real re-attach decrypts credentials
 * and hits the exchange).
 */
export async function rebuildProtectionAfterAckUnknown(
  row: typeof orders.$inferSelect,
  opts: { now?: number; attach?: typeof attachOrderTpsl } = {},
): Promise<AckUnknownRebuildOutcome> {
  if (row.rejectReason !== 'ack_unknown') return 'skipped';
  if (row.side !== 'buy' || !row.templateId || !row.tpsl) return 'skipped';
  if (
    (row.tpsl.attached?.length ?? 0) > 0 ||
    (row.tpsl.deferred?.length ?? 0) > 0 ||
    (row.tpsl.amendments?.length ?? 0) > 0
  ) {
    return 'skipped';
  }
  if (!ackUnknownRebuildable(row)) return 'skipped';
  const now = opts.now ?? Date.now();
  const attach = opts.attach ?? attachOrderTpsl;
  // Thrown errors (DB blips etc.) are treated like transient failures: we
  // don't know whether it was rebuilt, so leave it to the next round
  const r: AttachTpslResult = await attach(row.userId, row.id, {
    templateId: row.templateId,
  }).catch((e: unknown) => {
    console.warn(
      `[option-sync] ack_unknown order protection rebuild threw order=${row.id}: ${errMsg(e)}`,
    );
    return fail(502, 'rebuild_threw');
  });
  if (r.ok) {
    console.log(
      `[audit] ack_unknown order protection rebuilt order=${row.id} symbol=${row.symbol} legs=${r.legs}`,
    );
    return 'rebuilt';
  }
  // Managed legs already present (another path rebuilt them first) isn't a
  // failure; write nothing
  if (r.error === 'tpsl_already_active') return 'skipped';
  // The position set protects the position (#1492): not a failure, so no
  // retry (it's a 409 and would otherwise read as transient), no ALERT and
  // no missing mark. Settled here, before the transient check
  if (r.error === 'position_protection_active') {
    const detached = await markAckUnknownSuperseded(row.id).catch(
      (e: unknown) => {
        console.warn(
          `[option-sync] ack_unknown superseded mark not written order=${row.id}: ${errMsg(e)}`,
        );
        return false;
      },
    );
    console.log(
      `[audit] ack_unknown order protection rebuild superseded by position protection set order=${row.id} symbol=${row.symbol} detached=${detached}`,
    );
    // Not written = someone else took the order over in between (or the
    // write failed and the next round settles it the same way)
    return detached ? 'superseded' : 'skipped';
  }
  const withinWindow =
    now - row.createdAt.getTime() < ACK_UNKNOWN_REBUILD_RETRY_MS;
  if (isTransientRebuildFailure(r) && withinWindow) {
    console.warn(
      `[option-sync] ack_unknown order protection rebuild deferred to next round order=${row.id} symbol=${row.symbol} status=${r.status} error=${r.error}`,
    );
    return 'retry';
  }
  console.error(
    `[ALERT][option-sync] ack_unknown order protection rebuild failed order=${row.id} symbol=${row.symbol} status=${r.status} error=${r.error}${isTransientRebuildFailure(r) ? ' (retry window exhausted)' : ''}`,
  );
  const marked = await markAckUnknownProtectionFailed(
    row.id,
    row.tpsl.rules,
  ).catch((e: unknown) => {
    console.error(
      `[ALERT][option-sync] ack_unknown protection failure mark not written order=${row.id}: ${errMsg(e)}`,
    );
    return false;
  });
  return marked ? 'failed' : 'skipped';
}

/**
 * Run one round of protection rebuild per account: rows don't drag each
 * other down (one row throwing doesn't affect the rest)
 */
export async function rebuildAckUnknownProtectionForAccount(
  accountId: string,
): Promise<void> {
  const rows = await ackUnknownRebuildCandidates(accountId);
  for (const row of rows) {
    await rebuildProtectionAfterAckUnknown(row).catch((e: unknown) => {
      console.error(
        `[ALERT][option-sync] ack_unknown protection rebuild crashed order=${row.id}: ${errMsg(e)}`,
      );
    });
  }
}

// Registered into the sync path (reasoning in option-activity's
// setAckUnknownProtectionHook)
setAckUnknownProtectionHook(rebuildAckUnknownProtectionForAccount);
