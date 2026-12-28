import { rthSpecFor, type TradFiSession } from '@hoko/market-hours';
import type { ExchangeId } from '@hoko/schemas';
import type { ChartCell } from '@luxalgo/vela/workspace';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { toast } from 'react-toastify';
import { MarketsLeverageDialog } from '@/components/markets/markets-leverage-dialog';
import { usePerpChartHost } from '@/components/perp-chart-host';
import { t } from '@/i18n';
import type { ThemeColors } from '@/lib/chart-theme';
import { windowTradeKey } from '@/lib/markets/window-env';
import { useWindowForm } from '@/lib/markets/window-form';
import { parsePerpSymbol } from '@/lib/perp-format';
import { usePerpInstrument } from '@/lib/perp-orders';
import { alertEnvOf } from '@/lib/price-alerts/chart';
import { AxisPlusButton } from '@/lib/vela/axis-plus-button';
import {
  attachChartTrading,
  chartRefPrice,
  mountChartTradingLayers,
  pushOrderLines,
  setChartOverlay,
  withoutUndo,
} from '@/lib/vela/chart-trading';
import {
  compactTagsOf,
  useTouchTablet,
  watchNarrowCell,
} from '@/lib/vela/compact-tags';
import { type LineTip, LineTooltip } from '@/lib/vela/line-tooltip';
import type { PickOrder } from '@/lib/vela/pick-orders';
import type { PositionOneClickRisk } from '@/lib/vela/position-one-click';
import type { PositionOrderEntry } from '@/lib/vela/position-order-menu';
import { usePriceAlertTags } from '@/lib/vela/price-alert-tags';
import type { HokoVelaProvider } from '@/lib/vela/provider';
import {
  type QuickTradeForm,
  QuickTradeFormProvider,
} from '@/lib/vela/quick-trade-bridge';
import { fromVelaTf } from '@/lib/vela/timeframes';

/** What the page's own menus ask of a window that trades */
export interface WindowTradeHandle {
  positionOrder: PositionOrderEntry | undefined;
  positionOneClick: PositionOneClickRisk;
  refPrice: () => number | undefined;
  hasFills: boolean | undefined;
}

export interface MarketsWindowTradingProps {
  cell: ChartCell;
  exchange: ExchangeId;
  simulated: boolean;
  symbol: string;
  tick: string | undefined;
  colors: ThemeColors;
  /** The hours the window shows (ETH / RTH); null = 24 / 7 */
  hours: TradFiSession | null;
  /** The newest price of the window's contract, off its own feed */
  latestTick: () => ReturnType<HokoVelaProvider['latestTick']>;
  /** Tells the page this window trades, null when it stops */
  onHandle: (chart: unknown, handle: WindowTradeHandle | null) => void;
  onDrawHline: (price: number) => void;
  onAddAlert: (price: number) => void;
  /** Opens the edit dialog of one of the window's price alerts */
  onEditAlert: (alertId: string) => void;
}

const EMPTY: never[] = [];

/**
 * One 「行情」 window that trades (epic #2516, #2519 / #2520): its contract's
 * positions, orders, TP/SL and fills drawn on it, and every way to act on
 * them, by the perps chart's own host and layers (perp-chart-host.tsx,
 * lib/vela/chart-trading.ts).
 *
 * **Mounted once per account × contract** (the page keys it by them): a
 * draft line, an open dialog or a request in flight belongs to what it was
 * made for, so another contract, venue or account starts from nothing
 * rather than inheriting a price or a size. The layers themselves stay on
 * the window's chart; this only empties them on the way out.
 */
