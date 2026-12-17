import type { DisplayTimeZone } from '@hoko/schemas';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  cn,
} from '@hoko/ui';
import { Check } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { t } from '@/i18n';
import { resolveTimeZone } from '@/lib/display-time';
import {
  alertTimeZoneOptions,
  type TimeZoneOption,
  timeZoneOptions,
} from '@/lib/time-zone-options';
import {
  updateDisplayTimeZone,
  useDisplayTimeZoneChoice,
} from '@/stores/display-prefs';

/**
 * The display time zone list (#1873): one component behind both entry
 * points — the status bar clock's menu and the settings row — so the two
 * can't drift on order, wording or what a pick does.
 *
 * Picking writes the account preference (stores/display-prefs.ts) and every
 * time on screen redraws at once; no reload, unlike the language switch —
 * nothing here is rendered by the server.
 *
 * On open the current choice is scrolled into view: with ~100 rows, the
 * user's own zone is usually far below the fold (TradingView does the same).
 */
export function TimeZoneList({
  onPicked,
  value,
  onPick,
  className,
}: {
  /** Close the surrounding popover */
  onPicked?: () => void;
  /**
   * Pick a zone for something else (a price alert's window, #2052) instead
   * of the display setting: `value` is an IANA name (the fixed rows resolve
   * to theirs), `onPick` gets one, and the account preference is left alone
   */
  value?: string;
  onPick?: (zone: string) => void;
  className?: string;
}) {
  const display = useDisplayTimeZoneChoice();
  // An IANA name marks its named row (UTC its own): the browser / exchange
  // rows are aliases of a named row and stay unmarked
  const current: DisplayTimeZone | string = onPick
    ? (value ?? display)
    : display;
  // Offsets read once per open: DST can't flip while the menu is up. An
  // alert's window takes the longer list (any IANA zone works there; the
  // display setting is held to TradingView's table)
  const picking = onPick !== undefined;
  const options: TimeZoneOption<string>[] = useMemo(
    () => (picking ? alertTimeZoneOptions() : timeZoneOptions()),
    [picking],
  );
  const fixed = options.slice(0, 3);
  const named = options.slice(3);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = listRef.current?.querySelector('[data-current="true"]');
    el?.scrollIntoView({ block: 'center' });
  }, []);
  const itemValue = (o: (typeof options)[number]) => `${o.label} ${o.keywords}`;
  const currentOption = options.find((o) => o.value === current);
  const pick = (tz: string) => {
    if (onPick) onPick(resolveTimeZone(tz as DisplayTimeZone));
    else if (tz !== current) updateDisplayTimeZone(tz as DisplayTimeZone);
    onPicked?.();
  };
  const row = (o: (typeof options)[number]) => (
    <CommandItem
      key={o.value}
      value={itemValue(o)}
      data-current={o.value === current}
      onSelect={() => pick(o.value)}
      className='text-xs'
    >
      <Check
        className={cn(
          'size-3.5 shrink-0',
          o.value === current ? 'opacity-100' : 'opacity-0',
        )}
      />
      <span className='truncate'>{o.label}</span>
    </CommandItem>
  );
  return (
    // Keyboard highlight starts on the current choice, not the first row
    <Command
      className={className}
      defaultValue={currentOption ? itemValue(currentOption) : undefined}
    >
      <CommandInput
        placeholder={t('shell-time-zone-search')}
        className='text-xs'
      />
      <CommandList ref={listRef} className='max-h-80'>
        <CommandEmpty className='py-4 text-center text-faint text-xs'>
          {t('shell-time-zone-empty')}
        </CommandEmpty>
        <CommandGroup>{fixed.map(row)}</CommandGroup>
        <CommandSeparator />
        <CommandGroup>{named.map(row)}</CommandGroup>
      </CommandList>
    </Command>
  );
}
