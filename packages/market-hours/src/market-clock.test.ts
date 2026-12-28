import { describe, expect, test } from 'bun:test';
import { MARKET_SPECS, type MarketId, marketClockAt } from './market-clock';

/** `at` and `until` with their offsets, as the market's own clock reads */
const at = (id: MarketId, iso: string) => {
  const c = marketClockAt(MARKET_SPECS[id], Date.parse(iso));
  return c && [c.phase, new Date(c.until).toISOString(), c.next];
};
const utc = (iso: string) => new Date(iso).toISOString();

describe('US: night, pre-market, regular, after-hours', () => {
  test('a whole day, winter time', () => {
    const day = (from: string, to: string, phase: string, next: string) =>
      expect(at('us', `${from}-05:00`)).toEqual([
        phase,
        utc(`${to}-05:00`),
        next,
      ]);
    day('2026-12-29T03:00', '2026-12-29T04:00', 'overnight', 'pre');
    day('2026-12-29T04:00', '2026-12-29T09:30', 'pre', 'regular');
    day('2026-12-29T09:30', '2026-12-29T16:00', 'regular', 'post');
    day('2026-12-29T16:00', '2026-12-29T20:00', 'post', 'closed');
    day('2026-12-29T20:30', '2026-12-29T21:00', 'closed', 'overnight');
  });

  test('weekend: Friday 20:00 to Sunday 21:00', () => {
    expect(at('us', '2027-01-09T12:00-05:00')).toEqual([
      'closed',
      utc('2027-01-10T21:00-05:00'),
      'overnight',
    ]);
  });

  test('half day and summer time', () => {
    expect(at('us', '2027-11-26T10:00-05:00')).toEqual([
      'regular',
      utc('2027-11-26T13:00-05:00'),
      'post',
    ]);
    expect(at('us', '2027-07-01T10:00-04:00')?.[1]).toBe(
      utc('2027-07-01T16:00-04:00'),
    );
  });
});

describe('Asia', () => {
  test('lunch is a break, the night is not', () => {
    for (const [id, noon, until, zone] of [
      ['jp', '11:45', '12:30', '+09:00'],
      ['cn', '12:00', '13:00', '+08:00'],
      ['hk', '12:30', '13:00', '+08:00'],
    ] as const) {
      expect(at(id, `2026-12-29T${noon}${zone}`)).toEqual([
        'break',
        utc(`2026-12-29T${until}${zone}`),
        'regular',
      ]);
    }
    expect(at('cn', '2026-12-29T10:00+08:00')?.[2]).toBe('break');
    expect(at('cn', '2026-12-29T20:00+08:00')).toEqual([
      'closed',
      utc('2026-12-30T09:30+08:00'),
      'regular',
    ]);
  });

  test('Korea: a pause after the close, then after-market', () => {
    const kr = (t: string) => at('kr', `2026-12-29T${t}+09:00`);
    const end = (t: string) => utc(`2026-12-29T${t}+09:00`);
    expect(kr('15:00')).toEqual(['regular', end('15:30'), 'closed']);
    expect(kr('15:45')).toEqual(['closed', end('16:00'), 'post']);
    expect(kr('17:00')).toEqual(['post', end('20:00'), 'closed']);
    // Before it existed
    expect(at('kr', '2026-09-11T17:00+09:00')?.[0]).toBe('closed');
  });

  test('Shanghai over Lunar New Year 2027, the longest closure', () => {
    expect(at('cn', '2027-02-04T16:00+08:00')).toEqual([
      'closed',
      utc('2027-02-15T09:30+08:00'),
      'regular',
    ]);
  });

  test('Hong Kong half days end at noon, with no break to come', () => {
    expect(at('hk', '2026-12-31T11:00+08:00')).toEqual([
      'regular',
      utc('2026-12-31T12:00+08:00'),
      'closed',
    ]);
  });
});

test('London: closed today (2026-12-28), half day on New Year’s Eve', () => {
  expect(at('uk', '2026-12-28T10:00Z')).toEqual([
    'closed',
    utc('2026-12-29T08:00Z'),
    'regular',
  ]);
  expect(at('uk', '2026-12-31T09:00Z')?.[1]).toBe(utc('2026-12-31T12:30Z'));
  // Summer time
  expect(at('uk', '2027-07-01T09:00+01:00')?.[1]).toBe(
    utc('2027-07-01T16:30+01:00'),
  );
});

test('every market has an answer at every hour through 2027', () => {
  for (const spec of Object.values(MARKET_SPECS)) {
    for (let t = Date.UTC(2026, 11, 28); t < Date.UTC(2028, 0, 1); ) {
      const c = marketClockAt(spec, t);
      expect(c).not.toBeNull();
      if (!c) break;
      expect(c.until).toBeGreaterThan(t);
      expect(c.next).not.toBe(c.phase);
      t = c.until;
    }
  }
});
