import { describe, expect, mock, test } from 'bun:test';
import type { AccountEvent } from '@hoko/schemas';

/**
 * The take-profit / stop-loss event the page plays a sound on (#2060):
 * pushed from engine's two notify points only when the notification row was
 * really inserted, only for a real fill, with the leg's role and the gross
 * close PnL.
 *
 * Both stubs forward to the real implementation outside `capturing` — the
 * module registry is shared by the whole `bun test` process (see the header
 * of notify-events.test.ts), so an unconditional stub would leak into
 * unrelated files depending on load order.
 */
const pushed: { userId: string; event: AccountEvent }[] = [];
let capturing = false;
let inserted = true;
let snapshotPnl: number | undefined;

const realNotifications = await import('@hoko/notifications');
mock.module('@hoko/notifications', () => ({
  ...realNotifications,
  emitNotification: async (db: unknown, event: unknown) => {
    if (!capturing) {
      return (
        realNotifications.emitNotification as unknown as (
          d: unknown,
          e: unknown,
        ) => Promise<boolean>
      )(db, event);
    }
    return inserted;
  },
  closePnlFromSnapshot: async (db: unknown, args: unknown) => {
    if (!capturing) {
      return (
        realNotifications.closePnlFromSnapshot as unknown as (
          d: unknown,
          a: unknown,
        ) => Promise<unknown>
      )(db, args);
    }
    return snapshotPnl === undefined
      ? undefined
      : { pnl: snapshotPnl, currency: 'USDT', priceChangeRatio: 0 };
  },
}));

const realEvents = await import('./account-events');
mock.module('./account-events', () => ({
  ...realEvents,
  publishAccountEvent: async (userId: string, event: AccountEvent) => {
    if (!capturing) return realEvents.publishAccountEvent(userId, event);
    pushed.push({ userId, event });
  },
}));

const { notifyConditionalExecuted, notifyExchangeTriggerExecuted } =
  await import('./notify-events');

const USER = '00000000-0000-4000-8000-000000002060';
const ACCOUNT = '00000000-0000-4000-8000-0000000020a0';
const account = { exchange: 'okx' as const, simulated: true };

async function capture(run: () => Promise<void>) {
  pushed.length = 0;
  capturing = true;
  try {
    await run();
  } finally {
    capturing = false;
  }
  return pushed.map((p) => p.event);
}

/** A platform leg that closed a long 1 BTC from 100 at `close` */
const executed = (
  over: Partial<Parameters<typeof notifyConditionalExecuted>[0]>,
) =>
  notifyConditionalExecuted({
    userId: USER,
    exchangeAccountId: ACCOUNT,
    conditionalId: 'c-1',
    revision: 3,
    kind: 'sl',
    symbol: 'BTC-USDT-PERP',
    marketType: 'perp',
    localOrderId: 'o-1',
    filledBase: '1',
    avgFillPrice: '95',
    entryPrice: '100',
    positionSide: 'long',
    account,
    ...over,
  });

describe('platform-monitored leg (notifyConditionalExecuted)', () => {
  test('a stop that filled at a loss: role sl, gross PnL, the notification key as id', async () => {
    inserted = true;
    const events = await capture(() => executed({}));
    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e?.type).toBe('tpsl-fired');
    expect(e).toMatchObject({
      id: 'tpsl:done:c-1:3:o-1',
      accountId: ACCOUNT,
      symbol: 'BTC-USDT-PERP',
      marketType: 'perp',
      role: 'sl',
      pnl: -5,
    });
  });

  test('take profit → tp; the break-even backstop → breakeven', async () => {
    inserted = true;
    const tp = await capture(() =>
      executed({ kind: 'tp', avgFillPrice: '110', localOrderId: 'o-2' }),
    );
    expect(tp[0]).toMatchObject({ role: 'tp', pnl: 10 });
    const be = await capture(() =>
      executed({ kind: 'breakeven_backstop', avgFillPrice: '100' }),
    );
    expect(be[0]).toMatchObject({ role: 'breakeven', pnl: 0 });
  });

  test('not pushed: already notified (dedupe conflict), resting unfilled limit leg, entry / timed close, no account', async () => {
    inserted = false;
    expect(await capture(() => executed({}))).toEqual([]);
    inserted = true;
    expect(
      await capture(() =>
        executed({ filledBase: undefined, avgFillPrice: undefined }),
      ),
    ).toEqual([]);
    expect(await capture(() => executed({ kind: 'entry' }))).toEqual([]);
    expect(await capture(() => executed({ kind: 'timed_close' }))).toEqual([]);
    expect(
      await capture(() => executed({ exchangeAccountId: undefined })),
    ).toEqual([]);
  });

  test('PnL unreadable (no entry price): still pushed, pnl null', async () => {
    inserted = true;
    const events = await capture(() => executed({ entryPrice: undefined }));
    expect(events[0]).toMatchObject({ role: 'sl', pnl: null });
  });
});

/** engine's OKX plan-order fast claim */
const claimed = (
  over: Partial<Parameters<typeof notifyExchangeTriggerExecuted>[0]>,
) =>
  notifyExchangeTriggerExecuted({
    userId: USER,
    exchangeAccountId: ACCOUNT,
    symbol: 'ETH-USDT-PERP',
    exchangeOrderId: 'x-9',
    reduceOnly: true,
    side: 'sell',
    filledQuantity: '0.5',
    avgFillPrice: '2000',
    positionThread: { send: true, threadKey: undefined },
    account,
    ...over,
  });

describe('exchange-executed claim (notifyExchangeTriggerExecuted)', () => {
  test('a reduce-only child that filled: role unknown, PnL from the snapshot, same id as api', async () => {
    inserted = true;
    snapshotPnl = 12.5;
    const events = await capture(() => claimed({}));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: `tpsl:exchange-exec:${ACCOUNT}:x-9`,
      accountId: ACCOUNT,
      symbol: 'ETH-USDT-PERP',
      marketType: 'perp',
      role: null,
      pnl: 12.5,
    });
  });

  test('not pushed: a plan order opening a position, nothing filled, already claimed by api', async () => {
    snapshotPnl = undefined;
    inserted = true;
    expect(await capture(() => claimed({ reduceOnly: false }))).toEqual([]);
    expect(await capture(() => claimed({ filledQuantity: '0' }))).toEqual([]);
    inserted = false;
    expect(await capture(() => claimed({}))).toEqual([]);
  });
});
