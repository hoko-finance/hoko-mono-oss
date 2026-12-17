import { type Db, schema } from '@hoko/db';
import { type ClosePnl, closePnl } from '@hoko/position-risk';
import { displaySymbol, formatDecimal, type MarketType } from '@hoko/schemas';
import { positionCloseBasis } from '@hoko/tpsl-domain';
import { eq } from 'drizzle-orm';
import { emitNotification } from './emit';
import {
  accountLine,
  bodyLines,
  type NotificationAccount,
  pnlLine,
} from './format';
import { type NotifyKey, type NotifyLang, nt } from './i18n';
import { openPositionRoundByOrder } from './position-thread';
import { optionThreadKey, orderThreadKey } from './thread-key';

const { conditionalOrders, exchangeAccounts } = schema;

type OrderRow = typeof schema.orders.$inferSelect;

/**
 * Order fill reports — **one copy shared** by api and engine (#428).
 *
 * It used to live only on api's sync path, with the criterion "fill quantity
 * greater than the local row". But far more than the sync path writes
 * `orders.filled_quantity`: api's IOC/market final-state lookups and cancel
 * wrap-up, engine's chase refresh, protective-leg activation probe, TTL
 * cancel read-back… Whoever writes the fill quantity to the DB first, the
 * sync path never sees "0 → N" again, and that fill **never** gets a
 * notification (that's how a successful market close ended up with no
 * notification). So the criterion follows the act of "writing the fill
 * quantity": every place that writes it calls this afterwards, passing the
 * pre-write row as `before`.
 *
 * The dedupe key `fill:{orderId}:{qty}` is identical across both processes,
 * so the same progress lands as one row whichever path sees it first; the
 * quantity goes through formatDecimal first so one fill isn't written as
 * both '0.0100' and '0.01', yielding two keys.
 */

/**
 * Before/after snapshot of fill progress (only cares "did the fill quantity
 * go up")
 */
export interface FillProgress {
  filledQuantity: string;
  avgFillPrice?: string | null | undefined;
  status: string;
  /**
   * The order's last update time on the **exchange side** (ms). Used only to
   * judge whether the position snapshot is old enough, see
   * closePnlFromSnapshot — when absent the PnL line is still computed, just
   * with one fewer safeguard.
   */
  filledAt?: number | undefined;
}

export interface OrderFillHooks {
  /**
   * Called when the fill quantity really increased (before sending). api uses
   * it to fire the PostHog funnel event: hooked here rather than at each DB
   * write site so one fill isn't counted twice by different paths.
   */
  onAdvance?: ((row: OrderRow, fullyFilled: boolean) => void) | undefined;
}

/**
 * Both tables hold **entry slugs** (see i18n.ts): module-level constants
 * can't be translated per recipient language, so translation is deferred to
 * render. Values outside the tables print the raw code.
 */
const MARKET_LABEL: Record<string, NotifyKey> = {
  perp: 'fill-perp',
  option: 'fill-option',
  spot: 'fill-spot',
};

const SIDE_LABEL: Record<string, NotifyKey> = {
  buy: 'fill-buy',
  sell: 'fill-sell',
};

/**
 * Fill report. Sends one **only when the fill quantity really increased**.
 *
 * Why the criterion is "fill quantity increased" rather than "status became
 * filled":
 * - partial fills arrive in several pieces, and the user wants every bit of
 *   progress; reporting only the final state misses the middle;
 * - and status gets rewritten repeatedly due to amends, cancels from other
 *   clients, etc., so using it would resend with no new fill at all (the
 *   sync path sweeps every 60s).
 *
 * Never throws: a notification that can't go out must not take down the
 * trading/sync path calling it.
 */
export async function notifyOrderFill(
  db: Db,
  row: OrderRow,
  next: FillProgress,
  hooks?: OrderFillHooks,
): Promise<void> {
  try {
    await openRoundOnOpeningFill(db, row, next);
  } catch (error) {
    // The round only steers threading / muting of later position notices;
    // the fill notice itself still goes out
    console.warn(
      `[notify] position round open failed order=${row.id}: ${
        error instanceof Error ? error.message : error
      }`,
    );
  }
  try {
    await emitOrderFill(db, row, next, hooks);
  } catch (error) {
    console.warn(
      `[notify] order fill notify failed order=${row.id}: ${
        error instanceof Error ? error.message : error
      }`,
    );
  }
}

