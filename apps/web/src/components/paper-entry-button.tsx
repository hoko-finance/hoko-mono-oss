import type { ExchangeId } from '@hoko/schemas';
import {
  Button,
  buttonVariants,
  cn,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@hoko/ui';
import { FlaskConical } from 'lucide-react';
import { t } from '@/i18n';
import { PAPER_ORIGIN, perpsUrl } from '@/lib/paper-mode';
import {
  type SwitchEntry,
  switchTradeModeHere,
  useSwitchEntry,
} from '@/lib/paper-switch/entries';

interface EntryProps {
  exchange: ExchangeId | undefined;
  symbol: string;
}

// Same height as the venue picker beside it (see the SelectTrigger's note
// in pages/perps.tsx)
const ENTRY_CLASS =
  'h-auto pointer-coarse:min-h-0 gap-1 px-1.5 py-0.75 font-semibold text-[11px] md:px-2.5 md:py-1 md:text-xs';

/**
 * Live host, perps venue row (#1901): the entry into paper trading,
 * carrying the venue and contract so paper opens on the same market.
 *
 * Two forms (#2352): for the switch allowlist a button that switches this
 * page in place (`inPage`); otherwise, behind `VITE_PAPER_ENTRY`, a plain
 * link to the paper origin (a separate deployment with its own api and
 * database, lib/paper-mode.ts).
 *
 * Same tab on purpose: the paper banner's "回实盘" (Back to live) is the
 * way back, and two tabs of near-identical terminals is how a user ends up
 * placing a real order thinking it's practice.
 */
export function PaperEntryButton({
  exchange,
  symbol,
  inPage = false,
}: EntryProps & { inPage?: boolean }) {
  // Below sm the label gives way to an icon: the ticker row at 375px has
  // ~343px, the contract + price + change take ~215 and the chart button +
  // venue picker ~85, so a ~83px 「Paper trading」 pushed the whole right
  // group onto a second line (#1930). The name stays the accessible label
  const content = (
    <>
      <FlaskConical
        aria-hidden
        data-paper-entry-icon=''
        className='size-3.5 sm:hidden'
      />
      <span className='max-sm:hidden'>{t('paper-entry')}</span>
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {inPage ? (
          <Button
            type='button'
            variant='outline'
            size='sm'
            aria-label={t('paper-entry')}
            className={ENTRY_CLASS}
            onClick={() => switchTradeModeHere('paper', { exchange, symbol })}
          >
            {content}
          </Button>
        ) : (
          <a
            href={perpsUrl(PAPER_ORIGIN, { exchange, symbol })}
            aria-label={t('paper-entry')}
            className={cn(
              buttonVariants({ variant: 'outline', size: 'sm' }),
              ENTRY_CLASS,
            )}
          >
            {content}
          </a>
        )}
      </TooltipTrigger>
      <TooltipContent side='bottom' className='max-w-64'>
        {t('paper-entry-hint')}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The live host's `PerpsVenueExtra` with the cross-origin entry switched on
 * (`VITE_PAPER_ENTRY=1`): the in-page button for the switch allowlist, the
 * link for everyone else. `entry` overrides the page's answer (tests)
 */
export function PaperEntryWithLink(
  props: EntryProps & { entry?: SwitchEntry },
) {
  const pageEntry = useSwitchEntry();
  const entry = props.entry ?? pageEntry;
  // Self-hosted live-only start (#2375): no link either — it would go to
  // the hosted paper site, which isn't public
  if (entry === 'unavailable') return null;
  const inPage = entry === 'in-page';
  return (
    <PaperEntryButton
      exchange={props.exchange}
      symbol={props.symbol}
      inPage={inPage}
    />
  );
}

/**
 * The live host's `PerpsVenueExtra` with the cross-origin entry off (the
 * default): the in-page button for the switch allowlist, nothing for
 * everyone else — the venue row exactly as it was before the switch existed
 */
export function PaperEntrySwitchOnly(
  props: EntryProps & { entry?: SwitchEntry },
) {
  const pageEntry = useSwitchEntry();
  if ((props.entry ?? pageEntry) !== 'in-page') return null;
  return (
    <PaperEntryButton exchange={props.exchange} symbol={props.symbol} inPage />
  );
}
