import { schema } from '@hoko/db';
import {
  AuthError,
  attemptClientOrderId,
  attemptClientOrderIdAliases,
  generateClientOrderId,
  InvalidOrderError,
  OrderGoneError,
  PermissionError,
  PreWriteTimeoutError,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import {
  type Balance,
  copyStoredOptionStrategy,
  type EntryOrderSnapshot,
  type InstrumentRef,
  isPremiumAxisSource,
  isRetiredSingleLegStrategy,
  type OptionQuote,
  type OptionRefSource,
  type OptionUnderlying,
  type OrderTpslSnapshot,
  optionPerpRefSymbol,
  optionStrategyLegSources,
  planStoredOptionStrategy,
  warnRetiredStrategy,
} from '@hoko/schemas';
import { childOrdersForSymbol } from '@hoko/tpsl-domain';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { noteEngineAuthFailure } from '../lib/account-fault';
import {
  type AccountRow,
  getPublicClient,
  marketEnvFor,
  privateClientFor,
} from '../lib/clients';
import { db } from '../lib/db';
import { notifyEngineOrderFill } from '../lib/notify-events';
import { inAccountContext } from '../lib/telemetry-context';
import { decStr, errMsg, withTimeout } from '../lib/util';
import { BOOK_UNAVAILABLE } from './close-pricing';
import {
  type ConditionalExecutor,
  type ConditionalRow,
  type ExecOutcome,
  fillProgressOf,
  marketCircuitOpen,
  optionRef,
} from './executor';

const { conditionalOrders, orders } = schema;

/**
 * Plan order (entry trigger) execution, split out of executor.ts (#1483):
 * places the entry order from the snapshot, then links the group's
 * protection legs / timed_close. Unrelated to TP/SL sizing; the shared
 * primitives it needs (book top, reconcile, pre-write timeout settle) stay
 * on ConditionalExecutor and come in through EntryExecutorDeps.
 */

type EntryTemplate = NonNullable<EntryOrderSnapshot['template']>;

/**
 * Strategy snapshot (orders.tpsl) for the order row an entry trigger places on
 * the user's behalf; same structure api writes for immediate orders. The rule
 * text is the copy frozen in the conditional order's spec — later template
 * edits don't affect confirmed orders.
 *
 * attached is always empty: an entry trigger has no moment to "attach orders
 * to the parent" (the parent itself is only placed once price is reached), so
 * both legs are taken over by platform-side conditional orders after the
 * fill; see entry_trigger_order in deferred.
 */
function entryTpslSnapshot(
  template: EntryTemplate,
  anchorPremium: string,
  deferred: OrderTpslSnapshot['deferred'] = [],
): OrderTpslSnapshot {
  return {
    templateId: template.id,
    templateVersion: template.version,
    ...(template.name ? { name: template.name } : {}),
    ...(template.mode ? { mode: template.mode } : {}),
    // Frozen as stored: the rule list (#1491)
    rules: copyStoredOptionStrategy(template),
    anchorPremium,
    origin: 'entry_trigger',
    attached: [],
    deferred,
  };
}

/**
 * Pure arithmetic part of balance-based downsizing (unit-test entry; IO lives
 * in `affordableBaseQty`).
 *
 * Returns `undefined` = no downsizing needed (affordable, or inputs invalid);
 * `'insufficient'` = can't afford even the minimum order size; a number = the
 * base qty to shrink to.
 */
export function clampBaseQtyToBalance(args: {
  /** Available balance in the settlement currency */
  avail: number;
  /**
   * Order price (premium = price × baseQty; same formula for both settlement
   * types)
   */
  price: number;
  baseQty: number;
  /** Qty step (in base) */
  step: number;
  /** Minimum order size (in base) */
  minBase: number;
}): number | 'insufficient' | undefined {
  const { avail, price, baseQty, step, minBase } = args;
  if (!(price > 0) || !(baseQty > 0) || !(step > 0)) return undefined;
  // Unknown / zero balance isn't ruled out here: let the exchange reject it,
  // its reason is more accurate (see the caller's fail-open comment)
  if (!(avail > 0)) return undefined;
  if (price * baseQty <= avail) return undefined; // affordable, leave as is
  // Floor to the step; ×(1+1e-9) absorbs float error so 2.9999999996 steps
  // aren't cut down to 2
  const steps = Math.floor((avail / price / step) * (1 + 1e-9));
  const affordable = steps * step;
  if (!(affordable > 0) || affordable + 1e-12 < minBase) return 'insufficient';
  // Here affordable < baseQty necessarily; the clamp only guards against
  // float overshoot
  return Math.min(affordable, baseQty);
}

type ExecuteEntryArgs = {
  row: ConditionalRow;
  account: AccountRow;
  order: EntryOrderSnapshot;
  attempt: number;
};

/**
 * Whether the entry order's price is "the best ask at trigger time" — this
 * decides whether to re-fetch the best ask after the self-trade clearing
 * cancels our own sell orders.
 *
 * Two shapes: `taker_limit` (the old "market execution") and "limit +
 * priceOption:'ask'". The latter is the frontend's "卖一价" (Best ask) option
 * since #793 and prices exactly like the former; recognizing only the former,
 * when the cancelled order was the original best ask, the order would rest at
 * a price level that no longer exists. Best bid / mark price aren't included:
 * cancelling our own sell orders doesn't move the bids or the mark price; a
 * custom price is a frozen number that doesn't follow the book.
 */
export function entryPriceFollowsAsk(order: {
  execution?: EntryOrderSnapshot['execution'];
  priceOption?: EntryOrderSnapshot['priceOption'];
}): boolean {
  return order.execution === 'taker_limit' || order.priceOption === 'ask';
}

/** What entry execution needs from the ConditionalExecutor */
export type EntryExecutorDeps = Pick<
  ConditionalExecutor,
  'bookTop' | 'reconcile' | 'settleNotSubmitted'
>;

export class EntryExecutor {
  constructor(private readonly executor: EntryExecutorDeps) {}

  /**
   * Entry trigger: run the pro order pipeline from the snapshot (option chain
   * check → pricing → buy limit order); fill-protection legs (tp/sl) are
   * created right away from the template snapshot (pending, activated by the
   * first fill).
   */
  async executeEntry(args: ExecuteEntryArgs): Promise<ExecOutcome> {
    // Same as executeClose
    return inAccountContext(args.account, () =>
      this.executeEntryIn(args),
    ).catch((e) => {
      noteEngineAuthFailure(args.account.id, e);
      throw e;
    });
  }

  private async executeEntryIn(args: ExecuteEntryArgs): Promise<ExecOutcome> {
    const { row, account, order } = args;
    const ref = optionRef(row.exchange, row.symbol);
    const marketEnv = marketEnvFor(row.exchange, account.simulated);
    if (order.expiryTs <= Date.now()) {
      return { ok: false, retriable: false, error: 'contract_expired' };
    }

    // -- Audit E10: live pre-checks on the entry (opening) path --
    // api checked only once, **when the conditional order was created**, and
    // the trigger may fire hours later.
    // Note: these two pre-checks are **entry only**; never add them to
    // executeClose — the exit path must stay open, consistent with api
    // (cancels and closes are still allowed during circuit breaks /
    // permission anomalies).
    if (await marketCircuitOpen(row.exchange)) {
      // Market-data circuit break (exchange public WS persistently down):
      // back off and retry, no final state — the user's entry trigger
      // shouldn't be voided by a spell of link flakiness
      return { ok: false, retriable: true, error: 'market_circuit_open' };
    }
    if (account.lastCheck && !account.lastCheck.permissions.trade) {
      // Read-only key: no amount of retrying will succeed; go final with an
      // alert so the user replaces the key
      return { ok: false, retriable: false, error: 'no_trade_permission' };
    }

    // -- Option chain check + multiplier (same definition as api
    //    placeProOptionOrder) --
    let quote: OptionQuote | undefined;
    try {
      const chain = await withTimeout(
        getPublicClient(row.exchange, marketEnv).getOptionChain(
          order.underlying,
          order.expiryTs,
          order.settle,
        ),
        10_000,
      );
      quote = chain.quotes.find((q) => q.ref.symbol === order.symbol);
    } catch (e) {
      return { ok: false, retriable: true, error: `chain: ${errMsg(e)}` };
    }
    if (!quote)
      return { ok: false, retriable: false, error: 'contract_not_found' };
    const multiplier = Number(quote.contractMultiplier ?? 0);
    if (!(multiplier > 0)) {
      return { ok: false, retriable: true, error: 'no_multiplier' };
    }
    /**
     * Qty converted to the underlying coin; may be rewritten below by balance
     * downsizing, hence let
     */
    let baseQty = decStr(Number(order.quantity) * multiplier);
    /**
     * The original value when downsized, written into orders.raw for
     * reconciliation (the user sees fewer contracts than originally set)
     */
    let clampedFrom: string | undefined;

    // -- Pricing --
    // **Execution precedence is fixed**: if the snapshot carries execution,
    // it wins (taker_limit → take the best ask); otherwise the old
    // priceOption path (legacy spec compatibility).
    //
    // taker_limit means "marketable limit": at trigger time, **rest a GTC limit
    // at the best ask**; whatever can fill immediately fills and the rest rests
    // at that price — no sweep, no IOC, no final-state read-back, and the
    // regular order lifecycle (TTL / reconciliation / cancel & amend) applies
    // naturally.
    // **Never** reuse the tp/sl legs' conditionalExecution: market there is an
    // IOC sweep that must fill, the opposite semantics; mixing them is a
    // guaranteed implementation incident.
    let px: string;
    if (order.execution === 'taker_limit') {
      const top = await this.executor.bookTop(ref, marketEnv, 'asks');
      if (top === BOOK_UNAVAILABLE)
        return { ok: false, retriable: true, error: BOOK_UNAVAILABLE };
      if (!top) return { ok: false, retriable: true, error: 'no_liquidity' };
      px = top;
    } else {
      switch (order.priceOption) {
        case 'custom': {
          if (!order.customPrice || !(Number(order.customPrice) > 0)) {
            return {
              ok: false,
              retriable: false,
              error: 'custom_price_missing',
            };
          }
          px = order.customPrice;
          break;
        }
        case 'mark': {
          const mark = Math.round(Number(quote.markPrice) * 1e6) / 1e6;
          if (!(mark > 0))
            return { ok: false, retriable: true, error: 'no_mark' };
          px = decStr(mark);
          break;
        }
        case 'bid':
        case 'ask': {
          const top = await this.executor.bookTop(
            ref,
            marketEnv,
            order.priceOption === 'bid' ? 'bids' : 'asks',
          );
          if (top === BOOK_UNAVAILABLE)
            return { ok: false, retriable: true, error: BOOK_UNAVAILABLE };
          if (!top)
            return { ok: false, retriable: true, error: 'no_liquidity' };
          px = top;
          break;
        }
        default:
          // Old snapshots always carry priceOption; missing and not
          // taker_limit = broken spec, don't guess a price
          return { ok: false, retriable: false, error: 'price_option_missing' };
      }
    }

    const clientOrderId = attemptClientOrderId(row.clientOrderId, args.attempt);
    const client = privateClientFor(account);
    try {
      // Aliases and leg scope: see executor.recoverAttempt (#1545, #1572)
      const existing = await db.query.orders.findFirst({
        where: and(
          inArray(
            orders.clientOrderId,
            attemptClientOrderIdAliases(row.clientOrderId, args.attempt),
          ),
          or(
            eq(orders.conditionalOrderId, row.id),
            isNull(orders.conditionalOrderId),
          ),
        ),
      });
      if (existing) {
        const reconciled = await this.executor.reconcile(client, ref, existing);
        if (reconciled.state === 'placed') {
          // The entry order's "triggered" notification carries no fill: a
          // fill found during reconcile recovery is notified on its own
          if (reconciled.found) {
            notifyEngineOrderFill(existing, fillProgressOf(reconciled.found));
          }
          return this.entryPlaced(
            row,
            account,
            existing.id,
            existing.price ?? px,
            order,
          );
        }
        // Can't tell: retry in the same generation (same reason as the close
        // side; switching generation = opening twice at the price)
        if (reconciled.state === 'unknown') {
          return {
            ok: false,
            retriable: true,
            error: 'ack_unknown: reconcile uncertain',
            keepGeneration: true,
            // No placedLocalOrderId, same reason as the close side
          };
        }
        return { ok: false, retriable: true, error: 'attempt_id_burnt' };
      }

      // -- Self-trade clearing (the user's order-time choice "先撤会与本单成交的
      //    卖出委托" (first cancel sell orders that would match this order)) --
      // Frozen in the snapshot and executed only when price is reached; **if
      // it can't be fully cleared, don't place** (same as api's immediate
      // orders)
      if (order.cancelConflicts) {
        const cleared = await this.clearEntryConflicts(client, ref, row, px);
        if (!cleared.ok) return cleared.outcome;
        // When the cancelled order was the original best ask, a new level
        // surfaces afterward: **re-fetch the price**, or the order rests
        // unfilled at a price level that no longer exists (api does the same)
        if (cleared.canceled > 0 && entryPriceFollowsAsk(order)) {
          const top = await this.executor.bookTop(ref, marketEnv, 'asks');
          if (top === BOOK_UNAVAILABLE)
            return { ok: false, retriable: true, error: BOOK_UNAVAILABLE };
          if (!top)
            return { ok: false, retriable: true, error: 'no_liquidity' };
          px = top;
        }
      }

      // -- Balance downsizing: the trigger may fire days later, when the
      //    balance may no longer cover the snapshot's contract count --
      // When the settlement-currency available balance is obtainable, shrink
      // to the affordable qty at the **current px**; can't afford even the
      // minimum order size → final failed + ALERT (retriable:false, retrying
      // won't conjure money).
      // If it can't be obtained, **never shrink** (see affordableBaseQty's
      // fail-open convention).
      const afford = await this.affordableBaseQty({
        client,
        order,
        px,
        baseQty,
        quote,
        multiplier,
      });
      if (afford === 'insufficient') {
        console.error(
          `[ALERT][executor] entry insufficient balance id=${row.id} symbol=${row.symbol} px=${px} wantQty=${baseQty}`,
        );
        return { ok: false, retriable: false, error: 'insufficient_balance' };
      }
      if (afford !== undefined) {
        console.warn(
          `[audit] entry qty clamped by balance id=${row.id} symbol=${row.symbol} from=${baseQty} to=${afford} px=${px}`,
        );
        clampedFrom = baseQty;
        baseQty = afford;
      }

      const [pending] = await db
        .insert(orders)
        .values({
          userId: row.userId,
          exchangeAccountId: account.id,
          exchange: row.exchange,
          simulated: account.simulated,
          marketType: 'option',
          symbol: row.symbol,
          clientOrderId,
          side: 'buy',
          // Always limit at the exchange layer; the user's chosen form goes to
          // order_intent (a marketable limit is also a limit order on the
          // exchange, so the panel badge can only tell them apart by this
          // column)
          type: 'limit',
          timeInForce: 'gtc',
          orderIntent: order.execution === 'taker_limit' ? 'market' : 'limit',
          // Placed order → leg link column: **the sole data source for P3's six
          // criteria**; if omitted, only the lineage fallback is left
          conditionalOrderId: row.id,
          price: px,
          quantity: baseQty,
          ttlMinutes: order.ttlMinutes,
          // Attribution matches immediate orders (api option-order): the two
          // FK columns + rule snapshot.
          // Neither leg exists yet (conditional orders are created by
          // entryPlaced → linkEntryGroup after the fill), so attached/deferred
          // stay empty and are backfilled from the real outcome at that step
          templateId: order.template?.id,
          templateVersion: order.template?.version,
          tpsl: order.template
            ? entryTpslSnapshot(order.template, px)
            : undefined,
          raw: {
            priceOption: `entry_${order.execution === 'taker_limit' ? 'market' : (order.priceOption ?? 'ask')}`,
            conditionalId: row.id,
            // Only written when downsized: during reconciliation it's obvious
            // at a glance that "bought less than originally set" isn't a bug
            ...(clampedFrom !== undefined
              ? { qtyClampedFrom: clampedFrom, qtyClampReason: 'balance' }
              : {}),
          },
        })
        .returning();
      if (!pending) {
        return { ok: false, retriable: true, error: 'persist_failed' };
      }

      try {
        const placed = await withTimeout(
          client.placeOrder({
            ref,
            side: 'buy',
            type: 'limit',
            quantity: baseQty,
            price: px,
            timeInForce: 'gtc',
            clientOrderId,
          }),
          10_000,
        );
        await db
          .update(orders)
          .set({
            exchangeOrderId: placed.orderId,
            status: placed.status,
            // Same as placed child orders: Deribit's ack may already be final
            // + real filled qty; without writing it the row stays at "filled
            // but qty 0" forever, and this opening order's protection legs can
            // never activate
            ...(Number(placed.filledQuantity) > 0
              ? {
                  filledQuantity: placed.filledQuantity,
                  ...(placed.avgFillPrice
                    ? { avgFillPrice: placed.avgFillPrice }
                    : {}),
                }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(orders.id, pending.id));
        // The entry order's "triggered" notification carries no fill (see
        // entryPlaced); fills carried in the ack rely on this one
        notifyEngineOrderFill(pending, fillProgressOf(placed));
        console.log(
          `[audit] entry executed id=${row.id} order=${pending.id} clOrdId=${clientOrderId} exOrdId=${placed.orderId} symbol=${row.symbol} px=${px} qty=${baseQty}`,
        );
        return this.entryPlaced(row, account, pending.id, px, order);
      } catch (err) {
        /**
         * **Only an explicit exchange rejection goes to final rejected** (same
         * as api's immediate orders).
         *
         * Timeouts / network errors / rate limits throw a plain Error: the
         * order **may already be accepted by the exchange**. The original code
         * wrote the local row as rejected and returned an ordinary retriable
         * failure, so the monitor did `state.attempts + 1` → resent under a
         * new clientOrderId — if the first had really filled, that is
         * **opening twice**. So an unknown outcome always stays pending +
         * `ack_unknown`, with `keepGeneration`: the next round reconciles via
         * the `existing` branch under the same idempotency key.
         *
         * Pre-write read timeout (#560) is the exception: the order definitely
         * didn't go out; see settleNotSubmitted.
         */
        if (err instanceof PreWriteTimeoutError) {
          return this.executor.settleNotSubmitted(pending, row.id, err);
        }
        const rejected =
          err instanceof InvalidOrderError ||
          err instanceof AuthError ||
          err instanceof PermissionError;
        // Placement rejected on auth: record the account fault window and
        // notify the user (#416)
        noteEngineAuthFailure(account.id, err);
        const rejectReason = rejected
          ? err instanceof InvalidOrderError
            ? err.reason
            : err.name
          : 'ack_unknown';
        await db
          .update(orders)
          .set({
            ...(rejected ? { status: 'rejected' as const } : {}),
            rejectReason,
            updatedAt: new Date(),
          })
          .where(eq(orders.id, pending.id))
          .catch(() => {});
        if (
          err instanceof InvalidOrderError &&
          err.reason === 'DUPLICATE_CLIENT_ORDER_ID'
        ) {
          // unknown also counts as accepted, same reason as the close side's
          // identical branch (a duplicate clOrdId is confirmation)
          const reconciled = await this.executor.reconcile(
            client,
            ref,
            pending,
          );
          if (reconciled.state !== 'not_placed') {
            if (reconciled.state === 'placed' && reconciled.found) {
              notifyEngineOrderFill(pending, fillProgressOf(reconciled.found));
            }
            return this.entryPlaced(row, account, pending.id, px, order);
          }
        }
        if (rejected)
          return { ok: false, retriable: false, error: errMsg(err) };
        console.warn(
          `[executor] entry ack unknown id=${row.id} order=${pending.id} clOrdId=${clientOrderId}: ${errMsg(err)}`,
        );
        return {
          ok: false,
          retriable: true,
          error: `ack_unknown: ${errMsg(err)}`,
          keepGeneration: true,
        };
      }
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * Settlement-currency available balance → the base qty this order **can
   * afford** (downsizing a plan order when price is reached).
   *
   * Three return kinds whose semantics must not mix:
   * - `undefined` = **don't shrink**. Two cases: the balance covers the
   *   original qty; or it can't be obtained at all (read timeout, no row for
   *   that settlement currency, available is 0). The latter is **deliberately
   *   fail-open**: downsizing is a nice-to-have, and must never kill an
   *   otherwise fillable order over one failed read or some exchange's
   *   stablecoin definition not matching. An order with a truly zero balance
   *   is rejected by the exchange anyway and still ends in failed+ALERT, just
   *   with the exchange giving the reason.
   * - `'insufficient'` = the balance can't afford even the **minimum order
   *   size** → the caller closes out as final failed.
   * - Qty string = place with this qty.
   *
   * Definition: under both settlement types, premium = `px × baseQty` — a
   * coin-margined quote is "a fraction of the underlying price" denominated
   * in the underlying coin, a USD-margined quote is USD, and either way it
   * multiplies the base qty (the same formula as the web form's
   * `costSettle = coinQty × price`).
   */
  /**
   * Exchange-definition available amount (in settlement currency). Capability
   * not implemented, or the exchange didn't answer this time → `undefined`,
   * and the caller falls back.
   *
   * All errors are swallowed: downsizing is a nice-to-have and must never
   * kill an otherwise fillable order over this one extra read failing
   * (consistent with `affordableBaseQty`'s overall fail-open convention).
   */

  private async exchangeMaxAvailable(
    client: PrivateTradingClient,
    order: EntryOrderSnapshot,
  ): Promise<number | undefined> {
    if (!client.getMaxAvailable) return undefined;
    try {
      const r = await withTimeout(
        client.getMaxAvailable({
          exchange: client.exchange,
          marketType: 'option',
          symbol: order.symbol,
        }),
        8_000,
      );
      return r?.buy !== undefined ? Number(r.buy) : undefined;
    } catch (e) {
      console.warn(`[executor] max-avail unavailable, fall back: ${errMsg(e)}`);
      return undefined;
    }
  }

  private async affordableBaseQty(args: {
    client: PrivateTradingClient;
    order: EntryOrderSnapshot;
    px: string;
    baseQty: string;
    quote: OptionQuote;
    multiplier: number;
  }): Promise<string | 'insufficient' | undefined> {
    const { order, px, baseQty, quote, multiplier } = args;
    const price = Number(px);
    if (!(price > 0)) return undefined;

    /**
     * Two sources for the available amount, **exchange definition first**:
     *
     * (1) `getMaxAvailable` (OKX = `/account/max-avail-size`) — the
     *     exchange's own "how much settlement currency this contract can
     *     use", with multi-currency collateral, account-mode limits and used
     *     margin all included. **Only it can answer for USD-margined**:
     *     verified on an account with 5000 USDT, `getAccountMargin` reports
     *     available=5000 while OKX reports availBuy=0 for `BTC-USD_UM-…-C` —
     *     it won't let this account buy _UM options with USDT. Downsizing
     *     against 5000 would falsely conclude "affordable", and guessing the
     *     currency from balance rows is wrong too (OKX's literal settle value
     *     is `USD`, and the account has no such row at all).
     * (2) The settlement-currency balance row — an approximation valid **only
     *     for coin-margined**: premium is in the underlying coin, and both
     *     exchanges' contract metadata have settle BTC/ETH, matching the
     *     balance row name. Verified to match: OKX reports
     *     availBuy=0.99596587 for `BTC-USD-…-C`, identical to the BTC
     *     balance row.
     *
     * Neither obtainable (the exchange lacks (1) and it isn't coin-margined)
     * → don't shrink; fail-open and let the exchange's rejection close it out
     * (still failed + ALERT, with a more accurate reason).
     */
    let avail = await this.exchangeMaxAvailable(args.client, order);
    if (avail === undefined && order.settle === 'coin') {
      let balances: Balance[];
      try {
        balances = await withTimeout(args.client.getBalances(), 8_000);
      } catch (e) {
        console.warn(
          `[executor] balances unavailable, skip qty clamp: ${errMsg(e)}`,
        );
        return undefined;
      }
      const wantCcy = (order.underlying as string).toUpperCase();
      avail = balances
        .filter((b) => b.currency.toUpperCase() === wantCcy)
        .reduce((m, b) => Math.max(m, Number(b.available) || 0), 0);
    }
    /**
     * 0 is fail-open too, **including a 0 reported by the exchange itself**:
     * the close-out here is final failed (retriable:false, retrying won't
     * conjure money), far costlier than one exchange rejection. And 0 may be
     * momentary — funds just moved out and back, a jump in collateral
     * valuation. If it truly can't afford it, the next placement gets
     * rejected anyway, with the exchange's own reason text.
     */
    if (avail === undefined || !(avail > 0)) return undefined;

    /**
     * Step and minimum order size are both in base; if the chain doesn't give
     * them, fall back to 1 contract (contract multiplier)
     */
    const step =
      Number(quote.lotSize ?? 0) > 0 ? Number(quote.lotSize) : multiplier;
    const minBase =
      Number(quote.minTradeSize ?? 0) > 0 ? Number(quote.minTradeSize) : step;
    const clamped = clampBaseQtyToBalance({
      avail,
      price,
      baseQty: Number(baseQty),
      step,
      minBase,
    });
    return typeof clamped === 'number' ? decStr(clamped) : clamped;
  }

  /**
   * Follow-up after an entry is accepted (see linkEntryGroup) + shaping the
   * outcome.
   *
   * Failures **never bubble up**: all three call sites run after "the order
   * was accepted by the exchange", and a throw would be written as rejected
   * by the outer catch (a real position invisible locally from then on). But
   * it **can't close out as success either** — the original code logged one
   * ALERT and recorded the entry as done, so:
   * - Protection leg creation failed = the opened position is **unprotected
   *   forever**, with no retry task ever coming back to rescue it;
   * - timed_close linking failed = at the due time it can't find
   *   sourceOrderId and closes out as `entry_never_fired`, neither cancelling
   *   the remaining buy nor closing the filled position.
   *
   * So it now returns a **recoverable failure**: with `keepGeneration`
   * (retries reuse the same clientOrderId and reconcile via the existing
   * branch, never placing twice) and `placedLocalOrderId` (when the retry
   * budget runs out, close out as done + ALERT instead of judging the filled
   * order failed). The row stays `triggered`, and after a process restart
   * the crash-recovery branch of the DB sweep keeps retrying — that is what
   * "durable" means.
   */
  private async entryPlaced(
    row: ConditionalRow,
    account: AccountRow,
    localOrderId: string,
    px: string,
    order: EntryOrderSnapshot,
  ): Promise<ExecOutcome> {
    try {
      await this.linkEntryGroup(row, account, localOrderId, px, order);
    } catch (e) {
      console.error(
        `[ALERT][executor] entry post-work failed (will retry) order=${localOrderId}: ${errMsg(e)}`,
      );
      return {
        ok: false,
        retriable: true,
        error: `entry_link_failed: ${errMsg(e)}`,
        keepGeneration: true,
        placedLocalOrderId: localOrderId,
      };
    }
    return { ok: true, placed: true, localOrderId };
  }

  /**
   * Self-trade clearing before an entry is placed at its price: cancel our
   * own same-contract sell orders that **would cross this order** (price ≤
   * this order's price), skipping protection child orders placed by engine
   * (cancelling those would dismantle the user's TP/SL).
   *
   * **Fail-closed**: open-list lookup fails, some cancel fails, or the
   * blocker is exactly a protection order we skip — never place; back off
   * as a retriable failure and come back (price re-fetched each round). Same
   * reasoning, word for word, as api's limit STP branch: the user chose
   * "cancel first, then place"; placing anyway when clearing is incomplete
   * lets the exchange's self-trade prevention cancel the new order along
   * with that sell, while the protection leg is long done, neither restored
   * nor leaving a trace.
   */
  private async clearEntryConflicts(
    client: PrivateTradingClient,
    ref: InstrumentRef,
    row: ConditionalRow,
    px: string,
  ): Promise<
    { ok: true; canceled: number } | { ok: false; outcome: ExecOutcome }
  > {
    const retry = (error: string): { ok: false; outcome: ExecOutcome } => ({
      ok: false,
      outcome: { ok: false, retriable: true, error },
    });
    let open: Awaited<ReturnType<typeof client.getOpenOrders>>;
    try {
      open = await withTimeout(client.getOpenOrders('option'), 8_000);
    } catch (e) {
      console.warn(
        `[executor] entry stp scan failed id=${row.id}: ${errMsg(e)}`,
      );
      return retry('stp_scan_failed');
    }
    // The exemption criterion for placed protection child orders is the same
    // as api's (`orders.conditional_order_id`), **matching on both keys**:
    // before exchange_order_id is written back locally, only clientOrderId
    // matches
    const children = await childOrdersForSymbol(db, {
      exchangeAccountId: row.exchangeAccountId,
      symbol: ref.symbol,
    });
    if (children.some((c) => !c.exchangeOrderId)) {
      // Recorded locally as in flight but no exchange order id yet: can't
      // tell which one is a protection order, so cancel nothing
      return retry('protective_order_pending');
    }
    const protectiveIds = new Set(
      children
        .map((c) => c.exchangeOrderId)
        .filter((id): id is string => Boolean(id)),
    );
    const protectiveClOrdIds = new Set(children.map((c) => c.clientOrderId));
    const limit = Number(px);
    const crossing = open.filter(
      (o) =>
        o.ref.symbol === ref.symbol &&
        o.side === 'sell' &&
        o.price !== undefined &&
        Number(o.price) <= limit,
    );
    const blocking = crossing.filter(
      (o) =>
        protectiveIds.has(o.orderId) || protectiveClOrdIds.has(o.clientOrderId),
    );
    if (blocking.length) {
      console.error(
        `[ALERT][executor] entry stp blocked by protective orders id=${row.id} symbol=${ref.symbol} n=${blocking.length}`,
      );
      return retry('self_cross_protective');
    }
    let canceled = 0;
    for (const o of crossing) {
      try {
        await withTimeout(
          client.cancelOrder(ref, { orderId: o.orderId }),
          10_000,
        );
      } catch (e) {
        // OrderGone = just filled / already cancelled, the conflict resolved
        // itself; any other failure means clearing is incomplete
        if (e instanceof OrderGoneError) continue;
        console.warn(
          `[executor] entry stp cancel failed id=${row.id} exOrdId=${o.orderId}: ${errMsg(e)}`,
        );
        return retry('stp_cancel_failed');
      }
      await db
        .update(orders)
        .set({ status: 'canceled', updatedAt: new Date() })
        .where(
          and(
            eq(orders.userId, row.userId),
            // The open list came from this account's client: only write back
            // this account's local rows (#829)
            eq(orders.exchangeAccountId, row.exchangeAccountId),
            eq(orders.exchange, ref.exchange),
            eq(orders.marketType, 'option'),
            eq(orders.exchangeOrderId, o.orderId),
          ),
        )
        .catch(() => {});
      canceled += 1;
      console.log(
        `[audit] entry stp canceled id=${row.id} exOrdId=${o.orderId} symbol=${ref.symbol} px=${o.price}`,
      );
    }
    return { ok: true, canceled };
  }

  /**
   * In-group follow-up after an entry is accepted:
   * (1) template snapshot → tp/sl conditional orders (pending, activated by
   *     the first fill), anchor = order price;
   * (2) set sourceOrderId on the group's timed_close (what it closes at the
   *     due time is this order's position);
   * (3) backfill both legs' final outcome into the placed order row's
   *     orders.tpsl (same as api's immediate orders).
   */
  private async linkEntryGroup(
    row: ConditionalRow,
    account: AccountRow,
    localOrderId: string,
    px: string,
    order: EntryOrderSnapshot,
  ): Promise<void> {
    if (row.groupId) {
      await db
        .update(conditionalOrders)
        .set({
          sourceOrderId: localOrderId,
          // Every row change bumps revision +1 (same convention as monitor's
          // casUpdate): a concurrent amend CAS then misses, instead of "amend
          // succeeded but the leg had actually been moved"
          revision: sql`${conditionalOrders.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(conditionalOrders.groupId, row.groupId),
            eq(conditionalOrders.kind, 'timed_close'),
          ),
        );
      // A failure of this write **must not be swallowed** (the original only
      // warned): at closeAt the timed_close can't find sourceOrderId and
      // closes out as `entry_never_fired` — neither cancelling the remaining
      // buy nor closing the filled position, so the user's timed close
      // silently disappears. Throw to entryPlaced for a recoverable retry.
    }
    const template = order.template;
    if (!template) return;
    // If legs already exist (retry/recovery path), don't create them again —
    // but **still backfill the snapshot**: the previous round may have been
    // stuck exactly at the backfill, and returning early would leave the order
    // row at "legs' outcome unknown" forever
    const existingLegs = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.sourceOrderId, localOrderId),
        inArray(conditionalOrders.kind, ['tp', 'sl']),
      ),
      columns: { id: true },
    });

    // The legs the stored rule list has (#1491: a rule list has no
    // takeProfit / stopLoss fields — reading those would plan nothing and
    // leave the position unprotected)
    const legSources = optionStrategyLegSources(template);
    const deferred = (['takeProfit', 'stopLoss'] as const)
      .filter((leg) => legSources[leg] !== undefined)
      .map((leg) => ({ leg }));
    if (!deferred.length) {
      // A snapshot in the retired single-leg format plans as empty (#1491
      // phase ④; the phase ③ backfill converted every live one): say so
      if (isRetiredSingleLegStrategy(template))
        warnRetiredStrategy(`entry order ${localOrderId}`);
      return;
    }

    // Reference prices for cross-contract trigger sources (same as the
    // creator: underlying/spot = index, perp = perpetual).
    // The two premium-axis sources (premium / premium_last) anchor on
    // anchorPremium and **don't fetch** a reference price — the check uses
    // isPremiumAxisSource rather than `!== 'premium'` (miss one spot when a
    // new source is enabled and a premium_last leg gets skipped entirely as
    // no_ref_price = protection vanishes into thin air)
    const needs = new Set<OptionRefSource>();
    for (const d of deferred) {
      const source = legSources[d.leg] ?? 'premium';
      if (!isPremiumAxisSource(source)) needs.add(source);
    }
    const underlying = order.underlying as OptionUnderlying;
    const marketEnv = marketEnvFor(row.exchange, account.simulated);
    const refPrices: Partial<Record<OptionRefSource, string>> = {};
    if (needs.has('underlying') || needs.has('spot')) {
      try {
        const idx = await getPublicClient(
          row.exchange,
          marketEnv,
        ).getIndexPrice(underlying);
        if (needs.has('underlying')) refPrices.underlying = idx;
        if (needs.has('spot')) refPrices.spot = idx;
      } catch (e) {
        console.warn(`[executor] index ref price failed: ${errMsg(e)}`);
      }
    }
    if (needs.has('perp') || needs.has('perp_mark')) {
      try {
        const perpRef: InstrumentRef = {
          exchange: row.exchange,
          marketType: 'perp',
          symbol: optionPerpRefSymbol(row.exchange, underlying),
        };
        const perpTicker = await getPublicClient(
          row.exchange,
          marketEnv,
        ).getTicker(perpRef);
        if (needs.has('perp')) refPrices.perp = perpTicker.last;
        // A missing mark price doesn't fall back to last (same as api
        // fetchRefPrices)
        if (needs.has('perp_mark') && perpTicker.markPrice)
          refPrices.perp_mark = perpTicker.markPrice;
      } catch (e) {
        console.warn(`[executor] perp ref price failed: ${errMsg(e)}`);
      }
    }

    const { specs, skipped } = planStoredOptionStrategy(
      template,
      {
        anchorPremium: px,
        optionType: row.symbol.endsWith('-P') ? 'put' : 'call',
        refPrices,
      },
      { legs: deferred.map((d) => d.leg) },
    );
    for (const s of skipped) {
      console.error(
        `[executor] entry tpsl leg skipped order=${localOrderId} leg=${s.leg} reason=${s.reason}`,
      );
    }
    // Same judgement as audit A1: "protection missing" only when not a single
    // spec of the whole leg landed — when a staged leg skips just one stage
    // the others are still monitored, and reporting the whole leg as inactive
    // would scare the user into closing manually
    const produced = new Set(specs.map((sp) => sp.kind));
    let legs: OrderTpslSnapshot['deferred'] = deferred.map((d) => ({
      leg: d.leg,
      reason: produced.has(d.leg === 'takeProfit' ? 'tp' : 'sl')
        ? ('entry_trigger_order' as const)
        : ('rule_unusable' as const),
    }));
    let createFailed: unknown;
    try {
      if (specs.length && !existingLegs.length) {
        await db.insert(conditionalOrders).values(
          specs.map((spec) => ({
            userId: row.userId,
            exchangeAccountId: account.id,
            exchange: row.exchange,
            marketType: 'option' as const,
            symbol: row.symbol,
            kind: spec.kind,
            status: 'pending' as const,
            sourceOrderId: localOrderId,
            groupId: row.groupId ?? localOrderId,
            clientOrderId: generateClientOrderId(),
            spec,
            ...(order.expiryTs ? { expiresAt: new Date(order.expiryTs) } : {}),
          })),
        );
        console.log(
          `[audit] entry tpsl legs created order=${localOrderId} legs=${specs.map((sp) => sp.kind).join(',')}`,
        );
      }
    } catch (e) {
      // The parent order is already on the exchange, no rollback; but missing
      // protection legs must alert loudly and be recorded truthfully in the
      // snapshot
      console.error(
        `[ALERT][executor] entry tpsl legs create FAILED order=${localOrderId}: ${errMsg(e)}`,
      );
      legs = deferred.map((d) => ({
        leg: d.leg,
        reason: 'platform_create_failed' as const,
      }));
      createFailed = e;
    }
    // Backfill the order row's strategy snapshot: whether both legs ended up
    // monitored or missing, orders.tpsl is the authority
    await db
      .update(orders)
      .set({
        tpsl: entryTpslSnapshot(template, px, legs),
        updatedAt: new Date(),
      })
      .where(eq(orders.id, localOrderId));
    /**
     * Leg creation failure **must be thrown upward** (after the snapshot has
     * truthfully recorded platform_create_failed).
     *
     * The original swallowed it right here: the entry closed as done as
     * usual, so one transient DB error could leave an opened position
     * **unprotected forever** — no follow-up task ever came back to add the
     * two legs. Throwing to entryPlaced turns it into a recoverable failure
     * with backoff retries; if it truly can't be rescued, it's done + ALERT,
     * never a duplicate order.
     */
    if (createFailed) throw createFailed;
  }
}
