import { schema } from '@hoko/db';
import {
  accountLine,
  bodyLines,
  closePnlFromSnapshot,
  emitNotification,
  exchangeChildResultLine,
  type FillProgress,
  type NotificationAccount,
  type NotifyKey,
  type NotifyLang,
  notifyOrderFillInBackground,
  nt,
  optionThreadKey,
  orderThreadKey,
  type PositionThread,
  pnlLine,
  renderPriceAlertFired,
  resolvePositionThreadKey,
} from '@hoko/notifications';
import { closePnl, type StopLossProtection } from '@hoko/position-risk';
import {
  displaySymbol,
  isBreakevenBackstop,
  type PriceAlert,
  priceAlertChannelsOf,
  QTY_DP,
  tpslFiredRoleOfKind,
} from '@hoko/schemas';
import { trackEvent } from '@hoko/telemetry';
import { eq } from 'drizzle-orm';
import { publishAccountEvent } from './account-events';
import { db } from './db';
import { decStr } from './util';

/**
 * Event source → notification translation layer (engine side, isomorphic to
 * apps/api's same-name file).
 *
 * engine talks to the DB directly; inserting `notifications` and sending both
 * happen here, not via api. Every function swallows exceptions: a
 * notification failing to send must never crash the trigger/execution path.
 */

type OrderRow = typeof schema.orders.$inferSelect;

/**
 * Call this after engine itself writes back `orders.filled_quantity` (#428):
 * chase refresh, protective-leg activation probe, cancel read-back,
 * reconciliation claim-back, IOC partial fill…
 *
 * api's reconciliation only scans in-flight rows, with the check "filled qty
 * greater than the local row" — once engine writes the fill to the DB first,
 * api never sees that increment and the fill never gets a notification. The
 * implementation is shared with api (`@hoko/notifications` order-fill.ts) with
 * identical dedupe keys; whichever side sees it first sends.
 *
 * Pass `before` as the row **before** the DB write. Not awaited: don't make
 * the monitor loop wait seconds for a notification. Funnel counting matches
 * api (counted once, only when filled qty actually grows).
 */
export function notifyEngineOrderFill(
  before: OrderRow,
  next: FillProgress,
): void {
  notifyOrderFillInBackground(db, before, next, {
    onAdvance: (row, fullyFilled) =>
      trackEvent(fullyFilled ? 'order_filled' : 'order_partially_filled', {
        exchange: row.exchange,
        market_type: row.marketType,
        side: row.side,
        simulated: row.simulated,
      }),
  });
}

/**
 * Thread key for a conditional-order leg. **Options by instrument, everything
 * else by order**; see `@hoko/notifications` thread-key.ts for why the line is
 * drawn there; api uses the same basis (notify-events' orderThreadKey) — both
 * sides must compute identical strings, or an instrument's execution notices
 * and fill reports end up on separate threads.
 *
 * The perp path takes `groupId ?? sourceOrderId`: for tp/sl legs they are the
 * same value (groupId is the opening order id), but when a plan order (entry)
 * creates its group, groupId exists first and sourceOrderId is written back
 * only after triggering, so groupId wins. Rows with neither (shouldn't exist
 * in theory) aren't threaded — better one missing reference than threading
 * it under someone else's order.
 */
export function legThreadKey(row: {
  marketType?: string | null;
  exchangeAccountId?: string | null;
  symbol?: string | null;
  groupId?: string | null;
  sourceOrderId?: string | null;
}): string | undefined {
  if (row.marketType === 'option') {
    // Both values are required: symbol alone would merge the same instrument
    // on two of one user's accounts into one thread
    return row.exchangeAccountId && row.symbol
      ? optionThreadKey(row.exchangeAccountId, row.symbol)
      : undefined;
  }
  return orderThreadKey(row.groupId ?? row.sourceOrderId);
}

/**
 * All three tables store **message slugs** (see @hoko/notifications i18n.ts):
 * module-level constants can't be translated per recipient language, so
 * translation is deferred to render.
 */
const KIND_LABEL: Record<string, NotifyKey> = {
  tp: 'cond-take-profit',
  sl: 'cond-stop-loss',
  entry: 'cond-trigger-order',
  timed_close: 'cond-scheduled-close',
  // Not a table kind: the breakeven backstop is an `sl` row whose spec role
  // says it's the breakeven rule's own stop (#1488). Callers pass it via
  // notifyKindOf so the push names it instead of "Stop-loss" — the user set
  // no stop for that part of the position and would not recognise one
  breakeven_backstop: 'cond-breakeven-backstop',
};

/**
 * The `kind` the notifications above label a row with: the table kind,
 * except the breakeven backstop (#1488). Only feeds KIND_LABEL; `entry`
 * checks on the result are unaffected.
 */
export function notifyKindOf(row: { kind: string; spec: unknown }): string {
  return isBreakevenBackstop(row.spec) ? 'breakeven_backstop' : row.kind;
}

/**
 * Failure reason code → a sentence the user understands. **Allowlist only**;
 * no match means no reason is written.
 *
 * Upstream error text (the `errMsg(err)` path) must never enter the
 * notification body: it may carry the exchange's raw string, which has
 * contained account fragments and internal identifiers. The exact code stays
 * in `conditional_orders.error` and the ALERT log; debug from those two.
 * Same basis as [[sync-receipt-error-detail]].
 */
