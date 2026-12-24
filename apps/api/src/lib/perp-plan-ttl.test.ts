import { describe, expect, test } from 'bun:test';
import type { Order } from '@hoko/schemas';
import {
  type ExpiredPlan,
  expirePlanOrder,
  matchesPlanChild,
  type PlanChild,
  type PlanTtlOps,
  pickIntentChild,
} from './perp-plan-ttl';

const T0 = 1_700_000_000_000;

function plan(over: Partial<ExpiredPlan> = {}): ExpiredPlan {
  return {
    id: 'ledger-1',
    userId: 'u',
    exchangeAccountId: 'a',
    exchange: 'bitget',
    simulated: true,
    symbol: 'BTC-USDT-PERP',
    planOrderId: 'plan-1',
    status: 'placed',
    ttlMinutes: 15,
    createdAt: new Date(T0),
    intent: {
      symbol: 'BTC-USDT-PERP',
      side: 'buy',
      quantity: '0.01',
      triggerPrice: '90000',
      triggerSource: 'last',
      execution: 'limit',
      price: '90090',
      reduceOnly: false,
      marginMode: 'cross',
    },
    ...over,
  };
}
const market = (p: ExpiredPlan): ExpiredPlan => ({
  ...p,
  intent: p.intent && { ...p.intent, execution: 'market' },
});

function order(over: Partial<Order> = {}): Order {
  return {
    ref: { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    orderId: 'child-1',
    clientOrderId: '123',
    side: 'buy',
    type: 'limit',
    price: '90090.0',
    quantity: '0.01',
    filledQuantity: '0',
    status: 'open',
    reduceOnly: false,
    createdTs: T0 + 60_000,
    updatedTs: T0 + 60_000,
    ...over,
  };
}

function ops(over: {
  cancelPlan?: string;
  child?: PlanChild;
  cancelChild?: string;
  filled?: string;
}) {
  const calls: string[] = [];
  const o: PlanTtlOps = {
    async cancelPlan() {
      calls.push('cancelPlan');
      return over.cancelPlan
        ? { ok: false, error: over.cancelPlan }
        : { ok: true };
    },
    async locateChild() {
      calls.push('locateChild');
      return over.child ?? { state: 'unknown' };
    },
    async cancelChild(_p, id) {
      calls.push(`cancelChild:${id}`);
      return over.cancelChild
        ? { ok: false, error: over.cancelChild }
        : { ok: true, ...(over.filled ? { filled: over.filled } : {}) };
    },
    async settle() {
      calls.push('settle');
    },
    async notify(_p, filled) {
      calls.push(`notify:${filled ?? ''}`);
    },
  };
  return { o, calls };
}

describe('expirePlanOrder', () => {
  test('untriggered: the plan order is canceled and the user told', async () => {
    const { o, calls } = ops({});
    expect(await expirePlanOrder(plan(), o)).toBe('canceled');
    expect(calls).toEqual(['cancelPlan', 'settle', 'notify:']);
  });

  test('the exchange refuses the cancel: not settled, so it is tried again', async () => {
    const { o, calls } = ops({ cancelPlan: 'exchange_unavailable' });
    expect(await expirePlanOrder(plan(), o)).toBe('failed');
    expect(calls).toEqual(['cancelPlan']);
  });

  test('gone, market execution: it filled or was canceled, silent', async () => {
    const { o, calls } = ops({ cancelPlan: 'order_gone' });
    expect(await expirePlanOrder(market(plan()), o)).toBe('done');
    expect(calls).toEqual(['cancelPlan', 'settle']);
  });

  test('gone, limit execution: the limit order it left resting is canceled', async () => {
    const { o, calls } = ops({
      cancelPlan: 'order_gone',
      child: { state: 'resting', orderId: 'c9' },
      filled: '0.004',
    });
    expect(await expirePlanOrder(plan(), o)).toBe('canceled');
    expect(calls).toEqual([
      'cancelPlan',
      'locateChild',
      'cancelChild:c9',
      'settle',
      'notify:0.004',
    ]);
  });

  test('claimed as triggered already: straight to the child', async () => {
    const { o, calls } = ops({ child: { state: 'done' } });
    expect(await expirePlanOrder(plan({ status: 'triggered' }), o)).toBe(
      'done',
    );
    expect(calls).toEqual(['locateChild', 'settle']);
  });

  test('child unidentified: neither canceled nor settled', async () => {
    const { o, calls } = ops({ cancelPlan: 'order_gone' });
    expect(await expirePlanOrder(plan(), o)).toBe('unknown');
    expect(calls).toEqual(['cancelPlan', 'locateChild']);
  });

  test('the child filled as we canceled: no "canceled unfilled" notice', async () => {
    const { o, calls } = ops({
      cancelPlan: 'order_gone',
      child: { state: 'resting', orderId: 'c9' },
      cancelChild: 'order_gone',
    });
    expect(await expirePlanOrder(plan(), o)).toBe('done');
    expect(calls).not.toContain('notify:');
  });
});

describe('finding the child without a link (Bitget)', () => {
  test('every known field has to match', () => {
    expect(matchesPlanChild(plan(), order())).toBe(true);
    for (const over of [
      { side: 'sell' },
      { price: '90091' },
      { quantity: '0.02' },
      { type: 'market' },
      { reduceOnly: true },
      { createdTs: T0 - 1 },
      {
        ref: {
          exchange: 'bitget',
          marketType: 'perp',
          symbol: 'ETH-USDT-PERP',
        },
      },
    ] as Partial<Order>[]) {
      expect(matchesPlanChild(plan(), order(over))).toBe(false);
    }
  });

  test('one candidate for one plan is it', () => {
    expect(
      pickIntentChild({ open: [order()], finished: [], siblings: 1 }),
    ).toEqual({ state: 'resting', orderId: 'child-1' });
  });

  test("its own child is finished: a lookalike still resting is the user's own order", () => {
    expect(
      pickIntentChild({
        open: [order({ orderId: 'users-own' })],
        finished: [order({ status: 'filled' })],
        siblings: 1,
      }),
    ).toEqual({ state: 'done' });
  });

  test('more candidates than plans: never guess', () => {
    expect(
      pickIntentChild({
        open: [order(), order({ orderId: 'users-own' })],
        finished: [],
        siblings: 1,
      }),
    ).toEqual({ state: 'unknown' });
  });

  test('two identical plans, two children: the oldest first', () => {
    expect(
      pickIntentChild({
        open: [
          order({ orderId: 'b', createdTs: T0 + 9 }),
          order({ orderId: 'a', createdTs: T0 + 3 }),
        ],
        finished: [],
        siblings: 2,
      }),
    ).toEqual({ state: 'resting', orderId: 'a' });
  });

  test('nothing listed yet: unknown, not done', () => {
    expect(pickIntentChild({ open: [], finished: [], siblings: 1 })).toEqual({
      state: 'unknown',
    });
  });
});
