import { t } from '@/i18n';

/**
 * Copy trading (P1, not launched yet: the nav entry is commented out, and all
 * of the api's /copy-trading/* return 501).
 *
 * Planned shape: trader list (filter by ROE / max drawdown / win rate / risk
 * level) → copy settings (amount/ratio, per-trade and daily max loss,
 * automatic stop-loss) → risk disclosure confirmation → my copies
 * (pause/adjust).
 *
 * This page used to show a hard-coded set of traders with
 * "分润 10% / 8% / 12%" (profit share), ROE and copy PnL (#901): it looked
 * like real profit share arrangements and performance, would be read as a
 * promise once the source is public (#839 B), and the hosted edition
 * shouldn't show fake data long-term either. There's no real data source
 * yet, so both sections render only empty states; once /copy-trading/traders
 * and /follows are wired up, add loading / load-failed states per the
 * lib/load-errors convention. The original design's card layout is in git
 * history (this file before #901).
 */
export function CopyTradingPage() {
  return (
    <div className='mx-auto max-w-360 px-4 py-4 md:px-6 md:py-6'>
      <h1 className='font-bold text-[17px] md:text-lg'>
        {t('misc-copy-trading-bilingual')}
      </h1>

      <div className='mt-4 rounded-lg border border-input bg-card py-10 text-center text-[12px] text-faint md:mt-5'>
        {t('misc-no-traders-yet')}
      </div>

      {/* My copies */}
      <div className='mt-6 md:mt-8'>
        <h2 className='mb-2.5 font-bold text-sm md:text-base'>
          {t('misc-my-copy-trades')}
        </h2>
        <div className='rounded-lg border border-input bg-card py-8 text-center text-[12px] text-faint'>
          {t('misc-no-copy-trades-yet')}
        </div>
      </div>
    </div>
  );
}