const FAIL_REASON_TEXT: Record<string, NotifyKey> = {
  no_position: 'fail-no-position',
  // position_gone is the finalization code for a perp protective leg after
  // "several consecutive live position checks found no position on this side"
  // (monitor's failOrRetry), and it **does reach notifications** — when it was
  // missing from this table, users got the fallback "交易所未接受这笔委托"
  // (The exchange did not accept this order), while the truth was the
  // position had long been gone
  position_gone: 'fail-no-position',
  nothing_closable: 'fail-nothing-closable',
  close_locked: 'fail-close-locked',
  close_lock_lost: 'fail-close-lock-lost',
  price_band_blocked: 'fail-price-band-blocked',
  meta_unavailable: 'fail-meta-unavailable',
  no_liquidity: 'fail-no-liquidity',
  // The book read failed (rate limit / timeout), not an empty book
  book_unavailable: 'fail-book-unavailable',
  no_mark: 'fail-no-mark',
  no_multiplier: 'fail-no-multiplier',
  insufficient_balance: 'fail-insufficient-balance',
  invalid_limit_price: 'fail-invalid-limit-price',
  custom_price_missing: 'fail-custom-price-missing',
  price_option_missing: 'fail-price-option-missing',
  contract_expired: 'fail-contract-expired',
  contract_not_found: 'fail-contract-not-found',
  no_trade_permission: 'fail-no-trade-permission',
  market_circuit_open: 'fail-market-circuit-open',
  persist_failed: 'fail-persist-failed',
  attempt_id_burnt: 'fail-attempt-id-burnt',
  // Pre-write read timed out (#560): the order definitely wasn't sent (not an
  // unknown outcome); the next round resends under a new generation
  pre_write_timeout: 'fail-pre-write-timeout',
  entry_cancel_failed: 'fail-entry-cancel-failed',
  source_cancel_failed: 'fail-source-cancel-failed',
  source_fill_unverified: 'fail-source-fill-unverified',
  // Exchange reported the order gone at cancel time (#547): most likely
  // filled, so don't call it "已撤销" (canceled)
  source_gone_unverified: 'fail-source-gone-unverified',
  ioc_fill_unverified: 'fail-ioc-fill-unverified',
  // The close order from a previous trigger with unknown outcome was claimed
  // back this time, but the source order filled further meanwhile (#547)
  carried_short: 'fail-carried-short',
  // Same as above, but that order is still resting and must be canceled
  // before topping up the close; the cancel wasn't verified (#579): cancel
  // again next round
  carried_resting_unverified: 'fail-carried-resting-unverified',
  execute_threw: 'fail-execute-threw',
  entry_in_flight_timeout: 'fail-entry-in-flight-timeout',
  // The market order filled only partly and the top-up didn't fill fully
  // either: the filled part gets its own fill notification; here we make
  // clear it's "not zero filled" — falling into the fallback "交易所未接受"
  // (Not accepted by the exchange) would make users think the position is
  // untouched
  ioc_partial: 'fail-ioc-partial',
  ack_unknown: 'fail-ack-unknown',
};

/**
 * Wording reserved for the **terminal** notice (keepMonitoring=false);
 * covers only codes whose "mid-retry" and "terminal" phrasing must differ.
 *
 * The three "fill qty unverified" codes (the two `*_fill_unverified` and
 * `source_gone_unverified`) mean "not read this round, wait for the next"
 * mid-retry, so the copy saying "等待重查" (awaiting re-check) is true; but
 * once retries are exhausted timed_close / entry finalize as failed, and
 * saying "awaiting re-check" then is a lie (#520) — no path will come back to
 * re-check, and the position may already have been bought. The terminal
 * notice's second line already says "该条件单已停止，请手动检查持仓" (This
 * conditional order has stopped; please check your position manually), so
 * here the reason just becomes "已放弃" (abandoned). Panel rows (web
 * conditional-rows' FAIL_REASON_TEXT) only show a reason for terminal rows,
 * and for these codes use the terminal sentence from here.
 */
const FAIL_REASON_TEXT_FINAL: Record<string, NotifyKey> = {
  source_fill_unverified: 'fail-source-fill-unverified-final',
  source_gone_unverified: 'fail-source-gone-unverified-final',
  ioc_fill_unverified: 'fail-ioc-fill-unverified-final',
};

/**
 * The **code** of a failure reason: for strings with a tail like
 * `ack_unknown: <raw text>` or `ioc_partial:0.3/1`, take the part before the
 * colon. Copy lookup and dedupe both go by code — looking up by raw text
 * falls into the fallback sentence, and deduping by raw text makes every
 * occurrence a new reason.
 */
export function failureCode(reason: string): string {
  const i = reason.indexOf(':');
  return (i < 0 ? reason : reason.slice(0, i)).trim();
}

/**
 * Suppression window for execution-failure notifications.
 *
 * One trigger can fail up to 5 times internally (backoff 2s/5s/15s/60s);
 * after failure finalization a tp/sl leg returns to active monitoring, and if
 * the market hasn't moved away it triggers and fails again. The first notice
 * already tells the user "this protection didn't land"; every later one
 * repeats the same thing.
 */
const FAIL_COOLDOWN_MS = 30 * 60_000;

/**
 * TP/SL (and plan order / scheduled close) **executed**.
 *
 * Hooked after the order has actually been sent on the user's behalf
 * (`ExecOutcome.placed`), not at trigger time. It used to be "notify as soon
 * as the CAS to triggered succeeds" with copy saying "executing" — but
 * execution could fail, retry for a minute, or end up placing nothing, and
 * the user heard nothing further after that notice and had to check the list
 * themselves. Now it **reports only results**: one for success, one for
 * failure (with window suppression).
 *
 * The dedupe key includes `localOrderId`: whole-leg protection can "execute
 * once → keep monitoring → execute again" while the opening order is still
 * in flight (see monitor's sourceStillOpen); each time really places an
 * order and is its own event, while a crash replay can't conjure a new order
 * id, so it never double-notifies.
 */
