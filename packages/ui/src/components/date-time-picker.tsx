import { Calendar as CalendarIcon, Clock } from 'lucide-react';
import { memo, useState } from 'react';
import type { Matcher } from 'react-day-picker';
import { cn } from '../lib/utils';
import { Calendar } from './calendar';
import { Popover, PopoverContent, PopoverTrigger } from './popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './select';

/**
 * Date + hour/minute picker (month calendar + hour/minute dropdowns).
 * Values are isomorphic with native datetime-local ('YYYY-MM-DDTHH:mm',
 * local wall clock), but min/max are hard constraints: out-of-range dates are
 * disabled in the calendar, out-of-range hours/minutes aren't in the
 * dropdowns, and every step's result is clamped back into range — the value
 * the caller receives is always valid.
 */

const pad = (n: number) => String(n).padStart(2, '0');

/** 'YYYY-MM-DDTHH:mm' (local) → Date; invalid/empty → null */
function parseLocal(s: string | null | undefined): Date | null {
  const m = s && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
  );
}
/** Date → 'YYYY-MM-DDTHH:mm' (external value) */
const toValue = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
/** Date → '2026-07-29 14:30' (trigger display) */
const toDisplay = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const startOfDay = (d: Date) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate());

interface Props {
  /** Current value, 'YYYY-MM-DDTHH:mm' or '' */
  value: string;
  onChange: (v: string) => void;
  /** Lower bound (inclusive), 'YYYY-MM-DDTHH:mm' */
  min?: string | null;
  /** Upper bound (inclusive), 'YYYY-MM-DDTHH:mm' */
  max?: string | null;
  placeholder?: string;
  className?: string;
}

/**
 * memo: calling pages usually run market-data polling, and each refresh
 * cascades re-renders down here; a cascade while the hour/minute Select is
 * open trips the radix-select + React 19 collection-ref loop. Props are all
 * strings/callbacks, so a shallow compare cuts it off — new call sites must
 * keep onChange referentially stable (passing setState directly is easiest).
 */
// The named function expression shares the name of the const it's assigned
// to: the standard way for a memo component to keep its DevTools display name
// and error stacks; what it shadows is itself.
// biome-ignore lint/suspicious/noShadow: as above — self-shadowing, not two variables
export const DateTimePicker = memo(function DateTimePicker({
  value,
  onChange,
  min,
  max,
  placeholder = '选择日期时间',
  className,
}: Props) {
  const [open, setOpen] = useState(false);

  const selected = parseLocal(value);
  const minDate = parseLocal(min);
  const maxDate = parseLocal(max);

  // Calendar disabling: days before the lower bound's day, after the upper
  // bound's day (the boundary days themselves stay; hour/minute handles them)
  const disabled: Matcher[] = [];
  if (minDate) disabled.push({ before: startOfDay(minDate) });
  if (maxDate) disabled.push({ after: startOfDay(maxDate) });

  /** Combine "day + hour + minute", clamp into [min, max], then emit */
  const commit = (day: Date, h: number, m: number) => {
    let d = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
    if (minDate && d < minDate) d = new Date(minDate);
    if (maxDate && d > maxDate) d = new Date(maxDate);
    onChange(toValue(d));
  };

  // Picking a date: keep the selected time; if none, use the lower bound's
  // time, else 00:00
  const onSelectDay = (day: Date | undefined) => {
    if (!day) return;
    const base = selected ?? minDate;
    commit(day, base?.getHours() ?? 0, base?.getMinutes() ?? 0);
  };

  /**
   * Hours allowed by min/max on this date (allowed if any minute from :00 to
   * :59 is valid)
   */
  const allowedHours = (day: Date) => {
    const out: number[] = [];
    for (let h = 0; h < 24; h++) {
      const lo = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h);
      const hi = new Date(
        day.getFullYear(),
        day.getMonth(),
        day.getDate(),
        h,
        59,
      );
      if (minDate && hi < minDate) continue;
      if (maxDate && lo > maxDate) continue;
      out.push(h);
    }
    return out;
  };
  /** Minutes allowed by min/max on this date + hour */
  const allowedMinutes = (day: Date, h: number) => {
    const out: number[] = [];
    for (let m = 0; m < 60; m++) {
      const t = new Date(
        day.getFullYear(),
        day.getMonth(),
        day.getDate(),
        h,
        m,
      );
      if (minDate && t < minDate) continue;
      if (maxDate && t > maxDate) continue;
      out.push(m);
    }
    return out;
  };

  const onHour = (h: number) => {
    if (!selected) return;
    // After changing the hour the old minute may be out of range → snap to
    // the nearest valid minute in that hour
    const mins = allowedMinutes(selected, h);
    const m = mins.includes(selected.getMinutes())
      ? selected.getMinutes()
      : (mins[0] ?? 0);
    commit(selected, h, m);
  };

  const hourOpts = selected ? allowedHours(selected) : [];
  const minuteOpts = selected
    ? allowedMinutes(selected, selected.getHours())
    : [];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(
          'flex w-full cursor-pointer items-center gap-2 rounded-md border border-input bg-card px-3 py-2.25 text-left text-sm outline-none',
          'hover:border-primary focus-visible:border-primary data-[state=open]:border-primary',
          className,
        )}
      >
        <CalendarIcon size={14} className='shrink-0 text-faint' />
        <span className={selected ? 'font-mono' : 'text-faint'}>
          {selected ? toDisplay(selected) : placeholder}
        </span>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-auto space-y-3 p-3'>
        <Calendar
          mode='single'
          selected={selected ?? undefined}
          onSelect={onSelectDay}
          disabled={disabled}
          defaultMonth={selected ?? minDate ?? undefined}
          startMonth={minDate ?? undefined}
          endMonth={maxDate ?? undefined}
        />
        <div className='flex items-center gap-2 border-border border-t pt-3'>
          <Clock size={14} className='text-muted-foreground' />
          <Select
            value={selected ? String(selected.getHours()) : undefined}
            onValueChange={(v) => onHour(Number(v))}
            disabled={!selected}
          >
            <SelectTrigger className='w-18 font-mono'>
              <SelectValue placeholder='时' />
            </SelectTrigger>
            <SelectContent className='max-h-56'>
              {hourOpts.map((h) => (
                <SelectItem key={h} value={String(h)} className='font-mono'>
                  {pad(h)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className='text-muted-foreground'>:</span>
          <Select
            value={selected ? String(selected.getMinutes()) : undefined}
            onValueChange={(v) =>
              selected && commit(selected, selected.getHours(), Number(v))
            }
            disabled={!selected}
          >
            <SelectTrigger className='w-18 font-mono'>
              <SelectValue placeholder='分' />
            </SelectTrigger>
            <SelectContent className='max-h-56'>
              {minuteOpts.map((m) => (
                <SelectItem key={m} value={String(m)} className='font-mono'>
                  {pad(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {!selected && (
            <span className='text-[11px] text-faint'>先选日期</span>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
});
