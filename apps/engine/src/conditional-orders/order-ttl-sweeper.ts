import { schema } from '@hoko/db';
import type { ConditionalState } from '@hoko/schemas';
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from 'drizzle-orm';
import { type AccountRow, ownedAccount } from '../lib/clients';
import { db } from '../lib/db';
import { notifyOrderTtlExpired } from '../lib/notify-events';
import { inAccountContext } from '../lib/telemetry-context';
import { errMsg } from '../lib/util';
import {
  type ConditionalExecutor,
  OPEN_STATUSES,
  type OrderRow,
} from './executor';
import { marketProfileOf } from './market-profile';

const { conditionalOrders, orders } = schema;

/**
 * Audit E2: cap per TTL scan round (the expiry check is pushed down to SQL,
 * so every fetched row is really expired)
 */
const TTL_SCAN_LIMIT = 200;
/**
 * Audit E2: for expired rows without an exchange order id, the minimum
 * interval between two cancel attempts (prevents hitting the exchange every
 * 5s)
 */
const TTL_ORPHAN_RETRY_MS = 60_000;

/** What the sweeper needs from the monitor that owns it */
export interface OrderTtlSweeperDeps {
  /** Account rows by id, fetched once and deduped (the monitor's accountsFor) */
  accountsFor(ids: string[]): Promise<Map<string, AccountRow>>;
  /**
   * Drop a leg from the monitor's memory so poll rebuilds it (see
   * rearmAfterLegExpired)
   */
  cleanupLocal(id: string): void;
  /** The monitor is shutting down: start no new scan */
  isStopping(): boolean;
}

/**
 * TTL expiry cancel (split out of monitor.ts, #1482): in-flight orders past
 * ttl_minutes are canceled and finalized as expired, and a protective leg
 * whose close order lapsed this way is revived. Owned by the monitor, which
 * keeps the scheduling (TTL_SCAN_MS) and calls ttlScan.
 */
export class OrderTtlSweeper {
  private ttlScanning = false;
  /**
   * Audit E2: for expired rows without an exchange order id, the last cancel
   * attempt time (by orders.id)
   */
  private ttlOrphanAttempts = new Map<string, number>();
  /**
   * Last attempt time for expired rows with an order id whose fill qty was
   * unverified after cancel (`*_unverified`) (#541).
   *
   * The row stays in flight and the next ttlScan picks it again; without a
   * throttle that's a cancel every 5s + up to 3× (query order + page
   * history) — ttlScan is serial, so one row stuck on an 8s timeout holds up
   * every expired row after it. Since Deribit history query failures are no
   * longer folded into OrderGone, api's reconciliation won't finalize it
   * either, and the row may stay like this until reconciliation recovers (at
   * most 7 days, with closeStaleOpenOrders as the fallback).
   * Same basis as ttlOrphanAttempts: throttled by TTL_ORPHAN_RETRY_MS,
   * removed once finalized; rows that leave the scan set are cleared by
   * pruneTtlMemory (#547 item 3). Rows without an order id are recorded here
   * too, only as noteTtlUnverified's "second consecutive time" check.
   */
  private ttlUnverifiedAttempts = new Map<string, number>();
  /**
   * Order ids already alerted as "expired but can't be finalized" (see
   * warnTtlStuck).
   *
   * Removed once finalized (`canceled` / `gone`); if a stuck order is
   * canceled manually by the user or fills by itself, it leaves the scan set
   * and is cleared by pruneTtlMemory based on this round's **query results**
   * (#547 item 3). The check uses query results rather than "rows processed
   * this round" — the latter would fight the orphan throttle: rows skipped by
   * the throttle would be cleared as finalized and alerted again next round.
   */
  private ttlStuckAlerted = new Set<string>();

  constructor(
    private readonly executor: ConditionalExecutor,
    private readonly deps: OrderTtlSweeperDeps,
  ) {}

  /** Monitor stop(): drop the throttle memory (alert dedupe is kept) */
  clearAttempts(): void {
    this.ttlOrphanAttempts.clear();
    this.ttlUnverifiedAttempts.clear();
  }

