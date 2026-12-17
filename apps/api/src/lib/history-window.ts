import { getAdapter } from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';

/**
 * "How far back this round, and whether to use the deep tier" — window
 * computation shared by the two incremental streams, fills and order history.
 *
 * ## It replaces a hardcoded 3 days
 * Before this, `FILLS_MAX_LOOKBACK_MS = 3 days` was hardcoded in both sync
 * pipelines, taken from the retention window of OKX `/api/v5/trade/fills`.
 * The cost:
 * - **Bitget threw away 87 days**. Its fills endpoint is 90 days by itself,
 *   squeezed to 3 days by this constant;
 * - if the user didn't open the app for a few days (an account with no
 *   positions and no resting orders isn't even in the scheduled scan set), or
 *   sync failed several rounds in a row, once the cursor fell more than 3
 *   days behind those fills were **permanently unrecoverable** — and `fills`
 *   is the lot ledger's only upstream, so the ledger could only fill in
 *   genesis / force write off as `pnl_basis=unknown`, and the review became a
 *   sea of "无法归因" (unattributable) from then on.
 *
 * Windows are now declared truthfully by each adapter
 * (`capabilities.history`), in two tiers, deep and shallow: incremental
 * rounds use the shallow tier (looser rate limits), and only **far behind or
 * the first backfill** switch to the deep tier (longer retention, tighter
 * rate limits).
 */

/**
 * The switch-to-deep criterion keeps a 20% margin: with a 7-day shallow tier,
 * 6 days behind is still fine, 8 days behind only the deep tier can cover.
 * Sitting on the window edge bets the exchange won't shrink it; losing that
 * bet means silently missing data.
 */
const DEEP_MARGIN = 0.8;

/**
 * Overlap lookback for incremental order-history rounds.
 *
 * The fills stream overlaps by a few minutes (a fill is terminal the moment
 * it happens); order history can't copy that: exchanges' order history
 * endpoints **list only terminal orders and filter by creation time** (OKX
 * `begin`/`end` filter on cTime; Bitget `startTime` is unspecified). A child
 * order placed by the exchange at T0, still in flight at the T1 sync (not in
 * history), only filled at T2 — if the cursor has advanced to T1, the next
 * round's `begin=T1` can never pick up this cTime=T0 order, and its fills
 * stay "filled elsewhere" forever.
 *
 * So the lookback must cover a child order's lifetime **from creation to
 * terminal state**. Market triggers/liquidations/settlements take seconds;
 * limit-triggered child orders may rest for days: take 7 days (≤ every
 * exchange's shallow window; OKX's is exactly 7). The cost is paging through
 * a bit more history each round (deduped locally by exchange_order_id,
 * onConflictDoNothing; duplicate rows have no side effects); limit child
 * orders resting more than 7 days before filling still can't be claimed —
 * that's the shallow endpoint's limit.
 */
const ORDER_HISTORY_OVERLAP_MS = 7 * 86_400_000;

export interface HistoryWindowPlan {
  /**
   * This round's `since` (ms), clamped into the tier endpoint's retention
   * window
   */
  since: number;
  /** Use the deep-tier endpoint */
  deep: boolean;
}

/**
 * **Pure function** (exported for unit tests): compute this round's since /
 * deep from the cursor and the two tiers' windows.
 *
 * `windowMs` absent = the exchange hasn't declared a window for this stream →
 * returns undefined and the caller skips (never hit an exchange with a
 * guessed window).
 */
export function planHistoryWindow(args: {
  now: number;
  cursorAt: number | undefined;
  windowMs: number | undefined;
  deepWindowMs: number | undefined;
  /**
   * Overlap lookback for incremental rounds (used by the fills stream; see
   * FILLS_OVERLAP_MS); defaults to 0
   */
  overlapMs?: number;
}): HistoryWindowPlan | undefined {
  const shallow = args.windowMs;
  if (!shallow || shallow <= 0) return undefined;
  const deepAvailable = (args.deepWindowMs ?? 0) > shallow;
  // Never fetched = first backfill: use the deep tier if available, filling
  // in everything possible in one go
  if (args.cursorAt === undefined) {
    const window = deepAvailable ? (args.deepWindowMs as number) : shallow;
    return { since: args.now - window, deep: deepAvailable };
  }
  const lag = args.now - args.cursorAt;
  const deep = deepAvailable && lag > shallow * DEEP_MARGIN;
  const window = deep ? (args.deepWindowMs as number) : shallow;
  return {
    since: Math.max(args.cursorAt - (args.overlapMs ?? 0), args.now - window),
    deep,
  };
}