export function MarketsWindowTrading(props: MarketsWindowTradingProps) {
  const {
    form,
    marginMode,
    leverageFailed,
    leverageUnset,
    leverageQ,
    confirmLeverage,
  } = useWindowForm(props.exchange, props.simulated, props.symbol);
  const [settingLeverage, setSettingLeverage] = useState(false);
  // The chart's own tick size may be missing (its request failed): orders
  // are priced to the contract's, read here as the perps page reads it
  const inst = usePerpInstrument(props.exchange, props.symbol).data;
  return (
    <QuickTradeFormProvider form={form}>
      <WindowTrading
        {...props}
        tick={props.tick ?? inst?.tickSize}
        form={form}
        leverageFailed={leverageFailed}
        leverageUnset={leverageUnset}
        onSetLeverage={() => setSettingLeverage(true)}
      />
      {settingLeverage && form ? (
        <MarketsLeverageDialog
          form={form}
          marginMode={marginMode}
          unset={leverageUnset}
          leverageQ={leverageQ}
          onConfirm={(next) => {
            confirmLeverage(next);
            setSettingLeverage(false);
          }}
          onClose={() => setSettingLeverage(false)}
        />
      ) : null}
    </QuickTradeFormProvider>
  );
}

function WindowTrading({
  cell,
  exchange,
  simulated,
  symbol,
  tick,
  colors,
  hours,
  latestTick,
  onHandle,
  onDrawHline,
  onAddAlert,
  onEditAlert,
  form,
  leverageFailed,
  leverageUnset,
  onSetLeverage,
}: MarketsWindowTradingProps & {
  form: QuickTradeForm | undefined;
  leverageFailed: boolean;
  leverageUnset: boolean;
  onSetLeverage: () => void;
}) {
  const { chart } = cell;
  const key = windowTradeKey(cell.id);
  const touchTablet = useTouchTablet();
  const [narrow, setNarrow] = useState(false);
  useEffect(() => watchNarrowCell(cell.host, setNarrow), [cell]);
  const compact = compactTagsOf({
    sheet: false,
    touchTablet,
    mainNarrow: narrow,
  });
  const host = usePerpChartHost({
    exchange,
    simulated,
    symbol,
    base: parsePerpSymbol(symbol).base,
    tick,
    compact,
    // The page's candles are last price only
    priceType: 'last',
    // No market popover here: orders go by the trade settings' loss amount
    popover: false,
    sharesQuickQty: false,
    limitOrders: true,
  });

  /**
   * Nothing is picked before this window knows its leverage and tick size: a
   * draft made without the leverage has no stop (the host would warn and
   * draw it bare) and would be sendable the moment it arrives; without the
   * tick the stop would be rounded to a whole number. A contract with no
   * leverage set on the exchange opens the dialog to set it: waiting would
   * never end
   */
  const now = { form, tick, leverageFailed, leverageUnset, onSetLeverage };
  const ready = useRef(now);
  ready.current = now;
  const notReady = useCallback(() => {
    const r = ready.current;
    if (r.form?.leverageSynced && r.tick) return false;
    if (r.form && r.tick && r.leverageUnset) {
      r.onSetLeverage();
      return true;
    }
    toast.info(
      t(
        !r.form || !r.tick
          ? 'perp-quick-panel-not-ready'
          : r.leverageFailed
            ? 'perp-failed-load-leverage-settings'
            : 'perp-quick-reading-leverage',
      ),
    );
    return true;
  }, []);
  const hosted = host.chart;
  const onPickPrice = (
    order: PickOrder,
    price: number,
    touch: boolean,
    ref: number | undefined,
  ) => {
    if (!notReady()) hosted.onPickPrice?.(order, price, touch, ref);
  };
  const positionOrder: PositionOrderEntry | undefined =
    hosted.positionOrder && {
      items: hosted.positionOrder.items,
      pick: (...args) => {
        if (!notReady()) hosted.positionOrder?.pick(...args);
      },
    };
  const latest = useRef({ ...hosted, tick, onPickPrice });
  latest.current = { ...hosted, tick, onPickPrice };

  // —— The page's menus (drawing right-click, floating bar, fills row) ——
  const refPrice = useCallback(() => chartRefPrice(key), [key]);
  const handle: WindowTradeHandle = {
    positionOrder,
    positionOneClick: host.positionOneClick,
    refPrice,
    hasFills: hosted.hasFills,
  };
  useLayoutEffect(() => {
    onHandle(chart, handle);
  });
  // A layout effect too: on a switch the old instance's passive cleanup runs
  // after the new one's layout effect and would take the new handle away
  useLayoutEffect(() => () => onHandle(chart, null), [chart, onHandle]);

  const { lines: alertLines, callbacks: alertTags } = usePriceAlertTags({
    exchange,
    env: alertEnvOf(simulated),
    symbol,
    tick,
    onEdit: onEditAlert,
  });

  // —— The pointer on this window's lines, and its right-click items ——
  const [tip, setTip] = useState<LineTip>();
  useEffect(
    () =>
      attachChartTrading(cell.host, chart, key, {
        host: () => latest.current,
        locked: () => false,
        tooltip: setTip,
        alerts: alertTags,
      }),
    [cell, chart, key, alertTags],
  );

  // —— The layers ——
  const latestTickRef = useRef(latestTick);
  latestTickRef.current = latestTick;
  useEffect(() => {
    let gone = false;
    void chart.ready().then(() => {
      if (!gone)
        mountChartTradingLayers(
          chart,
          key,
          () => latestTickRef.current(),
          (fn) => withoutUndo(cell, fn),
        );
    });
    return () => {
      gone = true;
    };
  }, [cell, chart, key]);
  /** The interval and ETH / RTH the fills are placed on */
  const [, bumpMarket] = useReducer((n: number) => n + 1, 0);
  useEffect(() => chart.on('market:changed', bumpMarket), [chart]);
  const { timeframe: vtf, session } = chart.market;
  const overlay = useMemo(() => {
    const tf = fromVelaTf(vtf ?? '');
    if (!tf.ok) return undefined;
    const rth = hours ? rthSpecFor(hours, session, tf.spec) : null;
    return {
      fills: hosted.fills,
      levels: hosted.levels,
      // The window's own layer draws them (high-low.ts)
      highLow: false,
      timeframe: tf.spec.tf,
      tick,
      compact,
      colors: { up: colors.up, down: colors.down, text: colors.text },
      ...(rth ? { rth } : {}),
    };
  }, [vtf, session, hours, hosted.fills, hosted.levels, tick, compact, colors]);
  useEffect(() => {
    if (overlay) setChartOverlay(key, overlay);
  }, [key, overlay]);
  const { orderLines } = hosted;
  useEffect(() => {
    pushOrderLines(
      key,
      { orderLines, colors, compactTags: compact },
      alertLines,
    );
  }, [key, orderLines, colors, compact, alertLines]);
  /** On the way out: the next contract starts on an empty chart */
  const lastOverlay = useRef(overlay);
  lastOverlay.current = overlay;
  const lastColors = useRef(colors);
  lastColors.current = colors;
  useEffect(
    () => () => {
      if (lastOverlay.current)
        setChartOverlay(key, {
          ...lastOverlay.current,
          fills: EMPTY,
          levels: EMPTY,
        });
      pushOrderLines(key, { orderLines: EMPTY, colors: lastColors.current });
    },
    [key],
  );

  return (
    <>
      <LineTooltip tip={tip} />
      <AxisPlusButton
        // The order layer's geometry (the default), not the plain plot's: it
        // knows the lines, so the ⊕ steps aside for their ×
        chartKey={key}
        refPrice={refPrice}
        tick={tick}
        {...(hosted.pickSizeText ? { sizeText: hosted.pickSizeText } : {})}
        {...(hosted.pickPriceBand ? { band: hosted.pickPriceBand } : {})}
        touchSource={chart.renderer}
        onDrawHline={onDrawHline}
        onAddAlert={onAddAlert}
        onPick={(order, price, touch) =>
          onPickPrice(order, price, touch, refPrice())
        }
      />
      {host.overlays}
    </>
  );
}
