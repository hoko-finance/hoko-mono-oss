import {
  type CandleInterval,
  type ConditionalOrderView,
  candleIntervalMs,
  type Fill,
  type Order,
  type PerpPanelPosition,
  type PerpPlanOrder,
  type Position,
  perpLegTriggerSource,
} from '@hoko/schemas';
import { t } from '@/i18n';
import { backstopArmedPrice } from '@/lib/breakeven-backstop';
import {
  type BreakevenFloor,
  breakevenFloorOf,
} from '@/lib/breakeven-floor-hint';
import {
  LADDER_NEXT_KEY_PREFIX,
  type LadderPreview,
  ladderPreviewOf,
} from '@/lib/ladder-preview';
import { fmtSignedUsd, fmtSize, pnlRatio } from '@/lib/perp-format';
import { platformLegQty } from '@/lib/perp-leg-drafts';
import { trailingFloorOf, trailingLineOf } from '@/lib/perp-trailing-line';
import { fmtPrice } from '@/lib/price-format';
import {
  riskReward,
  riskRewardText,
  weightedRiskReward,
} from '@/lib/risk-reward';
import { truncFixed, truncTo } from '@/lib/truncate';

/**
 * The user's "own" data overlaid on the candlesticks (#600): fill points,
 * entry / liquidation prices, resting order lines.
 *
 * This only does the **data side** — what to pick, how to merge, what labels
 * say; each chart draws for itself: the basic chart (Vela,
 * lib/vela/overlay.ts) as native indicator labels + lines, TradingView as
 * Datafeed marks + locked horizontal lines. Both share one definition, so
 * switching charts never shows two sets of numbers.
 */

const H = 3_600_000;
const DAY = 24 * H;
/**
 * Daily (`1D`) open time on both exchanges: UTC+8 midnight (= UTC 16:00,
 * measured in #599). Minute / hour bars align to UTC hours, regardless of
 * UTC+8 (4-hour boundaries coincide in both).
 */
const DAILY_OPEN_OFFSET = 8 * H;

/**
 * Which candle a moment falls in, returning that candle's **open time**
 * (same definition as the candle's ts).
 *
 * Daily bars can't be cut at UTC midnight: both exchanges open daily bars at
 * UTC+8, so fills after UTC 16:00 belong to the "next day's" bar. The basic
 * chart used to cut at UTC, so evening fills were marked on the previous
 * day's candle (or not shown at all, matching no candle in time).
 */
export function barOpenOf(ts: number, interval: CandleInterval): number {
  if (interval === '1D') {
    return Math.floor((ts + DAILY_OPEN_OFFSET) / DAY) * DAY - DAILY_OPEN_OFFSET;
  }
  const step = candleIntervalMs[interval];
  return Math.floor(ts / step) * step;
}

export interface FillGroup {
  /** Open time of the containing candle (ms) */
  ts: number;
  side: 'buy' | 'sell';
  /**
   * Open / close (`Fill.effect`), so the marker can say "open long" / "close
   * short" rather than a bare buy / sell: on a perp a sell either opens a
   * short or closes a long. Absent = upstream didn't say (net mode,
   * Deribit) — the marker stays buy / sell rather than guessing; in net mode
   * one fill can even close a short and open a long at once
   */
  effect?: 'open' | 'close';
  qty: number;
  /** Volume-weighted average price — the actual cost of this batch of fills */
  avgPrice: number;
  /**
   * The fills merged into this point, oldest first (the hover lists them;
   * what is drawn only uses the totals above)
   */
  fills: Fill[];
}

/**
 * Fills → points merged per candle. **Same candle + same side + same
 * open/close merge into one** (a close-short and an open-long in one bar
 * are both buys but stay two points): one market order may split into dozens of fills on the exchange,
 * and drawing each would pile a clump of arrows on one candle — unreadable
 * and uninformative.
 *
 * Nothing before `fromTs`: for candles not on the chart, the chart would pile
 * the points onto the leftmost candle, looking like "just filled at this
 * price".
 */
export function groupFills(
  fills: Fill[],
  /**
   * Interval, or "moment → containing candle's open time" (the basic chart's
   * derived intervals, #964)
   */
  interval: CandleInterval | ((ts: number) => number),
  fromTs = 0,
): FillGroup[] {
  const openOf =
    typeof interval === 'function'
      ? interval
      : (ts: number) => barOpenOf(ts, interval);
  const groups = new Map<
    string,
    {
      ts: number;
      side: 'buy' | 'sell';
      effect?: 'open' | 'close';
      qty: number;
      notional: number;
      fills: Fill[];
    }
  >();
  for (const f of fills) {
    const bucket = openOf(f.ts);
    if (bucket < fromTs) continue;
    const qty = Number(f.quantity);
    const px = Number(f.price);
    if (!(qty > 0) || !Number.isFinite(px)) continue;
    const key = `${bucket}:${f.side}:${f.effect ?? ''}`;
    const g = groups.get(key) ?? {
      ts: bucket,
      side: f.side,
      ...(f.effect ? { effect: f.effect } : {}),
      qty: 0,
      notional: 0,
      fills: [],
    };
    g.qty += qty;
    g.notional += qty * px;
    g.fills.push(f);
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        a.ts - b.ts ||
        (a.side === b.side ? 0 : a.side === 'buy' ? -1 : 1) ||
        effectOrder(a.effect) - effectOrder(b.effect),
    )
    .map((g) => ({
      ts: g.ts,
      side: g.side,
      ...(g.effect ? { effect: g.effect } : {}),
      qty: g.qty,
      avgPrice: g.notional / g.qty,
      fills: g.fills.sort((a, b) => a.ts - b.ts),
    }));
}

/** Within one bar and side: closes before opens (a flip closes first) */
function effectOrder(effect: FillGroup['effect']): number {
  return effect === 'close' ? 0 : effect === 'open' ? 1 : 2;
}

/**
 * Stable id part of a fill point. Without `effect` it stays `ts:side` (the
 * pre-open/close form), so points of fills that don't carry one keep their ids
 */
export function fillGroupKey(g: Pick<FillGroup, 'ts' | 'side' | 'effect'>) {
  return g.effect ? `${g.ts}:${g.side}:${g.effect}` : `${g.ts}:${g.side}`;
}

/**
 * What a fill point is called: open / close long / short when the exchange
 * said open or close, else buy / sell. buy+open = long opened, sell+close = long
 * closed, and the mirror for shorts
 */
export function fillGroupLabel(g: Pick<FillGroup, 'side' | 'effect'>): string {
  const buy = g.side === 'buy';
  if (g.effect === 'open') {
    return buy ? t('perp-open-long') : t('perp-open-short');
  }
  if (g.effect === 'close') {
    return buy ? t('perp-close-short') : t('perp-close-long');
  }
  return buy ? t('order-buy-short') : t('order-sell-short');
}

