import { afterEach, describe, expect, test } from 'bun:test';
import { db } from '../lib/db';
import { stubMethod } from '../test-support/account-context';
import { alignCloseQty } from './executor';
import {
  breakevenLotBasis,
  ConditionalOrderMonitor,
  perpBreakevenFeePct,
} from './monitor';

/**
 * #956: **position-level platform legs** written by the protection set
 * editor (#957) — no baseLotId, no sourceOrderId, groupId is the position
 * group id, and existing legs get their group_id rewritten on group merge. DB
 * lookups are shadowed with instance properties over db.query.* / db.execute
 * (restored after use); no DB.
 */

let restore: (() => void)[] = [];
afterEach(() => {
  for (const fn of restore.reverse()) fn();
  restore = [];
});

const OLD_GROUP = '11111111-1111-4111-8111-111111111111';
const NEW_GROUP = '22222222-2222-4222-8222-222222222222';

const slSpec = (over: Record<string, unknown> = {}) => ({
  kind: 'sl',
  trigger: { source: 'mark', direction: 'fallsTo', price: '60000' },
  execution: { type: 'market' },
  ratioPct: '100',
  anchorPremium: '65000',
  positionSide: 'long',
  marginMode: 'cross',
  baseQty: '0.3',
  breakevenAfterTp: true,
  ...over,
});
const row = (over: Record<string, unknown> = {}) =>
  ({
    id: 'sl-1',
    userId: 'u',
    exchangeAccountId: 'acc-1',
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
    kind: 'sl',
    status: 'active',
    groupId: NEW_GROUP,
    sourceOrderId: null,
    clientOrderId: 'c-1',
    revision: 3,
    state: {},
    spec: slSpec(),
    expiresAt: null,
    ...over,
  }) as any;

describe('breakevenLotBasis: three leg types, three bases', () => {
  test('attached-later leg (baseLotId) = the designated lot', () => {
    expect(
      breakevenLotBasis(row({ spec: slSpec({ baseLotId: 'lot-9' }) })),
    ).toEqual({ by: 'lot', lotId: 'lot-9' });
  });
  test('order-attached leg (sourceOrderId) = the lot of the source order', () => {
    expect(breakevenLotBasis(row({ sourceOrderId: 'ord-1' }))).toEqual({
      by: 'order',
      orderId: 'ord-1',
    });
  });
  test('position-level leg (neither) = all lots of the position, by side and margin mode', () => {
    expect(breakevenLotBasis(row())).toEqual({
      by: 'position',
      marketType: 'perp',
      exchangeAccountId: 'acc-1',
      symbol: 'BTC-USDT-PERP',
      side: 'long',
      marginMode: 'cross',
    });
  });
  test('legacy perp rows without a side → unreadable (falls back to the constant, behavior unchanged)', () => {
    expect(
      breakevenLotBasis(row({ spec: slSpec({ positionSide: undefined }) })),
    ).toBeUndefined();
  });
  test('option position-level leg (#1492 phase 3) = the long option lots of the contract, side or not', () => {
    const option = {
      marketType: 'option',
      symbol: 'BTC-USD-261225-100000-C',
    };
    const expected = {
      by: 'position',
      marketType: 'option',
      exchangeAccountId: 'acc-1',
      symbol: 'BTC-USD-261225-100000-C',
      side: 'long',
    };
    expect(
      breakevenLotBasis(
        row({
          ...option,
          spec: slSpec({ positionSide: undefined, marginMode: undefined }),
        }),
      ),
    ).toEqual(expected as never);
    expect(
      breakevenLotBasis(
        row({ ...option, spec: slSpec({ marginMode: undefined }) }),
      ),
    ).toEqual(expected as never);
    // Order-level option legs keep the source order's lots
    expect(
      breakevenLotBasis(row({ ...option, sourceOrderId: 'ord-1' })),
    ).toEqual({ by: 'order', orderId: 'ord-1' });
  });
});

describe('breakeven fee rate of a position-level SL is weighted across all lots of the position', () => {
  test('three lots with different fee rates → actual rate weighted by notional, not the constant', async () => {
    // Three lots: 0.1 @ 64000 fee 0.02%, 0.1 @ 65000 fee 0.05%, 0.1 @ 66000
    // fee 0.08%
    const lots = [
      [64000, 0.0002],
      [65000, 0.0005],
      [66000, 0.0008],
    ].map(([px, r]) => ({
      entryFee: String(0.1 * (px as number) * (r as number)),
      feeCurrency: 'USDT',
      openQty: '0.1',
      entryPrice: String(px),
    }));
    let calls = 0;
    restore.push(
      stubMethod(db.query.positionLots, 'findMany', async () => {
        calls++;
        return lots;
      }),
    );
    const m = new ConditionalOrderMonitor({} as any, {} as any) as any;
    restore.push(stubMethod(m.breakeven, 'takerFeeRate', async () => 0.0005));
    const pct = await m.breakeven.perpBreakevenFee(row());
    const weighted =
      lots.reduce((n, l) => n + Number(l.entryFee), 0) /
      lots.reduce((n, l) => n + 0.1 * Number(l.entryPrice), 0);
    expect(calls).toBe(1);
    expect(pct).toBeCloseTo(
      perpBreakevenFeePct({ openRate: weighted, closeRate: 0.0005 }),
      10,
    );
    // Really differs from the "open fee rate unreadable" fallback
    // (position-level legs used to always take the fallback)
    expect(pct).not.toBeCloseTo(perpBreakevenFeePct({ closeRate: 0.0005 }), 6);
  });
});

