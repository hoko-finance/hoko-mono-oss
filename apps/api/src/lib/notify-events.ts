import type { schema } from '@hoko/db';
import {
  accountLine,
  bodyLines,
  closePnlFromSnapshot,
  emitNotification,
  exchangeChildResultLine,
  type FillProgress,
  type NotificationAccount,
  type NotifyKey,
  notificationAccount,
  notifyOrderFillInBackground,
  nt,
  type OrderFillHooks,
  optionThreadKey,
  orderThreadKey,
  type PositionThread,
  perpPositionKey,
  pnlLine,
  resolvePositionThreadKey,
  notifyOrderFill as sharedNotifyOrderFill,
} from '@hoko/notifications';
import { displaySymbol, type MarketType } from '@hoko/schemas';
import { trackEvent } from '@hoko/telemetry';
import { publishAccountEvent } from './account-events';
import { db } from './db';

/**
 * The **only** event source → notification translation layer (api side).
 *
 * Event sources (sync paths, settlement, copy trading…) just call the named
 * functions here; they don't build titles or invent dedup keys themselves.
 * Building them in scattered places ends with the same event growing
 * different `dedupe_key`s at different entry points, quietly breaking the
 * invariant "the same event is pushed only once" on some paths.
 *
 * Every function swallows exceptions: a notification failing to send must
 * never take down the sync/settlement main path.
 */

type OrderRow = typeof schema.orders.$inferSelect;

/**
 * Fill reports. Implemented in order-fill.ts of `@hoko/notifications`,
 * **shared with engine** (#428): the sync path here isn't the only writer of
 * filled quantity; whoever writes it sends, and there's only one copy of the
 * criterion and dedup key.
 *
 * Fill reports are also reported to PostHog (funnel end: the frontend's
 * `perp_order_succeeded` is success at **acceptance**, not fill). Hooked on
 * onAdvance rather than at each DB write: only the owner of the "filled
 * quantity really increased" judgment knows whether to count; at the write
 * points different paths would double count. Only non-sensitive dimensions
 * are included.
 */
const FILL_HOOKS: OrderFillHooks = {
  onAdvance: (row, fullyFilled) =>
    trackEvent(fullyFilled ? 'order_filled' : 'order_partially_filled', {
      exchange: row.exchange,
      market_type: row.marketType,
      side: row.side,
      simulated: row.simulated,
    }),
};

export type { FillProgress };

export function notifyOrderFill(
  row: OrderRow,
  next: FillProgress,
): Promise<void> {
  return sharedNotifyOrderFill(db, row, next, FILL_HOOKS);
}

/**
 * Paths that learn about fills within the request (IOC/FOK/market terminal
 * read-back, cancel/order_gone close-out, Deribit acks carrying fills)
 * **must** call this one after writing the DB; `before` is the row as it was
 * **before** the write. Not awaited: sending involves Telegram/Push round
 * trips and shouldn't be dragged into order/close requests.
 *
 * Reconciliation can't be relied on to send it later: it only scans
 * in-flight rows, and these paths write terminal state and fill quantity in
 * one go, so reconciliation never sees "0 → N" (#428: a market close
 * succeeded but no notification).
 */
export function notifyInlineFill(before: OrderRow, next: FillProgress): void {
  notifyOrderFillInBackground(db, before, next, FILL_HOOKS);
}

/**
 * Option expiry reminder. The tier (24h/4h) goes into the dedup key, one
 * reminder per tier.
 *
 * Identity is `{exchangeAccountId}:{symbol}`, **stable** — not
 * `option_positions.id`, since that table is deleted and reinserted every
 * sync and row ids change every minute. An option symbol carries its own
 * expiry date, and a symbol expires only once in its life, so this key is
 * already permanently unique without time bucketing.
 *
 * Dedup key and group key **share a source** (both built from these two
 * values), deliberately not letting callers pass each separately: passed
 * separately, the two will sooner or later drift apart at some call site,
 * and the drift results in "the expiry reminder starts its own thread" —
 * exactly the problem this version fixes.
 */
