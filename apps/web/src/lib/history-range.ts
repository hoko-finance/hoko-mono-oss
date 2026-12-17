import { parseInputValue, zonedParts } from './display-time';

/**
 * Date range of the asset page's history / review tabs.
 *
 * The user picks **calendar days** (both ends inclusive); the server takes a
 * half-open ms range `[fromTs, toTs)` (`historyRangeQuery` in
 * @hoko/schemas). The conversion lives here and only here: "which midnight"
 * is the one detail two copies would disagree on.
 *
 * Days start at midnight in the **display time zone** (#1875,
 * lib/display-time.ts), the clock every row in those lists is written in —
 * picking "11-30" in New York means New York's 11-30. The calendar's `Date`
 * objects (react-day-picker) only carry *which* day was picked, in their
 * local y / m / d fields; they're never read as instants.
 */

/** Calendar days, both inclusive (what the picker shows) */
export interface HistoryDays {
  from: Date;
  to: Date;
}

/** What the list endpoints take: half-open, ms UTC, either side optional */
export interface HistoryRange {
  fromTs?: number;
  toTs?: number;
}

export const HISTORY_PRESETS = ['today', '7d', '30d', '90d'] as const;
export type HistoryPreset = (typeof HISTORY_PRESETS)[number];

const PRESET_DAYS: Record<HistoryPreset, number> = {
  today: 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

/**
 * Today in the display zone, as a calendar `Date` (local midnight of that
 * y / m / d — what the day picker compares against)
 */
export function calendarToday(now: Date = new Date()): Date {
  const p = zonedParts(now.getTime());
  return new Date(p.year, p.month - 1, p.day);
}

/**
 * The calendar day `n` days after `d`. From the calendar fields, so it's a
 * whole day whatever a DST change does to hours
 */
function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

/** Midnight of a picked calendar day, in the display zone */
function dayStartTs(d: Date): number {
  return parseInputValue(`${ymd(d)}T00:00`);
}

/** Picked days → the endpoints' range. `null` = no range (all history) */
export function rangeOfDays(days: HistoryDays | null): HistoryRange {
  if (!days) return {};
  const [a, b] =
    days.from <= days.to ? [days.from, days.to] : [days.to, days.from];
  return {
    fromTs: dayStartTs(a),
    // The day after the last picked day, so that day is wholly inside
    toTs: dayStartTs(addDays(b, 1)),
  };
}

/** "Last N days" ends today and counts today as one of the N */
export function presetDays(
  preset: HistoryPreset,
  now = new Date(),
): HistoryDays {
  const to = calendarToday(now);
  return { from: addDays(to, 1 - PRESET_DAYS[preset]), to };
}

/** Which preset these days are, if any (to highlight it in the menu) */
export function presetOf(
  days: HistoryDays | null,
  now = new Date(),
): HistoryPreset | undefined {
  if (!days) return undefined;
  const r = rangeOfDays(days);
  return HISTORY_PRESETS.find((p) => {
    const q = rangeOfDays(presetDays(p, now));
    return q.fromTs === r.fromTs && q.toTs === r.toTs;
  });
}

/**
 * Query-key part. `undefined` when there's no range, so the unranged lists
 * keep the exact keys they had before (other panels share those caches)
 */
export function rangeKey(range: HistoryRange): string | undefined {
  if (range.fromTs === undefined && range.toTs === undefined) return undefined;
  return `range:${range.fromTs ?? ''}-${range.toTs ?? ''}`;
}

/** Query-string fields (Hono RPC query values are strings) */
export function rangeQuery(range: HistoryRange): {
  fromTs?: string;
  toTs?: string;
} {
  return {
    ...(range.fromTs !== undefined ? { fromTs: String(range.fromTs) } : {}),
    ...(range.toTs !== undefined ? { toTs: String(range.toTs) } : {}),
  };
}

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Trigger text: one day as `2026-11-30`, a span as `2026-11-01 ~ 2026-11-30` */
export function formatDays(days: HistoryDays): string {
  const [a, b] =
    days.from <= days.to ? [days.from, days.to] : [days.to, days.from];
  return ymd(a) === ymd(b) ? ymd(a) : `${ymd(a)} ~ ${ymd(b)}`;
}
