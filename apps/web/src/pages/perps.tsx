/**
 * Perpetuals page: candles + order panel + order book + positions/orders.
 *
 * The wide-screen three columns are "candles (left, filling the remaining
 * width) / order panel (middle) / order book (right)": when ordering, the
 * eyes go back and forth between the order panel and the book, so the two
 * must be adjacent; the candles are background information for judging
 * direction, and placing them further left doesn't affect the order flow.
 * The left column used to be a "合约市场" (Contract market) pair list + the
 * whole order book in the middle column — the list's job is now done by the
 * searchable dropdown on the ticker bar (listed coins only grow in number, so
 * the list would eventually not fit), and the freed horizontal space went to
 * the chart.
 *
 * Overlaid on the chart is **our own** data (fill buy/sell markers, position
 * lines, resting order lines, see PerpChartPanel) — that's what it adds over
 * the exchanges' own charts; for a plain price chart users already have more
 * professional tools.
 *
 * Width matches the top navigation (mx-auto max-w-360 + px-4/md:px-6),
 * consistent with the dashboard and the two options pages — spanning the full
 * width on ultra-wide screens would pull the candles and order panel to the
 * edges of view, making the eyes sweep the whole screen to match prices.
 * One exception (#1707): an expanded chart split into several cells. The
 * order panel and book have given way, so that reason is gone, and two to
 * six charts squeezed into 1440px left wide blank margins on big screens.
 * Then the ticker bar and the content below drop the cap together (same
 * padding, edges stay aligned); a single expanded chart keeps it, as does
 * the top navigation. See lib/perp-chart-width.ts.
 *
 * Small screens split "order panel + order book" left and right (the mobile
 * form of mainstream perps apps), with no candles at all: stacked vertically,
 * users would scroll back and forth between the book and the inputs, two
 * things meant to be viewed together. On small screens the book shrinks to
 * two columns (price/size, dropping the total); depth defaults to 6 levels
 * per side and grows/shrinks per the measured height of the left order panel
 * until the two columns are level (useAdaptiveDepth); extra levels are hidden
 * by breakpoint, with no extra requests.
 *
 * Market data path: WS fanout first (md:ticker / md:book), slowed-down REST
 * polling as fallback (funding rate has no WS channel and always comes from
 * the REST snapshot). The market environment follows the order account:
 * OKX Demo's order book belongs to demo trading itself, and pricing demo
 * orders off the live book would hit opposing prices that don't exist.
 */

