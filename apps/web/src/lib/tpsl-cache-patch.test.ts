import { describe, expect, it } from 'bun:test';
import type {
  ActivityTriggerOrdersResult,
  PerpPositionsResult,
} from '@hoko/schemas';
import { QueryClient } from '@tanstack/react-query';
import {
  patchConditionalLegCache,
  patchExchangeTpslCache,
  patchPlanOrderCache,
} from './tpsl-cache-patch';

/**
 * Criteria for optimistic writes. What this file locks down is that **"list
 * new, dialog old" can no longer happen**: the same leg has a projection in
 * each of two caches, and patching only one side is that very bug.
 *
 * Pure cache operations, no rendering, no network, hence `.test.ts` rather
 * than `.test.tsx` (no setupDom needed).
 */

const POSITIONS = ['perp-positions'];

function seed(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const positions = {
    positions: [
      {
        ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-SWAP' },
        side: 'long',
        quantity: '0.1',
        simulated: true,
        tpsl: [
          {
            leg: 'takeProfit',
            orderId: 'algo-1',
            triggerPrice: '70000',
            source: 'mark',
            execution: 'limit',
            orderPrice: '69990',
          },
          {
            leg: 'stopLoss',
            orderId: 'algo-1',
            triggerPrice: '60000',
            source: 'mark',
            execution: 'market',
          },
        ],
        planTpsl: [
          { leg: 'stopLoss', triggerPrice: '59000', planOrderId: 'plan-1' },
        ],
        platformTpsl: [
          {
            leg: 'takeProfit',
            triggerPrice: '80000',
            conditionalId: 'cond-1',
          },
        ],
      },
    ],
  } as unknown as PerpPositionsResult;
  const triggers = {
    exchangeSide: [
      {
        planOrderId: 'plan-1',
        exchange: 'okx',
        symbol: 'BTC-USDT-SWAP',
        quantity: '0.1',
        triggerPrice: '59000',
        triggerSource: 'last',
        execution: 'limit',
        price: '58990',
        simulated: true,
      },
    ],
    platformSide: [
      {
        id: 'cond-1',
        exchange: 'okx',
        simulated: true,
        symbol: 'BTC-USDT-SWAP',
        marketType: 'perp',
        kind: 'take_profit',
        status: 'armed',
        createdAt: 0,
        revision: 3,
        trigger: { source: 'mark', direction: 'risesTo', price: '80000' },
      },
    ],
  } as unknown as ActivityTriggerOrdersResult;
  qc.setQueryData(POSITIONS, positions);
  // Seed both variants of the conditional-order cache (the panel's 'perp' and
  // the position management page's 'all'): "patch all three variants
  // together" is a prefix-match criterion, and seeding just one can't verify
  // it
  qc.setQueryData(['activity', 'trigger-orders', 'perp'], triggers);
  qc.setQueryData(['activity', 'trigger-orders', 'all'], triggers);
  return qc;
}

const posOf = (qc: QueryClient) =>
  qc.getQueryData<PerpPositionsResult>(POSITIONS)!.positions[0]!;
const triggersOf = (qc: QueryClient, variant: string) =>
  qc.getQueryData<ActivityTriggerOrdersResult>([
    'activity',
    'trigger-orders',
    variant,
  ])!;

describe('patchExchangeTpslCache', () => {
  it('only the named leg changes; sibling legs and unsent fields stay as is', async () => {
    const qc = seed();
    await patchExchangeTpslCache(qc, {
      orderId: 'algo-1',
      legs: { stopLoss: { triggerPrice: '61000' } },
    });
    const legs = posOf(qc).tpsl ?? [];
    expect(legs.find((l) => l.leg === 'stopLoss')?.triggerPrice).toBe('61000');
    // The TP leg on the same order must not be changed along with it
    expect(legs.find((l) => l.leg === 'takeProfit')?.triggerPrice).toBe(
      '70000',
    );
    expect(legs.find((l) => l.leg === 'stopLoss')?.source).toBe('mark');
  });

  it('switching to market clears the order price field', async () => {
    const qc = seed();
    await patchExchangeTpslCache(qc, {
      orderId: 'algo-1',
      legs: { takeProfit: { execution: 'market', orderPrice: null } },
    });
    const tp = (posOf(qc).tpsl ?? []).find((l) => l.leg === 'takeProfit');
    expect(tp?.execution).toBe('market');
    expect(tp?.orderPrice).toBeUndefined();
  });

  it('tpsl absent (protection legs not read this round): nothing is filled in', async () => {
    const qc = seed();
    const prev = qc.getQueryData<PerpPositionsResult>(POSITIONS);
    const rows = prev!.positions.map((p) => ({ ...p, tpsl: undefined }));
    qc.setQueryData(POSITIONS, { ...prev!, positions: rows });
    await patchExchangeTpslCache(qc, {
      orderId: 'algo-1',
      legs: { stopLoss: { triggerPrice: '61000' } },
    });
    // Adding a leg = claiming "it was read, and this is the only one"; sibling
    // legs would vanish out of nowhere
    expect(posOf(qc).tpsl).toBeUndefined();
  });
});

