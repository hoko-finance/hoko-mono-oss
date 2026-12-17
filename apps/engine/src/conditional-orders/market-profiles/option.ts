import {
  type InstrumentRef,
  isPremiumAxisSource,
  limitPriceFromOffsetPct,
  type OptionUnderlying,
  optionPerpRefSymbol,
} from '@hoko/schemas';
import { decStr } from '../../lib/util';
import {
  BOOK_UNAVAILABLE,
  bookTopOutsideBand,
  clampToPriceBand,
  sweepPrice,
  usableOffsetPct,
} from '../close-pricing';
import type { ConditionalRow, ExecOutcome } from '../executor';
import type {
  BreakevenPorts,
  CloseCtx,
  ClosePosition,
  CloseSides,
  FeedPorts,
  Halt,
  MarketProfile,
  PricedCloseCtx,
  QtyGrid,
} from '../market-profile';

/**
 * Option market profile (#1490): the option side of the one close skeleton
 * (executor.placeClose) and of the monitor's per-market reads.
 *
 * Why options carry machinery perps don't (unconditional conflict clearing,
 * a foreign-sell reservation scan, sweeping the book): OKX options have no
 * reduceOnly (the capability `optionReduceOnly` is false), so overselling a
 * bought option is a naked short, and the same-contract close lock plus the
 * reservation are the only guards. The reasons are at each hook.
 */

type Trigger = Parameters<MarketProfile['currentPrice']>[2];
type Env = Parameters<MarketProfile['currentPrice']>[3];

// ---------- Close pipeline hooks ----------

/** An option buyer always exits by selling (closing a long) */
function optionResolveSides(): CloseSides {
  return { positionSide: 'long', closeSide: 'sell' };
}

/**
 * The first long position on the symbol with a positive quantity — zero rows
 * are skipped, same rule as the perp hook (#1515).
 *
 * It used to take the first long match as is and call a zero match "no
 * position", so a zero row listed ahead of the real one hid the real one:
 * the leg soft-failed `no_position` round after round while the position it
 * protects sat right behind it. Exchanges do hand back such rows — Deribit's
 * private/get_positions returns `size=0` / `direction=zero` rows (deribit-api
 * gotchas.md, section 成交、手续费与合约名) — and only the Deribit adapter is known to
 * drop them (mapDeribitPosition), so the hook can't rely on every adapter
 * filtering them out.
 */
function optionPickPosition(
  positions: ClosePosition[],
  row: ConditionalRow,
): ClosePosition | undefined {
  return positions.find(
    (p) =>
      p.ref.symbol === row.symbol &&
      p.side === 'long' &&
      Number(p.quantity) > 0,
  );
}

async function optionClearConflicts(ctx: CloseCtx): Promise<void> {
  const { ops, client, ref, args } = ctx;
  const { row, account } = args;
  // Audit E1 + pre-launch audit #2: SL / timed close triggers always
  // **unconditionally** cancel in-flight same-contract sell orders first
  // (per the exchange's open list, foreign orders included). This used to
  // be gated on "local reserved > 0" — but sell orders placed elsewhere
  // (the exchange app) have no local row and reserved is always 0, which
  // is precisely the most dangerous case: skipping the clearing, closable
  // is computed from the whole position, and once this IOC and the foreign
  // sell both fill = oversold, a naked short outright under OKX
  // multi-currency / portfolio margin (tdMode cross sells don't check the
  // position). Scanning/cancelling is fail-open throughout (handled inside
  // cancelSellConflicts), so it never locks the SL out.
  // Trade-off unchanged: cancel **only** on sl / timed_close triggers —
  // cancelling an SL on a TP trigger makes no sense and would hit the
  // user's other sell orders elsewhere; exit priority sl > tp is an
  // explicit business choice.
  if (args.reason === 'sl' || args.reason === 'timed_close') {
    await ops.cancelSellConflicts(client, ref, row, account, ctx.held);
  }
}

