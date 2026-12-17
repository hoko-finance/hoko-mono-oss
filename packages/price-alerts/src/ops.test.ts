import { describe, expect, test } from 'bun:test';
import { type PriceAlert, priceAlert } from '@hoko/schemas';
import { evaluate } from './evaluate';
import {
  applyAlertPatch,
  moveLineAnchors,
  pauseAlert,
  rearmAlert,
  recordAlertFiring,
  resumeAlert,
} from './ops';

/** #2025: the record's state changes, shared by api (edits) and engine */

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 8, 2, 0);

function alert(over: Record<string, unknown> = {}): PriceAlert {
  return priceAlert.parse({
    id: '00000000-0000-4000-8000-000000000001',
    exchange: 'okx',
    env: 'live',
    symbol: 'BTC-USDT-SWAP',
    target: { kind: 'price', price: '100' },
    condition: 'cross',
    frequency: { kind: 'every', cooldownSec: 60 },
    status: 'active',
    createdAt: T0 - 60 * MIN,
    ...over,
  });
}

describe('applyAlertPatch', () => {
  test('a new level re-arms: armedAt now, the bar mark goes, the count stays', () => {
    const a = alert({ lastBarStart: T0 - MIN, triggerCount: 3 });
    const next = applyAlertPatch(
      a,
      { target: { kind: 'price', price: '105' } },
      T0,
    );
    expect(next.armedAt).toBe(T0);
    expect(next.lastBarStart).toBeUndefined();
    expect(next.triggerCount).toBe(3);
    expect(priceAlert.safeParse(next).success).toBe(true);
  });

  test('a name / note edit does not re-arm', () => {
    const next = applyAlertPatch(alert(), { name: 'Breakout' }, T0);
    expect(next.name).toBe('Breakout');
    expect(next.armedAt).toBeUndefined();
  });

  test('null clears an optional field (dropped as a key), absent leaves it', () => {
    const a = alert({ name: 'x', note: 'y', end: { kind: 'never' } });
    const next = applyAlertPatch(a, { name: null, end: null }, T0);
    expect('name' in next).toBe(false);
    expect('end' in next).toBe(false);
    expect(next.note).toBe('y');
  });

  test('channels are replaced as a whole', () => {
    const next = applyAlertPatch(
      alert(),
      { channels: { push: false, telegram: true } },
      T0,
    );
    expect(next.channels).toEqual({ push: false, telegram: true });
  });
});

describe('pause / resume / re-arm', () => {
  test('pause only an active alert, resume only a paused one', () => {
    expect(pauseAlert(alert())?.status).toBe('paused');
    expect(pauseAlert(alert({ status: 'triggered' }))).toBeNull();
    expect(resumeAlert(alert({ status: 'paused' }))?.status).toBe('active');
    expect(resumeAlert(alert())).toBeNull();
  });

  test('re-arm starts a fresh run and keeps lastTriggeredAt as history', () => {
    const a = alert({
      frequency: { kind: 'once' },
      status: 'triggered',
      triggeredAt: T0 - MIN,
      lastTriggeredAt: T0 - MIN,
      triggerCount: 1,
    });
    const next = rearmAlert(a, T0);
    expect(next).toMatchObject({ status: 'active', armedAt: T0 });
    expect(next?.lastTriggeredAt).toBe(T0 - MIN);
    expect(next?.triggeredAt).toBeUndefined();
    expect(next?.triggerCount).toBeUndefined();
  });

  test('re-arm refuses an alert past its end time', () => {
    const a = alert({ status: 'expired', end: { kind: 'at', at: T0 - 1 } });
    expect(rearmAlert(a, T0)).toBeNull();
  });
});

describe('moveLineAnchors', () => {
  const line = alert({
    target: {
      kind: 'line',
      drawingId: 'dw-1',
      tool: 'hline',
      anchors: [{ time: T0, price: '100' }],
      extend: { left: true, right: true },
      scale: 'linear',
    },
  });

  test('takes the new geometry; unchanged geometry is null', () => {
    const moved = moveLineAnchors(line, [{ time: T0, price: '101' }]);
    expect(moved?.target).toMatchObject({ anchors: [{ price: '101' }] });
    expect(moveLineAnchors(line, [{ time: T0, price: '100' }])).toBeNull();
    expect(moveLineAnchors(alert(), [{ time: T0, price: '1' }])).toBeNull();
  });
});

describe('recordAlertFiring: the current record decides', () => {
  test('agrees with evaluate on a plain firing', () => {
    const a = alert({ frequency: { kind: 'once' } });
    const r = evaluate(
      a,
      { time: T0, price: 99 },
      { time: T0, price: 101 },
      T0,
    );
    if (!r.fired) throw new Error('should fire');
    expect(recordAlertFiring(a, { firedAt: T0 })).toEqual(r.alert);
  });

  test('paused, or moved after the tick: silent', () => {
    expect(
      recordAlertFiring(alert({ status: 'paused' }), { firedAt: T0 }),
    ).toBeNull();
    expect(
      recordAlertFiring(alert({ armedAt: T0 + 1 }), { firedAt: T0 }),
    ).toBeNull();
  });

  test('a second evaluator inside the cooldown of a recorded firing: silent', () => {
    const recorded = recordAlertFiring(alert(), { firedAt: T0 });
    if (!recorded) throw new Error('first should record');
    expect(recordAlertFiring(recorded, { firedAt: T0 + 5_000 })).toBeNull();
    expect(recordAlertFiring(recorded, { firedAt: T0 })).toBeNull();
    expect(
      recordAlertFiring(recorded, { firedAt: T0 + 60_000 })?.triggerCount,
    ).toBe(2);
  });

  test('perBar: one per bar, the bar marked', () => {
    const a = alert({ frequency: { kind: 'perBar', timeframe: '15m' } });
    const first = recordAlertFiring(a, { firedAt: T0, barStart: T0 });
    expect(first?.lastBarStart).toBe(T0);
    if (!first) throw new Error('first should record');
    expect(
      recordAlertFiring(first, { firedAt: T0 + 1, barStart: T0 }),
    ).toBeNull();
    expect(recordAlertFiring(a, { firedAt: T0 })).toBeNull();
  });

  test('the count comes from the current record; the end count finishes it', () => {
    const a = alert({ triggerCount: 2, end: { kind: 'count', count: 3 } });
    const next = recordAlertFiring(a, { firedAt: T0 });
    expect(next).toMatchObject({
      triggerCount: 3,
      status: 'triggered',
      triggeredAt: T0,
    });
  });
});
