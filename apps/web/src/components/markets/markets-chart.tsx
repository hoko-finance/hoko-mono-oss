import {
  hasDistinctRth,
  isRthDaily,
  rthSpecFor,
  type TradFiSession,
} from '@hoko/market-hours';
import {
  type AssetClass,
  type ExchangeId,
  isCandleInterval,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import type { DataProvider } from '@luxalgo/vela';
import { registerIcon } from '@luxalgo/vela';
import {
  msg,
  registerNativeIndicator,
  registerWidgetAction,
} from '@luxalgo/vela/plugin';
import {
  type CellSeed,
  type ChartCell,
  decodeState,
  encodeState,
  VelaWorkspace,
} from '@luxalgo/vela/workspace';
import { Settings2 } from 'lucide-react';
import {
  Fragment,
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { toast } from 'react-toastify';
import { ActionHint } from '@/components/hint';
import { MarketsAccountSelect } from '@/components/markets/markets-account-select';
import { MarketsActivity } from '@/components/markets/markets-activity';
import { MarketsSymbolStats } from '@/components/markets/markets-symbol-stats';
import { MarketsTradeButton } from '@/components/markets/markets-topbar-controls';
import { MarketsWindowAlerts } from '@/components/markets/markets-window-alerts';
import type { WindowTradeHandle } from '@/components/markets/markets-window-trading';
import { ChartLayoutSelect } from '@/components/perp-chart-layout-select';
import {
  useChartLayersSync,
  useChartPrefsSync,
} from '@/components/perp-chart-settings';
import { TimeframePicker } from '@/components/perp-timeframe-picker';
import {
  type AlertDialogRequest,
  PriceAlertDialog,
} from '@/components/price-alert-dialog';
import { PriceAlertPanelButton } from '@/components/price-alert-panel';
import { TradeSettingsDialog } from '@/components/trade-settings-dialog';
import { useAccountPositionsStream } from '@/hooks/use-account-stream';
import { subscribeCandles } from '@/hooks/use-market-ws';
import { HOST } from '@/host-edition';
import { type MessageKey, t } from '@/i18n';
import { api, queryInit } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { CandlesHttpError } from '@/lib/candle-retry';
import {
  commitChartColorEdit,
  type ThemeColors,
  useChartColors,
} from '@/lib/chart-theme';
import { cellViewKey, marketsScope } from '@/lib/chart-view-state';
import { perpBaseOf } from '@/lib/coin-icon';
import {
  directHistoryConcurrency,
  historyPageRows,
  withDirectHistory,
} from '@/lib/direct-candles';
import { displayTimeZone } from '@/lib/display-time';
import { useExchangeAccounts } from '@/lib/exchange-accounts';
import { exchangeName } from '@/lib/exchanges';
import { candleChannel, restInterval } from '@/lib/market-live';
import { dataLogoUrl } from '@/lib/markets/data-logos';
import {
  classOfDataVenue,
  DATA_VENUES,
  type DataVenue,
  dailyAtSessionOpen,
  dataVenuePollMs,
  dataVenueServes,
  dataVenueSession,
  dataVenueTick,
  isDataVenue,
  MARKET_DATA_MAX_BARS,
} from '@/lib/markets/data-venues';
import {
  type MarketsStateStore,
  memoryMarketsState,
} from '@/lib/markets/state';
import { marketsTicker } from '@/lib/markets/ticker';
import { EXTRA_VENUES } from '@/lib/markets/venues';
import {
  docToSave,
  docWithEnv,
  isDemoSymbol,
  savedSymbolOf,
  symbolWithEnv,
  useMarketsTradeStore,
  type VenueEnv,
  venueEnvOf,
  WATCH_ENV,
  windowTradeKey,
} from '@/lib/markets/window-env';
import { PERP_TRADE_EXCHANGES } from '@/lib/perp-orders';
import { alertEnvOf, alertPriceAt } from '@/lib/price-alerts/chart';
import { fmtPrice } from '@/lib/price-format';
import { baseLogoUrl } from '@/lib/symbol-logo';
import { useTradeAccountStore } from '@/lib/trade-account-store';
import { useDraftRisk, useLossFill } from '@/lib/trade-prefs';
import { tradFiSessionOf } from '@/lib/trading-sessions';
import { findChartStage } from '@/lib/vela/activity-dock';
import { ensureArrowMarker } from '@/lib/vela/arrow-marker';
import { AxisPlusButton } from '@/lib/vela/axis-plus-button';
import {
  applyCandleColorsAll,
  bindVelaCandleColors,
  type VelaCandleColorSync,
} from '@/lib/vela/candle-colors';
import { attachCellControlTips } from '@/lib/vela/cell-control-tips';
import {
  cellControlsOf,
  createCellControlsReveal,
} from '@/lib/vela/cell-controls-touch';
import { ChartBodyMenu } from '@/lib/vela/chart-body-menu-host';
import { type ChartGrid, isChartGrid } from '@/lib/vela/chart-grids';
import {
  bindShortcutPrefs,
  bindTemplateActions,
  installOptionKeyFix,
  registerTvKeys,
  registerUnboundActions,
  VELA_KEY,
  watchStyleMenuRemovals,
} from '@/lib/vela/chart-keys';
import type { LayoutSync } from '@/lib/vela/chart-layout-sync';
import {
  cellModeOf,
  hookCellSession,
  isSessionSymbol,
  type SessionMode,
  sessionSource,
  switchCellMode,
  tickerOfSymbol,
  velaSessionOf,
} from '@/lib/vela/chart-session';
import { ChartSessionMenu } from '@/lib/vela/chart-session-menu';
import { ChartShortcuts } from '@/lib/vela/chart-shortcuts';
import { ensureChartStudies } from '@/lib/vela/chart-studies';
import {
  dropChartTrading,
  registerChartTradingLayers,
  TRADING_NATIVES,
} from '@/lib/vela/chart-trading';
import { ChartVisibility } from '@/lib/vela/chart-visibility';
import { CursorButton } from '@/lib/vela/cursor-menu';
import type { CursorSlot } from '@/lib/vela/cursor-mode';
import { ensureContinuousDashes } from '@/lib/vela/dash-continuity';
import { attachDefaultZoom } from '@/lib/vela/default-zoom';
import { attachDpopTouchTips } from '@/lib/vela/dpop-touch-tips';
import { DrawingContextMenu } from '@/lib/vela/drawing-context-menu';
import {
  favoritesBarCollapsed,
  favoritesBarShown,
  mergeFavoriteOrder,
} from '@/lib/vela/drawing-favorites';
import {
  DrawingFavoritesBar,
  knownDrawingTypes,
} from '@/lib/vela/drawing-favorites-bar';
import { enhanceDrawingSettings } from '@/lib/vela/drawing-settings-size';
import { attachDefaultShowOn } from '@/lib/vela/drawing-show-on';
import {
  DrawingTemplateMenu,
  inVelaOrder,
} from '@/lib/vela/drawing-template-menu';
import {
  DrawingToolbarExtras,
  MagnetSnapRow,
} from '@/lib/vela/drawing-toolbar-extras';
import { markChartEscPassthrough } from '@/lib/vela/esc-passthrough';
import { FvgContextMenu } from '@/lib/vela/fvg-menu';
import {
  HIDE_KEY_ID,
  registerHideKey,
  runLastHide,
} from '@/lib/vela/hide-menu';
import {
  attachHighLowHost,
  HIGH_LOW_TYPE,
  type HighLowHost,
  mountHighLow,
  registerHighLowLayer,
} from '@/lib/vela/high-low';
import {
  deepenDepth,
  HistoryPaging,
  PAGE_RETRY_MS,
} from '@/lib/vela/history-paging';
import { ensureIndicatorCopyAction } from '@/lib/vela/indicator-copy';
import { IndicatorCopyMenu } from '@/lib/vela/indicator-copy-menu';
import { IndicatorDialog } from '@/lib/vela/indicator-dialog';
import {
  onIndicatorOverride,
  retainIndicatorOverride,
} from '@/lib/vela/indicator-override';
import {
  foldIndicatorPicker,
  hiddenLibraryTitles,
} from '@/lib/vela/indicator-picker-fold';
import { stackIndicators } from '@/lib/vela/indicator-stacking';
import { chartLookback } from '@/lib/vela/indicator-warmup';
import { foldIndicatorLegend } from '@/lib/vela/legend-fold';
import { ensureLevelColorAction } from '@/lib/vela/level-color';
import { velaFormatters, velaLocale, velaMessages } from '@/lib/vela/locale';
import {
  ensureMaLineStyles,
  primeMaLineStyles,
} from '@/lib/vela/ma-line-style';
import { attachMarketBadge } from '@/lib/vela/market-badge';
import {
  rememberMaximizedCell,
  rememberMaximizedPane,
} from '@/lib/vela/maximize-memory';
import {
  ensureChartTradeActions,
  isOrderLayerTouch,
  setHlineHandler,
} from '@/lib/vela/order-interaction';
import { truncPriceToTick } from '@/lib/vela/order-lines';
import {
  createPaneControlsReveal,
  paneRendererOf,
} from '@/lib/vela/pane-controls-touch';
import { rememberPaneHeights } from '@/lib/vela/pane-heights';
import {
  createLedgerPaneFollower,
  persistPaneOrder,
} from '@/lib/vela/pane-order';
import { attachPenLongPress } from '@/lib/vela/pen-long-press';
import { attachPenPress } from '@/lib/vela/pen-press';
import { markPendingEdit } from '@/lib/vela/pending-edits';
import {
  ensurePlotGeometryLayer,
  PLOT_GEOMETRY_ATTR,
  plotGeometryIn,
} from '@/lib/vela/plot-geometry';
import {
  bindPositionDefaults,
  positionDefaultProps,
} from '@/lib/vela/position-defaults';
import {
  type PlaceChart,
  placePositionTemplate,
} from '@/lib/vela/position-one-click';
import {
  type PositionOrderKind,
  positionToolOf,
} from '@/lib/vela/position-order';
import { PositionOrderBarMenu } from '@/lib/vela/position-order-menu';
import { ensurePositionRewardRisk } from '@/lib/vela/position-rr';
import {
  ensureAlertMenuAction,
  retainAlertMenuHost,
} from '@/lib/vela/price-alert-chart';
import {
  createHokoVelaProvider,
  DEFAULT_HISTORY_CONCURRENCY,
  type HokoVelaProvider,
  toVelaTimeframe,
  VELA_TIMEFRAMES,
  velaProviderName,
} from '@/lib/vela/provider';
import { attachRthChrome } from '@/lib/vela/rth-chrome';
import { ensureServerClock } from '@/lib/vela/server-clock';
import { sessionLoadDepth } from '@/lib/vela/session-depth';
import {
  attachSessionShading,
  type SessionShadingHandle,
} from '@/lib/vela/session-shading';
import { attachShiftMeasure } from '@/lib/vela/shift-measure';
import { ShortcutsDialog } from '@/lib/vela/shortcuts-dialog';
import {
  applyLayoutSync,
  registerChartLayouts,
  registerMaximizeKey,
  shareFullscreenKey,
  velaLayout,
  velaLayoutId,
} from '@/lib/vela/split-layout';
import {
  attachStatuslineTicker,
  attachStatuslineVenue,
} from '@/lib/vela/statusline-ticker';
import { installStrokeHeal } from '@/lib/vela/stroke-heal';
import { requestSymbolSearch } from '@/lib/vela/symbol-search-request';
import { velaTheme } from '@/lib/vela/theme';
import { followThemeSurface } from '@/lib/vela/theme-surface';
import {
  approxTimeframeMs,
  type ChartTimeframe,
  fromVelaTf,
  loadDepth,
  NATIVE_TIMEFRAMES,
  TIMEFRAME_REJECTION_MESSAGE,
  timeframeSpec,
} from '@/lib/vela/timeframes';
import { attachToolbarExtensions } from '@/lib/vela/toolbar-extensions';
import { mountToolbarSlot, type ToolbarSlot } from '@/lib/vela/toolbar-slot';
import { mountTopbarSlot, mountTopbarSyncSlot } from '@/lib/vela/topbar-slot';
import { attachTouchDblclickGuard } from '@/lib/vela/touch-dblclick-guard';
import { attachTouchEditGuard } from '@/lib/vela/touch-edit-guard';
import { ensureValuesMarksLayer } from '@/lib/vela/values-tooltip';
import { barsToFill, shortOfView } from '@/lib/vela/view-bars';
import {
  bindSymbolWatermark,
  mountWatermarkBrand,
  setDemoWatermark,
} from '@/lib/vela/watermark';
import { installWebglFallback } from '@/lib/vela/webgl-fallback';
import {
  canOpenChartWindow,
  isPopoutWindow,
  openChartWindow,
} from '@/platform';
import { useDisplayTimeZoneChoice } from '@/stores/display-prefs';
import { FRESH_MS } from '@/stores/market';
import {
  resolveDrawingFavorites,
  resolvePerpChartLayers,
  usePerpChartLayers,
  usePerpDrawingFavorites,
  useUiStore,
} from '@/stores/ui';
import type { MarketsLayoutChartProps } from './markets-layouts';
import { MarketsSymbolSearch } from './markets-symbol-search';
import { venueBase } from './venue-picker';

/**
 * The multi-chart 「行情」 (Markets) page's chart: one Vela workspace split
 * into up to six windows, each with its **own** venue, contract and
 * interval (the perps page's split layout keeps every cell on the traded
 * contract, see lib/vela/split-layout.ts). A window on one of our venues
 * with an account picked trades its contract like the perps chart does
 * (#2516, markets-window-trading.tsx); any other window only watches: a
 * horizontal line, a price alert (our venues), the jump to the perps page.
 * No replay and no market popover here.
 *
 * Everything else is the perps chart's own tooling (#2273), so the two
 * charts work alike: our indicators dialog, the shortcuts list (rebinds,
 * TradingView's chords, keys for tools / intervals / templates), drawing
 * templates and favorite tools (the same account-wide sets as the perps
 * page), the drawing's right-click menu, the drawing toolbar's lock / hide
 * / remove (on the active window: each window is its own contract), the
 * folded indicator legend, copying an indicator to the other windows.
 *
 * Built on the same pieces as the perps / options charts: our candle
 * provider over the public `/perps/candles` (live prices; the demo feed on
 * the windows of a venue whose picked account is a demo one, #2518,
 * lib/markets/window-env.ts — the page itself needs no account), the same layout
 * table and menu (#1698), theme, locale, candle colors, studies, the body
 * menu and the alert dialog. Each venue is one registered provider, so a
 * window's symbol is `okx:BTC-USDT-PERP` / `bitget:ETH-USDT-PERP`; more
 * venues come fed by sources of their own (lib/markets/venues.ts).
 *
 * The controls at the front of Vela's top bar (venue, contract, interval,
 * layout) act on the **active** window, the one last clicked; the trade
 * jump sits before undo.
 *
 * Persistence is Vela's own (`persist`: the whole state document — layout,
 * every window's market, drawings, indicators), written through the account
 * store (lib/markets/state.ts) so it follows the account across devices.
 * The user keeps several such documents, the page's named layouts (#2488):
 * one chart shows one of them for its whole life, and the page around it
 * (markets-layouts.tsx) mounts another chart for another layout.
 * The perps chart can't use it (its contract is the page's, and a restore
 * would override it); here the windows' markets are exactly what should
 * come back.
 */

/** localStorage key of Vela's state document (versioned: a shape change bumps it) */
const STORAGE_KEY = 'hoko-markets:v1';

/**
 * Our venues: candles and contracts through our api (the perps chart's
 * provider), the trade jump, price alerts. The perps page's venues
 */
const OWN_VENUES: readonly ExchangeId[] = PERP_TRADE_EXCHANGES;

/**
 * Venues fed by a market-data source of their own (lib/markets/venues.ts:
 * Vela's built-in Binance / Hyperliquid sources)
 */
const EXTRA_BY_ID = new Map(EXTRA_VENUES.map((v) => [v.id, v]));
const EXTRA_IDS: readonly ExchangeId[] = EXTRA_VENUES.map((v) => v.id);

/**
 * Every venue a window can show, ours first, then Vela's, then the
 * market-data classes (#2285: stocks / ETFs / forex / futures / indices
 * through `/market-data` with the user's own key, lib/markets/data-venues.ts)
 */
export const MARKETS_EXCHANGES: readonly MarketsExchange[] = [
  ...OWN_VENUES,
  ...EXTRA_VENUES.map((v) => v.id),
  ...DATA_VENUES,
];
export type MarketsExchange = ExchangeId | DataVenue;

const isMarketsExchange = (v: string): v is MarketsExchange =>
  (MARKETS_EXCHANGES as readonly string[]).includes(v);

/** Candles from our api: trade jump, alerts and tick sizes apply */
export const isOwnVenue = (ex: string): ex is ExchangeId =>
  (OWN_VENUES as readonly string[]).includes(ex);

/** The data classes' names, as the settings card and the search tabs say them */
const DATA_VENUE_LABEL = {
  stock: 'market-data-class-stock',
  etf: 'market-data-class-etf',
  forex: 'market-data-class-forex',
  futures: 'market-data-class-futures',
  index: 'market-data-class-index',
} as const satisfies Record<ReturnType<typeof classOfDataVenue>, MessageKey>;

function VenueStream({ exchange }: { exchange: ExchangeId }) {
  useAccountPositionsStream(true, exchange);
  return null;
}

/** The venues' environments, by the account picked for each */
function useVenueEnvs(): Partial<Record<ExchangeId, VenueEnv>> {
  const { data: accounts } = useExchangeAccounts();
  const picked = useTradeAccountStore((s) => s.byExchange);
  const viewOnly = useMarketsTradeStore((s) => s.viewOnly);
  return useMemo(
    () =>
      Object.fromEntries(
        OWN_VENUES.map((ex) => [
          ex,
          venueEnvOf(ex, accounts, picked[ex], viewOnly[ex] === true),
        ]),
      ),
    [accounts, picked, viewOnly],
  );
}

/** Display names (lib/exchanges lists only the venues users can bind) */
const venueName = (ex: MarketsExchange) =>
  isDataVenue(ex)
    ? t(DATA_VENUE_LABEL[classOfDataVenue(ex)])
    : (EXTRA_BY_ID.get(ex)?.name ?? exchangeName(ex));

/** A window's base coin, whichever venue's spelling (`BTC-USDT-PERP`, `BTCUSDT.P`, `BTC`) */
export function baseOfMarket(m: { exchange: string; symbol: string }): string {
  return isOwnVenue(m.exchange)
    ? (m.symbol.split('-')[0] ?? m.symbol)
    : venueBase(m.symbol);
}

/**
 * The venue's perpetual on `base`: ours `BTC-USDT-PERP`, an extra venue's
 * its own spelling (`BTCUSDT.P`, bare `BTC`)
 */
export function venueSymbolFor(ex: ExchangeId, base: string): string {
  return EXTRA_BY_ID.get(ex)?.symbolFor(base) ?? `${base}-USDT-PERP`;
}

/**
 * The perps page on a window's market (`?ex=&symbol=`, read once on landing,
 * lib/perp-url-target.ts). The page then trades on the account bound there
 * — live or demo — while this page always shows live prices
 */
export function perpsTradeUrl(m: { exchange: string; symbol: string }): string {
  const q = new URLSearchParams({ ex: m.exchange, symbol: m.symbol });
  return `/perps?${q.toString()}`;
}

/** Right-click row id and its icon (lucide `arrow-down-up`, the perps nav icon) */
const TRADE_MENU_ID = 'hoko-markets-trade';
const TRADE_ICON_ID = 'hoko-markets-trade';
const TRADE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 16 4 4 4-4"/><path d="M7 20V4"/><path d="m21 8-4-4-4 4"/><path d="M17 4v16"/></svg>';

/**
 * The charts this page owns → how each opens the perps page. Vela's action
 * registry is global (the perps chart's order rows live there too, each
 * gated to the charts its host registered), so the row is registered once
 * and `when` answers false on any chart not in here
 */
const tradeHosts = new Map<unknown, (m: ActiveMarket) => void>();
let tradeMenuRegistered = false;

/**
 * 「去交易 BTCUSDT」 at the top of a window's right-click menu: one click
 * from any window to the perps page on that window's market, without
 * selecting it first. The label is a getter `when` fills for this click
 * (the same trick as the perps chart's order rows, order-interaction.ts)
 */
function ensureTradeMenuAction(): void {
  if (tradeMenuRegistered) return;
  tradeMenuRegistered = true;
  registerIcon(TRADE_ICON_ID, TRADE_ICON_SVG);
  let text: string | undefined;
  registerWidgetAction({
    id: TRADE_MENU_ID,
    target: 'context:body',
    order: -100,
    icon: TRADE_ICON_ID,
    get label() {
      return text ?? t('markets-trade');
    },
    when: (ctx) => {
      text = undefined;
      if (!tradeHosts.has(ctx.chart)) return false;
      const m = parseMarketsSymbol(
        (ctx.chart as { market?: { symbol?: string } }).market?.symbol,
      );
      // The perps page trades our venues only
      if (!m || !isOwnVenue(m.exchange)) return false;
      text = t('markets-trade-symbol', {
        symbol: marketsTicker(m.exchange, m.symbol),
      });
      return true;
    },
    run: (ctx) => {
      const m = parseMarketsSymbol(
        (ctx.chart as { market?: { symbol?: string } }).market?.symbol,
      );
      if (m) tradeHosts.get(ctx.chart)?.(m);
    },
  });
}

/** Right-click row id and its icon (lucide `external-link`) */
const POPOUT_MENU_ID = 'hoko-markets-popout';
const POPOUT_ICON_ID = 'hoko-markets-popout';
const POPOUT_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';

/** The charts this page owns (the popped-out window row is theirs only) */
const popoutHosts = new Set<unknown>();
let popoutMenuRegistered = false;

/**
 * 「在新窗口打开」 in a window's right-click menu (#2338): the desktop app
 * opens that window's chart — symbol, interval, session — in an app window
 * of its own (another monitor, say). Only in the desktop app's main window;
 * the shell builds the URL and caps how many are open
 */
function ensurePopoutMenuAction(): void {
  if (popoutMenuRegistered) return;
  popoutMenuRegistered = true;
  registerIcon(POPOUT_ICON_ID, POPOUT_ICON_SVG);
  registerWidgetAction({
    id: POPOUT_MENU_ID,
    target: 'context:body',
    order: -95,
    icon: POPOUT_ICON_ID,
    label: t('markets-open-in-window'),
    when: (ctx) =>
      popoutHosts.has(ctx.chart) &&
      canOpenChartWindow() &&
      !isPopoutWindow() &&
      popoutChartOf(ctx.chart) !== null,
    run: (ctx) => {
      const chart = popoutChartOf(ctx.chart);
      if (!chart) return;
      openChartWindow(chart).catch(() =>
        toast.error(t('markets-open-in-window-failed')),
      );
    },
  });
}

/** A window's chart as the desktop shell takes it (Vela's own terms) */
function popoutChartOf(chart: unknown): MarketsPopout | null {
  const m = (
    chart as {
      market?: { symbol?: string; timeframe?: string; session?: string };
    }
  ).market;
  if (!m?.symbol || !m.timeframe) return null;
  return {
    // Which environment it shows is the opening window's own business
    symbol: savedSymbolOf(m.symbol),
    timeframe: m.timeframe,
    ...(m.session ? { session: m.session } : {}),
  };
}

/**
 * A popped-out window's chart (#2338): what `/markets?popout=` carries.
 * Vela's own terms — the provider-qualified symbol, Vela's timeframe and
 * session — so the window opens exactly as the cell it came from
 */
export interface MarketsPopout {
  symbol: string;
  timeframe: string;
  session?: string;
}

/** `?popout=&tf=&session=` → the chart, or null for anything we can't show */
export function parseMarketsPopout(
  search: URLSearchParams,
): MarketsPopout | null {
  const symbol = search.get('popout') ?? '';
  const timeframe = search.get('tf') ?? '';
  const session = search.get('session') ?? '';
  if (!parseMarketsSymbol(symbol) || !fromVelaTf(timeframe).ok) return null;
  return { symbol, timeframe, ...(session ? { session } : {}) };
}

export function marketsPopoutSearch(p: MarketsPopout): string {
  const q = new URLSearchParams({ popout: p.symbol, tf: p.timeframe });
  if (p.session) q.set('session', p.session);
  return `?${q.toString()}`;
}

/**
 * The provider a window's symbol names: a venue's live feed, or its demo one
 * (`okx_demo`) for a demo account's windows (lib/markets/window-env.ts).
 * A data venue's id is its provider name (`md_stock`)
 */
const providerOf = (ex: MarketsExchange, simulated = false) =>
  isDataVenue(ex) ? ex : velaProviderName(ex, simulated && isOwnVenue(ex));

const FALLBACK_SYMBOL = 'BTC-USDT-PERP';
/** First visit: one window on BTC (m1 below); the user splits from there */
const DEFAULT_GRID: ChartGrid = '1';
const DEFAULT_INTERVAL: ChartTimeframe = '5m';
const DEFAULT_TIMEFRAME = toVelaTimeframe(DEFAULT_INTERVAL);
const INITIAL_BARS = 300;
const PAGE_BARS = 300;

/**
 * The first visit's windows (a saved document replaces them). The one-window
 * default shows m1 (BTC); the other five wait in Vela's pool, so splitting
 * into any layout up to six windows opens on distinct contracts
 */
const DEFAULT_CELLS: Record<string, CellSeed> = Object.fromEntries(
  ['BTC', 'ETH', 'SOL', 'DOGE', 'XRP', 'BNB'].map((base, i) => [
    `m${i + 1}`,
    {
      symbol: `${providerOf('okx')}:${base}-USDT-PERP`,
      timeframe: DEFAULT_TIMEFRAME,
    },
  ]),
);

/** The session twin's suffix (chart-session.ts `sessionSource`) */
const SESSION_SUFFIX = sessionSource('');

/**
 * What a window trades, whatever its session: NONE ⇄ ETH / RTH changes the
 * provider, not the contract or its price, and mustn't drop a draft
 */
const contractOf = (symbol: string | undefined) =>
  symbol && `${sourceOf(symbol)}:${tickerOfSymbol(symbol)}`;

/**
 * Whether a window may trade: `shown` (the symbol whose candles are up) is on
 * the contract the window is named after, and that is on the feed of the
 * account's environment. A session switch is the same contract
 */
export const showsWhatItTrades = (
  symbol: string,
  shown: string | undefined,
  simulated: boolean,
): boolean =>
  contractOf(shown) === contractOf(symbol) &&
  isDemoSymbol(symbol) === simulated;

/** A window's provider name without the session twin's suffix (`okx_demo`) */
function sourceOf(symbol: string | undefined): string {
  const name = (symbol ?? '').split(':', 1)[0] ?? '';
  return name.endsWith(SESSION_SUFFIX)
    ? name.slice(0, -SESSION_SUFFIX.length)
    : name;
}

/**
 * `okx:BTC-USDT-PERP` → its exchange and contract; null for anything else.
 * A window in ETH / RTH sits on the venue's session-aware twin
 * (`okx_sess:AAPL-USDT-PERP`, #1950): same exchange, same contract. So is
 * one on a demo account's feed (`okx_demo:…`, `isDemoSymbol` tells)
 */
export function parseMarketsSymbol(
  s: string | undefined,
): { exchange: MarketsExchange; symbol: string } | null {
  const m = /^([A-Za-z0-9_.]+):(.+)$/.exec(savedSymbolOf(s ?? ''));
  if (!m?.[1] || !m[2]) return null;
  const venue = m[1].endsWith(SESSION_SUFFIX)
    ? m[1].slice(0, -SESSION_SUFFIX.length)
    : m[1];
  if (!isMarketsExchange(venue)) return null;
  return { exchange: venue, symbol: m[2] };
}

/** The windows' saved symbols, to fetch their tick sizes before Vela loads them */
export function savedSymbols(raw: string | null): string[] {
  if (!raw) return [];
  return (decodeState(raw)?.charts ?? []).flatMap((c) =>
    c.symbol ? [c.symbol] : [],
  );
}

interface ActiveMarket {
  exchange: MarketsExchange;
  symbol: string;
}

/** What a window needs of a contract before Vela loads it */
interface ContractFacts {
  tick: string;
  /**
   * The underlying's market hours (TradFi perps; BTC / ETH by their US ETFs):
   * the ETH / RTH switch, shading and badge (#1917–#1953). Null = 24 / 7
   */
  session: TradFiSession | null;
}

/**
 * Contract → tick size and market hours, fetched once per exchange ×
 * contract: the price axis' decimals follow the tick (setTick), the session
 * twin's calendar the hours. Vela caches a symbol's info when it first
 * loads, so this must land before `setSymbol`
 */
async function fetchTicks(
  exchange: ExchangeId,
  symbols: readonly string[],
  simulated: boolean,
): Promise<Map<string, ContractFacts>> {
  const out = new Map<string, ContractFacts>();
  if (symbols.length === 0) return out;
  try {
    const res = await api.perps.instruments.$get(
      {
        query: {
          exchange,
          symbols: [...new Set(symbols)].join(','),
          simulated: simulated ? 'true' : 'false',
        },
      },
      queryInit(undefined),
    );
    if (!res.ok) return out;
    for (const row of await res.json()) {
      out.set(row.ref.symbol, {
        tick: row.tickSize,
        session: tradFiSessionOf({
          assetClass: row.assetClass as AssetClass | undefined,
          base: row.base,
        }),
      });
    }
  } catch {
    // Default decimals until the next pick: not worth blocking the chart
  }
  return out;
}

/**
 * A window's interval, with the load depth it needs: a derived interval
 * (`22m`, `3H`) is built from many native bars, so the first load asks for
 * that many (loadDepth; same as the perps chart's switchTimeframe — Vela's
 * own switch would load 300 native-depth bars and come up short)
 */
function switchInterval(
  chart: {
    market: { timeframe?: string };
    setMarket(m: { timeframe?: string; bars?: number }): Promise<unknown>;
  },
  tf: ChartTimeframe,
  /** A window in ETH / RTH: the session's depth (session-depth.ts) */
  depthOf: (spec: NonNullable<ReturnType<typeof timeframeSpec>>) => number = (
    spec,
  ) => loadDepth(spec, INITIAL_BARS),
): void {
  const vtf = toVelaTimeframe(tf);
  if (chart.market.timeframe === vtf) return;
  const spec = timeframeSpec(tf);
  void chart.setMarket({
    timeframe: vtf,
    bars: spec ? depthOf(spec) : INITIAL_BARS,
  });
}

/**
 * The page's own layers, not the user's indicators: the high / low marks
 * (lib/vela/high-low.ts) and the trading windows' (chart-trading.ts)
 */
const MARKETS_INTERNAL: ReadonlySet<string> = new Set([
  HIGH_LOW_TYPE,
  ...TRADING_NATIVES,
]);
/**
 * The high / low layer's host key. Fixed, not per mount: Vela's
 * persistence brings the layer back with the key it was saved under
 */
const HIGH_LOW_KEY = 'markets';
/** Loaded with the first window that trades; watching needs none of it */
const MarketsWindowTrading = lazy(async () => ({
  default: (await import('./markets-window-trading')).MarketsWindowTrading,
}));

const always = () => true;
/** The menu's market-order row: this page has no market popover */
const noPopover = () => false;

function createMarketsProvider(
  exchange: ExchangeId,
  hooks: {
    onInitialError: (symbol: string) => void;
    onBackfillError: () => void;
  },
  /**
   * The registration name: the venue's own (NONE, 24 / 7) or its
   * session-aware twin (`sessionSource`, ETH / RTH — the contract's hours
   * are set on it, #1950)
   */
  name = providerOf(exchange),
  /** The exchange's demo environment (window-env.ts) */
  simulated = false,
): HokoVelaProvider {
  const channelOf = (s: string, iv: string) =>
    isCandleInterval(iv)
      ? candleChannel(exchange, simulated ? 'demo' : 'live', s, iv)
      : undefined;
  return createHokoVelaProvider({
    name,
    displayName: exchangeName(exchange),
    // History pages straight from the exchange, as the perps chart (#2407)
    // Side-by-side history pages (#2411): four at once while they go to
    // the exchange, the provider's api budget otherwise
    historyConcurrency: directHistoryConcurrency(
      { exchange, simulated, priceType: 'last' },
      DEFAULT_HISTORY_CONCURRENCY,
    ),
    historyPageRows: historyPageRows({
      exchange,
      simulated,
      priceType: 'last',
    }),
    fetchCandles: withDirectHistory(
      { exchange, simulated, priceType: 'last' },
      async ({ symbol, interval, limit, before }) => {
        // No directIntervals: only the six shared intervals are fetched, the
        // rest derived (same as the perps chart)
        if (!isCandleInterval(interval))
          throw new Error(`markets candles: unexpected interval ${interval}`);
        const res = await api.perps.candles.$get(
          {
            query: {
              exchange,
              symbol,
              interval,
              limit: String(limit),
              simulated: simulated ? 'true' : 'false',
              ...(before === undefined ? {} : { before: String(before) }),
            },
          },
          queryInit(undefined),
        );
        if (!res.ok) {
          throw new CandlesHttpError((await res.json()).error, res.status);
        }
        return res.json();
      },
    ),
    // RTH daily+ bars, built and stored by the api (#1927), as on the perps
    // chart; only the session twin asks
    fetchRthDaily: async ({ symbol, limit, before }) => {
      const res = await api.perps.candles['rth-daily'].$get(
        {
          query: {
            exchange,
            symbol,
            limit: String(limit),
            simulated: simulated ? 'true' : 'false',
            ...(before === undefined ? {} : { before: String(before) }),
          },
        },
        queryInit(undefined),
      );
      if (!res.ok) {
        throw new CandlesHttpError((await res.json()).error, res.status);
      }
      return res.json();
    },
    // Same cadence as the perps chart: slow while the candle push is fresh,
    // every 5s without it, slower in a hidden tab
    pollMs: (s, iv) =>
      restInterval([channelOf(s, iv)], FRESH_MS.candle, 5_000)(),
    subscribeLive: (s, iv, onCandle) => {
      const ch = channelOf(s, iv);
      return ch ? subscribeCandles(ch, onCandle) : () => {};
    },
    onError: (_e, { symbol, initial }) => {
      if (initial) hooks.onInitialError(symbol);
      else hooks.onBackfillError();
    },
    symbolIcon: (ticker) => baseLogoUrl(perpBaseOf(ticker)),
  });
}

/**
 * A market-data class's provider (#2285): bars through `/market-data/bars`
 * by class — the api picks the vendor and uses the user's key — on the
 * shared provider's paging and polling. Vendors give no tick size, so the
 * class's default is set as Vela first asks about a ticker (getSymbolInfo
 * answers nothing without one). No live push: polled, slowly (the data is
 * 15 minutes or a day behind anyway)
 */
function createDataVenueProvider(
  venue: DataVenue,
  hooks: {
    onInitialError: (symbol: string, keyNeeded: boolean) => void;
    onBackfillError: () => void;
  },
  /**
   * The session twin (#2298): registered as `sessionSource(venue)`, the
   * class's hours set on every ticker (ETH / RTH). Absent = the venue's own
   * provider: 24 / 7, NONE
   */
  hours?: TradFiSession,
): HokoVelaProvider {
  const cls = classOfDataVenue(venue);
  const fetchBars = async ({
    symbol,
    interval,
    limit,
    before,
  }: {
    symbol: string;
    interval: string;
    limit: number;
    before?: number;
  }) => {
    if (!isCandleInterval(interval))
      throw new Error(`markets candles: unexpected interval ${interval}`);
    const res = await api['market-data'].bars.$get(
      {
        query: {
          class: cls,
          ticker: symbol,
          interval,
          limit: String(limit),
          ...(before === undefined ? {} : { before: String(before) }),
        },
      },
      queryInit(undefined),
    );
    if (!res.ok) {
      throw new CandlesHttpError((await res.json()).error, res.status);
    }
    return res.json();
  };
  const provider = createHokoVelaProvider({
    name: hours ? sessionSource(venue) : venue,
    displayName: t(DATA_VENUE_LABEL[cls]),
    fetchCandles: fetchBars,
    // RTH days at 1D and above (#2298): the vendor's own daily bar, which is
    // already the RTH day with the official close (TradingView's too), moved
    // onto the session's open — no api route, no 15m paging. Only the twin
    // asks (the provider calls it for RTH, and for ETH at 1D+, as on perps)
    ...(hours
      ? {
          fetchRthDaily: async ({
            symbol,
            limit,
            before,
          }: {
            symbol: string;
            limit: number;
            before?: number;
          }) => {
            const ask = Math.min(limit, MARKET_DATA_MAX_BARS);
            const rows = await fetchBars({
              symbol,
              interval: '1D',
              limit: ask,
              ...(before === undefined ? {} : { before }),
            });
            const now = Date.now();
            return {
              // A session that hasn't opened has no bar yet (the vendor's
              // row for today can carry pre-market trades only)
              bars: dailyAtSessionOpen(rows, hours).filter((b) => b.ts <= now),
              backfilling: false,
              // A short page is the vendor's start (2016 / two years back)
              genesis: rows.length < ask,
            };
          },
        }
      : {}),
    pollMs: () => dataVenuePollMs(venue),
    onError: (e, { symbol, initial }) => {
      // 409 no_source / 422 credentials_invalid · plan_not_entitled: a key
      // to add or fix in settings, not a network blip
      const keyNeeded =
        e instanceof CandlesHttpError && (e.status === 409 || e.status === 422);
      if (initial) hooks.onInitialError(symbol, keyNeeded);
      else hooks.onBackfillError();
    },
    symbolIcon: (ticker) => dataLogoUrl(cls, ticker),
  });
  /**
   * Every ticker of the class shares the hours: set as Vela (or the page,
   * through `sessionOf`) first meets it, before its info and bars are read —
   * the provider looks a ticker's hours up in its own map
   */
  const sessionOf = provider.sessionOf.bind(provider);
  const known = (ticker: string) => {
    provider.setTick(ticker, dataVenueTick(venue, ticker));
    if (hours && sessionOf(ticker) === null) provider.setSession(ticker, hours);
  };
  const info = provider.getSymbolInfo?.bind(provider);
  provider.getSymbolInfo = async (ticker) => {
    known(ticker);
    const out = await info?.(ticker);
    return out ? { ...out, type: cls } : out;
  };
  if (hours) {
    const bars = provider.getBars.bind(provider);
    provider.getBars = (ticker, tf, range) => {
      known(ticker);
      return bars(ticker, tf, range);
    };
    const calendar = provider.getCalendar?.bind(provider);
    if (calendar)
      provider.getCalendar = (ticker, range) => {
        known(ticker);
        return calendar(ticker, range);
      };
    // The page asks a window's hours (badge, switch) before Vela may have
    // loaded the ticker on this twin — a NONE window never does
    provider.sessionOf = (ticker) => {
      known(ticker);
      return sessionOf(ticker);
    };
  }
  return provider;
}

/** Either one of the account's layouts, or a popped-out window's chart */
export type MarketsChartProps =
  | (MarketsLayoutChartProps & { popout?: undefined })
  | {
      /**
       * A popped-out window's chart (#2338): one window on it, with the
       * workspace kept in this page's memory instead of the account's
       * 「行情」 document — two windows saving one document would overwrite
       * each other's layout. Read once, at build
       */
      popout: MarketsPopout;
      layout?: undefined;
      menu?: ReactNode;
      /**
       * Set while the chart is up: the workspace's document as it is now,
       * what 「另存为布局」 saves (markets-popout.tsx)
       */
      docRef?: RefObject<(() => string) | null>;
    };

export function MarketsChart(props: MarketsChartProps) {
  const { popout, layout, menu } = props;
  const docRef = props.popout ? props.docRef : undefined;
  const colors = useChartColors();
  const navigate = useNavigate();
  const popoutRef = useRef(popout);
  /** Read once, at build: another layout is another chart (markets-layouts.tsx) */
  const layoutRef = useRef(layout);
  /** Where this device keeps the layout's view state (folds, heights…) */
  const viewScope = marketsScope(layout?.id ?? null);
  /** Every window's high / low marks (lib/vela/high-low.ts) */
  const highLowRef = useRef<HighLowHost | null>(null);
  const highLowOn = useUiStore((s) => s.perpChartLayers.highLow);
  /**
   * A popped-out window keeps `?popout=` on what its window shows, so the
   * desktop shell reopens it on that chart next launch (it reads the URL)
   */
  const syncPopoutUrl = useRef((p: MarketsPopout) => {
    const next = marketsPopoutSearch(p);
    if (window.location.search !== next) {
      void navigate({ search: next }, { replace: true });
    }
  });
  /** Each venue's account, and so its feed (lib/markets/window-env.ts) */
  const envs = useVenueEnvs();
  const envsRef = useRef(envs);
  envsRef.current = envs;
  /** Read live: the build and the windows' callbacks outlive a render */
  const envOf = (ex: string) =>
    (isOwnVenue(ex) ? envsRef.current[ex] : undefined) ?? WATCH_ENV;
  const goTrade = (m: ActiveMarket) => void navigate(perpsTradeUrl(m));
  const goTradeRef = useRef(goTrade);
  goTradeRef.current = goTrade;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<VelaWorkspace | null>(null);
  /** By provider name (`providerOf`): each of our venues' live and demo feed */
  const providersRef = useRef<Map<string, HokoVelaProvider>>(new Map());
  /** Their session-aware twins (ETH / RTH windows, #1950), same keys */
  const sessionProvidersRef = useRef<Map<string, HokoVelaProvider>>(new Map());
  /** Each window's session shading (#1917), refreshed as hours land */
  const shadingRef = useRef<Map<string, SessionShadingHandle>>(new Map());
  /**
   * Re-render the per-window ETH / RTH buttons: a window switched, changed
   * market, or a contract's hours arrived
   */
  const [, bumpSession] = useReducer((n: number) => n + 1, 0);
  /** Each window's host getter for its session button (stable per id) */
  const cellHosts = useRef(new Map<string, () => HTMLElement | null>());
  const cellHostOf = (id: string) => {
    let get = cellHosts.current.get(id);
    if (!get) {
      get = () => wsRef.current?.cell(id)?.host ?? null;
      cellHosts.current.set(id, get);
    }
    return get;
  };
  /** The extra venues' sources (EXTRA_VENUES), for their contract lists */
  const velaProvidersRef = useRef<Map<ExchangeId, DataProvider>>(new Map());
  /** Registered tick sizes, per provider name × contract */
  const tickedRef = useRef<Map<string, Map<string, string>>>(new Map());
  /** A window's tick size, by its Vela symbol */
  const tickOfSymbol = (sym: string | undefined) =>
    tickedRef.current.get(sourceOf(sym))?.get(tickerOfSymbol(sym));
  /** Each window's drawings / indicators, by its chart (the right-click menu) */
  const visibilitiesRef = useRef<Map<unknown, ChartVisibility>>(new Map());
  const [wsState, setWsState] = useState<VelaWorkspace | null>(null);
  const [alertRequest, setAlertRequest] = useState<{
    request: AlertDialogRequest;
    tick: string | undefined;
    timeframe: string | undefined;
  } | null>(null);
  const colorSyncsRef = useRef<Map<string, VelaCandleColorSync>>(new Map());
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  /** The top bar's right group, before undo (the trade jump) */
  const [endSlot, setEndSlot] = useState<HTMLElement | null>(null);
  const [active, setActive] = useState<ActiveMarket>({
    exchange: 'okx',
    symbol: FALLBACK_SYMBOL,
  });
  const [grid, setGrid] = useState<ChartGrid>(DEFAULT_GRID);
  /** The active window's interval (the picker's value) */
  const [interval, setInterval_] = useState<ChartTimeframe>(DEFAULT_INTERVAL);
  const [sync, setSync] = useState<LayoutSync>({
    crosshair: true,
    dateRange: false,
  });
  const latestColors = useRef<ThemeColors>(colors);
  latestColors.current = colors;
  /**
   * The active window's id: the drawing toolbar's lock / hide / remove and
   * the favorite tools act on it (each window is its own contract, so they
   * don't reach the others as the perps chart's linked cells do)
   */
  const [activeId, setActiveId] = useState<string | null>(null);
  /**
   * The symbol whose candles each window is showing: Vela names the new one
   * as soon as a switch is asked for, before its candles are in. A
   * window trades the contract it shows (`tradeOf`), so in between it trades
   * nothing — a price picked off BTC's axis must not go out on ETH
   */
  const [shown, setShown] = useState<Readonly<Record<string, string>>>({});
  /** The windows that trade now, by chart (markets-window-trading.tsx) */
  const tradesRef = useRef(new Map<unknown, WindowTradeHandle>());
  const setTradeHandle = useCallback(
    (chart: unknown, handle: WindowTradeHandle | null) => {
      if (handle) tradesRef.current.set(chart, handle);
      else tradesRef.current.delete(chart);
    },
    [],
  );
  /** For the drawings' menus: with no chart, whether any window trades */
  const positionEntry = useCallback(
    (chart?: unknown) =>
      chart === undefined
        ? [...tradesRef.current.values()].find((h) => h.positionOrder)
            ?.positionOrder
        : tradesRef.current.get(chart)?.positionOrder,
    [],
  );
  const positionRefPrice = useCallback(
    (chart: unknown) => tradesRef.current.get(chart)?.refPrice(),
    [],
  );
  const positionMenu = useMemo(() => {
    const symbolOf = (chart: unknown) =>
      (chart as ChartCell['chart']).market.symbol;
    const openedOn = new WeakMap<object, string | undefined>();
    const toolOf = (chart: unknown, id: string) =>
      positionToolOf(
        (chart as ChartCell['chart']).drawings.all().find((d) => d.id === id),
      );
    return {
      items: (chart: unknown, id: string) => {
        const h = tradesRef.current.get(chart);
        const tool = toolOf(chart, id);
        openedOn.set(chart as object, symbolOf(chart));
        return tool ? h?.positionOrder?.items(tool, h.refPrice()) : undefined;
      },
      pick: (chart: unknown, id: string, kind: PositionOrderKind) => {
        const h = tradesRef.current.get(chart);
        const tool = toolOf(chart, id);
        // The window moved to another contract under the open menu
        if (openedOn.get(chart as object) !== symbolOf(chart)) return;
        if (tool) h?.positionOrder?.pick(tool, kind, false, h.refPrice());
      },
    };
  }, []);
  /** Every window Vela has built (one template menu per window's chart) */
  const [cellIds, setCellIds] = useState<readonly string[]>([]);
  /** The drawing toolbar's host group (lock / hide / remove, toolbar-slot.ts) */
  const [toolbarSlot, setToolbarSlot] = useState<ToolbarSlot | null>(null);
  /** The magnet flyout's "Snap to indicators" row (toolbar-extensions.ts) */
  const [magnetRow, setMagnetRow] = useState<HTMLElement | null>(null);
  /** The toolbar's cursor cell (cursor-mode.ts, toolbar-extensions.ts) */
  const [cursorSlot, setCursorSlot] = useState<CursorSlot | null>(null);
  /** Our indicators dialog, open on this window (indicator-override.ts) */
  const [indicatorCell, setIndicatorCell] = useState<ChartCell | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** The hide chord as the shortcuts list shows it, for the eye's tooltip */
  const [hideShortcut, setHideShortcut] = useState<string | undefined>();
  // The account's drawing templates and favorite tools: the same sets as
  // the perps chart's (`prefs:v1`), so a template saved there is here too
  const drawingFavorites = usePerpDrawingFavorites();
  const drawingTemplates = useUiStore((s) => s.perpDrawingTemplates);
  const indicatorPresets = useUiStore((s) => s.perpIndicatorPresets);
  const favoritesBarPos = useUiStore((s) => s.perpDrawingFavoritesBarPos);
  const setFavoritesBarPos = useUiStore((s) => s.setPerpDrawingFavoritesBarPos);
  const favoritesBarOn = useUiStore((s) =>
    favoritesBarShown(s.perpDrawingFavoritesBarShown),
  );
  const favoritesBarFolded = useUiStore((s) =>
    favoritesBarCollapsed(s.perpDrawingFavoritesBarCollapsed),
  );
  const setFavoritesBarFolded = useUiStore(
    (s) => s.setPerpDrawingFavoritesBarCollapsed,
  );
  // These settings follow the account (prefs:v1 / layers:v1): this page
  // edits the same stores as the perps chart (templates, favorites,
  // shortcut keys, the watermark), so it syncs them the same way — else an
  // edit here would sit in this browser until the perps page, whose entry
  // pull could then replace it
  useChartPrefsSync();
  useChartLayersSync();
  /** The chart watermark's "contract · interval" (the settings' switch) */
  const symbolWatermark = usePerpChartLayers().symbolWatermark;
  const symbolWatermarkRef = useRef(new Map<string, (on: boolean) => void>());
  /**
   * The shortcuts list's bridge: `?` and ⌨ open the settings dialog on its
   * 快捷键 (Shortcuts) tab, as on the perps chart (#1820)
   */
  const shortcuts = useRef(new ChartShortcuts()).current;
  /**
   * The orders / positions list over the charts (markets-activity.tsx), by
   * the list button at the foot of the drawing toolbar. Not while Vela's
   * full screen is on: that covers the page, the list with it
   */
  const [activityOpen, setActivityOpen] = useState(false);
  const closeActivity = useCallback(() => setActivityOpen(false), []);
  const [fullscreen, setFullscreen] = useState(false);
  /** The settings dialog, and from where (the gear, or `?`) */
  const [settingsOpen, setSettingsOpen] = useState<'gear' | 'shortcuts' | null>(
    null,
  );
  useEffect(
    () => shortcuts.setOpener(() => setSettingsOpen('shortcuts')),
    [shortcuts],
  );
  /** The perps drawer's "indicators above the candles", read here too */
  const indicatorsAbove = useUiStore(
    (s) => s.perpIndicatorsAboveCandles === true,
  );
  /**
   * What a new long / short position drawing starts from (#2076): the trade
   * settings' balance and risk %. The binding refreshes the windows' tool
   * default when they change
   */
  const lossFill = useLossFill();
  const draftRisk = useDraftRisk();
  const positionDefaults = positionDefaultProps(
    lossFill,
    draftRisk.lossAmount,
    undefined,
  );
  const positionDefaultsRef = useRef(positionDefaults);
  positionDefaultsRef.current = positionDefaults;
  const positionBindRef = useRef<ReturnType<
    typeof bindPositionDefaults
  > | null>(null);
  const posBalance = positionDefaults?.accountBalance;
  const posRisk = positionDefaults?.riskPercent;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the two numbers are the change signal; the binding reads the ref
  useEffect(() => {
    positionBindRef.current?.refresh();
  }, [posBalance, posRisk]);
  /** A window's price alert at a price (the build's; the ⊕ calls it) */
  const openAlertRef = useRef<(raw: number, chart: unknown) => void>(() => {});
  /** The interval change of the render in force, for the interval keys */
  const changeIntervalRef = useRef<(tf: ChartTimeframe) => void>(() => {});

  /** Registers tick sizes on the exchange's provider (once per contract) */
  const ensureTicks = async (
    exchange: MarketsExchange,
    symbols: readonly string[],
    simulated = envOf(exchange).simulated,
  ) => {
    // Vela's sources answer their own symbol info (tick size included)
    if (!isOwnVenue(exchange)) return new Map<string, string>();
    const source = providerOf(exchange, simulated);
    let known = tickedRef.current.get(source);
    if (!known) {
      known = new Map();
      tickedRef.current.set(source, known);
    }
    const missing = symbols.filter((s) => !known.has(s));
    const facts = await fetchTicks(exchange, missing, simulated);
    const provider = providersRef.current.get(source);
    const twin = sessionProvidersRef.current.get(source);
    const ticks = new Map<string, string>();
    for (const [s, f] of facts) {
      provider?.setTick(s, f.tick);
      twin?.setTick(s, f.tick);
      twin?.setSession(s, f.session);
      known.set(s, f.tick);
      ticks.set(s, f.tick);
    }
    if (facts.size > 0) {
      // The bands and buttons follow the registered hours
      for (const h of shadingRef.current.values()) h.refresh();
      bumpSession();
      // The high / low prices are written to the tick
      highLowRef.current?.repaint();
    }
    return ticks;
  };

  /** The session twin of a window's venue (ours only), by its Vela symbol */
  const twinOfSymbol = (sym: string | undefined) =>
    sessionProvidersRef.current.get(sourceOf(sym));
  /**
   * A window's underlying's hours whatever its mode (NONE included, #1953):
   * the badge, the price axis' phase and whether ETH / RTH is offered
   */
  const clockOfSymbol = (sym: string): TradFiSession | null =>
    twinOfSymbol(sym)?.sessionOf(tickerOfSymbol(sym)) ?? null;
  /** The hours a window shows: none in NONE (the venue's own provider) */
  const specOfSymbol = (sym: string): TradFiSession | null =>
    isSessionSymbol(sym) ? clockOfSymbol(sym) : null;
  /** The load depth of an interval on a window, by its mode (session-depth.ts) */
  const depthOfChart =
    (
      c: Parameters<typeof barsToFill>[0] & {
        market: { symbol?: string; session?: string };
      },
    ) =>
    (spec: NonNullable<ReturnType<typeof timeframeSpec>>) => {
      const mode = cellModeOf({ chart: c } as Parameters<typeof cellModeOf>[0]);
      return sessionLoadDepth(
        spec,
        mode === 'none' ? null : specOfSymbol(c.market.symbol ?? ''),
        velaSessionOf(mode),
        INITIAL_BARS,
        barsToFill(c),
      );
    };

  /** The account: the saved workspace is per account (lib/markets/state.ts) */
  const scope = useAuth().did ?? 'local';

  // —— Build (once per account and layout) ——
  // biome-ignore lint/correctness/useExhaustiveDependencies: built once; later changes go through the effects below
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    let ws: VelaWorkspace | null = null;
    let disposed = false;
    let disposeState: (() => void) | null = null;
    /** One notice per page view: a rejected save stays rejected */
    let toldRejected = false;
    /**
     * A rejection that came before the workspace existed (the first push
     * goes 1.5s after opening, possibly before the tick sizes are back and
     * Vela is built): told once the toast surface is there
     */
    let rejectedEarly = false;
    const offs: (() => void)[] = [];
    /**
     * When history paging last failed: Vela treats a failed getBars as
     * "reached the start", HistoryPaging tells the two apart by this time
     */
    let backfillFailedAt = 0;
    /** Fingers: a tap in a window shows its view controls (#1704) */
    let cellReveal: ReturnType<typeof createCellControlsReveal> | undefined;
    let paneReveal: ReturnType<typeof createPaneControlsReveal> | undefined;
    /**
     * Saves the windows' sub-pane order: a pane move doesn't mark Vela's
     * document dirty (pane-order.ts' persistPaneOrder); set once the
     * workspace is built
     */
    let paneOrderChanged = () => {};
    /** Where the crosshair is, per window: the add-alert key's price */
    let crosshair: { chart: unknown; price: number } | undefined;

    // The extra venues' own sources (the venues seam)
    const velaProviders = new Map<ExchangeId, DataProvider>(
      EXTRA_VENUES.map((v) => [v.id, v.create()]),
    );
    velaProvidersRef.current = velaProviders;
    const providerHooks = {
      onInitialError: (symbol: string) =>
        ws?.toast(t('markets-load-failed', { symbol }), 'info'),
      onBackfillError: () => {
        backfillFailedAt = Date.now();
      },
    };
    const dataVenueHooks = {
      onInitialError: (symbol: string, keyNeeded: boolean) =>
        ws?.toast(
          t(keyNeeded ? 'markets-data-key-needed' : 'markets-load-failed', {
            symbol,
          }),
          'info',
        ),
      onBackfillError: providerHooks.onBackfillError,
    };
    const dataProviders = new Map(
      DATA_VENUES.map((v) => [v, createDataVenueProvider(v, dataVenueHooks)]),
    );
    // Stocks / ETFs: the class's session twin (#2298), on NYSE's hours
    for (const v of DATA_VENUES) {
      const hours = dataVenueSession(v);
      if (!hours) continue;
      sessionProvidersRef.current.set(
        v,
        createDataVenueProvider(v, dataVenueHooks, hours),
      );
    }
    for (const ex of OWN_VENUES) {
      // The demo feed too, registered but idle until a window is on it
      // (window-env.ts)
      for (const simulated of [false, true]) {
        const name = providerOf(ex, simulated);
        providersRef.current.set(
          name,
          createMarketsProvider(ex, providerHooks, name, simulated),
        );
        sessionProvidersRef.current.set(
          name,
          createMarketsProvider(
            ex,
            providerHooks,
            sessionSource(name),
            simulated,
          ),
        );
      }
    }

    const readActive = () => {
      if (!ws) return;
      setActiveId(ws.active.id);
      if (popoutRef.current) {
        const p = popoutChartOf(ws.active.chart);
        if (p) syncPopoutUrl.current(p);
      }
      const parsed = parseMarketsSymbol(ws.active.symbol);
      if (parsed) {
        setActive((cur) =>
          cur.exchange === parsed.exchange && cur.symbol === parsed.symbol
            ? cur
            : parsed,
        );
      }
      const tf = fromVelaTf(ws.active.chart.market.timeframe ?? '');
      if (tf.ok) setInterval_(tf.spec.tf);
    };

    /** Each window's last interval we can serve (the revert target above) */
    const goodTf = new Map<string, ChartTimeframe>();

    /** A window's market and tick size, by its chart (menus get the chart) */
    const marketOfChart = (chart: unknown) =>
      parseMarketsSymbol(
        (chart as { market?: { symbol?: string } }).market?.symbol,
      );
    const tickOfChart = (chart: unknown) =>
      tickOfSymbol((chart as { market?: { symbol?: string } }).market?.symbol);

    /** What Vela's Esc would cancel, per window (as on the perps chart) */
    const escState = new Map<string, { selected: number; drafting: boolean }>();
    /** Per-window wiring, undone when Vela destroys the window */
    const cellOffs = new Map<string, (() => void)[]>();
    const attachCell = (cell: ChartCell) => {
      const c = cell.chart;
      const own: (() => void)[] = [];
      const esc = { selected: 0, drafting: false };
      escState.set(cell.id, esc);
      own.push(
        c.on('drawing:selected', ({ ids }) => {
          esc.selected = ids.length;
        }),
        c.on('drawing:draft', ({ doc }) => {
          esc.drafting = doc !== null;
        }),
        () => escState.delete(cell.id),
      );
      // The right-click 「去交易」 row (ensureTradeMenuAction)
      tradeHosts.set(c, (m) => goTradeRef.current(m));
      own.push(() => tradeHosts.delete(c));
      // The right-click 「在新窗口打开」 row (ensurePopoutMenuAction)
      popoutHosts.add(c);
      own.push(() => popoutHosts.delete(c));
      // The visible range's high / low (lib/vela/high-low.ts); a window
      // Vela restored already has it
      void c.ready().then(() => {
        if (wsRef.current?.cell(cell.id)?.chart === c) {
          mountHighLow(c, HIGH_LOW_KEY);
        }
      });
      // "Draw a horizontal line at X" (the perps chart's row,
      // order-interaction.ts): a plain user drawing on this window, at the
      // tick-truncated price the row shows
      setHlineHandler(c, {
        tick: () => tickOfChart(c),
        draw: (raw, at) => {
          const price = Number(truncPriceToTick(raw, tickOfChart(c)) ?? raw);
          const time = at ?? c.getVisibleRange()?.to;
          if (time === undefined || !(price > 0)) return;
          c.drawings.add('hline', { anchors: [{ time, price }] });
        },
      });
      own.push(() => setHlineHandler(c, null));
      // This window's drawings / indicators for the right-click rows: each
      // window is its own contract, so removing or hiding acts on it alone
      // (the perps chart's are one linked set across cells)
      const vis = new ChartVisibility();
      own.push(
        vis.attach(
          () => [cell],
          MARKETS_INTERNAL,
          (onChange) => {
            const subs = [
              ws?.on('state:changed', onChange),
              c.on('market:changed', onChange),
            ];
            return () => {
              for (const off of subs) off?.();
            };
          },
        ),
      );
      visibilitiesRef.current.set(c, vis);
      own.push(() => visibilitiesRef.current.delete(c));
      // Dashed / dotted lines restart their pattern at every bar on Vela's
      // WebGL renderer, so they looked solid (dash-continuity.ts)
      ensureContinuousDashes(c);
      // Opens at, and resets to, readable candles (default-zoom.ts)
      attachDefaultZoom(cell);
      // The user's candle colors, both ways with Vela's own dialog
      const colorSync = bindVelaCandleColors(c.renderer, commitChartColorEdit);
      colorSync.apply(latestColors.current);
      colorSyncsRef.current.set(cell.id, colorSync);
      // A layout saved under the other theme (theme-surface.ts)
      followThemeSurface(c.renderer, velaTheme(latestColors.current));
      own.push(() => {
        colorSync.dispose();
        if (colorSyncsRef.current.get(cell.id) === colorSync)
          colorSyncsRef.current.delete(cell.id);
      });
      // "Hoko Terminal" under the contract · interval watermark. No fixed
      // exchange: Vela's own `okx:` prefix already names each window's
      // The large text reads the window's `BTCUSDT.P` (#2293), from the
      // window's market rather than the text Vela wrote
      mountWatermarkBrand(
        cell.host,
        () =>
          (cell as unknown as { watermark?: { fit(): void } }).watermark?.fit(),
        undefined,
        // Shown on a demo account's windows (markDemo)
        t('shell-demo'),
        (text) => {
          const m = parseMarketsSymbol(c.market.symbol);
          if (!m) return text;
          const i = text.indexOf(' · ');
          return (
            marketsTicker(m.exchange, m.symbol) + (i < 0 ? '' : text.slice(i))
          );
        },
      );
      const showing = () => {
        const sym = c.market.symbol ?? '';
        setShown((cur) =>
          cur[cell.id] === sym ? cur : { ...cur, [cell.id]: sym },
        );
      };
      void c.ready().then(() => {
        if (wsRef.current?.cell(cell.id)?.chart === c) showing();
      });
      // The layers' store outlives the window's trading, not its chart
      own.push(() => dropChartTrading(windowTradeKey(cell.id)));
      const markDemo = () =>
        setDemoWatermark(cell.host, isDemoSymbol(c.market.symbol));
      markDemo();
      own.push(
        c.on('market:changed', () => {
          showing();
          markDemo();
          // Put on a symbol by something that knows no environments
          alignEnvRef.current(cell);
        }),
      );
      // The settings' "contract watermark" switch, both ways with Vela's own
      // (watermark.ts): only the large text goes
      const setSymbolWatermark = bindSymbolWatermark(cell, box, (on) =>
        useUiStore.getState().setPerpChartLayer('symbolWatermark', on),
      );
      setSymbolWatermark(
        resolvePerpChartLayers(useUiStore.getState().perpChartLayers)
          .symbolWatermark,
      );
      symbolWatermarkRef.current.set(cell.id, setSymbolWatermark);
      own.push(() => {
        if (symbolWatermarkRef.current.get(cell.id) === setSymbolWatermark)
          symbolWatermarkRef.current.delete(cell.id);
      });

      // Dragging left pages history (history-paging.ts): Vela doesn't ask
      // for earlier bars by itself
      const paging = new HistoryPaging();
      // With the session: ETH and RTH of one contract page apart (as the
      // perps chart's `pagingKey`)
      const marketKey = () =>
        `${c.market.symbol ?? ''}|${c.market.timeframe ?? ''}|${c.market.session ?? ''}`;
      // The perps chart's paging (perp-vela-chart.tsx), less its replay
      // route: a page as deep as the window's mode serves at once, a failed
      // page retried when its cool-down ends, a short RTH first screen
      // framed rather than paged a page at a time
      const maybeLoadOlder = (from: number) => {
        const parsed = fromVelaTf(c.market.timeframe ?? '');
        if (!parsed.ok) return;
        // Bars the indicators need before the left edge (#2406,
        // indicator-warmup.ts), as the perps chart
        if (
          !paging.begin(
            from,
            approxTimeframeMs(parsed.spec),
            Date.now(),
            chartLookback(c, MARKETS_INTERNAL),
          )
        )
          return;
        // Bars per page: derived intervals scale by ratio, RTH by its row
        // budget (#1918) — the provider's own cap per call
        const page = sessionLoadDepth(
          parsed.spec,
          specOfSymbol(c.market.symbol ?? ''),
          c.market.session,
          PAGE_BARS,
          barsToFill(c),
        );
        void c.setMarket({
          bars: deepenDepth(paging.loaded, page, c.market.bars),
        });
      };
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      own.push(() => clearTimeout(retryTimer));
      /** The market whose first screen was last judged */
      let screenKey = '';
      let framing = false;
      /**
       * An intraday RTH first screen shorter than the window: frame all the
       * bars (Vela's "All" preset) instead of paging on (as the perps
       * chart's `frameShortScreen`). Not after a failure. True = framed
       */
      const frameShortScreen = (
        e: { reason: string; barsLoaded: number },
        key: string,
      ): boolean => {
        if (key === screenKey) return false;
        screenKey = key;
        if (e.reason === 'aborted') return false;
        if (Date.now() - backfillFailedAt < PAGE_RETRY_MS) return false;
        const parsed = fromVelaTf(c.market.timeframe ?? '');
        if (!parsed.ok || isRthDaily(parsed.spec)) return false;
        if (
          !rthSpecFor(
            specOfSymbol(c.market.symbol ?? ''),
            c.market.session,
            parsed.spec,
          )
        )
          return false;
        if (!shortOfView(c, e.barsLoaded)) return false;
        framing = true;
        try {
          c.setVisibleRangePreset('ALL');
        } finally {
          framing = false;
        }
        return true;
      };
      own.push(
        c.on('history:complete', (e) => {
          const key = marketKey();
          const more = paging.complete(e, key, Date.now(), backfillFailedAt);
          const framed = frameShortScreen(e, key);
          if (!more) {
            // A failed page cools down: try again when it elapses rather
            // than waiting for the user to move the chart
            const wait = paging.retryIn(Date.now());
            if (wait === null) return;
            clearTimeout(retryTimer);
            retryTimer = setTimeout(() => {
              const now = c.getVisibleRange();
              if (now) maybeLoadOlder(now.from);
            }, wait);
            return;
          }
          if (framed) return;
          setTimeout(() => {
            const r = c.getVisibleRange();
            if (r) maybeLoadOlder(r.from);
          }, 0);
        }),
        c.on('viewport:changed', ({ from }) => {
          if (!framing) maybeLoadOlder(from);
        }),
        // An indicator added, shown, or given a longer period (#2406):
        // check now rather than at the next drag
        ...(
          [
            'indicator:added',
            'indicator:inputs',
            'indicator:visibility',
          ] as const
        ).map((ev) =>
          c.on(ev, () => {
            setTimeout(() => {
              const r = c.getVisibleRange();
              if (r) maybeLoadOlder(r.from);
            }, 0);
          }),
        ),
        c.on('market:changed', () => {
          // Vela's digit entry (typing `3`, `22`, `2H` on a chart) can ask
          // for what no window can show — seconds, years, past the derive
          // cap: back to the last good interval with the reason, as on the
          // perps chart
          const vtf = c.market.timeframe;
          const tf = vtf === undefined ? undefined : fromVelaTf(vtf);
          if (tf && !tf.ok) {
            const back = goodTf.get(cell.id) ?? DEFAULT_INTERVAL;
            switchInterval(c, back, depthOfChart(c));
            ws?.toast(t(TIMEFRAME_REJECTION_MESSAGE[tf.reason]), 'info');
            return;
          }
          // A data class whose source can't serve the interval's base bar
          // (MARKET_DATA_FINEST; every source serves one minute today)
          const m = parseMarketsSymbol(c.market.symbol);
          if (
            tf?.ok &&
            m &&
            isDataVenue(m.exchange) &&
            !dataVenueServes(m.exchange, tf.spec.base)
          ) {
            const back = goodTf.get(cell.id) ?? '1D';
            switchInterval(c, back, depthOfChart(c));
            ws?.toast(t('markets-data-interval-not-served'), 'info');
            return;
          }
          if (tf?.ok) goodTf.set(cell.id, tf.spec.tf);
          paging.marketChanged(marketKey());
          if (ws?.active.id === cell.id) readActive();
          // Its ETH / RTH button follows the contract and mode
          bumpSession();
        }),
      );
      // —— Market hours (TradFi perps; BTC / ETH by their US ETFs), as on the
      // perps chart: NONE / ETH / RTH per window (#1919, #1950), our
      // shading (#1917), the status badge (#1953), the RTH price axis
      // (#1920). Our venues and the stock / ETF data classes (#2298) have
      // the session twin ——
      own.push(
        hookCellSession(cell, {
          source: (cl) => {
            return sourceOf(cl.chart.market.symbol);
          },
          depthOf: (_cl, mode) => {
            const parsed = fromVelaTf(c.market.timeframe ?? '');
            return parsed.ok
              ? sessionLoadDepth(
                  parsed.spec,
                  mode === 'none' ? null : clockOfSymbol(c.market.symbol ?? ''),
                  velaSessionOf(mode),
                  INITIAL_BARS,
                  barsToFill(c),
                )
              : undefined;
          },
          onSwitched: () => bumpSession(),
          // Vela's built-in venues, forex / futures / indices: no twin
          locked: (cl) => {
            return !twinOfSymbol(cl.chart.market.symbol);
          },
        }),
        attachMarketBadge(cell, { clockOf: clockOfSymbol }),
        // `BTCUSDT.P` at the head of the status line (#2293)
        attachStatuslineTicker(cell, (sym) => {
          const m = parseMarketsSymbol(sym);
          return m ? marketsTicker(m.exchange, m.symbol) : undefined;
        }),
        // `· 股票 ·` rather than the provider name `· MD_STOCK ·` (#2285)
        // The session twin (`md_stock_sess`, #2298) reads as its class too
        attachStatuslineVenue(cell, (provider) => {
          const v = provider.endsWith(SESSION_SUFFIX)
            ? provider.slice(0, -SESSION_SUFFIX.length)
            : provider;
          return isDataVenue(v) ? venueName(v) : undefined;
        }),
      );
      {
        let gone = false;
        let detach: (() => void) | undefined;
        void c.ready().then(() => {
          if (gone) return;
          detach = attachRthChrome(cell, {
            specOf: specOfSymbol,
            clockOf: clockOfSymbol,
            latestOf: (ticker) =>
              twinOfSymbol(c.market.symbol)?.latestTick(ticker),
            onLatest: (fn) => {
              const unsubs = [...sessionProvidersRef.current.values()].map(
                (p) => p.onLatestTick(fn),
              );
              return () => {
                for (const off of unsubs) off();
              };
            },
            tick: () => tickOfChart(c),
          });
        });
        own.push(() => {
          gone = true;
          detach?.();
        });
      }
      const shading = attachSessionShading(cell, {
        specOf: specOfSymbol,
        shades: () => useUiStore.getState().perpSessionShades,
        onShadeChange: (key, color) =>
          useUiStore.getState().setPerpSessionShade(key, color),
      });
      shadingRef.current.set(cell.id, shading);
      own.push(() => {
        shading.dispose();
        if (shadingRef.current.get(cell.id) === shading)
          shadingRef.current.delete(cell.id);
      });

      // —— The perps chart's own tooling, per window ——
      // Indicator legend folded into "˅ N" (legend-fold.ts), each window's
      // last fold remembered on the device; so is a maximized pane
      foldIndicatorLegend(cell, { key: cellViewKey(viewScope, cell.id) });
      own.push(rememberMaximizedPane(c, cellViewKey(viewScope, cell.id)));
      // Favorite tools and saved templates: Vela keeps both in memory only,
      // the store is the copy that persists (restore before listening:
      // Vela's setters emit)
      c.drawings.setFavorites(
        knownDrawingTypes(useUiStore.getState().perpDrawingFavorites),
      );
      c.drawings.setToolTemplates(
        inVelaOrder(useUiStore.getState().perpDrawingTemplates),
      );
      // Saved indicator settings (0.11.3 Templates): one set with the perps
      // chart, in the store (indicator-presets.ts). This workspace's own
      // document restored a copy too: when the store has none yet (templates
      // saved here before they moved to the store), adopt it rather than
      // wiping it; otherwise the store's copy wins
      {
        const saved = useUiStore.getState().perpIndicatorPresets;
        const here = c.indicatorPresets.get();
        if (Object.keys(saved).length === 0 && Object.keys(here).length > 0)
          useUiStore.getState().setPerpIndicatorPresets(here);
        else c.indicatorPresets.set(saved);
      }
      own.push(
        c.on('indicator:presets', () =>
          useUiStore
            .getState()
            .setPerpIndicatorPresets(c.indicatorPresets.get()),
        ),
        c.on('drawing:favorites', ({ favorites }) => {
          const st = useUiStore.getState();
          st.setPerpDrawingFavorites(
            mergeFavoriteOrder(
              resolveDrawingFavorites(st.perpDrawingFavorites),
              favorites,
            ),
          );
        }),
        c.on('drawing:templates', () =>
          useUiStore
            .getState()
            .setPerpDrawingTemplates(c.drawings.toolTemplates()),
        ),
        // Brushes disarm after one stroke, as on the perps chart (Vela
        // exempts them from its one-shot disarm)
        c.on('drawing:created', () => {
          const tool = c.drawings.getTool();
          if (
            (tool === 'freehand' || tool === 'highlighter') &&
            !c.drawings.getStayMode()
          ) {
            queueMicrotask(() => {
              if (c.drawings.getTool() === tool) c.drawings.setTool(null);
            });
          }
        }),
        // New drawings show on their tier and below (drawing-show-on.ts).
        // No linked copies here: drawings don't sync across windows
        attachDefaultShowOn(c, { syncBusy: () => false, peers: () => [] }),
        // Holding Shift arms the measure ruler (shift-measure.ts)
        attachShiftMeasure(cell.host, c.drawings, c.renderer, (cb) =>
          c.on('drawing:mode', ({ mode }) => cb(mode)),
        ),
        // Indicators above the candles: raise each one as it lands
        c.on('indicator:added', () => {
          if (useUiStore.getState().perpIndicatorsAboveCandles === true) {
            stackIndicators(c, true, MARKETS_INTERNAL);
          }
        }),
        // The add-alert key's price: the crosshair on this price pane
        c.renderer.onCrosshairMove((e) => {
          if (e.paneKind === 'price' && e.price != null && e.price > 0)
            crosshair = { chart: c, price: e.price };
          else if (crosshair?.chart === c) crosshair = undefined;
        }),
        () => {
          if (crosshair?.chart === c) crosshair = undefined;
        },
      );
      const controls = cellControlsOf(cell);
      if (cellReveal && controls)
        own.push(cellReveal.attachCell(cell.host, controls));
      // A pane's own buttons on a finger's tap
      // (pane-controls-touch.ts)
      const paneRenderer = paneRendererOf(c);
      if (paneReveal && paneRenderer) own.push(paneReveal.attach(paneRenderer));
      // Sub-pane order (pane-order.ts): a move is saved (the document's
      // ledgers are written in pane order), and a restored window's panes
      // are put back in its ledger's order as they mount — our own studies
      // mount theirs last otherwise. Followed from the window's creation:
      // Vela builds it from its saved ledger
      own.push(
        c.on('pane:moved', () => paneOrderChanged()),
        c.on('indicator:moved', () => paneOrderChanged()),
      );
      const follower = createLedgerPaneFollower(c);
      own.push(() => follower.dispose());
      follower.follow();
      // The heights the panes were dragged to, kept on this device (not in
      // Vela's document, pane-heights.ts), back as the panes mount
      const heights = rememberPaneHeights(c, cellViewKey(viewScope, cell.id));
      own.push(() => heights.dispose());
      cellOffs.set(cell.id, own);
    };
    const detachCell = (id: string) => {
      for (const off of cellOffs.get(id) ?? []) off();
      cellOffs.delete(id);
    };

    const build = (state: MarketsStateStore) => {
      // Studies (#1715) and our layouts (#1698) must be in Vela's
      // registries before the workspace restores a saved document
      ensureChartStudies();
      registerChartLayouts();
      // Widget actions are read when the menu opens, but Vela's convention
      // is to register before the workspace exists. The perps chart's rows
      // come along gated to the charts that set their handlers: only the
      // horizontal line and the alert are set here, never the order rows
      ensureTradeMenuAction();
      ensurePopoutMenuAction();
      ensureChartTradeActions();
      // The trading windows' layers (markets-window-trading.tsx)
      registerChartTradingLayers();
      ensureAlertMenuAction();
      // The legend row's copy button (#1719): restored indicators' rows
      // render during construction
      ensureIndicatorCopyAction();
      ensureLevelColorAction();
      // Our arrow marker tool: saved drawings of it are restored during
      // construction (arrow-marker.ts)
      ensureArrowMarker();
      // The long-press values tooltip's marks (values-tooltip.ts): a layer,
      // picked up when the renderers mount
      ensureValuesMarksLayer();
      // Our indicators dialog in place of Vela's: read once, at construction
      offs.push(retainIndicatorOverride());
      // The price axis ⊕'s geometry (plot-geometry.ts): renderers pick a
      // layer up when they mount, so before the workspace
      ensurePlotGeometryLayer();
      // Vela's own persistence restores each cell's indicators inside the
      // constructor: the moving averages' line width / style rows must be on
      // their spec by then, or a saved dashed line comes back solid and the
      // rows are missing from its settings (ma-line-style.ts)
      primeMaLineStyles();
      // The high / low layer, registered before the workspace: Vela's
      // persistence brings it back inside the constructor. Its marks follow
      // the perps chart's 「最高/最低价」 setting and the window's tick
      registerHighLowLayer(registerNativeIndicator);
      const highLow = attachHighLowHost(HIGH_LOW_KEY, (symbol) => {
        if (!useUiStore.getState().perpChartLayers.highLow) return null;
        const tick = tickOfSymbol(symbol);
        return {
          fmt: (price) => fmtPrice(price, tick),
          color: latestColors.current.text,
        };
      });
      highLowRef.current = highLow;
      offs.push(() => {
        highLow.detach();
        if (highLowRef.current === highLow) highLowRef.current = null;
      });
      const seed = popoutRef.current;
      ws = new VelaWorkspace(box, {
        layout: velaLayoutId(DEFAULT_GRID),
        cells: seed
          ? {
              m1: {
                symbol: symbolWithEnv(seed.symbol, (ex) => envOf(ex).simulated),
                timeframe: seed.timeframe,
                ...(seed.session ? { session: seed.session } : {}),
              },
            }
          : DEFAULT_CELLS,
        providers: Object.fromEntries([
          ...[...providersRef.current].map(
            ([name, p]) => [name, () => p] as const,
          ),
          ...[...sessionProvidersRef.current].map(
            ([name, p]) => [sessionSource(name), () => p] as const,
          ),
          ...[...velaProviders].map(
            ([ex, p]) => [providerOf(ex), () => p] as const,
          ),
          ...[...dataProviders].map(([v, p]) => [v, () => p] as const),
        ]),
        symbol: seed?.symbol ?? `${providerOf('okx')}:${FALLBACK_SYMBOL}`,
        timeframe: seed?.timeframe ?? DEFAULT_TIMEFRAME,
        timeframes: [...VELA_TIMEFRAMES],
        bars: INITIAL_BARS,
        live: true,
        theme: velaTheme(latestColors.current),
        locale: velaLocale(),
        messages: velaMessages(),
        // One zone for the whole grid (Vela's is workspace-wide): the
        // display zone, with daily dates labeled by the exchange day
        // (locale.ts velaFormatters), as on the perps chart
        formatters: velaFormatters(),
        timezone: displayTimeZone(),
        // The interval is our picker (custom intervals, pins; in the slot
        // below), not Vela's six fixed buttons. No alerts (browser-only, not
        // our notifications, #964), no replay (a watch screen), no Vela grid
        // picker (ours caps at six, #1689)
        topbar: {
          left: ['style', 'indicators'],
          right: ['undo-redo', 'screenshot', 'fullscreen'],
        },
        bottombar: false,
        watermark: true,
        // Vela's own persistence, written through the account store
        // (lib/markets/state.ts): the document follows the account
        persist: STORAGE_KEY,
        // Saved on live names, opened on each venue's current environment
        // (window-env.ts)
        storage: {
          get: (key) => {
            const raw = state.storage.get(key);
            return raw === null
              ? null
              : docWithEnv(raw, (ex) => envOf(ex).simulated);
          },
          set: (key, value) =>
            state.storage.set(key, docToSave(value, TRADING_NATIVES)),
        },
        autofocus: false,
        // A bare letter would open Vela's symbol search, which our provider
        // can't serve (it lists no contracts): the contract picker in the
        // top bar is the way in
        symbolMenuFromKey: false,
        animations: { intro: false },
      });
      wsRef.current = ws;
      if (import.meta.env.DEV) Object.assign(window, { __hokoMarketsVela: ws });
      const w = ws;
      // Asked for, not read from the store: Vela writes there half a second
      // after an edit, and not at all before the first one
      if (docRef)
        docRef.current = () =>
          docToSave(encodeState(w.getState()), TRADING_NATIVES);
      // Each window's indicators saved in its sub-pane order (pane-order.ts)
      paneOrderChanged = persistPaneOrder(w);
      // Vela re-registers its built-in indicators in every chart it builds:
      // the moving averages' line width / style back (ma-line-style.ts)
      ensureMaLineStyles();
      ensurePositionRewardRisk();
      ensureServerClock();

      cellReveal = createCellControlsReveal(window, {
        enabled: () => w.layout.cells.length > 1,
        claimed: isOrderLayerTouch,
      });
      offs.push(() => cellReveal?.dispose());
      paneReveal = createPaneControlsReveal(window, {
        claimed: isOrderLayerTouch,
      });
      offs.push(() => paneReveal?.dispose());
      for (const cell of w.cells()) attachCell(cell);
      setCellIds(w.cells().map((c) => c.id));
      // A window's price alert at a price (our venues; the menu row and ⌥A)
      const openAlertAt = (raw: number, chart: unknown) => {
        const m = marketOfChart(chart);
        if (!m || !isOwnVenue(m.exchange)) return;
        const tick = tickOfChart(chart);
        const price = alertPriceAt(raw, tick);
        if (price === undefined) return;
        const tf = fromVelaTf(
          (chart as { market?: { timeframe?: string } }).market?.timeframe ??
            '',
        );
        setAlertRequest({
          request: {
            mode: 'create',
            scope: {
              exchange: m.exchange,
              // The feed the price was read off (window-env.ts)
              env: alertEnvOf(
                isDemoSymbol(
                  (chart as { market?: { symbol?: string } }).market?.symbol,
                ),
              ),
              symbol: m.symbol,
            },
            target: { kind: 'price', price },
          },
          tick,
          timeframe: tf.ok ? tf.spec.tf : undefined,
        });
      };
      openAlertRef.current = openAlertAt;
      // "Add alert at X" on windows whose exchange has server-side alerts
      // (our venues); not the bell on drawings — those are saved in this
      // page's own document, which alerts can't follow
      // (price-alert-chart.ts retainAlertMenuHost)
      offs.push(
        retainAlertMenuHost({
          owns: (chart) => w.cells().some((cell) => cell.chart === chart),
          canAlert: (chart) => {
            const m = marketOfChart(chart);
            return !!m && isOwnVenue(m.exchange);
          },
          tick: tickOfChart,
          openAtPrice: openAlertAt,
          openForDrawing: () => {},
        }),
      );
      setWsState(w);
      offs.push(
        w.on('fullscreen:changed', ({ on }) => setFullscreen(on)),
        () => setFullscreen(false),
      );
      // An Esc Vela has nothing to cancel with goes to the page, which
      // closes the orders / positions list (esc-passthrough.ts)
      const onEsc = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        const busy =
          w.keymap.activeScope === 'dialog' ||
          [...escState.values()].some((e) => e.drafting || e.selected > 0);
        markChartEscPassthrough(ev, busy);
      };
      box.addEventListener('keydown', onEsc, true);
      offs.push(() => box.removeEventListener('keydown', onEsc, true));
      // Our indicators dialog, opened on the window whose button / `/` it was
      offs.push(
        onIndicatorOverride({
          owns: (c) => w.cells().some((cell) => cell.chart === c),
          open: (c) => {
            const cell = w.cells().find((x) => x.chart === c);
            if (!cell) return;
            // A settings dialog left open on any window would sit under ours
            for (const x of w.cells()) x.chart.renderer.closeDialogs();
            setIndicatorCell(cell);
          },
        }),
        () => setIndicatorCell(null),
      );
      // The drawing toolbar's lock / hide / remove (toolbar-slot.ts)
      setToolbarSlot(mountToolbarSlot(box));
      // Its hooks into Vela: arrow marker under Arrows, the measure tip,
      // snap to indicators, lock indicators (toolbar-extensions.ts)
      const dtbExt = attachToolbarExtensions(w, box, MARKETS_INTERNAL);
      offs.push(dtbExt.dispose);
      setMagnetRow(dtbExt.magnetRow);
      setCursorSlot(dtbExt.cursorSlot);
      // The maximized window survives a refresh (#1763, maximize-memory.ts),
      // kept apart from the perps grid's
      const cellMaximize = rememberMaximizedCell(w, undefined, viewScope);
      offs.push(cellMaximize.dispose);
      cellMaximize.restore();
      // New position drawings start from the trade settings' balance /
      // risk (#2076). No account here: the settings' balance under "actual
      // fill" too
      const posDefaults = bindPositionDefaults(
        w as unknown as Parameters<typeof bindPositionDefaults>[0],
        () => positionDefaultsRef.current,
      );
      positionBindRef.current = posDefaults;
      offs.push(() => {
        posDefaults.dispose();
        if (positionBindRef.current === posDefaults)
          positionBindRef.current = null;
      });
      // —— Keys, as on the perps chart (chart-keys.ts); registered before
      // the user's rebinds are applied (bindShortcutPrefs, below) ——
      /**
       * ⌥A: an alert at the crosshair's price on the window it is over (the
       * keymap only listens while a chart has focus, so the pointer is
       * usually there); the venues of Vela's own sources have no alerts
       */
      const addAlertByKey = () => {
        const chart = crosshair?.chart ?? w.active.chart;
        const m = marketOfChart(chart);
        if (!m || !isOwnVenue(m.exchange)) {
          w.toast(t('markets-alert-venue-unsupported'), 'info');
          return;
        }
        if (!crosshair) {
          w.toast(t('price-alert-key-no-price'), 'info');
          return;
        }
        openAlertAt(crosshair.price, chart);
      };
      offs.push(
        // ⌥Enter: the active window over the grid and back; with a single
        // window, full screen (the top bar's button does that either way)
        registerMaximizeKey(w),
        shareFullscreenKey(w),
        registerHideKey(w.keymap, () => {
          const v = visibilitiesRef.current.get(w.active.chart);
          if (v) runLastHide(v, false);
        }),
        // ⌘K opens the active window's contract picker (top bar)
        registerTvKeys(w, {
          onSymbolSearch: requestSymbolSearch,
          onAddAlert: addAlertByKey,
        }),
        registerUnboundActions(w, {
          timeframes: NATIVE_TIMEFRAMES,
          // On the active window, as the top bar's interval picker
          onTimeframe: (tf) => changeIntervalRef.current(tf as ChartTimeframe),
        }),
        bindTemplateActions(w, w.i18n, {
          // A position template's key: one click places it (#2117), by the
          // window's own stop distance and leverage
          place: (chart, type, settings) =>
            placePositionTemplate(
              chart as unknown as PlaceChart,
              type,
              settings,
              tradesRef.current.get(chart)?.positionOneClick,
            ),
        }),
        watchStyleMenuRemovals(),
        // `?` and the ⌨ open our list (it can rebind) over Vela's read-only one
        w.keymap.register({
          id: VELA_KEY.help,
          keys: '?',
          label: msg(
            'workspace.keys.showShortcuts',
            'Show this shortcuts panel',
          ),
          category: msg('workspace.keys.category.help', 'Help'),
          // The settings dialog's 快捷键 tab while the gear is mounted;
          // otherwise the standalone list
          run: () => {
            if (!shortcuts.openInSettings()) setShortcutsOpen(true);
          },
        }),
        shortcuts.attach(w.keymap, {
          i18n: w.i18n,
          refocus: () => w.root.focus({ preventScroll: true }),
        }),
      );
      offs.push(
        w.on('cell:created', ({ id }) => {
          const cell = w.cell(id);
          if (cell) attachCell(cell);
          setCellIds(w.cells().map((c) => c.id));
        }),
        w.on('cell:destroyed', ({ id }) => {
          detachCell(id);
          setCellIds(w.cells().map((c) => c.id));
        }),
        w.on('cell:active', () => readActive()),
        w.on('layout:changed', ({ layout: to }) => {
          const id = to.replace(/^hoko-/, '');
          if (isChartGrid(id)) setGrid(id);
        }),
        installOptionKeyFix(w.keymap, w.root),
        installStrokeHeal(w.root),
        // Three windows of six are more WebGL charts than Safari keeps: the
        // ones it drops draw on with canvas-2d (webgl-fallback.ts)
        installWebglFallback(w),
        bindShortcutPrefs(w, () =>
          setHideShortcut(
            w.keymap.bindings().find((b) => b.id === HIDE_KEY_ID)?.display[0],
          ),
        ),
        attachCellControlTips(box),
        // iOS: a double-tap's dblclick, editing gestures on a field left
        // focused, the floating drawing bar's hint eating the first tap
        attachTouchDblclickGuard(box),
        attachTouchEditGuard(box),
        attachDpopTouchTips(box),
        // A pen's tap on the buttons over the chart, and its long press
        attachPenPress(box),
        attachPenLongPress(box, w),
        enhanceDrawingSettings(box),
        foldIndicatorPicker(
          box,
          hiddenLibraryTitles({
            locale: velaLocale(),
            messages: velaMessages(),
          }),
        ),
      );

      const restored = w.layout.id.replace(/^hoko-/, '');
      if (isChartGrid(restored)) setGrid(restored);
      setSync({
        crosshair: (w.sync.get('crosshair') ?? false) !== false,
        dateRange: (w.sync.get('viewport') ?? false) !== false,
      });
      readActive();
      setSlot(mountTopbarSlot(box));
      setEndSlot(mountTopbarSyncSlot(box));
      if (rejectedEarly && !toldRejected) {
        toldRejected = true;
        w.toast(t('markets-save-rejected'), 'info');
      }
    };

    // The saved workspace (the account's, else this browser's), then the
    // tick sizes of its windows, so their price axes open with the
    // contract's decimals (Vela caches a symbol's info on first load)
    void (async () => {
      const own = layoutRef.current;
      const state = !own
        ? memoryMarketsState()
        : await own.open({
            workspace: () => ws,
            onFailure: (f) => {
              if (f !== 'rejected' || toldRejected) return;
              if (!ws) {
                rejectedEarly = true;
                return;
              }
              toldRejected = true;
              ws.toast(t('markets-save-rejected'), 'info');
            },
          });
      if (disposed) {
        state.dispose();
        return;
      }
      disposeState = state.dispose;
      own?.onOpened(state);
      const saved = savedSymbols(state.initial);
      const byExchange = new Map<MarketsExchange, string[]>();
      for (const s of [
        ...saved,
        ...Object.values(DEFAULT_CELLS).flatMap((c) =>
          c.symbol ? [c.symbol] : [],
        ),
        ...(popoutRef.current ? [popoutRef.current.symbol] : []),
      ]) {
        const p = parseMarketsSymbol(s);
        if (p)
          byExchange.set(p.exchange, [
            ...(byExchange.get(p.exchange) ?? []),
            p.symbol,
          ]);
      }
      await Promise.all(
        [...byExchange].map(([ex, syms]) => ensureTicks(ex, syms)),
      );
      // The accounts may have come in meanwhile and moved a venue to its
      // demo feed: its own tick sizes (the known ones aren't asked again)
      await Promise.all(
        [...byExchange].map(([ex, syms]) => ensureTicks(ex, syms)),
      );
      if (!disposed) build(state);
    })();

    return () => {
      disposed = true;
      for (const off of offs) off();
      for (const id of [...cellOffs.keys()]) detachCell(id);
      setWsState(null);
      if (docRef) docRef.current = null;
      ws?.destroy();
      // After the workspace: its last state:changed save is flushed
      disposeState?.();
      wsRef.current = null;
      setSlot(null);
      setEndSlot(null);
      setToolbarSlot(null);
      setMagnetRow(null);
      setCursorSlot(null);
      setCellIds([]);
      setShown({});
      setActiveId(null);
      providersRef.current.clear();
      sessionProvidersRef.current.clear();
      velaProvidersRef.current.clear();
      tickedRef.current.clear();
    };
  }, [scope]);

  // —— A venue's account changed environment, or a window joined: put its
  // windows on that feed, contract, interval and drawings as they are ——
  const alignEnv = (cell: ChartCell) => {
    const ws = wsRef.current;
    const onEnv = (sym: string) =>
      symbolWithEnv(sym, (ex) => envOf(ex).simulated);
    const from = cell.chart.market.symbol ?? '';
    const m = parseMarketsSymbol(from);
    if (!m || !isOwnVenue(m.exchange)) return;
    // Already there: still ask for a tick size it doesn't have (a failed
    // request; the accounts arriving while the first one was under way)
    if (onEnv(from) === from) {
      if (!tickOfSymbol(from)) void ensureTicks(m.exchange, [m.symbol]);
      return;
    }
    void ensureTicks(m.exchange, [m.symbol]).then(() => {
      // The window may have moved on meanwhile
      if (wsRef.current !== ws || ws?.cell(cell.id) !== cell) return;
      const now = cell.chart.market.symbol ?? '';
      if (onEnv(now) !== now) cell.setSymbol(onEnv(now));
    });
  };
  const alignEnvRef = useRef(alignEnv);
  alignEnvRef.current = alignEnv;
  const demoVenues = OWN_VENUES.filter((ex) => envs[ex]?.simulated).join();
  // biome-ignore lint/correctness/useExhaustiveDependencies: demoVenues / cellIds / wsState say when; the windows are read live
  useEffect(() => {
    for (const cell of wsRef.current?.cells() ?? []) alignEnvRef.current(cell);
  }, [demoVenues, cellIds, wsState]);

  // —— The high / low marks: the setting and the text color ——
  // biome-ignore lint/correctness/useExhaustiveDependencies: the host reads both when it repaints
  useEffect(() => {
    highLowRef.current?.repaint();
  }, [highLowOn, colors]);

  // —— Theme and candle colors ——
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws) return;
    // setTheme re-colors every cell's series: run it under every sync's
    // guard, then write the user's candle colors (candle-colors.ts)
    applyCandleColorsAll([...colorSyncsRef.current.values()], colors, () =>
      ws.setTheme(velaTheme(colors)),
    );
    for (const cell of ws.cells())
      followThemeSurface(cell.chart.renderer, velaTheme(colors));
  }, [colors]);

  // —— Favorite tools / templates changed elsewhere (the server's copy, the
  // perps page): Vela ignores a set equal to its own, so its own star /
  // template events coming back through the store don't loop ——
  // biome-ignore lint/correctness/useExhaustiveDependencies: cellIds is the "a window (re)appeared" signal; every window is set from wsRef
  useEffect(() => {
    for (const cell of wsRef.current?.cells() ?? [])
      cell.chart.drawings.setFavorites(knownDrawingTypes(drawingFavorites));
  }, [cellIds, drawingFavorites]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above
  useEffect(() => {
    for (const cell of wsRef.current?.cells() ?? [])
      cell.chart.drawings.setToolTemplates(inVelaOrder(drawingTemplates));
  }, [cellIds, drawingTemplates]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above
  useEffect(() => {
    for (const cell of wsRef.current?.cells() ?? [])
      cell.chart.indicatorPresets.set(indicatorPresets);
  }, [cellIds, indicatorPresets]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above
  useEffect(() => {
    for (const cell of wsRef.current?.cells() ?? [])
      stackIndicators(cell.chart, indicatorsAbove, MARKETS_INTERNAL);
  }, [cellIds, indicatorsAbove]);

  // —— The watermark's "contract · interval" (the settings' switch) ——
  useEffect(() => {
    for (const set of symbolWatermarkRef.current.values()) set(symbolWatermark);
  }, [symbolWatermark]);

  // —— Display time zone (the user's setting, #1874) ——
  const zoneChoice = useDisplayTimeZoneChoice();
  useEffect(() => {
    void zoneChoice;
    wsRef.current?.setTimezone(displayTimeZone());
  }, [zoneChoice]);

  /** Point the active window at a contract, its tick size registered first */
  const showOnActive = async (exchange: MarketsExchange, symbol: string) => {
    const ws = wsRef.current;
    if (!ws) return;
    const cell = ws.active;
    const mode: SessionMode = cellModeOf(cell);
    await ensureTicks(exchange, [symbol]);
    if (wsRef.current !== ws) return;
    // A window in ETH / RTH stays in it on a contract that has the same
    // switch (as the perps chart keeps a cell's provider); else NONE
    const own = providerOf(exchange, envOf(exchange).simulated);
    const hours =
      sessionProvidersRef.current.get(own)?.sessionOf(symbol) ?? null;
    const keep = mode !== 'none' && hours !== null && hasDistinctRth(hours);
    const next = `${keep ? sessionSource(own) : own}:${symbol}`;
    if (cell.symbol !== next) cell.setSymbol(next);
    setActive({ exchange, symbol });
  };

  /** Back to the chart's keyboard after a dialog (Vela's ⌘Z needs focus) */
  const refocus = useCallback(() => {
    wsRef.current?.root.focus({ preventScroll: true });
  }, []);

  const changeInterval = (tf: ChartTimeframe) => {
    const ws = wsRef.current;
    if (!ws) return;
    switchInterval(ws.active.chart, tf, depthOfChart(ws.active.chart));
    // Now, not once the bars are in: see markPendingEdit
    markPendingEdit(ws);
    setInterval_(tf);
  };
  changeIntervalRef.current = changeInterval;

  const changeGrid = (g: ChartGrid) => {
    const ws = wsRef.current;
    if (!ws) return;
    ws.setLayout(velaLayout(g));
    // A window the new layout adds joins the links (applyLayoutSync is
    // idempotent for the ones already in)
    applyLayoutSync(ws, sync, null);
    setGrid(g);
  };

  const changeSync = (v: LayoutSync) => {
    const ws = wsRef.current;
    if (ws) applyLayoutSync(ws, v, null);
    setSync(v);
  };

  const activeCell = wsState && activeId ? wsState.cell(activeId) : undefined;
  const activeVisibility = activeCell
    ? visibilitiesRef.current.get(activeCell.chart)
    : undefined;
  const box = boxRef.current;
  const stage = wsState && box ? findChartStage(box) : null;
  const frame = box?.offsetParent;

  return (
    <>
      <div
        ref={boxRef}
        {...{ [PLOT_GEOMETRY_ATTR]: '' }}
        className={cn(
          'absolute inset-0',
          // Host cell at the front of the top bar (same classes as the perps chart)
          '[&_.hoko-vela-topbar-sync]:mr-1 [&_.hoko-vela-topbar-sync]:flex [&_.hoko-vela-topbar-sync]:items-center',
          '[&_.hoko-vela-topbar-start]:mr-1 [&_.hoko-vela-topbar-start]:flex [&_.hoko-vela-topbar-start]:min-w-0 [&_.hoko-vela-topbar-start]:shrink [&_.hoko-vela-topbar-start]:items-center [&_.hoko-vela-topbar-start]:gap-2',
          // Vela dropdown positioner z-index (#998, see perp-vela-chart.tsx)
          '[&_[data-part=positioner]]:z-(--z-index)',
          // No icon → hide the initial-letter placeholder (#964)
          '[&_.vela-sl-avatar:not(:has(img))]:hidden!',
          // The orders / positions list over the charts, and its button at
          // the foot of the drawing toolbar (same as the perps chart)
          '[&_[data-hoko-covered]_.vela-ws-splitter]:z-19!',
          // The pointer over an order line / × of any window (the perps
          // chart's rules; attachOrderDrag writes the attribute on the cell)
          '[&_[data-order-hover=close]_*]:cursor-pointer! [&_[data-order-hover=drag]_*]:cursor-grabbing! [&_[data-order-hover=label]_*]:cursor-pointer! [&_[data-order-hover=line]_*]:cursor-ns-resize!',
          "[&_.vela-dtb:not([data-collapsed='1'])>.hoko-vela-dtb-slot:has([data-hoko-dtb-end])+.vela-dtb-collapse]:mt-0!",
        )}
      />
      {activityOpen && !fullscreen && stage && frame instanceof HTMLElement ? (
        <MarketsActivity
          stage={stage}
          frame={frame}
          onPick={(ex, symbol) => {
            if (isOwnVenue(ex)) void showOnActive(ex, symbol);
          }}
          onClose={closeActivity}
        />
      ) : null}
      {wsState ? (
        <ChartBodyMenu
          ws={wsState}
          visibility={(chart) => visibilitiesRef.current.get(chart)}
          refocus={refocus}
          quickTrade={noPopover}
          // A window that trades nothing has no fills to show or hide
          hasFills={(chart) => {
            const h = tradesRef.current.get(chart);
            return h ? h.hasFills : false;
          }}
        />
      ) : null}
      {/* The drawing toolbar's lock / hide / remove, on the active window */}
      {toolbarSlot && activeVisibility
        ? createPortal(
            <DrawingToolbarExtras
              key={activeId}
              visibility={activeVisibility}
              refocus={refocus}
              hideShortcut={hideShortcut}
              activity={{
                open: activityOpen,
                onToggle: () => setActivityOpen((v) => !v),
              }}
            />,
            toolbarSlot.el,
          )
        : null}
      {magnetRow ? createPortal(<MagnetSnapRow />, magnetRow) : null}
      {cursorSlot
        ? createPortal(
            <CursorButton slot={cursorSlot} refocus={refocus} />,
            cursorSlot.el,
          )
        : null}
      {/* Each window's 24h figures under its status line, the active one's
          also in the page title. Before the favorites bar, which keeps
          clear of the line */}
      {wsState
        ? cellIds.map((id) => {
            const cell = wsState.cell(id);
            const sym = cell?.chart.market.symbol;
            const m = parseMarketsSymbol(sym);
            if (!cell || !m) return null;
            return (
              <MarketsSymbolStats
                key={`${id}|${sym}`}
                cell={cell}
                venue={m.exchange}
                own={isOwnVenue(m.exchange) ? m.exchange : undefined}
                symbol={m.symbol}
                simulated={isDemoSymbol(sym)}
                tick={tickOfSymbol(sym)}
                active={id === activeId}
                settled={shown[id] === sym}
              />
            );
          })
        : null}
      {/* Favorite drawing tools, arming them on the active window */}
      {activeCell && favoritesBarOn ? (
        <DrawingFavoritesBar
          key={activeId}
          chart={activeCell.chart}
          favorites={drawingFavorites}
          pos={favoritesBarPos}
          onMove={setFavoritesBarPos}
          onReorder={(order) =>
            useUiStore.getState().setPerpDrawingFavorites(order)
          }
          collapsed={favoritesBarFolded}
          onCollapsedChange={setFavoritesBarFolded}
        />
      ) : null}
      {wsState && box ? <IndicatorCopyMenu ws={wsState} box={box} /> : null}
      {/* The template button on a selected drawing's floating bar, one per
          window (it answers for its own chart) */}
      {wsState && box
        ? cellIds.map((id) => {
            const cell = wsState.cell(id);
            return cell ? (
              <DrawingTemplateMenu
                key={id}
                chart={cell.chart}
                box={box}
                templates={drawingTemplates}
                i18n={wsState.i18n}
                keymap={wsState.keymap}
              />
            ) : null;
          })
        : null}
      {/* The drawing's own right-click menu (#1965) */}
      {wsState && box ? (
        <DrawingContextMenu
          ws={wsState}
          box={box}
          templates={drawingTemplates}
          keymap={wsState.keymap}
          i18n={wsState.i18n}
          refocus={refocus}
          position={positionMenu}
        />
      ) : null}
      {/* An FVG's own right-click menu (#2578) */}
      {wsState && box ? (
        <FvgContextMenu ws={wsState} box={box} refocus={refocus} />
      ) : null}
      {/* A position drawing's order button on its floating bar (#2077) */}
      {wsState && box ? (
        <PositionOrderBarMenu
          ws={wsState}
          box={box}
          entry={positionEntry}
          refPrice={positionRefPrice}
          enabled={always}
          touchLayout={false}
        />
      ) : null}
      {/* NONE / ETH / RTH (#1919): one per window, in its own axis corner,
          on a contract with distinct regular hours on our venues — as the
          perps chart's split cells */}
      {wsState
        ? cellIds.map((id) => {
            const cell = wsState.cell(id);
            if (!cell) return null;
            const sym = cell.chart.market.symbol ?? '';
            const hours = clockOfSymbol(sym);
            if (!hours || !hasDistinctRth(hours)) return null;
            return (
              <ChartSessionMenu
                key={id}
                variant='corner'
                futures={hours.futures === true}
                value={cellModeOf(cell)}
                cellHost={cellHostOf(id)}
                onChange={(v) => {
                  const c = wsRef.current?.cell(id);
                  if (c) switchCellMode(c, v);
                  refocus();
                }}
              />
            );
          })
        : null}
      {/* A fill or a close elsewhere shows at once, not on the next poll: one
          subscription per venue, not per window */}
      {OWN_VENUES.map((ex) =>
        envs[ex]?.accountId ? <VenueStream key={ex} exchange={ex} /> : null,
      )}
      {/* Every window: its trading when its venue has an account to trade on
          (markets-window-trading.tsx, the price axis ⊕ included), else the ⊕
          (#1053) with the line and the alert, and its price alerts */}
      {wsState
        ? cellIds.map((id) => {
            const cell = wsState.cell(id);
            if (!cell) return null;
            const sym = cell.chart.market.symbol;
            const m = parseMarketsSymbol(sym);
            const tick = tickOfSymbol(sym);
            const onDrawHline = (price: number) => {
              const c = wsRef.current?.cell(id)?.chart;
              const time = c?.getVisibleRange()?.to;
              if (!c || time === undefined || !(price > 0)) return;
              c.drawings.add('hline', {
                anchors: [
                  {
                    time,
                    price: Number(truncPriceToTick(price, tick) ?? price),
                  },
                ],
              });
            };
            const onAddAlert = (price: number) => {
              const c = wsRef.current?.cell(id)?.chart;
              if (c) openAlertRef.current(price, c);
            };
            const onEditAlert = (alertId: string) => {
              const tf = fromVelaTf(cell.chart.market.timeframe ?? '');
              setAlertRequest({
                request: { mode: 'edit', id: alertId },
                tick,
                timeframe: tf.ok ? tf.spec.tf : undefined,
              });
            };
            const own = m && isOwnVenue(m.exchange) ? m.exchange : undefined;
            const env = own ? envs[own] : undefined;
            // On the feed of its account's environment, and showing it
            if (
              m &&
              own &&
              env?.accountId &&
              sym !== undefined &&
              showsWhatItTrades(sym, shown[id], env.simulated)
            ) {
              return (
                <Suspense
                  key={`${id}|${own}|${env.accountId}|${env.simulated}|${m.symbol}`}
                  fallback={null}
                >
                  <MarketsWindowTrading
                    cell={cell}
                    exchange={own}
                    simulated={env.simulated}
                    symbol={m.symbol}
                    tick={tick}
                    colors={colors}
                    hours={specOfSymbol(sym)}
                    // `sym`, not the chart's symbol read live: Vela names the
                    // next contract before this window stops trading this one
                    latestTick={() =>
                      (isSessionSymbol(sym)
                        ? sessionProvidersRef.current
                        : providersRef.current
                      )
                        .get(sourceOf(sym))
                        ?.latestTick(m.symbol)
                    }
                    onHandle={setTradeHandle}
                    onDrawHline={onDrawHline}
                    onAddAlert={onAddAlert}
                    onEditAlert={onEditAlert}
                  />
                </Suspense>
              );
            }
            return (
              <Fragment key={id}>
                <AxisPlusButton
                  chartKey={id}
                  geometryOf={(key) => plotGeometryIn(cellHostOf(key)())}
                  orders={false}
                  refPrice={() => undefined}
                  tick={tick}
                  touchSource={cell.chart.renderer}
                  onPick={() => {}}
                  onDrawHline={onDrawHline}
                  {...(own ? { onAddAlert } : {})}
                />
                {/* Only watched, but its alerts show all the same. Not while
                    a window that trades is between two contracts */}
                {m && own && !env?.accountId && shown[id] === sym ? (
                  <MarketsWindowAlerts
                    key={`${own}|${isDemoSymbol(sym)}|${m.symbol}`}
                    cell={cell}
                    exchange={own}
                    simulated={isDemoSymbol(sym)}
                    symbol={m.symbol}
                    tick={tick}
                    colors={colors}
                    onEditAlert={onEditAlert}
                  />
                ) : null}
              </Fragment>
            );
          })
        : null}
      {shortcutsOpen && wsState ? (
        <ShortcutsDialog
          keymap={wsState.keymap}
          i18n={wsState.i18n}
          onClose={() => {
            setShortcutsOpen(false);
            // back to the chart, so the keys just set work right away
            refocus();
          }}
        />
      ) : null}
      {indicatorCell ? (
        <IndicatorDialog
          cell={indicatorCell}
          onClose={() => setIndicatorCell(null)}
        />
      ) : null}
      {alertRequest ? (
        <PriceAlertDialog
          request={alertRequest.request}
          tick={alertRequest.tick}
          timeframe={alertRequest.timeframe}
          onClose={() => setAlertRequest(null)}
          pushChannels={HOST.pushChannels}
        />
      ) : null}
      {slot
        ? createPortal(
            <>
              {menu}
              <MarketsSymbolSearch
                active={active}
                ownVenues={OWN_VENUES}
                extraVenues={EXTRA_IDS}
                venueName={(v) => (isMarketsExchange(v) ? venueName(v) : v)}
                sourceOf={(ex) => velaProvidersRef.current.get(ex)}
                onPick={(ex, symbol) => {
                  if (isMarketsExchange(ex)) void showOnActive(ex, symbol);
                }}
                onClosed={refocus}
              />
              <TimeframePicker
                value={interval}
                onChange={changeInterval}
                defaultControl={false}
              />
              <ChartLayoutSelect
                value={grid}
                onChange={changeGrid}
                sync={sync}
                onSyncChange={changeSync}
              />
            </>,
            slot,
          )
        : null}
      {/* Right group, just before undo (topbar-slot.ts): a way off the
          page, not a chart control, so it sits apart from the market
          pickers; a plain outlined button, not the page's primary action */}
      {endSlot
        ? createPortal(
            <>
              {isOwnVenue(active.exchange) ? (
                <>
                  <MarketsAccountSelect exchange={active.exchange} />
                  <ActionHint
                    text={t('markets-trade-hint', {
                      exchange: exchangeName(active.exchange),
                      symbol: marketsTicker(active.exchange, active.symbol),
                    })}
                  >
                    <MarketsTradeButton
                      label={t('markets-trade')}
                      onClick={() => goTrade(active)}
                    />
                  </ActionHint>
                </>
              ) : null}
              {/* The account's price alerts, the active window's contract
                  first (the perps chart's panel; a row opens the perps page
                  on the alert) */}
              <PriceAlertPanelButton
                boxed
                current={
                  isOwnVenue(active.exchange)
                    ? {
                        exchange: active.exchange,
                        env: alertEnvOf(envOf(active.exchange).simulated),
                        symbol: active.symbol,
                      }
                    : undefined
                }
                tick={tickOfSymbol(activeCell?.chart.market.symbol)}
                timeframe={interval}
              />
              {/* The perps chart's gear: the same settings dialog */}
              <ActionHint text={t('perp-chart-settings')}>
                <button
                  type='button'
                  aria-label={t('perp-chart-settings')}
                  onClick={() => setSettingsOpen('gear')}
                  className='ml-1 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground'
                >
                  <Settings2 className='size-4' />
                </button>
              </ActionHint>
            </>,
            endSlot,
          )
        : null}
      {settingsOpen ? (
        <TradeSettingsDialog
          initialTab={settingsOpen === 'shortcuts' ? 'shortcuts' : 'chart'}
          chart={{
            sheet: false,
            visibility: activeVisibility,
            shortcuts,
          }}
          onClose={() => {
            const from = settingsOpen;
            setSettingsOpen(null);
            if (from === 'shortcuts') shortcuts.refocus();
          }}
        />
      ) : null}
    </>
  );
}