export async function notifyConditionalExecuted(params: {
  userId: string;
  /**
   * The leg's account: names the account event (#2060). Absent = no event
   * (old call sites), the notification goes out as before
   */
  exchangeAccountId?: string | undefined;
  conditionalId: string;
  revision: number;
  kind: string;
  symbol: string;
  localOrderId: string;
  triggerPrice?: number | undefined;
  /**
   * This leg's real fill qty; usually empty when a limit leg is accepted =
   * resting, unfilled
   */
  filledBase?: string | undefined;
  /**
   * Order is on the exchange, but follow-up work (attaching protective legs /
   * linking the scheduled close) didn't get done
   */
  postWorkFailed?: boolean | undefined;
  /**
   * Average fill price of this close (absent when a limit leg is accepted but
   * unfilled)
   */
  avgFillPrice?: string | undefined;
  /**
   * Position average price and side just **before** the close: the basis for
   * exchange-definition PnL, see closePnl
   */
  entryPrice?: string | undefined;
  positionSide?: 'long' | 'short' | undefined;
  /**
   * Leverage from the same pre-close position: used only for ROE; when absent
   * only the price change is written
   */
  leverage?: number | undefined;
  /**
   * Row market type: perp legs land on /perps (defaults to option for
   * compatibility with old call sites)
   */
  marketType?: 'option' | 'perp' | 'spot' | undefined;
  /** Thread key (see legThreadKey); none means not threaded */
  threadKey?: string | undefined;
  account: NotificationAccount;
}): Promise<void> {
  // A kind outside the table prints the code itself — better than the whole
  // notification failing to send
  const label = KIND_LABEL[params.kind];
  const filled = Number(params.filledBase ?? 0);
  /**
   * Total order qty: only to tell "was it just partly filled". When a GTC
   * limit leg partly fills on placement, writing only "已成交 0.3" (Filled
   * 0.3) reads as already exited, while the rest still rests on the book. If
   * it can't be read, fall back to the old copy.
   */
  const total =
    filled > 0
      ? await db.query.orders
          .findFirst({
            columns: { quantity: true },
            where: eq(schema.orders.id, params.localOrderId),
          })
          .then((r) => Number(r?.quantity ?? Number.NaN))
          .catch(() => Number.NaN)
      : Number.NaN;
  const partial = Number.isFinite(total) && filled < total * 0.999;
  /**
   * "How much this one made". Only **closing** legs have PnL — `entry` (plan
   * order) opens a position, and computing a number for it would be nonsense.
   * The other three (tp / sl / timed_close) all close.
   *
   * If it can't be computed it isn't shown (non-USD quoted, no fill, position
   * average price not found); see closePnl's four preconditions. Never
   * substitute the trigger price for the fill price to make up a number: for
   * a resting, unfilled limit leg that is **PnL that never happened**, and the
   * user would take it as already banked.
   */
  const pnl =
    params.kind === 'entry' || !params.positionSide
      ? undefined
      : closePnl({
          ref: {
            marketType: params.marketType ?? 'option',
            symbol: params.symbol,
          },
          positionSide: params.positionSide,
          entryPrice: params.entryPrice,
          closePrice: params.avgFillPrice,
          qty: params.filledBase,
          leverage: params.leverage,
        });
  const dedupeKey = `tpsl:done:${params.conditionalId}:${params.revision}:${params.localOrderId}`;
  const inserted = await safeEmit({
    userId: params.userId,
    category: 'tpsl',
    render: (lang) => {
      // "已成交" (filled) and "已挂出" (placed) must be kept apart: a GTC
      // limit leg returns on acceptance and may have filled nothing; calling
      // it "filled" makes the user think they've exited (same check as
      // monitor's breakeven ratchet)
      const result = partial
        ? nt(lang, 'cond-filled-quantity-total-rest-still-book', {
            quantity: params.filledBase,
            total: decStr(total),
          })
        : filled > 0
          ? nt(lang, 'cond-filled-quantity', { quantity: params.filledBase })
          : nt(lang, 'cond-order-placed-waiting-fill');
      return {
        title: nt(lang, 'cond-kind-executed-symbol', {
          kind: label ? nt(lang, label) : params.kind,
          symbol: displaySymbol(params.symbol),
        }),
        body: bodyLines(
          params.triggerPrice !== undefined
            ? nt(lang, 'cond-trigger-price-result', {
                // A bare number gets its float tail printed by interpolate's
                // String() (#399)
                price: decStr(params.triggerPrice),
                result,
              })
            : nt(lang, 'cond-result-sentence', { result }),
          pnl ? pnlLine(pnl, lang) : undefined,
          params.postWorkFailed
            ? nt(lang, 'cond-tp-sl-could-not-attached-order')
            : undefined,
          accountLine(params.account, lang),
        ),
      };
    },
    // Landing page by row market type: option legs go to /options, perp
    // platform legs to /perps (the executor already dispatches by marketType,
    // see ConditionalExecutor)
    url: params.marketType === 'perp' ? '/perps' : '/options',
    dedupeKey,
    ...(params.threadKey ? { threadKey: params.threadKey } : {}),
  });
  /**
   * The page's take-profit / stop-loss sound (#2060): a real fill only — a
   * limit leg accepted but resting hasn't closed anything yet, and a chime
   * there would read as "done". Entry / timed close aren't TP / SL
   */
  const role = tpslFiredRoleOfKind(params.kind);
  const marketType = params.marketType ?? 'option';
  if (
    inserted &&
    filled > 0 &&
    role &&
    params.exchangeAccountId &&
    (marketType === 'perp' || marketType === 'option')
  ) {
    await publishAccountEvent(params.userId, {
      type: 'tpsl-fired',
      id: dedupeKey,
      accountId: params.exchangeAccountId,
      symbol: params.symbol,
      marketType,
      role,
      pnl: pnl?.pnl ?? null,
      ts: Date.now(),
    });
  }
}

/**
 * Plan order **voided on expiry**: still untriggered when the contract
 * expires, so engine finalizes the row as expired.
 *
 * Kept separate from "execution failed" because it never executed — no order
 * was rejected, no reason to give; the entry the user set just silently
 * disappears. This path used to be entirely silent (finalization only wrote
 * the DB and logged), and voided rows aren't in the panel's visible status
 * set (`listConditionalOrders`' VISIBLE_STATUSES), so the user got no
 * notification and couldn't find the row later, and would assume they never
 * placed it.
 *
 * **entry only**: tp/sl legs finalizing with contract expiry is a normal
 * ending (expiry settles the contract; the protective leg has nothing left to
 * protect), and announcing it for every expiring option is pure noise.
 * Scheduled close likewise — its close time must fall before expiry (api's
 * close_at_after_expiry guards that), so actually expiring untriggered means
 * the position was long gone, and the user should get the settlement notice,
 * not this.
 *
 * The dedupe key has no revision: a row expires only once, `expired` is
 * terminal and the finalization path is status-conditioned, so a rescan after
 * restart won't send it again.
 */