import type { ExchangeId } from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { useQuery } from '@tanstack/react-query';
import { CandlestickChart, ChevronLeft, ChevronRight } from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  useHideTopBarWhile,
  useTopBarAutoHideMode,
} from '@/components/clothesline-nav';
import { PerpActivityFloat } from '@/components/perp-activity-float';
import { PerpChartPanel } from '@/components/perp-chart-panel';
import { PerpChartSheet } from '@/components/perp-chart-sheet';
import { PerpOrderPanel } from '@/components/perp-order-panel';
import { PerpPositionsPanel } from '@/components/perp-positions-panel';
import {
  PerpSymbolPicker,
  usePerpContracts,
} from '@/components/perp-symbol-picker';
import { ScrollTopButton } from '@/components/scroll-top-button';
import { PlaybookDesktopHost } from '@/components/trade-playbook';
import { useMarketChannels } from '@/hooks/use-market-ws';
import { useMediaQuery } from '@/hooks/use-media-query';
import { HOST } from '@/host-edition';
import { currentLang, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { readChartExpanded, writeChartExpanded } from '@/lib/chart-view-state';
import { exchangeName } from '@/lib/exchanges';
import { floorToStep } from '@/lib/grid';
import {
  LoadErrorLine,
  PageLoadAlert,
  useReportLoadError,
} from '@/lib/load-errors';
import {
  marketEnvOf,
  restInterval,
  shouldBlankLiveTable,
  WS_TICKER_EXCHANGES,
} from '@/lib/market-live';
import { pageWidthClass, spansWindow } from '@/lib/perp-chart-width';
import {
  decStr,
  fmtCompactSize,
  fmtCompactUsd,
  fmtPct,
  parsePerpSymbol,
} from '@/lib/perp-format';
import { perpMarketQuery } from '@/lib/perp-market';
import {
  PERP_TRADE_EXCHANGES,
  usePerpExchange,
  usePerpExchangeChoice,
  usePerpInstrument,
  usePerpSimulated,
} from '@/lib/perp-orders';
import {
  availablePerpSizeUnits,
  fromPerpBaseQty,
  isPerpMoneyUnit,
  isTradFiUnderlying,
  type PerpQtyUnit,
  type PerpSizeUnit,
  perpQtyUnitLabel,
} from '@/lib/perp-qty-unit';
import { usePublishPerpSymbol } from '@/lib/perp-symbol-bridge';
import { readPerpUrlTarget, withoutPerpUrlTarget } from '@/lib/perp-url-target';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import { useScrollEdges } from '@/lib/scroll-edges';
import {
  decodeTradeTarget,
  encodeTradeTarget,
  useSetTradeAccount,
  useTradeAccountId,
  useTradeTargetLabel,
  useTradeTargetOptions,
} from '@/lib/trade-account';
import type { TradePanelTab } from '@/lib/trade-page-carry';
import { truncFixed } from '@/lib/truncate';
import { bestQuoteOf, publishPerpQuote, quoteKeyOf } from '@/lib/vela/bid-ask';
import { escRestoresChart } from '@/lib/vela/esc-passthrough';
import { FRESH_MS, isFresh, liveKey, useMarketStore } from '@/stores/market';

// ---------- Market data ----------

/**
 * Default contract on first screen. The list is sorted by turnover and
 * changes with exchange and market, so its first entry can't be the default
 * — the selected contract could differ on every visit. BTC-USDT-PERP always
 * exists on both integrated exchanges; should one lack it (or the user
 * switches before the list returns), the fallback below picks the list's
 * first entry instead.
 */
const DEFAULT_SYMBOL = 'BTC-USDT-PERP';

const PerpsVenueExtra = HOST.PerpsVenueExtra;

/**
 * Initial mount value when arriving from elsewhere "carrying a contract" (see
 * lib/trade-page-carry.ts).
 * Only the contract: the order exchange lives in the global store and is
 * written directly by whoever initiates the navigation.
 *
 * Like ProCarryState, it's **only an initial value**: after landing, the user
 * switching contracts isn't dragged back by a replay.
 */
export interface PerpCarryState {
  symbol?: string;
  /**
   * The bottom panel's landing tab (stays on "当前仓位" (Current positions)
   * when arriving from a position row); absent = the panel's own default
   */
  panel?: TradePanelTab;
}

/** Order book depth: same as the server's BOOK_DEPTH */
const DEPTH = 10;
/**
 * Default depth and minimum on small screens (side by side with the order
 * panel): 6 levels per side by default; the actual depth is determined by the
 * left order panel's height (see useAdaptiveDepth). Excess levels are hidden
 * by CSS without changing the request — the request always fetches DEPTH
 * levels, so changing depth costs no extra upstream call.
 */
const MOBILE_DEPTH = 6;
const MOBILE_DEPTH_MIN = 4;

/**
 * Exchanges whose order book also goes over WS: **the criterion is "can
 * upstream supply the full DEPTH levels", not "is WS wired up"**.
 *
 * - Bitget: the `books` channel is a 1000-level snapshot + increments; the
 *   adapter maintains a local book and fans out 10 levels (engine's
 *   bookDepthFor), matching this page's DEPTH → subscribe.
 * - OKX: the free public WS only has books5, so the fanout is always 5
 *   levels. If it also followed "use WS when fresh", depth would flip back
 *   and forth between 10 (REST) and 5 (WS), while REST is slowed to 30s — the
 *   depth shown would be both shallow and stale. So OKX's book stays on 2s
 *   REST (the server's 1.5s cache collapses concurrency into one upstream
 *   request), subscribing only to ticker to keep the price moving between
 *   polls.
 *
 * When adding an exchange, first check how many levels engine's
 * `bookDepthFor` gives it; it joins this table only if that covers DEPTH.
 */
const WS_BOOK_EXCHANGES = new Set(['bitget']);

/**
 * Overlays a WS frame on the REST snapshot: only fields the WS frame actually
 * carries a value for are overwritten.
 * `{...rest, ...live}` doesn't work: fields in the adapter like
 * `markPrice: undefined`, **key present with an empty value**, would
 * overwrite REST's value.
 */
function mergeTicker<T extends object>(rest: T, live: T): T {
  const out = { ...rest };
  for (const [k, v] of Object.entries(live)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/**
 * Last/mark price counts as stale once not refreshed for this long: the
 * slowest tier across the two normal paths is "WS fresh → REST backs off to
 * 30s", and in that tier the WS itself is pushing (ticker arrival times keep
 * updating), so actually reaching 15s is only possible with both paths down.
 * Below FRESH_MS.ticker (10s), the normal gap of "WS just dropped, REST
 * hasn't caught up" would be misreported as a failure.
 */
const TICKER_STALE_MS = 15_000;
/**
 * Check cadence of the stale heartbeat (the same timer as the refetch once
 * stale)
 */
const TICKER_STALE_CHECK_MS = 5_000;

/**
 * Single-contract snapshot (ticker + DEPTH-level order book + funding rate).
 */

function useMarketSnapshot(
  exchange: string | undefined,
  simulated: boolean | undefined,
  symbol: string,
) {
  const env = marketEnvOf(simulated);
  // Only subscribe for exchanges wired into the public WS (the same list as
  // engine's DEMAND_EXCHANGES): for exchanges with no publisher, subscribing
  // just writes a useless demand key; they rely purely on 2s REST polling
  const tickerCh =
    exchange !== undefined && WS_TICKER_EXCHANGES.has(exchange) && env
      ? `md:ticker:${exchange}:${env}:${symbol}`
      : undefined;
  const bookCh =
    exchange !== undefined && WS_BOOK_EXCHANGES.has(exchange) && env
      ? `md:book:${exchange}:${env}:${symbol}`
      : undefined;
  const channels = useMemo(
    () => [tickerCh, bookCh].filter((c) => c !== undefined),
    [tickerCh, bookCh],
  );
  useMarketChannels(channels);

  const enabled = exchange !== undefined && simulated !== undefined;
  const query = useQuery({
    // Shared with the TP/SL editors' track prices (lib/perp-market.ts)
    ...perpMarketQuery(exchange, simulated, symbol),
    // Market data keeps refreshing (including when the window is in the
    // background / unfocused).
    // "Slow down when WS is fresh" is allowed only when **the book also goes
    // over WS**: for exchanges whose book stays on REST (OKX), dropping to
    // 30s means looking at half-minute-old depth — and with bookCh undefined,
    // restInterval judges it not fresh and naturally stays at 2s, so no
    // bypass is needed (one would skip the hidden-tab slowdown tier).
    // restInterval is recomputed every round, so once the channel stalls it
    // automatically returns to 2s.
    refetchInterval: restInterval([tickerCh, bookCh], FRESH_MS.book, 2_000),
    refetchIntervalInBackground: true,
    // "Ignoring navigator.onLine's vote" is now the **site-wide default**
    // (#330 generalized the exception #332 opened here into networkMode:
    // 'always' in lib/query-defaults.ts), so this line was deleted. Don't
    // write it back on individual queries: if only one place in the repo
    // carries the annotation, the next reader will infer "the rest are still
    // 'online'", which is exactly backwards.
    retry: false,
  });

  const liveTicker = useMarketStore((s) =>
    exchange && env ? s.tickers[liveKey(exchange, env, symbol)] : undefined,
  );
  const liveBook = useMarketStore((s) =>
    bookCh && exchange && env
      ? s.books[liveKey(exchange, env, symbol)]
      : undefined,
  );
  const tickerFromWs =
    liveTicker !== undefined && isFresh(liveTicker, FRESH_MS.ticker);
  /**
   * Whether the levels **actually** come from a fresh WS frame right now
   * (rather than the REST snapshot's copy).
   * Extracted because it also answers another question: when REST is down,
   * should this panel be replaced wholesale by an error line — see where
   * `bookFromWs` is returned below and the start of OrderBookPanel.
   */
  const bookFromWs = liveBook !== undefined && isFresh(liveBook, FRESH_MS.book);
  const data = useMemo(
    () =>
      query.data
        ? {
            ...query.data,
            // WS frames carry only the tickers channel's fields (OKX's also
            // merge in the mark price); index price, open interest and
            // turnover exist only in the REST snapshot. So it's a
            // **per-field overwrite**, not an object replacement: replacing
            // would make those ticker bar cells flash to — on every frame,
            // only to be refilled by the next REST call
            ticker: tickerFromWs
              ? mergeTicker(query.data.ticker, liveTicker.data)
              : query.data.ticker,
            orderBook: bookFromWs ? liveBook.data : query.data.orderBook,
          }
        : undefined,
    [query.data, liveTicker, liveBook, tickerFromWs, bookFromWs],
  );

  /**
   * When the displayed ticker was obtained: with a WS overlay, that frame's
   * arrival time; otherwise when the REST snapshot landed. **The book's
   * levels and the two prices in the middle come from two sources** — levels
   * may come from WS pushes while last/mark price may sit in the REST
   * snapshot — so if one path stops the other keeps ticking, indistinguishable
   * in the UI: users just see "the book is still moving, the two numbers in
   * the middle froze".
   */
  const tickerAt = tickerFromWs ? liveTicker.at : query.dataUpdatedAt;
  const tickerAtRef = useRef(0);
  tickerAtRef.current = tickerAt;
  // The heartbeat reads a ref rather than a closure: while the query is
  // disabled (account environment not resolved yet) it mustn't refetch —
  // refetch() ignores enabled, and firing anyway yields a string of 422s
  // with undefined params
  const enabledRef = useRef(false);
  enabledRef.current = enabled;
  // The heartbeat only uses its "dispatch = re-render"; nobody reads the
  // value — the stale flag is computed during render
  const [, bumpStale] = useReducer((n: number) => n + 1, 0);
  const { refetch } = query;
  /**
   * Stale self-rescue: once polling stalls, the page has no other way out on
   * its own — the `refetchInterval` timer being rebuilt over and over (see
   * gearLatch in lib/market-live), the WS stalling before the fast tier
   * returns, or some path not yet thought of; the symptom is the same: the
   * numbers don't move and no error is reported. So a separate heartbeat,
   * independent of rendering, calls setState and refetches only when truly
   * stale; when healthy it produces not a single render.
   *
   * The "wrongly judged offline and paused" kind isn't rescued here —
   * refetch() also sends no request for paused queries; that's blocked at
   * the source by the site-wide networkMode: 'always' in
   * lib/query-defaults.ts (#330).
   */
  useEffect(() => {
    const timer = setInterval(() => {
      const at = tickerAtRef.current;
      if (enabledRef.current && at > 0 && Date.now() - at > TICKER_STALE_MS) {
        bumpStale();
        void refetch();
      }
    }, TICKER_STALE_CHECK_MS);
    return () => clearInterval(timer);
  }, [refetch]);
  const tickerStale = tickerAt > 0 && Date.now() - tickerAt > TICKER_STALE_MS;
  return { ...query, data, tickerStale, bookFromWs };
}

// ---------- Small-screen two-column height matching ----------

/**
 * Same as the grid's lg breakpoint: small screens put "order panel + order
 * book" side by side
 */
const SIDE_BY_SIDE_QUERY = '(max-width: 1023px)';

/** A media query read once (first render); false where it can't be read */
function matchesMedia(query: string): boolean {
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/** Whether in the side-by-side small-screen layout */
function useSideBySide() {
  return useMediaQuery(SIDE_BY_SIDE_QUERY);
}

/**
 * Makes the right-column order book **exactly** level with the left-column
 * order panel, in two steps:
 * 1. Depth: divide "left column height − book's natural height" by one
 *    level's row height (bids and asks grow/shrink together, so divide by 2
 *    rows) to get how many levels to add/remove, clamped to
 *    [MOBILE_DEPTH_MIN, DEPTH]. **Round down**: better one level fewer with
 *    the remaining gap filled by padding than one more making it taller than
 *    the left column (once taller, it can't be padded back).
 * 2. Remainder: the leftover short of one level pair (0 ~ 2 rows) is added
 *    to the book card as padBottom. Aligning by depth alone can be off by up
 *    to about 40px, leaving the two cards' bottom edges misaligned — exactly
 *    the unevenness to eliminate.
 *
 * Measured-height feedback rather than computing the total height once:
 * besides level rows, the book has funding rate, header, mid price and the
 * buy/sell pressure bar, and the order panel's height keeps changing with
 * order type and risk notices — hard-coding these as constants means any
 * style change misaligns the columns again. Each pass moves one step by the
 * current difference: adding levels shrinks the difference, so it doesn't
 * oscillate.
 *
 * When the left column is even shorter than the book (close mode with no
 * position), the difference is negative and depth is already at the minimum;
 * the order card isn't stretched the other way then: padding a two- or
 * three-line card with a big blank area for alignment looks worse than
 * misalignment.
 */
function useAdaptiveDepth(
  formEl: HTMLElement | null,
  bookEl: HTMLElement | null,
  enabled: boolean,
): { depth: number; pad: number } {
  const [fit, setFit] = useState({ depth: MOBILE_DEPTH, pad: 0 });
  useEffect(() => {
    if (!enabled || !formEl || !bookEl) {
      setFit({ depth: MOBILE_DEPTH, pad: 0 });
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sync = () => {
      // Row height can only be measured: font size varies by breakpoint, and
      // what's needed is "the full row height including padding"
      const row = bookEl.querySelector('[data-depth-row]');
      const rowH = row?.getBoundingClientRect().height ?? 0;
      if (!(rowH > 0)) return;
      // For the book we want "the height without the gap fill": subtract the
      // padding we just added, otherwise we measure the filled result and the
      // difference cancels itself out round after round. Both sides measure
      // the card's outer box, borders included — measuring content only would
      // always be off by two borders, and those 2px are exactly the source of
      // the misalignment
      const natural =
        bookEl.getBoundingClientRect().height -
        (Number.parseFloat(getComputedStyle(bookEl).paddingBottom) || 0);
      const delta = formEl.getBoundingClientRect().height - natural;
      // Don't change depth for a difference of a few pixels: dropping a whole
      // level pair for 2px and then filling 40px of blank space back looks
      // worse than letting those 2px show
      const step = Math.abs(delta) < 4 ? 0 : Math.floor(delta / (rowH * 2));
      setFit((f) => {
        const depth = Math.min(
          DEPTH,
          Math.max(MOBILE_DEPTH_MIN, f.depth + step),
        );
        // If depth is still changing, leave the padding alone: most of this
        // round's difference will be absorbed by the new depth next round
        const pad = depth === f.depth ? Math.max(0, Math.round(delta)) : f.pad;
        return depth === f.depth && pad === f.pad ? f : { depth, pad };
      });
    };
    // Changing depth makes bookEl taller, which triggers the observer again,
    // so the layout isn't changed inside the callback (the browser would
    // report a ResizeObserver loop) but deferred to the next macrotask.
    // setTimeout rather than requestAnimationFrame: rAF doesn't run while the
    // tab is in the background, and on return the two columns would be
    // misaligned
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(sync, 0);
    });
    ro.observe(formEl);
    ro.observe(bookEl);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, [formEl, bookEl, enabled]);
  return enabled ? fit : { depth: DEPTH, pad: 0 };
}

/**
 * Wide-screen two-column height matching: on wide screens the book's depth
 * is fixed (DEPTH) and its height no longer follows the order panel, so
 * instead **the shorter card** is padded up to the taller one to level their
 * bottom edges — they sit right next to each other, and misalignment is the
 * most visible unevenness on this screen. What's padded is the card's own
 * padding (not the outer container), so the border lands on the same line
 * too.
 *
 * Only padded when "the shorter one is at least half the taller one": in
 * close mode with no position the order card has just the two lines of
 * "当前没有持仓" (No current position), and padding it with half a screen of
 * blank space looks worse than misalignment (the same trade-off as the end
 * of the small-screen useAdaptiveDepth).
 *
 * Like the small-screen version, uses measured-height feedback: the measured
 * height first subtracts the padding added last round, otherwise we'd
 * measure the filled result and the difference would cancel itself out
 * round after round.
 */
function useEqualHeight(
  formEl: HTMLElement | null,
  bookEl: HTMLElement | null,
  enabled: boolean,
): { form: number; book: number } {
  const [pad, setPad] = useState({ form: 0, book: 0 });
  useEffect(() => {
    if (!enabled || !formEl || !bookEl) {
      setPad({ form: 0, book: 0 });
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sync = () => {
      setPad((p) => {
        const form = formEl.getBoundingClientRect().height - p.form;
        const book = bookEl.getBoundingClientRect().height - p.book;
        if (!(form > 0 && book > 0)) return p;
        const next =
          Math.min(form, book) * 2 < Math.max(form, book)
            ? { form: 0, book: 0 }
            : {
                form: Math.max(0, Math.round(book - form)),
                book: Math.max(0, Math.round(form - book)),
              };
        return next.form === p.form && next.book === p.book ? p : next;
      });
    };
    // Adding padding makes the observed element taller, which triggers the
    // observer again, so the layout isn't changed inside the callback (the
    // browser would report a ResizeObserver loop) but deferred to the next
    // macrotask; same reasoning as useAdaptiveDepth
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(sync, 0);
    });
    ro.observe(formEl);
    ro.observe(bookEl);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, [formEl, bookEl, enabled]);
  return enabled ? pad : { form: 0, book: 0 };
}

// ---------- Funding rate countdown ----------

/** Remaining time hh:mm:ss; undefined when expired or no data */
function useCountdown(targetTs: number | undefined): string | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  if (targetTs === undefined) return undefined;
  const left = Math.floor((targetTs - now) / 1000);
  if (!(left > 0)) return undefined;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(left / 3600))}:${pad(Math.floor((left % 3600) / 60))}:${pad(left % 60)}`;
}

function FundingStat({
  rate,
  nextTs,
  intervalHours,
}: {
  rate: number;
  nextTs: number | undefined;
  intervalHours: number;
}) {
  const countdown = useCountdown(nextTs);
  return (
    // Label and value on two right-aligned lines: in the side-by-side layout
    // this column is just over a hundred pixels, too narrow for "rate +
    // countdown" on one line; squeezed together the countdown gets truncated
    <div className='flex flex-col items-end px-2 pb-1 text-[10px] leading-tight lg:text-[11px] xl:px-3'>
      <span className='text-faint'>{t('perp-funding-countdown')}</span>
      <span className='font-mono'>
        <span className={rate >= 0 ? 'text-up' : 'text-down'}>
          {Number.isFinite(rate)
            ? `${rate >= 0 ? '+' : '-'}${truncFixed(Math.abs(rate), 4)}%`
            : '—'}
        </span>
        <span className='text-muted-foreground'>
          {' / '}
          {countdown ?? `${intervalHours}h`}
        </span>
      </span>
    </div>
  );
}

// ---------- Order book ----------

type Level = [string, string];

function DepthRow({
  level,
  size,
  cum,
  maxCum,
  side,
  tick,
  hideOnMobile,
  onPick,
}: {
  level: Level;
  /**
   * This level's size, **already converted to the current unit** (the raw
   * level is in base units)
   */
  size: number;
  cum: number;
  maxCum: number;
  side: 'bid' | 'ask';
  /**
   * This contract's tick size; decimals follow it (fmtPrice has a
   * magnitude-based fallback when unavailable)
   */
  tick: string | undefined;
  /** Hidden on small screens (from level 9 on) */
  hideOnMobile?: boolean;
  onPick: (price: string) => void;
}) {
  const [px] = level;
  const width = maxCum > 0 ? Math.max(2, (cum / maxCum) * 100) : 0;
  return (
    // The whole row is clickable: clicking a level fills its price into the
    // order panel, the most common use of an order book
    <button
      type='button'
      data-depth-row
      onClick={() => onPick(px)}
      className={cn(
        'relative grid w-full grid-cols-[1.1fr_1fr] px-2 py-0.75 text-right font-mono text-[10px] hover:bg-secondary/60 lg:py-1 lg:text-[11px] xl:grid-cols-[1.1fr_1fr_1fr] xl:px-3',
        hideOnMobile && 'hidden lg:grid',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'absolute inset-y-0 right-0 opacity-12',
          side === 'bid' ? 'bg-up' : 'bg-down',
        )}
        style={{ width: `${width}%` }}
      />
      <span
        className={cn(
          'relative text-left',
          side === 'bid' ? 'text-up' : 'text-down',
        )}
      >
        {fmtPrice(Number(px), tick)}
      </span>
      <span className='relative'>{fmtCompactSize(size)}</span>
      {/* The total column (accumulated from the best price to this level)
          appears only from xl up: the book is now a narrow column right next
          to the order panel (212px at lg), three columns of numbers squeezed
          together would truncate each other, and the background depth bar
          already conveys this column */}
      <span className='relative hidden text-muted-foreground xl:block'>
        {fmtCompactSize(cum)}
      </span>
    </button>
  );
}

/**
 * Header. The size cell is a **unit dropdown** sharing the same unit with the
 * order panel (see the page's sizeUnit): changing the unit here changes the
 * size input of the order panel on the left too (except in cost mode — the
 * book has no cost unit, so then only the book's own display changes).
 */
function BookHead({
  base,
  quote,
  unit,
  units,
  onUnitChange,
}: {
  base: string;
  quote: string;
  unit: PerpSizeUnit;
  units: PerpSizeUnit[];
  onUnitChange: (unit: PerpSizeUnit) => void;
}) {
  return (
    <div className='grid grid-cols-[1.1fr_1fr] items-center px-2 pb-1 text-right text-[10px] text-faint xl:grid-cols-[1.1fr_1fr_1fr] xl:px-3'>
      {/* The quote currency is shown only from lg up: on phones the whole
          book column is just 128px, the two header cells fill it exactly, and
          "价格 (USDT)" (Price (USDT)) would either wrap onto two lines or run
          into "数量 (BTC)" (Size (BTC)).
          Below that breakpoint the unit isn't ambiguous — the price column
          can only be in the quote currency anyway */}
      <span className='whitespace-nowrap text-left'>
        <span className='lg:hidden'>{t('perp-price')}</span>
        <span className='hidden lg:inline'>
          {t('perp-price-v0', { v0: quote })}
        </span>
      </span>
      <Select
        value={unit}
        onValueChange={(v) => onUnitChange(v as PerpSizeUnit)}
      >
        <SelectTrigger
          aria-label={t('perp-order-book-size-unit')}
          className='ml-auto h-auto gap-0.5 rounded border-0 bg-transparent px-0 py-0 text-[10px] text-faint hover:text-foreground [&_svg]:size-3'
        >
          {tNodes('perp-size-v0', {
            v0: perpQtyUnitLabel(unit, { base, quote }),
          })}
        </SelectTrigger>
        <SelectContent>
          {units.map((u) => (
            <SelectItem key={u} value={u}>
              {perpQtyUnitLabel(u, { base, quote })}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {/* "总量" (Total) = the size accumulated from the best price to this
          level, in the size column's unit (the same unit); two columns in
          different units side by side would read "0.5 at this level, 12
          accumulated to here" as two different dimensions */}
      <span className='hidden xl:block'>
        {t('perp-total-v0', { v0: perpQtyUnitLabel(unit, { base, quote }) })}
      </span>
    </div>
  );
}

/**
 * Buy/sell pressure bar: the ratio of accumulated size over the top N levels
 * on each side.
 * Per-level rows show "which level is thick" but not "which side is thicker
 * overall", and the latter is what drives intuition about order direction.
 */
function ImbalanceBar({ bid, ask }: { bid: number; ask: number }) {
  const total = bid + ask;
  if (!(total > 0)) return null;
  const bidPct = (bid / total) * 100;
  return (
    <div className='px-2 pt-2 xl:px-3'>
      <div className='mb-1 flex justify-between text-[10px]'>
        <span className='text-up'>
          {tNodes('perp-bid-v0', { v0: truncFixed(bidPct, 1) })}
        </span>
        <span className='text-down'>
          {tNodes('perp-ask-v0', { v0: truncFixed(100 - bidPct, 1) })}
        </span>
      </div>
      <div className='flex h-1 overflow-hidden rounded-full bg-secondary'>
        <span className='bg-up' style={{ width: `${bidPct}%` }} />
        <span className='flex-1 bg-down' />
      </div>
    </div>
  );
}

function OrderBookPanel({
  base,
  quote,
  tick,
  snapshot,
  loading,
  error,
  stale,
  bookFromWs,
  onRetry,
  mobileDepth,
  onPickPrice,
  unit,
  units,
  contractMultiplier,
  onUnitChange,
}: {
  base: string;
  /**
   * Quote currency (the unit name for the USDT tier; the same coin may have
   * perps under both settlement types)
   */
  quote: string;
  /**
   * This contract's tick size (book levels and mid price share one set of
   * decimals)
   */
  tick: string | undefined;
  snapshot: ReturnType<typeof useMarketSnapshot>['data'];
  loading: boolean;
  error: Error | null;
  /**
   * The two mid prices haven't refreshed for a long time (see tickerStale in
   * useMarketSnapshot)
   */
  stale: boolean;
  /**
   * Levels currently come from a fresh WS frame (not the REST snapshot);
   * decides whether to replace the whole block when REST is down
   */
  bookFromWs: boolean;
  /**
   * Retry when market data is unavailable (the page-top summary bar uses the
   * same refetch)
   */
  onRetry: () => void;
  /**
   * Depth actually shown on small screens (follows the left order panel's
   * height, see useAdaptiveDepth)
   */
  mobileDepth: number;
  /**
   * Clicking a level / the mid price fills back into the order panel. Only
   * the mid last price carries `follow`: it isn't "fill this number in" but
   * "hand the price box back to the market" (Issue #490) — a filled-in number
   * goes stale on the next tick, and the user wants it to keep following from
   * then on.
   */
  onPickPrice: (price: string, follow?: boolean) => void;
  /**
   * The size column's unit (shared with the order panel, see the page's
   * sizeUnit)
   */
  unit: PerpSizeUnit;
  units: PerpSizeUnit[];
  /**
   * 1 contract = how much base (the conversion basis for the contracts unit)
   */
  contractMultiplier: number;
  onUnitChange: (unit: PerpSizeUnit) => void;
}) {
  // Criterion and rationale: shouldBlankLiveTable in lib/market-live (tested
  // there, shared with the option chain).
  // The two mid prices have their own tickerStale fade and label (#332),
  // independent of this; neither replaces the other
  if (
    shouldBlankLiveTable({
      failed: error !== null,
      liveFromWs: bookFromWs,
      hasSnapshot: snapshot !== undefined,
    })
  ) {
    return (
      <div className='flex min-h-60 items-center justify-center px-4 text-center lg:min-h-100'>
        <LoadErrorLine
          label={t('perp-market-data-unavailable-right-now')}
          onRetry={onRetry}
        />
      </div>
    );
  }
  if (loading || !snapshot) {
    return (
      <div className='flex min-h-60 items-center justify-center text-muted-foreground text-xs lg:min-h-100'>
        {t('perp-loading-order-book')}
      </div>
    );
  }

  const { orderBook, ticker } = snapshot;
  const asks = orderBook.asks.slice(0, DEPTH);
  const bids = orderBook.bids.slice(0, DEPTH);
  /**
   * Per-level conversion: upstream gives sizes in base units; the USDT unit
   * converts at **that level's own price** (not by multiplying the mid price),
   * contracts convert by contract value, and lots equal coins.
   */
  const sizeOf = ([px, sz]: Level) =>
    fromPerpBaseQty(Number(sz), unit, {
      price: Number(px),
      contractMultiplier,
    });
  const askSizes = asks.map(sizeOf);
  const bidSizes = bids.map(sizeOf);
  // The total is likewise accumulated after conversion: in the USDT unit
  // this column is then the sum of these levels' notional amounts, not
  // "accumulated coin size × one price" — the two disagree when the book
  // spans a wide price range
  const cum = (sizes: number[]) => {
    let acc = 0;
    return sizes.map((v) => (acc += v));
  };
  const askCum = cum(askSizes);
  const bidCum = cum(bidSizes);
  const maxCum = Math.max(askCum.at(-1) ?? 0, bidCum.at(-1) ?? 0);

  const bestAsk = Number(asks[0]?.[0]);
  const bestBid = Number(bids[0]?.[0]);
  const mid = (bestBid + bestAsk) / 2;

  /**
   * The two mid prices are snapped to the tick grid first, **displaying and
   * filling in the same number**.
   *
   * Mark price is computed from weighted indexes and often has finer decimals
   * than the tick (tick 0.1 while mark price is 80351.43); filling it in as is
   * yields an order the exchange is sure to reject (the OKX 51006 family).
   * Snapping only on click doesn't work either: the grid price and the
   * displayed price could differ by a level, and "the price you see isn't the
   * price you press" is exactly the kind of incident this page keeps guarding
   * against. Round down rather than to nearest — the same direction as
   * fmtPrice's truncation (see the definition in lib/truncate); when the tick
   * is a power of 10 the two are the same number anyway.
   */
  const step = Number(tick);
  const dp = decimalsOf(tick);
  const onGrid = (v: number) =>
    step > 0 && Number.isFinite(v) ? floorToStep(v, step, dp) : v;
  const last = onGrid(Number(ticker.last));
  const mark = onGrid(Number(ticker.markPrice ?? ticker.last));
  /**
   * The two mid prices: clicking last price = the order price returns to last
   * price **and keeps following the market** (Issue #451's "click last price
   * to resume following" refers to this cell; #452 once made the entry a hint
   * line under the price box, #490 brought it back). Mark price is still
   * "fill this number in" — it's not the same number as last price, so
   * filling it in is manual pricing, the same path as clicking a level.
   */
  const pick = (v: number, follow = false) => {
    if (!(v > 0)) return;
    onPickPrice(decStr(v, dp || 8), follow);
  };
  // Last price above the mid = the latest trade was an aggressive buy; used
  // to color the mid price
  const lastUp = !Number.isFinite(mid) || last >= mid;
  // The same "fillable" marker as FillablePrice (dotted underline), which the
  // option panel uses
  const fillable =
    'cursor-pointer underline decoration-dotted decoration-faint underline-offset-2 hover:decoration-current';

  // The mid row is centered: the book is a narrow column, last and mark price
  // often wrap onto two lines, and left alignment would look lopsided
  const priceLine = () => (
    <span className='flex flex-wrap items-baseline justify-center gap-x-2 gap-y-0.5 text-center'>
      <button
        type='button'
        onClick={() => pick(last, true)}
        aria-label={t('perp-set-order-price-last-price-keep')}
        className={cn(
          'font-bold font-mono text-sm lg:text-base',
          fillable,
          // When stale, both prices fade to the secondary color together: the
          // levels beside them keep ticking, and unfaded these two numbers
          // would look exactly as usual — nobody would notice they actually
          // stopped over ten seconds ago
          stale ? 'text-muted-foreground' : lastUp ? 'text-up' : 'text-down',
        )}
      >
        {fmtPrice(last, tick)}
      </button>
      <button
        type='button'
        onClick={() => pick(mark)}
        aria-label={t('perp-use-mark-price-order-price')}
        className={cn(
          'font-mono text-[10px] text-muted-foreground lg:text-[11px]',
          fillable,
        )}
      >
        {tNodes('perp-mark-v0', { v0: fmtPrice(mark, tick) })}
      </button>
      {/* Stale isn't "加载失败" (Failed to load) (levels still update, the
          book as a whole isn't down), so it doesn't use LoadErrorLine's
          in-place line + retry: refetching is already done automatically by
          useMarketSnapshot's heartbeat; here we only need people to see
          "these two numbers can't be trusted right now" */}
      {stale ? (
        <span className='w-full text-[10px] text-warning'>
          {t('perp-these-two-prices-not-updating-right')}
        </span>
      ) : null}
    </span>
  );

  const funding = snapshot.fundingRate;
  return (
    <div className='flex flex-col py-2'>
      {/*
        Levels come from WS while the REST path is down: the book stays (it's
        real data), but the failure must still be stated **in place** —
        lib/load-errors.tsx's rule is "there's always an in-place line", and
        only the top summary bar decides by section count whether to show.
        Placed at the top of the column rather than replacing the whole block;
        LoadErrorLine itself is inline-flex + nowrap, so it can't break the
        level rows below.
      */}
      {error ? (
        <div className='px-3 pb-1'>
          <LoadErrorLine
            label={t('perp-market-data-unavailable-right-now')}
            onRetry={onRetry}
          />
        </div>
      ) : null}
      {/* Funding rate and countdown sit on top of the book column only below
          lg: from lg up the top ticker bar already has this item (with the
          countdown too), and showing both would put the same number side by
          side twice. On small screens the ticker bar hides all these stats to
          make room for the book, so the book's copy is their only home there */}
      <div className='lg:hidden'>
        <FundingStat
          rate={Number(funding.rate) * 100}
          nextTs={funding.nextFundingTs}
          intervalHours={funding.intervalHours}
        />
      </div>

      {/*
        Asks on top, bids below, with a last-price axis in the middle — the
        fastest way to read "where are we now", and the form of mainstream
        perps apps. Wide screens used to split bids and asks left/right (back
        when the book took the whole middle column); now the book is a narrow
        column right next to the order panel, and splitting it horizontally
        would leave about a hundred pixels per half, so both breakpoints use
        the vertical layout.
      */}
      <div className='flex flex-col'>
        {/*
          Asks render in reverse (header at the very top, best ask against the
          mid axis): col-reverse puts the header first in the column, and
          levels run from far to near top to bottom, aligned with the axis
        */}
        <div className='flex flex-col-reverse'>
          {asks.map((lv, i) => (
            <DepthRow
              key={`a-${lv[0]}`}
              level={lv}
              size={askSizes[i] ?? 0}
              cum={askCum[i] ?? 0}
              maxCum={maxCum}
              side='ask'
              tick={tick}
              hideOnMobile={i >= mobileDepth}
              onPick={onPickPrice}
            />
          ))}
          <BookHead
            base={base}
            quote={quote}
            unit={unit}
            units={units}
            onUnitChange={onUnitChange}
          />
        </div>

        {/* Mid axis: last price + mark price */}
        <div className='my-1 border-border border-y bg-secondary/40 px-2 py-1.5 lg:py-2 xl:px-3'>
          {priceLine()}
        </div>

        <div>
          {bids.map((lv, i) => (
            <DepthRow
              key={`b-${lv[0]}`}
              level={lv}
              size={bidSizes[i] ?? 0}
              cum={bidCum[i] ?? 0}
              maxCum={maxCum}
              side='bid'
              tick={tick}
              hideOnMobile={i >= mobileDepth}
              onPick={onPickPrice}
            />
          ))}
        </div>
      </div>

      <ImbalanceBar bid={bidCum.at(-1) ?? 0} ask={askCum.at(-1) ?? 0} />
    </div>
  );
}

// ---------- One item on the ticker bar ----------

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: ReactNode;
  tone?: 'up' | 'down';
}) {
  return (
    // An 80px **minimum** rather than a uniform fixed width: a fixed width
    // would have to match the widest cell (funding rate with the hh:mm:ss
    // countdown, 137px), so a 57px cell like "标记价" (Mark price) would
    // trail 80px of blank space, and the row would be all gaps. The minimum
    // only keeps short cells aligned, long cells follow their content;
    // nowrap + shrink-0 ensure they neither wrap nor get squashed (squashing
    // is what actually causes jumping)
    <span className='flex min-w-20 shrink-0 flex-col whitespace-nowrap leading-tight'>
      <span className='text-[10px] text-faint'>{label}</span>
      <span
        className={cn(
          'font-mono text-xs',
          tone === 'up' ? 'text-up' : tone === 'down' ? 'text-down' : '',
        )}
      >
        {value}
      </span>
    </span>
  );
}

/**
 * Stats strip: a horizontally scrolling track only, with arrows at each end
 * depending on "is there more content in that direction".
 *
 * Why not wrap (the original approach): a wrapped line doubles the ticker
 * bar's height, and right below are the chart and order panel — spending the
 * first screen's most valuable few dozen pixels on a second row of stats
 * isn't worth it. Fixed width + horizontal scroll means "what's visible is
 * aligned, what isn't scrolls into view", consistent with exchanges' own
 * ticker bars.
 *
 * The arrows are **buttons**, not decoration: trackpads can scroll
 * horizontally, but mouse users have no horizontal scroll gesture. Mouse
 * users can also grab the strip and drag it (grab cursor while there's more
 * to see, useDragScroll).
 *
 * The arrows sit on a **solid** plate, no fade: with a fade the numbers
 * showed through the transparent half right next to the arrow, and while
 * dragging they slid visibly through that seam. The plate also reaches
 * left over the row's 24px gap to butt against the price block, so the
 * clipped edge of the track is never visible either.
 */
function StatStrip({
  children,
  surface = 'background',
}: {
  children: ReactNode;
  /** What it sits on, for the edge fades: the page, or a card (the chart
   * panel's top row in the auto-hide mode's expanded chart) */
  surface?: 'background' | 'card';
}) {
  // Same criterion as the perps panel's two tables, see useScrollEdges
  const { setEl, edge, page, dragClass } = useScrollEdges({ drag: true });
  const arrow = cn(
    'absolute inset-y-0 flex items-center text-muted-foreground hover:text-foreground',
    surface === 'card' ? 'bg-card' : 'bg-background',
  );
  return (
    <div className='relative hidden min-w-0 flex-1 lg:block'>
      <div
        ref={setEl}
        className={cn(
          'scroll-x-only scrollbar-none flex items-center gap-x-6',
          dragClass,
        )}
      >
        {children}
      </div>
      {/* -left-6 = the parent row's gap-x-6: the plate covers the gap so it
          meets the price block with no seam (see the doc comment) */}
      {edge.left ? (
        <button
          type='button'
          aria-label={t('perp-scroll-stats-left')}
          onClick={() => page(-1)}
          className={cn(arrow, '-left-6 pr-2 pl-6')}
        >
          <ChevronLeft size={16} />
        </button>
      ) : null}
      {edge.right ? (
        <button
          type='button'
          aria-label={t('perp-scroll-stats-right')}
          onClick={() => page(1)}
          className={cn(arrow, 'right-0 pl-2')}
        >
          <ChevronRight size={16} />
        </button>
      ) : null}
    </div>
  );
}

// ---------- Page ----------

export function PerpsPage() {
  const location = useLocation();
  const carry = (location.state ?? undefined) as PerpCarryState | undefined;
  /**
   * `?ex=&symbol=` from the live ⇄ paper links (#1901,
   * lib/perp-url-target.ts): read once on mount, applied, then dropped from
   * the address bar so a later refresh doesn't snap back to it
   */
  const [urlTarget] = useState(() => readPerpUrlTarget(location.search));
  const [selectedSymbol, setSelectedSymbol] = useState(
    urlTarget.symbol ?? carry?.symbol ?? DEFAULT_SYMBOL,
  );
  // The status bar's watchlist strip (#1855) highlights this and switches
  // through this same setter (the one the contract picker gets)
  usePublishPerpSymbol(selectedSymbol, setSelectedSymbol);
  /**
   * Candle chart "expand": on wide screens the chart fills the whole middle
   * area (the order panel and book give way).
   * Not browser fullscreen (which TradingView's built-in button does): that
   * would cover the ticker bar, contract dropdown and order table too, so
   * switching contracts or glancing at positions while viewing the chart
   * would require exiting first.
   *
   * Remembered on this device (#1763, chart-view-state.ts): a refresh keeps
   * the user's own expand. Only their toggles are written — the expansion a
   * split layout makes by itself isn't (the panel says which), so going
   * back to one chart still restores the page as before. Restored only
   * where the chart column exists (wider than the side-by-side layout): a
   * narrow screen has no chart panel to expand, and a flag set there would
   * show up unasked once the window widens
   */
  const [chartExpanded, setChartExpanded] = useState(
    () => !matchesMedia(SIDE_BY_SIDE_QUERY) && readChartExpanded(),
  );
  const toggleChartExpanded = (auto?: boolean) => {
    const next = !chartExpanded;
    setChartExpanded(next);
    if (!auto) writeChartExpanded(next);
  };
  /**
   * The chart panel shows more than one cell (basic chart only; reported by
   * the panel, which owns the layout state)
   */
  const [chartMultiCell, setChartMultiCell] = useState(false);
  const wide = spansWindow({
    expanded: chartExpanded,
    multiCell: chartMultiCell,
  });
  /**
   * Small-screen full-page chart (#609): wide screens have the chart
   * permanently in the left column; small screens open it from the candle
   * button on the ticker bar
   */
  const [chartSheetOpen, setChartSheetOpen] = useState(false);
  /**
   * The orders / positions list floated over the expanded chart by the list
   * button on the chart's drawing toolbar (lib/vela/activity-dock.ts). The
   * flag outlives restoring the chart, so expanding again shows it as left;
   * not remembered across a refresh
   */
  const [activityOpen, setActivityOpen] = useState(false);
  const [chartStage, setChartStage] = useState<HTMLElement | null>(null);
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null);
  const activityShown = activityOpen && chartExpanded && chartStage !== null;
  useEffect(() => {
    if (!chartExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      // An Esc the chart consumed itself (in Vela: canceling a line being
      // drawn / deselecting / closing its popover, #941) no longer also
      // collapses the expanded chart: pressing Esc mid-drawing and having the
      // layout jump back is collateral damage. Vela preventDefaults every Esc
      // on the canvas; those it has nothing to cancel for are let through by
      // the chart component (esc-passthrough)
      if (e.key !== 'Escape') return;
      if (!escRestoresChart(e)) return;
      // One layer per press: the list over the chart first, then the chart
      if (activityShown) {
        setActivityOpen(false);
        return;
      }
      setChartExpanded(false);
      writeChartExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [chartExpanded, activityShown]);
  /**
   * The price filled into the order panel by clicking the book. The
   * incrementing sequence number makes "clicking the same level repeatedly"
   * work too — passing only the price string, a second click on the same
   * price leaves props unchanged and the panel wouldn't react at all
   */
  const [pricePick, setPricePick] = useState<{
    price: string;
    seq: number;
    follow?: boolean;
  }>();
  const pickPrice = (price: string, follow = false) =>
    setPricePick((prev) => ({ price, seq: (prev?.seq ?? 0) + 1, follow }));

  /**
   * Size unit: the order panel's size input and the book's size column
   * **share** one, so the state lives in the page.
   *
   * Split into two states, "size unit + which money basis, if any", rather
   * than storing one six-way value: ordering by cost / by loss (#1972) is an
   * ordering method, and the book has no such unit (those are other people's
   * orders; cost and stops don't apply). In a money mode the book stays on
   * the last chosen size unit, and changing the unit in the book then only
   * changes the book's own display — it won't kick the order panel out of
   * that mode.
   */
  const [sizeUnit, setSizeUnit] = useState<PerpSizeUnit>('base');
  const [moneyMode, setMoneyMode] = useState<'cost' | 'loss' | null>(null);
  const qtyUnit: PerpQtyUnit = moneyMode ?? sizeUnit;
  const changeQtyUnit = (unit: PerpQtyUnit) => {
    if (isPerpMoneyUnit(unit)) {
      setMoneyMode(unit);
      return;
    }
    setMoneyMode(null);
    setSizeUnit(unit);
  };

  /**
   * Two-column height matching: the measured containers of the left column
   * (order panel) and right column (order book)
   */
  const [formEl, setFormEl] = useState<HTMLDivElement | null>(null);
  const [bookEl, setBookEl] = useState<HTMLDivElement | null>(null);
  const sideBySide = useSideBySide();
  /**
   * Desktop or iPad (#1743; the browser too since #1767, not only the
   * installed app), chart expanded: the ticker (contract picker, last price,
   * stats) moves into the chart panel's top row and the top bar steps aside
   * (the clothesline nav still reaches it), so the chart gets nearly the
   * whole window. The venue row goes too (user feedback after #1725: a row
   * holding only the venue picker read as leftover), with its "模拟盘"
   * (Demo) badge — the user didn't want that shown on its own either;
   * switching venue waits until the chart is restored. On the iPad the
   * clothesline opens on a tap of its handle. iPads narrower than lg (every
   * portrait iPad but the 13", the mini in landscape is 1133) have no chart
   * column at all — they use the full-page chart sheet — so `!sideBySide`
   * already keeps them out
   */
  const autoHideTopBar = useTopBarAutoHideMode() !== null;
  const tickerInChart = chartExpanded && autoHideTopBar && !sideBySide;
  useHideTopBarWhile(tickerInChart);
  /**
   * Small screens: change the book's depth to match the order panel (depth
   * is dynamic)
   */
  const { depth: mobileDepth, pad: mobilePad } = useAdaptiveDepth(
    formEl,
    bookEl,
    sideBySide,
  );
  /**
   * Wide screens: depth is fixed, so instead pad the shorter card up to the
   * taller one
   */
  const equal = useEqualHeight(formEl, bookEl, !sideBySide);
  const bookPad = sideBySide ? mobilePad : equal.book;

  const exchange = usePerpExchange();
  const setExchange = usePerpExchangeChoice();
  const navigate = useNavigate();
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot hand-off on mount
  useEffect(() => {
    if (!urlTarget.exchange && !urlTarget.symbol) return;
    if (urlTarget.exchange) setExchange(urlTarget.exchange);
    void navigate(
      {
        pathname: location.pathname,
        search: withoutPerpUrlTarget(location.search),
      },
      { replace: true, state: location.state },
    );
  }, []);
  const simulated = usePerpSimulated(exchange);
  const targetLabel = useTradeTargetLabel();
  /**
   * Exchange + account dropdown (#830): when an exchange has multiple bound
   * accounts they're listed one by one; with a single account it's word for
   * word the same as before
   */
  const accountId = useTradeAccountId(exchange);
  const setTradeAccount = useSetTradeAccount();
  const tradeTargets = useTradeTargetOptions(
    PERP_TRADE_EXCHANGES.map((id) => ({ id, name: exchangeName(id) })),
  );

  /**
   * The list (top N by turnover). The page needs it too: the fallback below
   * for "the contract doesn't exist after switching exchange" picks the one
   * with the highest turnover. **Always an empty search term**: the list
   * with the user's search term in the dropdown is held by PerpSymbolPicker
   * itself (same queryKey, so the two don't duplicate requests).
   */
  const contractsQ = usePerpContracts(exchange, simulated, '');
  const contracts = contractsQ.data;

  const symbol = selectedSymbol;
  const marketQ = useMarketSnapshot(exchange, simulated, symbol);
  // The chart's best bid / ask (lib/vela/bid-ask.ts) come from this same
  // book. Withdrawn while the book can't be trusted: REST failing with no
  // fresh book frame keeps the last snapshot on screen, and the chart
  // would show it as live
  const quoteKey =
    exchange !== undefined && simulated !== undefined
      ? quoteKeyOf(exchange, simulated, symbol)
      : null;
  const quoteBook =
    marketQ.isError && !marketQ.bookFromWs
      ? undefined
      : marketQ.data?.orderBook;
  useEffect(() => {
    publishPerpQuote(quoteKey, quoteBook ? bestQuoteOf(quoteBook) : null);
  }, [quoteKey, quoteBook]);
  useEffect(() => () => publishPerpQuote(null, null), []);
  /**
   * Contract rules: provide both the price decimals (the tick is the single
   * source of truth: BTC's tick is 0.1, so a second decimal is a fake digit;
   * ETH's is 0.01, so cutting to one really loses a digit) and the criterion
   * for "does this exchange have this contract" — it's the only endpoint that
   * can return 404. The ticks for the hundreds of dropdown entries come back
   * with the list endpoint, not through here (/instruments has a row limit,
   * and querying one by one doesn't scale).
   */
  const instQ = usePerpInstrument(exchange, symbol);
  const tick = instQ.data?.tickSize;

  // Data on this page that can fail independently is registered in the page
  // summary table (rules in lib/load-errors.tsx).
  // instQ isn't registered: its failure means contract_not_found, for which a
  // contract was already re-picked automatically above; that's not "加载失败"
  // (Failed to load)
  useReportLoadError('perps-contracts', t('perp-contracts'), contractsQ);
  useReportLoadError('perps-market', t('perp-market-data'), marketQ);
  /**
   * Units available for the book's size column: same criterion as the order
   * panel (contracts only on OKX, lots only for TradFi)
   */
  const contractMultiplier =
    Number(instQ.data?.contractMultiplier) > 0
      ? Number(instQ.data?.contractMultiplier)
      : 0;
  const sizeUnits = availablePerpSizeUnits({
    exchange,
    contractMultiplier,
    tradFi: isTradFiUnderlying({
      assetClass: instQ.data?.assetClass,
      base: parsePerpSymbol(symbol).base,
    }),
  });
  /**
   * After switching exchange, the selected contract may not exist at all on
   * the new one (exchanges list different coins): pick the one with the
   * highest turnover instead of staying on a symbol with no market data and
   * showing "—" across the page.
   *
   * The criterion is /instrument's 404, not "not found in the list": the list
   * returns only the top 20 by default, so a niche contract the user searched
   * and selected isn't in it, and using that as the criterion would kick the
   * user's freshly chosen contract back to BTC on the next poll.
   */
  const contractMissing = instQ.error?.message === 'contract_not_found';
  const fallbackSymbol = contracts?.[0]?.symbol;
  useEffect(() => {
    if (contractMissing && fallbackSymbol) setSelectedSymbol(fallbackSymbol);
  }, [contractMissing, fallbackSymbol]);

  /**
   * A row's contract name was clicked in "当前委托 / 当前仓位" (Current
   * orders / Current positions): switch the whole upper half of the page
   * (ticker bar / candles / book / order panel) to it.
   *
   * **The exchange switches too**: the table below is account-level and
   * cross-exchange; changing only the contract would make the book look for
   * a pair on the current exchange that may not even be listed — the whole
   * page would show "—", and users would just think market data is down.
   *
   * Small screens also scroll back to the top: in that layout "order panel +
   * book" fills the first screen and the order table is far below it; without
   * scrolling, nothing on screen changes after the click and it looks
   * unresponsive. Wide screens don't scroll: the three columns and the table
   * are on screen together, and stealing the user's scroll position would be
   * baffling.
   *
   * Scrolling **doesn't use `behavior: 'smooth'`**: switching contracts is
   * immediately followed by a full round of re-rendering (candles switch data
   * source, book resubscribes, order panel recomputes), and any layout change
   * in between interrupts the smooth scroll animation, leaving the page
   * stopped halfway — measured (375×812): 800ms after the click it had moved
   * only 40px, sometimes not at all. And the whole point of this action is
   * "let the user see right away that it switched".
   */
  const pickInstrument = (next: ExchangeId, nextSymbol: string) => {
    if (next !== exchange) setExchange(next);
    setSelectedSymbol(nextSymbol);
    if (sideBySide) window.scrollTo(0, 0);
  };

  const ticker = marketQ.data?.ticker;
  const funding = marketQ.data?.fundingRate;
  const last = Number(ticker?.last);
  const up = Number(ticker?.change24hPct ?? 0) >= 0;
  const { base, quote } = parsePerpSymbol(symbol);
  /** Change amount = last price − 24h open. If the open is unavailable the
      whole segment is omitted (deriving it from pct would blow upstream's
      two-decimal percentage up into a fake number that looks precise) */
  const open24h = Number(ticker?.open24h);
  const change24h =
    Number.isFinite(last) && open24h > 0 ? last - open24h : undefined;
  /**
   * Turnover: Bitget's ticker provides it directly, OKX doesn't — when
   * missing, approximate with "volume × last price"
   */
  const turnover24h = ticker?.turnover24h
    ? Number(ticker.turnover24h)
    : Number(ticker?.volume24h) * last;
  /**
   * Upstream open interest is always in base units; convert to quote with
   * the mark price (last price if missing)
   */
  const openInterestUsd = ticker?.openInterest
    ? Number(ticker.openInterest) * Number(ticker.markPrice ?? ticker.last)
    : Number.NaN;
  const fundingRatePct = funding ? Number(funding.rate) * 100 : Number.NaN;
  /**
   * From lg up, the funding rate on the ticker bar carries a countdown (the
   * small-screen copy sits on top of the book column, see FundingStat)
   */
  const fundingCountdown = useCountdown(funding?.nextFundingTs);

  /**
   * Contract picker + last price + stats: on the ticker bar, or — desktop /
   * iPad with the chart expanded — in the chart panel's top row
   * (`tickerInChart`)
   */
  const renderTicker = (surface: 'background' | 'card') => (
    <>
      {/* Contract picker (with search + watchlist tab): small screens have
          no left "合约市场" (Contract market) column, so this dropdown is
          the only switching entry, and entries include price and change */}
      <PerpSymbolPicker
        exchange={exchange}
        simulated={simulated}
        symbol={symbol}
        onSelect={setSelectedSymbol}
        searchShortcut
      />
      {/* Last price, with change **amount and percentage** stacked below
          it (the common form of exchange ticker bars): the two numbers say
          the same thing, and splitting them into two side-by-side cells
          would suggest two separate stats; the amount answers "is today's
          loss enough to make back" better than the percentage, so the
          percentage alone isn't enough.
          Small screens are tighter, so the amount gives way: the
          percentage follows last price on one row */}
      <span className='flex items-baseline gap-1.5 md:flex-col md:items-start md:gap-0 md:leading-tight'>
        <span
          className={cn(
            'font-mono font-semibold text-base md:text-lg',
            up ? 'text-up' : 'text-down',
          )}
        >
          {Number.isFinite(last) ? fmtPrice(last, tick) : '—'}
        </span>
        <span
          className={cn(
            'font-mono text-[11px] md:text-xs',
            up ? 'text-up' : 'text-down',
          )}
        >
          <span className='hidden md:inline'>
            {change24h !== undefined
              ? `${change24h >= 0 ? '+' : '-'}${fmtPrice(Math.abs(change24h), tick)} `
              : ''}
          </span>
          {fmtPct(ticker?.change24hPct)}
        </span>
      </span>
      {/* Stats area: shown only from lg up (on small screens this row's
          width is reserved for the contract and exchange dropdowns).
          Eight fixed-width items on one horizontal track; what doesn't fit
          scrolls, see StatStrip */}
      <StatStrip surface={surface}>
        <Stat
          label={t('order-mark-price')}
          value={ticker?.markPrice ? fmtPrice(ticker.markPrice, tick) : '—'}
        />
        <Stat
          label={t('perp-index-price')}
          value={ticker?.indexPrice ? fmtPrice(ticker.indexPrice, tick) : '—'}
        />
        <Stat
          label={t('perp-24h-high')}
          value={ticker?.high24h ? fmtPrice(ticker.high24h, tick) : '—'}
        />
        <Stat
          label={t('perp-24h-low')}
          value={ticker?.low24h ? fmtPrice(ticker.low24h, tick) : '—'}
        />
        <Stat
          label={t('perp-24h-volume-v0', { v0: base })}
          value={fmtCompactSize(ticker?.volume24h)}
        />
        {/* Turnover and open interest are both in quote units: the unit is
            in the label, so the values drop the $ */}
        <Stat
          label={t('perp-24h-turnover-v0', { v0: quote })}
          value={fmtCompactUsd(turnover24h, { symbol: false })}
        />
        <Stat
          label={t('perp-open-interest-v0', { v0: quote })}
          value={fmtCompactUsd(openInterestUsd, { symbol: false })}
        />
        <Stat
          label={t('perp-funding-countdown-v0-h', {
            v0: funding?.intervalHours ?? 8,
          })}
          value={
            <>
              <span className={fundingRatePct >= 0 ? 'text-up' : 'text-down'}>
                {Number.isFinite(fundingRatePct)
                  ? `${fundingRatePct >= 0 ? '+' : '-'}${truncFixed(Math.abs(fundingRatePct), 4)}%`
                  : '—'}
              </span>
              {/* If the countdown can't be read, show just '—': the
                  interval hours are already in the label, and falling back
                  to it here would read as "还剩 8 小时" (8 hours left) */}
              <span className='text-muted-foreground'>
                {' / '}
                {fundingCountdown ?? '—'}
              </span>
            </>
          }
        />
      </StatStrip>
    </>
  );

  return (
    <div>
      {/* Ticker bar: same width as the top bar. Small screens keep only the
          contract, last price and change; other stats give way to the book.
          Not rendered at all in the auto-hide mode's expanded chart: the ticker
          sits in the chart's own row then (tickerInChart) */}
      {tickerInChart ? null : (
        <div className='border-input border-b'>
          {/* This row is tight on small screens: gaps shrink to gap-x-2.5, last
            price and change stack into one column, and the exchange shows only
            its name, all to keep the dropdown on the same row (otherwise it
            gets pushed to a second row) */}
          <div
            className={cn(
              'mx-auto flex flex-wrap items-center gap-x-2.5 gap-y-2 px-4 py-2.5 max-[359px]:gap-x-2 md:gap-x-6 md:px-6 md:py-3',
              pageWidthClass(wide),
            )}
          >
            {renderTicker('background')}
            <span className='ml-auto flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground md:gap-2'>
              {/* Small screens have no left-column candles; this button is the
                chart entry (#609); not shown on wide screens */}
              <button
                type='button'
                onClick={() => setChartSheetOpen(true)}
                aria-label={t('perp-view-chart')}
                className='tap-area p-0.5 text-foreground lg:hidden'
              >
                <CandlestickChart size={18} />
              </button>
              {/* The English UI omits this label: "Trading venue" is long and not
                self-explanatory, and the exchange name in the dropdown already
                says it; the Chinese "下单交易所" is short, so it stays to title
                the dropdown */}
              {currentLang() === 'en' ? null : (
                <span className='hidden md:inline'>
                  {t('perp-trading-venue')}
                </span>
              )}
              {/* Switcher: market data, account, positions and orders all follow
                it. Unbound exchanges are still selectable (market data still
                shows; on an actual order the server returns
                no_exchange_account, guiding the user to bind) */}
              <Select
                value={exchange ? encodeTradeTarget(exchange, accountId) : ''}
                onValueChange={(v) => {
                  const target = decodeTradeTarget(v);
                  if (target.accountId)
                    setTradeAccount(target.exchange, target.accountId);
                  if (target.exchange !== exchange)
                    setExchange(target.exchange);
                }}
              >
                <SelectTrigger
                  aria-label={t('perp-pick-trading-venue')}
                  /* The SelectTrigger base class sets a pointer-coarse:min-h-9
                   (36px) tap-target minimum for touch, making it noticeably
                   taller than the "模拟盘" (Demo) badge (23px) on the same row.
                   Here visuals win: on small screens it shrinks to content
                   height, with no forced tap-target minimum */
                  className='pointer-coarse:min-h-0 gap-1 px-1.5 py-0.75 font-semibold text-[11px] text-foreground md:gap-2 md:px-2.5 md:py-1 md:text-xs'
                >
                  {/* Self-rendered rather than <SelectValue />: small screens
                    show only the exchange name (it won't fit with the account
                    name or masked key), while the dropdown list still has the
                    full item text */}
                  {exchange ? (
                    <>
                      <span className='md:hidden'>
                        {exchangeName(exchange)}
                      </span>
                      <span className='hidden md:inline'>
                        {targetLabel(exchange, exchangeName(exchange))}
                      </span>
                    </>
                  ) : (
                    <SelectValue />
                  )}
                </SelectTrigger>
                <SelectContent align='end'>
                  {tradeTargets.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {simulated ? (
                <span className='rounded-md border border-warning/40 px-1.5 py-0.75 font-semibold text-[10px] text-warning md:px-2'>
                  {t('shell-demo')}
                </span>
              ) : null}
              {/* This host's extra (host-edition.tsx): the live host's
                  paper trading entry; none on the paper host, whose banner
                  links back */}
              {PerpsVenueExtra && (
                <PerpsVenueExtra exchange={exchange} symbol={symbol} />
              )}
            </span>
          </div>
        </div>
      )}

      <div
        ref={setContentEl}
        className={cn(
          // relative: the floated orders / positions list is placed in here
          'relative mx-auto px-4 py-4 md:px-6 md:py-5',
          // Expanded chart: only 8px down to the status bar — the chart is
          // the whole page then, and the regular 20px (plus slack) read as
          // wasted space under it. The heights below assume this pb-2
          chartExpanded && 'lg:pb-2',
          pageWidthClass(wide),
        )}
      >
        {/* Summary bar when multiple sections fail at once (not shown for a
            single failure; just the in-place line) */}
        <PageLoadAlert className='mb-3 md:mb-4' />
        {/*
          Small screens: order panel (left) + book (right) side by side —
          stacked vertically, users would scroll back and forth between the
          book and the inputs, two things meant to be viewed together. Wide
          screens have three columns "candles / order panel / book", with DOM
          order adjusted via order, without rendering two versions.
        */}
        <div
          className={cn(
            'grid grid-cols-[minmax(0,1fr)_minmax(0,38%)] items-start gap-2 lg:items-stretch lg:gap-3 xl:gap-4',
            chartExpanded
              ? 'lg:grid-cols-1'
              : 'lg:grid-cols-[minmax(0,1fr)_320px_212px] xl:grid-cols-[minmax(0,1fr)_324px_264px]',
          )}
        >
          {/*
            Candles: the wide-screen left column (where "合约市场" (Contract
            market) + "盘口" (Order book) used to be). Our own buy/sell
            markers, positions and resting orders are overlaid, see
            PerpChartPanel. Not shown at all on small screens — on phones
            "order panel + book" already fill a screen, and squeezing candles
            in would only push the book, the most important thing right now,
            down.
            Contract switching is handled by the dropdown on the ticker bar
            (the old left-side list was removed).
          */}
          <div
            className={cn(
              'hidden lg:order-1 lg:block',
              // When expanded it sets its own height (the other two columns
              // gave way, so the row height is no longer driven by the order
              // panel): extend to the viewport bottom, leaving room for the
              // ticker bar (6rem with paddings) + top bar
              // (--desktop-topbar-h: 0 while the auto-hide top bar is
              // unpinned, so the chart takes that space too) + the bottom
              // status bar (--statusbar-h, which stays visible when
              // expanded — the chart gives way to it); never below 480px
              // even in short windows
              chartExpanded &&
                (tickerInChart
                  ? // The ticker moved into the chart's own row and the bar
                    // above is gone: only the content paddings are left
                    // (20px top + 8px bottom, see lg:pb-2 above)
                    'lg:h-[max(480px,calc(100dvh_-_1.75rem_-_var(--desktop-topbar-h)_-_var(--statusbar-h)))]'
                  : // ticker bar 68px + 20px top + 8px bottom
                    'lg:h-[max(480px,calc(100dvh_-_6rem_-_var(--desktop-topbar-h)_-_var(--statusbar-h)))]'),
            )}
          >
            {/*
              Not mounted on small screens (it used to be just CSS-hidden): the
              basic chart would still fetch candles every 5 seconds, and with
              TradingView mode chosen phones would needlessly download the
              4.7MB library — for a block nobody can see.
              Small screens view the chart via PerpChartSheet
            */}
            {sideBySide ? null : (
              // The trade playbook's docked column / window (#2084): around
              // the whole chart panel, so one column serves a split layout
              // and both chart modes
              <PlaybookDesktopHost>
                <PerpChartPanel
                  exchange={exchange}
                  simulated={simulated}
                  symbol={symbol}
                  base={parsePerpSymbol(symbol).base}
                  assetClass={instQ.data?.assetClass}
                  tick={tick}
                  expanded={chartExpanded}
                  onToggleExpanded={toggleChartExpanded}
                  onMultiCellChange={setChartMultiCell}
                  // The venue row and its "模拟盘" (Demo) badge are gone in
                  // this mode (see tickerInChart): the chart says it instead
                  // (#1753)
                  demoWatermark={tickerInChart && simulated === true}
                  toolbarLead={
                    tickerInChart ? (
                      <div className='flex min-w-0 flex-1 items-center gap-x-6'>
                        {renderTicker('card')}
                      </div>
                    ) : undefined
                  }
                  // The chart's "在此价买入 / 卖出（限价）" (Buy / Sell at this
                  // price (limit)) (right-click and the price axis ⊕) opens the
                  // limit order popover: it's on the chart, so it stays visible
                  // when expanded, no need to collapse first
                  limitOrders
                  activity={{
                    button: chartExpanded
                      ? {
                          open: activityShown,
                          onToggle: () => setActivityOpen(!activityShown),
                        }
                      : undefined,
                    onStage: setChartStage,
                  }}
                />
              </PlaybookDesktopHost>
            )}
          </div>

          {/* Order book: bids and asks stacked, right next to the order panel
              (right column on small screens / rightmost column on wide
              screens). Its height is set by depth and doesn't stretch with the
              row height (lg:self-start), otherwise a blank area trails at the
              bottom */}
          <div
            ref={setBookEl}
            style={bookPad > 0 ? { paddingBottom: bookPad } : undefined}
            // Hidden on wide screens while the chart is expanded (not
            // unmounted: state like the book's level unit isn't lost)
            className={cn(
              'order-2 overflow-hidden rounded-lg border border-input bg-card lg:order-3 lg:self-start',
              chartExpanded && 'lg:hidden',
            )}
          >
            <OrderBookPanel
              base={parsePerpSymbol(symbol).base}
              quote={parsePerpSymbol(symbol).quote}
              tick={tick}
              snapshot={marketQ.data}
              loading={marketQ.isPending}
              error={marketQ.error}
              stale={marketQ.tickerStale}
              bookFromWs={marketQ.bookFromWs}
              onRetry={() => void marketQ.refetch()}
              mobileDepth={mobileDepth}
              onPickPrice={pickPrice}
              unit={sizeUnit}
              units={sizeUnits}
              contractMultiplier={contractMultiplier}
              onUnitChange={setSizeUnit}
            />
          </div>

          {/* Order (open/close) panel: left column on small screens; middle
              column on wide screens, with the book right next to it */}
          {/* Hidden rather than unmounted on wide screens while the chart is
              expanded: a half-entered price / size mustn't vanish just because
              the user glanced at the big chart */}
          <div
            ref={setFormEl}
            className={cn(
              'order-1 lg:order-2 lg:self-start',
              chartExpanded && 'lg:hidden',
            )}
          >
            <PerpOrderPanel
              exchange={exchange}
              symbol={symbol}
              base={parsePerpSymbol(symbol).base}
              lastPrice={last}
              markPrice={Number(ticker?.markPrice ?? last)}
              // The same data as the book on the right: the panel's "最优价"
              // (best price) takes exactly the levels the user is looking at;
              // fetching separately in two places would inevitably produce
              // "clicked opposing price 1, but a different number was placed"
              book={marketQ.data?.orderBook}
              pricePick={pricePick}
              qtyUnit={qtyUnit}
              onQtyUnitChange={changeQtyUnit}
              padBottom={sideBySide ? 0 : equal.form}
            />
          </div>
        </div>

        {/* Orders / positions / conditional orders: account-level,
            cross-exchange data that doesn't change with the order exchange
            above. Clicking a contract name in it switches the upper half of
            the page to that row's contract (see pickInstrument) — the only
            **upward** link in this section.
            Hidden (not unmounted: the open tab and its scroll stay) while the
            chart is expanded in the auto-hide top-bar mode (#1749): the bar
            above is gone and the chart fills the window, so the page should
            end there — a list one scroll away undoes the point of expanding.
            Browser tabs included since #1767; phones (no chart column) are
            out as before.
            The list button on the expanded chart's drawing toolbar floats
            this same panel over the chart (PerpActivityFloat) */}
        <PerpActivityFloat
          stage={activityShown ? chartStage : null}
          frame={contentEl}
          className={cn('mt-3 lg:mt-4', tickerInChart && 'lg:hidden')}
        >
          <PerpPositionsPanel
            onPickInstrument={pickInstrument}
            initialTab={carry?.panel}
            onCloseFloat={
              activityShown ? () => setActivityOpen(false) : undefined
            }
          />
        </PerpActivityFloat>
      </div>

      {/* A long page: by the time you scroll to the tables at the bottom, the
          top is several screens away (see the component's comment) */}
      <ScrollTopButton />

      {chartSheetOpen ? (
        <PerpChartSheet
          exchange={exchange}
          simulated={simulated}
          symbol={symbol}
          onSymbolChange={setSelectedSymbol}
          tick={tick}
          ticker={ticker}
          turnover24h={turnover24h}
          onClose={() => setChartSheetOpen(false)}
        />
      ) : null}
    </div>
  );
}