  /**
   * In-flight orders past ttl_minutes: cancel + finalize status as expired
   * (including orders engine placed itself)
   */
  async ttlScan(): Promise<void> {
    if (this.ttlScanning || this.deps.isStopping()) return;
    this.ttlScanning = true;
    try {
      // Audit E2: the expiry check is **pushed down to SQL** (createdAt ≤ now −
      // ttl_minutes minutes). It used to be "coarse filter + limit 50 + exact
      // check in the app": a 24h-TTL order also passes the coarse filter but
      // never expires, so with 50+ such in-flight orders the really expired
      // ones might never get a slot. Plus orderBy createdAt asc (the most
      // overdue first) and a larger limit.
      const expired = lte(
        orders.createdAt,
        sql`now() - (${orders.ttlMinutes} * interval '1 minute')`,
      );
      const rows = await db.query.orders.findMany({
        where: and(
          // GTC limit close orders of perp platform legs carry a TTL too (see
          // placePerpCloseOrder) and use the same cancel-and-finalize on
          // expiry
          inArray(orders.marketType, ['option', 'perp']),
          inArray(orders.status, [...OPEN_STATUSES]),
          isNotNull(orders.ttlMinutes),
          isNotNull(orders.exchangeOrderId),
          expired,
        ),
        orderBy: asc(orders.createdAt),
        limit: TTL_SCAN_LIMIT,
      });
      // Batch-fetch accounts by this round's deduped ids (review item 2):
      // previously one query per expired row, up to TTL_SCAN_LIMIT per 5s
      const accountsById = await this.deps.accountsFor([
        ...rows.map((r) => r.exchangeAccountId),
      ]);
      for (const row of rows) {
        // Rows whose fill qty was unverified last round come back per the
        // throttle (see ttlUnverifiedAttempts)
        const lastUnverified = this.ttlUnverifiedAttempts.get(row.id);
        if (
          lastUnverified !== undefined &&
          Date.now() - lastUnverified < TTL_ORPHAN_RETRY_MS
        ) {
          continue;
        }
        const account = ownedAccount(
          accountsById.get(row.exchangeAccountId),
          row,
        );
        if (account?.status !== 'active') {
          this.warnTtlStuck(
            row,
            `account_not_active:${account?.status ?? 'missing'}`,
          );
          continue;
        }
        // Per-account reporting context (#418): the write-back / leg revival /
        // notification after the cancel all belong to this order
        await inAccountContext(account, () => this.ttlExpireRow(row, account));
      }

      // Audit E2: rows "accepted but order id write-back failed"
      // (exchangeOrderId null) used to be filtered out by isNotNull → never
      // finalized, holding reservedCloseQty forever. Such rows are canceled
      // and finalized by clientOrderId, throttled per row (don't hit the
      // exchange every 5s when the cancel fails).
      const orphans = await db.query.orders.findMany({
        where: and(
          inArray(orders.marketType, ['option', 'perp']),
          inArray(orders.status, [...OPEN_STATUSES]),
          isNotNull(orders.ttlMinutes),
          isNull(orders.exchangeOrderId),
          expired,
        ),
        orderBy: asc(orders.createdAt),
        limit: TTL_SCAN_LIMIT,
      });
      this.pruneTtlMemory(rows, orphans);
      const now = Date.now();
      const orphanAccounts = await this.deps.accountsFor(
        orphans.map((r) => r.exchangeAccountId),
      );
      for (const row of orphans) {
        const last = this.ttlOrphanAttempts.get(row.id);
        if (last !== undefined && now - last < TTL_ORPHAN_RETRY_MS) continue;
        this.ttlOrphanAttempts.set(row.id, now);
        const account = ownedAccount(
          orphanAccounts.get(row.exchangeAccountId),
          row,
        );
        if (account?.status !== 'active') {
          this.warnTtlStuck(
            row,
            `account_not_active:${account?.status ?? 'missing'}`,
          );
          continue;
        }
        await inAccountContext(account, () =>
          this.ttlExpireOrphan(row, account, last === undefined),
        );
      }
    } finally {
      this.ttlScanning = false;
    }
  }