describe('group merge compatibility: after the api rewrites group_id, works against the new group', () => {
  test('poll gets a row with a higher revision → in-memory groupId switches to the new group (re-checks use the new group too)', async () => {
    const m = new ConditionalOrderMonitor({} as any, {} as any) as any;
    const stale = row({ groupId: OLD_GROUP, revision: 3 });
    m.tracked.set(stale.id, {
      row: stale,
      state: {},
      unsubs: [],
      executing: false,
      lastStatePersist: 0,
      cycleAttempts: 0,
      rearms: 0,
      rearmUntil: 0,
      entryWaits: 0,
    });
    const fresh = row({ groupId: NEW_GROUP, revision: 4 });
    const seen: string[] = [];
    restore.push(
      stubMethod(db.query.conditionalOrders, 'findMany', async () => [fresh]),
      stubMethod(db.query.orders, 'findMany', async () => []),
      stubMethod(db.query.exchangeAccounts, 'findMany', async () => [
        { id: 'acc-1', userId: 'u', status: 'active' },
      ]),
      stubMethod(m, 'checkFillRescale', async () => {}),
      stubMethod(m, 'recheckStagedTpReap', async (t: any) => {
        seen.push(t.row.groupId);
      }),
      stubMethod(m, 'evaluate', () => {}),
      stubMethod(m, 'subscribeFeeds', () => {}),
    );
    await m.poll();
    expect(m.tracked.get(stale.id).row.groupId).toBe(NEW_GROUP);
    expect(seen).toEqual([NEW_GROUP]);
  });

  test('breakevenSweep finds TP fills and applies breakeven by the (new) groupId in the DB; nothing is cached by the old group', async () => {
    const m = new ConditionalOrderMonitor({} as any, {} as any) as any;
    let call = 0;
    restore.push(
      stubMethod(db.query.conditionalOrders, 'findMany', async () =>
        call++ === 0
          ? [{ id: 'sl-1', groupId: NEW_GROUP }]
          : [{ id: 'tp-1', groupId: NEW_GROUP }],
      ),
      // closedSoFarForLegs: the TP leg already has fills
      stubMethod(db, 'execute', async () => [
        { leg_id: 'tp-1', closed: '0.15' },
      ]),
    );
    const applied: string[] = [];
    restore.push(
      stubMethod(m.breakeven, 'applyBreakeven', async (g: string) => {
        applied.push(g);
      }),
    );
    await m.breakevenSweep();
    expect(applied).toEqual([NEW_GROUP]);
  });

  test('reapStagedTpSiblings judges fully-closed and reaps by the (new) group of the row passed in', async () => {
    const m = new ConditionalOrderMonitor(
      {} as any,
      {
        closedByLegs: async () => new Map([['tp-1', 0.3]]),
        ledgerShrunkBase: async (_r: unknown, b: number) => b,
      } as any,
    ) as any;
    restore.push(
      stubMethod(db.query.conditionalOrders, 'findMany', async () => [
        { id: 'tp-1', status: 'done' },
        { id: 'sl-1', status: 'active' },
      ]),
    );
    const reaped: string[] = [];
    restore.push(
      stubMethod(m, 'reapOcoSiblings', async (r: any) => {
        reaped.push(r.groupId);
      }),
    );
    await m.reapStagedTpSiblings(
      row({
        id: 'tp-1',
        kind: 'tp',
        spec: slSpec({ kind: 'tp', ratioPct: '50', stageIndex: 0 }),
      }),
    );
    expect(reaped).toEqual([NEW_GROUP]);
  });
});

describe('executor: target qty of a position-level leg', () => {
  test('target qty = baseQty × ratio, then clamped to the closable qty of the whole position (no new branch)', () => {
    // Base 0.3 (position size at order time), one 50% tier → 0.15; clamped
    // to 0.1 when only 0.1 of the position remains
    const target = (0.3 * 50) / 100;
    expect(
      alignCloseQty({ target, closable: 1, step: 0.001, minBase: 0.001 }),
    ).toBeCloseTo(0.15, 12);
    expect(
      alignCloseQty({ target, closable: 0.1, step: 0.001, minBase: 0.001 }),
    ).toBeCloseTo(0.1, 12);
    // A ratio stored with 12 decimals (33.333333333333%) still lands on the
    // 0.1 grid step, not floored down a step by float tail error
    const r = Number(((0.1 / 0.3) * 100).toFixed(12));
    expect(
      alignCloseQty({
        target: (0.3 * r) / 100,
        closable: 1,
        step: 0.001,
        minBase: 0.001,
      }),
    ).toBeCloseTo(0.1, 12);
  });
});
