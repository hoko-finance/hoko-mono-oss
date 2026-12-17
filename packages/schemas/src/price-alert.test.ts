import { describe, expect, test } from 'bun:test';
import { priceAlert, priceAlertLineTarget } from './price-alert';

const base = {
  id: '00000000-0000-4000-8000-000000000001',
  exchange: 'bitget',
  env: 'demo',
  symbol: 'BTCUSDT',
  target: { kind: 'price', price: '65000.5' },
  condition: 'crossUp',
  frequency: { kind: 'every', cooldownSec: 300 },
  note: 'breakout',
  status: 'active',
  createdAt: 1_800_000_000_000,
};

const trend = {
  kind: 'line',
  drawingId: 'abc',
  tool: 'trendline',
  anchors: [
    { time: 1_800_000_000_000, price: '60000' },
    { time: 1_800_003_600_000, price: '61000' },
  ],
  extend: { left: false, right: true },
  scale: 'log',
};

describe('priceAlert', () => {
  test('accepts a full record, with and without a line target', () => {
    expect(priceAlert.safeParse(base).success).toBe(true);
    expect(priceAlert.safeParse({ ...base, target: trend }).success).toBe(true);
  });

  test('strict: unknown fields are rejected at every level', () => {
    expect(priceAlert.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(
      priceAlert.safeParse({ ...base, target: { ...base.target, x: 1 } })
        .success,
    ).toBe(false);
    expect(
      priceAlert.safeParse({ ...base, target: { ...trend, x: 1 } }).success,
    ).toBe(false);
    expect(
      priceAlert.safeParse({
        ...base,
        frequency: { kind: 'once', cooldownSec: 5 },
      }).success,
    ).toBe(false);
  });

  test('prices must be positive decimal strings', () => {
    for (const price of [65000, '6.5e4', '', 'abc', '0', '-1', '1.']) {
      expect(
        priceAlert.safeParse({ ...base, target: { kind: 'price', price } })
          .success,
      ).toBe(false);
    }
    const badAnchor = {
      ...trend,
      anchors: [trend.anchors[0], { time: 1_800_003_600_000, price: 61000 }],
    };
    expect(priceAlertLineTarget.safeParse(badAnchor).success).toBe(false);
  });

  test('every needs a cooldown of at least one second', () => {
    for (const frequency of [
      { kind: 'every' },
      { kind: 'every', cooldownSec: 0 },
      { kind: 'every', cooldownSec: 1.5 },
    ]) {
      expect(priceAlert.safeParse({ ...base, frequency }).success).toBe(false);
    }
  });

  test('note length is capped', () => {
    expect(
      priceAlert.safeParse({ ...base, note: 'x'.repeat(201) }).success,
    ).toBe(false);
  });
});

describe('#2051 fields', () => {
  const channel = { kind: 'channel', lower: '60000', upper: '70000' };
  test('a channel takes the channel conditions, and only it does', () => {
    expect(
      priceAlert.safeParse({
        ...base,
        target: channel,
        condition: 'enterChannel',
      }).success,
    ).toBe(true);
    expect(
      priceAlert.safeParse({ ...base, target: channel, condition: 'above' })
        .success,
    ).toBe(false);
    expect(
      priceAlert.safeParse({ ...base, condition: 'insideChannel' }).success,
    ).toBe(false);
    // Bounds in order
    expect(
      priceAlert.safeParse({
        ...base,
        target: { ...channel, lower: '70000', upper: '60000' },
        condition: 'exitChannel',
      }).success,
    ).toBe(false);
  });

  test('name, window, end, per-bar frequency and the counters', () => {
    const full = {
      ...base,
      name: 'BTC above 65k',
      condition: 'above',
      frequency: { kind: 'perBar', timeframe: '22m' },
      activeWindow: {
        kind: 'custom',
        days: [1, 2, 3, 4, 5],
        startMin: 570,
        endMin: 960,
        timeZone: 'America/New_York',
      },
      end: { kind: 'count', count: 3 },
      triggerCount: 1,
      lastBarStart: 1_800_000_000_000,
      armedAt: 1_800_000_000_000,
      status: 'expired',
    };
    expect(priceAlert.safeParse(full).success).toBe(true);
    for (const bad of [
      { frequency: { kind: 'perBar', timeframe: '15x' } },
      { activeWindow: { ...full.activeWindow, days: [1, 1] } },
      { activeWindow: { ...full.activeWindow, endMin: 1440 } },
      { name: '   ' },
    ]) {
      expect(priceAlert.safeParse({ ...full, ...bad }).success).toBe(false);
    }
  });

  test('a record from before #2051 still parses', () => {
    expect(priceAlert.safeParse(base).success).toBe(true);
  });
});

describe('priceAlertLineTarget', () => {
  test('only the five level-reporting Vela tools', () => {
    expect(
      priceAlertLineTarget.safeParse({ ...trend, tool: 'fibretracement' })
        .success,
    ).toBe(false);
  });

  test('anchor count follows the tool', () => {
    expect(
      priceAlertLineTarget.safeParse({
        ...trend,
        tool: 'hline',
        extend: { left: true, right: true },
      }).success,
    ).toBe(false);
    expect(
      priceAlertLineTarget.safeParse({
        ...trend,
        anchors: [trend.anchors[0]],
      }).success,
    ).toBe(false);
    expect(
      priceAlertLineTarget.safeParse({
        ...trend,
        tool: 'hline',
        anchors: [trend.anchors[0]],
        extend: { left: true, right: true },
      }).success,
    ).toBe(true);
  });

  test('two points at the same time (vertical) are rejected', () => {
    expect(
      priceAlertLineTarget.safeParse({
        ...trend,
        anchors: [
          trend.anchors[0],
          { ...trend.anchors[1], time: 1_800_000_000_000 },
        ],
      }).success,
    ).toBe(false);
  });

  test('extend must match what Vela fixes for the tool', () => {
    expect(
      priceAlertLineTarget.safeParse({
        ...trend,
        tool: 'ray',
        extend: { left: true, right: true },
      }).success,
    ).toBe(false);
    expect(
      priceAlertLineTarget.safeParse({
        ...trend,
        tool: 'ray',
        extend: { left: false, right: true },
      }).success,
    ).toBe(true);
    expect(
      priceAlertLineTarget.safeParse({
        ...trend,
        tool: 'extendedline',
        extend: { left: false, right: true },
      }).success,
    ).toBe(false);
    // Trend line: any combination is the user's choice
    expect(
      priceAlertLineTarget.safeParse({
        ...trend,
        extend: { left: true, right: false },
      }).success,
    ).toBe(true);
  });
});
