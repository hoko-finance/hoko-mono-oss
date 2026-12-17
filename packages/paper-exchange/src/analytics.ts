/**
 * Per-epoch analysis of a paper account (#1902, Discussion #1895): the
 * equity curve, drawdowns, trade statistics, the cost breakdown and the
 * stop-loss discipline numbers the paper host's assets page shows.
 *
 * Pure like the rest of the package: the caller (api `GET /paper/analytics`)
 * reads one epoch's rows through paper-venue and hands them over as plain
 * values. Everything here is a function of those rows, so a figure on the
 * page can be re-derived by hand from the tables — the tests do exactly that.
 *
 * ## What a "trade" is
 * One **closed position row** (`paper_positions`, close reason `closed`,
 * `flipped` or `liquidated`): one-way mode means a row is one
 * open → (adds / partial closes) → flat cycle, which is what a trader calls
 * a trade. Rows closed by a **reset** are not trades — the reset voids them
 * without booking any PnL (ledger.ts), so counting them would score a
 * button press as a breakeven trade. They are listed separately
 * (`resetClosed`) so the page can still say what the reset swept away.
 * Positions still open are not trades yet either.
 *
 * ## Attribution of money to a trade
 * - realized / liquidation / funding: the ledger rows carry `position_id`
 *   (store.ts books them against the position they belong to), summed as is;
 * - fees: **not** taken from the ledger's `position_id`. A flip fill is
 *   booked against the **new** position (store.ts `recordFill`), but part of
 *   it closed the old one; replaying the fills (`applyFill`) splits each
 *   fill's fee between the position it closed and the one it opened, pro
 *   rata to the closed / opened quantity.
 */

import type { PaperLedgerEntry } from './ledger';
import { applyFill, type PaperPosition, unrealizedPnl } from './margin';
import type { OrderSide, PositionSide } from './matching';
import { roundMoney } from './rules';

/** One fill of the epoch (store.ts StoredPaperFill, minus storage fields). */
export interface AnalyticsFill {
  id: string;
  /** Position the fill ended up in (the new one on a flip) */
  positionId: string | null;
  source: string;
  symbol: string;
  side: OrderSide;
  price: number;
  qty: number;
  /** Positive USDT */
  fee: number;
  /** Book mid at matching time; null for liquidations (no book) */
  refMid: number | null;
  ts: number;
}

export type AnalyticsCloseReason =
  | 'closed'
  | 'flipped'
  | 'liquidated'
  | 'reset';

/** One position row of the epoch, open or closed. */
export interface AnalyticsPosition {
  id: string;
  source: string;
  symbol: string;
  side: PositionSide;
  /** Average entry (kept on the row after close) */
  entryPrice: number;
  leverage: number;
  openedAt: number;
  closedAt: number | null;
  closeReason: AnalyticsCloseReason | null;
}

export interface AnalyticsLedgerEntry extends PaperLedgerEntry {
  positionId: string | null;
}

export interface AnalyticsEquitySnapshot {
  ts: number;
  equity: number;
}

/**
 * A stop-loss order of the epoch (`paper_orders.tpsl_role = 'sl'`, attached
 * or position TP/SL). Plan orders that happen to sit below a long are not
 * counted: the table can't tell a stop from a breakout entry there, and the
 * user's own label (the SL leg) is the only unambiguous signal.
 */
export interface AnalyticsStopOrder {
  source: string;
  symbol: string;
  /** The closing side: sell stops a long, buy stops a short */
  side: OrderSide;
  triggerPrice: number;
  /** null = closes the whole position, whatever its size */
  quantity: number | null;
  /** When it was placed */
  activeFrom: number;
  /**
   * When it stopped guarding (canceled / triggered / filled: the row's
   * last update); null while still live
   */
  activeUntil: number | null;
}

export interface AnalyticsInput {
  epoch: number;
  initialBalance: number;
  /** Epoch start (its `reset` credit's ts) */
  startTs: number;
  ledger: readonly AnalyticsLedgerEntry[];
  fills: readonly AnalyticsFill[];
  positions: readonly AnalyticsPosition[];
  snapshots: readonly AnalyticsEquitySnapshot[];
  stops: readonly AnalyticsStopOrder[];
  /**
   * Live equity now (current epoch only): ends the curve at the present
   * instead of the last hourly snapshot / fill
   */
  current?: { ts: number; equity: number };
  /**
   * IANA zone the daily drawdown cuts days in: the user's display zone
   * (#1877), so "the worst day" is a day as the rest of the terminal shows
   * it. Default UTC. The caller validates it (`isIanaTimeZone`)
   */
  timeZone?: string;
}

