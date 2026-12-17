import { Button, buttonVariants, cn } from '@hoko/ui';
import { ArrowUpRight } from 'lucide-react';
import { PaperLiveOffer } from '@/edition';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  CAN_SWITCH_TRADE_MODE,
  LIVE_ORIGIN,
  liveBindingUrl,
  liveLinkTargetProps,
  switchTradeMode,
} from '@/lib/paper-mode';

/**
 * The paper host's ways to the live terminal at the moments someone may be
 * ready for it (#1926) — besides the banner's 「回实盘」 and the top-left
 * product switcher, which are always there:
 * - the dashboard's top card (PaperLiveCta);
 * - the analysis tab, once the current round has enough closed trades to
 *   mean something (PaperAnalyticsLiveCta, threshold below);
 * - the login page's footer line (PaperLoginLiveHint).
 *
 * The card and the analysis prompt open the live binding wizard
 * (lib/paper-mode.ts liveBindingUrl); the login line opens the live
 * terminal itself (someone with an exchange account may already be a
 * Hoko Terminal user). Plain links in the same tab, as everywhere on paper.
 *
 * On a live host switched to paper (#2352) the live terminal is this same
 * origin, so each of them switches in place instead: the card and the
 * analysis prompt land on `/api-binding` in live mode, the login line
 * reloads the login page as live. `inPage` defaults to that answer
 */
export function PaperLiveCta({
  inPage = CAN_SWITCH_TRADE_MODE,
}: {
  inPage?: boolean;
} = {}) {
  return (
    <div
      data-paper-live-cta=''
      className='mb-3 flex flex-col gap-3 rounded-lg border border-accent-border bg-accent px-4 py-3.5 md:mb-4 md:flex-row md:items-center'
    >
      <div className='min-w-0 flex-1 text-[13px]'>
        <span className='font-semibold text-accent-foreground'>
          {t('paper-live-cta-title')}
        </span>{' '}
        <span className='text-muted-foreground'>
          {t('paper-live-cta-desc')}
        </span>
        {/* The live terminal's fee offer (edition seam: hosted and paper
            editions; the generic open-source edition has none);
            emphasized like the API management page's figure */}
        {PaperLiveOffer && (
          <span
            data-paper-live-offer=''
            className='font-semibold text-accent-foreground'
          >
            {t('paper-live-cta-offer-sep')}
            <PaperLiveOffer.CardLine />
          </span>
        )}
      </div>
      <LiveLink inPage={inPage} />
    </div>
  );
}

/**
 * Closed trades in the current round before the analysis tab suggests going
 * live. Conservative on purpose: below ~10 trades the win rate and the
 * expectancy are noise (one lucky trade moves them tens of percent), and a
 * "you're ready" nudge on that basis would be the product telling someone
 * to risk real money on a coin flip. Ten is the smallest sample where the
 * tab's own numbers start to say something; it only gates a link, never a
 * feature
 */
export const PAPER_LIVE_CTA_MIN_TRADES = 10;

export function PaperAnalyticsLiveCta({
  closedTrades,
  inPage = CAN_SWITCH_TRADE_MODE,
}: {
  closedTrades: number;
  inPage?: boolean;
}) {
  if (closedTrades < PAPER_LIVE_CTA_MIN_TRADES) return null;
  return (
    <section
      data-paper-analytics-live-cta=''
      className='flex flex-col gap-3 rounded-lg border border-accent-border bg-accent p-3.5 md:flex-row md:items-center'
    >
      <div className='min-w-0 flex-1 text-[13px]'>
        <div className='font-semibold text-accent-foreground'>
          {t('paper-live-cta-title')}
        </div>
        <div className='mt-0.5 text-muted-foreground'>
          {t('paper-analytics-live-cta-desc', { count: closedTrades })}
        </div>
      </div>
      <LiveLink inPage={inPage} />
    </section>
  );
}

// The button's own 32px on touch too: the base class's 40px floor
// (pointer-coarse:min-h-10) made this prompt's link the tallest thing on the
// card on an iPad / phone, louder than the banner's actions (h-7, same
// override) it sits under
const LIVE_LINK_CLASS =
  'pointer-coarse:min-h-0 shrink-0 gap-1 self-start md:self-auto';

function LiveLink({ inPage }: { inPage: boolean }) {
  if (inPage) {
    return (
      <Button
        type='button'
        size='sm'
        className={LIVE_LINK_CLASS}
        onClick={() => switchTradeMode('live', '/api-binding')}
      >
        {t('paper-live-cta-action')}
        <ArrowUpRight size={14} />
      </Button>
    );
  }
  return (
    <a
      href={liveBindingUrl()}
      {...liveLinkTargetProps()}
      className={cn(buttonVariants({ size: 'sm' }), LIVE_LINK_CLASS)}
    >
      {t('paper-live-cta-action')}
      <ArrowUpRight size={14} />
    </a>
  );
}

export function PaperLoginLiveHint({
  inPage = CAN_SWITCH_TRADE_MODE,
}: {
  inPage?: boolean;
} = {}) {
  return (
    <p
      data-paper-login-live-hint=''
      className='mt-6 text-center text-muted-foreground text-xs'
    >
      {tNodes('paper-login-live-hint', {
        v0: inPage ? (
          <Button
            type='button'
            variant='link'
            className='h-auto pointer-coarse:min-h-0 p-0 font-semibold text-xs'
            onClick={() => switchTradeMode('live')}
          >
            {t('paper-go-to-terminal')}
          </Button>
        ) : (
          <a
            href={LIVE_ORIGIN}
            {...liveLinkTargetProps()}
            className='font-semibold text-primary'
          >
            {t('paper-go-to-terminal')}
          </a>
        ),
      })}
    </p>
  );
}
