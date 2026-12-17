import {
  Calendar,
  cn,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@hoko/ui';
import { CalendarDays, X } from 'lucide-react';
import { useState } from 'react';
import { useMediaQuery } from '@/hooks/use-media-query';
import { currentLang, type MessageKey, t } from '@/i18n';
import { displayTzLabel } from '@/lib/display-time';
import {
  calendarToday,
  formatDays,
  HISTORY_PRESETS,
  type HistoryDays,
  type HistoryPreset,
  presetDays,
  presetOf,
} from '@/lib/history-range';

const PRESET_LABEL = {
  today: 'positions-today',
  '7d': 'positions-last-7-days',
  '30d': 'positions-last-30-days',
  '90d': 'positions-last-90-days',
} as const satisfies Record<HistoryPreset, MessageKey>;

/**
 * Date range of the asset page's history / review tabs: presets on the side,
 * a month calendar for a custom span. `null` = all time.
 *
 * Clicks are handled here rather than by react-day-picker's range logic:
 * with a range already picked, its next click **extends or trims** that
 * range, so picking a fresh span takes a clear first. Here it's always
 * "first click = start, second click = end" (either order), then close.
 */
export function HistoryRangePicker({
  value,
  onChange,
}: {
  value: HistoryDays | null;
  onChange: (days: HistoryDays | null) => void;
}) {
  const [open, setOpen] = useState(false);
  /** First click of a custom span, waiting for the second */
  const [anchor, setAnchor] = useState<Date | null>(null);
  const today = calendarToday();
  // Two months side by side where there's room: "last 30 days" crosses a
  // month boundary most of the time, and early in a month the current one
  // alone is nearly all disabled future days
  const twoMonths = useMediaQuery('(min-width: 640px)');
  const lastDay = value?.to ?? today;
  const preset = presetOf(value);
  const shown = anchor ? { from: anchor, to: anchor } : value;

  const commit = (days: HistoryDays | null) => {
    onChange(days);
    setAnchor(null);
    setOpen(false);
  };

  const onDay = (day: Date) => {
    if (!anchor) {
      setAnchor(day);
      return;
    }
    commit(
      day < anchor ? { from: day, to: anchor } : { from: anchor, to: day },
    );
  };

  const label = preset
    ? t(PRESET_LABEL[preset])
    : value
      ? formatDays(value)
      : t('positions-all-time');

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        // An unfinished span is dropped on close, not left half-picked
        if (!o) setAnchor(null);
      }}
    >
      <div className='flex items-center'>
        <PopoverTrigger asChild>
          <button
            type='button'
            aria-label={t('positions-date-range')}
            className={cn(
              'flex pointer-coarse:min-h-7 items-center gap-1 rounded-md bg-secondary/60 px-2 py-1 text-[11px]',
              value ? 'text-foreground' : 'text-muted-foreground',
              value && 'rounded-r-none',
            )}
          >
            <CalendarDays size={12} />
            <span className={cn(!preset && value && 'font-mono')}>{label}</span>
          </button>
        </PopoverTrigger>
        {value && (
          // Clearing is one tap from the bar, not "open, then find 全部时间"
          <button
            type='button'
            aria-label={t('positions-all-time')}
            onClick={() => onChange(null)}
            className='flex pointer-coarse:min-h-7 items-center self-stretch rounded-r-md border-background border-l bg-secondary/60 px-1.5 text-muted-foreground hover:text-foreground'
          >
            <X size={12} />
          </button>
        )}
      </div>
      <PopoverContent align='end' className='w-auto p-0'>
        <div className='flex flex-col sm:flex-row'>
          <div className='flex flex-wrap gap-1 border-input border-b p-2 sm:w-28 sm:flex-col sm:flex-nowrap sm:border-r sm:border-b-0'>
            <PresetButton
              active={!value && !anchor}
              onClick={() => commit(null)}
            >
              {t('positions-all-time')}
            </PresetButton>
            {HISTORY_PRESETS.map((p) => (
              <PresetButton
                key={p}
                active={!anchor && preset === p}
                onClick={() => commit(presetDays(p))}
              >
                {t(PRESET_LABEL[p])}
              </PresetButton>
            ))}
          </div>
          <div className='p-2'>
            <Calendar
              uiLang={currentLang()}
              mode='range'
              selected={shown ?? undefined}
              // The 2nd argument is the clicked day; the computed range is
              // ignored (see the component comment)
              onSelect={(_, day) => onDay(day)}
              numberOfMonths={twoMonths ? 2 : 1}
              // The last picked day's month sits on the right
              defaultMonth={
                twoMonths
                  ? new Date(lastDay.getFullYear(), lastDay.getMonth() - 1)
                  : lastDay
              }
              classNames={{ months: 'flex gap-4' }}
              // Outside days repeat across the two months, and in a range a
              // stray click on one starts the span in the wrong month
              showOutsideDays={false}
              disabled={{ after: today }}
              endMonth={today}
            />
          </div>
        </div>
        <p className='max-w-[19rem] border-input border-t px-3 py-2 text-[11px] text-faint sm:max-w-[38rem]'>
          {t('positions-date-range-basis-tz', { tz: displayTzLabel() })}
        </p>
      </PopoverContent>
    </Popover>
  );
}

function PresetButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type='button'
      onClick={onClick}
      className={cn(
        'pointer-coarse:min-h-7 rounded-md px-2 py-1 text-left text-[12px]',
        active
          ? 'bg-secondary text-foreground'
          : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}