export type PriceLevelKind =
  | 'entry'
  | 'liq'
  | 'breakeven'
  | 'order'
  /**
   * A position's TP / SL legs (#1021; drawn only by the basic chart, see
   * protectionLevels)
   */
  | 'tp'
  | 'sl'
  /**
   * An armed breakeven backstop (#1488): its own kind, not 'sl' — it isn't a
   * stop the user placed (no ×, no drag, no est. PnL / share / risk-reward,
   * not counted in the entry card's "止损 N" (SL N)), and it isn't the
   * exchange's breakeven price ('breakeven', amber) either, though both sit
   * near entry + fees
   */
  | 'backstop'
  /**
   * The breakeven ladder's preview (#2244): where the stop goes when the
   * next TP fills (`ladderPreviewOf`). Faint and read-only, nothing is on
   * the exchange or the platform at that price; its own kind so no stop /
   * breakeven host (×, drag, the exchange-breakeven tooltip, the entry
   * card's SL count) ever takes it for theirs
   */
  | 'ladderNext';

export interface PriceLevel {
  /**
   * Identity key: incremental updates (deleting and creating a line is async
   * on the TradingView side) compare by it; a changed price or text means a
   * different line
   */
  key: string;
  kind: PriceLevelKind;
  price: number;
  /**
   * Up color for long entries / buy orders, down color for short entries /
   * sell orders / liquidation
   */
  tone: 'up' | 'down';
  label: string;
  /**
   * The name in the small-screen chart's compact tag (#1661, see
   * priceLevelText's `compact`): shorter wording of `label` ("多" for the
   * entry, "TP2" for a TP step). Absent = `label`
   */
  compactLabel?: string;
  /**
   * Resting order lines only: the basic chart hands the draggable ones to the
   * order-line layer (#942), and uses this to drop them here so they aren't
   * drawn twice
   */
  orderId?: string;
  /**
   * Entry line only: the position's unrealized PnL (in USD, same definition
   * as the position card: `unrealizedPnlUsd ?? unrealizedPnl`). The basic
   * chart writes it into the label and switches the label to the down color
   * on a loss (#964); TradingView doesn't read it
   */
  pnl?: number;
  /**
   * Entry line only (#1042): position size and ROE (same definition as the
   * position card's pnlRatio, as a fraction: 0.3982 = 39.82%)
   */
  quantity?: string;
  pnlRatio?: number;
  /**
   * Which position it belongs to (`positionIdentity`: side + margin mode).
   * The × / reverse on the entry line (#1043) finds the position by it — in
   * hedge mode, or with cross and isolated coexisting, one contract has more
   * than one position
   */
  who?: string;
  /**
   * TP/SL lines only (#1044): estimated PnL at the trigger price; definition
   * in estimateTpslPnl
   */
  est?: TpslPnlEstimate;
  /**
   * The inputs to `est` (except the trigger price): when dragging this line
   * to a new price (#1049), est. PnL and ROE are recomputed at the pointer's
   * price and the label follows the drag (2026-10-17). Legs that can't be
   * estimated (trailing legs with only an activation price, unreadable size)
   * lack it and show only the price while dragging
   */
  estBasis?: TpslEstBasis;
  /**
   * TP/SL lines only (#1045): which leg on which carrier this is — the × on
   * the chart uses it to find the placed leg in the protection set. `id` is
   * the carrier's own order id: exchange order-attached = orderId (shared by
   * both legs, told apart by side), plan order = planOrderId, platform leg =
   * conditionalId
   */
  leg?: ProtectionLegRef;
  /**
   * TP/SL lines only (#1630): the leg's trigger track. Dragging the line
   * (re-price, `+TP` split) judges "fires once placed" and shades the drop
   * zone against **this** track's current price — a TP on last judged on mark
   * would accept a price the last trade already passed. Absent when the
   * carrier doesn't say (a plan-order leg whose order isn't loaded yet):
   * callers fall back to mark, the old reference
   */
  source?: 'last' | 'mark' | 'index';
  /**
   * TP/SL lines only (#1049): why this line's trigger price can't be dragged
   * on the chart. A trailing leg's (`trailing`) line follows the market, and
   * what's edited is activation / callback rather than a price; a paused leg
   * (`paused`) must be resumed first. Absent = fixed trigger price, draggable
   * (whether it can really be changed is decided by the editor / server per
   * carrier)
   */
  dragLock?: 'trailing' | 'paused';
  /**
   * Fixed platform SL lines only (#1511): the breakeven floor under the
   * leg. The line is drawn at the effective price (the floor once it
   * governs); dragging it to the worse side of the floor saves the user's
   * price but the line stays at the floor — the drag label and the host say
   * so instead of letting the line "snap back" unexplained
   */
  breakevenFloor?: BreakevenFloor;
  /**
   * TP/SL lines only (#1428): this leg's share of the position (fraction,
   * 0.5 = 50%), written into the label as `· 50%`. Set only when it tells
   * something — this side has more than one leg, or the single leg isn't the
   * whole position — and only when the leg's size is known (legShareOf)
   */
  share?: number;
  /**
   * TP/SL lines only: risk-reward ratio written at the end of the label
   * (`盈亏比 2.5`). Only when the position has a fixed SL on the loss side
   * of the entry (breakeven / locked-in stops risk nothing): on each fixed TP
   * tier its own ratio against the farthest such SL; on that SL, the
   * share-weighted ratio of all tiers when TP has ≥ 2 (with one tier it would
   * repeat that tier's). Rules in protectionLevels; riskReward /
   * weightedRiskReward in lib/risk-reward. A relabel at another price / size
   * (dragging, split preview) drops it rather than show the old ratio
   */
  rr?: number;
  /**
   * SL / backstop lines of a ladder position (#2244): where this stop goes
   * when the next TP fills — the hover popover and the tap menu say it
   */
  ladderNext?: LadderPreview;
}

export interface ProtectionLegRef {
  carrier: 'exchange' | 'plan' | 'platform';
  id: string;
  side: 'tp' | 'sl';
}

/**
 * Default taker fee tiers (for #1044's TP/SL estimated fees): used when the
 * account's real fee rate is unavailable, with the UI marking "按默认费率估"
 * (estimated at default fee rate).
 * Source: both exchanges' public fee schedules, regular user (VIP0 / Lv1)
 * perp taker tier — OKX 0.05%, Bitget 0.06%; demo trading accounts have the
 * same defaults (measured in #697: Bitget all-fee-rate returns 0.0006, OKX
 * trade-fee 0.05%; see repo memory bitget-fee-rate-endpoint-404). The chart
 * reads the account's real rate from GET /perps/fee-rate (#2225,
 * `usePerpTakerFeeRate`) and only falls back to this table, marked, when
 * that's unreadable or still loading (Deribit etc. have no read at all).
 */
