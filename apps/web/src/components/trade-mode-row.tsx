import { cn } from '@hoko/ui';
import { ArrowLeftRight } from 'lucide-react';
import { type MessageKey, t } from '@/i18n';
import {
  MISSING_SERVICE,
  type MissingService,
  TRADE_MODE,
  type TradeMode,
} from '@/lib/paper-mode';
import {
  type SwitchEntry,
  switchTradeModeHere,
  useSwitchEntry,
} from '@/lib/paper-switch/entries';

const MODES = [
  ['live', 'paper-trade-mode-live'],
  ['paper', 'paper-trade-mode-paper'],
] as const satisfies readonly (readonly [TradeMode, MessageKey])[];

/**
 * Settings page, live host (#2352): 「实盘 / 模拟」, the same switch as the
 * top-left product menu (`switchTradeMode`, an in-place reload). Shown to
 * the switch allowlist in live mode, and always in a switched page — the
 * way back to live never waits on the allowlist. Not on the paper host or
 * the paper-only build (`link`: the other product is another origin there,
 * reached from the top-left menu). Shaped like the language row beside it.
 *
 * A self-hosted copy that started only one backend (#2375, `unavailable`)
 * shows the row with both options disabled and the description replaced by
 * which service isn't running: the operator who turned it off should see
 * why the switch does nothing, rather than wonder where it went.
 * `entry` / `mode` / `missing` override the page's answers (tests)
 */
export function TradeModeRow({
  entry,
  mode = TRADE_MODE,
  missing = MISSING_SERVICE,
}: {
  entry?: SwitchEntry;
  mode?: TradeMode;
  missing?: MissingService;
} = {}) {
  const pageEntry = useSwitchEntry();
  const resolved = entry ?? pageEntry;
  const unavailable = resolved === 'unavailable';
  if (resolved !== 'in-page' && !unavailable) return null;
  return (
    <div
      data-trade-mode-row={unavailable ? 'unavailable' : ''}
      className='flex min-h-11 items-center gap-3 border-border border-t px-4 py-3.5'
    >
      <ArrowLeftRight
        size={17}
        className={unavailable ? 'text-muted-foreground' : 'text-primary'}
      />
      <div className='min-w-0 flex-1'>
        <div className='font-medium text-sm'>{t('paper-trade-mode')}</div>
        {unavailable ? (
          <div data-trade-mode-hint='' className='text-warning text-xs'>
            {t(
              missing === 'paper'
                ? 'paper-services-paper-off'
                : 'paper-services-live-off',
            )}
          </div>
        ) : (
          <div className='text-faint text-xs'>{t('paper-trade-mode-desc')}</div>
        )}
      </div>
      <div className='inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-input bg-background p-0.5'>
        {MODES.map(([m, label]) => (
          <button
            key={m}
            type='button'
            aria-pressed={m === mode}
            disabled={unavailable}
            onClick={() => {
              if (m !== mode) switchTradeModeHere(m);
            }}
            className={cn(
              'min-h-7 pointer-coarse:min-h-9 rounded-[6px] px-2.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50',
              m === mode
                ? 'bg-secondary font-semibold text-foreground'
                : 'text-muted-foreground enabled:hover:text-foreground',
            )}
          >
            {t(label)}
          </button>
        ))}
      </div>
    </div>
  );
}