  /**
   * Reconcile the three ttl memory tables against this round's scan results
   * (#547 item 3): once a row is finalized by api's sync, canceled manually
   * by the user, or fills by itself, it leaves the scan set, while the tables
   * only delete entries when ttlExpireRow / ttlExpireOrphan finalize
   * themselves — entries would linger until a process restart.
   *
   * The check uses **query results**, not "rows processed this round": rows
   * skipped by the throttle are still in the query results and aren't cleared
   * as finalized (which would bypass the throttle next round and repeat the
   * alert).
   *
   * If any batch hits TTL_SCAN_LIMIT, nothing is cleared this round: rows
   * past position N+1 are still in flight, just not selected, and clearing
   * them as "not in the results" would lose their throttle and alert memory.
   * Stuck rows have the earliest createdAt and sort first, so missing a clear
   * in capped rounds only delays it by a round.
   */
  private pruneTtlMemory(
    rows: readonly { id: string }[],
    orphans: readonly { id: string }[],
  ): void {
    if (rows.length >= TTL_SCAN_LIMIT || orphans.length >= TTL_SCAN_LIMIT) {
      return;
    }
    const live = new Set([...rows, ...orphans].map((r) => r.id));
    for (const memo of [
      this.ttlUnverifiedAttempts,
      this.ttlOrphanAttempts,
      this.ttlStuckAlerted,
    ]) {
      for (const id of memo.keys()) {
        if (!live.has(id)) memo.delete(id);
      }
    }
  }

  /**
   * ttlScan: expired orders with an exchange order id, canceled and finalized
   * one by one (account confirmed active)
   */
  private async ttlExpireRow(
    row: OrderRow,
    account: AccountRow,
  ): Promise<void> {
    const result = await this.executor.cancelLocalOrder(
      account,
      row,
      'expired',
    );
    console.log(
      `[audit] ttl expired order=${row.id} exOrdId=${row.exchangeOrderId} symbol=${row.symbol} ttl=${row.ttlMinutes}min result=${result}`,
    );
    // If what was canceled is a limit sell placed for a protective leg → that
    // leg must return to monitoring (see below).
    // 'canceled_unverified' (canceled, fill qty unread, row still in flight)
    // means the same as 'canceled': it really no longer rests on the
    // exchange, so the leg should return to monitoring; until finalized the
    // row still counts as reserved, and the new generation's close qty
    // deducts it, so no double send.
    // 'gone_unverified' means the same as 'gone' (#520): we didn't cancel it
    // (filled/canceled long ago), so don't revive the leg; the row is still
    // in flight, and the next TTL scan's cancel will hit OrderGone again and
    // read back once more
    if (result === 'canceled' || result === 'canceled_unverified') {
      await this.rearmAfterLegExpired(row);
    }
    // Repeated cancel failures are likewise "the validity promise can't be
    // kept", just with the cause on the exchange side. Previously this left
    // only a warn inside executor, invisible to anyone filtering logs on
    // ALERT
    if (result === 'failed') this.warnTtlStuck(row, 'cancel_failed');
    // The notification check is "was this order finalized", not "which round
    // took it down": the 'gone' path (canceled last round but read-back
    // failed, written back with the real terminal state only this round) must
    // notify too, or that order's user never hears about it. Whether it's
    // real is decided by the terminal state re-read in notifyTtlExpired
    if (result !== 'failed') await this.notifyTtlExpired(row, account);
    if (result === 'canceled_unverified' || result === 'gone_unverified') {
      this.noteTtlUnverified(row);
      return;
    }
    // This row is finally finalized: clear its alert and throttle memory
    // (same basis as ttlOrphanAttempts — only remember "still stuck")
    if (result !== 'failed') {
      this.ttlStuckAlerted.delete(row.id);
      this.ttlUnverifiedAttempts.delete(row.id);
    }
  }

  /**
   * Expired row with unverified fill qty: record the time for the throttle;
   * alert only **on the second consecutive time** (once is a blip where the
   * read-back failed after 3 retries, common and self-healing; twice means
   * reconciliation didn't finalize it within that minute either).
   * Not warnTtlStuck: that message says "the order is still resting on the
   * exchange", whereas here the exchange reported it no longer resting at
   * cancel time and what's stuck is the fill qty — the wrong message would
   * send whoever debugs it chasing the cancel.
   *
   * "Reported no longer resting" isn't the same as really not resting (#547
   * item 4): when the cancel endpoint says OrderGone but the read-back finds
   * it still in flight, gone_unverified is returned too, and that row can be
   * canceled on the next throttled round. The alert names both, so debugging
   * doesn't follow only the "fill qty unreadable" thread.
   *
   * The no-order-id path (ttlExpireOrphan) comes through here too (#547 item
   * 2): its throttle is still ttlOrphanAttempts; the time recorded here is
   * only used to judge "is this the second consecutive time".
   */
  private noteTtlUnverified(row: OrderRow): void {
    const seenBefore = this.ttlUnverifiedAttempts.has(row.id);
    this.ttlUnverifiedAttempts.set(row.id, Date.now());
    if (!seenBefore || this.ttlStuckAlerted.has(row.id)) return;
    this.ttlStuckAlerted.add(row.id);
    console.error(
      `[ALERT][monitor] ttl expired but fill unverified: order=${row.id} symbol=${row.symbol} account=${row.exchangeAccountId} —— 撤单回报已不挂着，但成交量连续读不到（或回读查到仍在途：撤单与查单口径不一致），行保持在途按 ${TTL_ORPHAN_RETRY_MS / 1000}s 节流重试`,
    );
  }

