import type { ExchangeId } from '@hoko/schemas';
import type { ChartCell } from '@luxalgo/vela/workspace';
import { useEffect, useRef, useState } from 'react';
import type { ThemeColors } from '@/lib/chart-theme';
import { windowTradeKey } from '@/lib/markets/window-env';
import { alertEnvOf } from '@/lib/price-alerts/chart';
import {
  attachAlertTags,
  mountChartTradingLayers,
  pushOrderLines,
  withoutUndo,
} from '@/lib/vela/chart-trading';
import {
  compactTagsOf,
  useTouchTablet,
  watchNarrowCell,
} from '@/lib/vela/compact-tags';
import { type LineTip, LineTooltip } from '@/lib/vela/line-tooltip';
import { usePriceAlertTags } from '@/lib/vela/price-alert-tags';

/**
 * The price alerts of a 「行情」 window that trades nothing: its venue has no
 * account bound, or is set to "only watch". An alert needs no account, so it
 * is drawn, dragged and edited there as anywhere; a window that trades draws
 * its own with its orders (markets-window-trading.tsx).
 *
 * The same layers under the same key as a trading window's, so a window may
 * turn from one into the other; mounted once per contract, and empties them
 * on the way out
 */
export function MarketsWindowAlerts({
  cell,
  exchange,
  simulated,
  symbol,
  tick,
  colors,
  onEditAlert,
}: {
  cell: ChartCell;
  exchange: ExchangeId;
  /** Which of the venue's feeds the window shows */
  simulated: boolean;
  symbol: string;
  tick: string | undefined;
  colors: ThemeColors;
  onEditAlert: (alertId: string) => void;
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
  const { lines, callbacks } = usePriceAlertTags({
    exchange,
    env: alertEnvOf(simulated),
    symbol,
    tick,
    onEdit: onEditAlert,
  });
  const [tip, setTip] = useState<LineTip>();
  useEffect(
    () => attachAlertTags(cell.host, key, callbacks, setTip),
    [cell, key, callbacks],
  );
  useEffect(() => {
    let gone = false;
    void chart.ready().then(() => {
      if (!gone)
        // Nothing here asks for the trading reference price
        mountChartTradingLayers(
          chart,
          key,
          () => undefined,
          (fn) => withoutUndo(cell, fn),
        );
    });
    return () => {
      gone = true;
    };
  }, [cell, chart, key]);
  useEffect(() => {
    pushOrderLines(key, { colors, compactTags: compact }, lines);
  }, [key, colors, compact, lines]);
  const lastColors = useRef(colors);
  lastColors.current = colors;
  useEffect(
    () => () => pushOrderLines(key, { colors: lastColors.current }),
    [key],
  );
  return <LineTooltip tip={tip} />;
}
