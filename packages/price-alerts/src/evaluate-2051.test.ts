import { describe, expect, test } from 'bun:test';
import { type PriceAlert, priceAlert } from '@hoko/schemas';
import { evaluate, expireIfDue } from './evaluate';
import { alertActiveAt, inRegularSession } from './window';

/**
 * #2051 (Discussion #2049): state and channel conditions, once per bar,
 * the end (a time, a count), the active window, and a moved alert being
 * judged afresh
 */

const MIN = 60_000;
/** Monday 2026-12-07, 02:00 UTC = 10:00 Shanghai */
const MON = Date.UTC(2026, 11, 7, 2, 0);
const NOW = MON;

function alert(over: Record<string, unknown> = {}): PriceAlert {
  return priceAlert.parse({
    id: '00000000-0000-4000-8000-000000000001',
    exchange: 'okx',
    env: 'live',
    symbol: 'BTC-USDT-SWAP',
    target: { kind: 'price', price: '100' },
    condition: 'cross',
    frequency: { kind: 'once' },
    status: 'active',
    createdAt: MON - 60 * MIN,
    ...over,
  });
}
const channel = { kind: 'channel', lower: '90', upper: '110' };
const at = (time: number, price: number) => ({ time, price });

describe('state conditions: judged on the tick alone, the first one too', () => {
  test('above / below are strict and fire with no previous tick', () => {
    const above = alert({ condition: 'above' });
    const r = evaluate(above, undefined, at(MON, 101), NOW);
    expect(r.fired && [r.direction, r.level]).toEqual(['up', 100]);
    expect(evaluate(above, undefined, at(MON, 100), NOW).fired).toBe(false);
    const below = alert({ condition: 'below' });
    expect(evaluate(below, undefined, at(MON, 99), NOW).fired).toBe(true);
    expect(evaluate(below, undefined, at(MON, 100), NOW).fired).toBe(false);
  });

  test('a once alert above the level rings once and is done', () => {
    const r = evaluate(
      alert({ condition: 'above' }),
      undefined,
      at(MON, 105),
      NOW,
    );
    expect(r.alert).toMatchObject({ status: 'triggered', triggerCount: 1 });
    expect(evaluate(r.alert, at(MON, 105), at(MON + 1, 106), NOW).fired).toBe(
      false,
    );
  });

  test('inside / outside a channel (touching a bound is inside)', () => {
    const inside = alert({ target: channel, condition: 'insideChannel' });
    expect(evaluate(inside, undefined, at(MON, 90), NOW).fired).toBe(true);
    expect(evaluate(inside, undefined, at(MON, 89), NOW).fired).toBe(false);
    const outside = alert({ target: channel, condition: 'outsideChannel' });
    const up = evaluate(outside, undefined, at(MON, 111), NOW);
    expect(up.fired && [up.direction, up.level]).toEqual(['up', 110]);
    const down = evaluate(outside, undefined, at(MON, 80), NOW);
    expect(down.fired && [down.direction, down.level]).toEqual(['down', 90]);
    expect(evaluate(outside, undefined, at(MON, 100), NOW).fired).toBe(false);
  });
});

describe('channel events: need the tick before', () => {
  test('entering from below or above, not on the first tick', () => {
    const a = alert({ target: channel, condition: 'enterChannel' });
    expect(evaluate(a, undefined, at(MON, 100), NOW).fired).toBe(false);
    const fromBelow = evaluate(a, at(MON, 85), at(MON + 1, 90), NOW);
    expect(fromBelow.fired && [fromBelow.direction, fromBelow.level]).toEqual([
      'up',
      90,
    ]);
    const fromAbove = evaluate(a, at(MON, 120), at(MON + 1, 105), NOW);
    expect(fromAbove.fired && fromAbove.direction).toBe('down');
    // Straight through, never inside on a tick: not entered
    expect(evaluate(a, at(MON, 85), at(MON + 1, 120), NOW).fired).toBe(false);
  });

  test('leaving through either bound', () => {
    const a = alert({ target: channel, condition: 'exitChannel' });
    const out = evaluate(a, at(MON, 100), at(MON + 1, 111), NOW);
    expect(out.fired && [out.direction, out.level]).toEqual(['up', 110]);
    expect(evaluate(a, at(MON, 100), at(MON + 1, 95), NOW).fired).toBe(false);
  });
});

describe('frequency', () => {
  test('once per bar: one firing in a 15m bar, again in the next', () => {
    let a = alert({
      condition: 'above',
      frequency: { kind: 'perBar', timeframe: '15m' },
    });
    const first = evaluate(a, undefined, at(MON + MIN, 101), NOW);
    expect(first.fired).toBe(true);
    a = first.alert;
    expect(a.lastBarStart).toBe(MON);
    expect(a.status).toBe('active');
    expect(
      evaluate(a, at(MON + MIN, 101), at(MON + 5 * MIN, 102), NOW).fired,
    ).toBe(false);
    const next = evaluate(
      a,
      at(MON + 5 * MIN, 102),
      at(MON + 16 * MIN, 103),
      NOW,
    );
    expect(next.fired && next.alert.lastBarStart).toBe(MON + 15 * MIN);
    expect(next.alert.triggerCount).toBe(2);
  });

  test('every: the cooldown ignores firings from before the alert was moved', () => {
    const a = alert({
      condition: 'above',
      frequency: { kind: 'every', cooldownSec: 3600 },
      lastTriggeredAt: NOW - 60_000,
    });
    expect(evaluate(a, undefined, at(MON, 101), NOW).fired).toBe(false);
    const moved = { ...a, armedAt: NOW - 30_000 };
    expect(evaluate(moved, undefined, at(MON, 101), NOW).fired).toBe(true);
  });
});

