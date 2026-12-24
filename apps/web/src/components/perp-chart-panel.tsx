import { hasDistinctRth } from '@hoko/market-hours';
import {
  type AssetClass,
  type CandlePriceType,
  candlePriceType,
  type ExchangeId,
  type Position,
  supportsCandlePriceType,
} from '@hoko/schemas';
import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { Keyboard, Maximize2, Minimize2, Zap } from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ActionHint } from '@/components/hint';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { PerpTvChart, TV_AVAILABLE } from '@/lib/chart-edition';
import { useChartColors } from '@/lib/chart-theme';
import { LoadErrorLine, useReportLoadError } from '@/lib/load-errors';
import { multiCellOf } from '@/lib/perp-chart-width';
import { fmtSignedUsd, fmtSize, pnlRatio } from '@/lib/perp-format';
import { usePerpReplayHistory } from '@/lib/perp-orders';
import { alertEnvOf } from '@/lib/price-alerts/chart';
import { fmtPrice } from '@/lib/price-format';
import { tradFiSessionOf } from '@/lib/trading-sessions';
import { truncFixed } from '@/lib/truncate';
import type { ChartActivity } from '@/lib/vela/activity-dock';
import { publishChartBridges } from '@/lib/vela/chart-bridges';
import type { ChartGrid } from '@/lib/vela/chart-grids';
import { type LayoutSync, layoutSyncOf } from '@/lib/vela/chart-layout-sync';
import { ChartSessionMenu } from '@/lib/vela/chart-session-menu';
import { ChartShortcuts } from '@/lib/vela/chart-shortcuts';
import { ChartVisibility } from '@/lib/vela/chart-visibility';
import { compactTagsOf, useTouchTablet } from '@/lib/vela/compact-tags';
import { triggeredTpslInputs } from '@/lib/vela/order-lines';
import type { ReplayHistoryData } from '@/lib/vela/perp-vela-chart';
import { chartZone } from '@/lib/vela/provider';
import { QuickTradeOverlay } from '@/lib/vela/quick-trade-overlay';
import { useQuickTradePrefsStore } from '@/lib/vela/quick-trade-prefs';
import { ChartReplay } from '@/lib/vela/replay';
import { REPLAY_LEDGER_ENABLED } from '@/lib/vela/replay-history';
import type { ChartTimeframe } from '@/lib/vela/timeframes';
import {
  type PerpChartMode,
  usePerpCandlePriceType,
  usePerpChartLayers,
  usePerpChartMode,
  usePerpChartSession,
  usePerpChartStyle,
  usePerpDefaultTimeframe,
  useUiStore,
} from '@/stores/ui';
import { CandlePriceSelect } from './perp-candle-price-select';
import { useChartOverlayData, usePerpChartHost } from './perp-chart-host';
import { ChartLayoutSelect } from './perp-chart-layout-select';
import {
  PerpChartSettings,
  useChartLayersSync,
  useChartLayout,
  useChartPrefsSync,
  useQuickTradePrefsSync,
} from './perp-chart-settings';
import { TimeframePicker } from './perp-timeframe-picker';
import { PriceAlertPanelButton } from './price-alert-panel';
import { PlaybookButton, PlaybookSheetHost } from './trade-playbook';

/**
 * Perp candlestick panel (left column on wide screens).
 *
 * The chart overlays these kinds of **our own** data — that's what it adds
 * over the exchange's built-in chart:
 * - Buy/sell points: recent fills (read from the exchange, not the local
 *   order table — local rows hold the order price, not the fill price, and
 *   would plot a wrong point; see the comment on the server's
 *   listPerpFills);
 * - Current position: avg entry and liquidation price lines + the position
 *   card on the toolbar (side/size/PnL/leverage);
 * - Open orders: dashed lines at order prices, showing how far your orders
 *   rest from the book;
 * - TP/SL (#1021, basic chart only): one line per protection leg on the
 *   position, multi-tier ones labeled with their tier.
 *
 * Omitted entirely on small screens: on phones "order panel + order book"
 * already fills a screen; the chart would either squeeze into a slit or
 * push the book down, and at order time the book is what's needed most.
 *
 * Two charts (#599): the basic chart (Vela open-source core,
 * lib/vela/perp-vela-chart.tsx, #941) and TradingView Advanced Charts
 * (lib/tv/perp-tv-chart.tsx, via the lib/chart-edition seam), switched at
 * the right end of the toolbar, with the choice stored locally (stores/ui).
 * The interval is shared between them: whichever side you switch on, the
 * other side has the same interval. The open-source edition has no
 * TradingView (#896): the switch isn't rendered, only the basic chart.
 */

/**
 * Vela is ~1MB: loaded on demand, kept out of the perp page's first-screen
 * bundle (small screens don't render this panel at all). Until loaded, the
 * panel's own "加载中" (Loading) placeholder shows (status starts at
 * loading). The chart's locale pack (Chinese only) loads alongside it and
 * must be registered before the chart is built, see lib/vela/locale.ts.
 */
