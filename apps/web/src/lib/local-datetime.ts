/**
 * Time zone label shared by the status bar clock (#1853) and the display
 * time zone (lib/display-time.ts, #1872).
 *
 * The date-time picker helpers that lived here (`toDatetimeLocal`,
 * `localTzLabel`) read the browser's zone; since #1875 pickers use the
 * display time zone — `fmtInputValue` / `parseInputValue` /
 * `displayTzLabel` in lib/display-time.ts. This file can't host them: it is
 * imported by display-time.ts, and the reverse import would be a cycle.
 */

/**
 * The same label for any offset (minutes east of UTC): the status bar clock
 * (#1853) labels both the exchange-day zone and the viewer's, and the two
 * must read alike
 */
export function tzLabelOf(off: number): string {
  const h = Math.floor(Math.abs(off) / 60);
  const m = Math.abs(off) % 60;
  return `UTC${off < 0 ? '-' : '+'}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}
