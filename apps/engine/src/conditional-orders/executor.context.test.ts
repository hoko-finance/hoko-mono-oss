import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  contextAfter,
  expectedContext,
  stubIdentityLookup,
  stubMethod,
} from '../test-support/account-context';
import { ConditionalExecutor } from './executor';

/**
 * #418: executor entry points other than executeClose / executeEntry (ttlScan
 * cancels, source order self-check, plan order trigger probe) also run inside
 * the account's reporting context. Exchange calls are stubbed: this verifies
 * "the entry point is wrapped, and two concurrent accounts don't cross-talk",
 * not the cancel itself.
 */
const A = { id: 'acct-a', userId: 'user-a' } as any;
const B = { id: 'acct-b', userId: 'user-b' } as any;

let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [stubIdentityLookup()];
});
afterEach(() => {
  for (const fn of restore.reverse()) fn();
});

describe('account context for the other ConditionalExecutor entry points', () => {
  test.each([
    [
      'cancelLocalOrder',
      (ex: any, acct: any) => ex.cancelLocalOrder(acct, {}, 'expired'),
    ],
    [
      'cancelLocalOrderByClientId',
      (ex: any, acct: any) =>
        ex.cancelLocalOrderByClientId(acct, {}, 'expired'),
    ],
    ['probeSourceFill', (ex: any, acct: any) => ex.probeSourceFill(acct, {})],
    [
      'probePlanTrigger',
      (ex: any, acct: any) =>
        ex.probePlanTrigger(acct, {
          planRequestId: 'r',
          planOrderId: 'p',
          symbol: 'BTC-USDT-SWAP',
        }),
    ],
  ])(
    '%s: two concurrent accounts each read their own account_id and DID',
    async (name, call) => {
      const ex = new ConditionalExecutor();
      // A starts first and finishes last: the two units interleave across async
      // boundaries
      restore.push(
        stubMethod(ex, `${name}In`, (acct: any) =>
          contextAfter(acct.id === 'acct-a' ? 15 : 0),
        ),
      );
      const seen = await Promise.all([call(ex, A), call(ex, B)]);
      expect(seen).toEqual([
        expectedContext('acct-a'),
        expectedContext('acct-b'),
      ]);
    },
  );
});