/**
 * Same as above, but **not awaited**: for call sites such as place/close
 * requests and engine's monitoring loop that shouldn't wait seconds longer
 * for a notification (sending involves Telegram/Push round trips). The
 * position average price is read from the snapshot **before** the close, and
 * sending right now lands just ahead of the next sync round rewriting it.
 */
export function notifyOrderFillInBackground(
  db: Db,
  row: OrderRow,
  next: FillProgress,
  hooks?: OrderFillHooks,
): void {
  void notifyOrderFill(db, row, next, hooks);
}

/**
 * A Hoko perp opening order's **first** fill opens its position's round
 * (perp_position_epochs, see position-thread.ts), anchored on the thread this
 * very fill notice goes on — so the round's later liquidation alerts,
 * stop-loss executions and auto-cancels reply under the opening fill, and a
 * round with no Hoko opening fill behind it is known to be external.
 *
 * Hooked here because this is the one call every writer of
 * `orders.filled_quantity` makes afterwards (#428: api placement read-backs
 * and sync, engine chase / TTL read-backs) — the same reason the fill
 * notice lives here. `orders` only holds Hoko's own orders (and claimed
 * exchange children, which are inserted terminal and never come through
 * here; the claim paths open their rounds themselves).
 *
 * Only the first **observed** fill (0 → >0) opens: later partial fills of the
 * same order are the same opening. Observed, not actual — earlier partial
 * fills may have gone unseen, which is why the upgrade rule keys on the
 * order's placement rather than this fill's time. Reduce-only orders never open; rows without a margin
 * mode (pre-column history) can't name their slot and are skipped.
 */
async function openRoundOnOpeningFill(
  db: Db,
  row: OrderRow,
  next: FillProgress,
): Promise<void> {
  if (row.marketType !== 'perp' || row.reduceOnly || !row.marginMode) return;
  if (Number(row.filledQuantity ?? '0') > 0) return;
  if (!(Number(next.filledQuantity ?? '0') > 0)) return;
  await openPositionRoundByOrder(
    db,
    {
      exchangeAccountId: row.exchangeAccountId,
      symbol: row.symbol,
      side: row.side === 'buy' ? 'long' : 'short',
      marginMode: row.marginMode,
    },
    await fillThreadKey(db, row),
    // The local row's creation is the placement, on our own clock — the
    // same clock as the snapshot readAt it is compared with. `filledAt` is
    // the exchange's last update, not the first fill: usable as the new
    // round's epoch, not as the upgrade bound (see openPositionRoundByOrder)
    { placedAt: row.createdAt, filledAt: next.filledAt },
  );
}