/**
 * The exchange's declared history capabilities; an empty object when
 * undeclared, and callers degrade item by item on undefined
 */
function historyCaps(exchange: ExchangeId) {
  return getAdapter(exchange).capabilities.history ?? undefined;
}

/** This round's window for incremental fills fetching */
export function planFillsWindow(args: {
  exchange: ExchangeId;
  now: number;
  cursorAt: number | undefined;
  overlapMs: number;
}): HistoryWindowPlan | undefined {
  const caps = historyCaps(args.exchange);
  return planHistoryWindow({
    now: args.now,
    cursorAt: args.cursorAt,
    windowMs: caps?.fillsWindowMs,
    deepWindowMs: caps?.fillsDeepWindowMs,
    overlapMs: args.overlapMs,
  });
}

/**
 * **Which shots** to fire this round for order history (used to claim child
 * orders).
 *
 * ## Why it may be two shots rather than deep-or-shallow
 * Measured on OKX demo trading 2026-09-12:
 * `/trade/orders-history-archive` (deep tier, ~3 months) **does not return
 * `algoClOrdId`** — the same batch of orders had 5 rows with this field in
 * `/trade/orders-history` (shallow tier, 7 days), while the deep tier
 * returned 199 rows with **0** carrying it. The official docs list this field
 * in both endpoints' response tables; reality differs.
 *
 * And `algoClOrdId` is the **only key** for "claiming child orders the
 * exchange placed on our behalf". Going purely by "cursor behind → switch to
 * deep tier", the first sync and the first round after a long disconnect all
 * go deep — those two rounds couldn't claim a single child order, yet they're
 * the two that most need backfilling.
 *
 * So the deep tier isn't a replacement for the shallow one but a
 * **supplement**: the deep tier brings coverage (longer history, order
 * nature), the shallow tier brings the key. The two shots' results are
 * merged and deduped by exchange order id (done by the caller).
 */
export function planOrderHistoryPasses(args: {
  exchange: ExchangeId;
  now: number;
  cursorAt: number | undefined;
}): HistoryWindowPlan[] {
  const caps = historyCaps(args.exchange);
  if (!caps?.orderHistory) return [];
  const plan = planHistoryWindow({
    now: args.now,
    cursorAt: args.cursorAt,
    windowMs: caps.orderHistoryWindowMs,
    deepWindowMs: caps.orderHistoryDeepWindowMs,
    overlapMs: Math.min(
      ORDER_HISTORY_OVERLAP_MS,
      caps.orderHistoryWindowMs ?? ORDER_HISTORY_OVERLAP_MS,
    ),
  });
  if (!plan) return [];
  if (!plan.deep) return [plan];
  // Besides the deep-tier shot, **always add a shallow-tier shot**: the key is
  // only in the shallow tier (see above).
  // The shallow start uses its own window, independent of the cursor — what
  // it must cover is "the most recent stretch".
  return [
    plan,
    { since: args.now - (caps.orderHistoryWindowMs ?? 0), deep: false },
  ];
}

/**
 * The earliest time the exchange's **fills** can be fetched back to (for
 * "how far back" read paths like candle buy/sell markers).
 * Falls back to 3 days when undeclared — that was this repo's behavior before
 * the rework; better to query less than falsely claim more is available.
 */
export function fillsFloor(exchange: ExchangeId, now: number): number {
  const caps = historyCaps(exchange);
  const window =
    caps?.fillsDeepWindowMs ?? caps?.fillsWindowMs ?? 3 * 86_400_000;
  return now - window;
}