const PerpVelaChart = lazy(() =>
  Promise.all([
    import('@/lib/vela/perp-vela-chart'),
    import('@/lib/vela/locale').then((m) => m.loadVelaLocale()),
  ]).then(([m]) => ({
    default: m.PerpVelaChart,
  })),
);

// ---------- Position card ----------

/**
 * Position card: laid out in a row in the free space of the panel toolbar
 * (#600), not floating on the chart — both charts have the library's own
 * legend in the top-left (contract name + OHLC: Vela's status line,
 * TradingView's legend), which a floating card would cover.
 */
function PositionCard({
  position,
  base,
  tick,
}: {
  position: Position;
  base: string;
  tick: string | undefined;
}) {
  const long = position.side === 'long';
  const pnl = Number(position.unrealizedPnlUsd ?? position.unrealizedPnl);
  // If upstream gives no return rate, compute "PnL ÷ margin" ourselves (see
  // pnlRatio)
  const ratio = pnlRatio(position);
  return (
    <div className='flex min-w-0 items-center gap-3 overflow-hidden whitespace-nowrap text-[11px]'>
      <div className='flex shrink-0 items-center gap-2'>
        <span
          className={cn(
            'rounded px-1 py-0.25 font-semibold text-[10px]',
            long ? 'bg-up/15 text-up' : 'bg-down/15 text-down',
          )}
        >
          {long ? t('positions-long') : t('positions-short')}
        </span>
        <span className='font-mono'>
          {fmtSize(position.quantity)} {base}
        </span>
        {position.leverage ? (
          <span className='text-muted-foreground'>{position.leverage}x</span>
        ) : null}
      </div>
      <div className='flex items-center gap-3 font-mono text-[10px]'>
        <span className='text-muted-foreground'>
          {tNodes('perp-entry-v0', { v0: fmtPrice(position.entryPrice, tick) })}
        </span>
        {position.liquidationPrice ? (
          <span className='text-warning'>
            {tNodes('perp-liquidation-v0', {
              v0: fmtPrice(position.liquidationPrice, tick),
            })}
          </span>
        ) : null}
        <span className={pnl >= 0 ? 'text-up' : 'text-down'}>
          {fmtSignedUsd(pnl)}
          {ratio !== undefined
            ? ` (${ratio >= 0 ? '+' : '-'}${truncFixed(Math.abs(ratio * 100), 2)}%)`
            : ''}
        </span>
      </div>
    </div>
  );
}

/**
 * The date in "K 线最早到 …" (Candles start at …): uses the chart's own
 * time zone (daily and above use the exchange day boundary Asia/Shanghai,
 * others local time, same as chartZone); otherwise the 1D candle at
 * 2024-11-07T16:00Z would be labeled 11-07 while the chart's date axis
 * says 11-08
 */
export function fmtHistoryEdge(ts: number, timeframe: ChartTimeframe): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: chartZone(timeframe),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(ts);
}

// ---------- Panel ----------

interface PanelProps {
  exchange: ExchangeId | undefined;
  simulated: boolean | undefined;
  symbol: string;
  base: string;
  /**
   * The contract's asset class (OKX `instCategory`, #1916): with `base` it
   * picks the trading sessions of a TradFi perp (`tradFiSessionOf`).
   * Absent (Bitget, the small-screen sheet) = the base's hand table decides
   */
  assetClass?: AssetClass;
  /**
   * The contract's minimum price increment: decimals of the price axis and
   * position card follow it
   */
  tick: string | undefined;
  /**
   * Chart expanded to the whole middle area (layout controlled by the page,
   * see PerpsPage's chartExpanded)
   */
  expanded: boolean;
  /**
   * `auto` = the split layout expanded / restored the page itself (see
   * autoExpanded); the page remembers only the user's own toggles (#1763)
   */
  onToggleExpanded: (auto?: boolean) => void;
  /**
   * On-chart resting orders (right-click and the price-axis ⊕, #1154: Buy /
   * Sell Limit, Buy / Sell Stop; by touch a long-press pins a price, #1161).
   * Only pages hosting an order panel provide it (the order takes the
   * panel's current margin mode / leverage); absent = no entry shows these
   * items. The small-screen chart page gives it too: it opens over the perp
   * page, whose order panel stays mounted underneath
   */
  limitOrders?: boolean;
  /**
   * `sheet` = small-screen full-page chart (perp-chart-sheet.tsx): always
   * Vela (no TradingView even in the hosted edition; that switch is
   * desktop-only); full-bleed without card borders; toolbar keeps only
   * interval and landscape expand; on-chart trading is off — order lines
   * are drawn as read-only resting-order lines. Why off: on touch, dragging
   * a 1px line and panning the chart are the same gesture, and × is too
   * small to hit accurately; "half-working" is worse than not working, and
   * the small-screen chart page has no order panel to prefill anyway
   */
  variant?: 'sheet';
  /**
   * The small-screen chart page is in fake landscape (CSS rotation): passed
   * to the chart for pointer coordinate conversion (#949)
   */
  rotated?: boolean;
  /**
   * The chart shows more than one cell (#1707): the page drops its 1440px
   * cap while expanded. Only the basic chart reports true — TradingView
   * mode doesn't split, and the basic chart withdraws its report when it
   * unmounts (mode switch), so the page never reads `layout:v1` itself
   */
  onMultiCellChange?: (multi: boolean) => void;
  /**
   * Rendered at the start of the panel's top row, before the position card:
   * the page's ticker (contract picker, last price, stats) while the expanded
   * chart in the auto-hide top-bar mode (desktop / iPad, browser or
   * installed app, #1767) has taken the ticker bar's place. Desktop only
   */
  toolbarLead?: React.ReactNode;
  /**
   * Large "模拟盘" (Demo) line in the basic chart's background watermark
   * (#1753): the page sets it while the venue row with its demo badge is
   * hidden (the auto-hide mode's expanded chart) and the account is a demo
   * one
   */
  demoWatermark?: boolean;
  /**
   * Small-screen chart page, portrait: the chart is made taller (the page
   * drops its stats rows), toggled from the time axis corner
   * (axis-corner-button.tsx). Sheet only; absent = no button
   */
  tall?: { on: boolean; onToggle: () => void };
  /**
   * The page's orders / positions window over the expanded chart: its
   * button on the basic chart's drawing toolbar and where to place it.
   * TradingView mode ignores it (no toolbar of ours to put a button on)
   */
  activity?: ChartActivity;
}