async function optionReservedQty(ctx: CloseCtx): Promise<number> {
  const { ops, client, ref, args } = ctx;
  const { row, account } = args;
  // Pre-launch audit #2-R2: a tp trigger doesn't cancel foreign sell
  // orders (business choice unchanged), but they must **count as
  // reserved** — reservedCloseQty only counts local rows, and same-contract
  // sells placed elsewhere (the exchange app) have none; without folding
  // them in, closable is computed from the whole position and once both
  // fill it's oversold (OKX options have no reduceOnly; a naked short
  // outright under cross). Leftovers after sl/timed_close clearing (cancel
  // failed / newly placed) are folded in too. A scan failure is fail-open
  // and counts 0 = falls back to the purely local definition (the
  // pre-change status quo), never locking the exit out.
  const foreign = await ops.scanForeignSellReserved(client, ref, account.id);
  // 'option' counts **every** in-flight sell on the contract, not only
  // reduceOnly ones (why: see reservedCloseQty)
  return (
    (await ops.reservedCloseQty(account.id, row.symbol, 'option')) + foreign
  );
}

async function optionGridOf(ctx: PricedCloseCtx): Promise<QtyGrid | Halt> {
  const { ops, ref, args, marketEnv } = ctx;
  // -- Pre-launch audit #1: align trigger qty to the contract grid (lot
  //    step + minimum) --
  // Same data source as entry-side affordableBaseQty (lotSize /
  // minTradeSize from the option chain quote, falling back to the
  // contract multiplier). Missing metadata stays fail-closed — never place
  // an order that may be rejected with an unknown grid — but as a **soft
  // failure that keeps monitoring** ('meta_unavailable' is in monitor's
  // SOFT_RETRY_REASONS), never final state failed.
  const grid = await ops.closeQtyGrid(
    ref,
    marketEnv,
    args.row.expiresAt?.getTime(),
  );
  if (!grid) {
    return { halt: { ok: true, placed: false, reason: 'meta_unavailable' } };
  }
  return grid;
}

/**
 * Option pricing + placement. Market execution = IOC sweeping the book
 * (partial fills are retried by the monitor with a fresh book each time);
 * limit execution = base × (1 − offset%) as GTC.
 *
 * Two deliberate differences from perpPriceAndPlace (#1515):
 * - **Percent concession only, `limitOffsetAbs` is ignored.** No option leg
 *   carries it: every creator (option planners, the option protection set's
 *   strictObject `offsetPct`) writes `limitOffsetPct` only, the web editors
 *   offer no absolute track for options, and the one write path that could
 *   (the single-leg PATCH, whose `conditionalExecution` is shared with perps)
 *   refuses it for option legs (`field_not_amendable`, planLegAmend). The unit
 *   would be ill-defined anyway: the base here is a premium (the trigger
 *   line on the premium axis, the best bid otherwise) while a cross-axis
 *   leg's trigger is an index / perp price, so "trigger − N" has no single
 *   meaning. A stray abs on a legacy row is dropped, never interpreted.
 * - **The GTC limit isn't clamped into the price band** (see
 *   clampToPriceBand); a band reject is a hard retry instead of a dead leg
 *   (placeSell's catch).
 */