export const DEFAULT_TAKER_FEE_RATE_BY_EXCHANGE: Readonly<
  Record<string, number>
> = { okx: 0.0005, bitget: 0.0006 };
/**
 * Exchanges not in the table (Deribit etc.): take the higher tier — better
 * to overestimate fees
 */
const FALLBACK_TAKER_FEE_RATE = 0.0006;

/**
 * The taker rate an estimate uses: the account's real one when known, else
 * the exchange's default tier, flagged `feeDefault` so the UI can say
 * "按默认费率估". One place for #1044's TP/SL popover and the draft SL's
 * (#1826), so the two never quote different rates for the same account
 */
export function takerFeeRateOf(
  exchange: string,
  feeRate?: number | undefined,
): { feeRate: number; feeDefault: boolean } {
  return feeRate === undefined
    ? {
        feeRate:
          DEFAULT_TAKER_FEE_RATE_BY_EXCHANGE[exchange] ??
          FALLBACK_TAKER_FEE_RATE,
        feeDefault: true,
      }
    : { feeRate, feeDefault: false };
}

export interface TpslPnlEstimate {
  /**
   * Estimated PnL excluding fees (in USD): (trigger price − average entry) ×
   * quantity × direction
   */
  gross: number;
  /**
   * ROE on this leg's share of margin (ROE definition); absent when margin is
   * unavailable
   */
  ratio?: number;
  /**
   * Estimated close fee (trigger price × quantity × taker rate, estimated for
   * the closing trade)
   */
  fee: number;
  /** After deducting the close fee */
  net: number;
  feeRate: number;
  /**
   * The fee rate is the default tier (the account's real rate unavailable):
   * the UI marks "按默认费率估" (estimated at default fee rate)
   */
  feeDefault: boolean;
}

/**
 * Estimated PnL once a TP/SL triggers (#1044; decided: labels **don't
 * deduct** fees by default, the popover gives both numbers).
 *
 * Computed at the **trigger price**: an SL's actual fill slips, so this is
 * just "roughly what it is when this line is hit", and the copy always says
 * "预估" (Est.). ROE allocates margin by the leg's share of the position (a
 * leg closing 30% uses 30% of the margin as the denominator), same
 * definition as the position card's ROE.
 */
/**
 * estimateTpslPnl's inputs other than the trigger price: fixed per leg, so
 * changing the trigger price re-estimates (when dragging a line to a new
 * price)
 */
export type TpslEstBasis = Omit<
  Parameters<typeof estimateTpslPnl>[0],
  'triggerPrice'
>;

export function estimateTpslPnl(p: {
  side: 'long' | 'short';
  entryPrice: number;
  triggerPrice: number;
  /** How much this leg closes (in coins) */
  quantity: number;
  /**
   * The whole position's size and margin: this leg's margin is allocated
   * proportionally
   */
  positionQuantity: number;
  marginUsed?: number | undefined;
  /**
   * The account's real taker fee rate; if absent, estimate with the
   * exchange's default tier (DEFAULT_TAKER_FEE_RATE_BY_EXCHANGE) and mark it
   */
  feeRate?: number | undefined;
  exchange: string;
}): TpslPnlEstimate | undefined {
  const { entryPrice: entry, triggerPrice: px } = p;
  // A reduce-only leg closes at most the position: one left larger than it by
  // a manual partial close (0.02 on 0.01) was estimated at twice what it can
  // realise, while the margin share was already capped (2026-10-21 review)
  const qty =
    p.positionQuantity > 0
      ? Math.min(p.quantity, p.positionQuantity)
      : p.quantity;
  if (!(entry > 0) || !(px > 0) || !(qty > 0)) return undefined;
  const dir = p.side === 'long' ? 1 : -1;
  const gross = (px - entry) * qty * dir;
  const { feeRate, feeDefault } = takerFeeRateOf(p.exchange, p.feeRate);
  const fee = px * qty * feeRate;
  const margin =
    p.marginUsed !== undefined && p.positionQuantity > 0
      ? (p.marginUsed * qty) / p.positionQuantity
      : undefined;
  return {
    gross,
    ...(margin !== undefined && margin > 0 ? { ratio: gross / margin } : {}),
    fee,
    net: gross - fee,
    feeRate,
    feeDefault,
  };
}

/**
 * How much of the position one TP/SL leg closes, as a fraction (#1428; #1429
 * / #1430 reuse it for the unprotected share and split / merge). Size on the
 * same basis as the est. PnL (#1044): exchange legs without a size = the
 * whole position, platform legs via platformLegQty, plan-order legs only once
 * their details are back. **Unknown size → undefined, never a guess**: a plan
 * leg whose details haven't arrived is not "the whole position". Capped at 1
 * (a reduce-only leg closes at most the position, same as estimateTpslPnl)
 */
export function legShareOf(
  legQty: number | undefined,
  positionQty: number,
): number | undefined {
  if (legQty === undefined || !(legQty > 0) || !(positionQty > 0)) {
    return undefined;
  }
  return Math.min(legQty / positionQty, 1);
}

/**
 * `0.5` → `50%`, `1/3` → `33.33%`: **truncated** to two places, never rounded
 * (display rule in lib/truncate; three thirds must not add up to 100.02%),
 * trailing zeros dropped so the common case stays `50%`
 */
export function fmtLegShare(share: number): string {
  return `${truncTo(share * 100, 2)}%`;
}

/**
 * Format of PnL + ROE (same for entry lines and TP/SL lines):
 * `+$8.95 (+39.82%)`
 */
function pnlText(pnl: number, ratio: number | undefined): string {
  const r =
    ratio === undefined
      ? ''
      : ` (${ratio >= 0 ? '+' : '-'}${truncFixed(Math.abs(ratio * 100), 2)}%)`;
  return `${fmtSignedUsd(pnl)}${r}`;
}

/**
 * The rows the chart draws and acts on: the selected trade account's only,
 * none while that account isn't known.
 *
 * Line keys carry no account (positionIdentity below), so lines from two
 * accounts collide: the list hooks (usePerpPositions / usePerpOpenOrders)
 * let every account through while the account list is still loading or
 * failed, and with A and B both long BTC cross the × on B's entry line found
 * A's position by `long:cross` and market-closed A (2026-10-21 review). The
 * chart fails closed instead; the positions table keeps its own rule
 */
