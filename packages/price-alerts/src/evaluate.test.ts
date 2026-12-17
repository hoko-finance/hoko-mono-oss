import { describe, expect, test } from 'bun:test';
import { type PriceAlert, priceAlert } from '@hoko/schemas';
import { evaluate } from './evaluate';

const H = 3_600_000;
const T0 = 1_800_000_000_000;
const NOW = T0 + 1000 * H;

function alert(over: Partial<PriceAlert> = {}): PriceAlert {
  // Parse through the schema so every fixture is a record the app could store
  return priceAlert.parse({
    id: '00000000-0000-4000-8000-000000000001',
    exchange: 'okx',
    env: 'live',
    symbol: 'BTC-USDT-SWAP',
    target: { kind: 'price', price: '100' },
    condition: 'cross',
    frequency: { kind: 'once' },
    status: 'active',
    createdAt: T0,
    ...over,
  });
}

const at = (time: number, price: number) => ({ time, price });

describe('first tick', () => {
  test('without prev nothing fires, even sitting past the level', () => {
    const a = alert({ condition: 'crossUp' });
    const r = evaluate(a, undefined, at(T0, 150), NOW);
    expect(r.fired).toBe(false);
    expect(r.alert).toBe(a);
  });
});

describe('conditions on a horizontal level', () => {
  test('crossUp fires going up, not going down', () => {
    const a = alert({ condition: 'crossUp' });
    const up = evaluate(a, at(T0, 99), at(T0 + 1, 101), NOW);
    expect(up.fired && up.direction).toBe('up');
    expect(evaluate(a, at(T0, 101), at(T0 + 1, 99), NOW).fired).toBe(false);
  });

  test('crossDown fires going down, not going up', () => {
    const a = alert({ condition: 'crossDown' });
    const down = evaluate(a, at(T0, 101), at(T0 + 1, 99), NOW);
    expect(down.fired && down.direction).toBe('down');
    expect(evaluate(a, at(T0, 99), at(T0 + 1, 101), NOW).fired).toBe(false);
  });

  test('cross fires both ways', () => {
    const a = alert({ condition: 'cross' });
    expect(evaluate(a, at(T0, 99), at(T0 + 1, 101), NOW).fired).toBe(true);
    expect(evaluate(a, at(T0, 101), at(T0 + 1, 99), NOW).fired).toBe(true);
  });

  test('staying on one side does not fire', () => {
    const a = alert({ condition: 'cross' });
    expect(evaluate(a, at(T0, 98), at(T0 + 1, 99), NOW).fired).toBe(false);
    expect(evaluate(a, at(T0, 102), at(T0 + 1, 101), NOW).fired).toBe(false);
  });
});

describe('touching the level', () => {
  test('landing exactly on it counts as reaching it', () => {
    const up = alert({ condition: 'crossUp' });
    expect(evaluate(up, at(T0, 99), at(T0 + 1, 100), NOW).fired).toBe(true);
    const down = alert({ condition: 'crossDown' });
    expect(evaluate(down, at(T0, 101), at(T0 + 1, 100), NOW).fired).toBe(true);
  });

  test('moving on from the level does not fire a second time', () => {
    const a = alert({
      condition: 'cross',
      frequency: { kind: 'every', cooldownSec: 1 },
    });
    expect(evaluate(a, at(T0, 100), at(T0 + 1, 101), NOW).fired).toBe(false);
    expect(evaluate(a, at(T0, 100), at(T0 + 1, 99), NOW).fired).toBe(false);
    expect(evaluate(a, at(T0, 100), at(T0 + 1, 100), NOW).fired).toBe(false);
  });
});

