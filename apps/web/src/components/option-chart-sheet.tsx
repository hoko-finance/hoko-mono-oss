import { Button } from '@hoko/ui';
import { ChevronLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { useCloseOnBack } from '@/hooks/use-close-on-back';
import { t } from '@/i18n';
import { MODAL_FOOT, MODAL_SCROLL, ModalSheet } from './modal-sheet';

/**
 * Small-screen full-screen chart page for the selected option contract
 * (modelled on OKX's mobile option page): tapping "K 线" on a phone opens
 * this instead of switching the inline card, whose 300px chart leaves
 * indicators no room. Portrait only — unlike the perp chart sheet there's
 * no landscape mode; an option chart is read for the premium's shape, not
 * traded on.
 *
 * The page hands in the content (market summary, chart panel) so formatting
 * and data stay where the inline card already computes them. Back gesture /
 * Android back close it like the perp sheet (`useCloseOnBack`), instead of
 * leaving the options route.
 *
 * The body is a flex column: the page's chart takes `flex-1` and fills
 * whatever the summary above leaves (it folds), so the chart reaches the
 * footer on any phone height instead of a fixed 460px leaving a blank band
 * underneath. The footer's "交易" (Trade) button is the way back to the
 * order form — after reading the chart the next step is ordering, and the
 * back chevron at the top is out of thumb reach.
 */
export function OptionChartSheet({
  title,
  onClose,
  onTrade,
  children,
}: {
  /** The contract (BTC-05NOV26-70100-C) */
  title: string;
  onClose: () => void;
  /** Footer "交易" (Trade): the page closes the sheet and brings the form up */
  onTrade: () => void;
  children: ReactNode;
}) {
  useCloseOnBack(onClose);
  return (
    <ModalSheet
      bare
      onClose={onClose}
      // Same shell sizing as perp-chart-sheet (portrait branch): fill the
      // fixed outer layer instead of viewport units (#635), side safe areas
      // padded here because the portaled layer doesn't inherit body's (#619)
      className='absolute inset-0 h-auto max-h-none w-auto rounded-none border-0 pr-[env(safe-area-inset-right,0px)] pl-[env(safe-area-inset-left,0px)] md:max-h-none md:rounded-none'
    >
      <div className='flex shrink-0 items-center gap-1 border-border border-b px-2 pt-[max(0.5rem,env(safe-area-inset-top))] pb-1.5'>
        <button
          type='button'
          aria-label={t('option-chart-sheet-back')}
          onClick={onClose}
          className='tap-area p-1.5 text-foreground'
        >
          <ChevronLeft size={22} />
        </button>
        <span className='min-w-0 truncate font-mono font-semibold text-sm'>
          {title}
        </span>
      </div>
      {/* Still scrolls: with the summary unfolded on a short phone the
          chart's floor (the page sets it) plus the summary can exceed the
          screen */}
      <div className={`${MODAL_SCROLL} flex flex-col px-0`}>{children}</div>
      <div className={MODAL_FOOT}>
        <Button className='w-full' onClick={onTrade}>
          {t('option-chart-sheet-trade')}
        </Button>
      </div>
    </ModalSheet>
  );
}