async function emitOrderFill(
  db: Db,
  row: OrderRow,
  next: FillProgress,
  hooks: OrderFillHooks | undefined,
): Promise<void> {
  const before = Number(row.filledQuantity ?? '0');
  const after = Number(next.filledQuantity ?? '0');
  if (!Number.isFinite(after) || after <= before || after <= 0) return;

  const fullyFilled = next.status === 'filled';
  hooks?.onAdvance?.(row, fullyFilled);

  const quantity = formatDecimal(after, 12);
  const market = MARKET_LABEL[row.marketType];
  const side = SIDE_LABEL[row.side];
  const price = next.avgFillPrice ? ` @ ${next.avgFillPrice}` : '';
  /**
   * Only close fills carry the PnL line. The criterion is
   * `orders.reduce_only` — intent frozen at order time, not inferred after
   * the fact; an opening order with a "PnL" attached is pure nonsense.
   *
   * Quantity is the fill **added this time** (after − before), not the
   * cumulative value: partial fills arrive in several pieces and each
   * notification speaks of "this bit of progress"; using the cumulative
   * quantity would report the same PnL several times.
   */
  const pnl = row.reduceOnly
    ? await closePnlFromSnapshot(db, {
        exchangeAccountId: row.exchangeAccountId,
        marketType: row.marketType as MarketType,
        symbol: row.symbol,
        closeSide: row.side as 'buy' | 'sell',
        closePrice: next.avgFillPrice,
        qty: after - before,
        filledAt: next.filledAt,
      })
    : undefined;
  // Environment is the copy **frozen on the order**, not the account's current
  // value: re-binding flips exchange_accounts.simulated, and computing it via
  // join would retroactively rewrite the environment label on historical
  // fills (see orders.simulated)
  const account = await notificationAccount(
    db,
    row.exchangeAccountId,
    row.exchange,
    row.simulated,
  );

  await emitNotification(db, {
    userId: row.userId,
    category: 'fill',
    render: (lang) => ({
      title: nt(lang, 'fill-title', {
        status: nt(lang, fullyFilled ? 'fill-filled' : 'fill-partially-filled'),
        symbol: displaySymbol(row.symbol),
      }),
      body: bodyLines(
        nt(lang, 'fill-body', {
          market: market ? nt(lang, market) : row.marketType,
          side: side ? nt(lang, side) : row.side,
          quantity,
          price,
        }),
        pnl ? pnlLine(pnl, lang) : undefined,
        accountLine(account, lang),
      ),
    }),
    url: row.marketType === 'perp' ? '/perps' : '/options',
    dedupeKey: `fill:${row.id}:${quantity}`,
    threadKey: await fillThreadKey(db, row),
  });
}

/**
 * Gets the account's display info (masked key). If not found, report only
 * the exchange name — a deleted/unbound account mustn't stop the whole
 * notification. `simulated` is decided by the caller per event type (see
 * `NotificationAccount.simulated`).
 */
export async function notificationAccount(
  db: Db,
  exchangeAccountId: string,
  exchange: string,
  simulated: boolean,
): Promise<NotificationAccount> {
  const row = await db.query.exchangeAccounts
    .findFirst({
      columns: { apiKeyMasked: true },
      where: eq(exchangeAccounts.id, exchangeAccountId),
    })
    .catch(() => undefined);
  return { exchange, apiKeyMasked: row?.apiKeyMasked ?? null, simulated };
}

/**
 * Thread key for an order row's fill report. **Options by contract,
 * everything else by order**; rationale for the split in thread-key.ts (the
 * key's literal comes from the constructors there; this only follows the
 * trail to the anchor).
 *
 * Perps follow one hop:
 * - **opening order**: itself → `order:{id}`;
 * - **close/entry child orders placed by a conditional order**: follow to
 *   the conditional row's `groupId ?? sourceOrderId` (for tp/sl legs both
 *   are the same value = the opening order id);
 * - **exchange-placed, claimed child orders** (`parent_order_id` set): go to
 *   the parent order's thread — the "triggered" notification at claim time
 *   hangs on `order:{parentOrderId}`, and starting a new thread for the fill
 *   report would split one event in two;
 * - **manual close by the user**: its own thread (attribution lives in the
 *   ledger, and the projection hasn't run yet when the close notification
 *   goes out).
 *
 * Any DB lookup failure falls back to the order itself: grouping is a
 * nice-to-have and must never stop a notification from going out.
 */
async function fillThreadKey(db: Db, row: OrderRow): Promise<string> {
  if (row.marketType === 'option') {
    return optionThreadKey(row.exchangeAccountId, row.symbol);
  }
  if (!row.conditionalOrderId) {
    return orderThreadKey(row.parentOrderId ?? row.id) ?? `order:${row.id}`;
  }
  const leg = await db.query.conditionalOrders
    .findFirst({
      columns: { groupId: true, sourceOrderId: true },
      where: eq(conditionalOrders.id, row.conditionalOrderId),
    })
    .catch((error: unknown) => {
      // Falling back is **deliberate**, but must not be silent: the only
      // visible symptom of this hop failing is "that message didn't attach to
      // the reply chain", indistinguishable from "this one isn't grouped
      // anyway"
      console.warn(
        `[notify] thread anchor lookup failed order=${row.id} leg=${row.conditionalOrderId}: ${
          error instanceof Error ? error.message : error
        }`,
      );
      return undefined;
    });
  const anchor = leg?.groupId ?? leg?.sourceOrderId;
  if (leg && !anchor) {
    console.warn(
      `[notify] thread anchor missing on leg order=${row.id} leg=${row.conditionalOrderId}`,
    );
  }
  return orderThreadKey(anchor ?? row.id) ?? `order:${row.id}`;
}

