import { describe, expect, test } from 'bun:test';
import { utcDay } from './utc-day';

describe('utcDay: day boundary matches the exchange billing basis', () => {
  test('takes the UTC date, unaffected by the machine time zone', () => {
    expect(utcDay(new Date('2026-03-15T23:59:59.999Z'))).toBe('2026-03-15');
    expect(utcDay(new Date('2026-03-16T00:00:00.000Z'))).toBe('2026-03-16');
  });
});
