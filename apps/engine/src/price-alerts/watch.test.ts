import { describe, expect, test } from 'bun:test';
import { type PriceAlert, priceAlert } from '@hoko/schemas';
import { feedKeyOf, PriceAlertWatch, tickPoint } from './watch';

/**
 * engine's in-memory price alert evaluation (#2025): the same rules the
 * page runtime had (#2022) — one previous tick per alert, a new / moved
 * alert only primes, a firing applies at once so in-flight ticks don't
 * double it.
 */

const T0 = Date.UTC(2026, 11, 8, 2, 0);
const USER = '00000000-0000-4000-8000-000000000001';

let n = 0;
function alert(over: Record<string, unknown> = {}): PriceAlert {
  n += 1;
  return priceAlert.parse({
    id: `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`,
    exchange: 'bitget',
    env: 'demo',
    symbol: 'ETH-USDT-PERP',
    target: { kind: 'price', price: '3000' },
    condition: 'cross',
    frequency: { kind: 'once' },
    status: 'active',
    createdAt: T0 - 60_000,
    ...over,
  });
}
const key = 'bitget:demo:ETH-USDT-PERP';
const at = (time: number, price: number) => ({ time, price });

describe('PriceAlertWatch', () => {
  test('the first tick primes; a crossing on the next fires once', () => {
    const w = new PriceAlertWatch();
    const a = alert();
    w.replace([{ alert: a, userId: USER }]);
    expect(w.tick(key, at(T0, 2990), T0)).toEqual([]);
    const fired = w.tick(key, at(T0 + 1000, 3001), T0 + 1000);
    expect(fired.map((f) => [f.next.id, f.direction, f.level])).toEqual([
      [a.id, 'up', 3000],
    ]);
    // Applied in memory at once: done, so the next ticks are silent
    expect(w.tick(key, at(T0 + 2000, 2990), T0 + 2000)).toEqual([]);
    expect(w.tick(key, at(T0 + 3000, 3010), T0 + 3000)).toEqual([]);
    expect(w.feeds().size).toBe(0);
  });

  test('other contracts are not judged on this feed', () => {
    const w = new PriceAlertWatch();
    w.replace([{ alert: alert({ symbol: 'BTC-USDT-PERP' }), userId: USER }]);
    w.tick(key, at(T0, 2990), T0);
    expect(w.tick(key, at(T0 + 1, 3001), T0 + 1)).toEqual([]);
  });

  test('a moved alert (new armedAt) primes again instead of comparing with the old level', () => {
    const w = new PriceAlertWatch();
    const a = alert();
    w.replace([{ alert: a, userId: USER }]);
    w.tick(key, at(T0, 2990), T0);
    // Moved to 2980 while the price sat at 2990: not a crossing
    const moved = {
      ...a,
      target: { kind: 'price' as const, price: '2980' },
      armedAt: T0 + 1,
    };
    w.replace([{ alert: moved, userId: USER }]);
    expect(w.tick(key, at(T0 + 2, 2990), T0 + 2)).toEqual([]);
    expect(w.tick(key, at(T0 + 3, 2970), T0 + 3)).toHaveLength(1);
  });

  test('a reload keeps the previous tick of an alert still active', () => {
    const w = new PriceAlertWatch();
    const a = alert();
    w.replace([{ alert: a, userId: USER }]);
    w.tick(key, at(T0, 2990), T0);
    w.replace([{ alert: a, userId: USER }]);
    expect(w.tick(key, at(T0 + 1, 3001), T0 + 1)).toHaveLength(1);
  });

  test('a paused-then-resumed alert primes again', () => {
    const w = new PriceAlertWatch();
    const a = alert();
    w.replace([{ alert: a, userId: USER }]);
    w.tick(key, at(T0, 2990), T0);
    w.replace([{ alert: { ...a, status: 'paused' }, userId: USER }]);
    w.replace([{ alert: a, userId: USER }]);
    expect(w.tick(key, at(T0 + 1, 3001), T0 + 1)).toEqual([]);
  });

  test('a far-apart pair of ticks is flagged late', () => {
    const w = new PriceAlertWatch();
    w.replace([{ alert: alert(), userId: USER }]);
    w.tick(key, at(T0, 2990), T0);
    const [f] = w.tick(key, at(T0 + 120_000, 3001), T0 + 120_000);
    expect(f?.late).toBe(true);
  });

  test('due lists alerts past their end, paused ones too', () => {
    const w = new PriceAlertWatch();
    const end = { kind: 'at', at: T0 + 10 };
    w.replace([
      { alert: alert({ end }), userId: USER },
      { alert: alert({ end, status: 'paused' }), userId: USER },
      { alert: alert(), userId: USER },
    ]);
    expect(w.due(T0 + 10)).toHaveLength(2);
    expect(w.due(T0)).toHaveLength(0);
  });

  test('tickPoint skips the placeholder last = 0; feed keys are env-scoped', () => {
    expect(tickPoint({ last: '0', ts: T0 })).toBeUndefined();
    expect(tickPoint({ last: '3001.5', ts: T0 })).toEqual(at(T0, 3001.5));
    expect(feedKeyOf(alert({ env: 'live' }))).toBe('bitget:live:ETH-USDT-PERP');
  });
});
