import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { db } from '../lib/db';
import {
  stubIdentityLookup,
  stubMethod,
} from '../test-support/account-context';
import { ConditionalOrderMonitor } from './monitor';

/**
 * Account deletion (#2333) relies on engine needing no change: the api
 * cancels waiting conditional orders itself, and anything that still reaches
 * the monitor — a row written by a request in flight before the deletion
 * committed, or a scan that read the rows just before — points at an
 * unbound account. Pinned: such a row only ever ends as canceled
 * (`account_inactive`), never activated or executed. DB lookups are stubbed
 * (same harness as monitor.context.test.ts); no DB.
 */
const UNBOUND = {
  id: 'acct-del',
  userId: 'user-del',
  status: 'unbound',
} as any;

let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [stubIdentityLookup()];
});
afterEach(() => {
  for (const fn of restore.reverse()) fn();
});

describe('conditional orders of a deleted account (#2333)', () => {
  test('pending and active rows on an unbound account are finalized as canceled, nothing else', async () => {
    const rows = ['pending', 'active'].map((status, i) => ({
      id: `row-${i}`,
      userId: 'user-del',
      exchangeAccountId: 'acct-del',
      status,
      expiresAt: null,
      state: {},
      revision: 3,
    }));
    restore.push(
      stubMethod(db.query.conditionalOrders, 'findMany', async () => rows),
      stubMethod(db.query.exchangeAccounts, 'findMany', async () => [UNBOUND]),
    );
    const m = new ConditionalOrderMonitor({} as any, {} as any);
    const touched: string[] = [];
    restore.push(
      stubMethod(m, 'checkActivation', async (t: any) => {
        touched.push(`activate:${t.row.id}`);
      }),
      stubMethod(m, 'execute', async () => {
        touched.push('execute');
      }),
      stubMethod(
        m,
        'finalize',
        async (id: string, status: string, reason: string) => {
          touched.push(`finalize:${id}:${status}:${reason}`);
        },
      ),
    );
    await (m as any).poll();
    expect(touched).toEqual([
      'finalize:row-0:canceled:account_inactive',
      'finalize:row-1:canceled:account_inactive',
    ]);
  });
});
