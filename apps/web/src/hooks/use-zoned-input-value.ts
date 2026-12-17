import { useState } from 'react';
import {
  fmtInputValue,
  parseInputValue,
  resolveTimeZone,
} from '@/lib/display-time';
import { useDisplayTimeZoneChoice } from '@/stores/display-prefs';

/**
 * State for a date-time picker's `YYYY-MM-DDTHH:mm` that keeps meaning the
 * **same instant** when the display time zone changes.
 *
 * The picker value is zone-less wall time, read in the display zone only at
 * submit (`parseInputValue`). Kept as a plain string, a time entered as
 * 22:00 in UTC+8 silently became 22:00 New York after a switch from the
 * status bar clock — the picker still showing "22:00", the order closing 13
 * hours later (review of release #1884). Here a zone change rewrites the
 * string into the new zone: the picker then shows 09:00, the instant is
 * unchanged.
 *
 * The rewrite happens during render (React's "adjusting state when a prop
 * changes"), so no frame ever pairs the old string with the new zone.
 */
export function useZonedInputValue(
  initial = '',
): [string, (value: string) => void] {
  const [value, setValue] = useState(initial);
  const zone = useDisplayTimeZoneChoice();
  const [seenZone, setSeenZone] = useState(zone);
  if (zone !== seenZone) {
    setSeenZone(zone);
    if (value) {
      const ms = parseInputValue(value, resolveTimeZone(seenZone));
      // The display module already holds the new zone (stores/display-prefs
      // pushes it there before the store update that got us here)
      if (Number.isFinite(ms)) setValue(fmtInputValue(ms));
    }
  }
  return [value, setValue];
}
