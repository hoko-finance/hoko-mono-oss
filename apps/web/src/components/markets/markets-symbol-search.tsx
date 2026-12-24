/**
 * The Markets page's symbol search (#2286): feeds SymbolSearchDialog from
 * every venue a window can show, and opens it from the topbar button or ⌘K.
 *
 * Sources, all read only while the dialog is open:
 * - our venues (OKX, Bitget): the perps picker's contract list — top N by
 *   turnover, or the server's search across the whole exchange once the
 *   user types — and the watchlist's quotes (perpContractsQuery /
 *   watchedContractsQuery, same keys, same cache as the perps page);
 * - Vela's venues (Binance, Hyperliquid): the provider's own symbol list
 *   (the browser asks the venue; no prices). Binance adds its USDT spot
 *   pairs, which Vela's Binance source charts as well as the perps. Their
 *   24h turnover is asked for separately (venue-turnover.ts) and fills in
 *   when it lands.
 *
 * - stocks, ETFs, forex, futures, indices (#2285): `/market-data/symbols`
 *   by class, with the user's own Alpaca / Massive key (the server picks the
 *   vendor and searches it; no prices — a quote per row would spend the free
 *   tiers' quota). A class no key covers shows the "add a key" panel. On
 *   every host, the paper one included (#2317).
 */