  /**
   * ttlScan: expired orders without an exchange order id, canceled and
   * finalized by clientOrderId
   */
  private async ttlExpireOrphan(
    row: OrderRow,
    account: AccountRow,
    /**
     * This process's first attempt at this row (not previously in
     * ttlOrphanAttempts)
     */
    firstAttempt = true,
  ): Promise<void> {
    const result = await this.executor.cancelLocalOrderByClientId(
      account,
      row,
      'expired',
    );
    /**
     * Alert level: no local exchange order id is itself a lost write-back
     * and must be visible — but **only once per row** (#547 item 2). The two
     * _unverified states keep the row in flight, rescanned per
     * TTL_ORPHAN_RETRY_MS (#540); with the history endpoint persistently
     * failing it can stay in flight for days, and alerting on every attempt
     * means the same line every minute — an alert that spams is no alert.
     * After that, the "still stuck" signal goes through the same machinery as
     * the order-id path below: a second consecutive _unverified goes to
     * noteTtlUnverified, a failed cancel to warnTtlStuck, each alerting once.
     */
    if (firstAttempt) {
      console.error(
        `[ALERT][monitor] ttl expired without exchange order id order=${row.id} clOrdId=${row.clientOrderId} symbol=${row.symbol} ttl=${row.ttlMinutes}min result=${result}`,
      );
    }
    // Same as above: if what was canceled is a sell placed for a protective
    // leg, pull the leg back to monitoring ('canceled_unverified' means the
    // same; basis as ttlExpireRow).
    // 'gone*' doesn't revive — on that path "already filled" and "the
    // exchange never had this order" can't be told apart, and in the former
    // case the protection has already landed; reviving would close twice
    if (result === 'canceled' || result === 'canceled_unverified') {
      await this.rearmAfterLegExpired(row);
    }
    if (result === 'failed') this.warnTtlStuck(row, 'cancel_failed');
    // Same as above: 'gone' notifies too (check in the first branch); the
    // two _unverified rows are still in flight, so notifyTtlExpired's re-read
    // of the terminal state naturally doesn't send
    if (result !== 'failed') await this.notifyTtlExpired(row, account);
    if (result === 'canceled_unverified' || result === 'gone_unverified') {
      this.noteTtlUnverified(row);
    }
    /**
     * Clear throttle and alert memory only when truly finalized (terminal
     * state written locally). The two _unverified rows are still in flight,
     * still without an order id (#539), so keep the ttlOrphanAttempts time:
     * come back next per the TTL_ORPHAN_RETRY_MS throttle; don't hammer the
     * exchange in the 5s scan loop.
     */
    if (result === 'canceled' || result === 'gone') {
      this.ttlOrphanAttempts.delete(row.id);
      this.ttlUnverifiedAttempts.delete(row.id);
      this.ttlStuckAlerted.delete(row.id);
    }
  }