export async function notifyConditionalExpired(params: {
  userId: string;
  conditionalId: string;
  kind: string;
  symbol: string;
  /**
   * This row's trigger price (spec.trigger.price); absent for price-less rows
   * such as scheduled ones
   */
  triggerPrice?: string | undefined;
  marketType?: 'option' | 'perp' | 'spot' | undefined;
  threadKey?: string | undefined;
  account: NotificationAccount;
}): Promise<void> {
  // A kind outside the table prints the code itself — better than the whole
  // notification failing to send
  const label = KIND_LABEL[params.kind];
  await safeEmit({
    userId: params.userId,
    category: 'tpsl',
    render: (lang) => ({
      title: nt(lang, 'void-kind-expired-symbol', {
        kind: label ? nt(lang, label) : params.kind,
        symbol: displaySymbol(params.symbol),
      }),
      body: bodyLines(
        params.triggerPrice !== undefined
          ? nt(lang, 'void-contract-has-expired-trigger-price-price', {
              price: params.triggerPrice,
            })
          : nt(lang, 'void-contract-has-expired-trigger-condition-never'),
        nt(lang, 'void-order-void-not-placed'),
        accountLine(params.account, lang),
      ),
    }),
    url: params.marketType === 'perp' ? '/perps' : '/options',
    dedupeKey: `tpsl:expired:${params.conditionalId}`,
    ...(params.threadKey ? { threadKey: params.threadKey } : {}),
  });
}

/**
 * **Order time-in-force expired**: engine canceled the part still unfilled
 * at the deadline.
 *
 * The PRD promises "auto-cancel when unfilled within the validity period
 * **and notify the user**", yet this cancel path used to only write the DB
 * and log — a resting order would vanish while the user wasn't looking at
 * the panel; they were never told, and later saw just an "已过期" (Expired)
 * row in order history.
 *
 * ## Category is `expiry`
 * No new category: adding one means changing `NOTIFICATION_CATEGORIES`, the
 * `hoko` DB enum (a migration) and the frontend settings page together, and
 * "expiry" already covers this. The settings label therefore changed from
 * "期权到期提醒" (Option expiry reminders) to wording that covers both.
 *
 * ## Only the user's own orders; the check is `conditionalOrderId`, not
 * `origin`
 * Protective child orders engine sends on the user's behalf carry an
 * internal TTL (`CONDITIONAL_LIMIT_TTL_MINUTES`) and, on expiry, are revived
 * by `rearmAfterLegExpired` to keep monitoring — telling the user "your
 * order's validity expired" is both noise and a different message from
 * "protection is gone". And `orders.origin` **can't tell** these apart:
 * engine's own inserts never set it and get `.default('user')` (api's
 * `toActivityOrder` likewise derives `engine` on the fly from
 * `conditional_order_id`). The filtering happens in the caller (`ttlScan`).
 *
 * ## Fill qty must be stated separately
 * "Canceled" doesn't mean "nothing filled": a GTC limit order has quite
 * possibly partly filled before expiry, and only the rest was canceled.
 * Sending "未成交，已撤销" (Unfilled, canceled) to a user who has built half a
 * position would make them think they're flat right now.
 *
 * The dedupe key carries only the order id: an order expires only once,
 * `expired` is terminal, and a rescan after restart won't send it again.
 */
export async function notifyOrderTtlExpired(params: {
  userId: string;
  /** hoko.orders.id */
  orderId: string;
  symbol: string;
  marketType: 'option' | 'perp' | 'spot';
  /** This order's declared validity period (minutes) */
  ttlMinutes: number;
  /** Filled qty before cancel (in base). 0 / absent = nothing filled */
  filledBase?: string | undefined;
  /**
   * Total order qty (in base): minus filled qty gives the canceled portion
   */
  quantity: string;
  /**
   * For threading (option threads are keyed "account + instrument"; see the
   * split in thread-key.ts)
   */
  exchangeAccountId: string;
  account: NotificationAccount;
}): Promise<void> {
  const filledNum = Number(params.filledBase ?? 0);
  /**
   * Both filled and remaining qty go through `decStr`; **never put a bare
   * Number into copy**: `0.0003 − 0.0001` in floating point is
   * `0.00019999999999999998`, and these two numbers go straight to the user.
   * decStr first does toPrecision(15) to wipe the binary noise, then strips
   * trailing zeros (smoke test scenario 3 caught exactly this).
   */
  const filled = decStr(filledNum);
  // Subtraction pushes the error into significant digits; truncate to the
  // quantity precision (#399, see QTY_DP)
  const rest = decStr(Number(params.quantity) - filledNum, QTY_DP);
  /**
   * The thread key is **computed here, not passed by the caller**: it comes
   * from the same identity as the dedupe key; passed separately, the two
   * would sooner or later get out of step at some call site, and the result
   * is "the TTL notice starts its own thread" (exactly the bug recorded in
   * notifyOptionExpiry's comment). Same split as legThreadKey: options by
   * instrument, everything else by order.
   */
  const threadKey =
    params.marketType === 'option'
      ? optionThreadKey(params.exchangeAccountId, params.symbol)
      : orderThreadKey(params.orderId);
  await safeEmit({
    userId: params.userId,
    category: 'expiry',
    render: (lang) => ({
      title: nt(lang, 'ttl-order-expired-symbol', {
        symbol: displaySymbol(params.symbol),
      }),
      body: bodyLines(
        filledNum > 0
          ? nt(lang, 'ttl-expired-partially-filled', {
              ttl: params.ttlMinutes,
              filled,
              rest,
            })
          : nt(lang, 'ttl-expired-unfilled', {
              ttl: params.ttlMinutes,
            }),
        accountLine(params.account, lang),
      ),
    }),
    url: params.marketType === 'perp' ? '/perps' : '/options',
    dedupeKey: `ttl:${params.orderId}`,
    ...(threadKey ? { threadKey } : {}),
  });
}

/**
 * TP/SL (and plan order / scheduled close) **execution failed**.
 *
 * Sent once, only when the retry budget is exhausted or the rejection is
 * non-retryable — the backoff retries in between usually self-heal within
 * seconds, and notifying each one is crying wolf. `keepMonitoring`
 * distinguishes two outcomes: the leg returns to active and keeps guarding,
 * or this protection is gone for good (then the user must handle the
 * position themselves right away).
 *
 * The suppression window prefix **stops at conditionalId**, without
 * revision: failing again after the user edits the spec is, to them, still a
 * repeat of the same thing.
 */
