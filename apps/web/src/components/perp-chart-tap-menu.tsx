import { cn } from '@hoko/ui';
import type { ReactNode } from 'react';
import type { MessageKey } from '@/i18n';
import { t } from '@/i18n';
import type { PriceLevel } from '@/lib/chart-overlays';
import type { TapMenuItem } from '@/lib/vela/tap-menu';
import { ModalSheet } from './modal-sheet';
import { TpslPnlRows } from './perp-chart-tpsl-pnl';

const LABEL: Record<TapMenuItem, MessageKey> = {
  'close-all': 'perp-chart-menu-close-all',
  'close-break-even': 'perp-close-all-break-even',
  reverse: 'perp-chart-menu-reverse',
  'add-tp': 'perp-chart-menu-add-tp',
  'add-sl': 'perp-chart-menu-add-sl',
  'stop-break-even': 'perp-chart-menu-stop-break-even',
  'split-tp': 'perp-chart-menu-split-tp',
  'edit-tpsl': 'perp-chart-menu-edit-tpsl',
  'cancel-tpsl': 'perp-chart-menu-cancel-tpsl',
  'amend-plan': 'perp-chart-menu-amend-plan',
  'cancel-plan': 'perp-chart-menu-cancel-plan',
};

/**
 * Items that cancel / close get the down color: tapping them results in
 * "something less"
 */
const DESTRUCTIVE: ReadonlySet<TapMenuItem> = new Set([
  'close-all',
  'close-break-even',
  'cancel-tpsl',
  'cancel-plan',
]);

/**
 * Touch price-tag tap menu (#1050; small screens, and the desktop layout on
 * a touch screen since 2026-10-21): the title is the text on that
 * tag, with a row of actions below; TP/SL lines also get three estimated-PnL
 * rows (same as #1044's popover). The host opens the matching existing
 * dialog for the chosen item; nothing is submitted here.
 */
export function ChartTapMenu({
  title,
  items,
  level,
  info,
  tick,
  blocked,
  onPick,
  onClose,
}: {
  title: string;
  items: readonly TapMenuItem[];
  /** TP/SL line: with estimated PnL */
  level?: PriceLevel | undefined;
  /**
   * Entry line: the info rows the desktop hover card shows (touch has no
   * hover; perp-chart-line-info)
   */
  info?: ReactNode;
  tick: string | undefined;
  /**
   * Items listed but not doable now, with why: greyed, and the reason is
   * printed under the buttons (touch has no hover to ask a grey button)
   */
  blocked?: Partial<Record<TapMenuItem, string>>;
  onPick: (item: TapMenuItem) => void;
  onClose: () => void;
}) {
  return (
    // A pure action menu: tapping outside / Esc closes it (2026-11-13)
    <ModalSheet onClose={onClose} dismissible className='md:w-100'>
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        {/* pr-8 clears the shell's absolute ✕ (40px box at right-1): a long
        tag text (entry line with size + PnL) ran right up against it */}
        <div className='break-words pr-8 font-mono font-semibold text-sm'>
          {title}
        </div>
        {level?.est ? (
          <div className='rounded-md border border-border p-2.5 text-[11px]'>
            <TpslPnlRows level={level} tick={tick} />
          </div>
        ) : null}
        {info ? (
          <div className='max-h-[45dvh] overflow-y-auto rounded-md border border-border p-2.5 text-[11px]'>
            {info}
          </div>
        ) : null}
        {items.length ? (
          <div className='grid grid-cols-2 gap-2.5'>
            {items.map((it, i) => (
              <button
                key={it}
                type='button'
                disabled={blocked?.[it] !== undefined}
                onClick={() => onPick(it)}
                className={cn(
                  'rounded-lg border py-2.5 font-semibold text-sm disabled:pointer-events-none disabled:opacity-50',
                  DESTRUCTIVE.has(it)
                    ? 'border-destructive/60 text-destructive hover:bg-destructive/10'
                    : 'border-input hover:bg-secondary/60',
                  // An odd last item (a single one, or "撤销" (Cancel) after
                  // "修改 / 拆分止盈" (Edit / Split TP)) spans the full row
                  items.length % 2 === 1 &&
                    i === items.length - 1 &&
                    'col-span-2',
                )}
              >
                {t(LABEL[it])}
              </button>
            ))}
          </div>
        ) : null}
        {items.map((it) =>
          blocked?.[it] === undefined ? null : (
            <div
              key={it}
              className='text-[11px] text-muted-foreground leading-snug'
            >
              {t('perp-chart-menu-blocked', {
                v0: t(LABEL[it]),
                v1: blocked[it],
              })}
            </div>
          ),
        )}
      </div>
    </ModalSheet>
  );
}
