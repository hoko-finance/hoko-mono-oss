import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@hoko/ui';
import { useEffect, useState } from 'react';
import { TimeZoneList } from '@/components/time-zone-list';
import { t } from '@/i18n';
import { correctedNow } from '@/lib/corrected-clock';
import { delayToNextSecond, statusClockView } from '@/lib/status-clock';

/**
 * Status bar clock (#1853, #1872, #1873): the display time zone in the bar,
 * exchange-day and local time on hover (why: lib/status-clock.ts); a click
 * opens the time zone menu (TimeZoneList, the same list as the settings
 * page), like TradingView's clock. Time source: the chart's server
 * correction when a chart has installed it, else the device clock
 * (lib/corrected-clock.ts).
 *
 * The hover tooltip stays while the menu is closed only: with both open the
 * tooltip would sit on top of the list it describes.
 */
export function StatusBarClock() {
  const now = useSecondTick();
  const view = statusClockView(now);
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type='button'
              aria-label={`${view.text} · ${t('shell-time-zone-change')}`}
              className='whitespace-nowrap rounded px-1.5 tabular-nums transition-colors hover:bg-accent hover:text-foreground'
            >
              {view.text}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side='top'>
          <div className='flex flex-col gap-0.5 tabular-nums'>
            <ClockRow
              label={t('shell-clock-exchange-time')}
              at={view.exchange.at}
              tz={view.exchange.tz}
            />
            <ClockRow
              label={t('shell-clock-local-time')}
              at={view.local.at}
              tz={view.local.tz}
            />
            <div className='opacity-70'>
              {t('shell-clock-daily-open', { tz: view.exchange.tz })}
            </div>
            <div className='opacity-70'>{t('shell-time-zone-change')}</div>
          </div>
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        side='top'
        align='end'
        collisionPadding={12}
        className='w-64 p-0'
      >
        <TimeZoneList onPicked={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

function ClockRow({
  label,
  at,
  tz,
}: {
  label: string;
  at: string;
  tz: string;
}) {
  return (
    <div className='flex gap-3'>
      <span className='opacity-70'>{label}</span>
      <span className='ml-auto'>
        {at} {tz}
      </span>
    </div>
  );
}

/**
 * Re-renders just past each whole second of the corrected clock, not on a
 * free-running 1s interval (delayToNextSecond says why). A throttled
 * background tab skips seconds and lands right again on the next tick.
 */
function useSecondTick(): number {
  const [now, setNow] = useState(correctedNow);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const n = correctedNow();
      setNow(n);
      timer = setTimeout(tick, delayToNextSecond(n));
    };
    timer = setTimeout(tick, delayToNextSecond(correctedNow()));
    return () => clearTimeout(timer);
  }, []);
  return now;
}
