import type { CandlePriceType, ExchangeId } from '@hoko/schemas';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { useScopedState } from '@/hooks/use-scoped-state';
import { t } from '@/i18n';
import { useActivityTriggerOrders } from '@/lib/activity';
import {
  BREAKEVEN_KEY_PREFIX,
  ofTradeAccount,
  positionIdentity,
  priceLevels,
  protectionLevels,
} from '@/lib/chart-overlays';
import { needsConfirmNow, useNeedsConfirm } from '@/lib/confirm-prefs';
import {
  LADDER_NEXT_KEY_PREFIX,
  ladderPreviewText,
} from '@/lib/ladder-preview';
import {
  useOrdersFilledAwaitingSync,
  usePlansTriggeredAwaitingSync,
} from '@/lib/order-fill-sync';
import { fmtSize, parsePerpSymbol } from '@/lib/perp-format';
import {
  atrUnreadyText,
  lossLegsBlockText,
  lossPickPlan,
} from '@/lib/perp-loss-sizing';
import { usePerpTrackPrices } from '@/lib/perp-market';
import {
  usePerpAccount,
  usePerpFills,
  usePerpInstrument,
  usePerpOpenOrders,
  usePerpPositions,
  usePerpTakerFeeRate,
} from '@/lib/perp-orders';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import { legCancellable } from '@/lib/protection-cancel';
import { useTradeAccountId } from '@/lib/trade-account';
import { useDraftRisk, useLossFill, useSlippagePct } from '@/lib/trade-prefs';
import {
  BREAK_EVEN_STOP_BUTTON,
  decorateBreakEvenStop,
  hasEntryButtons,
} from '@/lib/vela/break-even-stop';
import { hasFillHistory } from '@/lib/vela/chart-body-menu-host';
import type { LineActionCallbacks } from '@/lib/vela/chart-trading';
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
import {
  BREAK_EVEN_BUTTON,
  positionOfEntryKey,
  REVERSE_BUTTON,
} from '@/lib/vela/position-lines';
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
import { useQuickTradeForm } from '@/lib/vela/quick-trade-bridge';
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
import {
  type TapMenuItem,
  tapMenuItems,
  tapMenuOpens,
} from '@/lib/vela/tap-menu';
import { positionHasLeg, withTrackPrices } from '@/lib/vela/tpsl-drag';
import { DRAG_SPLIT_BUTTON } from '@/lib/vela/tpsl-split-drag';
import {
  usePerpChartLayers,
  usePerpChartSessionStore,
  withTradingHidden,
} from '@/stores/ui';
import { breakEvenClosePrice } from './close-perp-position-dialog';
import { useChartBreakEvenStop } from './perp-chart-break-even-stop';
import { useChartDraftSlCost } from './perp-chart-draft-sl-cost';
import { useChartDraftTpsl } from './perp-chart-draft-tpsl';
import { useChartInflightTpsl } from './perp-chart-inflight-tpsl';
import { useChartPlanInfo, useChartPositionInfo } from './perp-chart-line-info';
import { type ChartPick, ChartPickOrder } from './perp-chart-pick-order';
import { useChartPlanOrders } from './perp-chart-plan-orders';
import { useChartPositionActions } from './perp-chart-position-actions';
import { ChartPositionMarket } from './perp-chart-position-market';
import { ChartTapMenu } from './perp-chart-tap-menu';
import { useChartTpslAmend } from './perp-chart-tpsl-amend';
import { useChartTpslCancel } from './perp-chart-tpsl-cancel';
import { useChartTpslDrag } from './perp-chart-tpsl-drag';
import { useChartTpslPnl } from './perp-chart-tpsl-pnl';
import { useChartTpslSplit } from './perp-chart-tpsl-split';
import { useChartTrading } from './perp-chart-trading';