async function optionPriceAndPlace(
  ctx: PricedCloseCtx,
  qty: number,
): Promise<ExecOutcome> {
  const { ops, client, ref, args, pos, marketEnv } = ctx;
  const { row } = args;
  // -- Pricing --
  let px: string;
  let tif: 'gtc' | 'ioc';
  /**
   * Price was clamped at the price band edge → rounding must go inward
   * (audit T3 re-review)
   */
  let bandClamped = false;
  if (args.execution.type === 'limit') {
    let base = args.premiumBasePx;
    if (!base) {
      const top = await ops.bookTop(ref, marketEnv, 'bids');
      if (top === BOOK_UNAVAILABLE)
        return { ok: false, retriable: true, error: BOOK_UNAVAILABLE };
      if (!top) return { ok: false, retriable: true, error: 'no_liquidity' };
      base = top;
    }
    // Concession always points to the easier-to-fill side (audit H3): an
    // option buyer always exits by selling → concede downward. Previously
    // the sign was added as-is regardless of direction, so an offset of 1
    // put the sell above the base price, never filling in a falling
    // market until cancelled at TTL, and the protection vanished. Same
    // direction semantics as limitOffsetAbs
    const price = usableOffsetPct(args.execution.limitOffsetPct, row)
      ? limitPriceFromOffsetPct({
          triggerPrice: Number(base),
          offsetPct: Number(args.execution.limitOffsetPct ?? 0),
          closeSide: 'sell',
        })
      : Number(base);
    if (!(price > 0)) {
      return { ok: false, retriable: false, error: 'invalid_limit_price' };
    }
    px = decStr(price);
    tif = 'gtc';
  } else {
    const book = await ops.book(ref, marketEnv);
    if (book === BOOK_UNAVAILABLE) {
      return { ok: false, retriable: true, error: BOOK_UNAVAILABLE };
    }
    if (!book.bids.length) {
      return { ok: false, retriable: true, error: 'no_liquidity' };
    }
    const band = await ops.priceBand(ref, marketEnv);
    // Audit T3: the best bid itself is outside the band → no valid
    // fillable price right now; don't send an IOC doomed to fill nothing
    // (that only burns the hard retry budget as ioc_partial:0). Soft
    // failure keeps monitoring ('price_band_blocked' is in monitor's
    // SOFT_RETRY_REASONS), same definition as api's close path
    const top = book.bids[0]?.[0] ?? '';
    if (bookTopOutsideBand(top, 'sell', band)) {
      console.log(
        `[audit] conditional close blocked by price band id=${row.id} symbol=${row.symbol} top=${top} minSell=${band?.minSell ?? '-'}`,
      );
      return { ok: true, placed: false, reason: 'price_band_blocked' };
    }
    // Audit T3: the price after the slippage buffer must stay inside the
    // exchange's price band, or the whole order is rejected
    const raw = sweepPrice(book.bids, qty, 'sell');
    px = clampToPriceBand(raw, 'sell', band);
    /**
     * The clamp actually changed the price = this order sits right on the
     * band edge (audit T3 re-review, same definition as api's close path).
     * Letting the adapter round to tickSize **nearest** then could push it
     * half a tick back outside the band and earn a pointless 51006. Use
     * the conservative direction instead — for a sell sitting at the
     * minimum sell price, ceil is exactly "inward".
     */
    bandClamped = px !== raw;
    tif = 'ioc';
  }

  return ops.placeSell(
    client,
    args,
    ref,
    qty,
    px,
    tif,
    pos.marginMode,
    // Limit execution rounds **up** to the tick: the offset is the user's
    // max slippage, and option ticks are coarse (Deribit 0.0005 above
    // 0.005, ~2% of a 0.027 premium), so rounding to nearest — let alone
    // conceding down as perps do — can overshoot it by a whole tick.
    // Demo 2026-11-22: 0.027 × (1 − 2%) = 0.02646 went out unrounded and
    // Deribit snapped it to 0.0265. Up keeps slippage ≤ the configured cap;
    // the price actually sent is written back from the ack (placeSell).
    tif === 'gtc' || bandClamped ? 'up' : undefined,
  );
}

// ---------- Monitor hooks ----------

/**
 * Audit H9: current price for the `premium` trigger source — **mark price
 * first, last only as a fallback**.
 *
 * This fallback belongs to the premium (= option **mark price**) track
 * itself; it isn't an implementation of "last price": users who want to
 * judge by the option's own trades pick `premium_last`, whose branch reads
 * only `lastTradePrice` and never falls back (Discussion #294). Don't change
 * this to last-first — that would be H9 recurring.
 *
 * `last` is "the most recent trade", which on an illiquid strike can be
 * hours old: after one trade at 0.05 nobody trades again, the mark has long
 * dropped to 0.02, and the 0.03 stop line never gets its turn. price-bus's
 * freshness gate (E11) can't catch this staleness — it measures **frame
 * arrival time**, the mark-price channel keeps pushing, and the adapter
 * resends based on the latest ticker frame (carrying the old last with a
 * new ts), so frames are always fresh while the last inside is always that
 * old trade. "No new push" means "no change" for bid/ask (the value is still
 * current) but only "no new trade" for last — two semantics on one data
 * channel that can only be separated on the consumer side.
 *
 * Using the mark price also **matches the creating side**:
 * `lib/conditional-orders.ts` uses the chain mark price as the premium
 * reference (option quotes don't even have a last field), and so do the
 * option order panel's "标记价" (Mark price) tier and position valuation. On
 * active contracts the two track closely; the difference only shows on
 * illiquid ones — exactly the only place it can go wrong.
 */