describe('end', () => {
  test('after N firings it is done', () => {
    let a = alert({
      condition: 'above',
      frequency: { kind: 'every', cooldownSec: 1 },
      end: { kind: 'count', count: 2 },
    });
    a = evaluate(a, undefined, at(MON, 101), NOW).alert;
    expect(a).toMatchObject({ status: 'active', triggerCount: 1 });
    a = evaluate(a, at(MON, 101), at(MON + 1, 101), NOW + 2000).alert;
    expect(a).toMatchObject({ status: 'triggered', triggerCount: 2 });
  });

  test('past its end time nothing fires, and it expires', () => {
    const a = alert({ condition: 'above', end: { kind: 'at', at: NOW } });
    expect(evaluate(a, undefined, at(MON, 101), NOW).fired).toBe(false);
    expect(expireIfDue(a, NOW - 1)).toBeUndefined();
    expect(expireIfDue(a, NOW)?.status).toBe('expired');
    expect(expireIfDue({ ...a, status: 'paused' }, NOW)?.status).toBe(
      'expired',
    );
    expect(expireIfDue({ ...a, status: 'triggered' }, NOW)).toBeUndefined();
  });

  test('a once alert takes no count', () => {
    expect(
      priceAlert.safeParse({
        ...alert(),
        end: { kind: 'count', count: 2 },
      }).success,
    ).toBe(false);
  });
});

describe('active window', () => {
  const custom = (over: Record<string, unknown>) =>
    alert({
      condition: 'above',
      activeWindow: {
        kind: 'custom',
        days: [1, 2, 3, 4, 5],
        startMin: 9 * 60 + 30,
        endMin: 16 * 60,
        timeZone: 'Asia/Shanghai',
        ...over,
      },
    });

  test('custom: weekdays and hours on the zone’s wall clock', () => {
    const a = custom({});
    // Mon 10:00 Shanghai: in; 09:00: before; Sat 10:00: not a chosen day
    expect(alertActiveAt(a, MON)).toBe(true);
    expect(alertActiveAt(a, MON - 60 * MIN)).toBe(false);
    expect(alertActiveAt(a, Date.UTC(2026, 11, 12, 2, 0))).toBe(false);
    expect(evaluate(a, undefined, at(MON - 60 * MIN, 101), NOW).fired).toBe(
      false,
    );
    expect(evaluate(a, undefined, at(MON, 101), NOW).fired).toBe(true);
  });

  test('custom past midnight: the early hours belong to the day before', () => {
    const fri = custom({ days: [5], startMin: 22 * 60, endMin: 2 * 60 });
    // Fri 2026-12-11 23:00 Shanghai, Sat 01:00 (Friday's window), Sun 01:00
    expect(alertActiveAt(fri, Date.UTC(2026, 11, 11, 15, 0))).toBe(true);
    expect(alertActiveAt(fri, Date.UTC(2026, 11, 11, 17, 0))).toBe(true);
    expect(alertActiveAt(fri, Date.UTC(2026, 11, 12, 17, 0))).toBe(false);
  });

  test('custom across a DST change: New York 09:00–10:00 in summer and winter', () => {
    const ny = custom({
      startMin: 9 * 60,
      endMin: 10 * 60,
      timeZone: 'America/New_York',
    });
    // Mon 2026-07-06 09:30 EDT = 13:30 UTC; Mon 2026-12-07 09:30 EST = 14:30 UTC
    expect(alertActiveAt(ny, Date.UTC(2026, 6, 6, 13, 30))).toBe(true);
    expect(alertActiveAt(ny, Date.UTC(2026, 11, 7, 14, 30))).toBe(true);
    expect(alertActiveAt(ny, Date.UTC(2026, 11, 7, 13, 30))).toBe(false);
  });

  test('session: the contract’s regular hours, holidays and weekends off', () => {
    const aapl = 'AAPL-USDT-SWAP';
    // Mon 2026-12-07 10:00 New York (15:00 UTC): open; 08:00: pre-market
    expect(inRegularSession(aapl, Date.UTC(2026, 11, 7, 15, 0))).toBe(true);
    expect(inRegularSession(aapl, Date.UTC(2026, 11, 7, 13, 0))).toBe(false);
    // Saturday; Christmas Day
    expect(inRegularSession(aapl, Date.UTC(2026, 11, 5, 15, 0))).toBe(false);
    expect(inRegularSession(aapl, Date.UTC(2026, 11, 25, 15, 0))).toBe(false);
    // Crypto has no session table: never "in trading hours"
    expect(inRegularSession('BTC-USDT-SWAP', MON)).toBe(false);
  });
});
