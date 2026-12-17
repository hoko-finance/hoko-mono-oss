import { z } from 'zod';

/**
 * Display time zone (#1872, epic #1877, Discussion #1871): which clock every
 * timestamp on screen is written in. One account-level value; the status
 * bar clock menu and the settings page edit the same one.
 *
 * - `browser`: the device's own zone (the default — tables and charts look
 *   exactly as before for everyone who never touches it);
 * - `exchange`: UTC+8, the exchanges' day (both open daily candles at 00:00
 *   UTC+8);
 * - `UTC`;
 * - one of the named zones below.
 *
 * Named zones are TradingView's table (97 in v32.2.0) so its chart can
 * follow the choice exactly; web's lib/tv/timezones.ts re-checks this list
 * against the library type. It lives here, not under lib/tv: the open-source
 * build has no TradingView but still needs the list.
 */
export const DISPLAY_PREFS_KEY = 'display:v1';

export const DISPLAY_TIME_ZONES = [
  'Africa/Cairo',
  'Africa/Casablanca',
  'Africa/Johannesburg',
  'Africa/Lagos',
  'Africa/Nairobi',
  'Africa/Tunis',
  'America/Anchorage',
  'America/Argentina/Buenos_Aires',
  'America/Bogota',
  'America/Caracas',
  'America/Chicago',
  'America/El_Salvador',
  'America/Halifax',
  'America/Juneau',
  'America/Lima',
  'America/Los_Angeles',
  'America/Mexico_City',
  'America/New_York',
  'America/Phoenix',
  'America/Santiago',
  'America/Sao_Paulo',
  'America/Toronto',
  'America/Vancouver',
  'Asia/Almaty',
  'Asia/Ashkhabad',
  'Asia/Bahrain',
  'Asia/Bangkok',
  'Asia/Chongqing',
  'Asia/Colombo',
  'Asia/Dhaka',
  'Asia/Dubai',
  'Asia/Ho_Chi_Minh',
  'Asia/Hong_Kong',
  'Asia/Jakarta',
  'Asia/Jerusalem',
  'Asia/Kabul',
  'Asia/Karachi',
  'Asia/Kathmandu',
  'Asia/Kolkata',
  'Asia/Kuala_Lumpur',
  'Asia/Kuwait',
  'Asia/Manila',
  'Asia/Muscat',
  'Asia/Nicosia',
  'Asia/Qatar',
  'Asia/Riyadh',
  'Asia/Seoul',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Asia/Taipei',
  'Asia/Tehran',
  'Asia/Tokyo',
  'Asia/Yangon',
  'Atlantic/Azores',
  'Atlantic/Reykjavik',
  'Australia/Adelaide',
  'Australia/Brisbane',
  'Australia/Perth',
  'Australia/Sydney',
  'Europe/Amsterdam',
  'Europe/Athens',
  'Europe/Belgrade',
  'Europe/Berlin',
  'Europe/Bratislava',
  'Europe/Brussels',
  'Europe/Bucharest',
  'Europe/Budapest',
  'Europe/Copenhagen',
  'Europe/Dublin',
  'Europe/Helsinki',
  'Europe/Istanbul',
  'Europe/Lisbon',
  'Europe/Ljubljana',
  'Europe/London',
  'Europe/Luxembourg',
  'Europe/Madrid',
  'Europe/Malta',
  'Europe/Moscow',
  'Europe/Oslo',
  'Europe/Paris',
  'Europe/Prague',
  'Europe/Riga',
  'Europe/Rome',
  'Europe/Sofia',
  'Europe/Stockholm',
  'Europe/Tallinn',
  'Europe/Vienna',
  'Europe/Vilnius',
  'Europe/Warsaw',
  'Europe/Zagreb',
  'Europe/Zurich',
  'Pacific/Auckland',
  'Pacific/Chatham',
  'Pacific/Fakaofo',
  'Pacific/Honolulu',
  'Pacific/Norfolk',
  'US/Mountain',
] as const;
export type DisplayNamedTimeZone = (typeof DISPLAY_TIME_ZONES)[number];

export const displayTimeZone = z.union([
  z.enum(['browser', 'exchange', 'UTC']),
  z.enum(DISPLAY_TIME_ZONES),
]);
export type DisplayTimeZone = z.infer<typeof displayTimeZone>;

/**
 * The value of `display:v1`. Only stores what the user changed; a missing
 * `timeZone` is `browser`
 */
export const displayPrefsDoc = z.object({
  timeZone: displayTimeZone.optional(),
});
export type DisplayPrefsDoc = z.infer<typeof displayPrefsDoc>;
