import { describe, expect, test } from 'bun:test';
import { fmtClock, fmtTime } from './time-format';

describe('time-format', () => {
  // Built in the local time zone; the assertions don't depend on the machine's
  // time zone
  const ts = new Date(2026, 8, 30, 9, 3).getTime();

  test('fmtClock shows minutes only, zero-padded to two digits, 24-hour clock', () => {
    expect(fmtClock(ts)).toBe('09:03');
    expect(fmtClock(new Date(2026, 8, 30, 23, 59).getTime())).toBe('23:59');
  });

  test('fmtClock and fmtTime format hours and minutes the same way', () => {
    expect(fmtTime(ts).endsWith(fmtClock(ts))).toBe(true);
  });

  test('time 0 is shown as absent', () => {
    expect(fmtClock(0)).toBe('—');
  });
});