export type EquityPointKind = 'start' | 'snapshot' | 'fill' | 'current';

export interface EquityPoint {
  ts: number;
  equity: number;
  kind: EquityPointKind;
}

export interface PaperTrade {
  positionId: string;
  source: string;
  symbol: string;
  side: PositionSide;
  openedAt: number;
  closedAt: number;
  holdingMs: number;
  closeReason: Exclude<AnalyticsCloseReason, 'reset'>;
  /** Largest size the position reached (coins) */
  peakQty: number;
  /** realized + liquidation + funding − fees (USDT) */
  netPnl: number;
  fees: number;
  funding: number;
  hadStopLoss: boolean;
  /**
   * Initial risk as % of equity at open: |entry − first stop| × size ÷
   * equity. null without a stop-loss
   */
  riskPct: number | null;
}

export interface ResetClosedPosition {
  positionId: string;
  source: string;
  symbol: string;
  side: PositionSide;
  openedAt: number;
  closedAt: number;
  peakQty: number;
  /** What partial closes had booked before the reset voided the rest */
  netPnlBeforeReset: number;
}

export interface PaperAnalytics {
  epoch: number;
  initialBalance: number;
  startTs: number;
  /** Equity at the end of the curve (live equity on the current epoch) */
  endEquity: number;
  curve: EquityPoint[];
  returnPct: number;
  maxDrawdown: {
    pct: number;
    usd: number;
    peakTs: number | null;
    troughTs: number | null;
  };
  /** `day` = the instant the worst day started, in `timeZone` */
  maxDailyDrawdown: { pct: number; usd: number; day: number | null };
  trades: {
    count: number;
    wins: number;
    losses: number;
    /** null with no trades: "0%" would be a claim */
    winRatePct: number | null;
    /** Σ wins ÷ |Σ losses|; null without a losing trade */
    profitFactor: number | null;
    /** Mean net PnL per trade (USDT); null with no trades */
    expectancy: number | null;
    avgHoldingMs: number | null;
    grossProfit: number;
    grossLoss: number;
  };
  costs: {
    /** Fees paid, positive = cost */
    fees: number;
    /** Funding, signed as booked: negative = paid */
    funding: number;
    /** Σ slippage against the book mid, positive = cost to the trader */
    slippage: number;
    /** Fills that had a book mid (liquidations have none) */
    slippageFills: number;
  };
  risk: {
    /** Trades that had a stop-loss at any time while open, ÷ trades */
    stopLossSharePct: number | null;
    withStopLoss: number;
    /** Mean initial risk % over trades with a stop-loss */
    avgRiskPct: number | null;
    maxRiskPct: number | null;
  };
  openPositions: number;
  tradeList: PaperTrade[];
  resetClosed: ResetClosedPosition[];
}

/** Whether the runtime knows `zone` as an IANA time zone. */
export function isIanaTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * The instant the local day containing `ts` started in `zone`: `ts` minus
 * its wall-clock time of day. Via Intl rather than a fixed offset, so a
 * DST zone cuts at its own midnight on either side of the switch.
 */
export function zonedDayStart(ts: number, zone: string): number {
  let f = dayFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dayFormatters.set(zone, f);
  }
  let h = 0;
  let m = 0;
  let sec = 0;
  for (const p of f.formatToParts(ts)) {
    if (p.type === 'hour') h = Number(p.value);
    else if (p.type === 'minute') m = Number(p.value);
    else if (p.type === 'second') sec = Number(p.value);
  }
  const ms = ((ts % 1000) + 1000) % 1000;
  return ts - ((h * 60 + m) * 60 + sec) * 1000 - ms;
}

function round(n: number, dp: number): number {
  const r = Number(n.toFixed(dp));
  return r === 0 ? 0 : r;
}

function instrumentOf(source: string, symbol: string): string {
  return `${source}:${symbol}`;
}

interface ReplayOutcome {
  /** fee share per position id */
  fees: Map<string, number>;
  peakQty: Map<string, number>;
  /** Equity points at each fill (see `buildCurve`) */
  fillPoints: EquityPoint[];
  /** Σ slippage, positive = cost */
  slippage: number;
  slippageFills: number;
}