export function ofTradeAccount<T extends { accountId?: string | undefined }>(
  rows: readonly T[],
  accountId: string | undefined,
): T[] {
  return accountId === undefined
    ? []
    : rows.filter((r) => r.accountId === accountId);
}

/**
 * Identity of a position on a contract: side + margin mode (long and short
 * in hedge mode, cross and isolated coexisting in net mode; see
 * priceLevels). Both price-line keys and `who` use it, and chart actions
 * find the position by it
 */
export function positionIdentity(p: {
  side: string;
  marginMode?: string | undefined;
}): string {
  return `${p.side}:${p.marginMode ?? ''}`;
}

/**
 * Label text for price lines (name + price; entry lines also carry size and
 * unrealized PnL). **Assembled only here**: Vela's order-line layer, the
 * static overlay layer and TradingView (#1051) all read it — don't assemble
 * separate copies; both charts must show the same text. Same for resting
 * order groups and plan order labels, see orderGroupText / planOrderText
 * below.
 *
 * Entry line (#1042, modeled on Bitget `0.0055 │ +8.95 USDT (+39.82%)`):
 * `开仓 0.002 BTC  84,000.0  +$8.95 (+39.82%)`. PnL formatting matches the
 * position card (fmtSignedUsd + ROE truncated to two places), otherwise the
 * chart and the toolbar would show two sets of numbers.
 */
export function priceLevelText(
  lv: PriceLevel,
  tick: string | undefined,
  base?: string,
  opts?: CompactOpts,
): string {
  if (opts?.compact) return compactLevelText(lv, tick);
  const price = fmtPrice(lv.price, tick);
  // With a size, the size follows the name and the price is two spaces
  // away: two bare numbers side by side can't be told apart
  const text =
    lv.quantity !== undefined
      ? `${lv.label} ${fmtSize(lv.quantity)}${base ? ` ${base}` : ''}  ${price}`
      : `${lv.label} ${price}`;
  // TP/SL (#1428): share of the position right after the price, so staged
  // legs can be told apart (`止盈 第1档 84,000.0 · 50%`)
  const shared =
    lv.share !== undefined ? `${text} · ${fmtLegShare(lv.share)}` : text;
  // TP/SL (#1044): estimated PnL after trigger, **not deducting** fees (the
  // fee-deducted one is in the hover popover)
  const body = lv.est
    ? `${shared}  ${t('perp-chart-est')} ${pnlText(lv.est.gross, lv.est.ratio)}`
    : lv.pnl === undefined
      ? shared
      : `${shared}  ${pnlText(lv.pnl, lv.pnlRatio)}`;
  // Risk-reward last: the label grows to the left (it's right-aligned), so
  // name, price and PnL stay where they were
  return lv.rr === undefined ? body : `${body}  ${riskRewardText(lv.rr)}`;
}

/**
 * `compact` (#1661): the small-screen full-page chart's wording. A phone
 * width can't fit the desktop tags — they pile up and the stagger pushes
 * them far from their lines — so the tag keeps only what tells the line
 * apart at a glance; the tap menu (ChartTapMenu / OrderActionDialog) still
 * shows everything. Desktop (tablets included) and TradingView never pass it
 */
export interface CompactOpts {
  compact?: boolean;
}

/**
 * Compact price-line tag (#1661):
 * - entry `多 +$8.95` (side + unrealized PnL; price when PnL is unknown,
 *   so the tag is never a bare side);
 * - TP/SL `TP2 84,000.0 · 50% +$5.10` (est. PnL without "预估" and ROE);
 * - liquidation / breakeven / backstop `强平 70,000.0`.
 * Size, ROE and risk-reward are dropped
 */
function compactLevelText(lv: PriceLevel, tick: string | undefined): string {
  const name = lv.compactLabel ?? lv.label;
  if (lv.kind === 'entry' && lv.pnl !== undefined) {
    return `${name} ${fmtSignedUsd(lv.pnl)}`;
  }
  const head = `${name} ${fmtPrice(lv.price, tick)}`;
  const shared =
    lv.share !== undefined ? `${head} · ${fmtLegShare(lv.share)}` : head;
  return lv.est ? `${shared} ${fmtSignedUsd(lv.est.gross)}` : shared;
}

/**
 * Compact tag of a leg attached to a resting / plan order (#1661):
 * `TP 70,000.0 · 50%` — no "挂单附带 / 计划附带" and no move from the order
 * price; the tap menu says which order it rides on
 */
/**
 * A leg's close share as shown on the chart: two decimals at most. A tier
 * split off a draft line is stored as e.g. `33.333334` (rounded up so the
 * engine's floor lands on the intended lots, #1663) — that precision is for
 * the engine, not for the label
 */
export function fmtRatioPct(ratioPct: string | number): string {
  return String(Number(Number(ratioPct).toFixed(2)));
}

export function compactLegText(
  side: 'tp' | 'sl',
  price: number,
  tick: string | undefined,
  ratioPct?: string,
): string {
  const name = t(
    side === 'tp' ? 'perp-chart-tp-compact' : 'perp-chart-sl-compact',
  );
  // A whole-order leg shows no share (a lone 100% tier reads as before)
  const ratio =
    ratioPct && Number(ratioPct) < 100 ? ` · ${fmtRatioPct(ratioPct)}%` : '';
  return `${name} ${fmtPrice(price, tick)}${ratio}`;
}

/**
 * Numbers a same-price resting order group's label needs (merge rules in
 * groupOrders in lib/vela/order-groups)
 */
export interface OrderGroupLabel {
  side: 'buy' | 'sell';
  price: number;
  /** Number of orders in the group ("×N" only when more than one) */
  count: number;
  /** Total quantity */
  quantity: string;
  /**
   * How many are reduce-only: all → "只减" (RO), some → "只减 1/2" (RO 1/2)
   */
  reduceOnly: number;
  /**
   * Every order in the group was placed by a triggered Hoko TP / SL leg
   * (`groupLabelInput`). The label leads with "止损已触发" / "止盈已触发" in
   * place of the reduce-only mark: a limit stop whose price ran past it
   * rests here unfilled while the position already shows no stop, and a
   * bare "买 只减" reads as some other order (2026-12-19)
   */
  triggered?: 'tp' | 'sl';
}

/**
 * Label text for a resting order group (#951):
 * `买 ×2 0.0002 BTC 只减 1/2  80,151.2`. Vela's order-line layer (idle
 * state) and TradingView (#1051) both read this; the in-flight "改单中 /
 * 撤单中" (Amending / Cancelling) is Vela-side interaction state, not here
 */