import { sessionSpecOfBase } from '@hoko/market-hours';
import {
  type ExchangeId,
  isKeyedSource,
  MARKET_DATA_ASSET_CLASSES,
  MARKET_DATA_COVERAGE,
  type MarketDataAssetClass,
  type MarketDataSettings,
  type MarketDataSource,
  type MarketDataSymbolRow,
  marketDataClassBlock,
  type PerpContract,
  perpSymbol,
  tickerEntitled,
} from '@hoko/schemas';
import { useQueries } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useDebounced } from '@/hooks/use-debounced';
import { t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import { coinName, isTradFiBase } from '@/lib/coin-names';
import { useMarketDataSettings } from '@/lib/market-data';
import { dataLogoUrl } from '@/lib/markets/data-logos';
import { DATA_VENUE_OF, isDataVenue } from '@/lib/markets/data-venues';
import { marketsTicker } from '@/lib/markets/ticker';
import { fetchVenueTurnover } from '@/lib/markets/venue-turnover';
import { isTradFiUnderlying } from '@/lib/perp-qty-unit';
import { fmtPrice } from '@/lib/price-format';
import { baseLogoUrl, venueLogoUrl } from '@/lib/symbol-logo';
import { usePerpWatchlist, useTogglePerpWatch } from '@/lib/user-preferences';
import { chordFromEvent, HOKO_KEY, isMacPlatform } from '@/lib/vela/chart-keys';
import { marketStatusAt } from '@/lib/vela/market-badge';
import type { ShortcutOverrides } from '@/lib/vela/shortcut-overrides';
import { useSymbolSearchRequest } from '@/lib/vela/symbol-search-request';
import { EMPTY_WATCHLIST, type Watchlist } from '@/lib/watchlist-groups';
import { useUiStore } from '@/stores/ui';
import { PROVIDER_NAME } from '../market-data-section';
import {
  perpContractsQuery,
  watchedContractsQuery,
} from '../perp-symbol-picker';
import { useLastWatchGroup } from '../watchlist-groups';
import { MarketsSymbolButton } from './markets-topbar-controls';
import {
  type LockedCategory,
  type SessionState,
  type SymbolKind,
  type SymbolSearchDetail,
  SymbolSearchDialog,
  type SymbolSearchRow,
} from './symbol-search-dialog';
import { type VenueSymbolSource, venueBase } from './venue-picker';

/** A row's id is `venue:symbol` (the symbol may hold a colon: `xyz:AAPL`) */
export function rowIdOf(venue: string, symbol: string): string {
  return `${venue}:${symbol}`;
}

/** `okx:BTC-USDT-PERP` → okx + `BTC-USDT-PERP`; `hyperliquid:xyz:AAPL` keeps `xyz:AAPL` */
export function targetOfRowId(
  id: string,
): { venue: string; symbol: string } | null {
  const i = id.indexOf(':');
  if (i <= 0 || i === id.length - 1) return null;
  return { venue: id.slice(0, i), symbol: id.slice(i + 1) };
}

/** A row's base coin, whichever venue's spelling */
export function baseOfRow(row: Pick<SymbolSearchRow, 'id'>): string {
  const target = targetOfRowId(row.id);
  if (!target) return '';
  const { symbol } = target;
  return /-PERP$/.test(symbol)
    ? (symbol.split('-')[0] ?? symbol)
    : venueBase(symbol);
}

/**
 * The watchlist's key for a row: the unified perp symbol on its base, the
 * watchlist being cross-exchange (schemas' perpWatchlist). Undefined when
 * the base can't make one (some Hyperliquid spellings): no star then
 */
export function watchSymbolOf(row: SymbolSearchRow): string | undefined {
  const target = targetOfRowId(row.id);
  if (!target) return undefined;
  if (/-PERP$/.test(target.symbol)) return target.symbol;
  if (row.kind !== 'perp') return undefined;
  // The watchlist's perps are USDT-margined: Binance's USDC perp
  // (`BTCUSDC.P`) would otherwise star BTC-USDT-PERP. Hyperliquid's bare
  // coins carry no quote and pass
  if (/\.P$/.test(target.symbol) && !/USDT\.P$/.test(target.symbol))
    return undefined;
  const sym = `${baseOfRow(row).toUpperCase()}-USDT-PERP`;
  return perpSymbol.safeParse(sym).success ? sym : undefined;
}

/** One of our venues' contracts → a row */
export function contractRow(venue: string, c: PerpContract): SymbolSearchRow {
  const change = Number(c.change24hPct);
  const turnover = Number(c.turnover24h);
  return {
    id: rowIdOf(venue, c.symbol),
    ticker: marketsTicker(venue, c.symbol),
    name: coinName(c.base),
    venue,
    category: 'crypto',
    kind: 'perp',
    icon: baseLogoUrl(c.base),
    price: fmtPrice(c.last, c.tickSize),
    ...(Number.isFinite(change) ? { changePct: change } : {}),
    // '0' is the server's "can't be computed"
    ...(turnover > 0 ? { turnover24h: turnover } : {}),
  };
}

/**
 * A Vela venue's listed symbol → a row, or null for what the page doesn't
 * show (Binance spot quoted in anything but USDT: thousands of pairs, and
 * the same coin's USDT pair is there)
 */
export function venueRow(
  venue: string,
  r: { ticker: string; description?: string; type?: string },
  /** 24h turnover in dollars, once known */
  turnover24h?: number,
): SymbolSearchRow | null {
  const perp = r.type === 'futures';
  if (!perp && !(r.type === 'crypto' && /\/\s*USDT$/.test(r.description ?? '')))
    return null;
  const base = venueBase(r.ticker);
  return {
    id: rowIdOf(venue, r.ticker),
    ticker: marketsTicker(venue, r.ticker),
    name: coinName(base) ?? r.description,
    venue,
    category: 'crypto',
    kind: perp ? 'perp' : 'spot',
    icon: venueLogoUrl(r.ticker),
    ...(turnover24h !== undefined ? { turnover24h } : {}),
  };
}

const DATA_KIND: Record<MarketDataAssetClass, SymbolKind> = {
  stock: 'stock',
  etf: 'etf',
  forex: 'fx',
  futures: 'future',
  index: 'index',
};

/** The venue a data row lists under when the vendor gives no listing venue */
const DATA_LISTING_FALLBACK: Record<MarketDataAssetClass, string> = {
  stock: 'US',
  etf: 'US',
  forex: 'FOREX',
  futures: 'CME',
  index: 'INDEX',
};

/**
 * A market-data symbol → a row (#2285). The id carries the class's venue
 * (`md_stock:AAPL`, what the window loads); the row's `venue` is the
 * listing venue (NASDAQ, NYSE, AMEX, CME…), what the list shows and the
 * venue filter offers
 */
export function dataRow(
  cls: MarketDataAssetClass,
  r: MarketDataSymbolRow,
  /**
   * The key serving the class is known to refuse this symbol (#2311: the
   * free Massive plan's indices are some tickers, not all): listed but not
   * openable, saying why
   */
  refused = false,
): SymbolSearchRow {
  return {
    id: rowIdOf(DATA_VENUE_OF[cls], r.ticker),
    ticker: r.ticker,
    name: r.description,
    venue: r.prefix ?? DATA_LISTING_FALLBACK[cls],
    category: cls,
    kind: DATA_KIND[cls],
    icon: dataLogoUrl(cls, r.ticker),
    ...(refused ? { unavailable: t('markets-search-plan-lacks-row') } : {}),
  };
}

/** Listing venues' labels in the venue filter (forex / indices have none) */
export function listingLabel(venue: string): string | undefined {
  if (venue === 'FOREX') return t('market-data-class-forex');
  if (venue === 'INDEX') return t('market-data-class-index');
  return undefined;
}

/**
 * Bases listed first in a Vela venue's list: its own order is alphabetical,
 * which buries BTC under a hundred A-coins (as venue-picker's LEADERS)
 */
const LEADERS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'HYPE'];

