import { describe, expect, test } from 'bun:test';
import type { PriceAlertLineTarget } from '@hoko/schemas';
import { lineValueAt, targetLevelAt } from './line-value';

const H = 3_600_000;
const T0 = 1_800_000_000_000;

function line(
  over: Partial<PriceAlertLineTarget> & Pick<PriceAlertLineTarget, 'anchors'>,
): PriceAlertLineTarget {
  return {
    kind: 'line',
    drawingId: 'd1',
    tool: 'trendline',
    extend: { left: false, right: false },
    scale: 'linear',
    ...over,
  };
}

describe('horizontal tools', () => {
  test('hline is constant on both sides of its anchor', () => {
    const t = line({
      tool: 'hline',
      anchors: [{ time: T0, price: '65000' }],
      extend: { left: true, right: true },
    });
    expect(lineValueAt(t, T0 - 100 * H)).toBe(65000);
    expect(lineValueAt(t, T0)).toBe(65000);
    expect(lineValueAt(t, T0 + 100 * H)).toBe(65000);
  });

  test('hray has no value before its anchor (Vela: time >= anchor)', () => {
    const t = line({
      tool: 'hray',
      anchors: [{ time: T0, price: '65000' }],
      extend: { left: false, right: true },
    });
    expect(lineValueAt(t, T0 - 1)).toBeUndefined();
    expect(lineValueAt(t, T0)).toBe(65000);
    expect(lineValueAt(t, T0 + 10 * H)).toBe(65000);
  });
});

describe('two-point lines', () => {
  const anchors = [
    { time: T0, price: '100' },
    { time: T0 + 10 * H, price: '200' },
  ];

  test('linear interpolation in time', () => {
    const t = line({ anchors });
    expect(lineValueAt(t, T0)).toBe(100);
    expect(lineValueAt(t, T0 + 5 * H)).toBe(150);
    expect(lineValueAt(t, T0 + 10 * H)).toBe(200);
  });

  test('anchor order does not matter: left / right are the chart’s', () => {
    const reversed = line({ anchors: [anchors[1]!, anchors[0]!] });
    expect(lineValueAt(reversed, T0 + 5 * H)).toBe(150);
    // Not extended: no value past either end
    expect(lineValueAt(reversed, T0 - 1)).toBeUndefined();
    expect(lineValueAt(reversed, T0 + 10 * H + 1)).toBeUndefined();
  });

  test('segment: undefined beyond both ends', () => {
    const t = line({ anchors });
    expect(lineValueAt(t, T0 - H)).toBeUndefined();
    expect(lineValueAt(t, T0 + 11 * H)).toBeUndefined();
  });

  test('ray extends to the chart’s right only, even with anchors reversed', () => {
    const t = line({
      tool: 'ray',
      anchors: [anchors[1]!, anchors[0]!],
      extend: { left: false, right: true },
    });
    expect(lineValueAt(t, T0 - H)).toBeUndefined();
    expect(lineValueAt(t, T0 + 20 * H)).toBe(300);
  });

  test('extended line runs both ways', () => {
    const t = line({
      tool: 'extendedline',
      anchors,
      extend: { left: true, right: true },
    });
    expect(lineValueAt(t, T0 - 10 * H)).toBe(0);
    expect(lineValueAt(t, T0 + 20 * H)).toBe(300);
  });

  test('trend line honors its own extend flags', () => {
    const left = line({ anchors, extend: { left: true, right: false } });
    expect(lineValueAt(left, T0 - 5 * H)).toBe(50);
    expect(lineValueAt(left, T0 + 11 * H)).toBeUndefined();
  });

  test('log scale interpolates ln(price): midpoint is the geometric mean', () => {
    const t = line({
      anchors: [
        { time: T0, price: '100' },
        { time: T0 + 10 * H, price: '400' },
      ],
      scale: 'log',
      extend: { left: false, right: true },
    });
    expect(lineValueAt(t, T0 + 5 * H)).toBeCloseTo(200, 9);
    // Extended past the end it keeps the same ratio per unit time
    expect(lineValueAt(t, T0 + 20 * H)).toBeCloseTo(1600, 6);
    expect(lineValueAt(t, T0)).toBeCloseTo(100, 9);
  });

  test('vertical line (same time) has no value', () => {
    const t = line({
      anchors: [
        { time: T0, price: '100' },
        { time: T0, price: '200' },
      ],
    });
    expect(lineValueAt(t, T0)).toBeUndefined();
  });
});

test('targetLevelAt: a price target is its price at any time', () => {
  expect(targetLevelAt({ kind: 'price', price: '0.0123' }, 0)).toBe(0.0123);
});