export function orderGroupText(
  g: OrderGroupLabel,
  base: string,
  tick: string | undefined,
  opts?: CompactOpts,
): string {
  const side = g.side === 'buy' ? t('order-buy-short') : t('order-sell-short');
  const leg = g.triggered
    ? `${t(g.triggered === 'tp' ? 'tpsl-tp-triggered' : 'tpsl-sl-triggered')} `
    : '';
  if (opts?.compact) {
    // `买×2 80,151.2 只减`: no size, and reduce-only as one short mark
    // whether all or some of the group are (the split is in the menu)
    const n = g.count > 1 ? `×${g.count}` : '';
    const ro = !leg && g.reduceOnly > 0 ? ` ${t('perp-chart-ro-tag')}` : '';
    return `${leg}${side}${n} ${fmtPrice(g.price, tick)}${ro}`;
  }
  // A triggered leg's order is a close by nature; "只减" next to it is noise
  const roText =
    leg || g.reduceOnly === 0
      ? ''
      : g.reduceOnly === g.count
        ? ` ${t('perp-chart-ro-tag')}`
        : ` ${t('perp-chart-ro-tag')} ${g.reduceOnly}/${g.count}`;
  const count = g.count > 1 ? ` ×${g.count}` : '';
  return `${leg}${side}${count} ${fmtSize(g.quantity)} ${base}${roText}  ${fmtPrice(g.price, tick)}`;
}

/** Fields a plan order label needs */
export type PlanOrderLabel = Pick<
  PerpPlanOrder,
  'side' | 'quantity' | 'triggerPrice' | 'execution' | 'price' | 'paused'
>;

/**
 * Label text for a plan order (#1048, without ×):
 * `计划 买 0.001 BTC  80,000.0 → 限价 79,900.0`. The line sits at the
 * trigger price, and an execution price is written out when present
 * ("市价" (Market) for market). With the side absent (Bitget net mode doesn't
 * report it back, the ledger can't fill it in), buy/sell is omitted rather
 * than made up. Vela and TradingView (#1051) both read this
 */
export function planOrderText(
  p: PlanOrderLabel,
  base: string,
  tick: string | undefined,
  opts?: CompactOpts,
): string {
  if (opts?.compact) {
    // `计划买 80,000.0`: trigger price only; size and what it becomes
    // (market / limit) are in the menu. Paused stays — it won't fire
    const who =
      p.side === 'buy' || p.side === 'sell'
        ? t('perp-chart-plan-side-compact', {
            v0: t(p.side === 'buy' ? 'order-buy-short' : 'order-sell-short'),
          })
        : t('perp-chart-plan');
    const paused = p.paused ? ` ${t('perp-chart-paused-compact')}` : '';
    return `${who} ${fmtPrice(p.triggerPrice, tick)}${paused}`;
  }
  const side =
    p.side === 'buy'
      ? ` ${t('order-buy-short')}`
      : p.side === 'sell'
        ? ` ${t('order-sell-short')}`
        : '';
  const exec =
    p.execution === 'limit' && p.price
      ? `${t('order-limit')} ${fmtPrice(p.price, tick)}`
      : t('order-market');
  const paused = p.paused ? ` · ${t('misc-paused')}` : '';
  return `${t('perp-chart-plan')}${side} ${fmtSize(p.quantity)} ${base}  ${fmtPrice(p.triggerPrice, tick)} → ${exec}${paused}`;
}

/**
 * Key prefix of the exchange's break-even line (the amber one), for hosts
 * that act on it by key — the hover tooltip naming it the exchange's number
 * (#1536)
 */
export const BREAKEVEN_KEY_PREFIX = 'breakeven:';

/**
 * Price lines for the current contract: each position's average entry,
 * liquidation price and breakeven price (each drawn only if present), plus
 * one per in-flight limit order. Only priced orders — market orders have no
 * resting price and can't show "how far from the book".
 *
 * **One contract can have several positions at once**: long and short in
 * hedge mode, cross and isolated coexisting in net mode (allowed on OKX as
 * measured; see repo memory okx-net-mode-cross-isolated-coexist). With one
 * position labels are unchanged ("开仓" (Entry), "保本" (Breakeven)); with
 * several, labels add the side ("保本 多" (Breakeven long)), and if sides
 * collide too, the margin mode ("保本 多·逐仓" (Breakeven long·isolated)),
 * otherwise two lines with identical text can't be told apart.
 */
export function priceLevels(
  positions: readonly Position[],
  openOrders: Order[],
): PriceLevel[] {
  const out: PriceLevel[] = [];
  const whoOf = positionWho(positions);
  for (const position of positions) {
    const tone = position.side === 'long' ? 'up' : 'down';
    const { who, suffix, side } = whoOf(position);
    const entry = Number(position.entryPrice);
    if (Number.isFinite(entry) && entry > 0) {
      const pnl = Number(position.unrealizedPnlUsd ?? position.unrealizedPnl);
      const ratio = pnlRatio(position);
      out.push({
        key: `entry:${entry}:${who}`,
        kind: 'entry',
        price: entry,
        tone,
        label: `${t('perp-entry')}${suffix}`,
        compactLabel: side,
        ...(Number.isFinite(pnl) ? { pnl } : {}),
        ...(position.quantity ? { quantity: position.quantity } : {}),
        ...(ratio !== undefined ? { pnlRatio: ratio } : {}),
        who,
      });
    }
    const liq = Number(position.liquidationPrice);
    if (position.liquidationPrice && Number.isFinite(liq) && liq > 0) {
      out.push({
        key: `liq:${liq}:${who}`,
        kind: 'liq',
        price: liq,
        tone: 'down',
        label: `${t('perp-chart-est-liq')}${suffix}`,
        compactLabel: `${t('perp-chart-liq-compact')}${suffix}`,
      });
    }
    // The exchange's number (including fees / funding), not computed
    // ourselves; reasoning at breakEvenPrice in schemas
    const be = Number(position.breakEvenPrice);
    if (position.breakEvenPrice && Number.isFinite(be) && be > 0) {
      out.push({
        key: `${BREAKEVEN_KEY_PREFIX}${be}:${who}`,
        kind: 'breakeven',
        price: be,
        tone,
        label: `${t('perp-chart-break-even')}${suffix}`,
        compactLabel: `${t('perp-chart-break-even-compact')}${suffix}`,
        // The order-line layer's vertical line (#1052) uses it to connect
        // breakeven to this position's entry vertical line
        who,
      });
    }
  }
  for (const o of openOrders) {
    const px = Number(o.price);
    if (o.price === undefined || !Number.isFinite(px) || px <= 0) continue;
    const label = t('perp-v0-v1', {
      v0: o.side === 'buy' ? t('order-buy-short') : t('order-sell-short'),
      v1: fmtSize(o.quantity),
    });
    out.push({
      key: `order:${o.orderId}:${px}:${o.quantity}`,
      kind: 'order',
      price: px,
      tone: o.side === 'buy' ? 'up' : 'down',
      label,
      orderId: o.orderId,
    });
  }
  return out;
}

