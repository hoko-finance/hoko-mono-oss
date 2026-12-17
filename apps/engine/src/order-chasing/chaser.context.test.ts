import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  contextAfter,
  expectedContext,
  stubIdentityLookup,
  stubMethod,
} from '../test-support/account-context';
import { OrderChaser } from './chaser';

/**
 * #418: the per-order chase tick — both exchange calls, the order check
 * (refreshOrder) and the price amend (amend), run inside that order's account
 * reporting context. Two orders' ticks interleave, each reading its own.
 */
let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [stubIdentityLookup()];
});
afterEach(() => {
  for (const fn of restore.reverse()) fn();
});

const chaseFor = (accountId: string) => ({
  order: { id: `order-${accountId}`, side: 'buy' },
  account: { id: accountId, userId: accountId.replace('acct-', 'user-') },
  unsub: () => {},
  initialPrice: 1,
  currentPrice: 1,
  lastAmendAt: 0,
  // 0 = the order-check period is due immediately: check first, then amend,
  // within the same tick
  lastCheckAt: 0,
  busy: false,
  capReached: false,
});

describe('OrderChaser per-order tick account context', () => {
  test('order query and reprice both carry the account of that order; two concurrent orders never leak', async () => {
    const chaser = new OrderChaser(
      {} as any,
      {
        name: 'test',
        marketType: 'perp',
        where: [],
        decide: () => ({ kind: 'amend', target: 2 }),
      } as any,
    );
    const chases = ['acct-a', 'acct-b'].map(chaseFor);
    for (const c of chases) (chaser as any).chases.set(c.order.id, c);
    const refreshed: Record<string, unknown> = {};
    const amended: Record<string, unknown> = {};
    const lag = (c: any) => (c.account.id === 'acct-a' ? 15 : 0);
    restore.push(
      stubMethod(chaser, 'refreshOrder', async (c: any) => {
        refreshed[c.account.id] = await contextAfter(lag(c));
      }),
      stubMethod(chaser, 'amend', async (c: any) => {
        amended[c.account.id] = await contextAfter(lag(c));
      }),
    );
    await Promise.all(
      chases.map((c) => (chaser as any).onTick(c, {}, { bid: '1', ask: '2' })),
    );
    const want = {
      'acct-a': expectedContext('acct-a'),
      'acct-b': expectedContext('acct-b'),
    };
    expect(refreshed).toEqual(want);
    expect(amended).toEqual(want);
  });
});
