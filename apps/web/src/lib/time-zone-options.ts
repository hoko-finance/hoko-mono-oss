import {
  DISPLAY_TIME_ZONES,
  type DisplayNamedTimeZone,
  type DisplayTimeZone,
} from '@hoko/schemas';
import { t } from '@/i18n';
import {
  browserTimeZone,
  EXCHANGE_TIME_ZONE,
  zoneOffsetMin,
} from './display-time';
import { tzLabelOf } from './local-datetime';

/**
 * The display time zone menu (#1873): the status bar clock and the settings
 * page list exactly these, in this order — TradingView's menu, which users
 * already know: three fixed rows on top (browser / exchange / UTC), then the
 * named zones sorted by their offset **right now**, each written
 * `(UTC-4) New York`.
 *
 * Offsets are read at `now` rather than stored: New York is UTC-4 in summer
 * and UTC-5 in winter, and the menu should say what the clock will show.
 */

export interface TimeZoneOption<V extends string = DisplayTimeZone> {
  value: V;
  /** `(UTC-4) New York` */
  label: string;
  /** What the search box matches: label + IANA name */
  keywords: string;
  offset: number;
}

/**
 * City names where the IANA id's last segment isn't what people call it
 * (TradingView's menu writes these the same way)
 */
const CITY_NAMES: Partial<Record<DisplayNamedTimeZone, string>> = {
  'America/El_Salvador': 'San Salvador',
  'America/Argentina/Buenos_Aires': 'Buenos Aires',
  'Asia/Ashkhabad': 'Ashgabat',
  'Pacific/Auckland': 'New Zealand',
  'Pacific/Chatham': 'Chatham Islands',
  'Pacific/Fakaofo': 'Tokelau',
  'Pacific/Norfolk': 'Norfolk Island',
  'US/Mountain': 'Denver',
};

export function cityOf(zone: DisplayNamedTimeZone): string {
  return (
    CITY_NAMES[zone] ?? (zone.split('/').pop() ?? zone).replaceAll('_', ' ')
  );
}

/** `(UTC-4)`; `(UTC)` for zero, as in TradingView's menu */
function offsetTag(offset: number): string {
  return offset === 0 ? '(UTC)' : `(${tzLabelOf(offset)})`;
}

function namedOption<V extends string>(
  zone: V,
  city: string,
  now: number,
): TimeZoneOption<V> & { city: string } {
  const offset = zoneOffsetMin(now, zone);
  return {
    value: zone,
    label: `${offsetTag(offset)} ${city}`,
    keywords: zone,
    offset,
    city,
  };
}

function byOffset<V extends string>(
  rows: (TimeZoneOption<V> & { city: string })[],
): TimeZoneOption<V>[] {
  return rows
    .sort((a, b) => a.offset - b.offset || a.city.localeCompare(b.city))
    .map(({ city: _city, ...o }) => o);
}

function fixedOptions(now: number): TimeZoneOption[] {
  const browser = zoneOffsetMin(now, browserTimeZone());
  const exchange = zoneOffsetMin(now, EXCHANGE_TIME_ZONE);
  return [
    {
      value: 'browser',
      label: `${t('shell-time-zone-browser')} ${offsetTag(browser)}`,
      keywords: `browser local ${browserTimeZone()}`,
      offset: browser,
    },
    {
      value: 'exchange',
      label: `${t('shell-time-zone-exchange')} ${offsetTag(exchange)}`,
      keywords: 'exchange okx bitget',
      offset: exchange,
    },
    { value: 'UTC', label: 'UTC', keywords: 'utc gmt', offset: 0 },
  ];
}

export function timeZoneOptions(now: number = Date.now()): TimeZoneOption[] {
  return [
    ...fixedOptions(now),
    ...byOffset(
      DISPLAY_TIME_ZONES.map((zone) => namedOption(zone, cityOf(zone), now)),
    ),
  ];
}

/**
 * Zones in Vela's time zone table (`TIMEZONES`, 0.11.1) that the display
 * list lacks, with Vela's city names. The display list is TradingView's
 * table (its chart follows the setting, lib/tv/timezones.ts), which skips
 * the odd offsets — UTC-12, -11, -9:30, -3:30, -2, +8:45, +10:30, +11,
 * +13, +14. A price alert's window (#2052) is only an IANA name evaluated
 * on its own, so it can take any of them (2026-12-08: a user missed
 * UTC+14). `America/Denver` is left out: the display list has it as
 * `US/Mountain` (same zone, written "Denver"). time-zone-options.test.ts
 * checks Vela's table against this
 */
export const ALERT_EXTRA_TIME_ZONES: Readonly<Record<string, string>> = {
  'Etc/GMT+12': 'International Date Line West',
  'Pacific/Pago_Pago': 'Pago Pago',
  'Pacific/Marquesas': 'Marquesas Islands',
  'America/St_Johns': "St. John's",
  'America/Noronha': 'Fernando de Noronha',
  'Australia/Eucla': 'Eucla',
  'Australia/Lord_Howe': 'Lord Howe Island',
  'Pacific/Noumea': 'Nouméa',
  'Pacific/Apia': 'Apia',
  'Pacific/Kiritimati': 'Kiritimati',
};

/**
 * A price alert's window zones: the display list (same three fixed rows,
 * which resolve to an IANA name on pick) plus `ALERT_EXTRA_TIME_ZONES`,
 * all sorted by offset together. Not for the display setting
 */
export function alertTimeZoneOptions(
  now: number = Date.now(),
): TimeZoneOption<string>[] {
  return [
    ...fixedOptions(now),
    ...byOffset<string>([
      ...DISPLAY_TIME_ZONES.map((zone) => namedOption(zone, cityOf(zone), now)),
      ...Object.entries(ALERT_EXTRA_TIME_ZONES).map(([zone, city]) =>
        namedOption(zone, city, now),
      ),
    ]),
  ];
}

/** The label for the current choice (the settings row's value, `UTC-4`) */
export function timeZoneChoiceLabel(
  tz: DisplayTimeZone,
  now: number = Date.now(),
): string {
  return timeZoneOptions(now).find((o) => o.value === tz)?.label ?? String(tz);
}