/**
 * Label suffix and identity key distinguishing several positions on one
 * contract (rules in priceLevels' comment): empty suffix with one position;
 * with several, the side, plus the margin mode if sides collide too. The
 * identity key is always included, so long and short at the same price
 * don't collide
 */
function positionWho(
  positions: readonly Position[],
): (p: Position) => { who: string; suffix: string; side: string } {
  const sideCount = new Map<string, number>();
  for (const p of positions) {
    sideCount.set(p.side, (sideCount.get(p.side) ?? 0) + 1);
  }
  return (position) => {
    const side = `${t(position.side === 'long' ? 'positions-long' : 'positions-short')}${
      (sideCount.get(position.side) ?? 0) > 1 && position.marginMode
        ? `·${t(position.marginMode === 'cross' ? 'positions-cross' : 'positions-isolated')}`
        : ''
    }`;
    return {
      who: positionIdentity(position),
      suffix: positions.length < 2 ? '' : ` ${side}`,
      // The compact entry label's name (#1661): the side always — it is
      // the one word that says which way the position goes once size and
      // price are gone from the tag
      side,
    };
  };
}

/**
 * The two parts of the conditional order query (`/positions/trigger-orders`)
 * that fill in details for TP/SL lines
 */
export interface ProtectionDetails {
  /**
   * Exchange-side plan orders: legs on the plan-order carrier get their size
   * from these
   */
  exchangeSide?: readonly PerpPlanOrder[] | undefined;
  /**
   * Platform conditional orders: platform legs get their ratio / size and the
   * trailing stop's extreme from these
   */
  platformSide?: readonly ConditionalOrderView[] | undefined;
  /**
   * The account's real taker rate on this contract (#2225); absent = the
   * default tier, flagged (`takerFeeRateOf`)
   */
  feeRate?: number | undefined;
  /**
   * The contract's tick (#2244): the ladder preview's two-tick buffer and
   * grid; absent = no buffer (the line is then a tick or two off)
   */
  tick?: string | undefined;
}

interface ProtectionLine {
  id: string;
  /** The carrier's own order id (see PriceLevel.leg) */
  ref: string;
  leg: 'tp' | 'sl';
  price: number;
  carrier: 'exchange' | 'plan' | 'platform';
  /** The leg's trigger track when known (see PriceLevel.source) */
  source?: 'last' | 'mark' | 'index';
  /**
   * How much this leg closes: "30%" or a coin amount; absent when the
   * exchange expresses it as "whole position"
   */
  amount?: string;
  /**
   * How much this leg closes (in coins), for est. PnL (#1044); absent when it
   * can't be computed
   */
  qty?: number;
  /**
   * Trailing legs: `line` = the current trigger line (callback line /
   * floor), `activation` = not tracking yet, only an activation price
   */
  trailing?: 'line' | 'activation';
  paused?: boolean;
  /** Fixed platform SL: the breakeven floor under it (#1511) */
  breakevenFloor?: BreakevenFloor;
}

/**
 * TP/SL lines for each position on the current contract (#1021): one line
 * per leg, from the same three sources as the position panel's "止盈止损"
 * (TP/SL) cell —
 * - `tpsl`: exchange position-level TP/SL (OKX oco / conditional, Bitget
 *   tpsl);
 * - `planTpsl`: the reduce-only plan-order carrier (size filled in from the
 *   conditional order query's `exchangeSide`);
 * - `platformTpsl`: Hoko platform legs on duty (staged tiers, trailing
 *   stops; ratio and extreme filled in from `platformSide`).
 *
 * **Legs not yet on duty aren't drawn** (`platformTpslAwaiting`:
 * order-attached legs waiting for the source order to fill, plan-order legs
 * waiting to trigger) — they protect the portion to be filled later, which
 * is 0 for the current position; drawing them next to the position would
 * misreport protection (the #440 incident).
 *
 * When one position has more than one line of the same kind (TP / SL),
 * steps are numbered by **trigger order**: long TPs low to high, SLs high to
 * low (reversed for shorts), step 1 = the line price reaches first. The
 * conditional order view carries no stageIndex, and "which is hit first" is
 * exactly what users ask when reading the chart; lines mixed across carriers
 * follow the same order, without a separate numbering.
 *
 * A trailing stop draws the line that would close right now
 * (lib/perp-trailing-line, shared with the position panel): once activated
 * = the more protective of callback line and floor; inactive but with a
 * floor (breakeven / hard stop) = the floor; with neither, only the
 * activation price can be drawn, labeled "激活" (Activation) — that line
 * isn't a stop level, just where tracking starts.
 */
