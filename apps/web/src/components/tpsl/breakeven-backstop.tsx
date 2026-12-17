import { cn } from '@hoko/ui';
import { Hint } from '@/components/hint';
import { t } from '@/i18n';
import {
  backstopArmedPrice,
  backstopStateText,
} from '@/lib/breakeven-backstop';
import { fmtPrice } from '@/lib/price-format';

/**
 * The breakeven backstop (#1488) as the panels show it: its own name, never
 * "止损" (Stop-loss) — it isn't a stop the user set, can't be edited on its
 * own, and before the first TP fills it protects nothing. The ⓘ explains
 * what it is, because every other row next to it is something the user
 * configured.
 */
export function BackstopName({
  className,
  nested = false,
}: {
  className?: string;
  /** Host is a `<button>` (see Hint) */
  nested?: boolean;
}) {
  return (
    <Hint
      nested={nested}
      text={t('tpsl-breakeven-backstop-hint')}
      className={className}
    >
      {t('tpsl-breakeven-backstop')}
    </Hint>
  );
}

/**
 * "保本兜底 首档止盈后生效" (Breakeven backstop · Active after the first
 * take-profit) or "保本兜底 79,900": one inline segment for rows that list
 * legs one per line. `armedPriceText` is the formatted line (each surface
 * has its own tick / premium formatting), absent = dormant.
 */
export function BackstopInline({
  armedPriceText,
  className,
  nested = false,
}: {
  armedPriceText: string | undefined;
  className?: string;
  nested?: boolean;
}) {
  return (
    <span className={cn('inline-flex min-w-0 items-baseline gap-1', className)}>
      <BackstopName nested={nested} className='shrink-0 text-down' />
      <span
        className={cn(
          'truncate',
          armedPriceText === undefined
            ? 'font-sans text-muted-foreground'
            : 'font-mono',
        )}
      >
        {backstopStateText(armedPriceText)}
      </span>
    </span>
  );
}

/**
 * Editor preview (#1488): under the breakeven checkbox of forms that have no
 * "stop covers only X%" line to carry it, say that the part the stops don't
 * cover gets a backstop once the first TP fills. Whether to render is the
 * caller's `backstopPlanned` answer. `noStop` (#1645): the set has no stop
 * at all, so the backstop is the whole stop and the position is bare until
 * the first TP fills — said in the warning color.
 */
export function BackstopPreviewNote({
  className,
  noStop = false,
}: {
  className?: string;
  noStop?: boolean;
}) {
  return (
    <div
      className={cn(
        'text-[10.5px] leading-relaxed',
        noStop ? 'text-warning' : 'text-faint',
        className,
      )}
    >
      {noStop
        ? t('tpsl-breakeven-no-stop-until-first-tp')
        : t('tpsl-breakeven-backstop-preview')}
    </div>
  );
}

/**
 * The position's backstops in the perp TP/SL dialog (#1488), below the
 * editable list: read-only rows — the editor seeds user legs only (the api
 * keeps backstops out of `platformTpsl` and rejects editing them), and
 * whether one exists follows from breakeven and the stops' total, which the
 * list above edits.
 */
export function BackstopLegList({
  backstops,
  tick,
}: {
  backstops:
    | readonly {
        conditionalId: string;
        effectiveTriggerPrice?: string | undefined;
      }[]
    | undefined;
  tick: string | undefined;
}) {
  if (!backstops?.length) return null;
  return (
    <div className='mt-3 overflow-hidden rounded-md border border-input'>
      {backstops.map((b) => {
        const armed = backstopArmedPrice(b.effectiveTriggerPrice);
        return (
          <div
            key={b.conditionalId}
            className='flex items-baseline justify-between gap-2 border-border/60 border-b p-3 last:border-0'
          >
            <BackstopName className='whitespace-nowrap font-semibold text-down text-xs' />
            <span
              className={cn(
                'shrink-0 whitespace-nowrap',
                armed === undefined
                  ? 'text-[11px] text-faint'
                  : 'font-mono text-[13px] text-muted-foreground',
              )}
            >
              {backstopStateText(
                armed === undefined ? undefined : fmtPrice(armed, tick),
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}