/**
 * Replays the epoch's fills in time order (per instrument through
 * `applyFill`, the same function that booked them) to recover what the
 * rows don't store: each fill's closed / opened split (for fees), each
 * position's peak size, and the account equity right after every fill.
 *
 * Equity at a fill = the ledger balance up to and including that instant +
 * unrealized PnL of every replayed open position, the filled instrument
 * marked at the fill price and the others at **their** last fill price.
 * The engine's hourly snapshots carry real marks but no per-position
 * split, so between snapshots this is the closest number derivable from
 * the tables; with one instrument open at a time (the common case) it is
 * exact at the fill.
 */
function replayFills(input: AnalyticsInput): ReplayOutcome {
  const fills = [...input.fills].sort(
    (a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const ledger = [...input.ledger].sort((a, b) => a.ts - b.ts);
  const fees = new Map<string, number>();
  const peakQty = new Map<string, number>();
  const open = new Map<string, { id: string | null; pos: PaperPosition }>();
  const lastPrice = new Map<string, number>();
  const fillPoints: EquityPoint[] = [];
  let slippage = 0;
  let slippageFills = 0;
  let li = 0;
  let balance = 0;

  const addFee = (id: string | null, amount: number) => {
    if (id === null || amount === 0) return;
    fees.set(id, (fees.get(id) ?? 0) + amount);
  };

  for (const f of fills) {
    const key = instrumentOf(f.source, f.symbol);
    const prev = open.get(key) ?? null;
    const r = applyFill(
      prev?.pos ?? null,
      { side: f.side, qty: f.qty, price: f.price },
      { marginMode: 'cross', leverage: 1 },
    );
    // Fee split: the closed part belongs to the position being reduced,
    // the opened part to the one the fill ended up in
    const closedShare = f.qty > 0 ? r.closedQty / f.qty : 0;
    addFee(prev?.id ?? null, f.fee * closedShare);
    addFee(f.positionId, f.fee * (1 - closedShare));
    if (r.position) {
      // The opened row keeps its id; a reduce keeps the old one
      const id =
        r.openedQty > 0 && r.closedQty > 0
          ? f.positionId
          : (prev?.id ?? f.positionId);
      open.set(key, { id, pos: r.position });
      if (id !== null) {
        peakQty.set(id, Math.max(peakQty.get(id) ?? 0, r.position.qty));
      }
    } else {
      open.delete(key);
    }
    lastPrice.set(key, f.price);

    if (f.refMid !== null) {
      // Buying above the mid / selling below it costs the trader
      const diff = f.side === 'buy' ? f.price - f.refMid : f.refMid - f.price;
      slippage += diff * f.qty;
      slippageFills += 1;
    }

    while (
      li < ledger.length &&
      (ledger[li]?.ts ?? Number.POSITIVE_INFINITY) <= f.ts
    ) {
      balance += ledger[li]?.amount ?? 0;
      li += 1;
    }
    let unrealized = 0;
    for (const [k, o] of open) {
      const mark = lastPrice.get(k);
      if (mark !== undefined) unrealized += unrealizedPnl(o.pos, mark);
    }
    fillPoints.push({
      ts: f.ts,
      equity: roundMoney(balance + unrealized),
      kind: 'fill',
    });
  }
  return {
    fees,
    peakQty,
    fillPoints,
    slippage: roundMoney(slippage),
    slippageFills,
  };
}

/**
 * Curve = start (initial balance at the epoch's start) + hourly snapshots
 * + fill points + live equity, by time. At equal timestamps a snapshot
 * (real marks) wins over a fill point (derived marks).
 */
function buildCurve(
  input: AnalyticsInput,
  fillPoints: readonly EquityPoint[],
): EquityPoint[] {
  const rank: Record<EquityPointKind, number> = {
    start: 0,
    snapshot: 1,
    fill: 2,
    current: 3,
  };
  const all: EquityPoint[] = [
    { ts: input.startTs, equity: input.initialBalance, kind: 'start' },
    ...input.snapshots
      .filter((s) => s.ts >= input.startTs)
      .map((s) => ({ ts: s.ts, equity: s.equity, kind: 'snapshot' as const })),
    ...fillPoints,
    ...(input.current ? [{ ...input.current, kind: 'current' as const }] : []),
  ];
  all.sort((a, b) => a.ts - b.ts || rank[a.kind] - rank[b.kind]);
  const out: EquityPoint[] = [];
  for (const p of all) {
    const last = out.at(-1);
    if (
      last &&
      last.ts === p.ts &&
      last.kind === 'snapshot' &&
      p.kind === 'fill'
    ) {
      continue;
    }
    out.push(p);
  }
  return out;
}

/** Largest peak-to-trough fall along the curve, as % of the peak. */
export function maxDrawdown(
  curve: readonly EquityPoint[],
): PaperAnalytics['maxDrawdown'] {
  let peak: EquityPoint | undefined;
  let best = {
    pct: 0,
    usd: 0,
    peakTs: null as number | null,
    troughTs: null as number | null,
  };
  for (const p of curve) {
    if (!peak || p.equity > peak.equity) {
      peak = p;
      continue;
    }
    if (peak.equity <= 0) continue;
    const usd = peak.equity - p.equity;
    const pct = (usd / peak.equity) * 100;
    if (pct > best.pct) {
      best = { pct, usd, peakTs: peak.ts, troughTs: p.ts };
    }
  }
  return {
    pct: round(best.pct, 4),
    usd: roundMoney(best.usd),
    peakTs: best.peakTs,
    troughTs: best.troughTs,
  };
}

/**
 * Worst single day (days cut in `zone`, default UTC): equity at the day's open (the last point before
 * it; the day's first point when the curve starts that day) down to the
 * day's lowest point — the prop-firm "daily loss" reading, which is about
 * how much a day can take from where it started, not intraday peaks.
 */
export function maxDailyDrawdown(
  curve: readonly EquityPoint[],
  zone = 'UTC',
): PaperAnalytics['maxDailyDrawdown'] {
  let best = { pct: 0, usd: 0, day: null as number | null };
  let prevEquity: number | undefined;
  let i = 0;
  while (i < curve.length) {
    const first = curve[i];
    if (!first) break;
    const day = zonedDayStart(first.ts, zone);
    const open = prevEquity ?? first.equity;
    let low = open;
    let last = first.equity;
    while (i < curve.length) {
      const p = curve[i];
      if (!p || zonedDayStart(p.ts, zone) !== day) break;
      low = Math.min(low, p.equity);
      last = p.equity;
      i += 1;
    }
    if (open > 0) {
      const usd = open - low;
      const pct = (usd / open) * 100;
      if (pct > best.pct) best = { pct, usd, day };
    }
    prevEquity = last;
  }
  return { pct: round(best.pct, 4), usd: roundMoney(best.usd), day: best.day };
}

/** Last equity at or before `ts` on the curve (initial balance before it). */
function equityAt(curve: readonly EquityPoint[], ts: number, fallback: number) {
  let eq = fallback;
  for (const p of curve) {
    if (p.ts > ts) break;
    eq = p.equity;
  }
  return eq;
}

/**
 * The first stop-loss that guarded `p` (same instrument, closing side,
 * live at some point of the position's life). The **first** one: initial
 * risk is the number risk-per-trade rules talk about; a stop later moved
 * to break-even doesn't make the entry decision less risky.
 */
function firstStopOf(
  p: AnalyticsPosition,
  stops: readonly AnalyticsStopOrder[],
): AnalyticsStopOrder | undefined {
  const closing: OrderSide = p.side === 'long' ? 'sell' : 'buy';
  const end = p.closedAt ?? Number.POSITIVE_INFINITY;
  return stops
    .filter(
      (s) =>
        s.source === p.source &&
        s.symbol === p.symbol &&
        s.side === closing &&
        s.activeFrom <= end &&
        (s.activeUntil ?? Number.POSITIVE_INFINITY) >= p.openedAt,
    )
    .sort((a, b) => a.activeFrom - b.activeFrom)[0];
}

export function paperAnalytics(input: AnalyticsInput): PaperAnalytics {
  const replay = replayFills(input);
  const curve = buildCurve(input, replay.fillPoints);
  const endEquity = curve.at(-1)?.equity ?? input.initialBalance;

  // Per-position ledger sums (fees come from the replay, see the header)
  const realized = new Map<string, number>();
  const funding = new Map<string, number>();
  const costs = { fees: 0, funding: 0 };
  const seen = new Set<string>();
  for (const e of input.ledger) {
    if (e.epoch !== input.epoch || seen.has(e.key)) continue;
    seen.add(e.key);
    if (e.type === 'fee') costs.fees += -e.amount;
    if (e.type === 'funding') costs.funding += e.amount;
    if (!e.positionId) continue;
    if (e.type === 'realized' || e.type === 'liquidation') {
      realized.set(e.positionId, (realized.get(e.positionId) ?? 0) + e.amount);
    } else if (e.type === 'funding') {
      funding.set(e.positionId, (funding.get(e.positionId) ?? 0) + e.amount);
    }
  }

  const tradeList: PaperTrade[] = [];
  const resetClosed: ResetClosedPosition[] = [];
  let openPositions = 0;
  for (const p of input.positions) {
    const fees = replay.fees.get(p.id) ?? 0;
    const fund = funding.get(p.id) ?? 0;
    const net = roundMoney((realized.get(p.id) ?? 0) + fund - fees);
    const peakQty = replay.peakQty.get(p.id) ?? 0;
    if (p.closedAt === null || p.closeReason === null) {
      openPositions += 1;
      continue;
    }
    if (p.closeReason === 'reset') {
      resetClosed.push({
        positionId: p.id,
        source: p.source,
        symbol: p.symbol,
        side: p.side,
        openedAt: p.openedAt,
        closedAt: p.closedAt,
        peakQty,
        netPnlBeforeReset: net,
      });
      continue;
    }
    const stop = firstStopOf(p, input.stops);
    let riskPct: number | null = null;
    if (stop) {
      const size = Math.min(stop.quantity ?? peakQty, peakQty);
      // A stop already beyond entry in the profit direction risks nothing
      const perUnit =
        p.side === 'long'
          ? p.entryPrice - stop.triggerPrice
          : stop.triggerPrice - p.entryPrice;
      const eq = equityAt(curve, p.openedAt, input.initialBalance);
      riskPct =
        eq > 0 ? round((Math.max(perUnit, 0) * size * 100) / eq, 4) : null;
    }
    tradeList.push({
      positionId: p.id,
      source: p.source,
      symbol: p.symbol,
      side: p.side,
      openedAt: p.openedAt,
      closedAt: p.closedAt,
      holdingMs: p.closedAt - p.openedAt,
      closeReason: p.closeReason,
      peakQty,
      netPnl: net,
      fees: roundMoney(fees),
      funding: roundMoney(fund),
      hadStopLoss: stop !== undefined,
      riskPct,
    });
  }
  tradeList.sort((a, b) => a.closedAt - b.closedAt);
  resetClosed.sort((a, b) => a.closedAt - b.closedAt);

  const wins = tradeList.filter((t) => t.netPnl > 0);
  const losses = tradeList.filter((t) => t.netPnl < 0);
  const grossProfit = roundMoney(wins.reduce((s, t) => s + t.netPnl, 0));
  const grossLoss = roundMoney(-losses.reduce((s, t) => s + t.netPnl, 0));
  const n = tradeList.length;
  const withStop = tradeList.filter((t) => t.hadStopLoss);
  const risks = withStop
    .map((t) => t.riskPct)
    .filter((r): r is number => r !== null);

  return {
    epoch: input.epoch,
    initialBalance: input.initialBalance,
    startTs: input.startTs,
    endEquity,
    curve,
    returnPct:
      input.initialBalance > 0
        ? round(
            ((endEquity - input.initialBalance) / input.initialBalance) * 100,
            4,
          )
        : 0,
    maxDrawdown: maxDrawdown(curve),
    maxDailyDrawdown: maxDailyDrawdown(curve, input.timeZone ?? 'UTC'),
    trades: {
      count: n,
      wins: wins.length,
      losses: losses.length,
      winRatePct: n > 0 ? round((wins.length / n) * 100, 4) : null,
      profitFactor: grossLoss > 0 ? round(grossProfit / grossLoss, 4) : null,
      expectancy:
        n > 0
          ? roundMoney(tradeList.reduce((s, t) => s + t.netPnl, 0) / n)
          : null,
      avgHoldingMs:
        n > 0
          ? Math.round(tradeList.reduce((s, t) => s + t.holdingMs, 0) / n)
          : null,
      grossProfit,
      grossLoss,
    },
    costs: {
      fees: roundMoney(costs.fees),
      funding: roundMoney(costs.funding),
      slippage: replay.slippage,
      slippageFills: replay.slippageFills,
    },
    risk: {
      stopLossSharePct: n > 0 ? round((withStop.length / n) * 100, 4) : null,
      withStopLoss: withStop.length,
      avgRiskPct:
        risks.length > 0
          ? round(risks.reduce((s, r) => s + r, 0) / risks.length, 4)
          : null,
      maxRiskPct: risks.length > 0 ? Math.max(...risks) : null,
    },
    openPositions,
    tradeList,
    resetClosed,
  };
}