export function protectionLevels(
  positions: readonly PerpPanelPosition[],
  details: ProtectionDetails = {},
): PriceLevel[] {
  const out: PriceLevel[] = [];
  const whoOf = positionWho(positions);
  for (const position of positions) {
    const { who, suffix } = whoOf(position);
    const long = position.side === 'long';
    const positionQty = Number(position.quantity);
    const lines: ProtectionLine[] = [];
    const push = (l: ProtectionLine) => {
      if (Number.isFinite(l.price) && l.price > 0) lines.push(l);
    };
    for (const l of position.tpsl ?? []) {
      push({
        id: `x:${l.orderId}:${l.leg}`,
        ref: l.orderId,
        leg: l.leg === 'takeProfit' ? 'tp' : 'sl',
        price: Number(l.triggerPrice),
        carrier: 'exchange',
        ...(l.source ? { source: l.source } : {}),
        ...(l.quantity ? { amount: fmtSize(l.quantity) } : {}),
        // The exchange expressing "whole position" (no size) = the entire
        // position
        qty: l.quantity ? Number(l.quantity) : positionQty,
        ...(l.paused ? { paused: true } : {}),
      });
    }
    for (const l of position.planTpsl ?? []) {
      const order = details.exchangeSide?.find(
        (o) => o.planOrderId === l.planOrderId,
      );
      push({
        id: `p:${l.planOrderId}`,
        ref: l.planOrderId,
        leg: l.leg === 'takeProfit' ? 'tp' : 'sl',
        price: Number(l.triggerPrice),
        carrier: 'plan',
        ...(order ? { source: order.triggerSource } : {}),
        ...(order?.quantity ? { amount: fmtSize(order.quantity) } : {}),
        // Size unknown until details arrive: don't estimate, don't pass off
        // the whole position as it
        ...(order?.quantity ? { qty: Number(order.quantity) } : {}),
        ...(order?.paused ? { paused: true } : {}),
      });
    }
    for (const l of position.platformTpsl ?? []) {
      const view = details.platformSide?.find((o) => o.id === l.conditionalId);
      const base = {
        id: `h:${l.conditionalId}`,
        ref: l.conditionalId,
        leg: l.leg === 'takeProfit' ? ('tp' as const) : ('sl' as const),
        carrier: 'platform' as const,
        ...(view?.trigger
          ? { source: perpLegTriggerSource(view.trigger.source) }
          : {}),
        ...(view ? platformAmount(view, positionQty) : {}),
        // Same definition as the protection-set editor's seeding
        // (platformLegQty: baseQty / source order filled size × ratio)
        ...(view ? { qty: platformLegQty(view, positionQty) } : {}),
      };
      if (!l.trailing) {
        // After breakeven raises it, what's guarded is the effective line,
        // not the strategy's original price. The floor itself (#1511) comes
        // from the detail view; before it arrives, from the position's own
        // summary (a perp stop's floor guards the position side)
        const floor = view
          ? breakevenFloorOf(view)
          : l.leg === 'stopLoss' &&
              l.breakevenFloorPrice &&
              Number(l.breakevenFloorPrice) > 0
            ? { price: l.breakevenFloorPrice, favorableUp: long }
            : undefined;
        push({
          ...base,
          price: Number(l.effectiveTriggerPrice ?? l.triggerPrice),
          ...(floor ? { breakevenFloor: floor } : {}),
        });
        continue;
      }
      // Trailing legs: without details (conditional order query not back
      // yet) only the floor (effectiveTriggerPrice) or activation price is
      // known
      const floor = view
        ? trailingFloorOf(view)?.px
        : l.effectiveTriggerPrice
          ? Number(l.effectiveTriggerPrice)
          : undefined;
      const line = view ? trailingLineOf(view)?.price : undefined;
      const px = line !== undefined ? Number(line) : floor;
      push(
        px !== undefined
          ? { ...base, price: px, trailing: 'line' }
          : { ...base, price: Number(l.triggerPrice), trailing: 'activation' },
      );
    }
    const rr = protectionRiskReward(long, Number(position.entryPrice), lines);
    const ladderNext = ladderPreviewOf(position, details.platformSide, {
      feeRate: details.feeRate,
      tick: details.tick,
    });
    out.push(
      ...backstopLevels(position, who, suffix).map((b) =>
        ladderNext ? { ...b, ladderNext } : b,
      ),
    );
    if (ladderNext) {
      out.push({
        // Key with the price: a new preview (the next TP filled, the stop
        // moved) is a new line, the same rule as the fixed legs
        key: `${LADDER_NEXT_KEY_PREFIX}${ladderNext.line}:${who}`,
        kind: 'ladderNext',
        price: ladderNext.line,
        tone: 'down',
        label: `${t(
          ladderNext.estimate
            ? 'perp-chart-ladder-next-line-est'
            : 'perp-chart-ladder-next-line',
          { rung: ladderNext.rung },
        )}${suffix}`,
        compactLabel: `${t('perp-chart-ladder-next-compact')}${suffix}`,
        // The entry card finds its row by it; not on the #1052 vertical
        // line (onConnector takes entry / tp / sl / breakeven only)
        who,
        ladderNext,
      });
    }
    for (const leg of ['tp', 'sl'] as const) {
      // Trigger order: long TPs upward, SLs downward; reversed for shorts
      const ascending = (leg === 'tp') === long;
      const same = lines
        .filter((l) => l.leg === leg)
        .sort((a, b) => (ascending ? a.price - b.price : b.price - a.price));
      same.forEach((l, i) => {
        // Trailing legs with only an activation price aren't estimated: that
        // line isn't a TP / SL level, just where tracking starts
        const estBasis: TpslEstBasis | undefined =
          l.trailing === 'activation' || l.qty === undefined
            ? undefined
            : {
                side: position.side,
                entryPrice: Number(position.entryPrice),
                quantity: l.qty,
                positionQuantity: positionQty,
                marginUsed: Number(position.marginUsed) || undefined,
                feeRate: details.feeRate,
                exchange: position.ref.exchange,
              };
        const est = estBasis
          ? estimateTpslPnl({ ...estBasis, triggerPrice: l.price })
          : undefined;
        // Share of the position (#1428): only when there's more than one leg
        // on this side, or the single one isn't the whole position (a lone
        // whole-position leg would just say 100% on every line). A platform
        // leg whose amount is already a ratio of the position ("30%", no
        // base readable) says it in the label; writing it twice adds nothing
        const share = l.amount?.endsWith('%')
          ? undefined
          : legShareOf(l.qty, positionQty);
        const showShare = share !== undefined && (same.length > 1 || share < 1);
        out.push({
          // A fixed leg's key includes the price: in-flight drag-amend
          // (#1049) and × cancel settle on "the old line (key with price)
          // disappearing".
          // Trailing legs don't include it (#1085): their price is computed
          // live from extreme × callback and changes with every
          // conditional-order refresh and market tick, so including it would
          // mean a new line every beat — the × confirm dialog can't find the
          // line by key and closes itself, "撤单中" (Cancelling) is taken as
          // settled, and the small-screen label menu and est. PnL popover
          // vanish with it. Trailing legs can't be dragged (dragLock) and
          // don't go through amend, so they're unaffected
          key:
            l.trailing !== undefined
              ? `${leg}:${l.id}:${who}`
              : `${leg}:${l.id}:${l.price}:${who}`,
          kind: leg,
          price: l.price,
          tone: leg === 'tp' ? 'up' : 'down',
          label: `${protectionLabel(l, same.length > 1 ? i + 1 : undefined)}${suffix}`,
          compactLabel: `${protectionCompactLabel(l, same.length > 1 ? i + 1 : undefined)}${suffix}`,
          who,
          leg: { carrier: l.carrier, id: l.ref, side: leg },
          ...(l.source ? { source: l.source } : {}),
          ...(est ? { est } : {}),
          ...(estBasis ? { estBasis } : {}),
          ...(showShare ? { share } : {}),
          ...(rr.has(l) ? { rr: rr.get(l) } : {}),
          ...(l.trailing !== undefined
            ? { dragLock: 'trailing' as const }
            : l.paused
              ? { dragLock: 'paused' as const }
              : {}),
          ...(l.breakevenFloor ? { breakevenFloor: l.breakevenFloor } : {}),
          // Only the platform stops ride the ladder (exchange-native stops
          // can't carry breakeven, #1539)
          ...(leg === 'sl' &&
          ladderNext &&
          l.carrier === 'platform' &&
          l.trailing === undefined
            ? { ladderNext }
            : {}),
        });
      });
    }
  }
  return out;
}

