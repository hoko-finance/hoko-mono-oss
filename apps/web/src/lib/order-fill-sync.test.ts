import { describe, expect, test } from 'bun:test';
import {
  FILL_SYNC_HIDE_MS,
  fillSyncHidden,
  ordersFilledAwaitingSync,
  plansTriggeredAwaitingSync,
} from './order-fill-sync';

const oid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const cid = (n: number) => `00000000-0000-4000-8000-00000000010${n}`;

type Order = Parameters<typeof ordersFilledAwaitingSync>[0][number];
const order = (n: number, extra: Partial<Order> = {}): Order =>
  ({
    localOrderId: oid(n),
    status: 'open',
    filledQuantity: '0',
    ...extra,
  }) as Order;

describe('ordersFilledAwaitingSync', () => {
  test('a platform leg of the order on duty on a position = filled, list not caught up', () => {
    const orders = [
      order(1, {
        perpTpsl: [
          {
            leg: 'takeProfit',
            triggerPrice: '41.45',
            carrier: 'platform',
            conditionalId: cid(1),
          },
        ],
      } as Partial<Order>),
      // Another resting order whose legs still await its fill
      order(2, {
        perpTpsl: [
          {
            leg: 'stopLoss',
            triggerPrice: '42.34',
            carrier: 'platform',
            conditionalId: cid(2),
          },
        ],
      } as Partial<Order>),
    ];
    const hidden = ordersFilledAwaitingSync(orders, [
      { platformTpsl: [{ conditionalId: cid(1) }] },
    ]);
    expect([...hidden]).toEqual([oid(1)]);
  });

  test('a native leg on a position attributed to the order = filled', () => {
    const hidden = ordersFilledAwaitingSync(
      [order(1), order(2)],
      [{ tpsl: [{ sourceOrderId: oid(2) }, {}] }],
    );
    expect([...hidden]).toEqual([oid(2)]);
  });

  test('no trace on the positions = nothing hidden (no guessing from the size)', () => {
    expect(
      ordersFilledAwaitingSync(
        [order(1)],
        [{ tpsl: [{}], platformTpsl: [{ conditionalId: cid(9) }] }],
      ).size,
    ).toBe(0);
    expect(ordersFilledAwaitingSync([order(1)], []).size).toBe(0);
  });

  test('once the row reads partly filled the list has caught up: its own lines stand', () => {
    const legs = {
      perpTpsl: [
        {
          leg: 'takeProfit',
          triggerPrice: '41.45',
          carrier: 'platform',
          conditionalId: cid(1),
        },
      ],
    } as Partial<Order>;
    const positions = [{ platformTpsl: [{ conditionalId: cid(1) }] }];
    expect(
      ordersFilledAwaitingSync(
        [order(1, { ...legs, filledQuantity: '10' })],
        positions,
      ).size,
    ).toBe(0);
    expect(
      ordersFilledAwaitingSync(
        [order(1, { ...legs, status: 'partiallyFilled' })],
        positions,
      ).size,
    ).toBe(0);
  });
});

describe('plansTriggeredAwaitingSync', () => {
  const plan = (id: string, conditionalIds: (string | undefined)[] = []) => ({
    planOrderId: id,
    ...(conditionalIds.length > 0
      ? {
          tpsl: {
            attached: conditionalIds.map((conditionalId) =>
              conditionalId === undefined ? {} : { conditionalId },
            ),
          },
        }
      : {}),
  });

  test('a platform leg of the plan on duty on a position = triggered, list not caught up', () => {
    const plans = [plan('bg-1', [cid(1), cid(2)]), plan('bg-2', [cid(3)])];
    const positions = [{ platformTpsl: [{ conditionalId: cid(2) }] }];
    expect([...plansTriggeredAwaitingSync(plans, positions)]).toEqual(['bg-1']);
  });

  test('no trace: native legs (no conditionalId), no TP/SL, or legs still awaiting = nothing hidden', () => {
    const plans = [
      plan('okx-1', [undefined]),
      plan('bg-3'),
      plan('bg-4', [cid(4)]),
    ];
    expect(plansTriggeredAwaitingSync(plans, [{}]).size).toBe(0);
    expect(
      plansTriggeredAwaitingSync(plans, [
        { platformTpsl: [{ conditionalId: cid(9) }] },
      ]).size,
    ).toBe(0);
  });
});

describe('fillSyncHidden', () => {
  test('hidden from first sight for FILL_SYNC_HIDE_MS, then back', () => {
    const seen = new Map<string, number>();
    const ids = new Set([oid(1)]);
    const a = fillSyncHidden(ids, seen, 1_000);
    expect([...a.hidden]).toEqual([oid(1)]);
    expect(a.nextExpiry).toBe(1_000 + FILL_SYNC_HIDE_MS);
    // Later sightings keep the first stamp
    const b = fillSyncHidden(ids, seen, 1_000 + FILL_SYNC_HIDE_MS - 1);
    expect([...b.hidden]).toEqual([oid(1)]);
    const c = fillSyncHidden(ids, seen, 1_000 + FILL_SYNC_HIDE_MS);
    expect(c.hidden.size).toBe(0);
    expect(c.nextExpiry).toBeUndefined();
  });

  test('an id that stops being a candidate is forgotten: next time starts afresh', () => {
    const seen = new Map<string, number>();
    fillSyncHidden(new Set([oid(1)]), seen, 0);
    fillSyncHidden(new Set(), seen, 5_000);
    expect(seen.size).toBe(0);
    const again = fillSyncHidden(
      new Set([oid(1)]),
      seen,
      FILL_SYNC_HIDE_MS + 10,
    );
    expect([...again.hidden]).toEqual([oid(1)]);
  });

  test('next expiry is the earliest of several', () => {
    const seen = new Map<string, number>([[oid(1), 0]]);
    const r = fillSyncHidden(new Set([oid(1), oid(2)]), seen, 3_000);
    expect(r.hidden.size).toBe(2);
    expect(r.nextExpiry).toBe(FILL_SYNC_HIDE_MS);
  });
});