function PerpBasicChart({
  exchange,
  simulated,
  symbol,
  base,
  assetClass,
  tick,
  expanded,
  onToggleExpanded,
  timeframe,
  onTimeframeChange,
  modeSwitch,
  limitOrders = false,
  variant,
  rotated,
  onMultiCellChange,
  toolbarLead,
  demoWatermark,
  tall,
  activity,
}: PanelProps & {
  timeframe: ChartTimeframe;
  onTimeframeChange: (v: ChartTimeframe) => void;
  modeSwitch: React.ReactNode;
}) {
  const colors = useChartColors();
  const priceStyle = usePerpChartStyle();
  const sheet = variant === 'sheet';
  /** The underlying's market hours (#1917); the table's own object, stable */
  const tradFiSession = tradFiSessionOf({ assetClass, base });
  /**
   * Cell 1's RTH / ETH (#1919): follows the account (`prefs:v1`), one value
   * for every TradFi contract
   */
  const chartSession = usePerpChartSession();
  const setChartSession = useUiStore((s) => s.setPerpChartSession);
  /**
   * The small-screen chart's RTH / ETH entry (#1919): Vela's touch bar has
   * none, so it goes on our toolbar next to the price select. Not in fake
   * landscape (the dropdown portals to body and would appear sideways, same
   * as the price select); desktop's is the chart's bottom-right corner
   * (PerpVelaChart)
   */
  const sessionMenu =
    sheet && !rotated && tradFiSession && hasDistinctRth(tradFiSession) ? (
      <ChartSessionMenu
        variant='toolbar'
        futures={tradFiSession.futures === true}
        value={chartSession}
        onChange={setChartSession}
      />
    ) : null;
  /**
   * Compact price tags (#1661 → #1705): one switch for the text every host
   * builds and for the layer's row height / hit areas (`compactTags`), so
   * the two can never disagree. Cell 1's width comes from the chart
   * (`onMainNarrowChange`); a touch tablet (iPad-sized screen, #1709) is
   * compact at any width, a large touch screen only when cell 1 is narrow
   */
  const touchTablet = useTouchTablet();
  const [mainNarrow, setMainNarrow] = useState(false);
  const compact = compactTagsOf({ sheet, touchTablet, mainNarrow });
  const setPriceStyle = useUiStore((s) => s.setPerpChartStyle);
  /**
   * Candle price basis (#1054): what's stored is the user's choice (follows
   * the account); what's used is narrowed per exchange — unsupported
   * exchanges draw by trade price and don't list it in the dropdown, while
   * the stored value is untouched (switching back to OKX / Bitget still
   * gives mark / index price)
   */
  const storedPriceType = usePerpCandlePriceType();
  const setPriceType = useUiStore((s) => s.setPerpCandlePriceType);
  const priceOptions = useMemo(
    () =>
      exchange === undefined
        ? (['last'] as CandlePriceType[])
        : candlePriceType.options.filter((v) =>
            supportsCandlePriceType(exchange, v),
          ),
    [exchange],
  );
  const priceType = priceOptions.includes(storedPriceType)
    ? storedPriceType
    : 'last';
  /**
   * Not shown when only the trade price exists. Also not shown in fake
   * landscape (CSS 90° rotation): Radix's dropdown portals to body and is
   * placed against the unrotated viewport, so it'd appear sideways (same as
   * the interval dropdown and settings drawer there)
   */
  const priceSelect =
    priceOptions.length > 1 && !(sheet && rotated) ? (
      <CandlePriceSelect
        value={priceType}
        options={priceOptions}
        onChange={setPriceType}
      />
    ) : null;
  const setLayer = useUiStore((s) => s.setPerpChartLayer);
  useChartLayersSync();
  useQuickTradePrefsSync();
  const quickTrade = useQuickTradePrefsStore((s) => s.prefs.enabled);
  /**
   * Small screens offer quick trade in portrait only: the landscape chart
   * wants the whole screen, and in fake landscape (CSS 90° rotation) the
   * confirm dialog portals to body and appears sideways (same reason the
   * contract dropdown and settings drawer aren't offered there)
   */
  /**
   * Bar replay (#1251), desktop chart only: the chart drives it; the panel
   * keeps the session to take the quick trade overlay and any unconfirmed
   * draft line off while it runs (past candles, present orders) — on cell 1
   * only: replaying another cell of a split layout leaves trading live
   * (#1710, `tradingLocked`)
   */
  const [replay] = useState(() => new ChartReplay());
  const replayLocked = useSyncExternalStore(
    replay.subscribe,
    () => !sheet && replay.tradingLocked(),
  );
  const quickTradeHere =
    quickTrade &&
    exchange !== undefined &&
    (!sheet || !expanded) &&
    !replayLocked;
  /** This contract's lines, orders and dialogs (perp-chart-host.tsx) */
  const host = usePerpChartHost({
    exchange,
    simulated,
    symbol,
    base,
    tick,
    sheet,
    compact,
    priceType,
    popover: quickTradeHere,
    replayLocked,
    limitOrders,
  });
  const { position, layers } = host;
  /**
   * Replay history (#1252): while replaying, the account's fills and lot
   * ledger from the tape's oldest bar on; the chart draws them up to the
   * cursor. Follows the same toggles as the live layers (fills, positions).
   * Drawn in cell 1's overlay, the only cell with one, so not loaded while
   * another cell replays (#1710)
   */
  const replayFirst = useSyncExternalStore(replay.subscribe, () => {
    const s = replay.snapshot();
    return !sheet && s.active && s.main ? s.first : null;
  });
  const { fillsQ: replayFillsQ, lotsQ: replayLotsQ } = usePerpReplayHistory(
    exchange,
    symbol,
    replayFirst ?? undefined,
  );
  const replayHistory = useMemo((): ReplayHistoryData | undefined => {
    if (replayFirst === null) return undefined;
    const f = replayFillsQ.data;
    const l = replayLotsQ.data;
    const errors: string[] = [];
    if (layers.fills && (replayFillsQ.isError || f?.error)) {
      errors.push(t('perp-failed-load-fills'));
    }
    const ledger = layers.positions && REPLAY_LEDGER_ENABLED;
    if (ledger && (replayLotsQ.isError || l?.error)) {
      errors.push(t('perp-failed-load-replay-lots'));
    }
    return {
      fills: layers.fills && f && !f.error ? f.fills : undefined,
      fillsTruncated: f?.truncated ?? false,
      lots: ledger && l && !l.error ? l.lots : undefined,
      lotsTruncated: l?.truncated ?? false,
      ledgerStartTs: l?.ledgerStartTs,
      errors,
    };
  }, [
    replayFirst,
    replayFillsQ.data,
    replayFillsQ.isError,
    replayLotsQ.data,
    replayLotsQ.isError,
    layers.fills,
    layers.positions,
  ]);
  /**
   * First-screen candle status, reported by the chart component (Vela
   * swallows fetch failures into an empty chart; see lib/vela/provider)
   */
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  /**
   * Retry = rebuild the whole chart: Vela's setMarket for the same contract
   * and interval is a no-op
   */
  const [reloadKey, setReloadKey] = useState(0);
  // Bridge between the drawer's "指标" (Indicators) / "画线" (Drawings)
  // toggles and the chart: both are children of this panel
  const [visibility] = useState(() => new ChartVisibility());
  const [shortcuts] = useState(() => new ChartShortcuts());
  // The order panel's trade settings gear opens the same dialog as this
  // panel's, and its chart rows / shortcuts button need these two (#1817)
  useEffect(
    () => publishChartBridges({ visibility, shortcuts }),
    [visibility, shortcuts],
  );
  const retry = useCallback(() => setReloadKey((k) => k + 1), []);
  useReportLoadError('perps-candles', t('perp-chart'), {
    isError: status === 'error',
    refetch: retry,
  });
  /**
   * Open time of the earliest candle once history paging hits the end and
   * blank space shows on the left (reported by the chart component): label
   * "K 线最早到 …" (Candles start at …), otherwise that blank looks like it's
   * still loading (in the field: Bitget demo trading 1D only starts from
   * 2024-11-07)
   */
  const [historyEdge, setHistoryEdge] = useState<number | null>(null);
  /**
   * Split layout (#1689), following the account (#1691, `layout:v1`): the
   * saved copy is read from the local cache at once and swapped for the
   * server's. The small-screen chart is one chart and only reads it (never
   * writes: it must not wipe the desktop layout)
   */
  const [layoutDoc, setLayoutDoc] = useChartLayout(sheet);
  /**
   * The grid the menu picked. Not just `layoutDoc.layout`: the saved copy
   * changes once the chart has applied the pick and reported the whole
   * layout (its cells, slots, weights) back
   */
  const [grid, setGrid] = useState<ChartGrid>(() => layoutDoc.layout);
  /**
   * The layout menu's "Sync in layout" switches (#1717). Held here like
   * `grid`: the chart applies a toggle and reports the layout back with
   * them (read off Vela's links), and a saved copy arriving brings them
   * along (the effect below)
   */
  const [layoutSync, setLayoutSync] = useState<LayoutSync>(() =>
    layoutSyncOf(layoutDoc),
  );
  const saved = layoutSyncOf(layoutDoc);
  const savedCrosshair = saved.crosshair;
  const savedDateRange = saved.dateRange;
  useEffect(() => {
    setLayoutSync((cur) =>
      cur.crosshair === savedCrosshair && cur.dateRange === savedDateRange
        ? cur
        : { crosshair: savedCrosshair, dateRange: savedDateRange },
    );
  }, [savedCrosshair, savedDateRange]);
  /**
   * The split itself expanded the chart (Discussion #1688: several charts
   * need the room). Going back to one chart restores the page only when
   * that is still the expansion the split made: a user who toggled expand
   * by hand since (or had expanded before splitting) keeps their choice
   */
  const autoExpanded = useRef(false);
  const changeGrid = (next: ChartGrid) => {
    setGrid(next);
    if (sheet) return;
    if (next !== '1') {
      if (!expanded) {
        autoExpanded.current = true;
        onToggleExpanded(true);
      }
    } else if (autoExpanded.current) {
      autoExpanded.current = false;
      if (expanded) onToggleExpanded(true);
    }
  };
  const toggleExpandedByHand = () => {
    autoExpanded.current = false;
    onToggleExpanded();
  };
  /**
   * A saved layout arriving (the cached one at mount, the server's later)
   * goes through the same path as a pick, so a restored split expands the
   * chart like picking it does. The chart's own report of a pick already
   * matches `grid` and changes nothing here
   */
  const savedGrid = layoutDoc.layout;
  const restoredGrid = useRef<ChartGrid>('1');
  const multiCell = multiCellOf(grid, sheet);
  useEffect(() => {
    onMultiCellChange?.(multiCell);
  }, [multiCell, onMultiCellChange]);
  // Separate from the report above: a cleanup there would also fire on every
  // 1 ↔ multi flip. This one runs only on unmount (switching to TradingView,
  // a small screen), when no basic chart is left to be split
  useEffect(() => () => onMultiCellChange?.(false), [onMultiCellChange]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: changeGrid is recreated each render; only a new saved grid matters
  useEffect(() => {
    if (restoredGrid.current === savedGrid) return;
    restoredGrid.current = savedGrid;
    if (savedGrid !== grid || (savedGrid !== '1' && !expanded)) {
      changeGrid(savedGrid);
    }
  }, [savedGrid]);
  /**
   * Interval buttons: on desktop rendered at the very front of Vela's top
   * bar (same row as chart type and Indicators, where users wanted it;
   * portaled in via PerpVelaChart's topbarStart); the small-screen chart
   * page's touch layout has no top bar, so they stay on the panel's own
   * toolbar.
   * A render function: in a split layout the top bar's buttons show and
   * switch the active cell's interval, which is the page's only for cell 1
   * (#1690, PerpVelaChart decides)
   */
  const renderPicker = (
    value: ChartTimeframe,
    onChange: (tf: ChartTimeframe) => void,
  ) => (
    <TimeframePicker
      value={value}
      onChange={onChange}
      dropdown={!(sheet && rotated)}
    />
  );
  // Price alert panel (#2024): every alert, this chart's group first
  const alertBell = (
    <PriceAlertPanelButton
      sheet={sheet}
      current={
        exchange !== undefined && simulated !== undefined
          ? { exchange, env: alertEnvOf(simulated), symbol }
          : undefined
      }
      tick={tick}
      timeframe={timeframe}
    />
  );
  return (
    <div
      className={cn(
        // hoko-no-touch-select: no iOS long-press selection / Look Up menu on
        // the toolbar and chart (#2099, index.css)
        'hoko-no-touch-select flex h-full flex-col overflow-hidden bg-card',
        !sheet && 'rounded-lg border border-input',
      )}
    >
      <div className='flex items-center gap-2 border-border border-b px-3 py-1.5'>
        {sheet ? renderPicker(timeframe, onTimeframeChange) : null}
        {/* Small screens have no "基础图表 / TradingView" switch; placed
            next to the interval */}
        {sheet ? priceSelect : null}
        {sessionMenu}

        {sheet ? null : toolbarLead}
        {position && !sheet ? (
          <PositionCard position={position} base={base} tick={tick} />
        ) : null}

        {sheet ? (
          // Small screens: no keyboard, no mouse hover, so neither legend nor
          // ⌨ hint; only landscape expand (same as the button at the right
          // end of the TradingView toolbar). In landscape even that's hidden:
          // exiting is only via the top-right ×, or turning the phone back
          // upright (real landscape)
          expanded ? (
            // Landscape: only settings in the top-right (#1050). In fake
            // landscape (CSS 90° rotation) the drawer portals to body and is
            // placed against the unrotated viewport, appearing sideways in
            // portrait orientation — so not shown there, same as the
            // contract dropdown (reason in perp-chart-sheet)
            rotated ? null : (
              <div className='ml-auto flex shrink-0 items-center gap-3 text-muted-foreground'>
                {alertBell}
                <PerpChartSettings
                  sheet
                  visibility={visibility}
                  shortcuts={shortcuts}
                />
              </div>
            )
          ) : (
            <div className='ml-auto flex shrink-0 items-center gap-3 text-muted-foreground'>
              <PlaybookButton size={14} />
              {quickTradeHere ? <QuickTradeToggleButton size={14} /> : null}
              {alertBell}
              <PerpChartSettings
                sheet
                visibility={visibility}
                shortcuts={shortcuts}
              />
              <ExpandButton
                expanded={expanded}
                onToggle={() => onToggleExpanded()}
              />
            </div>
          )
        ) : (
          /*
           * Keyboard hint + chart settings + expand + mode switch. There used
           * to be a three-item legend here, "我的成交 / 开仓价 / 我的挂单" (My
           * fills / Entry price / My orders) (explaining colors in the
           * lightweight-charts era); #1009's settings drawer gives every
           * layer a name, description and toggle, while the legend was
           * incomplete (missing breakeven price, high / low), showed even
           * with layers off, and only appeared at viewports ≥1536px; #1019
           * removed it.
           */
          <div className='ml-auto flex shrink-0 items-center gap-3 text-[10px] text-faint'>
            {/* Trade playbook (#2083): the user's rules beside the chart */}
            <PlaybookButton size={12} />
            {/* Opens what `?` opens: the trade settings dialog's 快捷键
                (Shortcuts) tab (#1820), which lists every binding and
                rebinds them (#1809) — see chart-shortcuts.ts */}
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type='button'
                  aria-label={t('perp-keyboard-shortcuts')}
                  className='tap-area hover:text-foreground'
                  onClick={() => shortcuts.open()}
                >
                  <Keyboard size={12} />
                </button>
              </TooltipTrigger>
              <TooltipContent side='left'>
                {t('perp-keyboard-shortcuts')}
              </TooltipContent>
            </Tooltip>
            {quickTradeHere ? <QuickTradeToggleButton size={12} /> : null}
            {alertBell}
            <PerpChartSettings visibility={visibility} shortcuts={shortcuts} />
            <ChartLayoutSelect
              value={grid}
              onChange={changeGrid}
              sync={layoutSync}
              onSyncChange={setLayoutSync}
            />
            <ExpandButton expanded={expanded} onToggle={toggleExpandedByHand} />
            {/* Candle price basis sits before the chart mode switch (not in
                TradingView mode: that side still uses the trade price) */}
            {priceSelect}
            {modeSwitch}
          </div>
        )}
      </div>

      {/* Small screens: a bottom sheet. The desktop window / docked column
          belongs to the page's chart column (PlaybookDesktopHost), shared by
          both chart modes */}
      {sheet ? <PlaybookSheetHost /> : null}

      <div className={cn('relative flex-1', !sheet && 'min-h-70')}>
        {exchange !== undefined && simulated !== undefined ? (
          <Suspense fallback={null}>
            <PerpVelaChart
              key={reloadKey}
              positionDefaults={host.positionDefaults}
              positionOneClick={host.positionOneClick}
              exchange={exchange}
              simulated={simulated}
              priceType={priceType}
              symbol={symbol}
              tick={tick}
              tradFiSession={tradFiSession}
              session={chartSession}
              onSessionChange={setChartSession}
              timeframe={timeframe}
              onTimeframeChange={onTimeframeChange}
              priceStyle={priceStyle}
              onPriceStyleChange={setPriceStyle}
              highLow={layers.highLow}
              visibility={visibility}
              shortcuts={shortcuts}
              activity={activity}
              replay={replay}
              replayHistory={replayHistory}
              symbolWatermark={layers.symbolWatermark}
              onSymbolWatermarkChange={(on) => setLayer('symbolWatermark', on)}
              bidAskLabels={layers.bidAskLabels}
              bidAskLines={layers.bidAskLines}
              onBidAskChange={(shown) => {
                setLayer('bidAskLabels', shown.labels);
                setLayer('bidAskLines', shown.lines);
              }}
              demoWatermark={demoWatermark}
              paperWatermark={layers.paperWatermark}
              colors={colors}
              onStatus={setStatus}
              onNeedsReload={retry}
              onHistoryEdge={setHistoryEdge}
              {...(sheet
                ? {}
                : {
                    topbarStart: renderPicker,
                    onMainNarrowChange: setMainNarrow,
                    layout: grid,
                    layoutDoc,
                    onLayoutDocChange: setLayoutDoc,
                    layoutSync,
                  })}
              compactTags={compact}
              {...host.chart}
              {...(sheet
                ? {
                    touchLayout: true,
                    rotatedFrame: rotated === true,
                    // sheet's expanded means landscape (perp-chart-sheet
                    // passes landscape)
                    touchBarHidden: expanded,
                    // Portrait only: landscape already gives the candles
                    // the whole screen
                    ...(tall && !expanded
                      ? {
                          axisCorner: {
                            tall: tall.on,
                            onToggle: tall.onToggle,
                          },
                        }
                      : {}),
                  }
                : {})}
            />
          </Suspense>
        ) : null}
        {/* Quick trade overlay (#1040): desktop only, shown only when
            enabled in the settings drawer; the body portals to body (so it
            can be dragged off the chart), only a size-container anchor
            stays here; the small-screen portrait one is pinned below */}
        {!sheet && quickTradeHere ? (
          <QuickTradeOverlay exchange={exchange} symbol={symbol} />
        ) : null}
        {status === 'error' ? (
          <div className='absolute inset-0 z-10 flex items-center justify-center bg-card/80 px-4 text-center'>
            <LoadErrorLine
              label={t('perp-chart-unavailable-right-now')}
              onRetry={retry}
            />
          </div>
        ) : status === 'loading' ? (
          <div className='pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-muted-foreground text-xs'>
            {t('perp-loading-chart')}
          </div>
        ) : historyEdge !== null ? (
          // Reached the end: centered above the time axis, not covering the
          // top-left legend or the bottom-left attribution
          <div className='pointer-events-none absolute bottom-8 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded bg-card/90 px-2 py-0.5 text-[10px] text-muted-foreground'>
            {t('perp-chart-history-starts-v0', {
              v0: fmtHistoryEdge(historyEdge, timeframe),
            })}
          </div>
        ) : null}
      </div>
      {/* Small-screen portrait quick trade: pinned under the chart (below
          Vela's touch bar), in document flow, not covering the candles */}
      {sheet && quickTradeHere ? (
        <QuickTradeOverlay exchange={exchange} symbol={symbol} docked />
      ) : null}
      {host.overlays}
    </div>
  );
}

// ---------- Switching between the two charts ----------

/**
 * Placeholder while the TradingView integration chunk (lazy in
 * lib/chart-edition.ts) loads. Its class names are identical to
 * PerpTvChart's first frame (before the library mounts), so once the chunk
 * arrives it draws the same "加载中" (Loading), and the component swap is
 * invisible.
 */
export function TvChartFallback() {
  return (
    <div className='relative min-h-70 flex-1'>
      <div className='pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground text-xs'>
        {t('perp-loading-chart')}
      </div>
    </div>
  );
}

/**
 * Quick trade collapse / expand (decided by the user 2026-10-18): after the
 * overlay's × collapses it, it's expanded from here, no longer leaving a
 * floating icon on the canvas — the canvas has no corner that's always
 * empty, and an icon would sooner or later cover a price tag or an order
 * line's ×; on small screens it would also fight the chart-panning gesture.
 * On the chart toolbar on both desktop and small screens, the same button.
 * "Whether quick trade exists" is still only toggled in settings; this
 * button appears only while that toggle is on. Highlighted = expanded
 */
function QuickTradeToggleButton({ size }: { size: number }) {
  const minimized = useQuickTradePrefsStore((s) => s.prefs.minimized);
  const setMinimized = useQuickTradePrefsStore((s) => s.setMinimized);
  const label = minimized ? t('perp-quick-expand') : t('perp-quick-collapse');
  return (
    <ActionHint text={label}>
      <button
        type='button'
        onClick={() => setMinimized(!minimized)}
        aria-label={label}
        aria-pressed={!minimized}
        className={cn(
          'tap-area hover:text-foreground',
          !minimized && 'text-primary',
        )}
      >
        <Zap size={size} />
      </button>
    </ActionHint>
  );
}

/**
 * Expand / restore on the basic chart toolbar (in TradingView mode the
 * button in its top bar does the same)
 */
function ExpandButton({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle: () => void;
}) {
  const label = expanded
    ? t('perp-restore-layout-esc')
    : t('perp-expand-chart');
  return (
    <ActionHint text={label}>
      <button
        type='button'
        onClick={onToggle}
        aria-label={label}
        className='tap-area hover:text-foreground'
      >
        {expanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
      </button>
    </ActionHint>
  );
}

/**
 * The "基础图表 / TradingView" (Basic chart / TradingView) switch at the
 * right end of the toolbar. In the same position in both modes, so
 * switching away and back doesn't mean hunting for the button.
 */
function ChartModeSwitch({
  mode,
  onChange,
}: {
  mode: PerpChartMode;
  onChange: (m: PerpChartMode) => void;
}) {
  const items: { value: PerpChartMode; label: string }[] = [
    { value: 'basic', label: t('perp-basic-chart') },
    // Product name isn't translated
    { value: 'tv', label: 'TradingView' },
  ];
  return (
    <fieldset
      aria-label={t('perp-chart-style')}
      className='flex shrink-0 items-center gap-0.5 rounded border border-border p-0.5'
    >
      {items.map((it) => (
        <button
          key={it.value}
          type='button'
          aria-pressed={mode === it.value}
          onClick={() => onChange(it.value)}
          className={cn(
            'rounded px-1.5 py-0.25 text-[10px]',
            mode === it.value
              ? 'bg-secondary font-semibold text-foreground'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {it.label}
        </button>
      ))}
    </fieldset>
  );
}

/**
 * The chart's current interval: on open it's the user's default interval
 * (#1027, "设为默认" (Set as default) in the interval dropdown); afterwards
 * the session keeps whatever the user switched to — switching intervals
 * doesn't change the default, so a quick look at another interval doesn't
 * affect the next open.
 *
 * If the default changes before the user has switched (the server copy just
 * arrived, or the default was changed in the dropdown), follow it: the page
 * first draws from the local cache, and on a new device local is 15m while
 * the account has 1H — once fetched it should land on 1H
 */
function useDefaultTimeframe(): [ChartTimeframe, (tf: ChartTimeframe) => void] {
  const fallback = usePerpDefaultTimeframe();
  const [timeframe, setTimeframe] = useState<ChartTimeframe>(fallback);
  const touched = useRef(false);
  const current = useRef(timeframe);
  current.current = timeframe;
  useEffect(() => {
    if (!touched.current) setTimeframe(fallback);
  }, [fallback]);
  const change = useCallback((tf: ChartTimeframe) => {
    // The chart reporting "switched to the current interval" (TradingView
    // reports once when building) doesn't count as a user switch
    if (tf === current.current) return;
    touched.current = true;
    setTimeframe(tf);
  }, []);
  return [timeframe, change];
}

export function PerpChartPanel(props: PanelProps) {
  // Default interval / chart type / pinned intervals follow the account;
  // mounted at this level so the default interval also syncs in TradingView
  // mode
  useChartPrefsSync();
  const mode = usePerpChartMode();
  const setMode = useUiStore((s) => s.setPerpChartMode);
  // Interval lifted to this level: shared by both charts, not lost when
  // switching modes. Derived intervals (#964) work in both: the basic chart
  // aggregates them in its provider, TradingView in its datafeed (custom
  // intervals added in its own menu come back here too, 2026-10-21)
  const [timeframe, setTimeframe] = useDefaultTimeframe();
  // The "合约 · 周期" (contract · interval) watermark toggle lives in the basic
  // chart's settings drawer; TradingView follows the same layer
  const { symbolWatermark, paperWatermark } = usePerpChartLayers();
  const setLayer = useUiStore((s) => s.setPerpChartLayer);
  // Builds without TradingView (open-source edition) don't even show the
  // switch: a switch with one option is noise
  const modeSwitch = TV_AVAILABLE ? (
    <ChartModeSwitch mode={mode} onChange={setMode} />
  ) : null;
  const { exchange, simulated } = props;
  // Overlay data for TradingView mode; the basic chart fetches its own (same
  // query keys, same cache)
  const overlay = useChartOverlayData(
    mode === 'tv' && props.variant !== 'sheet' ? exchange : undefined,
    props.symbol,
    props.tick,
  );
  // Orders the exchange placed for a triggered limit TP / SL (read-only,
  // same as the basic chart's order layer)
  const triggeredOrders = useMemo(
    () => triggeredTpslInputs(overlay.positions),
    [overlay.positions],
  );

  if (mode === 'tv' && PerpTvChart && props.variant !== 'sheet') {
    return (
      <div className='flex h-full flex-col overflow-hidden rounded-lg border border-input bg-card'>
        {/* TradingView has its own toolbar for interval, indicators and
            drawings; only the switch stays here, height aligned with the
            basic chart's toolbar */}
        <div className='flex items-center gap-2 border-border border-b px-3 py-1.5'>
          {props.toolbarLead}
          {overlay.position ? (
            <PositionCard
              position={overlay.position}
              base={props.base}
              tick={props.tick}
            />
          ) : null}
          <div className='ml-auto flex shrink-0 items-center gap-3 text-[10px] text-faint'>
            {/* Trade playbook (#2084): same button as the basic chart's;
                the panel's host is the page's, not this toolbar's */}
            <PlaybookButton size={12} />
            {modeSwitch}
          </div>
        </div>
        {exchange !== undefined && simulated !== undefined ? (
          <Suspense fallback={<TvChartFallback />}>
            <PerpTvChart
              exchange={exchange}
              simulated={simulated}
              symbol={props.symbol}
              tick={props.tick}
              interval={timeframe}
              onIntervalChange={setTimeframe}
              onFallback={() => setMode('basic')}
              expanded={props.expanded}
              onToggleExpanded={props.onToggleExpanded}
              fills={overlay.fills}
              levels={overlay.levels}
              protection={overlay.protection}
              orders={overlay.openOrders}
              triggeredOrders={triggeredOrders}
              planOrders={overlay.planOrders}
              base={props.base}
              symbolWatermark={symbolWatermark}
              paperWatermark={paperWatermark}
              onSymbolWatermarkChange={(on) => setLayer('symbolWatermark', on)}
            />
          </Suspense>
        ) : (
          <div className='flex min-h-70 flex-1 items-center justify-center text-muted-foreground text-xs'>
            {t('perp-loading-chart')}
          </div>
        )}
      </div>
    );
  }
  return (
    <PerpBasicChart
      {...props}
      timeframe={timeframe}
      onTimeframeChange={setTimeframe}
      modeSwitch={modeSwitch}
    />
  );
}