export function premiumPrice(t: {
  last: string;
  markPrice?: string;
}): number | undefined {
  const mark = Number(t.markPrice ?? 0);
  if (mark > 0) return mark;
  const last = Number(t.last);
  return last > 0 ? last : undefined;
}

/**
 * Current price for the `premium_last` trigger source (Discussion #294):
 * **only** `lastTradePrice`, with no fallback at all.
 *
 * The parameter takes the `Ticker`'s three price fields rather than just
 * `lastTradePrice` so that "never falls back" is testable: a check feeds a
 * ticker with `last` and `markPrice` but no `lastTradePrice`, and passes
 * only on `undefined`. Both fallback paths (the Deribit adapter's
 * `last_price ?? mark_price`, premiumPrice's "mark first") are right at hand;
 * if someone ever adds a fallback "while at it", the check goes red on the
 * spot.
 */
export function premiumLastPrice(t: {
  last?: string;
  markPrice?: string;
  lastTradePrice?: string;
}): number | undefined {
  const px = Number(t.lastTradePrice ?? 0);
  return px > 0 ? px : undefined;
}

/**
 * Unified symbol → underlying (first segment with the linear suffix
 * stripped: BTC_USD / BTC_USDC → BTC)
 */
function underlyingOf(symbol: string): OptionUnderlying {
  const head = symbol.split('-')[0] ?? '';
  return (head.split('_')[0] ?? 'BTC') as OptionUnderlying;
}

/**
 * Unified ref for perp trigger sources (same basis as the creating side's
 * perpRefFor)
 */
function perpRefOf(row: ConditionalRow): InstrumentRef {
  const underlying = underlyingOf(row.symbol);
  return {
    exchange: row.exchange,
    marketType: 'perp',
    symbol: optionPerpRefSymbol(row.exchange, underlying),
  };
}

function optionSubscribeFeeds(
  feeds: FeedPorts,
  row: ConditionalRow,
  trigger: Trigger,
  marketEnv: Env,
  onTick: () => void,
): Array<() => void> {
  const unsubs: Array<() => void> = [];
  switch (trigger.source) {
    // Both premium-axis sources subscribe to the same feed (the option's own
    // ticker): premium takes markPrice from it, premium_last takes
    // lastTradePrice (see currentPrice)
    case 'premium':
    case 'premium_last': {
      const ref: InstrumentRef = {
        exchange: row.exchange,
        marketType: 'option',
        symbol: row.symbol,
      };
      unsubs.push(feeds.bus.subscribeTicker(marketEnv, ref, onTick));
      break;
    }
    case 'underlying':
    case 'spot': {
      unsubs.push(
        feeds.bus.subscribeIndex(
          row.exchange,
          marketEnv,
          underlyingOf(row.symbol),
          onTick,
        ),
      );
      break;
    }
    case 'perp': {
      unsubs.push(feeds.bus.subscribeTicker(marketEnv, perpRefOf(row), onTick));
      break;
    }
  }
  return unsubs;
}