export async function notifyOptionExpiry(params: {
  userId: string;
  exchangeAccountId: string;
  symbol: string;
  bucketHours: 24 | 4;
  account: NotificationAccount;
}): Promise<void> {
  const positionKey = `${params.exchangeAccountId}:${params.symbol}`;
  await safeEmit({
    userId: params.userId,
    category: 'expiry',
    render: (lang) => ({
      title: nt(lang, 'expiry-option-expiring-about-hours-h-left', {
        hours: params.bucketHours,
      }),
      body: bodyLines(
        nt(lang, 'expiry-symbol-settles-automatically-expiry-close-early', {
          symbol: params.symbol,
        }),
        accountLine(params.account, lang),
      ),
    }),
    url: '/options',
    dedupeKey: `expiry:${positionKey}:${params.bucketHours}h`,
    /**
     * Grouped onto **that contract's thread**, the same one as fill reports
     * (see optionThreadKey).
     *
     * It used to use the `position:` namespace, reasoning that "position-level
     * events aggregate several lots and don't belong to any one order". That
     * still holds for perps (liquidation alerts go through
     * notifyLiquidationRisk), but no longer for options — option threads are
     * divided by contract rather than order in the first place, and the
     * expiry reminder is about exactly this contract.
     */
    threadKey: optionThreadKey(params.exchangeAccountId, params.symbol),
  });
}

/**
 * Display name for position side (like MARKET_LABEL: stores an entry slug,
 * translated per recipient language in render)
 */
const POSITION_SIDE_LABEL: Record<string, NotifyKey> = {
  long: 'reap-long',
  short: 'reap-short',
};

/**
 * **Positionless protection legs auto-cancelled** (see perp-plan's
 * reapPositionlessProtectionLegs).
 *
 * Why this must notify while OCO sibling reaping, also a reap, needn't: OCO
 * reaping cancels "the other one of a pair of protections the user set", the
 * user has just received the TP/SL execution notification, and the sibling
 * being voided is what they expect. This, however, cancels **an order the
 * user believes is still resting** — most likely a TP added separately later,
 * not placed together with the SL that took out the position; in the user's
 * mind they're unrelated. If the system cancels it silently, next time they
 * open the panel they'll just find that TP gone without a trace.
 *
 * The dedup key is "account × exchange order id": an order is cancelled only
 * once, and reaping itself is idempotent (once cancelled it's no longer in
 * the in-flight set), so the key is inherently one value per event.
 *
 * Grouped on the **position thread** (see thread-key.ts, "Position threads
 * for perps"), never on an order thread: the ledger row has no clue about the
 * opening order (`perp_plan_order_requests` holds only the intent snapshot
 * and clientOid), and guessing would only hang it on someone else's thread.
 * The position identity comes from the same intent snapshot (side ×
 * marginMode); when either is missing the message goes out ungrouped —
 * better one fewer reference than a wrong thread.
 *
 * A position notice: when the round it belonged to was opened outside Hoko
 * (exchange app), nothing is sent (#1346, see position-thread.ts).
 */
