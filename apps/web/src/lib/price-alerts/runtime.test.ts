import { describe, expect, test } from 'bun:test';
import { type PriceAlert, priceAlert } from '@hoko/schemas';
import {
  firedFromEvent,
  logEntryOf,
  priceAlertSupported,
  watchingAlerts,
} from './runtime';
import { T0 } from './test-fixtures';

/** The page's side of a server firing (#2025): parse, ignore the rest */

const alert: PriceAlert = priceAlert.parse({
  id: '00000000-0000-4000-8000-000000000001',
  exchange: 'bitget',
  env: 'demo',
  symbol: 'ETH-USDT-PERP',
  target: { kind: 'price', price: '3000' },
  condition: 'cross',
  frequency: { kind: 'once' },
  status: 'triggered',
  createdAt: T0 - 1,
  triggeredAt: T0,
  lastTriggeredAt: T0,
  triggerCount: 1,
});
const frame = {
  type: 'price-alert-fired',
  id: `price:${alert.id}:${T0}`,
  alert,
  direction: 'up',
  level: 3000,
  price: 3001,
  late: false,
  ts: T0,
};

describe('firedFromEvent', () => {
  test('a price-alert-fired frame → the firing', () => {
    expect(firedFromEvent(frame)?.fired).toEqual({
      alert,
      direction: 'up',
      level: 3000,
      price: 3001,
      late: false,
    });
  });

  test('another event, or a malformed frame, is not a firing', () => {
    expect(
      firedFromEvent({
        type: 'tpsl-fired',
        id: 'x',
        accountId: '00000000-0000-4000-8000-000000000002',
        symbol: 'BTC-USDT-PERP',
        marketType: 'perp',
        role: 'tp',
        pnl: 1,
        ts: T0,
      }),
    ).toBeUndefined();
    expect(firedFromEvent({ ...frame, level: 'x' })).toBeUndefined();
    expect(firedFromEvent('nope')).toBeUndefined();
  });
});

test('logEntryOf: the log line for a pushed firing', () => {
  const got = firedFromEvent(frame);
  if (!got) throw new Error('parse');
  expect(logEntryOf(got.event, 'local-id')).toEqual({
    id: 'local-id',
    alertId: alert.id,
    firedAt: T0,
    exchange: 'bitget',
    env: 'demo',
    symbol: 'ETH-USDT-PERP',
    price: 3001,
    level: 3000,
    direction: 'up',
    late: false,
  });
});

test('priceAlertSupported: the exchanges engine has a ticker feed for', () => {
  expect(priceAlertSupported({ exchange: 'bitget' })).toBe(true);
  expect(priceAlertSupported({ exchange: 'deribit' })).toBe(false);
});

describe('watchingAlerts: a hidden tab keeps its socket only while something can fire', () => {
  const of = (status: PriceAlert['status']) => ({ ...alert, status });
  test('an active alert of this user: keep it', () => {
    expect(
      watchingAlerts(
        { userId: 'u', alerts: [of('paused'), of('active')] },
        'u',
      ),
    ).toBe(true);
  });
  test('nothing that can fire: let the socket go', () => {
    expect(
      watchingAlerts(
        { userId: 'u', alerts: [of('paused'), of('triggered'), of('expired')] },
        'u',
      ),
    ).toBe(false);
    expect(watchingAlerts({ userId: 'u', alerts: [] }, 'u')).toBe(false);
  });
  test('signed out, or the list still belongs to the previous user', () => {
    const s = { userId: 'u', alerts: [of('active')] };
    expect(watchingAlerts(s, null)).toBe(false);
    expect(watchingAlerts(s, 'v')).toBe(false);
  });
});