describe('trend line', () => {
  // Rises from 100 to 200 over 10 hours
  const rising = {
    kind: 'line' as const,
    drawingId: 'd1',
    tool: 'trendline' as const,
    anchors: [
      { time: T0, price: '100' },
      { time: T0 + 10 * H, price: '200' },
    ],
    extend: { left: false, right: true },
    scale: 'linear' as const,
  };

  test('each price is compared with the line at its own time', () => {
    const a = alert({ condition: 'crossDown', target: rising });
    // Price flat at 150; the line rises through it between the ticks. One
    // level for both ticks would see "above, above" and stay silent.
    const r = evaluate(a, at(T0 + 4 * H, 150), at(T0 + 6 * H, 150), NOW);
    expect(r.fired).toBe(true);
    if (r.fired) expect(r.level).toBe(160);
  });

  test('price rising slower than the line is not an up-cross', () => {
    const a = alert({ condition: 'crossUp', target: rising });
    // 135 vs line 140, then 155 vs line 160: still below
    const r = evaluate(a, at(T0 + 4 * H, 135), at(T0 + 6 * H, 155), NOW);
    expect(r.fired).toBe(false);
  });

  test('a single level would invent this crossing; the moving line does not', () => {
    const a = alert({ condition: 'crossUp', target: rising });
    // 145 < line 150 at prev; 155 < line 160 at cur. Comparing both with
    // the cur level (160) would also say no, but with the prev level (150)
    // it would wrongly say up.
    const r = evaluate(a, at(T0 + 5 * H, 145), at(T0 + 6 * H, 155), NOW);
    expect(r.fired).toBe(false);
  });

  test('log-scale line fires at the geometric level', () => {
    const a = alert({
      condition: 'crossUp',
      target: {
        ...rising,
        anchors: [
          { time: T0, price: '100' },
          { time: T0 + 10 * H, price: '400' },
        ],
        scale: 'log',
      },
    });
    // Line is 200 at the midpoint (linear would say 250)
    const t = T0 + 5 * H;
    expect(evaluate(a, at(t - 1, 190), at(t, 210), NOW).fired).toBe(true);
  });

  test('no value at prev (before the ray starts): no crossing', () => {
    const a = alert({ condition: 'cross', target: rising });
    const r = evaluate(a, at(T0 - H, 50), at(T0 + H, 200), NOW);
    expect(r.fired).toBe(false);
  });

  test('past the end of a segment nothing fires', () => {
    const segment = { ...rising, extend: { left: false, right: false } };
    const a = alert({ condition: 'cross', target: segment });
    const r = evaluate(a, at(T0 + 11 * H, 100), at(T0 + 12 * H, 300), NOW);
    expect(r.fired).toBe(false);
  });
});

describe('frequency and status', () => {
  test('once: fires, becomes triggered, records the time', () => {
    const a = alert();
    const r = evaluate(a, at(T0, 99), at(T0 + 1, 101), NOW);
    expect(r.fired).toBe(true);
    expect(r.alert.status).toBe('triggered');
    expect(r.alert.triggeredAt).toBe(NOW);
    expect(r.alert.lastTriggeredAt).toBe(NOW);
    expect(a.status).toBe('active'); // input untouched
    // The result is still a valid stored record
    expect(priceAlert.safeParse(r.alert).success).toBe(true);
  });

  test('triggered and paused alerts are not evaluated', () => {
    for (const status of ['triggered', 'paused'] as const) {
      const a = alert({ status });
      const r = evaluate(a, at(T0, 99), at(T0 + 1, 101), NOW);
      expect(r.fired).toBe(false);
      expect(r.alert).toBe(a);
    }
  });

  test('every: stays active and respects the cooldown', () => {
    const a = alert({ frequency: { kind: 'every', cooldownSec: 60 } });
    const first = evaluate(a, at(T0, 99), at(T0 + 1, 101), NOW);
    expect(first.fired).toBe(true);
    expect(first.alert.status).toBe('active');
    expect(first.alert.triggeredAt).toBeUndefined();
    expect(first.alert.lastTriggeredAt).toBe(NOW);

    const inside = evaluate(
      first.alert,
      at(T0 + 2, 101),
      at(T0 + 3, 99),
      NOW + 59_999,
    );
    expect(inside.fired).toBe(false);

    const after = evaluate(
      first.alert,
      at(T0 + 2, 101),
      at(T0 + 3, 99),
      NOW + 60_000,
    );
    expect(after.fired).toBe(true);
    expect(after.alert.lastTriggeredAt).toBe(NOW + 60_000);
  });
});

describe('long gap between ticks', () => {
  test('still evaluated, and the gap is reported', () => {
    const a = alert({ condition: 'crossUp' });
    // e.g. the laptop slept for 8 hours
    const r = evaluate(a, at(T0, 90), at(T0 + 8 * H, 120), NOW);
    expect(r.fired).toBe(true);
    if (r.fired) expect(r.gapMs).toBe(8 * H);
  });
});

test('non-finite prices never fire', () => {
  const a = alert();
  expect(evaluate(a, at(T0, 99), at(T0 + 1, Number.NaN), NOW).fired).toBe(
    false,
  );
});