export async function notifyProtectionLegReaped(params: {
  userId: string;
  exchangeAccountId: string;
  exchange: string;
  /**
   * Position-level events take the account's current value (see the
   * NotificationAccount.simulated comment)
   */
  simulated: boolean;
  symbol: string;
  /** Exchange-side plan order id, goes into the dedup key */
  planOrderId: string;
  /**
   * Which side of the position this leg closes; undefined when the intent
   * snapshot can't tell
   */
  positionSide?: 'long' | 'short' | undefined;
  /**
   * Margin mode from the intent snapshot; with positionSide it names the
   * position this leg protected (the thread). undefined = unknown
   */
  marginMode?: 'cross' | 'isolated' | undefined;
  /**
   * Trigger price from the intent snapshot. Several protections may rest on
   * the same contract and side at once, and "保护单已自动撤销 · <合约>"
   * (Protection order auto-cancelled · <contract>) alone doesn't tell the
   * user which one was cancelled.
   */
  triggerPrice?: string | undefined;
}): Promise<void> {
  // The position is already flat here; its round row still names the round
  // that just ended (see perp_position_epochs). Unknown position → sent
  // ungrouped, as before: muting needs a round that is known to be external
  const round =
    params.positionSide && params.marginMode
      ? await resolvePositionThreadKey(
          db,
          perpPositionKey(
            params.exchangeAccountId,
            params.symbol,
            params.positionSide,
            params.marginMode,
          ),
        )
      : undefined;
  if (round && !round.send) return;
  const account = await notificationAccount(
    db,
    params.exchangeAccountId,
    params.exchange,
    params.simulated,
  );
  const side = params.positionSide
    ? POSITION_SIDE_LABEL[params.positionSide]
    : undefined;
  await safeEmit({
    userId: params.userId,
    category: 'tpsl',
    render: (lang) => ({
      title: nt(lang, 'reap-protective-order-auto-canceled-symbol', {
        symbol: displaySymbol(params.symbol),
      }),
      body: bodyLines(
        side
          ? nt(lang, 'reap-side-position-gone-so-reduce-only', {
              side: nt(lang, side),
            })
          : nt(lang, 'reap-there-no-position-left-contract-so'),
        params.triggerPrice
          ? nt(lang, 'reap-canceled-one-triggering-price', {
              price: params.triggerPrice,
            })
          : undefined,
        nt(lang, 'reap-left-place-would-fire-next-position'),
        accountLine(account, lang),
      ),
    }),
    url: '/perps',
    // Includes the account: exchange order ids are only unique within
    // "exchange × account"; when two exchanges' numeric ids collide, leaving
    // out the account would let one swallow the other (same definition as
    // tpsl:exchange-exec)
    dedupeKey: `tpsl:reaped:${params.exchangeAccountId}:${params.planOrderId}`,
    ...threadKeyOf(
      protectionThreadKey({
        marketType: 'perp',
        exchangeAccountId: params.exchangeAccountId,
        symbol: params.symbol,
        positionThread: round?.send ? round.threadKey : undefined,
      }),
    ),
  });
}

/**
 * "Order TTL ran out" for a plan order (or the limit child it left resting):
 * same copy as engine's notifyOrderTtlExpired, which covers rows of `orders` —
 * a plan order has none.
 */
export async function notifyPlanOrderTtlExpired(params: {
  userId: string;
  exchangeAccountId: string;
  exchange: string;
  simulated: boolean;
  symbol: string;
  /** Ledger row id: dedup key and thread */
  planRequestId: string;
  ttlMinutes: number;
  /** Set when the triggered child had filled some of it (base) */
  partial?: { filled: string; rest: string } | undefined;
}): Promise<void> {
  const account = await notificationAccount(
    db,
    params.exchangeAccountId,
    params.exchange,
    params.simulated,
  );
  await safeEmit({
    userId: params.userId,
    category: 'expiry',
    render: (lang) => ({
      title: nt(lang, 'ttl-order-expired-symbol', {
        symbol: displaySymbol(params.symbol),
      }),
      body: bodyLines(
        params.partial
          ? nt(lang, 'ttl-expired-partially-filled', {
              ttl: params.ttlMinutes,
              ...params.partial,
            })
          : nt(lang, 'ttl-expired-unfilled', { ttl: params.ttlMinutes }),
        accountLine(account, lang),
      ),
    }),
    url: '/perps',
    dedupeKey: `ttl:plan:${params.planRequestId}`,
    ...threadKeyOf(orderThreadKey(params.planRequestId)),
  });
}

/**
 * **A child order placed by the exchange on our behalf executed** (claim
 * path; see notifyClaimed in lib/claim-orders.ts).
 *
 * This fills in the only in-app area with no event source: for the TP/SL or
 * plan order the user attached when placing in Hoko, the moment it triggers
 * it's **the exchange itself** that generates an order to execute. It
 * doesn't go through engine (no notifyConditionalExecuted), and
 * reconciliation doesn't see it as "filled quantity went up" (notifyOrderFill's
 * criterion) — the claim inserts it as a terminal row in one go. The result
 * was the user feedback "止损触发但没有推送止损消息" (stop-loss triggered but
 * no stop-loss push).
 *
 * The copy splits into three forms; a vague "条件单已触发" (Conditional order
 * triggered) tells the user nothing:
 * - leg identifiable → "止损已触发" (Stop-loss triggered) / "止盈已触发"
 *   (Take-profit triggered);
 * - not identifiable but reduce-only → "保护单已触发" (Protection order
 *   triggered) (at least it's clearly a close);
 * - not even reduce-only → "计划委托已触发" (Plan order triggered) (an entry
 *   order; it opens).
 *
 * The dedup key uses the **exchange order id**: a child order is claimed only
 * once (backstopped by `orders`' unique key), so the value is inherently one
 * per event and stable across sync paths.
 */