export async function notifyConditionalFailed(params: {
  userId: string;
  conditionalId: string;
  revision: number;
  kind: string;
  symbol: string;
  reason: string;
  keepMonitoring: boolean;
  /**
   * Row market type: perp legs land on /perps (defaults to option for
   * compatibility with old call sites)
   */
  marketType?: 'option' | 'perp' | 'spot' | undefined;
  /**
   * This trigger's price: one instrument may carry TP and SL at once, even
   * several staged TP tiers, and "止盈执行失败 · <合约>" (TP failed ·
   * <instrument>) alone can't tell which leg it was
   */
  triggerPrice?: number | undefined;
  /** Thread key (see legThreadKey); none means not threaded */
  threadKey?: string | undefined;
  account: NotificationAccount;
}): Promise<void> {
  // A kind outside the table prints the code itself — better than the whole
  // notification failing to send
  const label = KIND_LABEL[params.kind];
  const code = failureCode(params.reason);
  const why =
    (!params.keepMonitoring ? FAIL_REASON_TEXT_FINAL[code] : undefined) ??
    FAIL_REASON_TEXT[code];
  // Bucketing only makes duplicate calls at the same instant yield the same
  // key; the real suppression is the cooldown
  const bucket = Math.floor(Date.now() / FAIL_COOLDOWN_MS);
  /**
   * The terminal notice (keepMonitoring=false: protection is gone) **skips
   * the suppression window**: it is a different thing from "still monitoring,
   * will keep trying". With a shared prefix, a "still monitoring" notice
   * within 30 minutes followed by the leg being hard-rejected and finalized
   * as failed would have "已停止，请手动检查持仓" (Stopped; please check your
   * position manually) silently swallowed by the window — the last thing the
   * user sees is still "monitoring", while that protection is actually gone.
   * The terminal notice happens only once per revision, so its dedupe key
   * needs no bucket.
   */
  const final = !params.keepMonitoring;
  await safeEmit({
    userId: params.userId,
    category: 'tpsl',
    render: (lang) => {
      const reason = why
        ? nt(lang, 'cond-reason-reason', { reason: nt(lang, why) })
        : nt(lang, 'cond-exchange-did-not-accept-order');
      return {
        title: nt(lang, 'cond-kind-failed-symbol', {
          kind: label ? nt(lang, label) : params.kind,
          symbol: displaySymbol(params.symbol),
        }),
        body: bodyLines(
          params.triggerPrice !== undefined
            ? nt(lang, 'cond-trigger-price-why', {
                price: decStr(params.triggerPrice),
                why: reason,
              })
            : reason,
          params.keepMonitoring
            ? nt(lang, 'cond-monitoring-continues-try-again-keep-eye')
            : nt(lang, 'cond-conditional-order-has-stopped-please-check'),
          accountLine(params.account, lang),
        ),
      };
    },
    url: params.marketType === 'perp' ? '/perps' : '/options',
    dedupeKey: final
      ? `tpsl:fail-final:${params.conditionalId}:${params.revision}`
      : `tpsl:fail:${params.conditionalId}:${params.revision}:${bucket}`,
    ...(final
      ? {}
      : {
          cooldown: {
            keyPrefix: `tpsl:fail:${params.conditionalId}:`,
            windowMs: FAIL_COOLDOWN_MS,
          },
        }),
    ...(params.threadKey ? { threadKey: params.threadKey } : {}),
  });
}

/**
 * "The stop-loss you placed can't save this position right now" — names the
 * **most severe** reason.
 *
 * Used only when protection is **not effective** (`effective` false). A naked
 * position (`none`) and not-read (`unknown`) get no line: the former has no
 * stop-loss to name, and for the latter we don't even know whether one
 * exists — insisting "your stop-loss has a problem" would be made up. In
 * those cases the user gets the original alert.
 *
 * A new `StopLossFlaw` value must get a line of copy here, or that reason
 * silently disappears (falls into default, and the user only sees "margin is
 * almost gone" without knowing why the stop-loss doesn't count).
 */
function protectionFlawLine(
  lang: NotifyLang,
  protection: StopLossProtection,
): string | undefined {
  // flaws are already sorted by severity, descending (see
  // @hoko/position-risk FLAW_SEVERITY)
  switch (protection.flaws[0]) {
    case 'wrong_side':
      return nt(lang, 'liq-stop-loss-sits-far-side-liquidation');
    case 'too_close':
      return nt(lang, 'liq-stop-loss-so-close-liquidation-price');
    case 'limit_execution':
      return nt(lang, 'liq-stop-loss-executes-limit-order-which');
    case 'paused':
      return nt(lang, 'liq-stop-loss-currently-paused-not-fire');
    case 'partial_coverage':
      return nt(lang, 'liq-stop-loss-covers-only-about-covered', {
        covered: (protection.coveredPct ?? 0).toFixed(0),
      });
    case 'already_passed':
      return nt(lang, 'liq-price-has-already-crossed-stop-loss');
    default:
      return undefined;
  }
}

