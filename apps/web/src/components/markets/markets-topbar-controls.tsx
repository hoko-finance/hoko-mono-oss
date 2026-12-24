import { cn } from '@hoko/ui';
import { ArrowDownUp, ChevronDown, Search } from 'lucide-react';
import { ActionHint } from '@/components/hint';
import { t } from '@/i18n';

/**
 * The Markets page topbar's bordered controls: the symbol search on the
 * left, the account and 「去交易」 on the right. They sit on one line and read as a
 * pair, so their box is one class string (#2277): the same height on every
 * pointer, the same radius and border, the same text size.
 *
 * Height is pinned with `pointer-coarse:min-h-7` on **both**: the shared
 * Select trigger and Button lift touch targets to 36 / 40px on coarse
 * pointers (iPad, phones), which is right for forms but made this pair
 * disagree with the 28px topbar the moment one of them came from a shared
 * primitive. The topbar row is the touch target here; 28px matches the
 * timeframe pins and layout button next to them.
 */
export const CONTROL_BOX =
  'h-7 pointer-coarse:min-h-7 rounded-md border px-2 text-xs';

/**
 * Opens the symbol search (#2286): the window's contract in bold and its
 * venue after it — the one control that replaced the exchange dropdown and
 * the contract picker. Fixed minimum width so switching from `BTCUSDT` to
 * `PEPEUSDT` doesn't push the interval pins along
 */
export function MarketsSymbolButton({
  ticker,
  venueLabel,
  onClick,
}: {
  ticker: string;
  venueLabel: string;
  onClick: () => void;
}) {
  return (
    <ActionHint text={t('markets-active-window-hint')}>
      <button
        type='button'
        onClick={onClick}
        aria-label={t('markets-search-trigger')}
        className={cn(
          CONTROL_BOX,
          'flex min-w-40 shrink-0 items-center gap-1.5 border-border text-foreground hover:bg-accent',
        )}
      >
        <Search className='size-3.5 shrink-0 text-muted-foreground' />
        <span className='font-mono font-semibold text-[13px]'>{ticker}</span>
        <span className='text-muted-foreground'>{venueLabel}</span>
        <ChevronDown className='ml-auto size-3.5 shrink-0 text-muted-foreground' />
      </button>
    </ActionHint>
  );
}

export function MarketsTradeButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type='button'
      onClick={onClick}
      className={cn(
        CONTROL_BOX,
        'flex shrink-0 items-center gap-1 border-border text-foreground hover:bg-accent',
      )}
    >
      <ArrowDownUp className='size-3.5' />
      {label}
    </button>
  );
}
