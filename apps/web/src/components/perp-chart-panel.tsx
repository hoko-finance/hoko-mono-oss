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
import { toast } from 'react-toastify';
import { ActionHint } from '@/components/hint';
import { useScopedState } from '@/hooks/use-scoped-state';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { useActivityTriggerOrders } from '@/lib/activity';
import { PerpTvChart, TV_AVAILABLE } from '@/lib/chart-edition';
import {
  BREAKEVEN_KEY_PREFIX,
  ofTradeAccount,
  priceLevels,
  protectionLevels,
} from '@/lib/chart-overlays';
import { useChartColors } from '@/lib/chart-theme';
import { needsConfirmNow, useNeedsConfirm } from '@/lib/confirm-prefs';
import {
  LADDER_NEXT_KEY_PREFIX,
  ladderPreviewText,
} from '@/lib/ladder-preview';
import { LoadErrorLine, useReportLoadError } from '@/lib/load-errors';
import { useOrdersFilledAwaitingSync } from '@/lib/order-fill-sync';
import { multiCellOf } from '@/lib/perp-chart-width';
import {
  fmtSignedUsd,
  fmtSize,
  parsePerpSymbol,
  pnlRatio,
} from '@/lib/perp-format';
import { lossLegsBlockText, lossPickPlan } from '@/lib/perp-loss-sizing';
import { usePerpTrackPrices } from '@/lib/perp-market';
import {
  usePerpAccount,
  usePerpFills,
  usePerpInstrument,
  usePerpOpenOrders,
  usePerpPositions,
  usePerpReplayHistory,
  usePerpTakerFeeRate,
} from '@/lib/perp-orders';
import { alertEnvOf } from '@/lib/price-alerts/chart';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import { legCancellable } from '@/lib/protection-cancel';
import { useTradeAccountId } from '@/lib/trade-account';
import { useDraftRisk, useLossFill, useSlippagePct } from '@/lib/trade-prefs';
import { tradFiSessionOf } from '@/lib/trading-sessions';
import { truncFixed } from '@/lib/truncate';
import { hasFillHistory } from '@/lib/vela/chart-body-menu-host';
import { publishChartBridges } from '@/lib/vela/chart-bridges';
import type { ChartGrid } from '@/lib/vela/chart-grids';
import { type LayoutSync, layoutSyncOf } from '@/lib/vela/chart-layout-sync';
import { ChartSessionMenu } from '@/lib/vela/chart-session-menu';
import { ChartShortcuts } from '@/lib/vela/chart-shortcuts';
import { ChartVisibility } from '@/lib/vela/chart-visibility';
import { compactTagsOf, useTouchTablet } from '@/lib/vela/compact-tags';
import {
  draftMargin,
  exceedsMaxOpen,
  lossUnitDraftLegs,
  marginShortText,
  marginText,
  riskSizedQty,
} from '@/lib/vela/draft-risk';
import { withDraftLeg } from '@/lib/vela/draft-tpsl';
import { isInflightButton } from '@/lib/vela/inflight-tpsl';
import { isLayerLevel, levelLineDraws } from '@/lib/vela/level-lines';
import { snapPriceToTick, truncPriceToTick } from '@/lib/vela/order-lines';
import type {
  LineActionCallbacks,
  ReplayHistoryData,
} from '@/lib/vela/perp-vela-chart';
import {
  DRAFT_CONFIRM,
  DRAFT_DISCARD,
  draftPickLine,
  isDraftKey,
  type PickOrder,
  type PickSizeText,
  pickOrderText,
  pickRefusalLive,
} from '@/lib/vela/pick-orders';
import {
  chartPlanOrders,
  planOfLineKey,
  planOfTpslLineKey,
  planTpslSideOfButton,
} from '@/lib/vela/plan-lines';
import { positionDefaultProps } from '@/lib/vela/position-defaults';
import { positionOfEntryKey, REVERSE_BUTTON } from '@/lib/vela/position-lines';
import type { PositionOneClickRisk } from '@/lib/vela/position-one-click';
import {
  marketRefusal,
  onTickPrice,
  type PositionTool,
  positionOrderKinds,
  positionPickOrder,
  positionTpsl,
} from '@/lib/vela/position-order';
import type { PositionOrderEntry } from '@/lib/vela/position-order-menu';
import { chartZone } from '@/lib/vela/provider';
import { useQuickTradeForm } from '@/lib/vela/quick-trade-bridge';
import { QuickTradeOverlay } from '@/lib/vela/quick-trade-overlay';
import { useQuickTradePrefsStore } from '@/lib/vela/quick-trade-prefs';
import {
  pickPopoverShown,
  quickQtyOfBase,
  quickQtyText,
  usePickLossAmount,
  usePickLossUnit,
  usePickQuickQty,
  useQuickTradeQtyStore,
} from '@/lib/vela/quick-trade-qty';
import { useQuickTradeSizing } from '@/lib/vela/quick-trade-sizing';
import { ChartReplay } from '@/lib/vela/replay';
import { REPLAY_LEDGER_ENABLED } from '@/lib/vela/replay-history';
import {
  type TapMenuItem,
  tapMenuItems,
  tapMenuOpens,
} from '@/lib/vela/tap-menu';
import type { ChartTimeframe } from '@/lib/vela/timeframes';
import { positionHasLeg } from '@/lib/vela/tpsl-drag';
import { DRAG_SPLIT_BUTTON } from '@/lib/vela/tpsl-split-drag';
import {
  type PerpChartMode,
  usePerpCandlePriceType,
  usePerpChartLayers,
  usePerpChartMode,
  usePerpChartSession,
  usePerpChartSessionStore,
  usePerpChartStyle,
  usePerpDefaultTimeframe,
  useUiStore,
  withTradingHidden,
} from '@/stores/ui';
import { CandlePriceSelect } from './perp-candle-price-select';
import { useChartDraftSlCost } from './perp-chart-draft-sl-cost';
import { useChartDraftTpsl } from './perp-chart-draft-tpsl';
import { useChartInflightTpsl } from './perp-chart-inflight-tpsl';
import { ChartLayoutSelect } from './perp-chart-layout-select';
import { useChartPlanInfo, useChartPositionInfo } from './perp-chart-line-info';
import { type ChartPick, ChartPickOrder } from './perp-chart-pick-order';
import { useChartPlanOrders } from './perp-chart-plan-orders';
import { useChartPositionActions } from './perp-chart-position-actions';
import { ChartPositionMarket } from './perp-chart-position-market';
import {
  PerpChartSettings,
  useChartLayersSync,
  useChartLayout,
  useChartPrefsSync,
  useQuickTradePrefsSync,
} from './perp-chart-settings';
import { ChartTapMenu } from './perp-chart-tap-menu';
import { useChartTpslAmend } from './perp-chart-tpsl-amend';
import { useChartTpslCancel } from './perp-chart-tpsl-cancel';
import { useChartTpslDrag } from './perp-chart-tpsl-drag';
import { useChartTpslPnl } from './perp-chart-tpsl-pnl';
import { useChartTpslSplit } from './perp-chart-tpsl-split';
import { useChartTrading } from './perp-chart-trading';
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

/**
 * Empty list passed when a layer is off: a module-level constant, so each
 * render doesn't create a new array and trigger a chart redraw
 */
const NO_ORDER_LINES: never[] = [];
const NO_FILLS: never[] = [];
const NO_LEVELS: never[] = [];
const NO_PLANS: never[] = [];
const NO_ORDERS: never[] = [];
const NO_WHOS: ReadonlySet<string> = new Set();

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