/**
 * Close PnL (**exchange's basis**: position average price × the quantity
 * closed this time, fees excluded). Whichever path recognizes a close first,
 * the user must see the same number — hence only this one copy.
 *
 * The average price comes from the local position snapshot rather than the
 * exchange: the close has already happened, so querying that row now finds
 * it either changed or gone; the snapshot is what the previous sync left,
 * exactly the "before the close" copy. If it can't be read, omit — the
 * notification still goes out, just without this line.
 */
export async function closePnlFromSnapshot(
  db: Db,
  params: {
    exchangeAccountId: string;
    marketType: MarketType;
    symbol: string;
    closeSide: 'buy' | 'sell' | undefined;
    closePrice: string | null | undefined;
    qty: string | number | undefined;
    /**
     * Exchange-side time of this close (ms): a snapshot newer than this may
     * already include this close
     */
    filledAt: number | undefined;
  },
): Promise<ClosePnl | undefined> {
  if (!params.closeSide || !params.closePrice) return undefined;
  // Reduce-only: a sell closes a long, a buy closes a short (also holds in
  // hedge mode)
  const positionSide = params.closeSide === 'sell' ? 'long' : 'short';
  const basis = await positionCloseBasis(db, {
    exchangeAccountId: params.exchangeAccountId,
    marketType: params.marketType,
    symbol: params.symbol,
    side: positionSide,
    notAfter: params.filledAt,
  });
  if (basis === undefined) return undefined;
  return closePnl({
    ref: { marketType: params.marketType, symbol: params.symbol },
    positionSide,
    entryPrice: basis.entryPrice,
    closePrice: params.closePrice,
    qty: params.qty,
    leverage: basis.leverage,
  });
}

const TERMINAL_WITHOUT_FILL = new Set(['canceled', 'expired', 'rejected']);

/**
 * The result line for "child orders placed by the exchange" (shared by api's
 * sync claim and engine's fast path; both sides must say the same thing).
 *
 * Three cases, worded separately:
 * - filled → "交易所已按策略平仓/建仓 X @ P" (the exchange closed/opened
 *   X @ P per the strategy);
 * - **final state with zero filled** → say plainly that it didn't fill: two
 *   independent reduce-only plan orders, one closes the whole position first,
 *   the other triggers afterwards and its child order, with no position to
 *   close, is canceled with 0 filled. This used to say "已代为下单" (order
 *   placed on your behalf) regardless, and users would think the second one
 *   executed too;
 * - otherwise (still in flight) → "已代为下单，成交进度以委托列表为准"
 *   (order placed on your behalf; see the order list for fill progress).
 */
export function exchangeChildResultLine(
  lang: NotifyLang,
  params: {
    reduceOnly: boolean;
    filledQuantity: string;
    avgFillPrice?: string | undefined;
    status?: string | undefined;
  },
): string {
  if (Number(params.filledQuantity) > 0) {
    return nt(lang, 'claim-exchange-action-quantity-price-per-strategy', {
      action: nt(lang, params.reduceOnly ? 'claim-closed' : 'claim-opened'),
      quantity: params.filledQuantity,
      price: params.avgFillPrice
        ? nt(lang, 'claim-at-price', { price: params.avgFillPrice })
        : '',
    });
  }
  if (params.status && TERMINAL_WITHOUT_FILL.has(params.status)) {
    return nt(
      lang,
      params.reduceOnly
        ? 'fail-claimed-close-canceled-unfilled'
        : 'fail-claimed-order-canceled-unfilled',
    );
  }
  return nt(lang, 'claim-exchange-placed-order-see-order-list');
}
