import { Settings } from 'lucide-react';
import { useState } from 'react';
import { ActionHint } from '@/components/hint';
import {
  TradeSettingsDialog,
  type TradeSettingsTab,
} from '@/components/trade-settings-dialog';
import { useMediaQuery } from '@/hooks/use-media-query';
import { t } from '@/i18n';
import { useMountedChartBridges } from '@/lib/vela/chart-bridges';

/**
 * Same breakpoint as the perps page's "desktop shows chart" (the negation of
 * SIDE_BY_SIDE_QUERY in perps.tsx): below it the chart is the small-screen
 * one, whose read-only lines decide which chart rows apply
 */
const DESKTOP_CHART_QUERY = '(min-width: 1024px)';

/**
 * The gear at the right end of the order panel's "开仓 / 平仓" (Open / Close)
 * row: opens the trade settings dialog (#1817) on its 订单 (Orders) tab —
 * confirmations and the fill sound. The chart toolbar's gear opens the
 * same dialog on 图表 (Chart). On small screens this is the way in as well:
 * the order panel is mounted there too.
 *
 * The chart tab's indicator / drawing rows and the shortcuts button need the
 * chart panel's bridges, which this sibling of the panel reads from where
 * the panel publishes them (chart-bridges.ts)
 */
export function PerpTradeSettingsButton() {
  const [open, setOpen] = useState(false);
  const label = t('perp-trade-settings');
  return (
    <>
      <ActionHint text={label}>
        <button
          type='button'
          aria-label={label}
          onClick={() => setOpen(true)}
          className='tap-area shrink-0 rounded-full px-1.5 text-muted-foreground hover:text-foreground'
        >
          {/* A gear rather than Settings2: the leverage box on the row below
              ends in a slider icon, and the two look too alike */}
          <Settings size={15} />
        </button>
      </ActionHint>
      {open ? (
        <PerpTradeSettingsDialog
          initialTab='orders'
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/**
 * The trade settings dialog opened from outside the chart toolbar, on any
 * tab: the order panel's gear (Orders), and the stop-limit confirm's
 * "交易设置 › 预设" link (Presets, #1830) — that one stacks over the confirm,
 * whose limit price follows the slippage live, so the user changes it and
 * closes back to an updated confirm
 */
export function PerpTradeSettingsDialog({
  initialTab,
  onClose,
}: {
  initialTab: TradeSettingsTab;
  onClose: () => void;
}) {
  const desktop = useMediaQuery(DESKTOP_CHART_QUERY);
  const bridges = useMountedChartBridges();
  return (
    <TradeSettingsDialog
      initialTab={initialTab}
      chart={{
        sheet: !desktop,
        visibility: bridges?.visibility,
        shortcuts: bridges?.shortcuts,
      }}
      onClose={onClose}
    />
  );
}