/**
 * Lines for a position's breakeven backstops (#1488): only armed ones — a
 * dormant backstop has no price until the first TP fills, and drawing it
 * anywhere (entry, breakeven) would show a stop that can't fire. Read-only,
 * one per leg, labelled by what it is rather than "止损" (SL); the price is
 * the engine's line (fee-adjusted breakeven), not the exchange's
 * `breakEvenPrice` the amber line shows.
 */
export function backstopLevels(
  position: Pick<PerpPanelPosition, 'platformBackstops'>,
  who: string,
  suffix: string,
): PriceLevel[] {
  const out: PriceLevel[] = [];
  for (const b of position.platformBackstops ?? []) {
    const armed = backstopArmedPrice(b.effectiveTriggerPrice);
    if (armed === undefined) continue;
    const price = Number(armed);
    out.push({
      key: `backstop:${b.conditionalId}:${price}:${who}`,
      kind: 'backstop',
      price,
      tone: 'down',
      label: `${t('tpsl-breakeven-backstop')} · ${t('perp-hoko')}${suffix}`,
      compactLabel: `${t('perp-chart-backstop-compact')}${suffix}`,
      who,
    });
  }
  return out;
}

/**
 * Risk-reward ratios for a position's TP/SL labels (see PriceLevel.rr).
 *
 * Risk only counts **fixed, active** SLs: a trailing SL's line follows the
 * market (the ratio would change every tick and isn't what the user set),
 * and a paused one protects nothing right now — treating it as the risk
 * would promise a stop that won't fire. Of those, the farthest on the loss
 * side (riskReward's conservative pick), and the weighted total sits on that
 * one line. TP ratios only on fixed tiers (a trailing TP has no fixed exit);
 * the weighted total needs every TP leg fixed and sized, or it would be the
 * ratio of a different plan
 */
function protectionRiskReward(
  long: boolean,
  entry: number,
  lines: readonly ProtectionLine[],
): Map<ProtectionLine, number> {
  const out = new Map<ProtectionLine, number>();
  const sls = lines.filter(
    (l) => l.leg === 'sl' && l.trailing === undefined && !l.paused,
  );
  const slPx = sls.map((l) => l.price);
  const tps = lines.filter((l) => l.leg === 'tp');
  for (const l of tps) {
    if (l.trailing !== undefined) continue;
    const r = riskReward({ long, entry, tp: [l.price], sl: slPx });
    if (r !== undefined) out.set(l, r);
  }
  if (tps.length >= 2 && tps.every((l) => l.trailing === undefined)) {
    const total = weightedRiskReward({
      long,
      entry,
      tp: tps.map((l) => ({ price: l.price, qty: l.qty })),
      sl: slPx,
    });
    const dir = long ? 1 : -1;
    const farthest = sls.reduce<ProtectionLine | undefined>(
      (best, l) =>
        best === undefined ||
        (entry - l.price) * dir > (entry - best.price) * dir
          ? l
          : best,
      undefined,
    );
    if (total !== undefined && farthest) out.set(farthest, total);
  }
  return out;
}

/**
 * How much a platform leg closes (same definition as qtyOf in the position
 * panel's "止盈止损" (TP/SL) sub-tab): with a readable base (`baseQty`, or an
 * order-attached leg's source filled size) the coins `platformLegQty` gives
 * — what the group already closed deducted, capped at the position (#1679:
 * this used to print `base × ratio`, so a staged group's SL kept the frozen
 * 0.02 after TP1 left 0.01); otherwise only the ratio can be reported. A
 * tp/sl leg's `quantity` is a ratio %
 */
function platformAmount(
  view: ConditionalOrderView,
  positionQty: number,
): { amount?: string } {
  if (view.baseQty ?? view.sourceFilledQty) {
    const q = platformLegQty(view, positionQty);
    if (Number.isFinite(q) && q > 0) return { amount: fmtSize(String(q)) };
  }
  // The whole (100%) isn't written: like the exchange side's "whole
  // position" legs, no size. Two decimals at most (fmtRatioPct): a tier
  // split by whole lots is stored as e.g. `24.99149949` (rounded up for the
  // engine's floor), and before the source order's fill is claimed back
  // (no `sourceFilledQty` yet) this percent is what the label shows
  return view.quantity && Number(view.quantity) < 100
    ? { amount: `${fmtRatioPct(view.quantity)}%` }
    : {};
}

/**
 * "止损 第1档 30% · 平台" / "SL step 1 30% · Hoko"; the chart appends the
 * price itself
 */
function protectionLabel(l: ProtectionLine, step: number | undefined): string {
  const name =
    l.trailing !== undefined
      ? t(l.leg === 'tp' ? 'perp-chart-trailing-tp' : 'perp-chart-trailing-sl')
      : t(l.leg === 'tp' ? 'perp-chart-tp' : 'perp-chart-sl');
  const parts = [
    name,
    ...(step !== undefined ? [t('perp-chart-step-v0', { v0: step })] : []),
    ...(l.amount ? [l.amount] : []),
  ];
  const tags = [
    ...(l.trailing === 'activation'
      ? [t('perp-chart-trailing-activation')]
      : []),
    ...(l.carrier === 'platform' ? [t('perp-hoko')] : []),
    ...(l.paused ? [t('misc-paused')] : []),
  ];
  return [parts.join(' '), ...tags].join(' · ');
}

/**
 * The compact name of a TP/SL line (#1661): "TP2 激活" / "SL 暂停". The step
 * shrinks to a digit, the carrier tag (平台 / Hoko) and the amount go — the
 * share (`· 50%`) already tells tiers apart, and the tap menu has the rest.
 * What changes whether the line will fire stays: activation-only trailing
 * legs and paused legs
 */
function protectionCompactLabel(
  l: ProtectionLine,
  step: number | undefined,
): string {
  const name =
    l.trailing !== undefined
      ? t(
          l.leg === 'tp'
            ? 'perp-chart-trailing-tp-compact'
            : 'perp-chart-trailing-sl-compact',
        )
      : t(l.leg === 'tp' ? 'perp-chart-tp-compact' : 'perp-chart-sl-compact');
  return [
    `${name}${step ?? ''}`,
    ...(l.trailing === 'activation'
      ? [t('perp-chart-activation-compact')]
      : []),
    ...(l.paused ? [t('perp-chart-paused-compact')] : []),
  ].join(' ');
}
