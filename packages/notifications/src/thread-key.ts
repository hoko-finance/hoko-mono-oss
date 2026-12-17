/**
 * Thread key constructors — **the only copy for both sides (api and
 * engine)**.
 *
 * A thread key answers "which thread does this notification belong to";
 * Telegram chains replies by it and the in-app list collapses by it. It's
 * orthogonal to the dedupe key, which answers "has this been sent".
 *
 * ## Options by contract, perps by order
 *
 * An option symbol (`BTC-15SEP26-77500-P`) carries its expiry and strike, so
 * **one contract on one account is a complete thread**: buy fill → TP/SL
 * execution → close fill → nearing expiry are, in the user's mind, one story
 * anyway. And the thread has a natural end — capped at contract expiry, it
 * can't grow forever.
 *
 * Perps can't do this, for two reasons:
 * - a position's identity is the 4-tuple `(account, symbol, side,
 *   marginMode)`, of which symbol is one dimension; grouping by it would mix
 *   long/short and cross/isolated into one thread;
 * - perp positions can live indefinitely, adding and reducing repeatedly,
 *   with no expiry cap, so a thread would grow without bound.
 *
 * ## Position threads for perps
 *
 * Events that are about **a position rather than one order** — liquidation
 * alerts, a protective leg the exchange executed when no parent order can be
 * named (plan orders placed on the position, see claim-orders' third key), a
 * resting protection auto-cancelled because its position is gone — hang on
 * the position's stable identity instead (`perpPositionKey`: the unique index
 * of `perp_positions`). They used to go out ungrouped: a user who staged
 * three take-profits and a stop-loss on one long got the stop-loss execution
 * and the later auto-cancel as two unrelated messages, while the option fill
 * next to them quoted its chain. A position thread at least keeps one
 * position's protection story together; it deliberately does **not** join
 * the opening order's thread — from a position-level leg there is no order
 * to point at without guessing (reasoning in notifyExchangeTriggerExecuted).
 *
 * The position identity alone is **not** the thread: it is reused by every
 * position ever held in that slot, and the Telegram anchor is "first message
 * wins, never expires". Keyed on identity alone, a new short's liquidation
 * alert, stop-loss and auto-cancel all quoted a liquidation alert from a
 * short closed long before (2026-11-02, #1346). So position events hang on
 * the position's current **round** (`perp_position_epochs`, see
 * position-thread.ts): a round opened by a Hoko order's fill threads under
 * that order (its opening fill notice is the anchor the rest quote); a round
 * opened outside Hoko gets no position notices at all; a position held
 * before rounds existed threads on `positionThreadKey(identity, epoch)`.
 * Producers go through resolvePositionThreadKey, never build this
 * themselves.
 *
 * ## Why options are no longer grouped by order
 *
 * With per-order grouping, **close orders the user placed themselves**
 * (manual close, "按指定价格平仓" (close at a specified price)) have an empty
 * `conditional_order_id`, with no local trail back to the opening order, so
 * they formed their own thread. In practice the buy, the expiry reminder and
 * the sell of the same contract ended up as three unrelated scattered
 * messages — though all three tell the beginning and end of one trade.
 *
 * (`position_lot_closes.close_order_id` → `position_lots.order_id` does
 * record the exact attribution, but that's a **cursor projection** of fills,
 * and the close-fill notification goes out seconds after the fill, before the
 * projection has caught up. Grouping by contract depends on no ledger and so
 * has no such timing problem.)
 *
 * ⚠️ Changing keys is a **one-time chain break**: old notifications hang on
 * anchors in the `order:` / `position:` namespaces, and after the change
 * ships the same contract starts a new chain. Existing anchor rows are
 * harmless to keep (the read path looks up by primary key).
 */

/**
 * Option thread: one contract on one account.
 *
 * `exchangeAccountId` is required — one user may hold the same contract on
 * two accounts, and symbol alone would merge both sides' notifications into
 * one thread.
 */
export function optionThreadKey(
  exchangeAccountId: string,
  symbol: string,
): string {
  return `option:${exchangeAccountId}:${symbol}`;
}

/**
 * Order thread for perps / other product types.
 *
 * - Opening order: itself;
 * - child orders placed by a conditional order: the caller first follows
 *   `orders.conditional_order_id` to the leg and passes the leg's
 *   `groupId ?? sourceOrderId` (for tp/sl legs both are the same value = the
 *   opening order id, but when a plan order creates its group groupId exists
 *   first while sourceOrderId is written back only after triggering, hence
 *   groupId takes priority);
 * - with neither, pass undefined = ungrouped; **better to group one too few
 *   than to group wrongly**.
 */
export function orderThreadKey(
  orderId: string | null | undefined,
): string | undefined {
  return orderId ? `order:${orderId}` : undefined;
}

/**
 * Stable identity of a perp position: the unique index of `perp_positions`
 * `(exchange_account_id, symbol, side, margin_mode)`. Row ids won't do — the
 * table is rebuilt every sync, so they change every round.
 *
 * **One format for every producer**: engine's liquidation alerts build it for
 * their dedupe keys, api's claim and reap paths build it for threading, and
 * the three must land in the same thread.
 */
export function perpPositionKey(
  exchangeAccountId: string,
  symbol: string,
  side: 'long' | 'short',
  marginMode: 'cross' | 'isolated',
): string {
  return `${exchangeAccountId}:${symbol}:${side}:${marginMode}`;
}

/**
 * Position thread of a **legacy** round (held before rounds existed, see
 * "Position threads for perps" above): `positionKey` comes from
 * perpPositionKey, `epoch` from `perp_position_epochs`. Producers go through
 * resolvePositionThreadKey rather than calling this themselves — rounds
 * opened by a Hoko order thread under that order instead.
 */
export function positionThreadKey(positionKey: string, epoch: Date): string {
  return `position:${positionKey}:${epoch.getTime()}`;
}