describe('patchPlanOrderCache', () => {
  it('patches both caches, the position snapshot and the conditional order list (the "list new, dialog stale" check)', async () => {
    const qc = seed();
    await patchPlanOrderCache(qc, {
      planOrderId: 'plan-1',
      triggerPrice: '57000',
    });
    expect(posOf(qc).planTpsl?.[0]?.triggerPrice).toBe('57000');
    for (const variant of ['perp', 'all']) {
      expect(triggersOf(qc, variant).exchangeSide[0]?.triggerPrice).toBe(
        '57000',
      );
    }
  });

  it('switching to market clears the order price, unsent fields stay as is', async () => {
    const qc = seed();
    await patchPlanOrderCache(qc, {
      planOrderId: 'plan-1',
      execution: 'market',
      price: null,
    });
    const row = triggersOf(qc, 'perp').exchangeSide[0];
    expect(row?.execution).toBe('market');
    expect(row?.price).toBeUndefined();
    expect(row?.triggerPrice).toBe('59000');
    expect(row?.quantity).toBe('0.1');
  });
});

describe('patchConditionalLegCache', () => {
  it('patches both caches and writes back the new revision (the CAS precondition for the next amend)', async () => {
    const qc = seed();
    await patchConditionalLegCache(
      qc,
      {
        conditionalOrderId: 'cond-1',
        patch: { expectedRevision: 3, triggerPrice: '81000' },
      },
      4,
    );
    expect(posOf(qc).platformTpsl?.[0]?.triggerPrice).toBe('81000');
    const row = triggersOf(qc, 'perp').platformSide[0];
    expect(row?.trigger?.price).toBe('81000');
    // Source not switched → left untouched
    expect(row?.trigger?.source).toBe('mark');
    expect(row?.revision).toBe(4);
  });

  it('a leg that had no trigger (trailing leg) does not get one made up', async () => {
    const qc = seed();
    const before = triggersOf(qc, 'perp');
    qc.setQueryData(['activity', 'trigger-orders', 'perp'], {
      ...before,
      platformSide: before.platformSide.map((o) => ({
        ...o,
        trigger: undefined,
      })),
    });
    await patchConditionalLegCache(
      qc,
      {
        conditionalOrderId: 'cond-1',
        patch: { expectedRevision: 3, triggerPrice: '81000' },
      },
      4,
    );
    // Fabricating trigger would make the panel draw a trailing leg as a fixed
    // one
    expect(triggersOf(qc, 'perp').platformSide[0]?.trigger).toBeUndefined();
    expect(triggersOf(qc, 'perp').platformSide[0]?.revision).toBe(4);
  });

  /**
   * #225: `hardStopPrice: null` means "remove the hard stop line". Spreading it
   * into the view as is would leave a null, which the panel treats as a line
   * at price 0; set / change merges field by field, without wiping the
   * activation price and callback.
   */
  it('trailing leg: setting the hard stop-loss line merges by field, null means remove (no null left behind)', async () => {
    const qc = seed();
    const before = triggersOf(qc, 'perp');
    const withTrailing = {
      ...before,
      platformSide: before.platformSide.map((o) => ({
        ...o,
        trailing: { activationPrice: '82000', callbackPct: '3' },
      })),
    };
    qc.setQueryData(['activity', 'trigger-orders', 'perp'], withTrailing);
    await patchConditionalLegCache(
      qc,
      {
        conditionalOrderId: 'cond-1',
        patch: { expectedRevision: 3, trailing: { hardStopPrice: '65000' } },
      },
      4,
    );
    expect(triggersOf(qc, 'perp').platformSide[0]?.trailing).toEqual({
      activationPrice: '82000',
      callbackPct: '3',
      hardStopPrice: '65000',
    });
    await patchConditionalLegCache(
      qc,
      {
        conditionalOrderId: 'cond-1',
        patch: { expectedRevision: 4, trailing: { hardStopPrice: null } },
      },
      5,
    );
    const tr = triggersOf(qc, 'perp').platformSide[0]?.trailing;
    expect(tr).toEqual({ activationPrice: '82000', callbackPct: '3' });
    expect(tr && 'hardStopPrice' in tr).toBe(false);
  });
});

describe('newer data lands within the window', () => {
  /**
   * `cancelQueries` only stops the requests **in flight right now**; the
   * caller fires another one with `invalidate()` right after, which hits after
   * the change has landed and returns authoritative data. If it lands before
   * the optimistic write (a window of a few ms), an unconditional write
   * overwrites the fact just read back with an estimate that may be one tier
   * off, and it isn't corrected until the next polling round (3s / 10s).
   *
   * Here the window is propped open by "not awaiting, and slipping a request
   * in at the cancel await".
   */
  it('the optimistic value does not overwrite new data that landed after cancel', async () => {
    const qc = seed();
    const before = qc.getQueryData<PerpPositionsResult>(POSITIONS)!;
    const fresh = {
      ...before,
      positions: before.positions.map((p) => ({
        ...p,
        planTpsl: [
          { leg: 'stopLoss', triggerPrice: '58500', planOrderId: 'plan-1' },
        ],
      })),
    } as PerpPositionsResult;

    const pending = patchPlanOrderCache(qc, {
      planOrderId: 'plan-1',
      triggerPrice: '58000',
    });
    // The request coming back from the server (updatedAt given explicitly: two
    // writes in the same millisecond tie, and this check would degrade into
    // always green)
    qc.setQueryData(POSITIONS, fresh, { updatedAt: Date.now() + 1000 });
    await pending;

    expect(posOf(qc).planTpsl?.[0]?.triggerPrice).toBe('58500');
  });

  it('without new data landing the optimistic value is written as usual (the previous case did not pass by writing nothing at all)', async () => {
    const qc = seed();
    await patchPlanOrderCache(qc, {
      planOrderId: 'plan-1',
      triggerPrice: '58000',
    });
    expect(posOf(qc).planTpsl?.[0]?.triggerPrice).toBe('58000');
    expect(triggersOf(qc, 'perp').exchangeSide[0]?.triggerPrice).toBe('58000');
  });
});
