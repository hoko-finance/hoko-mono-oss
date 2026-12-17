import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  buttonVariants,
  cn,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@hoko/ui';
import type { ReactElement } from 'react';
import { toast } from 'react-toastify';
import { PaperLiveOffer } from '@/edition';
import { t } from '@/i18n';
import { usePaperReset, usePaperStatus } from '@/lib/paper-api';
import {
  CAN_SWITCH_TRADE_MODE,
  LIVE_ORIGIN,
  liveLinkTargetProps,
  perpsUrl,
} from '@/lib/paper-mode';
import { switchTradeModeHere } from '@/lib/paper-switch/entries';
import { fmtCcyAmount, fmtUsd } from '@/lib/perp-format';
import { usePerpExchange } from '@/lib/perp-orders';
import { usePerpSymbolBridge } from '@/lib/perp-symbol-bridge';

/**
 * Paper mode (#1901; since #2352 also a live host switched to paper): a strip at the bottom of the sticky top bar, so
 * it stays on screen while the page scrolls, on every page. The
 * paper terminal is otherwise pixel-identical to the live one, so this is
 * what keeps "practice" from being mistaken for "real" — it stays on every
 * page, with the virtual balance, the round (epoch: each reset starts a new
 * one) and the two actions: reset, and back to the live terminal.
 *
 * Balance and equity come from the paper wallet (`GET /paper/status`), not
 * the per-account portfolio: the OKX and Bitget paper accounts share one
 * wallet, so summing accounts would count it twice (#1908).
 */
export function PaperBanner({
  inPage = CAN_SWITCH_TRADE_MODE,
}: {
  /**
   * 「回实盘」 switches this page back in place (a live host switched to
   * paper, #2352) rather than linking to the live origin (the paper host)
   */
  inPage?: boolean;
} = {}) {
  const status = usePaperStatus();
  const exchange = usePerpExchange();
  // The contract the perps page has open (null on other pages → the live
  // perps page opens on its default)
  const symbol = usePerpSymbolBridge((b) => b.symbol) ?? undefined;
  const s = status.data;
  return (
    <div
      data-paper-banner=''
      className='h-(--paper-banner-h) border-warning/40 border-t bg-warning/10 text-xs'
    >
      {/* One row of fixed height (--paper-banner-h, index.css): it lives
          inside the sticky top bar (App.tsx), and every "viewport minus the
          top bar" layout subtracts that height — a row that wrapped on a
          narrow screen would push content under it. So nothing wraps; the
          narrow screen drops the equity, the round and the badge's tail */}
      <div className='mx-auto flex h-full max-w-360 items-center gap-x-3 overflow-hidden whitespace-nowrap px-4 md:gap-x-4 md:px-6'>
        <span className='shrink-0 rounded-md border border-warning/50 px-1.5 py-0.5 font-semibold text-[11px] text-warning'>
          <span className='md:hidden'>{t('paper-badge-short')}</span>
          <span className='hidden md:inline'>{t('paper-badge')}</span>
        </span>
        <span className='flex min-w-0 items-center gap-1.5'>
          {/* The label goes first on a phone: badge, amount and both
              actions must fit 320px (the amount carries the meaning) */}
          <span className='hidden text-muted-foreground sm:inline'>
            {t('paper-balance')}
          </span>
          <span className='truncate font-mono font-semibold'>
            {s ? fmtUsd(s.balance) : '—'}
          </span>
        </span>
        <span className='hidden items-center gap-1.5 md:flex'>
          <span className='text-muted-foreground'>{t('paper-equity')}</span>
          <span className='font-mono'>{s ? fmtUsd(s.equity) : '—'}</span>
        </span>
        {s ? (
          <span className='hidden text-muted-foreground md:inline'>
            {t('paper-epoch', { epoch: s.epoch })}
          </span>
        ) : null}
        <span className='ml-auto flex shrink-0 items-center gap-1 md:gap-2'>
          <ResetButton
            initial={
              s === undefined
                ? undefined
                : // USDT plus the coin balances a reset restores too (epic
                  // #1997): "back to $10,000" alone would read as if the
                  // BTC / ETH spent on options were gone for good
                  [
                    fmtUsd(s.initialBalance),
                    ...(s.coins ?? []).map((c) =>
                      fmtCcyAmount(c.initial, c.currency, { min: 0, max: 8 }),
                    ),
                  ].join(' + ')
            }
          />
          <BackToLiveTip>
            {inPage ? (
              <Button
                type='button'
                variant='ghost'
                size='sm'
                className={BACK_TO_LIVE_CLASS}
                onClick={() =>
                  switchTradeModeHere('live', { exchange, symbol })
                }
              >
                {t('paper-back-to-live')}
              </Button>
            ) : (
              <a
                href={perpsUrl(LIVE_ORIGIN, { exchange, symbol })}
                {...liveLinkTargetProps()}
                className={cn(
                  buttonVariants({ variant: 'ghost', size: 'sm' }),
                  BACK_TO_LIVE_CLASS,
                )}
              >
                {t('paper-back-to-live')}
              </a>
            )}
          </BackToLiveTip>
        </span>
      </div>
    </div>
  );
}

const BACK_TO_LIVE_CLASS = 'h-7 pointer-coarse:min-h-0 px-2 text-primary';

/**
 * The fee offer as a hover tooltip on 「回实盘」 (edition seam
 * PaperLiveOffer: hosted and paper editions); the generic open-source
 * edition renders the bare link.
 * `tapToOpen={false}`: the trigger is a navigation link — on touch a tap
 * already leaves the page, and a tap-opened tooltip would only flash (see
 * @hoko/ui tooltip.tsx). The card on the dashboard carries the same offer
 * for touch users.
 */
function BackToLiveTip({ children }: { children: ReactElement }) {
  if (!PaperLiveOffer) return children;
  const { TipText } = PaperLiveOffer;
  return (
    <Tooltip tapToOpen={false}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side='bottom' className='max-w-64'>
        <TipText />
      </TooltipContent>
    </Tooltip>
  );
}

/** `initial`: the opening balances, already formatted */
function ResetButton({ initial }: { initial: string | undefined }) {
  const reset = usePaperReset();
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant='outline'
          size='sm'
          disabled={reset.isPending}
          className='h-7 pointer-coarse:min-h-0 px-2.5'
        >
          {t('paper-reset')}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('paper-reset-title')}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('paper-reset-desc', {
              initial: initial ?? '—',
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('paper-reset-cancel')}</AlertDialogCancel>
          <AlertDialogAction
            className='bg-destructive text-destructive-foreground hover:bg-destructive/90'
            onClick={() =>
              reset.mutate(undefined, {
                onSuccess: (data) =>
                  toast.success(
                    t('paper-reset-done', { epoch: data.status.epoch }),
                  ),
                onError: () => toast.error(t('paper-reset-failed')),
              })
            }
          >
            {t('paper-reset-confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
