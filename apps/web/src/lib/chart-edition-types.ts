import type {
  ActivityOrder,
  ExchangeId,
  Fill,
  PerpPlanOrder,
} from '@hoko/schemas';
import type { ComponentType } from 'react';
import type { PriceLevel } from '@/lib/chart-overlays';
import type {
  DraggableOrderSource,
  OrderLineModel,
} from '@/lib/vela/order-lines';
import type { ChartTimeframe } from '@/lib/vela/timeframes';

/**
 * Props of the TradingView chart component (#896).
 *
 * On the open-source path, not in lib/tv/: both implementations of the chart
 * seam (lib/chart-edition.ts and lib/chart-edition.oss.ts) export this
 * shape, and the open-source edition can't import lib/tv/ (the whole
 * directory is stripped on export). Props are defined only here and both
 * sides reference them, so the shape can't drift.
 */
export interface PerpTvChartProps {
  exchange: ExchangeId;
  simulated: boolean;
  symbol: string;
  /**
   * No chart until it's known: price precision (pricescale) is fixed at
   * resolveSymbol time
   */
  tick: string | undefined;
  /**
   * The panel's interval, shared with the basic chart: a custom one (`22m`,
   * `1W`) is drawn as is, aggregated in the datafeed
   */
  interval: ChartTimeframe;
  onIntervalChange: (v: ChartTimeframe) => void;
  /** "切回基础图表" (Switch back to basic chart) on load failure */
  onFallback: () => void;
  expanded: boolean;
  onToggleExpanded: () => void;
  /** My recent fills (drawn as marks on the candles, #600) */
  fills?: Fill[];
  /**
   * Open / liquidation / breakeven price lines (definition: priceLevels in
   * lib/chart-overlays; its per-order lines aren't used — orders go through
   * `orders`)
   */
  levels?: readonly PriceLevel[];
  /** TP/SL lines (protectionLevels, #1051) */
  protection?: readonly PriceLevel[];
  /**
   * Priced in-flight orders for the current contract: drawn grouped by price,
   * same as the basic chart (#1051), plus the TP/SL declared on them
   * (`perpTpsl`, drawn before the order fills)
   */
  orders?: readonly (DraggableOrderSource &
    Pick<Partial<ActivityOrder>, 'perpTpsl'>)[];
  /**
   * Orders the exchange placed for a triggered limit TP / SL that still rest
   * unfilled (`triggeredTpslInputs`): not in `orders`, merged with them as
   * read-only and labeled by their leg, same as the basic chart
   */
  triggeredOrders?: readonly OrderLineModel[];
  /**
   * Plan orders for the current account and contract (chartPlanOrders has
   * already dropped reduce-only ones, #1051)
   */
  planOrders?: readonly PerpPlanOrder[];
  /**
   * Base coin name: the quantity unit on price labels ("开仓 0.002 BTC" (Open
   * 0.002 BTC))
   */
  base?: string;
  /**
   * Show "交易所 · 合约 · 周期" (exchange · contract · interval) in the
   * background watermark — the basic chart's settings-drawer layer of the
   * same name; "Hoko Terminal" stays either way. Absent = on
   */
  symbolWatermark?: boolean;
  /**
   * The paper host's 「模拟交易」 line (chart setting `paperWatermark`).
   * Absent = on; ignored on the live host
   */
  paperWatermark?: boolean;
  /** TradingView's own settings turned the watermark off: write it back */
  onSymbolWatermarkChange?: (on: boolean) => void;
}

/**
 * Export shape of the seam. Every export of both implementations is typed by
 * these fields, and chart-edition.seam.test.ts assigns both modules to
 * `ChartEdition` wholesale and compares export names; if either side adds,
 * drops or reshapes something, typecheck or the test goes red right away.
 */
export interface ChartEdition {
  /**
   * Whether this build has TradingView (the open-source edition doesn't: the
   * library is licensed by application and stays out of the public repo)
   */
  TV_AVAILABLE: boolean;
  /**
   * null = no TradingView; callers must handle null, and the hosted edition
   * exports it as nullable too
   */
  PerpTvChart: ComponentType<PerpTvChartProps> | null;
}