/**
 * Everything one chart needs to show and trade one contract (epic #2516,
 * #2517): the account's positions / orders / fills on it, the hosts behind
 * each kind of line (amend, cancel, TP/SL, plan orders, close / reverse),
 * the draft line and the pick dialogs, and the dispatch between them.
 *
 * It used to be the body of the perps page's basic chart panel, one per
 * page. As a hook it takes only `(exchange, simulated, symbol)` and a few
 * switches and keeps all its state to itself, so the 「行情」 page runs one
 * per window (components/markets/markets-window-trading.tsx) and both pages
 * trade by the same rules. What it returns goes to the chart as is:
 * `chart` are the chart component's trading props (or `attachChartTrading`'s
 * host), `overlays` the dialogs and cards to render beside it.
 *
 * The order parameters (margin mode, leverage, size unit) come from
 * `useQuickTradeForm`: the order panel's on the perps page, the window's
 * own under a `QuickTradeFormProvider`.
 */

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
  const listedPlans = useMemo(
    () =>
      chartPlanOrders(
        ofTradeAccount(triggersQ.data?.exchangeSide ?? [], accountId).filter(
          (o) => o.exchange === exchange,
        ),
        symbol,
      ),
    [triggersQ.data, exchange, accountId, symbol],
  );
  /**
   * Plans the positions payload already shows as triggered while the plan
   * list hasn't caught up (plansTriggeredAwaitingSync): the plan line and
   * its "计划附带" legs beside the entry line and the position's own legs
   * otherwise. Keyed by a string, like fillSynced above
   */
  const triggerSynced = usePlansTriggeredAwaitingSync(listedPlans, positions);
  const triggerSyncedKey = [...triggerSynced].sort().join(',');
  const planOrders = useMemo(
    () =>
      triggerSyncedKey === ''
        ? listedPlans
        : listedPlans.filter(
            (p) => !triggerSyncedKey.split(',').includes(p.planOrderId),
          ),
    [listedPlans, triggerSyncedKey],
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

export interface PerpChartHostOptions {
  exchange: ExchangeId | undefined;
  simulated: boolean | undefined;
  symbol: string;
  base: string;
  tick: string | undefined;
  /** Small-screen chart page: lines are read-only (#949) */
  sheet?: boolean;
  /** Compact price tags (compact-tags.ts) */
  compact: boolean;
  /** The chart's price basis (#1054): what a stop triggers on */
  priceType: CandlePriceType;
  /** The market popover has a place on this chart (on and allowed here) */
  popover: boolean;
  /**
   * A draft sized from the loss amount writes its size into the market
   * popover's box. False where the page has no popover: the box is one per
   * browser, and the perps page would open with another venue's size in it
   */
  sharesQuickQty?: boolean;
  /** Bar replay holds this chart (#1251): an unconfirmed draft is dropped */
  replayLocked?: boolean;
  /** Right-click / ⊕ / position drawings place orders (PanelProps.limitOrders) */
  limitOrders: boolean;
}

export function usePerpChartHost({
  exchange,
  simulated,
  symbol,
  base,
  tick,
  sheet = false,
  compact,
  priceType,
  popover,
  sharesQuickQty = true,
  replayLocked = false,
  limitOrders,
}: PerpChartHostOptions) {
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
  const quickTrade = useQuickTradePrefsStore((s) => s.prefs.enabled);
  /**
   * The popover on screen here (turned on and not collapsed): off it, the
   * right-click / ⊕ orders and the draft line go by the trade settings'
   * loss amount, as under the popover's Loss unit (#1974; user 2026-12-07)
   */
  const quickMinimized = useQuickTradePrefsStore((s) => s.prefs.minimized);
  const pickShown = pickPopoverShown(popover, {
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
      stopPct: draftSizing.stopPct,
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
    if (!sharesQuickQty || draftLegBusy || !formUnit || !draftSide) return;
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
    sharesQuickQty,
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
    stopPct: draftSizing.stopPct,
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
            stopPct: draftSizing.stopPct,
            rewardRisk: draftRiskPrefs.rewardRisk,
            marginMode: draftSizing.marginMode,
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
  const lossDraftOf = (
    order: PickOrder,
    price: string,
  ): ChartPick | undefined => {
    // How it's sized is fixed now, at the pick (ChartPick.popoverShown)
    const stamp = { popoverShown: pickShown };
    if (!pickLossUnit) return { order, price, ...stamp };
    const lev = formHere?.leverage[order.side === 'buy' ? 'long' : 'short'];
    const risk = {
      side: order.side,
      leverage: lev ?? 0,
      stopPct: draftSizing.stopPct,
      rewardRisk: draftRiskPrefs.rewardRisk,
    };
    const legs = lossUnitDraftLegs({ ...risk, anchor: Number(price), tick });
    if (!legs) {
      // No ATR yet (#2514): no draft at all — a plain one would be an order
      // without the stop the settings ask for
      const unready = atrUnreadyText(risk.stopPct);
      if (unready !== undefined) {
        toast.warning(t('perp-chart-draft-atr-v0', { v0: unready }));
        return undefined;
      }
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
   * The positions with the ticker's last / mark / index price (#1630): a
   * dragged TP/SL is judged on its own trigger track (a new TP on last), and
   * the chart's last close won't do — it follows the chart's price type
   * (#1054). The mark is the ticker's too (why: `withTrackPrices`). Shares
   * the perps page's market query.
   */
  const tracks = usePerpTrackPrices({
    exchange,
    simulated,
    symbol,
    // Six windows on the 「行情」 page each poll their own contract
    poll: positions.length > 0,
  });
  const trackPositions = useMemo(
    () =>
      withTrackPrices(positions, {
        last: tracks.last,
        mark: tracks.mark,
        index: tracks.index,
      }),
    [positions, tracks.last, tracks.mark, tracks.index],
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
    // Not gated on the TP/SL layer (like the drag-out host): "保本止损"
    // (Break-even stop, #2527) moves a stop whose line is hidden. Only
    // lines that are drawn can be dragged, so nothing else changes
    protection,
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
      id === BREAK_EVEN_STOP_BUTTON
        ? breakEvenStopTitle(key)
        : isInflightButton(id)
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
      if (id === BREAK_EVEN_STOP_BUTTON) {
        const who = positionOfEntryKey(key);
        if (who) breakEvenStop.open(who);
        return;
      }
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
  // "保本止损" (Break-even stop) in the entry line's menu (#2527)
  const breakEvenStop = useChartBreakEvenStop({
    tick,
    positions: trackPositions,
    protection,
    stale: positionsStale,
    busy: (who) =>
      tpslDrag.busyWhos.has(who) ||
      tpslAmend.busyWhos.has(who) ||
      tpslSplit.busyWhos.has(who) ||
      // Being canceled (×): only the line itself says so
      protection.some(
        (lv) =>
          lv.who === who &&
          layerLines.some((l) => l.key === lv.key && l.phase !== 'idle'),
      ),
    place: (who, price) => tpslDrag.placeAt(who, 'sl', price),
    move: tpslAmend.moveTo,
  });
  const tapStop = tapWho ? breakEvenStop.itemOf(tapWho) : undefined;
  // The same on desktop (#2541): a button on the entry line
  const breakEvenStopTitle = (key: string) => {
    const who = positionOfEntryKey(key);
    const item = who ? breakEvenStop.itemOf(who) : undefined;
    if (item?.blocked !== undefined)
      return t('perp-chart-menu-blocked', {
        v0: t('perp-chart-menu-stop-break-even'),
        v1: item.blocked,
      });
    return item?.price === undefined
      ? undefined
      : t('perp-chart-break-even-stop-button-title', {
          v0: fmtPrice(item.price, tick),
        });
  };
  // As a string: the plan is judged anew on every render, the lines handed to
  // the chart change only when a button does
  const stopButtons = JSON.stringify(
    layerLines.filter(hasEntryButtons).flatMap((l) => {
      const { listed, blocked } = breakEvenStop.itemOf(l.ref);
      return listed ? [[l.ref, blocked === undefined ? 'on' : 'muted']] : [];
    }),
  );
  const shownLines = useMemo(
    () => decorateBreakEvenStop(layerLines, new Map(JSON.parse(stopButtons))),
    [layerLines, stopButtons],
  );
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
              breakEven: positions.some(
                (p) =>
                  positionIdentity(p) === tapWho &&
                  breakEvenClosePrice(
                    p,
                    Number(tick) || 0,
                    decimalsOf(tick),
                  ) !== undefined,
              ),
              breakEvenStop: tapStop?.listed === true,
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
    else if (item === 'close-break-even')
      positionActions.lineActions.button(key, BREAK_EVEN_BUTTON);
    else if (item === 'reverse')
      positionActions.lineActions.button(key, REVERSE_BUTTON);
    else if ((item === 'add-tp' || item === 'add-sl') && who)
      tpslDrag.openEditor(who, item === 'add-tp' ? 'tp' : 'sl');
    else if (item === 'stop-break-even' && who) breakEvenStop.open(who);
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
        {...(tapStop?.blocked
          ? { blocked: { 'stop-break-even': tapStop.blocked } }
          : {})}
        onPick={pickTap}
        onClose={() => setTapKey(null)}
      />
    ) : null;
  const onPickPrice = (
    order: PickOrder,
    raw: number,
    touch: boolean,
    ref: number | undefined,
  ) => {
    // Every level below is written to the tick: without one the stop would be
    // rounded to a whole number
    if (!tick) {
      toast.info(t('perp-quick-panel-not-ready'));
      return;
    }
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
      const next = chartPick ? undefined : lossDraftOf(order, price);
      if (next) setDraft(next);
      return;
    }
    setChartPick({
      order,
      price,
      touch,
      popoverShown: pickShown,
    });
  };
  return {
    position,
    layers,
    positionDefaults,
    positionOneClick,
    /** The chart's trading props */
    chart: {
      fills: layers.fills ? fills : NO_FILLS,
      hasFills,
      levels: staticLevels,
      // Turning off the order layer only stops drawing resting-order
      // lines (so nothing is draggable); orders are still fed to
      // useChartTrading — an open amend dialog relies on it to know
      // "the order still exists", and cutting it would falsely report
      // the order gone
      orderLines: shownLines,
      // Given on small screens too: when read-only canGrab is always
      // false (no drag, no ×), only its tap is used — tap a price tag
      // to amend / cancel (#1005)
      orderDrag: inflight.wrapOrderDrag(trading.orderDrag),
      lineActions,
      // Right-click, ⊕ and the touch long-press pick a resting order at
      // a price: only with order parameters to take (margin mode and
      // leverage, same as the market overlay). Fake landscape included:
      // its confirm sheet portals into the rotated panel
      // (perp-chart-sheet's ModalSheetHost)
      ...(limitOrders && exchange !== undefined
        ? {
            pickSizeText,
            ...(band ? { pickPriceBand: band } : {}),
            positionOrder,
            onPickPrice,
          }
        : {}),
    },
    /** Dialogs, menus and hover cards; all portal or place themselves */
    overlays: (
      <>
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
        {trading.dialogs}
        {positionActions.dialogs}
        {tpslPnl.popover}
        {draftSlCost.popover}
        {tpslCancel.dialogs}
        {tpslDrag.dialogs}
        {plans.dialogs}
        {inflight.dialogs}
        {tpslAmend.dialogs}
        {breakEvenStop.dialogs}
        {tpslSplit.dialogs}
        {tapMenu}
        {positionInfo.card}
        {planInfo.card}
      </>
    ),
  };
}
