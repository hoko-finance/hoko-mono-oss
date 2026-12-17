import { describe, expect, test } from 'bun:test';
import {
  alertPriceAt,
  alertsOnDrawing,
  decimalOf,
  isAlertTool,
  lineTargetOf,
  normalizePrice,
} from './chart';
import { T0 } from './test-fixtures';

const P1 = { time: T0, price: 100.5 };
const P2 = { time: T0 + 60_000, price: 110.25 };

describe('isAlertTool', () => {
  test('only the five lines Vela reports a level for', () => {
    for (const t of ['hline', 'hray', 'trendline', 'ray', 'extendedline'])
      expect(isAlertTool(t)).toBe(true);
    for (const t of ['vline', 'rect', 'fib', 'text', 'freehand', 'channel'])
      expect(isAlertTool(t)).toBe(false);
  });
});

describe('decimalOf', () => {
  test('a schema decimal, no exponent, no trailing zeros', () => {
    expect(decimalOf(1e-7)).toBe('0.0000001');
    expect(decimalOf(82966.5)).toBe('82966.5');
    expect(decimalOf(100)).toBe('100');
    // No binary noise (a fixed 12 places printed 42707.699999999997)
    expect(decimalOf(42707.7)).toBe('42707.7');
    expect(decimalOf(0.1 + 0.2)).toBe('0.3');
  });
  test('nothing for a price that is not positive', () => {
    expect(decimalOf(0)).toBeUndefined();
    expect(decimalOf(-1)).toBeUndefined();
    expect(decimalOf(Number.NaN)).toBeUndefined();
    expect(decimalOf(1e-21)).toBeUndefined();
  });
});

describe('lineTargetOf', () => {
  test('a trend line takes its extend from the style', () => {
    const t = lineTargetOf(
      {
        id: 'dw-1',
        type: 'trendline',
        anchors: [P1, P2],
        style: { extendLeft: false, extendRight: true },
      },
      'linear',
    );
    expect(t).toEqual({
      kind: 'line',
      drawingId: 'dw-1',
      tool: 'trendline',
      anchors: [
        { time: T0, price: '100.5' },
        { time: T0 + 60_000, price: '110.25' },
      ],
      extend: { left: false, right: true },
      scale: 'linear',
    });
  });

  test("Vela's fixed extends win over the style; the scale is recorded", () => {
    const t = lineTargetOf(
      {
        id: 'dw-2',
        type: 'ray',
        anchors: [P1, P2],
        style: { extendLeft: true },
      },
      'log',
      'dw-9',
    );
    expect(t?.extend).toEqual({ left: false, right: true });
    expect(t?.scale).toBe('log');
    // Named by the cell-1 id it was mapped to
    expect(t?.drawingId).toBe('dw-9');
  });

  test('no target for a tool without a level or a vertical line', () => {
    expect(
      lineTargetOf({ id: 'a', type: 'rect', anchors: [P1, P2] }, 'linear'),
    ).toBeUndefined();
    expect(
      lineTargetOf(
        { id: 'a', type: 'trendline', anchors: [P1, { ...P2, time: T0 }] },
        'linear',
      ),
    ).toBeUndefined();
  });

  test('an hline is one point', () => {
    expect(
      lineTargetOf({ id: 'h', type: 'hline', anchors: [P1] }, 'linear')
        ?.anchors,
    ).toEqual([{ time: T0, price: '100.5' }]);
  });
});

describe('alertPriceAt', () => {
  test('the right-click price is truncated to the tick, like the hline row', () => {
    expect(alertPriceAt(82966.87, '0.5')).toBe('82966.5');
    expect(alertPriceAt(2.97, '0.1')).toBe('2.9');
    expect(alertPriceAt(0.123456, '0.0001')).toBe('0.1234');
    expect(alertPriceAt(42707.75, '0.1')).toBe('42707.7');
  });
  test('without a tick the raw price', () => {
    expect(alertPriceAt(101.25, undefined)).toBe('101.25');
  });
  test('nothing below the first tick', () => {
    expect(alertPriceAt(0.05, '0.1')).toBeUndefined();
    expect(alertPriceAt(-3, '0.1')).toBeUndefined();
  });
});

describe('normalizePrice', () => {
  test('a comma reads as the decimal point', () => {
    expect(normalizePrice(' 82966,5 ')).toBe('82966.5');
  });
});

describe('alertsOnDrawing', () => {
  const line = (id: string, over: Record<string, unknown> = {}) =>
    ({
      id,
      exchange: 'okx',
      env: 'live',
      symbol: 'BTC-USDT-PERP',
      target: {
        kind: 'line',
        drawingId: 'dw-1',
        tool: 'hline',
        anchors: [{ time: T0, price: '1' }],
        extend: { left: true, right: true },
        scale: 'linear',
      },
      condition: 'cross',
      frequency: { kind: 'once' },
      status: 'active',
      createdAt: T0,
      ...over,
    }) as never;

  test('this exchange + env + contract + drawing only', () => {
    const scope = {
      exchange: 'okx',
      env: 'live',
      symbol: 'BTC-USDT-PERP',
    } as const;
    const got = alertsOnDrawing(
      [
        line('a'),
        line('b', { exchange: 'bitget' }),
        line('c', { env: 'demo' }),
        line('d', { symbol: 'ETH-USDT-PERP' }),
      ],
      scope,
      'dw-1',
    );
    expect(got.map((a: { id: string }) => a.id)).toEqual(['a']);
    expect(alertsOnDrawing([line('a')], scope, 'dw-2')).toEqual([]);
  });
});