  /**
   * TTL expired but can't be finalized — log an alert; don't skip silently.
   *
   * This path used to affect only internal legs engine placed itself (failing
   * to cancel at most held a bit of closable qty). Once order validity became
   * **a promise visible to users**, the same path's outward symptom became
   * "the panel says auto-cancel after 30 minutes, yet it keeps resting" — a
   * lead someone must see, and this log line is its only trace.
   *
   * Both causes are reported; to the user they look exactly the same:
   * - `account_not_active:*` — the account was disabled/deleted, and we
   *   can't even send a cancel;
   * - `cancel_failed` — sent, but the exchange keeps rejecting it (rate
   *   limit, expired credentials, contract anomaly). The latter used to have
   *   only a `console.warn` in executor, invisible to anyone filtering logs on
   *   `[ALERT]`, and it's precisely the more common one.
   *
   * Deduped by order id (same style as the orphan throttle table): the scan
   * runs every 5s, so without dedupe it spams, and an alert that spams is no
   * alert.
   */
  private warnTtlStuck(
    row: { id: string; symbol: string; exchangeAccountId: string },
    reason: string,
  ): void {
    if (this.ttlStuckAlerted.has(row.id)) return;
    this.ttlStuckAlerted.add(row.id);
    console.error(
      `[ALERT][monitor] ttl expired but not settled: order=${row.id} symbol=${row.symbol} account=${row.exchangeAccountId} reason=${reason} —— 有效期承诺无法兑现，该单仍挂在交易所`,
    );
  }

  /**
   * "Order validity expired; the unfilled part was canceled" notification.
   *
   * ## Only the user's own orders
   * Non-null `conditionalOrderId` = a protective child order engine placed
   * on the user's behalf (internal TTL, revived on expiry by
   * `rearmAfterLegExpired` to keep monitoring); telling the user "your
   * order's validity expired" is both noise and a different message from
   * "protection is gone". **The check can't use `orders.origin`**: engine's
   * own inserts never set it and get `.default('user')` (api's
   * `toActivityOrder` likewise derives `engine` from this column on the
   * fly). The `exchange` kind — child orders placed by the exchange and
   * claimed back — never carries `ttl_minutes` anyway, so filtering it too
   * costs nothing.
   *
   * ## Why re-read the row
   * After a successful cancel `cancelLocalOrder` **reads back the fill qty**
   * before writing the terminal state, and when the read-back fails it
   * **deliberately doesn't write a terminal state**, leaving the row in
   * flight for the next round (see the comment inside that function) — in
   * that case the order isn't really finalized, and telling the user
   * "canceled" now would be jumping the gun. So the check is the persisted
   * row's terminal state, not "what the cancel call returned", which also
   * yields the authoritative `filledQuantity`.
   *
   * ## Accept `expired` and also `canceled`
   * `expired` is written by this round's TTL finalization itself; `canceled`
   * comes from the read-back-failure path above — the row stays in flight,
   * the next scan's cancel gets `OrderGone` from the exchange, and the write
   * then uses **the exchange's real terminal state**, `canceled` (see
   * cancelLocalOrder's gone branch). Accepting only `expired` would mean that
   * order never notifies the user end to end: the second round returns
   * `'gone'`, and the row's terminal state isn't `expired` either, so both
   * miss.
   *
   * `filled` / `rejected` never notify — that's not "canceled on expiry". An
   * order that happens to fill at the moment of expiry goes down the same
   * `gone` path and is written back as `filled`; telling it "the remainder
   * was auto-canceled" would be wrong.
   *
   * Notification failures are always swallowed: `safeEmit` already swallows
   * one layer, and this adds another — the cancel path must not be crashed by
   * a notification.
   */
  private async notifyTtlExpired(
    row: typeof orders.$inferSelect,
    account: AccountRow,
  ): Promise<void> {
    if (row.conditionalOrderId || row.origin === 'exchange') return;
    if (row.marketType !== 'option' && row.marketType !== 'perp') return;
    if (!row.ttlMinutes) return;
    try {
      const settled = await db.query.orders.findFirst({
        columns: { status: true, filledQuantity: true, quantity: true },
        where: eq(orders.id, row.id),
      });
      if (settled?.status !== 'expired' && settled?.status !== 'canceled')
        return;
      await notifyOrderTtlExpired({
        userId: row.userId,
        orderId: row.id,
        symbol: row.symbol,
        marketType: row.marketType,
        ttlMinutes: row.ttlMinutes,
        quantity: settled.quantity,
        ...(settled.filledQuantity
          ? { filledBase: settled.filledQuantity }
          : {}),
        // The thread key is computed by notify-events per market type (same
        // source as the dedupe key; not passed separately)
        exchangeAccountId: row.exchangeAccountId,
        account: {
          exchange: account.exchange,
          apiKeyMasked: account.apiKeyMasked,
          // Order events take the env **frozen at order time**, not the
          // account row's current value: a rebind flips that column on the
          // account, which would retroactively rewrite historical orders' env
          // labels
          simulated: row.simulated,
        },
      });
    } catch (e) {
      console.warn(`[monitor] ttl notify failed order=${row.id}: ${errMsg(e)}`);
    }
  }