export async function notifyExchangeTriggerExecuted(params: {
  userId: string;
  exchangeAccountId: string;
  exchange: string;
  /**
   * Order-type events take the environment frozen on the order (see
   * NotificationAccount.simulated)
   */
  simulated: boolean;
  marketType: MarketType;
  symbol: string;
  /** Exchange-side child order id, goes into the dedup key */
  exchangeOrderId: string;
  /** Which leg was hit; say nothing if unidentifiable (see inferClaimedLeg) */
  leg?: 'tp' | 'sl' | undefined;
  reduceOnly: boolean;
  /**
   * The child order's side: for reduce-only, sell = close long, buy = close
   * short; determines the PnL sign
   */
  side?: 'buy' | 'sell' | undefined;
  filledQuantity: string;
  avgFillPrice?: string | undefined;
  /**
   * The child order's exchange terminal state: terminal with 0 filled must
   * say "didn't go through"; see exchangeChildResultLine
   */
  status?: string | undefined;
  /**
   * The child order's last update time on the exchange (ms): decides whether
   * the position snapshot is old enough; see closePnlFromSnapshot
   */
  filledAt?: number | undefined;
  /**
   * Parent order found via the attached-order key: the notification goes on
   * its thread
   */
  parentOrderId?: string | undefined;
  /**
   * For perp children **without** a parent order: the position round's
   * verdict (claimedChildPositionThread) — plan orders placed on the
   * position (third key) have no order to point at, so they thread by the
   * round instead, and stay silent when the round was opened outside Hoko.
   * Ignored when parentOrderId is set: the parent is Hoko's own order, so
   * its children's notices are order-level and always go out.
   */
  positionThread?: PositionThread | undefined;
}): Promise<void> {
  const account = await notificationAccount(
    db,
    params.exchangeAccountId,
    params.exchange,
    params.simulated,
  );
  const label = params.leg
    ? params.leg === 'tp'
      ? 'cond-take-profit'
      : 'cond-stop-loss'
    : params.reduceOnly
      ? 'claim-protective-order'
      : 'cond-trigger-order';
  /**
   * Close PnL: only for reduce-only child orders (one that isn't reduce-only
   * is a plan order **opening** a position).
   * The average price comes from the local position snapshot — the claim
   * runs **before** this round's snapshot rebuild, so it reads the previous
   * round's copy. That usually predates this close, but **not guaranteed**
   * (a late claim doesn't), so the child order's fill time is passed along
   * for positionCloseBasis to judge; if undecidable, omit — never estimate.
   */
  // The caller resolves the round after this sync's snapshot commit; a
  // stop-loss that just flattened the position still finds its own round,
  // because ended rounds keep their row (see notifyClaimed)
  const round =
    params.marketType === 'perp' && !params.parentOrderId
      ? params.positionThread
      : undefined;
  if (round && !round.send) return;
  const pnl = params.reduceOnly
    ? await closePnlFromSnapshot(db, {
        exchangeAccountId: params.exchangeAccountId,
        marketType: params.marketType,
        symbol: params.symbol,
        closeSide: params.side,
        closePrice: params.avgFillPrice,
        qty: params.filledQuantity,
        filledAt: params.filledAt,
      })
    : undefined;
  const dedupeKey = `tpsl:exchange-exec:${params.exchangeAccountId}:${params.exchangeOrderId}`;
  const inserted = await safeEmit({
    userId: params.userId,
    category: 'tpsl',
    render: (lang) => ({
      title: nt(lang, 'claim-kind-triggered-symbol', {
        kind: nt(lang, label),
        symbol: displaySymbol(params.symbol),
      }),
      body: bodyLines(
        // "Executed by the exchange on your behalf" must be stated: the user
        // didn't press any button in Hoko, and the order's origin badge in
        // the panel reads exchange too; the two must agree
        exchangeChildResultLine(lang, {
          reduceOnly: params.reduceOnly,
          filledQuantity: params.filledQuantity,
          avgFillPrice: params.avgFillPrice,
          status: params.status,
        }),
        pnl ? pnlLine(pnl, lang) : undefined,
        accountLine(account, lang),
      ),
    }),
    url: params.marketType === 'perp' ? '/perps' : '/options',
    dedupeKey,
    ...threadKeyOf(
      protectionThreadKey({
        marketType: params.marketType,
        exchangeAccountId: params.exchangeAccountId,
        symbol: params.symbol,
        ...(params.parentOrderId
          ? { parentOrderId: params.parentOrderId }
          : {}),
        positionThread: round?.send ? round.threadKey : undefined,
      }),
    ),
  });
  /**
   * The page's take-profit / stop-loss sound (#2060): a reduce-only child
   * that really filled. `leg` comes from inferClaimedLeg / planIntentLeg and
   * can be unknown — then `role: null` and the page goes by the PnL sign.
   * Same id as engine's OKX plan-order claim; only the inserting side
   * pushes
   */
  if (
    inserted &&
    params.reduceOnly &&
    Number(params.filledQuantity) > 0 &&
    (params.marketType === 'perp' || params.marketType === 'option')
  ) {
    await publishAccountEvent(params.userId, {
      type: 'tpsl-fired',
      id: dedupeKey,
      accountId: params.exchangeAccountId,
      symbol: params.symbol,
      marketType: params.marketType,
      role: params.leg ?? null,
      pnl: pnl?.pnl ?? null,
      ts: Date.now(),
    });
  }
}

