import { afterEach, describe, expect, test } from 'bun:test';
import { TIMEZONES } from '@luxalgo/vela/widget';
import { fireEvent, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import { displayTimeZone, setDisplayTimeZone } from '@/lib/display-time';
import { fmtTime } from '@/lib/time-format';
import {
  ALERT_EXTRA_TIME_ZONES,
  alertTimeZoneOptions,
  timeZoneChoiceLabel,
  timeZoneOptions,
} from '@/lib/time-zone-options';
import { updateDisplayTimeZone } from '@/stores/display-prefs';
import { setupDom, typeInto } from '../test/dom';
import { TimeZoneList } from './time-zone-list';

setupDom();

afterEach(() => {
  updateDisplayTimeZone('browser');
  setDisplayTimeZone(undefined);
});

// Winter: New York UTC-5, Sydney UTC+11
const WINTER = Date.parse('2026-12-01T06:32:05Z');
const SUMMER = Date.parse('2026-07-01T12:00:00Z');

describe('time zone options (#1873)', () => {
  test('browser / exchange / UTC on top, then named zones by offset', () => {
    const o = timeZoneOptions(WINTER);
    expect(o.slice(0, 3).map((x) => x.value)).toEqual([
      'browser',
      'exchange',
      'UTC',
    ]);
    const named = o.slice(3);
    for (let i = 1; i < named.length; i++) {
      expect(named[i - 1]!.offset).toBeLessThanOrEqual(named[i]!.offset);
    }
    expect(o[1]!.label).toBe(`${t('shell-time-zone-exchange')} (UTC+8)`);
  });

  test('labels read like TradingView and follow DST at the given instant', () => {
    const at = (now: number, v: string) =>
      timeZoneOptions(now).find((x) => x.value === v)?.label;
    expect(at(WINTER, 'America/New_York')).toBe('(UTC-5) New York');
    expect(at(SUMMER, 'America/New_York')).toBe('(UTC-4) New York');
    expect(at(WINTER, 'Asia/Kathmandu')).toBe('(UTC+5:45) Kathmandu');
    expect(at(WINTER, 'Europe/London')).toBe('(UTC) London');
    expect(at(WINTER, 'US/Mountain')).toBe('(UTC-7) Denver');
    expect(at(WINTER, 'Pacific/Chatham')).toBe('(UTC+13:45) Chatham Islands');
    expect(timeZoneChoiceLabel('UTC', WINTER)).toBe('UTC');
  });
});

describe('TimeZoneList (#1873)', () => {
  test('marks the current choice, and a pick changes every formatted time', () => {
    let picked = 0;
    const { container } = render(<TimeZoneList onPicked={() => picked++} />);
    const view = within(container);
    const current = container.querySelector('[data-current="true"]');
    expect(current?.textContent).toContain(t('shell-time-zone-browser'));

    const ny = view.getByText(/\) New York$/);
    fireEvent.click(ny);
    expect(picked).toBe(1);
    expect(displayTimeZone()).toBe('America/New_York');
    expect(fmtTime(WINTER)).toBe('2026-12-01 01:32');
  });

  test('the search box filters by city and by IANA id', () => {
    const { container } = render(<TimeZoneList />);
    const input = container.querySelector('input');
    if (!input) throw new Error('no search box');
    typeInto(input, 'kolkata');
    const rows = [...container.querySelectorAll('[cmdk-item]')].filter(
      (r) => r.getAttribute('aria-hidden') !== 'true',
    );
    expect(rows.map((r) => r.textContent)).toEqual(['(UTC+5:30) Kolkata']);
  });
});

describe('price alert window zones (2026-12-08)', () => {
  test("every zone in Vela's table is offered (Denver as US/Mountain, UTC as its row)", () => {
    const values = new Set(alertTimeZoneOptions(WINTER).map((o) => o.value));
    const alias: Record<string, string> = {
      'Etc/UTC': 'UTC',
      'America/Denver': 'US/Mountain',
    };
    const missing = TIMEZONES.map((z) => alias[z.value] ?? z.value).filter(
      (v) => !values.has(v),
    );
    expect(missing).toEqual([]);
    // The extras are exactly what the display list lacks
    for (const zone of Object.keys(ALERT_EXTRA_TIME_ZONES)) {
      expect(timeZoneOptions(WINTER).some((o) => o.value === zone)).toBe(false);
    }
  });

  test('UTC+14 and UTC-12 sit at the ends, sorted with the rest', () => {
    const named = alertTimeZoneOptions(WINTER).slice(3);
    expect(named[0]?.label).toBe('(UTC-12) International Date Line West');
    expect(named.at(-1)?.label).toBe('(UTC+14) Kiritimati');
    for (let i = 1; i < named.length; i++) {
      expect(named[i - 1]!.offset).toBeLessThanOrEqual(named[i]!.offset);
    }
  });

  test('the alert picker lists them and hands back the IANA name; the display setting does not', () => {
    let zone = '';
    const { container } = render(
      <TimeZoneList value='Asia/Shanghai' onPick={(z) => (zone = z)} />,
    );
    fireEvent.click(within(container).getByText('(UTC+14) Kiritimati'));
    expect(zone).toBe('Pacific/Kiritimati');
    expect(displayTimeZone()).not.toBe('Pacific/Kiritimati');

    const display = render(<TimeZoneList />);
    expect(display.container.textContent).not.toContain('Kiritimati');
  });
});
