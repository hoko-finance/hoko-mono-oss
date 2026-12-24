import { describe, expect, test } from 'bun:test';
import type { PriceAlert } from '@hoko/schemas';
import {
  activeAlertCount,
  alertRowActions,
  groupAlerts,
  splitAlerts,
} from './panel';
import { T0 } from './test-fixtures';

/** The management panel's grouping, order and row buttons (#2024) */

let seq = 0;
function alert(over: Partial<PriceAlert> = {}): PriceAlert {
  seq++;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    exchange: 'okx',
    env: 'live',
    symbol: 'BTC-USDT-PERP',
    target: { kind: 'price', price: '100' },
    condition: 'cross',
    frequency: { kind: 'once' },
    status: 'active',
    createdAt: T0,
    ...over,
  };
}

const keys = (
  alerts: PriceAlert[],
  current?: Parameters<typeof groupAlerts>[1],
) =>
  groupAlerts(alerts, current).map((g) => `${g.symbol}/${g.exchange}/${g.env}`);

describe('groupAlerts', () => {
  test('one group per exchange + env + contract', () => {
    const list = [
      alert(),
      alert({ exchange: 'bitget' }),
      alert({ env: 'demo' }),
      alert(),
    ];
    const groups = groupAlerts(list);
    expect(groups.map((g) => g.alerts.length)).toEqual([1, 2, 1]);
    expect(keys(list)).toEqual([
      'BTC-USDT-PERP/bitget/live',
      'BTC-USDT-PERP/okx/live',
      'BTC-USDT-PERP/okx/demo',
    ]);
  });

  test('groups by symbol, then exchange, live before demo', () => {
    const list = [
      alert({ symbol: 'SOL-USDT-PERP' }),
      alert({ symbol: 'ETH-USDT-PERP', env: 'demo' }),
      alert({ symbol: 'ETH-USDT-PERP', exchange: 'okx' }),
      alert({ symbol: 'ETH-USDT-PERP', exchange: 'bitget' }),
    ];
    expect(keys(list)).toEqual([
      'ETH-USDT-PERP/bitget/live',
      'ETH-USDT-PERP/okx/live',
      'ETH-USDT-PERP/okx/demo',
      'SOL-USDT-PERP/okx/live',
    ]);
  });

  test("the chart on screen's group comes first", () => {
    const list = [
      alert({ symbol: 'ETH-USDT-PERP' }),
      alert({ symbol: 'SOL-USDT-PERP' }),
    ];
    expect(
      keys(list, { exchange: 'okx', env: 'live', symbol: 'SOL-USDT-PERP' }),
    ).toEqual(['SOL-USDT-PERP/okx/live', 'ETH-USDT-PERP/okx/live']);
    // No alert on the current chart: nothing to put first
    expect(
      keys(list, { exchange: 'okx', env: 'demo', symbol: 'SOL-USDT-PERP' }),
    ).toEqual(['ETH-USDT-PERP/okx/live', 'SOL-USDT-PERP/okx/live']);
  });

  test('within a group: active, triggered, paused; newest first in each', () => {
    const oldActive = alert({ createdAt: T0 });
    const newActive = alert({ createdAt: T0 + 2 });
    const paused = alert({ status: 'paused', createdAt: T0 + 9 });
    const fired = alert({
      status: 'triggered',
      createdAt: T0 + 1,
      triggeredAt: T0 + 5,
      lastTriggeredAt: T0 + 5,
    });
    const [g] = groupAlerts([paused, oldActive, fired, newActive]);
    expect(g?.alerts.map((a) => a.id)).toEqual([
      newActive.id,
      oldActive.id,
      fired.id,
      paused.id,
    ]);
  });

  test("doesn't reorder the caller's list", () => {
    const list = [alert({ createdAt: T0 }), alert({ createdAt: T0 + 1 })];
    const ids = list.map((a) => a.id);
    groupAlerts(list);
    expect(list.map((a) => a.id)).toEqual(ids);
  });
});

describe('splitAlerts', () => {
  test('paused stays with the running ones; fired and expired are ended', () => {
    const active = alert();
    const paused = alert({ status: 'paused' });
    const fired = alert({ status: 'triggered', triggeredAt: T0 + 5 });
    const expired = alert({
      status: 'expired',
      end: { kind: 'at', at: T0 + 3 },
    });
    const r = splitAlerts([fired, active, expired, paused]);
    expect(r.running.map((a) => a.id)).toEqual([active.id, paused.id]);
    expect(r.ended.map((a) => a.id)).toEqual([fired.id, expired.id]);
  });

  test('ended: most recently ended first, whatever the contract or age', () => {
    const early = alert({
      status: 'triggered',
      triggeredAt: T0 + 10,
      createdAt: T0 + 9,
    });
    // Expired after an earlier firing: its end time counts, not that firing
    const expired = alert({
      symbol: 'ETH-USDT-PERP',
      status: 'expired',
      lastTriggeredAt: T0 + 1,
      end: { kind: 'at', at: T0 + 20 },
    });
    const late = alert({ status: 'triggered', triggeredAt: T0 + 30 });
    expect(splitAlerts([early, expired, late]).ended.map((a) => a.id)).toEqual([
      late.id,
      expired.id,
      early.id,
    ]);
  });
});

describe('alertRowActions', () => {
  test('at most three, the state switch first', () => {
    expect(alertRowActions('active')).toEqual(['pause', 'edit', 'delete']);
    expect(alertRowActions('paused')).toEqual(['resume', 'edit', 'delete']);
    // A fired once-alert has nothing running to pause
    expect(alertRowActions('triggered')).toEqual(['rearm', 'edit', 'delete']);
  });
});

test('activeAlertCount counts only alerts that can still fire', () => {
  expect(
    activeAlertCount([
      alert(),
      alert({ status: 'paused' }),
      alert({ status: 'triggered', triggeredAt: T0, lastTriggeredAt: T0 }),
      alert(),
    ]),
  ).toBe(2);
});
