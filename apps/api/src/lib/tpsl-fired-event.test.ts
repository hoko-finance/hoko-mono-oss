import { describe, expect, mock, test } from 'bun:test';
import type { AccountEvent } from '@hoko/schemas';

/**
 * api's half of the take-profit / stop-loss event (#2060): a claimed
 * exchange-executed child (OKX attached legs, Bitget position TP/SL, plan
 * orders) pushes once its notification is really inserted, with the leg
 * the claim inferred (or `null`) and the snapshot's gross close PnL.
 *
 * Stubs forward to the real implementations outside `capturing`: the
 * module registry is shared by the whole `bun test` process (see the header
 * of apps/engine/src/lib/notify-events.test.ts).
 */
const pushed: AccountEvent[] = [];
let capturing = false;
let inserted = true;

const real = await import('@hoko/notifications');
type Fn = (...a: unknown[]) => Promise<unknown>;
mock.module('@hoko/notifications', () => ({
  ...real,
  emitNotification: async (...a: unknown[]) =>
    capturing ? inserted : (real.emitNotification as unknown as Fn)(...a),
  notificationAccount: async (...a: unknown[]) =>
    capturing
      ? { exchange: 'bitget', simulated: true }
      : (real.notificationAccount as unknown as Fn)(...a),
  closePnlFromSnapshot: async (...a: unknown[]) =>
    capturing
      ? { pnl: 3.25, currency: 'USDT', priceChangeRatio: 0 }
      : (real.closePnlFromSnapshot as unknown as Fn)(...a),
}));

const realEvents = await import('./account-events');
mock.module('./account-events', () => ({
  ...realEvents,
  publishAccountEvent: async (userId: string, event: AccountEvent) => {
    if (!capturing) return realEvents.publishAccountEvent(userId, event);
    pushed.push(event);
  },
}));

const { notifyExchangeTriggerExecuted } = await import('./notify-events');

const ACCOUNT = '00000000-0000-4000-8000-0000000020b0';

async function capture(
  over: Partial<Parameters<typeof notifyExchangeTriggerExecuted>[0]>,
) {
  pushed.length = 0;
  capturing = true;
  try {
    await notifyExchangeTriggerExecuted({
      userId: '00000000-0000-4000-8000-000000002061',
      exchangeAccountId: ACCOUNT,
      exchange: 'bitget',
      simulated: true,
      marketType: 'perp',
      symbol: 'BTC-USDT-PERP',
      exchangeOrderId: 'bg-7',
      leg: 'sl',
      reduceOnly: true,
      side: 'sell',
      filledQuantity: '0.01',
      avgFillPrice: '90000',
      parentOrderId: 'p-1',
      ...over,
    });
  } finally {
    capturing = false;
  }
  return [...pushed];
}

describe('claimed exchange-executed child → tpsl-fired', () => {
  test('carries the inferred leg, the snapshot PnL and the notification key', async () => {
    inserted = true;
    const events = await capture({});
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'tpsl-fired',
      id: `tpsl:exchange-exec:${ACCOUNT}:bg-7`,
      accountId: ACCOUNT,
      symbol: 'BTC-USDT-PERP',
      marketType: 'perp',
      role: 'sl',
      pnl: 3.25,
    });
  });

  test('leg not inferred → role null (the page goes by the PnL sign)', async () => {
    inserted = true;
    const events = await capture({ leg: undefined });
    const e = events[0];
    expect(e?.type === 'tpsl-fired' && e.role).toBeNull();
  });

  test('not pushed: engine already claimed it, a plan order opening a position, nothing filled', async () => {
    inserted = false;
    expect(await capture({})).toEqual([]);
    inserted = true;
    expect(await capture({ reduceOnly: false })).toEqual([]);
    expect(await capture({ filledQuantity: '0' })).toEqual([]);
  });
});
