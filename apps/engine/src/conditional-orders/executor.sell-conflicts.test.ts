import { afterEach, describe, expect, test } from 'bun:test';
import { OrderGoneError } from '@hoko/exchange-adapters';
import { db } from '../lib/db';
import { stubMethod } from '../test-support/account-context';
import { ConditionalExecutor, type OrderRow } from './executor';

/**
 * #1478: the option close's conflict clearing (cancelSellConflicts) used to
 * cancel a conflicting sell and then blindly write the local row as
 * `canceled`, so a sell that partially filled before the cancel was recorded
 * as 0 filled — closed qty underestimated (`closedSoFarForLegs` sums
 * `filled_quantity`) and the fill never reported. Orders with a local row now
 * go through cancelLocalOrder (read back → write the real outcome), the same
 * as the perp path's sibling cancels; foreign orders (no local row) keep the
 * plain cancel with nothing written.
 *
 * The exchange is stubbed (the close client for the open list / foreign
 * cancels, cancelClientFor for cancelLocalOrder's client), DB reads/writes
 * are stubbed; no DB, no exchange calls.
 */

const SYMBOL = 'BTC-USD-261225-200000-C';
const ref = { exchange: 'okx', marketType: 'option', symbol: SYMBOL } as never;
const account = { id: 'acct-1', exchange: 'okx' } as never;
const leg = {
  id: 'leg-1',
  userId: 'user-1',
  exchangeAccountId: 'acct-1',
  symbol: SYMBOL,
} as never;

const localRow = {
  id: 'local-1',
  exchange: 'okx',
  marketType: 'option',
  symbol: SYMBOL,
  side: 'sell',
  exchangeOrderId: 'ex-1',
  clientOrderId: 'cl-1',
  quantity: '1',
  filledQuantity: '0',
  avgFillPrice: null,
  status: 'open',
} as unknown as OrderRow;

const openSell = (orderId: string, clientOrderId?: string) => ({
  ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
  side: 'sell',
  orderId,
  ...(clientOrderId ? { clientOrderId } : {}),
  quantity: '1',
  filledQuantity: '0',
});

const gone = () => new OrderGoneError('okx', 'okx order not found: ex-1');

let restore: (() => void)[] = [];
afterEach(() => {
  for (const fn of restore.reverse()) fn();
  restore = [];
});

function setup(opts: {
  open: ReturnType<typeof openSell>[];
  /** Local row lookup result (by order id / clientOrderId) */
  local: OrderRow | null | 'throw';
  cancel: () => Promise<unknown>;
  getOrder?: () => Promise<unknown>;
}) {
  const ex = new ConditionalExecutor();
  const seen = {
    closeClientCancels: [] as unknown[],
    settleCancels: [] as unknown[],
    getOrder: 0,
    writes: [] as unknown[],
    settleClosed: 0,
  };
  // The client placeClose holds: open list + foreign cancels; must not be
  // closed by the clearing (placeClose still needs it)
  const closeClient = {
    getOpenOrders: async () => opts.open,
    cancelOrder: (_ref: unknown, id: unknown) => {
      seen.closeClientCancels.push(id);
      return opts.cancel();
    },
    close: async () => {
      throw new Error('close client must not be closed by the clearing');
    },
  };
  // cancelLocalOrder's own client
  const settleClient = {
    cancelOrder: (_ref: unknown, id: unknown) => {
      seen.settleCancels.push(id);
      return opts.cancel();
    },
    getOrder: () => {
      seen.getOrder += 1;
      return (opts.getOrder ?? (() => Promise.reject(new Error('n/a'))))();
    },
    close: async () => {
      seen.settleClosed += 1;
    },
  };
  restore.push(stubMethod(ex, 'cancelClientFor', () => settleClient));
  restore.push(
    stubMethod(db.query.orders, 'findFirst', async () => {
      if (opts.local === 'throw') throw new Error('db down');
      return opts.local ?? undefined;
    }),
  );
  restore.push(
    stubMethod(db, 'update', () => ({
      set: (v: unknown) => ({
        where: () => {
          seen.writes.push(v);
          return Promise.resolve();
        },
      }),
    })),
  );
  // The fill notification cancelLocalOrder fires runs in the background and
  // never throws; keep it from inserting into the dev DB
  restore.push(
    stubMethod(db, 'insert', () => {
      throw new Error('no inserts in this test');
    }),
  );
  const run = (held?: () => boolean) =>
    (
      ex as unknown as {
        cancelSellConflicts: (
          c: unknown,
          r: unknown,
          row: unknown,
          a: unknown,
          held?: () => boolean,
        ) => Promise<number>;
      }
    ).cancelSellConflicts(closeClient, ref, leg, account, held);
  return { run, seen };
}

