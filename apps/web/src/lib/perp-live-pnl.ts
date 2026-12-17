import type { Position, Ticker } from '@hoko/schemas';
import type { LiveEntry } from '@/stores/market';
import { parsePerpSymbol, pnlRatio } from './perp-format';

/**
 * Mark price / unrealized PnL / ROE for perp position rows: **computed live
 * when a fresh real-time mark price exists, otherwise falling back to the
 * snapshot** (Issue #351, design in Discussion #349).
 *
 * ## Why compute live
 *
 * Position rows read the local snapshot `perp_positions`, rebuilt only at
 * the end of each full reconciliation round — while watching, PnL ticks only
 * every half minute; meanwhile the order panel on the same page already uses
 * the real-time mark price from the `md:ticker` WS. Two mark prices on one
 * screen, and the position row's is always stale. Quantity / average entry /
 * margin change slowly (only when adding/reducing) and keep coming from the
 * snapshot; price changes fast and comes from WS.
 *
 * ## Definition (as on the exchange app's positions page, not our own number)
 *
 * - PnL = (mark price − average entry) × qty × direction. `quantity` is in
 *   base (schema `position.quantity`), so linear-contract PnL is in quote
 *   currency, no contract value needed.
 * - ROE = PnL ÷ margin used. **The denominator can only be marginUsed**:
 *   using notional undercounts by a whole leverage multiple (see
 *   perp-format.pnlRatio and the `unrealizedPnlRatio` comment in schemas).
 *   Without margin, fall back to the snapshot's ROE — that's the exchange's
 *   number; stale beats one computed with the wrong denominator.
 * - Coin-margined (inverse contracts with quote USD) is **not computed
 *   live**: PnL is in base with a different formula (contract value ×
 *   (1/entry − 1/mark)), and this panel row prints PnL in quote currency, so
 *   a live number would get the unit wrong. The perp order path only accepts
 *   linear contracts anyway (inverse rejected outright); here the position
 *   mirror may just bring back inverse positions opened elsewhere, so keep
 *   the snapshot values.
 *
 * ## Freshness: when stale, fall back to the snapshot, not the last frame
 *
 * The threshold is the same number as engine's liquidation alert
 * (`liq-alerts/monitor.ts` PRICE_MAX_AGE_MS, 30s): when the WS feed stops,
 * the snapshot's mark price is old but advances every reconciliation round,
 * whereas the last WS frame stays frozen at the moment of disconnect forever.
 * The check reads `Date.now()`, so the caller must use useStaleTick to force
 * re-renders; otherwise nothing recomputes it after the feed stops (lesson
 * of #337).
 */
export const LIVE_MARK_MAX_AGE_MS = 30_000;

export interface PositionPnlView {
  /**
   * Mark price for display (live or snapshot); absent = not in the snapshot
   * either
   */
  markPrice: string | undefined;
  /**
   * Unrealized PnL in quote currency (same definition as the panel's earlier
   * `unrealizedPnlUsd ?? unrealizedPnl`)
   */
  unrealizedPnl: number;
  /** ROE (0.0077 = +0.77%); absent when unavailable */
  ratio: number | undefined;
  /**
   * true = the three numbers above come from the live mark price; false =
   * snapshot values
   */
  live: boolean;
}

type PnlInput = Pick<
  Position,
  | 'ref'
  | 'side'
  | 'quantity'
  | 'entryPrice'
  | 'markPrice'
  | 'unrealizedPnl'
  | 'unrealizedPnlUsd'
  | 'unrealizedPnlRatio'
  | 'marginUsed'
>;

/**
 * Snapshot as is: identical to what the panel read before the change
 */
function snapshotView(p: PnlInput): PositionPnlView {
  return {
    markPrice: p.markPrice,
    unrealizedPnl: Number(p.unrealizedPnlUsd ?? p.unrealizedPnl),
    ratio: pnlRatio(p),
    live: false,
  };
}

/**
 * Inverse contract (coin-margined): unified symbol `BASE-USD-PERP`, whose
 * quote is exactly USD
 */
export function isInversePerp(symbol: string): boolean {
  return parsePerpSymbol(symbol).quote === 'USD';
}

export function livePositionPnl(
  p: PnlInput,
  ticker: LiveEntry<Ticker> | undefined,
  now: number = Date.now(),
): PositionPnlView {
  if (ticker === undefined || now - ticker.at >= LIVE_MARK_MAX_AGE_MS) {
    return snapshotView(p);
  }
  if (isInversePerp(p.ref.symbol)) return snapshotView(p);
  // Empty string / absent / 0 are not prices: besides OKX's mark-price
  // resend frames, a ticker may carry only last without markPrice (see
  // schemas market.ts); last must not stand in then — PnL is defined on the
  // mark price, and using the trade price would produce phantom unrealized
  // profit on illiquid contracts
  const mark = Number(ticker.data.markPrice ?? '');
  const entry = Number(p.entryPrice);
  const qty = Number(p.quantity);
  if (!(mark > 0) || !(entry > 0) || !(qty > 0)) return snapshotView(p);
  const dir = p.side === 'long' ? 1 : -1;
  const pnl = (mark - entry) * qty * dir;
  const margin = Number(p.marginUsed);
  return {
    markPrice: ticker.data.markPrice,
    unrealizedPnl: pnl,
    ratio: margin > 0 ? pnl / margin : pnlRatio(p),
    live: true,
  };
}