/**
 * Data the overlays need (#600): the current contract's positions, open
 * orders with prices, recent fills, and price lines computed from the
 * first two. Shared by the basic chart (wide screen and small-screen chart
 * page) and wide-screen TradingView, with the same query keys and cache.
 *
 * Fills are read from the exchange, not the local order table — local rows
 * hold the order price rather than the fill price and would plot a wrong
 * point (see the comment on the server's listPerpFills).
 */
export function useChartOverlayData(
  exchange: ExchangeId | undefined,
  symbol: string,
  /** The contract's tick: the ladder preview's buffer and grid (#2244) */
  tick?: string,
) {
  const positionsQ = usePerpPositions(exchange);
  const ordersQ = usePerpOpenOrders(exchange);
  const fillsQ = usePerpFills(exchange, symbol);
  /**
   * TP/SL line details (#1021): platform legs' ratios / trailing stop
   * extremes, plan-order carriers' quantities. Same query key as the bottom
   * panel's "计划委托 / 止盈止损" (Plan orders / TP/SL)
   * (usePerpPlanOrdersAll), same cache, no extra request
   */
  const triggersQ = useActivityTriggerOrders('perp');
  /**
   * The selected account's real taker rate (#2225) for every fee estimate
   * the chart draws (TP/SL lines, line info cards, draft SL / TP popovers);
   * undefined = the default tier, flagged
   */
  const feeRate = usePerpTakerFeeRate(exchange, symbol);
  /**
   * Everything drawn below is the selected trade account's only (see
   * ofTradeAccount: line keys carry no account, so two accounts' lines
   * collide and an action could hit the other one)
   */
  const accountId = useTradeAccountId(exchange);
  // One contract can have several positions (long and short in hedge mode,
  // cross and isolated side by side): price lines are drawn for each, the
  // toolbar position card shows only the first
  const positions = useMemo(
    () =>
      ofTradeAccount(positionsQ.data?.positions ?? [], accountId).filter(
        (p) => p.ref.symbol === symbol,
      ),
    [positionsQ.data, accountId, symbol],
  );
  const position = positions[0];
  const listedOrders = useMemo(
    () =>
      ofTradeAccount(ordersQ.data?.orders ?? [], accountId).filter(
        (o) => o.ref.symbol === symbol && o.price !== undefined,
      ),
    [ordersQ.data, accountId, symbol],
  );
  /**
   * Orders the positions payload already shows as filled while the order
   * list hasn't caught up (lib/order-fill-sync.ts): drawn twice otherwise —
   * the order line beside the entry line, each attached leg beside the
   * position's. Keyed by a string so a positions poll with nothing to hide
   * keeps `openOrders` the same array (every chart host settles on it)
   */
  const fillSynced = useOrdersFilledAwaitingSync(listedOrders, positions);
  const fillSyncedKey = [...fillSynced].sort().join(',');
  const openOrders = useMemo(
    () =>
      fillSyncedKey === ''
        ? listedOrders
        : listedOrders.filter(
            (o) => !fillSyncedKey.split(',').includes(o.localOrderId),
          ),
    [listedOrders, fillSyncedKey],
  );
  const fills = useMemo(() => fillsQ.data?.fills ?? [], [fillsQ.data]);
  /**
   * Plan order lines (#1048): those for the current account, current
   * contract, in the "计划委托" (Plan orders) tab; reduce-only ones are TP/SL
   * carriers, already drawn as TP/SL lines
   */
  const planOrders = useMemo(
    () =>
      chartPlanOrders(
        ofTradeAccount(triggersQ.data?.exchangeSide ?? [], accountId).filter(
          (o) => o.exchange === exchange,
        ),
        symbol,
      ),
    [triggersQ.data, exchange, accountId, symbol],
  );
  const levels = useMemo(
    () => priceLevels(positions, openOrders),
    [positions, openOrders],
  );
  /** TP/SL lines: drawn by both charts (TradingView read-only sync, #1051) */
  const protection = useMemo(
    () =>
      protectionLevels(positions, {
        exchangeSide: triggersQ.data?.exchangeSide,
        platformSide: triggersQ.data?.platformSide,
        feeRate,
        tick,
      }),
    [positions, triggersQ.data, feeRate, tick],
  );
  return {
    feeRate,
    position,
    positions,
    // Last refresh failed and what's held is an old snapshot: entry-line
    // actions on the chart are blocked (same as the position row's stale,
    // #1043)
    positionsStale: positionsQ.isRefetchError,
    // Same for the open-order list: attached TP/SL never submits straight
    // from the chart on an old snapshot (#1664)
    ordersStale: ordersQ.isRefetchError,
    openOrders,
    planOrders,
    fills,
    /**
     * Whether this account ever traded this contract, whatever the fills
     * layer says (the chart gets none while it's off) and however long ago:
     * the chart menu offers "show / hide fill markers" unless there's no
     * fill at all (#1967); undefined while loading or failed — the row
     * stays then
     */
    hasFills: hasFillHistory(fillsQ),
    levels,
    protection,
  };
}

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
  const {
    feeRate,
    position,
    positions,
    positionsStale,
    ordersStale,
    fills,
    hasFills,
    levels,
    protection,
    openOrders,
    planOrders,
  } = useChartOverlayData(exchange, symbol, tick);
  /**
   * Toggles in the chart settings drawer (orders / positions / breakeven /
   * fills / highs & lows)
   */
  const allLayers = usePerpChartLayers();
  /**
   * Small-screen "显示仓位线与保护线" (Show position and protection lines)
   * off (#1050, too cluttered at phone width): entry / liquidation /
   * breakeven / TP/SL aren't drawn, only resting-order lines; desktop
   * isn't affected. With the lines not drawn, their tag menus naturally
   * can't be tapped either
   */
  /**
   * The eye menu's "隐藏仓位与委托" (Hide positions and orders, #1729): a
   * session-only master switch over the toggles above, desktop only (the
   * button lives in the desktop chart's drawing toolbar; the small-screen
   * chart has no way to turn it back on). With the trading layers off their
   * lines aren't drawn, so they have no hit areas either: no drag, no ×, no
   * TP/SL drag-out while hidden. Orders are still fed to the hosts (see
   * `orderLines` below)
   */
  const tradingHidden = usePerpChartSessionStore(
    (s) => !sheet && s.tradingHidden,
  );
  const layers = useMemo(
    () =>
      withTradingHidden(
        sheet && !allLayers.sheetLines
          ? { ...allLayers, positions: false, breakeven: false, tpsl: false }
          : allLayers,
        tradingHidden,
      ),
    [sheet, allLayers, tradingHidden],
  );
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
  const quickTradeHere =
    quickTrade &&
    exchange !== undefined &&
    (!sheet || !expanded) &&
    !replayLocked;
  /**
   * The popover on screen here (turned on and not collapsed): off it, the
   * right-click / ⊕ orders and the draft line go by the trade settings'
   * loss amount, as under the popover's Loss unit (#1974; user 2026-12-07)
   */
  const quickMinimized = useQuickTradePrefsStore((s) => s.prefs.minimized);
  const pickShown = pickPopoverShown(quickTradeHere, {
    enabled: quickTrade,
    minimized: quickMinimized,
  });
  /**
   * A resting order picked by right-click / the price-axis ⊕ (#1154: Buy /
   * Sell Limit, Buy / Sell Stop): its confirm dialog, or with quick-order
   * confirmation off the order goes straight out. Gone the moment the
   * exchange, environment, trade account or contract changes (pickScope)
   */
  const tradeAccountId = useTradeAccountId(exchange);
  const pickScope = `${exchange}|${simulated}|${tradeAccountId ?? ''}|${symbol}`;
  const [chartPick, setChartPick] = useScopedState<ChartPick>(pickScope);
  /**
   * A picked order drawn as a draft line, not placed yet (#1039
   * `chart-pick-line`): Confirm on the line hands it to `chartPick` as
   * confirmed, Discard drops it. Stays drawn (as "placing") while that
   * request is in flight, then goes with it — the plan / order line takes
   * over once the list refreshes
   */
  const [draft, setDraft] = useScopedState<ChartPick>(pickScope);
  /** The draft line's price while it's being dragged (snapped to tick) */
  const [draftDrag, setDraftDrag] = useState<number>();
  /**
   * The size a picked order carries, shown in the ⊕ menu: the market
   * popover's while it is on screen, or the contract minimum (with the
   * popover off screen the loss amount sizes the order, `pickLoss` below;
   * this is only what a draft whose legs were all removed falls back to)
   */
  const pickQty = usePickQuickQty(symbol, pickShown);
  /**
   * The draft's own plain size: read with the popover's visibility as it
   * was when the draft was drawn (`ChartPick.popoverShown`) — showing or
   * hiding the popover afterwards doesn't resize a line already on the chart
   */
  const draftShown = draft?.popoverShown ?? pickShown;
  const draftPickQty = usePickQuickQty(symbol, draftShown);
  /**
   * The size the draft will carry (the popover's, or the contract minimum):
   * whether a TP tier may still be split (#1663, `+TP`)
   */
  const draftSizing = useQuickTradeSizing({
    exchange,
    symbol,
    qty: draftPickQty,
    order:
      draft?.order.kind === 'limit'
        ? { kind: 'limit', price: Number(draft.price) }
        : draft
          ? { kind: 'stop', trigger: Number(draft.price) }
          : { kind: 'market' },
    minFallback: true,
    enabled: draft !== undefined && !draft.confirmed,
  });
  const draftQty = draft
    ? draftSizing.qtyFor(draft.order.side) || undefined
    : undefined;
  /** A draft's TP / SL, dragged out of its line, carried on Confirm */
  const draftTpsl = useChartDraftTpsl({
    draft,
    setDraft,
    dragPrice: draftDrag,
    tick,
    qty: draftQty,
    grid: draftSizing.inst
      ? {
          lotSize: draftSizing.lotSize,
          qtyDp: draftSizing.qtyDp,
          minSize: draftSizing.minSize,
        }
      : undefined,
    always: allLayers.entryButtons,
    compact,
    risk: {
      leverage:
        draft?.order.side === 'sell'
          ? draftSizing.leverage.short
          : draftSizing.leverage.long,
      marginMode: draftSizing.marginMode,
      maxQty: draft ? draftSizing.maxFor(draft.order.side) : 0,
      available: draftSizing.available,
      base: draftSizing.base,
      quote: draftSizing.quote,
      feeRate: draftSizing.lossFeeRate,
    },
  });
  const draftRiskPrefs = useDraftRisk();
  /**
   * What a newly drawn long / short position starts from (#2076,
   * position-defaults.ts): the settings' balance and risk %, or — under the
   * actual fill — this account's equity now and the loss amount over it
   */
  const lossFill = useLossFill();
  const perpAccount = usePerpAccount(exchange).data;
  const liveEquity =
    perpAccount && perpAccount.error === undefined && perpAccount.equityUsd
      ? Number(perpAccount.equityUsd)
      : undefined;
  const positionDefaults = positionDefaultProps(
    lossFill,
    draftRiskPrefs.lossAmount,
    liveEquity,
  );
  const { enabled: draftRiskOn, mode: draftRiskMode } = draftRiskPrefs;
  // The risk preset (#1819) turned off, or switched away from the loss
  // amount, with a draft up: its size goes back to the quick-trade one (the
  // legs stay) — off means today's behavior. A draft drawn under the
  // popover's Loss unit (#1974) isn't the preset's: it keeps its sizing
  useEffect(() => {
    if (draftRiskOn && draftRiskMode === 'amount') return;
    setDraft((d) => {
      if (!d?.risk || d.confirmed || d.risk.lossUnit) return d;
      const { risk: _gone, ...rest } = d;
      return rest;
    });
  }, [draftRiskOn, draftRiskMode, setDraft]);
  const draftConfirm = useNeedsConfirm('chart-pick-line');
  // Turned off with a draft on the chart: drop it rather than leave a line
  // whose buttons the user just said they don't want
  useEffect(() => {
    if (!draftConfirm) setDraft((d) => (d?.confirmed ? d : undefined));
  }, [draftConfirm, setDraft]);
  // Replay starting: an unconfirmed draft would come back after it at a
  // price picked against candles the user no longer sees; drop it
  useEffect(() => {
    if (replayLocked) setDraft((d) => (d?.confirmed ? d : undefined));
  }, [replayLocked, setDraft]);
  const quickForm = useQuickTradeForm();
  /**
   * The order panel's live last price for this contract, read when a picked
   * order is handed off (pickRefusalLive): undefined when the panel is on
   * another exchange / contract (the frame of a switch)
   */
  const liveLast = () =>
    quickForm?.exchange === exchange && quickForm?.symbol === symbol
      ? quickForm.lastPrice
      : undefined;
  /**
   * The loss-amount size (#1819) written back into the market popover's box
   * (user, 2026-12-04): the box and the draft line say the same number, and
   * the next market order — or the next draft before its SL — uses it. Not
   * while the line is held (the size follows the pointer) nor while a leg is
   * dragged (nothing committed yet); converted into the box's unit at the
   * draft's price, which is what a draft reads the box at
   */
  const draftRiskQty = draftTpsl.riskQty;
  const draftAnchor = draft ? Number(draft.price) : 0;
  const draftSide = draft?.order.side;
  const draftLeverage =
    draftSide === 'sell'
      ? draftSizing.leverage.short
      : draftSizing.leverage.long;
  const formUnit =
    quickForm?.exchange === exchange && quickForm?.symbol === symbol
      ? quickForm.qtyUnit
      : undefined;
  const { contractMultiplier: draftMultiplier, lotSize: draftLot } =
    draftSizing;
  const draftLegBusy = draftTpsl.dragging || draftDrag !== undefined;
  useEffect(() => {
    if (draftLegBusy || !formUnit || !draftSide) return;
    const next = quickQtyOfBase(
      Number(draftRiskQty),
      formUnit,
      {
        price: draftAnchor,
        contractMultiplier: draftMultiplier,
        leverage: draftLeverage,
      },
      draftLot,
    );
    if (next?.kind !== 'input') return;
    const cur = useQuickTradeQtyStore.getState();
    if (
      cur.symbol === symbol &&
      cur.unit === formUnit &&
      cur.qty.kind === 'input' &&
      cur.qty.value === next.value
    )
      return;
    cur.set(symbol, next, formUnit);
  }, [
    draftLegBusy,
    formUnit,
    draftSide,
    draftRiskQty,
    draftAnchor,
    draftMultiplier,
    draftLeverage,
    draftLot,
    symbol,
  ]);
  const pickInst = usePerpInstrument(exchange, symbol).data;
  /** A stop limit draft's text carries its limit (#1166) */
  const slippagePct = useSlippagePct();
  /** Bitget's price band holds a stop limit's limit in (#1166) */
  const band = pickInst?.perp?.priceBand;
  /**
   * Hovering the draft's SL tag (#1826): its cost with fees — or a TP
   * tier's tag: what it earns on its share (2026-12-07) — on the size the
   * draft would send — the loss-amount size under the preset (what
   * ChartPickOrder sends then), else the quick-trade one
   */
  const draftSlCost = useChartDraftSlCost({
    draft,
    qty:
      draftTpsl.riskQty !== undefined
        ? Number(draftTpsl.riskQty) || undefined
        : draftQty,
    exchange,
    feeRate,
    tick,
    slippagePct,
    band,
    busy: draftTpsl.dragging || draftDrag !== undefined,
  });
  /** The size as a draft line or a sized-as-before item spells it out */
  const plainSizeText = quickQtyText(
    pickQty,
    quickForm?.qtyUnit ?? 'base',
    { base, quote: parsePerpSymbol(symbol).quote },
    pickInst?.minTradeSize,
  );
  /** The same for the draft line, from the size it was drawn with */
  const draftPlainText = quickQtyText(
    draftPickQty,
    quickForm?.qtyUnit ?? 'base',
    { base, quote: parsePerpSymbol(symbol).quote },
    pickInst?.minTradeSize,
  );
  /**
   * The popover in the Loss unit (#1974): every chart order goes by its
   * loss amount — the right-click / ⊕ items spell out the size it works
   * out to at that item's side, kind and price, "0.0078 BTC（亏 10 USDT）",
   * from the same function ChartPickOrder sends (lossPickPlan); a draft
   * line is drawn with both legs and the amount stamped (lossDraftOf)
   */
  const pickLoss = usePickLossAmount(symbol, pickShown);
  const pickLossUnit = usePickLossUnit(pickShown);
  const formHere =
    quickForm?.exchange === exchange && quickForm?.symbol === symbol
      ? quickForm
      : undefined;
  /**
   * A position template's key places it with one click (#2117,
   * position-one-click.ts): stop = the stop percent ÷ this side's leverage,
   * as a chart order under the Loss unit; leverage 0 until the order panel
   * has read it (the key then falls back to two clicks, with a toast)
   */
  const positionOneClick: PositionOneClickRisk = {
    stopPct: draftRiskPrefs.costPct,
    rewardRisk: draftRiskPrefs.rewardRisk,
    leverage:
      formHere?.leverageSynced === true
        ? formHere.leverage
        : { long: 0, short: 0 },
  };
  const pickLot = Number(pickInst?.lotSize) > 0 ? Number(pickInst?.lotSize) : 0;
  const pickLotDp = decimalsOf(pickInst?.lotSize);
  const pickQuote = parsePerpSymbol(symbol).quote;
  const pickSizeText: PickSizeText =
    pickLoss === undefined
      ? plainSizeText
      : (order, price, limit) => {
          const lev =
            formHere?.leverage[order.side === 'buy' ? 'long' : 'short'];
          const plan = lossPickPlan({
            side: order.side,
            kind: order.kind,
            price,
            ...(limit !== undefined ? { limitPrice: limit } : {}),
            ...(formHere?.markPrice ? { markPrice: formHere.markPrice } : {}),
            loss: pickLoss,
            leverage: lev ?? 0,
            stopPct: draftRiskPrefs.costPct,
            rewardRisk: draftRiskPrefs.rewardRisk,
            lotSize: pickLot,
            qtyDp: pickLotDp,
            feeRate: draftSizing.lossFeeRate,
          });
          const amount = `${pickLoss} ${pickQuote}`;
          return plan && plan.quantity > 0
            ? t('perp-chart-pick-loss-size-v0-v1', {
                v0: `${fmtSize(plan.quantity)} ${base}`,
                v1: amount,
              })
            : t('perp-chart-pick-loss-v0', { v0: amount });
        };
  /**
   * A new draft line (#1039): under the popover's Loss unit (#1974, user
   * 2026-12-04) it comes up with its SL at the stop percent and its TP at
   * the reward:risk, sized from the popover's loss amount (stamped as the
   * #1819 snapshot, `lossUnit` so it holds whether or not the preset is
   * on). When the legs can't be worked out (no leverage yet, a short's TP
   * at or below zero), a plain draft — with a toast saying why
   */
  const lossDraftOf = (order: PickOrder, price: string): ChartPick => {
    // How it's sized is fixed now, at the pick (ChartPick.popoverShown)
    const stamp = { popoverShown: pickShown };
    if (!pickLossUnit) return { order, price, ...stamp };
    const lev = formHere?.leverage[order.side === 'buy' ? 'long' : 'short'];
    const risk = {
      side: order.side,
      leverage: lev ?? 0,
      stopPct: draftRiskPrefs.costPct,
      rewardRisk: draftRiskPrefs.rewardRisk,
    };
    const legs = lossUnitDraftLegs({ ...risk, anchor: Number(price), tick });
    if (!legs) {
      // The plain draft below carries no stop: say why rather than leave a
      // bare line under a unit that promises one (a short whose TP would sit
      // at or below zero, or the leverage not read yet; #1976)
      const why = lossLegsBlockText(risk);
      if (why) toast.info(t('perp-chart-draft-loss-plain-v0', { v0: why }));
      return { order, price, ...stamp };
    }
    const fmt = (px: number) => px.toFixed(decimalsOf(tick));
    const tpsl = withDraftLeg(
      withDraftLeg(undefined, { leg: 'sl' }, fmt(legs.sl)),
      { leg: 'tp' },
      fmt(legs.tp),
    );
    return {
      order,
      price,
      ...stamp,
      ...(tpsl ? { tpsl } : {}),
      // A percentage tier (#1976): no amount to size from — the draft keeps
      // the tier's size and still comes up with both legs
      ...(pickLoss !== undefined
        ? { risk: { lossAmount: pickLoss, lossUnit: true } }
        : {}),
    };
  };
  /**
   * An order from a long / short position drawing (#2077, position-order.ts
   * has the rules): Market opens its own dialog (always), a limit / stop
   * becomes a draft line with the drawing's stop and target, sized from the
   * drawing's loss — or, by finger or with the draft line switched off, the
   * pick dialog with the same. Checked against the price again here: the
   * menu was built when it opened
   */
  const [positionMarket, setPositionMarket] =
    useScopedState<PositionTool>(pickScope);
  const positionSizeText = (
    tool: PositionTool,
    anchor: number | undefined,
  ): string => {
    const amount = `${Number(tool.lossAmount.toFixed(2))} ${pickQuote}`;
    const q =
      anchor !== undefined && pickLot > 0
        ? riskSizedQty({
            side: tool.side,
            lossAmount: tool.lossAmount,
            anchor,
            sl: tool.stop,
            grid: { lotSize: pickLot, qtyDp: pickLotDp },
            feeRate: draftSizing.lossFeeRate,
          })
        : '';
    return Number(q) > 0
      ? t('perp-chart-pick-loss-size-v0-v1', {
          v0: `${fmtSize(q)} ${base}`,
          v1: amount,
        })
      : t('perp-chart-pick-loss-v0', { v0: amount });
  };
  const positionOrder: PositionOrderEntry = {
    items: (tool, ref) =>
      positionOrderKinds(tool, ref, tick, slippagePct).map((kind) => {
        if (kind === 'market') {
          const label = t(
            tool.side === 'buy'
              ? 'perp-chart-position-order-buy-market'
              : 'perp-chart-position-order-sell-market',
          );
          return { kind, label: `${label} ${positionSizeText(tool, ref)}` };
        }
        const entry = onTickPrice(tool.entry, tick);
        return {
          kind,
          label: pickOrderText(
            positionPickOrder(tool, kind),
            entry,
            tick,
            positionSizeText(tool, entry),
            slippagePct,
            band,
          ),
        };
      }),
    pick: (tool, kind, touch, ref) => {
      if (kind === 'market') {
        const why = marketRefusal(tool, liveLast() ?? ref, slippagePct);
        if (why) {
          toast.info(why);
          return;
        }
        setPositionMarket(tool);
        return;
      }
      const order = positionPickOrder(tool, kind);
      const price = truncPriceToTick(tool.entry, tick);
      const tpsl = positionTpsl(tool, tick);
      if (!price || !tpsl) {
        toast.info(t('perp-chart-position-order-invalid'));
        return;
      }
      const why = pickRefusalLive(
        order,
        Number(price),
        { chart: ref, last: liveLast() },
        Number(tick) || 0,
      );
      if (why) {
        toast.info(why);
        return;
      }
      const pick: ChartPick = {
        order,
        price,
        popoverShown: pickShown,
        tpsl,
        risk: { lossAmount: tool.lossAmount, lossUnit: true },
        source: 'position',
      };
      if (!touch && needsConfirmNow('chart-pick-line')) {
        // A new pick replaces an unconfirmed draft; one in flight is left
        // to finish
        if (!chartPick) setDraft(pick);
        return;
      }
      setChartPick({ ...pick, touch });
    },
  };
  // On-chart trading (#942): draggable order lines and amend / cancel
  // dialogs. Small screens are read-only (#949/#951): lines still merge,
  // stagger and show reduce-only marks, but can't be dragged and show no ×
  // — on touch, dragging a 1px line and panning the chart are the same
  // gesture
  const trading = useChartTrading({
    exchange,
    feeRate,
    simulated,
    base,
    tick,
    openOrders,
    readOnly: sheet,
    compact,
    positions,
    alwaysButtons: layers.entryButtons,
    showTpsl: layers.tpsl,
    ordersStale,
  });
  // All resting-order lines are drawn by the order-line layer (#951:
  // draggable and read-only ones merged, staggered and reduce-only-marked
  // together); entry lines and TP/SL lines (#1042) and breakeven lines
  // (2026-10-17) also join that layer, staggered along with orders. The
  // static overlay layer keeps only liquidation (plus fills and highs/lows).
  // Same on small screens (sheet), except everything there is read-only
  // (see useChartTrading's readOnly)
  const staticLevels = useMemo(
    () =>
      levels.filter((lv) =>
        lv.kind === 'order' || isLayerLevel(lv)
          ? false
          : lv.kind === 'breakeven'
            ? layers.breakeven
            : layers.positions,
      ),
    [levels, layers.breakeven, layers.positions],
  );
  const levelLines = useMemo(
    () =>
      levelLineDraws(
        [
          // Breakeven is governed by the "保本" (Breakeven) toggle (as it was
          // before moving into the layer); other position lines by
          // "持仓" (Positions)
          ...levels.filter((lv) =>
            lv.kind === 'breakeven' ? layers.breakeven : layers.positions,
          ),
          // The ladder preview (#2244) is the breakeven rule's, so the
          // "保本" toggle hides it too
          ...(layers.tpsl
            ? protection.filter(
                (lv) => lv.kind !== 'ladderNext' || layers.breakeven,
              )
            : NO_LEVELS),
        ],
        tick,
        base,
        { compact },
      ),
    [
      compact,
      levels,
      protection,
      layers.positions,
      layers.breakeven,
      layers.tpsl,
      tick,
      base,
    ],
  );
  // × market close all and "⇅" reverse on the entry line (#1043): desktop
  // only; small screens stay read-only
  const positionActions = useChartPositionActions({
    exchange,
    simulated,
    tick,
    positions,
    stale: positionsStale,
    readOnly: sheet,
    alwaysButtons: layers.entryButtons,
  });
  // Estimated-PnL popover for TP/SL lines (#1044): mouse hover; a touch tap
  // opens the tap menu, which shows the same rows
  const tpslPnl = useChartTpslPnl(layers.tpsl ? protection : NO_LEVELS, tick);
  // The ladder preview line's hover / tap text (#2244): the same sentence
  // as the entry card's row
  const ladderLineText = (key: string) => {
    const next = protection.find((l) => l.key === key)?.ladderNext;
    return next ? ladderPreviewText(next, tick) : undefined;
  };
  // Entry-line info card (liquidation, margin, protection…): mouse over the
  // label body; a touch tap puts the same rows in the tap menu
  const positionInfo = useChartPositionInfo({
    positions,
    protection,
    tick,
    base,
  });
  // × on TP/SL lines (#1045): desktop; small screens read-only
  const tpslCancel = useChartTpslCancel({
    exchange,
    tick,
    positions,
    protection: layers.tpsl ? protection : NO_LEVELS,
    stale: positionsStale,
    readOnly: sheet,
  });
  /**
   * The positions with the ticker's last / index price beside their mark
   * (#1630): a dragged TP/SL is judged on its own trigger track (a new TP on
   * last), and the chart's last close won't do — it follows the chart's price
   * type (#1054). Shares the perps page's market query.
   */
  const tracks = usePerpTrackPrices({ exchange, simulated, symbol });
  const trackPositions = useMemo(
    () =>
      positions.map((p) => ({
        ...p,
        ...(tracks.last > 0 ? { lastPrice: String(tracks.last) } : {}),
        ...(tracks.index > 0 ? { indexPrice: String(tracks.index) } : {}),
      })),
    [positions, tracks.last, tracks.index],
  );
  // Drag TP/SL out of the entry line (#1046): desktop; small screens
  // read-only
  const tpslDrag = useChartTpslDrag({
    exchange,
    feeRate,
    tick,
    positions: trackPositions,
    // Not gated on the TP/SL layer: hiding the lines mustn't hide the legs
    // from "this side already has one"
    protection,
    stale: positionsStale,
    readOnly: sheet,
    always: layers.entryButtons,
  });
  // Positions with a `+TP` split pending / in flight, from the split host
  // below (it needs the amend host's busy set the other way round, so it's
  // called after it): read at drag time by the amend host's guards. The
  // lines themselves lose `draggable` in the split host's own decorate,
  // which runs last, in the same render (PR #1444 review)
  const splitBusyRef = useRef<ReadonlySet<string>>(NO_WHOS);
  // Drag an existing TP/SL line to change its trigger price (#1049):
  // desktop; small screens read-only
  const tpslAmend = useChartTpslAmend({
    exchange,
    symbol,
    tick,
    positions: trackPositions,
    protection: layers.tpsl ? protection : NO_LEVELS,
    stale: positionsStale,
    readOnly: sheet,
    othersBusy: (who) => splitBusyRef.current.has(who),
  });
  // `+TP` on a TP line: drag out to split the tier (#1431); desktop only.
  // Touch taps split through the tap-label menu (`tapSplit`, #1434). After
  // the amend host: it hides `+TP` while a re-price / merge of the same
  // position is pending there
  const tpslSplit = useChartTpslSplit({
    exchange,
    symbol,
    tick,
    positions: trackPositions,
    protection: layers.tpsl ? protection : NO_LEVELS,
    stale: positionsStale,
    readOnly: sheet,
    always: layers.entryButtons,
    othersBusy: tpslAmend.busyWhos,
  });
  splitBusyRef.current = tpslSplit.busyWhos;
  // Plan order lines and × (#1048): follow the "委托" (Orders) toggle; small
  // screens read-only
  const plans = useChartPlanOrders({
    exchange,
    base,
    tick,
    plans: layers.orders ? planOrders : NO_PLANS,
    readOnly: sheet,
    compact,
    showTpsl: layers.tpsl,
    // `TP` `SL` on plan lines (#1665) follow the same "always show" switch
    alwaysButtons: layers.entryButtons,
  });
  // TP/SL in flight on resting / plan orders (#1667): `+TP` split / merge,
  // platform legs' drag / ×, `TP` `SL` on plan lines that land on the
  // platform. Its lines are the order and plan hosts' (decorated below);
  // order-tpsl keys reach it through the wrapped order host, the rest
  // through the line actions
  const inflight = useChartInflightTpsl({
    exchange,
    symbol,
    tick,
    openOrders: layers.tpsl ? openOrders : NO_ORDERS,
    plans: layers.orders ? planOrders : NO_PLANS,
    positions,
    readOnly: sheet,
    ordersStale,
    always: layers.entryButtons,
  });
  const inflightLine = inflight.lineActions;
  // Plan-order line info card (trigger, what it becomes, attached TP/SL…):
  // same reading as the resting-order card; a touch tap puts the rows in
  // the tap menu
  const planInfo = useChartPlanInfo({
    plans: layers.orders ? planOrders : NO_PLANS,
    positions,
    exchange,
    feeRate,
    tick,
    base,
  });
  /** Which line's menu a touch tap opened (the line's key) */
  const [tapKey, setTapKey] = useState<string | null>(null);
  const lineActions: LineActionCallbacks = {
    ...positionActions.lineActions,
    // The draft line's `TP` `SL` and its tiers' `+TP` (#1663) are its own
    // host's (draft keys); the entry line's go to the drag-out host (#1046)
    // A TP line's `+TP` (#1431) goes to the split host — by button id, not
    // by line (#1047's lesson: a line's state can change mid-drag); so do a
    // plan line's `TP` / `SL` (#1665) to the plan host
    // In-flight `+TP` and the platform plan line's `TP` `SL` (#1667) go to
    // their host, by id like the rest
    buttonDrag: {
      can: (key, id) =>
        isInflightButton(id)
          ? inflightLine.buttonDrag.can(key, id)
          : id === DRAG_SPLIT_BUTTON
            ? tpslSplit.lineActions.buttonDrag?.can(key, id) === true
            : planTpslSideOfButton(id)
              ? plans.buttonDrag.can(key, id)
              : isDraftKey(key)
                ? draftTpsl.buttonDrag.can(key, id)
                : tpslDrag.lineActions.buttonDrag?.can(key, id) === true,
      move: (key, id, price, perPx) =>
        isInflightButton(id)
          ? inflightLine.buttonDrag.move(key, id, price, perPx)
          : id === DRAG_SPLIT_BUTTON
            ? tpslSplit.lineActions.buttonDrag?.move(key, id, price, perPx)
            : planTpslSideOfButton(id)
              ? plans.buttonDrag.move(key, id, price)
              : isDraftKey(key)
                ? draftTpsl.buttonDrag.move(key, id, price, perPx)
                : tpslDrag.lineActions.buttonDrag?.move(key, id, price),
      end: (key, id, price, perPx) =>
        isInflightButton(id)
          ? inflightLine.buttonDrag.end(key, id, price, perPx)
          : id === DRAG_SPLIT_BUTTON
            ? tpslSplit.lineActions.buttonDrag?.end(key, id, price, perPx)
            : planTpslSideOfButton(id)
              ? plans.buttonDrag.end(key, id, price)
              : isDraftKey(key)
                ? draftTpsl.buttonDrag.end(key, id, price, perPx)
                : tpslDrag.lineActions.buttonDrag?.end(key, id, price),
      cancel: (key, id) =>
        isInflightButton(id)
          ? inflightLine.buttonDrag.cancel()
          : id === DRAG_SPLIT_BUTTON
            ? tpslSplit.lineActions.buttonDrag?.cancel?.(key, id)
            : planTpslSideOfButton(id)
              ? plans.buttonDrag.cancel(key, id)
              : isDraftKey(key)
                ? draftTpsl.buttonDrag.cancel(key, id)
                : tpslDrag.lineActions.buttonDrag?.cancel?.(key, id),
    },
    buttonTitle: (key, id) =>
      isInflightButton(id)
        ? inflightLine.buttonTitle(key, id)
        : id === DRAG_SPLIT_BUTTON
          ? tpslSplit.lineActions.buttonTitle?.(key, id)
          : planTpslSideOfButton(id)
            ? plans.buttonTitle(key, id)
            : isDraftKey(key)
              ? draftTpsl.buttonTitle(id)
              : tpslDrag.lineActions.buttonTitle?.(key, id),
    buttonHover: (key, id) => {
      draftTpsl.buttonHover(
        key,
        key !== undefined && isDraftKey(key) ? id : undefined,
      );
      tpslDrag.lineActions.buttonHover?.(key, id);
      tpslSplit.lineActions.buttonHover?.(key, id);
      plans.buttonHover(key, id);
      inflightLine.buttonHover(key, id);
    },
    // The draft line's drag is the host's own (adjusting the price before
    // Confirm); plan lines go to their host (amend the trigger price); TP/SL
    // lines to their amend host as before
    drag: {
      start: (key) => {
        if (inflightLine.owns(key)) inflightLine.drag.start(key);
        else if (planOfLineKey(key) !== undefined) plans.drag.start(key);
        else if (planOfTpslLineKey(key) !== undefined) plans.legDrag.start(key);
        else if (!isDraftKey(key)) tpslAmend.drag.start(key);
        else if (draftTpsl.drag.start(key)) return;
        else if (draft && !draft.confirmed) setDraftDrag(Number(draft.price));
      },
      move: (key, raw, perPx) => {
        if (inflightLine.owns(key)) {
          inflightLine.drag.move(key, raw, perPx);
          return;
        }
        if (planOfLineKey(key) !== undefined) {
          plans.drag.move(key, raw);
          return;
        }
        if (planOfTpslLineKey(key) !== undefined) {
          plans.legDrag.move(key, raw);
          return;
        }
        if (!isDraftKey(key)) {
          tpslAmend.drag.move(key, raw, perPx);
          return;
        }
        if (draftTpsl.drag.move(key, raw, perPx)) return;
        const px = snapPriceToTick(raw, tick);
        if (px !== undefined && draft && !draft.confirmed) setDraftDrag(px);
      },
      end: (key, raw, ref, perPx) => {
        if (inflightLine.owns(key)) {
          inflightLine.drag.end(key, raw, perPx);
          return;
        }
        if (planOfLineKey(key) !== undefined) {
          plans.drag.end(key, raw, ref);
          return;
        }
        if (planOfTpslLineKey(key) !== undefined) {
          plans.legDrag.end(key, raw);
          return;
        }
        if (!isDraftKey(key)) {
          tpslAmend.drag.end(key, raw, perPx);
          return;
        }
        if (draftTpsl.drag.end(key, raw, perPx)) return;
        setDraftDrag(undefined);
        if (!draft || draft.confirmed) return;
        // Barely moved (NaN) / same price after snapping: stays put
        const px = Number.isFinite(raw)
          ? snapPriceToTick(raw, tick)
          : undefined;
        const price = px === undefined ? undefined : truncPriceToTick(px, tick);
        if (!price || price === draft.price) return;
        const why = pickRefusalLive(
          draft.order,
          Number(price),
          { chart: ref, last: liveLast() },
          Number(tick) || 0,
        );
        // Can't go there: back to the price it had, with the reason
        if (why) toast.info(why);
        // Nor where its SL would size it past max-open (2026-12-04): the
        // hook toasts the shortfall
        else if (draftTpsl.priceRefused(draft, price)) return;
        else setDraft(draftTpsl.withPrice(draft, price));
      },
    },
    // The amber break-even line is the exchange's number, not Hoko's floor
    // under a stop (#1536): hovering it says so
    lineTitle: (key: string) =>
      key.startsWith(BREAKEVEN_KEY_PREFIX)
        ? t('perp-chart-break-even-exchange-tip')
        : key.startsWith(LADDER_NEXT_KEY_PREFIX)
          ? ladderLineText(key)
          : inflightLine.owns(key)
            ? inflightLine.lineTitle(key)
            : planOfTpslLineKey(key) !== undefined ||
                planOfLineKey(key) !== undefined
              ? plans.lineTitle(key)
              : tpslAmend.lineTitle(key),
    // Double-click a TP/SL price tag to open the editor, a plan order's to
    // amend it (desktop; small screens use the tag menu, #1050)
    ...(sheet
      ? {}
      : {
          openEditor: {
            can: (key: string) =>
              planOfLineKey(key) !== undefined
                ? // Not while its TP/SL change is in flight (#1678)
                  plans.amend.can(key) && !inflightLine.busy(key)
                : planOfTpslLineKey(key) !== undefined
                  ? plans.amendTpsl.can(key)
                  : tpslAmend.openEditor.can(key),
            open: (key: string) => {
              if (planOfLineKey(key) !== undefined) plans.amend.open(key);
              else if (planOfTpslLineKey(key) !== undefined)
                plans.amendTpsl.open(key);
              else tpslAmend.openEditor.open(key);
            },
          },
        }),
    close: (key) => {
      if (inflightLine.owns(key)) {
        inflightLine.close(key);
        return;
      }
      if (draftTpsl.close(key) || tpslCancel.close(key) || plans.close(key))
        return;
      positionActions.lineActions.close(key);
    },
    button: (key, id, ref) => {
      if (!isDraftKey(key)) {
        positionActions.lineActions.button(key, id, ref);
        return;
      }
      if (!draft || draft.confirmed) return;
      if (id === DRAFT_DISCARD) setDraft(undefined);
      else if (id === DRAFT_CONFIRM) {
        // The price may have crossed the line since it was drawn: a Buy
        // Limit now above the market would fill at once, unannounced (the
        // confirmed path has no dialog). The line stays for the user to move
        // or discard
        const why = pickRefusalLive(
          draft.order,
          Number(draft.price),
          { chart: ref, last: liveLast() },
          Number(tick) || 0,
        );
        if (why) {
          toast.info(why);
          return;
        }
        // The risk preset's guards (#1819): a size off the limits or an
        // isolated stop past liquidation — the line stays to be fixed
        if (draftTpsl.confirmBlock) {
          toast.error(draftTpsl.confirmBlock);
          return;
        }
        const confirmed = { ...draft, confirmed: true };
        setDraft(confirmed);
        setChartPick(confirmed);
      }
    },
    hover: (key, anchor) => {
      draftTpsl.hover(key);
      positionActions.lineActions.hover(key, anchor);
      tpslDrag.lineActions.hover(key, anchor);
      tpslSplit.lineActions.hover(key, anchor);
      tpslPnl.hover(key, anchor);
      draftSlCost.hover(key, anchor);
      plans.hover(key);
      inflightLine.hover(key);
    },
    // Entry lines → the position card, plan lines → the plan card (each
    // host closes its own card when handed undefined)
    labelHover: (key, anchor, ref) => {
      const plan = key !== undefined && planOfLineKey(key) !== undefined;
      positionInfo.labelHover(plan ? undefined : key, anchor, ref);
      planInfo.labelHover(plan ? key : undefined, anchor, ref);
    },
    // Touch price-tag tap (#1050): entry / TP/SL / plan order lines open the
    // action menu. Desktop layout too (2026-10-21): a tablet gets it, and
    // there the hover-only buttons never show and the lines can't be
    // dragged; the menu carries the TP/SL estimated-PnL rows as well
    tap: (key) => setTapKey(key),
  };
  // Turning off the order layer only stops drawing resting-order lines;
  // entry / TP/SL lines follow their own toggles
  /**
   * The size the draft line would send (the loss-amount one under the
   * preset, else the popover's / the minimum): its margin goes on the line
   */
  const draftSendQty =
    draftTpsl.riskQty !== undefined ? Number(draftTpsl.riskQty) : draftQty;
  const draftQuote = draftSizing.quote;
  const draftBase = draftSizing.base;
  const draftMax = draft ? draftSizing.maxFor(draft.order.side) : 0;
  const draftAvailable = draftSizing.available;
  const draftLine = useMemo(() => {
    if (!draft) return undefined;
    // While held, the line and its text follow the pointer (snapped to tick)
    const px = draftDrag ?? Number(draft.price);
    const margin = draftMargin(draftSendQty, px, draftLeverage);
    // Past max-open (2026-12-04): the shortfall in place of the margin —
    // Confirm would be refused with the same rule (draftRiskBlock)
    const marginNote =
      draftSendQty !== undefined && exceedsMaxOpen(draftSendQty, draftMax)
        ? marginShortText({
            margin,
            available: draftAvailable,
            maxQty: draftMax,
            names: { base: draftBase, quote: draftQuote },
          })
        : margin === undefined
          ? ''
          : marginText(margin, draftQuote);
    return draftPickLine(
      draft.order,
      px,
      `${pickOrderText(
        draft.order,
        px,
        tick,
        draftTpsl.sizeText ?? draftPlainText,
        slippagePct,
        band,
      )}${marginNote ? `  ${marginNote}` : ''}`,
      draft.confirmed === true
        ? 'placing'
        : draftDrag !== undefined
          ? 'dragging'
          : 'idle',
      draftTpsl.buttons,
      draftTpsl.zone,
    );
  }, [
    draft,
    draftDrag,
    tick,
    draftPlainText,
    draftTpsl.sizeText,
    slippagePct,
    band,
    draftTpsl.buttons,
    draftTpsl.zone,
    draftSendQty,
    draftLeverage,
    draftQuote,
    draftBase,
    draftMax,
    draftAvailable,
  ]);
  const { decorate } = positionActions;
  const { decorate: decorateTpsl } = tpslCancel;
  const { decorate: decorateDrag } = tpslDrag;
  const { decorate: decorateAmend } = tpslAmend;
  const { decorate: decorateSplit } = tpslSplit;
  const { decorate: decorateInflight } = inflight;
  const layerLines = useMemo(
    () => [
      // Drag-out buttons come after "⇅" and only on actionable entry lines:
      // pass through the entry-line layer first
      // `+TP` and the split's preview / in-flight states last: they override
      // the amend / cancel decorations of the same TP line
      ...decorateSplit(
        decorateDrag(decorateAmend(decorateTpsl(decorate(levelLines)))),
      ),
      // In-flight TP/SL (#1667) decorates the order and plan hosts' lines
      ...decorateInflight([
        ...(layers.orders ? trading.orderLines : NO_ORDER_LINES),
        ...plans.lines,
      ]),
      ...(draftLine ? [draftLine] : []),
      ...draftTpsl.lines,
    ],
    [
      draftLine,
      draftTpsl.lines,
      decorate,
      decorateTpsl,
      decorateDrag,
      decorateAmend,
      decorateSplit,
      levelLines,
      layers.orders,
      trading.orderLines,
      plans.lines,
      decorateInflight,
    ],
  );
  // Small-screen price-tag menu (#1050): every item goes to the hosts above,
  // opening the same dialog as desktop / using the same mutation
  const tapLine = tapKey ? layerLines.find((l) => l.key === tapKey) : undefined;
  const tapLevel = tapKey
    ? protection.find((l) => l.key === tapKey)
    : undefined;
  const tapWho = tapKey ? positionOfEntryKey(tapKey) : undefined;
  const tapItems = tapLine
    ? tapMenuItems(tapLine.kind, {
        phase: tapLine.phase,
        stale: positionsStale,
        cancellable:
          exchange !== undefined &&
          tapLevel?.leg !== undefined &&
          legCancellable(tapLevel.leg, exchange),
        ...(tapWho
          ? {
              hasLeg: {
                tp: positionHasLeg(protection, tapWho, 'tp'),
                sl: positionHasLeg(protection, tapWho, 'sl'),
              },
            }
          : {}),
        // Split a TP tier (#1434): desktop drags `+TP` out of the line
        splittable:
          tapLine.kind === 'tp' && tapKey
            ? tpslSplit.tapSplit.can(tapKey)
            : false,
        // Edit = desktop's double-click on a TP/SL tag (protection-set editor;
        // a plan order's attached leg opens that plan's TP/SL dialog)
        editable:
          (tapLine.kind === 'tp' || tapLine.kind === 'sl') && tapKey
            ? planOfTpslLineKey(tapKey) !== undefined
              ? plans.amendTpsl.can(tapKey)
              : tpslAmend.tapEdit.can(tapKey)
            : false,
      })
    : [];
  // The line is gone (closed / canceled / contract switched): the menu
  // closes with it
  useEffect(() => {
    if (tapKey && !tapLine) setTapKey(null);
  }, [tapKey, tapLine]);
  const pickTap = (item: TapMenuItem) => {
    const key = tapKey;
    setTapKey(null);
    if (!key) return;
    const who = positionOfEntryKey(key);
    if (item === 'close-all') positionActions.lineActions.close(key);
    else if (item === 'reverse')
      positionActions.lineActions.button(key, REVERSE_BUTTON);
    else if ((item === 'add-tp' || item === 'add-sl') && who)
      tpslDrag.openEditor(who, item === 'add-tp' ? 'tp' : 'sl');
    else if (item === 'split-tp') tpslSplit.tapSplit.open(key);
    else if (item === 'edit-tpsl' && planOfTpslLineKey(key) !== undefined)
      plans.amendTpsl.open(key);
    else if (item === 'edit-tpsl') tpslAmend.tapEdit.open(key);
    else if (item === 'cancel-tpsl') tpslCancel.close(key);
    else if (item === 'amend-plan') plans.amend.open(key);
    else if (item === 'cancel-plan') plans.close(key);
  };
  const tapInfo =
    tapKey && tapLine?.kind === 'entry'
      ? positionInfo.rowsFor(tapKey)
      : tapKey && tapLine?.kind === 'plan'
        ? planInfo.rowsFor(tapKey)
        : tapLine?.kind === 'breakeven'
          ? // Touch has no hover: tapping the break-even tag shows what the
            // desktop tooltip says (#1536)
            t('perp-chart-break-even-exchange-tip')
          : tapKey && tapLine?.kind === 'ladderNext'
            ? ladderLineText(tapKey)
            : undefined;
  const tapMenu =
    tapLine &&
    tapMenuOpens(
      tapItems,
      tapLevel?.est !== undefined || tapInfo !== undefined,
    ) ? (
      <ChartTapMenu
        // The full wording (#1661): the line shows the compact tag, the menu
        // as much as before. In flight the line's own text ("撤单中 …") is
        // what's true
        title={
          tapLine.phase === 'idle'
            ? (tapLine.menuLabel ?? tapLine.label)
            : tapLine.label
        }
        items={tapItems}
        level={tapLevel}
        info={tapInfo}
        tick={tick}
        onPick={pickTap}
        onClose={() => setTapKey(null)}
      />
    ) : null;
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
              positionDefaults={positionDefaults}
              positionOneClick={positionOneClick}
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
              fills={layers.fills ? fills : NO_FILLS}
              hasFills={hasFills}
              levels={staticLevels}
              highLow={layers.highLow}
              visibility={visibility}
              shortcuts={shortcuts}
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
              // Turning off the order layer only stops drawing resting-order
              // lines (so nothing is draggable); orders are still fed to
              // useChartTrading — an open amend dialog relies on it to know
              // "the order still exists", and cutting it would falsely report
              // the order gone
              orderLines={layerLines}
              compactTags={compact}
              // Given on small screens too: when read-only canGrab is always
              // false (no drag, no ×), only its tap is used — tap a price tag
              // to amend / cancel (#1005)
              orderDrag={inflight.wrapOrderDrag(trading.orderDrag)}
              lineActions={lineActions}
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
              // Right-click, ⊕ and the touch long-press pick a resting order at
              // a price: only with an order panel (it takes the panel's margin
              // mode and leverage, same as the market overlay). Fake landscape
              // included: its confirm sheet portals into the rotated panel
              // (perp-chart-sheet's ModalSheetHost)
              {...(limitOrders && exchange !== undefined
                ? {
                    pickSizeText,
                    ...(band ? { pickPriceBand: band } : {}),
                    positionOrder,
                    onPickPrice: (
                      order: PickOrder,
                      raw: number,
                      touch: boolean,
                      ref: number | undefined,
                    ) => {
                      const price = truncPriceToTick(raw, tick);
                      if (!price) return;
                      // The ⊕ menu's items were built when it opened: the
                      // price may have crossed since (with quick-order
                      // confirmation off this click is the order)
                      const why = pickRefusalLive(
                        order,
                        Number(price),
                        { chart: ref, last: liveLast() },
                        Number(tick) || 0,
                      );
                      if (why) {
                        toast.info(why);
                        return;
                      }
                      // A finger pick keeps its dialog (#1161): the line's
                      // buttons are a mouse target, and small screens draw
                      // lines read-only
                      if (!touch && needsConfirmNow('chart-pick-line')) {
                        // A new pick replaces an unconfirmed draft; one in
                        // flight is left to finish
                        if (!chartPick) setDraft(lossDraftOf(order, price));
                        return;
                      }
                      setChartPick({
                        order,
                        price,
                        touch,
                        popoverShown: pickShown,
                      });
                    },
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
        {chartPick && exchange !== undefined ? (
          <ChartPickOrder
            // A new pick is a new order: fresh idempotency key and state
            key={`${chartPick.order.side}-${chartPick.order.kind}-${chartPick.price}`}
            exchange={exchange}
            symbol={symbol}
            pick={chartPick}
            priceType={priceType}
            popoverShown={pickShown}
            // Only this pick: a new one may have replaced it while its
            // request was in flight, and closing that would drop it unseen
            onClose={() => {
              const done = chartPick;
              setChartPick((cur) => (cur === done ? undefined : cur));
              setDraft((cur) => (cur === done ? undefined : cur));
            }}
          />
        ) : null}
        {positionMarket && exchange !== undefined ? (
          <ChartPositionMarket
            exchange={exchange}
            symbol={symbol}
            tool={positionMarket}
            onClose={() => setPositionMarket(undefined)}
          />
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
      {trading.dialogs}
      {positionActions.dialogs}
      {tpslPnl.popover}
      {draftSlCost.popover}
      {tpslCancel.dialogs}
      {tpslDrag.dialogs}
      {plans.dialogs}
      {inflight.dialogs}
      {tpslAmend.dialogs}
      {tpslSplit.dialogs}
      {tapMenu}
      {positionInfo.card}
      {planInfo.card}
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
