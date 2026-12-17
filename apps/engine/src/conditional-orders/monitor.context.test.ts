import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { db } from '../lib/db';
import { currentEngineTelemetryContext } from '../lib/telemetry-context';
import {
  contextAfter,
  expectedContext,
  stubIdentityLookup,
  stubMethod,
} from '../test-support/account-context';
import { ConditionalOrderMonitor } from './monitor';

/**
 * #418: the conditional-order monitor's three per-account units of work —
 * poll's per-row processing, execution (kicked off by market-data pushes,
 * with no poll context), and ttlScan's per-order cancel — all carry the row
 * account's reporting context. DB lookups are shadowed with instance
 * properties over the db.query.* methods (restored after use); no DB.
 */
const A = { id: 'acct-a', userId: 'user-a', status: 'active' } as any;
const B = { id: 'acct-b', userId: 'user-b', status: 'active' } as any;

let restore: (() => void)[] = [];
beforeEach(() => {
  restore = [stubIdentityLookup()];
});
afterEach(() => {
  for (const fn of restore.reverse()) fn();
});

const newMonitor = (executor: object = {}) =>
  new ConditionalOrderMonitor({} as any, executor as any);

describe('ConditionalOrderMonitor account context', () => {
  test('poll: each row is processed in the account context of that row, restored after the row', async () => {
    const rows = [
      {
        id: 'row-1',
        userId: 'user-a',
        exchangeAccountId: 'acct-a',
        status: 'pending',
      },
      {
        id: 'row-2',
        userId: 'user-b',
        exchangeAccountId: 'acct-b',
        status: 'pending',
      },
    ].map((r) => ({ ...r, expiresAt: null, state: {}, revision: 1 }));
    restore.push(
      stubMethod(db.query.conditionalOrders, 'findMany', async () => rows),
      stubMethod(db.query.exchangeAccounts, 'findMany', async () => [A, B]),
    );
    const m = newMonitor();
    const seen: Record<string, unknown> = {};
    restore.push(
      stubMethod(m, 'checkActivation', async (t: any) => {
        seen[t.row.id] = await contextAfter(1);
      }),
    );
    await (m as any).poll();
    expect(seen).toEqual({
      'row-1': expectedContext('acct-a'),
      'row-2': expectedContext('acct-b'),
    });
    expect(currentEngineTelemetryContext()).toBeUndefined();
  });

  test('execute: concurrent executions started by WS pushes each carry their own account', async () => {
    const m = newMonitor();
    restore.push(
      stubMethod(m, 'executeMeasured', (_t: any, acct: any) =>
        contextAfter(acct.id === 'acct-a' ? 15 : 0),
      ),
    );
    const seen = await Promise.all([
      (m as any).execute({}, A),
      (m as any).execute({}, B),
    ]);
    expect(seen).toEqual([
      expectedContext('acct-a'),
      expectedContext('acct-b'),
    ]);
  });

  test('ttlScan: the cancel and the post-cancel notification both run in the account context of that order', async () => {
    const expired = [
      {
        id: 'o-1',
        userId: 'user-a',
        exchangeAccountId: 'acct-a',
        exchangeOrderId: 'x1',
      },
      {
        id: 'o-2',
        userId: 'user-b',
        exchangeAccountId: 'acct-b',
        exchangeOrderId: 'x2',
      },
    ];
    let ordersCall = 0;
    const accounts = [A, B];
    restore.push(
      // First call: expired orders with an order id; second: orphans without
      // one (none here)
      stubMethod(db.query.orders, 'findMany', async () =>
        ordersCall++ === 0 ? expired : [],
      ),
      // ttlScan batch-fetches accounts by this round's deduped ids (review
      // item 2), no longer findFirst per row
      stubMethod(db.query.exchangeAccounts, 'findMany', async () => accounts),
    );
    const cancels: Record<string, unknown> = {};
    const notices: Record<string, unknown> = {};
    const m = newMonitor({
      cancelLocalOrder: async (_acct: any, row: any) => {
        cancels[row.id] = await contextAfter(1);
        return 'gone';
      },
    });
    restore.push(
      stubMethod(
        (m as any).ttlSweeper,
        'notifyTtlExpired',
        async (row: any) => {
          notices[row.id] = currentEngineTelemetryContext();
        },
      ),
    );
    await (m as any).ttlSweeper.ttlScan();
    const want = {
      'o-1': expectedContext('acct-a'),
      'o-2': expectedContext('acct-b'),
    };
    expect(cancels).toEqual(want);
    expect(notices).toEqual(want);
  });

  test('ownership mismatch (#683): poll neither executes nor closes out, ttlScan does not cancel', async () => {
    // row belongs to user-b but points to user-a's account
    const rows = [
      {
        id: 'row-x',
        userId: 'user-b',
        exchangeAccountId: 'acct-a',
        status: 'pending',
        expiresAt: null,
        state: {},
        revision: 1,
      },
    ];
    const expired = [
      {
        id: 'o-x',
        userId: 'user-b',
        exchangeAccountId: 'acct-a',
        exchangeOrderId: 'x9',
      },
    ];
    let ordersCall = 0;
    restore.push(
      stubMethod(db.query.conditionalOrders, 'findMany', async () => rows),
      stubMethod(db.query.exchangeAccounts, 'findMany', async () => [A]),
      stubMethod(db.query.orders, 'findMany', async () =>
        ordersCall++ === 0 ? expired : [],
      ),
    );
    const touched: string[] = [];
    const m = newMonitor({
      cancelLocalOrder: async (_acct: any, row: any) => {
        touched.push(`cancel:${row.id}`);
        return 'gone';
      },
    });
    restore.push(
      stubMethod(m, 'checkActivation', async (t: any) => {
        touched.push(`activate:${t.row.id}`);
      }),
      stubMethod(m, 'finalize', async (id: string) => {
        touched.push(`finalize:${id}`);
      }),
    );
    await (m as any).poll();
    await (m as any).ttlSweeper.ttlScan();
    expect(touched).toEqual([]);
  });
});