/**
 * Liquidation price alert. Dedupe key = position identity + bucket + calendar
 * day (UTC).
 *
 * **Buckets** (margin buffer used 50/70/85, plus an absolute fallback bucket
 * 100 at <2% from liquidation) rather than "one per breach": once inside a
 * threshold, price tends to stay there for a long time, and pushing every
 * round would flood the user's notification tray when the first one already
 * told them. Bucketing means it rings again only when "things got worse" —
 * exactly the moment worth another look. Oscillating within one bucket
 * doesn't re-alert; that's deliberate.
 *
 * Switching bucket values from the old 15/10/5 to 50/70/85/100 **needs no
 * migration**: the dedupe key already carries the bucket value, the old and
 * new sets don't overlap, and old rows just stay as history without blocking
 * the first notice of a new bucket.
 *
 * **Position identity can't be `perp_positions.id`**: that table is
 * delete-and-reinsert on every sync, so row ids change every 60s, and using
 * one as a dedupe key means no dedupe (every round is a "new event"). The
 * truly stable identity is the unique index
 * `(exchange_account_id, symbol, side, margin_mode)`, assembled and passed in
 * by the caller.
 *
 * The **calendar day** is the re-arm switch: dedupe rows are permanent, so
 * deduping only on position + bucket would mean a user who closes and
 * reopens the same side never gets alerted again. With UTC-day buckets the
 * worst case is one fewer alert for a position reopened the same day, and
 * each position is disturbed at most 4 times a day (three buckets + the
 * absolute fallback).
 *
 * **Positions with an effective stop-loss are downgraded to one a day**
 * (`protection.effective`; check in `@hoko/position-risk`'s
 * stopLossProtection). The downgrade isn't about "is a stop-loss attached"
 * but "can it actually save the position" — stop-losses on the far side of
 * the liquidation price, covering only 30%, executing as limit, or paused
 * don't count: those still report every bucket and name the reason in the
 * body; an unreadable `perp_positions.tpsl` (NULL) likewise reports every
 * bucket (fail-open, see Issue #280).
 */
export async function notifyLiquidationRisk(params: {
  userId: string;
  /**
   * Stable position identity:
   * `{exchangeAccountId}:{symbol}:{side}:{marginMode}`
   */
  positionKey: string;
  symbol: string;
  bucketPct: number;
  distancePct: number;
  /**
   * How much of the margin buffer is used (fraction of the entry →
   * liquidation price distance already traveled). **The subject of the body**
   * — "距爆仓约 4.7%" (about 4.7% from liquidation) looks scary at 10x and
   * harmless at 3x, exactly backwards; "缓冲已消耗 70%" (70% of buffer used)
   * means the same thing at any leverage.
   *
   * Absent in only one case: a dirty entry price makes it uncomputable; then
   * only the absolute fallback bucket can be reporting, and the body falls
   * back to stating just the distance (so that copy still has a call site and
   * isn't orphaned).
   */
  bufferUsedPct?: number;
  liquidationPrice: string;
  /**
   * The verdict on "can this position's stop-loss save it"
   * (@hoko/position-risk).
   *
   * Absent = the caller didn't evaluate (smoke scripts, old call sites);
   * rendered and deduped as **unprotected** — the same direction as "tpsl
   * unreadable", fail-open.
   */
  protection?: StopLossProtection;
  account: NotificationAccount;
}): Promise<void> {
  // A position Hoko didn't open gets no liquidation alert (#1346)
  const round = await resolvePositionThreadKey(db, params.positionKey);
  if (!round.send) return;
  const day = new Date().toISOString().slice(0, 10);
  const used = params.bufferUsedPct;
  /**
   * Downgraded tier: effective protection rings only once, at the most severe
   * bucket (bucketing is decided by the caller; this only handles rendering
   * and dedupe).
   *
   * **No downgrade** without a trigger price: "your stop-loss is at X" in the
   * body is the entire justification for the downgrade, so without X there's
   * no reason to send less. The check itself guarantees the value exists when
   * `effective` is true; the extra guard is here because if the two ever
   * drift apart, the drift results in silence.
   */
  const stopPrice =
    params.protection?.triggerPrice !== undefined
      ? decStr(params.protection.triggerPrice)
      : undefined;
  const degraded =
    params.protection?.effective === true && stopPrice !== undefined;
  await safeEmit({
    userId: params.userId,
    category: 'liq',
    render: (lang) => ({
      title: nt(lang, 'liq-liquidation-warning-symbol', {
        symbol: displaySymbol(params.symbol),
      }),
      body: bodyLines(
        used === undefined
          ? nt(lang, 'liq-current-price-about-distance-from-liquidation', {
              distance: params.distancePct.toFixed(1),
              price: params.liquidationPrice,
            })
          : nt(lang, 'liq-about-used-margin-buffer-used-up', {
              used: used.toFixed(0),
              distance: params.distancePct.toFixed(1),
              price: params.liquidationPrice,
            }),
        degraded
          ? nt(lang, 'liq-stop-loss-price-full-size-market', {
              price: stopPrice,
            })
          : params.protection
            ? protectionFlawLine(lang, params.protection)
            : undefined,
        // Omitted when protection holds: the user already did what they
        // should; nagging again is noise
        degraded ? undefined : nt(lang, 'liq-add-margin-reduce-position'),
        accountLine(params.account, lang),
      ),
    }),
    url: '/perps',
    /**
     * Two dedupe key namespaces that **must not be merged**: if the downgraded
     * tier shared the normal tier's keys, a position whose protection then
     * fails would be swallowed because "bucket 85 was already sent today" —
     * exactly when it most needs to ring.
     *
     * The downgraded key has no bucket: downgrading means "send only once"
     * (see LIQUIDATION_PROTECTED_BUCKET); including the bucket would send one
     * at 85 and another at the absolute fallback 100. It can't collide with
     * normal keys: that segment of a normal key is the start of positionKey
     * (a uuid), which can never be `sl`.
     */
    dedupeKey: degraded
      ? `liq:sl:${params.positionKey}:${day}`
      : `liq:${params.positionKey}:${params.bucketPct}:${day}`,
    // Position-level events **don't join order threads**: they say "this
    // position is in danger", not a follow-up on some order, and filing them
    // under an opening fill would read as nonsense. Repeated alerts for one
    // position form their own thread — per round of the position, under
    // the Hoko order that opened it, so a reopened short doesn't quote the
    // last one's alerts (see perp_position_epochs)
    ...(round.threadKey ? { threadKey: round.threadKey } : {}),
  });
}

/**
 * How often, at most, the wrong-side notice is sent (per position).
 *
 * The fingerprint in the dedupe key is the half that **allows** re-alerting
 * (a changed config or the liquidation price moving to another grid cell is
 * a new event); this window is the half that **caps** it: a cross position's
 * liquidation price keeps drifting with account balance and other positions,
 * and however coarse the fingerprint, it can drift several cells a day while
 * the user is looking at the same misconfiguration. 6 hours balances "don't
 * spam" against "re-alert if it's fixed and then broken again".
 *
 * The cost, recorded here: a notice suppressed in the window **doesn't even
 * land in the in-app list** (see NotificationEvent's cooldown). Acceptable
 * because it describes a persistent state — it won't "pass and be gone for
 * good"; the next evaluation reaches the same verdict.
 */