  /**
   * Go-live audit #1 (the only path where a protective leg silently
   * vanishes): if the order TTL just canceled was a limit close order placed
   * for some tp/sl leg, pull that leg from `done` back to `active`
   * monitoring.
   *
   * The original pipeline's gap: an `execution.type === 'limit'` SL rests a
   * GTC limit sell after triggering (`CONDITIONAL_LIMIT_TTL_MINUTES` = 30
   * minutes), and settle marks it `done` and cleanupLocals on exchange
   * **acceptance**. If the order doesn't fill in 30 minutes — exactly the
   * most common case when price plunges and the book runs below the limit —
   * this scan cancels it as expired. After that: the position is still there,
   * the leg is terminal, no path will ever re-place it, and the UI says "stop
   * loss set" while there really is none. This is the only path in the whole
   * pipeline where the user "thinks they're protected but aren't", so it
   * must self-heal.
   *
   * Same semantics as reactivate (that edge handles fallback during
   * execution; this handles protection that lapses after execution):
   * - the CAS only accepts `done` — user-canceled (canceled), truly failed
   *   (failed) and expired (expired) aren't revived; never contradict a
   *   conclusion the user/state machine already reached;
   * - `state.attempts + 1` switches to a new clientOrderId generation, or the
   *   executor would treat the re-place as the same order (the `existing`
   *   branch) and never send a new one;
   * - filled/canceled (cancelLocalOrder returns 'gone') **isn't revived**:
   *   that order most likely filled, the protection landed, and
   *   reconciliation finalizes it.
   * - an expired contract isn't revived either (the position disappears with
   *   exercise/settlement; nothing left to protect).
   *
   * If after re-placing the position is actually gone (closed manually by the
   * user), the executor's live position query returns `no_position` and takes
   * the existing soft-failure path; it never blindly sends a sell.
   */
  private async rearmAfterLegExpired(orderRow: OrderRow): Promise<void> {
    const legId = orderRow.conditionalOrderId;
    if (!legId) return;
    // Only expiry of a **closing-direction** child order needs to revive the
    // protective leg: option closes are always sell; a perp short close is a
    // buy, so the check becomes reduceOnly (perp platform legs' child orders
    // always carry it). An entry's buy order expiring is excluded (TTL expiry
    // is final for an entry, not a protection gap).
    const isCloseOrder = marketProfileOf(orderRow).isCloseChildOrder(orderRow);
    if (!isCloseOrder) return;
    const leg = await db.query.conditionalOrders.findFirst({
      where: eq(conditionalOrders.id, legId),
    });
    if (!leg || (leg.kind !== 'tp' && leg.kind !== 'sl')) return;
    if (leg.status !== 'done') return;
    if (leg.expiresAt && leg.expiresAt.getTime() <= Date.now()) return;
    const state: ConditionalState = {
      ...(leg.state ?? {}),
      attempts: (leg.state?.attempts ?? 0) + 1,
      lastError: 'protection_order_expired',
    };
    const [updated] = await db
      .update(conditionalOrders)
      .set({
        status: 'active',
        error: 'protection_order_expired',
        state,
        revision: leg.revision + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.id, leg.id),
          eq(conditionalOrders.revision, leg.revision),
          eq(conditionalOrders.status, 'done'),
        ),
      )
      .returning({ revision: conditionalOrders.revision });
    if (!updated) {
      // The row was just advanced elsewhere (attach/rebind/propagation) —
      // don't overwrite that conclusion
      console.warn(
        `[monitor] leg rearm skipped (row moved) leg=${leg.id} order=${orderRow.id}`,
      );
      return;
    }
    // If this leg is still in memory (in theory cleanupLocal already ran on
    // done), clear it so poll rebuilds it, rather than CASing with a stale
    // revision next round
    this.deps.cleanupLocal(leg.id);
    // Alert level: a "protection should have taken effect but didn't fill"
    // event that ops must be able to see
    console.error(
      `[ALERT][monitor] protection order expired unfilled, leg rearmed leg=${leg.id} kind=${leg.kind} symbol=${orderRow.symbol} order=${orderRow.id} filled=${orderRow.filledQuantity}`,
    );
  }
}