/**
 * Which thread a protection event (exchange-executed child order, reaped
 * leg) belongs to. Pure, exported for unit tests.
 *
 * - options: by contract, the same thread as fill reports (thread-key.ts);
 * - perps with a parent order (attached-order key found it): the parent's
 *   order thread — the opening fill is already there;
 * - perps without one (child orders of plan orders placed on the position,
 *   positionless reaps): the **position thread**. Until 2026-10-31 these went
 *   out ungrouped on the grounds that guessing an order would hang them on
 *   someone else's thread — true, but the position itself is known for
 *   certain (symbol × side × margin mode), and a user who staged several
 *   exits on one position saw each execution and the final auto-cancel as
 *   unrelated messages. It is the thread of the position's current **round**
 *   (the opening Hoko order's thread), never the bare identity: that one is
 *   shared by every position ever held in the slot;
 * - nothing known (or no round on record) → ungrouped.
 */
export function protectionThreadKey(args: {
  marketType: MarketType;
  exchangeAccountId: string;
  symbol: string;
  parentOrderId?: string;
  /**
   * The position round's thread, already resolved (resolvePositionThreadKey)
   * — the epoch is a DB read, kept out of this pure function
   */
  positionThread?: string | undefined;
}): string | undefined {
  if (args.marketType === 'option') {
    return optionThreadKey(args.exchangeAccountId, args.symbol);
  }
  if (args.parentOrderId) return orderThreadKey(args.parentOrderId);
  return args.positionThread;
}

const threadKeyOf = (threadKey: string | undefined): { threadKey?: string } =>
  threadKey ? { threadKey } : {};

/**
 * True only when the row was really inserted (not a dedupe conflict, a
 * cooldown, or a failure): the account event riding on a notification is
 * pushed only then (#2060), so a fill both api and engine claim sounds once
 */
async function safeEmit(
  event: Parameters<typeof emitNotification>[1],
): Promise<boolean> {
  try {
    return await emitNotification(db, event);
  } catch (error) {
    console.warn(
      `[notify] emit failed category=${event.category} key=${event.dedupeKey}: ${
        error instanceof Error ? error.message : error
      }`,
    );
    return false;
  }
}