const WRONG_SIDE_COOLDOWN_MS = 6 * 60 * 60_000;

/**
 * "Your stop-loss sits on the far side of the liquidation price" (Issue
 * #281).
 *
 * A **different thing** from the liquidation alert, hence a separate event
 * rather than an extra line in that body: wrong side is orthogonal to "risk
 * moved up a bucket", and holds just the same when the position is still 60%
 * from liquidation and no bucket has fired — that's when sending it matters,
 * while the user has time to fix the price calmly. Check in
 * `wrongSideStopLosses`.
 *
 * Category stays `liq`: the do-not-disturb exemption applies word for word
 * (money is about to vanish), and users have a single switch for
 * "liquidation-related"; a second category would only leave them unsure
 * which to turn off.
 */
export async function notifyStopLossWrongSide(params: {
  userId: string;
  /**
   * Stable position identity:
   * `{exchangeAccountId}:{symbol}:{side}:{marginMode}`
   */
  positionKey: string;
  symbol: string;
  side: 'long' | 'short';
  /**
   * Trigger prices of the wrong-side stop-losses (formatted, ascending).
   *
   * **Must appear in the body together with the liquidation price**: saying
   * only "your stop-loss is on the wrong side" leaves the user not knowing
   * which one (staged stop-losses have several) or which way and how far to
   * move it.
   */
  triggerPrices: string[];
  liquidationPrice: string;
  /**
   * Dedupe fingerprint (trigger prices + liquidation price grid cell); see
   * wrongSideStopLossDecision
   */
  fingerprint: string;
  account: NotificationAccount;
}): Promise<void> {
  // Same rule as the liquidation alert: rounds opened outside Hoko are mute
  const round = await resolvePositionThreadKey(db, params.positionKey);
  if (!round.send) return;
  const day = new Date().toISOString().slice(0, 10);
  await safeEmit({
    userId: params.userId,
    category: 'liq',
    render: (lang) => ({
      title: nt(lang, 'wrong-sl-stop-loss-wrong-side-liquidation-symbol', {
        symbol: displaySymbol(params.symbol),
      }),
      body: bodyLines(
        nt(lang, 'wrong-sl-stop-loss-triggers-trigger-but-position', {
          // Separator follows the language: the ideographic comma for
          // Chinese, comma + space for English
          trigger: params.triggerPrices.join(lang === 'en' ? ', ' : '、'),
          liq: params.liquidationPrice,
        }),
        params.side === 'long'
          ? nt(lang, 'wrong-sl-long-positions-stop-has-sit-above')
          : nt(lang, 'wrong-sl-short-positions-stop-has-sit-below'),
        nt(lang, 'wrong-sl-move-trigger-other-side-liquidation-price'),
        accountLine(params.account, lang),
      ),
    }),
    url: '/perps',
    /**
     * **A separate namespace** (`liq:wrongside:`), never reusing
     * `liq:{positionKey}:{bucket}:{day}`: the two are orthogonal, and sharing
     * would keep this from ever being sent once a bucket has fired for the
     * position (or vice versa), while each should hold and dedupe on its own.
     *
     * Fingerprint in `wrongSideStopLossDecision`: a changed trigger price or
     * the liquidation price leaving its cell is a new event and may alert
     * again (**flipping back relies on it too** — the same leg can swing
     * between the right and wrong side as the liquidation price moves). The
     * calendar day for the same reason as the liquidation alert: dedupe rows
     * are permanent, so without day buckets, closing and reopening the same
     * side would never be alerted again.
     */
    dedupeKey: `liq:wrongside:${params.positionKey}:${params.fingerprint}:${day}`,
    cooldown: {
      keyPrefix: `liq:wrongside:${params.positionKey}:`,
      windowMs: WRONG_SIDE_COOLDOWN_MS,
    },
    // Same thread as the liquidation alert: both are about "this position",
    // so they read as one continuous story
    ...(round.threadKey ? { threadKey: round.threadKey } : {}),
  });
}

/**
 * Copy-trading failure (auto-paused after consecutive failures).
 *
 * ⚠️ Currently **no callers**: `copy-trading/sync.ts` is still a stub (P2).
 * The function is here so that when that work starts, "how to notify" is
 * already settled — category, copy basis and dedupe key are all fixed, with
 * no improvising. Dedupe key `{followId}:{consecutiveFailures}`: each
 * increment of the consecutive-failure count is a new event, while the same
 * failure observed repeatedly by retry logic won't notify twice.
 */
export async function notifyCopyFailure(params: {
  userId: string;
  followId: string;
  traderName: string;
  consecutiveFailures: number;
  maxFailures: number;
  reason: string;
  account: NotificationAccount;
}): Promise<void> {
  const paused = params.consecutiveFailures >= params.maxFailures;
  await safeEmit({
    userId: params.userId,
    category: 'copy',
    render: (lang) => ({
      title: paused
        ? nt(lang, 'copy-copying-paused-automatically-trader', {
            trader: params.traderName,
          })
        : nt(lang, 'copy-copy-order-failed-trader-n-max', {
            trader: params.traderName,
            n: params.consecutiveFailures,
            max: params.maxFailures,
          }),
      body: bodyLines(
        paused
          ? nt(lang, 'copy-stopped-following-after-max-consecutive-failures', {
              max: params.maxFailures,
              reason: params.reason,
            })
          : nt(lang, 'copy-reason-copying-pauses-automatically-after-max', {
              reason: params.reason,
              max: params.maxFailures,
            }),
        accountLine(params.account, lang),
      ),
    }),
    url: '/copy-trading',
    dedupeKey: `copy:${params.followId}:${params.consecutiveFailures}`,
  });
}

/**
 * **A child order placed by the exchange was claimed** (engine's OKX plan
 * order fast path, see executor.probePlanTrigger). **Isomorphic** to api's
 * same-name function in notify-events: whichever path claims it first, the
 * user should get the same sentence.
 *
 * The dedupe key uses the exchange order id, **identical** to api's — when
 * both paths claim concurrently only one actually inserts the orders row
 * (the other hits the unique key), and even if both get here, the
 * `(user_id, dedupe_key)` unique index on `notifications` keeps only one.
 */