describe('cancelSellConflicts: local conflict rows record the real outcome (#1478)', () => {
  test('partially filled at cancel → local row written canceled with the filled qty read back', async () => {
    const { run, seen } = setup({
      open: [openSell('ex-1', 'cl-1')],
      local: localRow,
      cancel: () => Promise.resolve(),
      getOrder: () =>
        Promise.resolve({
          orderId: 'ex-1',
          status: 'canceled',
          filledQuantity: '0.4',
          avgFillPrice: '0.012',
        }),
    });
    expect(await run()).toBe(1);
    expect(seen.settleCancels).toEqual([{ orderId: 'ex-1' }]);
    expect(seen.closeClientCancels).toEqual([]);
    expect(seen.writes).toEqual([
      expect.objectContaining({
        status: 'canceled',
        filledQuantity: '0.4',
        avgFillPrice: '0.012',
      }),
    ]);
    expect(seen.settleClosed).toBe(1);
  });

  test('no fill at cancel → canceled with 0 filled (unchanged outcome)', async () => {
    const { run, seen } = setup({
      open: [openSell('ex-1')],
      local: localRow,
      cancel: () => Promise.resolve(),
      getOrder: () =>
        Promise.resolve({
          orderId: 'ex-1',
          status: 'canceled',
          filledQuantity: '0',
        }),
    });
    expect(await run()).toBe(1);
    expect(seen.writes).toEqual([
      expect.objectContaining({ status: 'canceled', filledQuantity: '0' }),
    ]);
  });

  test('cancel hits OrderGone and it had fully filled → row written filled (gone is read back, not assumed), not counted as cancelled', async () => {
    const { run, seen } = setup({
      open: [openSell('ex-1')],
      local: localRow,
      cancel: () => Promise.reject(gone()),
      getOrder: () =>
        Promise.resolve({
          orderId: 'ex-1',
          status: 'filled',
          filledQuantity: '1',
          avgFillPrice: '0.012',
        }),
    });
    expect(await run()).toBe(0);
    expect(seen.writes).toEqual([
      expect.objectContaining({ status: 'filled', filledQuantity: '1' }),
    ]);
  });

  test('cancel ok but read-back keeps failing → nothing written (row stays in flight for reconciliation), still counts as no longer resting', async () => {
    const { run, seen } = setup({
      open: [openSell('ex-1')],
      local: localRow,
      cancel: () => Promise.resolve(),
      getOrder: () => Promise.reject(new Error('50004 timeout')),
    });
    expect(await run()).toBe(1);
    expect(seen.getOrder).toBe(3);
    expect(seen.writes).toEqual([]);
  });

  test('local row without an order id (write-back failed, audit E2) → cancelled by clientOrderId and the order id backfilled', async () => {
    const { run, seen } = setup({
      open: [openSell('ex-1', 'cl-1')],
      local: { ...localRow, exchangeOrderId: null } as OrderRow,
      cancel: () => Promise.resolve(),
      getOrder: () =>
        Promise.resolve({
          orderId: 'ex-1',
          status: 'canceled',
          filledQuantity: '0.4',
        }),
    });
    expect(await run()).toBe(1);
    expect(seen.settleCancels).toEqual([{ clientOrderId: 'cl-1' }]);
    expect(seen.writes).toEqual([
      expect.objectContaining({
        status: 'canceled',
        filledQuantity: '0.4',
        exchangeOrderId: 'ex-1',
      }),
    ]);
  });
});

describe('cancelSellConflicts: stops once the close lock is lost (#1571)', () => {
  test('lock lost after the first cancel → the second order is left alone', async () => {
    let held = true;
    const { run, seen } = setup({
      open: [openSell('ex-1'), openSell('ex-2')],
      local: null,
      cancel: () => {
        // A renewal finds the lock gone while this cancel is in flight
        held = false;
        return Promise.resolve();
      },
    });
    expect(await run(() => held)).toBe(1);
    expect(seen.closeClientCancels).toEqual([{ orderId: 'ex-1' }]);
  });
});

describe('cancelSellConflicts: foreign / undecidable orders keep the plain cancel (#1478)', () => {
  test('foreign order (no local row) → cancelled on the held client, nothing written', async () => {
    const { run, seen } = setup({
      open: [openSell('ex-9')],
      local: null,
      cancel: () => Promise.resolve(),
    });
    expect(await run()).toBe(1);
    expect(seen.closeClientCancels).toEqual([{ orderId: 'ex-9' }]);
    expect(seen.settleCancels).toEqual([]);
    expect(seen.writes).toEqual([]);
  });

  test('foreign order gone → not counted, nothing written', async () => {
    const { run, seen } = setup({
      open: [openSell('ex-9')],
      local: null,
      cancel: () => Promise.reject(gone()),
    });
    expect(await run()).toBe(0);
    expect(seen.writes).toEqual([]);
  });

  test('local lookup fails → still cancelled (exit first), but nothing guessed into the DB', async () => {
    const { run, seen } = setup({
      open: [openSell('ex-1')],
      local: 'throw',
      cancel: () => Promise.resolve(),
    });
    expect(await run()).toBe(1);
    expect(seen.closeClientCancels).toEqual([{ orderId: 'ex-1' }]);
    expect(seen.writes).toEqual([]);
  });

  test('buy orders and other contracts are not conflicts', async () => {
    const { run, seen } = setup({
      open: [
        { ...openSell('ex-2'), side: 'buy' },
        {
          ...openSell('ex-3'),
          ref: { exchange: 'okx', marketType: 'option', symbol: 'OTHER' },
        },
      ],
      local: null,
      cancel: () => Promise.resolve(),
    });
    expect(await run()).toBe(0);
    expect(seen.closeClientCancels).toEqual([]);
  });
});
