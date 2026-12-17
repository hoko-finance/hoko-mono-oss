import { describe, expect, test } from 'bun:test';
import { tzLabelOf } from './local-datetime';
import {
  clockText,
  dateTimeText,
  delayToNextSecond,
  EXCHANGE_DAY_OFFSET_MIN,
  statusClockView,
} from './status-clock';

// 2026-12-01 06:32:05.250 UTC = 14:32:05 UTC+8
const AT = Date.parse('2026-12-01T06:32:05.250Z');

describe('status bar clock', () => {
  test('the bar shows the display time zone with its label (#1872)', () => {
    expect(statusClockView(AT, { display: 480, local: -300 }).text).toBe(
      '14:32:05 UTC+8',
    );
    expect(statusClockView(AT, { display: -240, local: 480 }).text).toBe(
      '02:32:05 UTC-4',
    );
  });

  test('the tooltip carries both dates: the exchange day can differ from yours', () => {
    // 20:00 in New York on 11-30 is already 12-01 on the exchange
    const ny = Date.parse('2026-12-01T01:00:00Z');
    const v = statusClockView(ny, { display: 0, local: -300 });
    expect(v.exchange).toEqual({ at: '2026-12-01 09:00:00', tz: 'UTC+8' });
    expect(v.local).toEqual({ at: '2026-11-30 20:00:00', tz: 'UTC-5' });
  });

  test('half-hour zones and UTC itself are labelled like the picker does', () => {
    expect(statusClockView(AT, { local: 330 }).local).toEqual({
      at: '2026-12-01 12:02:05',
      tz: 'UTC+5:30',
    });
    expect(statusClockView(AT, { local: 0 }).local.tz).toBe('UTC+0');
    expect(tzLabelOf(-570)).toBe('UTC-9:30');
  });

  test('zero-padded, rolls over midnight on the exchange day', () => {
    const late = Date.parse('2026-12-01T16:00:00Z'); // 00:00 next day UTC+8
    expect(clockText(late, EXCHANGE_DAY_OFFSET_MIN)).toBe('00:00:00');
    expect(dateTimeText(late, EXCHANGE_DAY_OFFSET_MIN)).toBe(
      '2026-12-02 00:00:00',
    );
    expect(clockText(Date.parse('2026-01-02T03:04:05Z'), 0)).toBe('03:04:05');
  });

  test('ticks land just past the next whole second', () => {
    expect(delayToNextSecond(AT)).toBe(755);
    expect(delayToNextSecond(Math.floor(AT / 1000) * 1000)).toBe(1005);
    expect((AT + delayToNextSecond(AT)) % 1000).toBe(5);
  });
});
