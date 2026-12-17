import { afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { displayPrefsDoc } from '@hoko/schemas';
import {
  browserTimeZone,
  displayTimeZone,
  displayTzLabel,
  fmtDateMinute,
  fmtDateSecond,
  fmtHms,
  fmtInputValue,
  fmtMonthDay,
  parseInputValue,
  resolveTimeZone,
  sameZonedDay,
  setDisplayTimeZone,
  zoneOffsetMin,
} from './display-time';
import { fmtClock, fmtTime } from './time-format';

// 2026-12-01 06:32:05 UTC
const AT = Date.parse('2026-12-01T06:32:05Z');

afterEach(() => setDisplayTimeZone(undefined));

describe('display time zone (#1872)', () => {
  test('never set = the browser zone, as before', () => {
    expect(displayTimeZone()).toBe(browserTimeZone());
    expect(resolveTimeZone('exchange')).toBe('Asia/Shanghai');
    expect(resolveTimeZone('UTC')).toBe('UTC');
  });

  test('the same instant in each choice', () => {
    setDisplayTimeZone('exchange');
    expect(fmtDateSecond(AT)).toBe('2026-12-01 14:32:05');
    setDisplayTimeZone('UTC');
    expect(fmtDateSecond(AT)).toBe('2026-12-01 06:32:05');
    setDisplayTimeZone('America/New_York');
    expect(fmtDateSecond(AT)).toBe('2026-12-01 01:32:05');
    setDisplayTimeZone('Asia/Kolkata');
    expect(fmtHms(AT)).toBe('12:02:05');
  });

  test('the shared table formats follow the choice', () => {
    setDisplayTimeZone('America/New_York');
    expect(fmtTime(AT)).toBe('2026-12-01 01:32');
    expect(fmtClock(AT)).toBe('01:32');
    expect(fmtTime(0)).toBe('—');
  });

  test('DST: New York is UTC-4 in summer, UTC-5 in winter', () => {
    const summer = Date.parse('2026-07-01T12:00:00Z');
    expect(zoneOffsetMin(summer, 'America/New_York')).toBe(-240);
    expect(zoneOffsetMin(AT, 'America/New_York')).toBe(-300);
    setDisplayTimeZone('America/New_York');
    expect(displayTzLabel(summer)).toBe('UTC-4');
    expect(fmtDateMinute(summer)).toBe('2026-07-01 08:00');
  });

  test('day comparisons use the display zone, not the browser', () => {
    // 23:30 and 00:30 New York time: different days there, same day in UTC+8
    const a = Date.parse('2026-12-02T04:30:00Z');
    const b = Date.parse('2026-12-02T05:30:00Z');
    expect(sameZonedDay(a, b, 'America/New_York')).toBe(false);
    expect(sameZonedDay(a, b, 'Asia/Shanghai')).toBe(true);
    expect(fmtMonthDay(a, 'America/New_York')).toBe('12-01');
  });

  test('date-time inputs round-trip as wall time in the zone, across DST', () => {
    const summer = Date.parse('2026-07-01T12:00:00Z');
    expect(fmtInputValue(summer, 'America/New_York')).toBe('2026-07-01T08:00');
    expect(parseInputValue('2026-07-01T08:00', 'America/New_York')).toBe(
      summer,
    );
    expect(parseInputValue('2026-12-01T01:32', 'America/New_York')).toBe(
      Date.parse('2026-12-01T06:32:00Z'),
    );
    expect(parseInputValue('2026-12-01T14:32', 'Asia/Shanghai')).toBe(
      Date.parse('2026-12-01T06:32:00Z'),
    );
    expect(Number.isNaN(parseInputValue('', 'UTC'))).toBe(true);
  });

  test('display:v1 accepts the menu choices and rejects unknown zones', () => {
    for (const timeZone of ['browser', 'exchange', 'UTC', 'America/New_York']) {
      expect(displayPrefsDoc.safeParse({ timeZone }).success).toBe(true);
    }
    expect(displayPrefsDoc.safeParse({}).success).toBe(true);
    // Would make every Intl formatter throw on every device that pulls it
    expect(
      displayPrefsDoc.safeParse({ timeZone: 'Mars/Olympus' }).success,
    ).toBe(false);
  });
});

/**
 * Browser-zone getters left in `src/`, each with the issue that moves it or
 * the reason it stays. Anything new must go through lib/display-time.ts —
 * one forgotten `getHours()` and two rows on one page disagree by hours.
 */
const ALLOWED: Record<string, string> = {
  // Calendar Date objects from the day picker: their local y / m / d fields
  // only name the picked day; instants are computed in the display zone
  'lib/history-range.ts': 'calendar day fields; instants via the display zone',
  'components/history-range-picker.tsx': 'calendar month navigation',
  'pages/options-pro.tsx':
    'pinned to Asia/Shanghai explicitly (OKX expiry day), not the browser',
  // Stays: the tooltip row is literally "your local time"
  'lib/status-clock.ts': 'the clock tooltip shows the browser time on purpose',
};

const BROWSER_ZONE =
  /\.get(?:FullYear|Month|Date|Day|Hours|Minutes|Seconds)\(\)|toLocale(?:Date|Time)String\(|toLocaleString\((?!\s*'en-US')|\.to(?:Time|Date)String\(|getTimezoneOffset\(/;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'test' && name !== 'probe') out.push(...sources(p));
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

test('no browser-zone time getters outside lib/display-time.ts', () => {
  const root = join(import.meta.dir, '..');
  const offenders: string[] = [];
  for (const file of sources(root)) {
    const rel = relative(root, file);
    if (rel === 'lib/display-time.ts' || rel in ALLOWED) continue;
    // Comments may name the old getters (explaining why they're gone)
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    if (BROWSER_ZONE.test(code)) offenders.push(rel);
  }
  expect(offenders).toEqual([]);
});