export async function notifyExchangeTriggerExecuted(params: {
  userId: string;
  exchangeAccountId: string;
  symbol: string;
  exchangeOrderId: string;
  reduceOnly: boolean;
  /**
   * Child order side: when reduce-only, sell = close long, buy = close short;
   * sets the sign of the PnL
   */
  side?: 'buy' | 'sell' | undefined;
  filledQuantity: string;
  avgFillPrice?: string | undefined;
  /**
   * Child order's terminal status on the exchange: terminal with 0 filled must
   * say "not filled", see exchangeChildResultLine
   */
  status?: string | undefined;
  /**
   * Child order's last update time on the exchange (ms): used to judge
   * whether the position snapshot is old enough, see closePnlFromSnapshot
   */
  filledAt?: number | undefined;
  /**
   * The position round's verdict (claimedChildPositionThread), the same one
   * api's claim path computes: thread under the round's opening order, and
   * no notice at all for protection on a round opened outside Hoko
   */
  positionThread: PositionThread;
  account: NotificationAccount;
}): Promise<void> {
  if (!params.positionThread.send) return;
  const { threadKey } = params.positionThread;
  /**
   * Close PnL: only reduce-only child orders have it (a non-reduce-only one
   * is a plan order **opening** a position). Average price comes from the
   * local position snapshot — claiming happens **before** this round's
   * snapshot rebuild, so it reads the previous round's. That usually predates
   * this close, but **not guaranteed** (see positionCloseBasis's timing
   * comment), so the child's fill time is passed down for it to judge.
   * Unreadable / uncertain → not shown.
   */
  const pnl = params.reduceOnly
    ? await closePnlFromSnapshot(db, {
        exchangeAccountId: params.exchangeAccountId,
        marketType: 'perp',
        symbol: params.symbol,
        closeSide: params.side,
        closePrice: params.avgFillPrice,
        qty: params.filledQuantity,
        filledAt: params.filledAt,
      })
    : undefined;
  const inserted = await safeEmit({
    userId: params.userId,
    category: 'tpsl',
    render: (lang) => ({
      title: nt(lang, 'claim-kind-triggered-symbol', {
        // This engine path only claims child orders triggered from plan orders
        // (attached protection isn't in the ledger and goes through api's
        // sync), so there's no leg type to speak of; copy splits on "is it
        // reduce-only"
        kind: nt(
          lang,
          params.reduceOnly ? 'claim-protective-order' : 'cond-trigger-order',
        ),
        symbol: displaySymbol(params.symbol),
      }),
      body: bodyLines(
        exchangeChildResultLine(lang, {
          reduceOnly: params.reduceOnly,
          filledQuantity: params.filledQuantity,
          avgFillPrice: params.avgFillPrice,
          status: params.status,
        }),
        pnl ? pnlLine(pnl, lang) : undefined,
        accountLine(params.account, lang),
      ),
    }),
    url: '/perps',
    dedupeKey: `tpsl:exchange-exec:${params.exchangeAccountId}:${params.exchangeOrderId}`,
    ...(threadKey ? { threadKey } : {}),
  });
  // The page's sound (#2060): a reduce-only child that really filled. This
  // path can't tell take-profit from stop-loss (`role: null`); the page
  // goes by the PnL sign. Same id as api's claim, and only the inserting
  // side gets here with `inserted`
  if (inserted && params.reduceOnly && Number(params.filledQuantity) > 0) {
    await publishAccountEvent(params.userId, {
      type: 'tpsl-fired',
      id: `tpsl:exchange-exec:${params.exchangeAccountId}:${params.exchangeOrderId}`,
      accountId: params.exchangeAccountId,
      symbol: params.symbol,
      marketType: 'perp',
      role: null,
      pnl: pnl?.pnl ?? null,
      ts: Date.now(),
    });
  }
}

/**
 * A chart price alert fired (#2025; price-alerts/monitor.ts records it
 * first). Category `price`: the user's category switch and quiet hours
 * apply as to any notification (not exempt, user decision 2026-12-08: a
 * night firing goes into the morning digest), and only on the channels the
 * alert itself chose. One dedupe key per firing (`firedAt` is the recorded
 * firing time), so a retried send is still one notification.
 *
 * The page's `price-alert-fired` account event (sound + toast) rides on the
 * notification row really being inserted, like `tpsl-fired`.
 */
export async function notifyPriceAlertFired(params: {
  userId: string;
  /** The alert as recorded after this firing */
  alert: PriceAlert;
  firedAt: number;
  direction: 'up' | 'down';
  level: number;
  price: number;
  late: boolean;
}): Promise<void> {
  const { alert } = params;
  const dedupeKey = `price:${alert.id}:${params.firedAt}`;
  const query = new URLSearchParams({
    ex: alert.exchange,
    symbol: alert.symbol,
  });
  const inserted = await safeEmit({
    userId: params.userId,
    category: 'price',
    render: (lang) => renderPriceAlertFired(lang, params),
    // The perps page's one-shot hand-off: opens this alert's chart
    url: `/perps?${query.toString()}`,
    dedupeKey,
    channels: priceAlertChannelsOf(alert),
  });
  if (!inserted) return;
  await publishAccountEvent(params.userId, {
    type: 'price-alert-fired',
    id: dedupeKey,
    alert,
    direction: params.direction,
    level: params.level,
    price: params.price,
    late: params.late,
    ts: params.firedAt,
  });
}

/**
 * True only when the row was really inserted (not a dedupe conflict, a
 * cooldown, or a failure): the account event that rides on a notification
 * is pushed only then (#2060), so a fill both processes claim sounds once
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

/**
 * Does this failure code read as a sentence in a notification (#1571):
 * every soft-retry reason must, or the "protection didn't land, still
 * guarding" notice goes out with no reason (`tests/fail-reason-tables`)
 */
export function failReasonHasText(code: string): boolean {
  return FAIL_REASON_TEXT[code] !== undefined;
}
