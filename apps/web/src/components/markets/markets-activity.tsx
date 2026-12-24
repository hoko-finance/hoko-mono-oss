import type { ExchangeId } from '@hoko/schemas';
import { lazy, Suspense, useEffect } from 'react';
import { PerpActivityFloat } from '@/components/perp-activity-float';
import { escRestoresChart } from '@/lib/vela/esc-passthrough';

/** The perps page's own panel; a large chunk, loaded when first opened */
const PerpPositionsPanel = lazy(async () => ({
  default: (await import('@/components/perp-positions-panel'))
    .PerpPositionsPanel,
}));

/**
 * The account's orders / positions floating over the 「行情」 page's charts
 * (#2521): the same panel and the same float as over the perps page's
 * expanded chart (PerpActivityFloat, lib/vela/activity-dock.ts). It lists
 * every account and contract, not the active window's; a click on a
 * contract puts the active window on it.
 *
 * Mounted only while open: this page has no place for the list in its flow,
 * and a hidden one would keep polling
 */
export function MarketsActivity({
  stage,
  frame,
  onPick,
  onClose,
}: {
  /** The chart's window area (`findChartStage`) */
  stage: HTMLElement;
  /** The positioned ancestor the float is placed in */
  frame: HTMLElement;
  onPick: (exchange: ExchangeId, symbol: string) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not one the chart or a dialog used (esc-passthrough.ts)
      if (e.key === 'Escape' && escRestoresChart(e)) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <PerpActivityFloat stage={stage} frame={frame} className='hidden'>
      <Suspense fallback={null}>
        <PerpPositionsPanel onPickInstrument={onPick} onCloseFloat={onClose} />
      </Suspense>
    </PerpActivityFloat>
  );
}