/** Leaders first, then perps before spot, then the venue's order */
export function rankVenueRows(rows: SymbolSearchRow[]): SymbolSearchRow[] {
  const rank = (r: SymbolSearchRow) => {
    const i = LEADERS.indexOf(baseOfRow(r).toUpperCase());
    return (i === -1 ? LEADERS.length : i) * 2 + (r.kind === 'perp' ? 0 : 1);
  };
  return rows
    .map((r, i) => ({ r, i, k: rank(r) }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map((x) => x.r);
}

/**
 * Round-robin across venues (each list in its own order): BTC on every venue
 * sits together near the top instead of one venue's hundred rows first
 */
export function interleave<T>(lists: readonly (readonly T[])[]): T[] {
  const out: T[] = [];
  const n = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < n; i++)
    for (const l of lists) {
      const x = l[i];
      if (x !== undefined) out.push(x);
    }
  return out;
}

/**
 * Stars and the 「自选」 sections. Every row whose watch key is starred gets
 * the star; each starred symbol is listed in its group once, on the window's
 * own venue when that venue has it, else on the first venue in `order` that
 * does. Those listed rows move to the front, in the watchlist's display
 * order (the dialog groups them by first appearance)
 */
export function withWatchlist(
  rows: readonly SymbolSearchRow[],
  watchlist: Watchlist,
  activeVenue: string,
  order: readonly string[],
): SymbolSearchRow[] {
  const groupName = new Map(watchlist.groups.map((g) => [g.id, g.name]));
  const starred = new Set(watchlist.symbols);
  const byKey = new Map<string, SymbolSearchRow[]>();
  const marked = rows.map((r) => {
    const key = watchSymbolOf(r);
    if (key === undefined || !starred.has(key)) return r;
    const m = { ...r, watched: true };
    const list = byKey.get(key) ?? [];
    list.push(m);
    byKey.set(key, list);
    return m;
  });
  const venueRank = (v: string) =>
    v === activeVenue ? -1 : order.indexOf(v) === -1 ? 99 : order.indexOf(v);
  const picked = new Map<string, SymbolSearchRow>();
  const front: SymbolSearchRow[] = [];
  for (const item of watchlist.items) {
    const cands = byKey.get(item.symbol);
    if (!cands || cands.length === 0) continue;
    const best = [...cands].sort(
      (a, b) =>
        venueRank(a.venue) - venueRank(b.venue) ||
        (a.kind === 'perp' ? 0 : 1) - (b.kind === 'perp' ? 0 : 1),
    )[0];
    if (!best || picked.has(best.id)) continue;
    const listed = {
      ...best,
      watchGroup:
        item.groupId === null ? '' : (groupName.get(item.groupId) ?? ''),
    };
    picked.set(best.id, listed);
    front.push(listed);
  }
  return [...front, ...marked.filter((r) => !picked.has(r.id))];
}

/**
 * Fiat currencies that venues list against a stablecoin (Binance's
 * `EURUSDT`, Hyperliquid's `xyz:EUR…`): only these read as a currency on a
 * venue — a coin may share any other ISO code (`ALL`, `BOB`…)
 */
const VENUE_FIATS: ReadonlySet<string> = new Set([
  'EUR',
  'GBP',
  'JPY',
  'AUD',
  'CAD',
  'CHF',
]);

/**
 * What a row's base stands for, so a name shared across markets isn't one
 * underlying: SPX the S&P 500 index vs the SPX6900 coin both read `SPX`, and
 * the index listed the coin's perps as its "other ways to trade" (2026-12-15).
 * `tradfi`: a stock, ETF, index, future or commodity — the market-data rows,
 * the perps whose base is in the TradFi table, Hyperliquid's builder-dex
 * markets (`xyz:…`); `fx`: a currency (forex rows, a venue's EUR / GBP…
 * pairs); `crypto`: everything else on a venue
 */
export function underlyingFamily(
  row: SymbolSearchRow,
): 'tradfi' | 'fx' | 'crypto' {
  const base = baseOfRow(row).toUpperCase();
  if (row.category !== 'crypto') {
    // A metal quoted as forex (`XAUUSD`) is the commodity the XAU perps track
    if (row.category === 'forex' && !isTradFiBase(base)) return 'fx';
    return 'tradfi';
  }
  if (VENUE_FIATS.has(base)) return 'fx';
  const symbol = targetOfRowId(row.id)?.symbol ?? '';
  if (symbol.includes(':') || isTradFiBase(base)) return 'tradfi';
  return 'crypto';
}

/**
 * Rows on the same base elsewhere — the right column's other ways to trade —
 * and the same kind of underlying (`underlyingFamily`)
 */
export function alternativesOf(
  row: SymbolSearchRow,
  rows: readonly SymbolSearchRow[],
): SymbolSearchRow[] {
  const base = baseOfRow(row).toUpperCase();
  if (base === '') return [];
  const family = underlyingFamily(row);
  const seen = new Set<string>([row.id]);
  const out: SymbolSearchRow[] = [];
  for (const r of rows) {
    if (seen.has(r.id) || baseOfRow(r).toUpperCase() !== base) continue;
    if (underlyingFamily(r) !== family) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

const STATUS_STATE: Record<ReturnType<typeof marketStatusAt>, SessionState> = {
  open: 'regular',
  pre: 'pre',
  post: 'post',
  overnight: 'overnight',
  extended: 'extended',
  closed: 'closed',
  holiday: 'closed',
};

/**
 * The right column's session line. Every venue here trades its perps 24/7,
 * so crypto reads 「7×24」; a stock / index / commodity perp shows its
 * underlying's session (the same hours table the chart's badge uses)
 */
export function sessionOfRow(
  row: SymbolSearchRow,
  now: number,
): Pick<SymbolSearchDetail, 'session' | 'underlyingSession'> {
  // A data row is the market itself: stocks / ETFs by their hours table,
  // the rest (forex, futures, indices) have no line yet
  const target = targetOfRowId(row.id);
  if (target && isDataVenue(target.venue)) {
    if (row.kind !== 'stock' && row.kind !== 'etf') return {};
    const spec = sessionSpecOfBase(target.symbol);
    return spec ? { session: STATUS_STATE[marketStatusAt(spec, now)] } : {};
  }
  const base = baseOfRow(row);
  if (!isTradFiUnderlying({ assetClass: undefined, base }))
    return { session: 'always' };
  const spec = sessionSpecOfBase(base);
  if (!spec) return {};
  return {
    session: STATUS_STATE[marketStatusAt(spec, now)],
    underlyingSession: true,
  };
}

/**
 * The chords that open the symbol search: the user's rebinding of the
 * chart's `hoko.symbol-search` (shortcuts panel, `prefs:v1`), else ⌘K /
 * Ctrl+K. `[]` = the user turned it off
 */
export function symbolSearchChords(
  overrides: ShortcutOverrides,
): readonly string[] {
  return overrides[HOKO_KEY.symbolSearch] ?? ['mod+k'];
}

/** Typing somewhere: a text field keeps its keys (⌘K is no shortcut there) */
function inEditable(target: EventTarget | null): boolean {
  const el = target as Partial<Pick<Element, 'closest'>> | null;
  return (
    typeof el?.closest === 'function' &&
    el.closest('input, textarea, select, [contenteditable="true"]') !== null
  );
}

/**
 * Whether a keydown should open the search from anywhere on the page —
 * not only from a focused chart window, whose keymap answers the same
 * chord (`registerTvKeys`). Skipped when that keymap already took it
 * (`defaultPrevented`), while typing in a field, and on key repeat
 */
export function isPageSymbolSearchKey(
  ev: Pick<
    KeyboardEvent,
    | 'key'
    | 'code'
    | 'altKey'
    | 'ctrlKey'
    | 'metaKey'
    | 'shiftKey'
    | 'repeat'
    | 'defaultPrevented'
    | 'target'
  >,
  chords: readonly string[],
  mac: boolean,
): boolean {
  if (ev.repeat || ev.defaultPrevented || inEditable(ev.target)) return false;
  const chord = chordFromEvent(ev, mac);
  return chord !== null && chords.includes(chord);
}

/**
 * What the market-data classes add to the dialog: the classes a key of the
 * user's covers list their symbols, the rest are locked behind the "add a
 * key" panel (or the plan's). `settings` undefined = not answered yet:
 * nothing locked, so no key panels flash in
 */
export function marketDataSearchSurface(
  settings: MarketDataSettings | undefined,
): {
  dataClasses: MarketDataAssetClass[];
  lockedCategories: Partial<Record<MarketDataAssetClass, LockedCategory>>;
} {
  const block = (c: MarketDataAssetClass) =>
    settings ? marketDataClassBlock(c, settings) : 'no_key';
  const dataClasses = MARKET_DATA_ASSET_CLASSES.filter(
    (c) => settings !== undefined && block(c) === null,
  );
  const configured = new Set(
    (settings?.providers ?? [])
      .filter((p) => p.configured)
      .map((p) => p.provider),
  );
  const nameOf = (p: MarketDataSource) => PROVIDER_NAME[p];
  const lockedCategories: Partial<
    Record<MarketDataAssetClass, LockedCategory>
  > = settings
    ? Object.fromEntries(
        MARKET_DATA_ASSET_CLASSES.filter((c) => !dataClasses.includes(c)).map(
          (c) => {
            const reason = block(c) === 'plan' ? 'plan' : 'no_key';
            // A plan that lacks the class names the keys held; no key names
            // every source that could serve it
            // Yahoo (#2318) has no key to add: the panel's note says it can
            // be switched on instead
            const providers = MARKET_DATA_COVERAGE[c].filter(
              (p) =>
                isKeyedSource(p) && (reason === 'no_key' || configured.has(p)),
            );
            return [c, { provider: providers.map(nameOf).join(' / '), reason }];
          },
        ),
      )
    : {};
  return { dataClasses, lockedCategories };
}

export function MarketsSymbolSearch({
  active,
  ownVenues,
  extraVenues,
  venueName,
  sourceOf,
  onPick,
  onClosed,
}: {
  /** The active window's market (marked in the list, its venue preferred) */
  active: { exchange: string; symbol: string };
  /** Venues with our api's contract lists, in menu order */
  ownVenues: readonly ExchangeId[];
  /** Vela-sourced venues, in menu order */
  extraVenues: readonly ExchangeId[];
  venueName: (venue: string) => string;
  /** A Vela venue's provider (its `listSymbols`), once the workspace is up */
  sourceOf: (venue: ExchangeId) => VenueSymbolSource | undefined;
  /** A venue id: an exchange or a data class (`md_stock`) */
  onPick: (venue: string, symbol: string) => void;
  /**
   * After it closes: back to the chart, or the next ⌘K (the chart's key)
   * goes nowhere until the user clicks a window
   */
  onClosed?: () => void;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query.trim(), 250);
  // ⌘K on a focused chart window (registerTvKeys → symbol-search-request.ts),
  // as on the perps page
  useSymbolSearchRequest(() => setOpen(true));
  // …and anywhere else on the page: the top bar, the toolbar, a window
  // nobody clicked yet. The same chord the user bound on the chart
  const overrides = useUiStore((st) => st.perpShortcutOverrides);
  useEffect(() => {
    const chords = symbolSearchChords(overrides);
    if (chords.length === 0) return;
    const mac = isMacPlatform();
    const onKey = (ev: KeyboardEvent) => {
      if (!isPageSymbolSearchKey(ev, chords, mac)) return;
      // Ctrl+K is the browser's search-the-web key on Windows / Linux
      ev.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [overrides]);

  const watchlistQ = usePerpWatchlist();
  const watchlist = watchlistQ.data ?? EMPTY_WATCHLIST;
  const toggleWatch = useTogglePerpWatch();
  const [lastGroup] = useLastWatchGroup();

  const contractQs = useQueries({
    queries: ownVenues.map((ex) => ({
      ...perpContractsQuery(ex, false, debounced),
      enabled: open,
    })),
  });
  const watchedQs = useQueries({
    queries: ownVenues.map((ex) =>
      watchedContractsQuery(ex, false, watchlist.symbols, open),
    ),
  });
  const venueQs = useQueries({
    queries: extraVenues.map((ex) => ({
      queryKey: ['markets-search-venue-symbols', ex],
      queryFn: async () => {
        const src = sourceOf(ex);
        if (!src?.listSymbols) throw new Error('no source');
        return src.listSymbols();
      },
      enabled: open && sourceOf(ex) !== undefined,
      staleTime: 10 * 60_000,
      retry: 1,
    })),
  });

  // No polling: a day's total barely moves while the dialog is open. A
  // failure only leaves the numbers out (not in `notice`: the list is there)
  const turnoverQs = useQueries({
    queries: extraVenues.map((ex, i) => {
      const listed = venueQs[i]?.data;
      return {
        queryKey: ['markets-search-venue-turnover', ex],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          fetchVenueTurnover(
            ex,
            (listed ?? []).map((r) => r.ticker),
            signal,
          ),
        enabled: open && listed !== undefined,
        staleTime: 5 * 60_000,
        retry: 1,
      };
    }),
  });

  // Market-data classes: only the ones a key of the user's covers
  const settingsQ = useMarketDataSettings(open);
  // Unreadable reads as no keys: the classes stay locked, rather than empty
  // tabs
  const settings =
    settingsQ.data ??
    (settingsQ.isError
      ? { providers: [], routing: {}, yahoo: { enabled: false } }
      : undefined);
  const { dataClasses, lockedCategories } = marketDataSearchSurface(settings);
  const dataQs = useQueries({
    queries: dataClasses.map((cls) => ({
      queryKey: ['markets-search-data-symbols', cls, debounced],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const res = await api['market-data'].symbols.$get(
          { query: { class: cls, ...(debounced ? { q: debounced } : {}) } },
          queryInit(signal),
        );
        if (!res.ok) throw new Error(`market-data symbols ${res.status}`);
        return res.json();
      },
      enabled: open,
      staleTime: 5 * 60_000,
      retry: false,
    })),
  });
  const dataRows = dataClasses.flatMap((cls, i) => {
    const answer = dataQs[i]?.data;
    const plan = settings?.providers.find(
      (p) => p.provider === answer?.source,
    )?.entitlements;
    return (answer?.symbols ?? []).map((r) =>
      dataRow(cls, r, tickerEntitled(plan, cls, r.ticker) === false),
    );
  });
  const listingVenues = [...new Set(dataRows.map((r) => r.venue))];

  const order = useMemo(
    () => [...ownVenues, ...extraVenues] as string[],
    [ownVenues, extraVenues],
  );
  const ownLists = ownVenues.map((ex, i) => {
    const rows = [
      ...(watchedQs[i]?.data ?? []),
      ...(contractQs[i]?.data ?? []),
    ].map((c) => contractRow(ex, c));
    return rows;
  });
  const extraLists = extraVenues.map((ex, i) =>
    rankVenueRows(
      (venueQs[i]?.data ?? [])
        .map((r) => venueRow(ex, r, turnoverQs[i]?.data?.[r.ticker]))
        .filter((r): r is SymbolSearchRow => r !== null),
    ),
  );
  const merged = [...interleave([...ownLists, ...extraLists]), ...dataRows];
  const seen = new Set<string>();
  const unique = merged.filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });
  const rows = withWatchlist(unique, watchlist, active.exchange, order);

  const loading =
    contractQs.some((q) => q.isPending && q.fetchStatus !== 'idle') ||
    venueQs.some((q) => q.isPending && q.fetchStatus !== 'idle') ||
    dataQs.some((q) => q.isPending && q.fetchStatus !== 'idle');
  const failed = [
    ...ownVenues.filter((_, i) => contractQs[i]?.isError).map(venueName),
    ...extraVenues.filter((_, i) => venueQs[i]?.isError).map(venueName),
    ...dataClasses
      .filter((_, i) => dataQs[i]?.isError)
      .map((c) => venueName(DATA_VENUE_OF[c])),
  ];

  return (
    <>
      <MarketsSymbolButton
        ticker={marketsTicker(active.exchange, active.symbol)}
        venueLabel={venueName(active.exchange)}
        onClick={() => setOpen(true)}
      />
      <SymbolSearchDialog
        open={open}
        onOpenChange={setOpen}
        {...(onClosed ? { onClosed } : {})}
        rows={rows}
        venues={[
          ...order.map((v) => ({ id: v, label: venueName(v) })),
          ...listingVenues.map((v) => ({ id: v, label: listingLabel(v) ?? v })),
        ]}
        current={rowIdOf(active.exchange, active.symbol)}
        onSelect={(row) => {
          const target = targetOfRowId(row.id);
          if (target) onPick(target.venue, target.symbol);
        }}
        detailOf={(row) => ({
          ...sessionOfRow(row, Date.now()),
          alternatives: alternativesOf(row, rows),
        })}
        lockedCategories={lockedCategories}
        onOpenKeySettings={() => void navigate('/settings')}
        onToggleWatch={(row) => {
          const symbol = watchSymbolOf(row);
          if (symbol === undefined) return;
          const starred = !watchlist.symbols.includes(symbol);
          const groupId =
            starred &&
            lastGroup &&
            watchlist.groups.some((g) => g.id === lastGroup)
              ? lastGroup
              : undefined;
          toggleWatch.mutate({
            symbol,
            starred,
            ...(groupId ? { groupId } : {}),
          });
        }}
        canWatch={(row) => watchSymbolOf(row) !== undefined}
        onQueryChange={setQuery}
        loading={loading}
        notice={
          failed.length > 0
            ? t('markets-search-venue-failed', {
                venues: failed.join(', '),
              })
            : undefined
        }
      />
    </>
  );
}
