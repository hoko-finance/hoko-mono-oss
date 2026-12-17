import {
  NYSE_SESSION,
  rthSessions,
  type TradFiSession,
} from '@hoko/market-hours';
import {
  type Candle,
  type CandleInterval,
  candleIntervalMs,
  MARKET_DATA_ASSET_CLASSES,
  MARKET_DATA_FINEST,
  type MarketDataAssetClass,
} from '@hoko/schemas';

/**
 * The 「行情」 page's market-data venues (#2285, epic #2287): one per asset
 * class — stocks, ETFs, forex, futures, indices — fed through our api's
 * `/market-data/*` with the user's own Alpaca / Massive key. The venue is
 * the **class**, not the vendor: the server picks the vendor from the
 * user's per-class choice (settings), so a saved window (`md_stock:AAPL`)
 * keeps working when stocks move from Alpaca to Massive.
 *
 * The id doubles as the Vela provider name (`[A-Za-z0-9_]` only, which is
 * why `md_` and not `md-`), and never collides with an exchange id.
 */

export const DATA_VENUE_OF = {
  stock: 'md_stock',
  etf: 'md_etf',
  forex: 'md_forex',
  futures: 'md_futures',
  index: 'md_index',
} as const satisfies Record<MarketDataAssetClass, string>;

export type DataVenue = (typeof DATA_VENUE_OF)[MarketDataAssetClass];

export const DATA_VENUES: readonly DataVenue[] = MARKET_DATA_ASSET_CLASSES.map(
  (c) => DATA_VENUE_OF[c],
);

const CLASS_OF = new Map<string, MarketDataAssetClass>(
  MARKET_DATA_ASSET_CLASSES.map((c) => [DATA_VENUE_OF[c], c]),
);

export function isDataVenue(v: string): v is DataVenue {
  return CLASS_OF.has(v);
}

export function classOfDataVenue(v: DataVenue): MarketDataAssetClass {
  return CLASS_OF.get(v) as MarketDataAssetClass;
}

/**
 * A price step to format the axis with, until the data says otherwise: the
 * vendors give no tick size. US stocks / ETFs / indices quote in cents,
 * forex in pips' tenths (yen pairs three places), futures by product
 */
const FUTURES_TICK: Record<string, string> = {
  ES: '0.25',
  MES: '0.25',
  NQ: '0.25',
  MNQ: '0.25',
  YM: '1',
  RTY: '0.1',
  CL: '0.01',
  NG: '0.001',
  GC: '0.1',
  SI: '0.005',
  HG: '0.0005',
  ZB: '0.03125',
  ZN: '0.015625',
  ZF: '0.0078125',
  ZC: '0.25',
  ZS: '0.25',
  ZW: '0.25',
  '6E': '0.00005',
  '6J': '0.0000005',
  '6B': '0.0001',
  BTC: '5',
  ETH: '0.5',
};

export function dataVenueTick(v: DataVenue, ticker: string): string {
  const cls = classOfDataVenue(v);
  if (cls === 'forex') return /JPY$/.test(ticker) ? '0.001' : '0.00001';
  if (cls === 'futures') {
    const root = /^([A-Z0-9]+)1!$/.exec(ticker)?.[1];
    return (root && FUTURES_TICK[root]) ?? '0.01';
  }
  return '0.01';
}

/**
 * How often a window's newest bars are asked for. Alpaca's data moves (15
 * minutes behind) and the api caches it a minute; Massive's free data ends
 * at the previous close and every call spends one of 5 a minute — the api
 * caches it ten minutes, polling faster would only re-read that cache
 */
export function dataVenuePollMs(v: DataVenue): number {
  const cls = classOfDataVenue(v);
  return cls === 'stock' || cls === 'etf' ? 60_000 : 5 * 60_000;
}

/**
 * Whether the class's source serves `interval` (MARKET_DATA_FINEST): the
 * finest bar of whichever vendor may serve the class. Both serve one minute
 * today; the strictest of the class's vendors decides, the page not knowing
 * which one the server picks
 */
export function dataVenueServes(
  v: DataVenue,
  interval: CandleInterval,
): boolean {
  const cls = classOfDataVenue(v);
  const finest = Object.values(MARKET_DATA_FINEST)
    .map((byClass) => byClass[cls])
    .filter((f): f is CandleInterval => f !== undefined);
  if (finest.length === 0) return false;
  const coarsest = Math.max(...finest.map((f) => candleIntervalMs[f]));
  return candleIntervalMs[interval] >= coarsest;
}

/**
 * The most bars one `/market-data/bars` call returns (its `limit` caps at
 * 1000): a longer ask is cut to this, and a page this short is not the end
 */
export const MARKET_DATA_MAX_BARS = 1000;

/**
 * The market hours a class's windows follow (#2298): US stocks and ETFs
 * trade NYSE's hours (RTH 09:30–16:00, ETH 04:00–20:00, the 23 / 5 night
 * apart, #1953), whatever the listing — NASDAQ, NYSE, Arca and Cboe keep
 * the same clock. They get the NONE / ETH / RTH switch, our shading and
 * the status badge, as the stock perps do (#1950). Null = no switch: forex
 * (24 / 5), indices and futures aren't wired yet (futures have CME hours,
 * a later change)
 */
export function dataVenueSession(v: DataVenue): TradFiSession | null {
  const cls = classOfDataVenue(v);
  return cls === 'stock' || cls === 'etf' ? NYSE_SESSION : null;
}

const DAY_MS = 86_400_000;

/**
 * The vendor's daily bars, moved onto their session's RTH open — what the
 * RTH view at 1D and above reads (the provider's `fetchRthDaily`, whose
 * days sit at their session's open so weeks and months fold from them).
 *
 * The vendors' own 1D **is** the RTH day (2026-12-15, AAPL / SPY, real
 * keys): open / high / low / close equal the 09:30–16:00 minutes folded,
 * the close is the official closing auction rather than the last minute's
 * trade, and only the volume is the whole day's. TradingView's daily bar is
 * the very same bar (NASDAQ:AAPL 12-10: O 348.2 H 351.78 L 340.87 C 341.43
 * V 40,289,251 — Massive's to the share), stamped at 09:30 New York, and
 * unchanged in ETH. So nothing is rebuilt from 15m: that would lose the
 * auction close, and paging a day's ~26 rows per bar affords only a few.
 *
 * Only the stamp moves. Alpaca stamps a day at its midnight in New York
 * (05:00Z), Massive a few hours earlier (02:00Z): both fall on the trading
 * day's UTC date, read here half a day on so either side of it would too.
 * A day the calendar doesn't trade (a vendor's bar on a holiday we list) is
 * dropped — a bar with no session to sit on would read as the next
 * session's on the chart
 */
export function dailyAtSessionOpen(
  bars: readonly Candle[],
  spec: TradFiSession,
): Candle[] {
  const first = bars[0];
  const last = bars.at(-1);
  if (!first || !last) return [];
  const opens = new Map<number, number>();
  for (const s of rthSessions(
    spec,
    first.ts - 2 * DAY_MS,
    last.ts + 3 * DAY_MS,
  )) {
    const open = s.spans[0]?.[0];
    if (open !== undefined) opens.set(s.day, open);
  }
  const out: Candle[] = [];
  for (const b of bars) {
    const open = opens.get(Math.floor((b.ts + DAY_MS / 2) / DAY_MS));
    if (open === undefined) continue;
    const prev = out.at(-1);
    // Two vendor rows on one session (shouldn't happen): keep the later
    if (prev && prev.ts === open) out.pop();
    out.push({ ...b, ts: open });
  }
  return out;
}

export type { Candle };