function optionCurrentPrice(
  feeds: FeedPorts,
  row: ConditionalRow,
  trigger: Trigger,
  marketEnv: Env,
): number | undefined {
  switch (trigger.source) {
    case 'premium': {
      const ticker = feeds.bus.lastTicker(marketEnv, {
        exchange: row.exchange,
        marketType: 'option',
        symbol: row.symbol,
      });
      if (!ticker) return undefined;
      return premiumPrice(ticker);
    }
    /**
     * "Option last price" (Discussion #294): reads only the contract's own
     * **real trade price**, **never falling back to the mark price** — same
     * basis as item 1 of the monitor's perpIndexPrice. On illiquid strikes the
     * two tracks can differ several-fold (the mark is continuously updated by
     * the pricing model; the trade price may be from hours ago), and
     * falling back would move the line the user explicitly chose onto the
     * other track — exactly audit H9's incident pattern.
     *
     * `Ticker.last` can't be used: in the Deribit adapter it's
     * `last_price ?? mark_price`, and in OKX mark-price resend frames with no
     * base frame it's `'0'`. The real trade price is in `lastTradePrice`,
     * absent if upstream lacks it — unreadable means skip this round (the
     * leg keeps monitoring, waiting for the next trade).
     *
     * Deliberately **not** freshness-gated on trade time: staleness is part
     * of this source's semantics ("no new push" for a trade price only means
     * "no new trade"), and choosing it means accepting trigger lag; the
     * dropdown's ⓘ says so plainly, and both the default and the
     * recommendation are the mark price.
     */
    case 'premium_last': {
      const ticker = feeds.bus.lastTicker(marketEnv, {
        exchange: row.exchange,
        marketType: 'option',
        symbol: row.symbol,
      });
      if (!ticker) return undefined;
      return premiumLastPrice(ticker);
    }
    case 'underlying':
    case 'spot': {
      const idx = feeds.bus.lastIndex(
        row.exchange,
        marketEnv,
        underlyingOf(row.symbol),
      );
      const price = idx ? Number(idx.price) : 0;
      return price > 0 ? price : undefined;
    }
    case 'perp': {
      const ticker = feeds.bus.lastTicker(marketEnv, perpRefOf(row));
      if (!ticker) return undefined;
      const price =
        trigger.basis === 'mark'
          ? feeds.markOrLast(row.symbol, ticker)
          : Number(ticker.last);
      return price > 0 ? price : undefined;
    }
  }
  return undefined;
}

/**
 * Option breakeven inputs: the fee read from the lot ledger (#728) and the
 * current price for the "breakeven already crossed" check (fetched before
 * the CAS for the same reason as the fee; see applyBreakeven)
 */
async function optionBreakevenInputs(
  ports: BreakevenPorts,
  row: ConditionalRow,
): Promise<{ feePct: number; crossCheckPrice: number | undefined }> {
  const feePct = await ports.optionBreakevenFee(row);
  const crossCheckPrice = await ports.optionBreakevenMarkPrice(row);
  return { feePct, crossCheckPrice };
}

export const optionProfile: MarketProfile = {
  marketType: 'option',
  closeLogTag: '',
  resolveSides: optionResolveSides,
  pickPosition: optionPickPosition,
  clearConflicts: optionClearConflicts,
  reservedQty: optionReservedQty,
  qtyGrid: optionGridOf,
  priceAndPlace: optionPriceAndPlace,
  // The expiresAt fallback exists, and option position queries have a known
  // quirk of momentarily returning empty (see monitor.failOrRetry)
  noPositionExhausted: 'keep_monitoring',
  // Not frozen: staged reaping's denominator takes stagedReapBase's fallback
  // branch instead (see frozenBaseQtyFor)
  freezesBaseOnTerminalSource: false,
  // Options use the premium threshold, not a contract tick (audit W-L5)
  reanchorAlignsToContractTick: false,
  /**
   * Always the long lots, whatever the spec says: buyers only, and option
   * legs needn't declare a side (#1492 phase 3). Position-level option legs
   * (the option protection set) used to get no lots here, so their breakeven
   * fee fell back to the exchange's premium cap — 15% round trip on OKX
   * instead of the real ~2–4% — which put the line above the market and
   * clamped it, for good, to the bare entry (exit at a loss of the fees).
   */
  positionLotSide: () => 'long',
  // Only the premium axis shares a basis with the option's own price (review
  // item 9; see monitor.fire)
  limitBaseFollowsTrigger: (source) => isPremiumAxisSource(source),
  subscribeFeeds: optionSubscribeFeeds,
  currentPrice: optionCurrentPrice,
  // Option closes are always sells
  isCloseChildOrder: (o) => o.side === 'sell',
  breakevenInputs: optionBreakevenInputs,
  breakevenClampsToEntry: true,
};
