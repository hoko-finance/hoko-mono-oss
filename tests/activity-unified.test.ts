/**
 * **Real-DB integration regression** for the cross-product activity feed data
 * layer (`apps/api/src/lib/activity.ts`); the whole group skips when the DB
 * is unreachable.
 *
 * Why it must hit a real DB: nearly all of this layer's correctness lives in
 * SQL predicates — cursor pagination tie-breaks, the `source='hoko'`
 * ownership filter, in-flight reading only active accounts while history
 * spans all accounts, narrowing to options while the rollout isn't released.
 * None of these can be verified with a fake db: a fake db copies the
 * predicate I wrote and then tells me it matches what I thought.
 *
 * ── These two in particular ──────────────────────────────────────────────
 * 1. **Pagination without duplicates or gaps**: the sort key of
 *    `orders`/`fills` is `(ts DESC, id DESC)`, but the cursor's timestamp is
 *    only millisecond precision. The fixture deliberately has **two rows in
 *    the same millisecond** — under a single-column time order their
 *    relative position is unstable; drop the id half of the tie-break and
 *    rows get skipped or repeated, and that bug never shows on a sparse dev
 *    DB.
 * 2. **Fills from other clients must not leak into the panel's basis**:
 *    since the lot ledger landed, `fills` holds both `source='hoko'` and
 *    `source='external'` rows. Miss that filter and orders the user placed
 *    privately in the exchange app show up in fill history, and **it doesn't
 *    look like a bug**.
 *
 * ── Data hygiene ─────────────────────────────────────────────────────────
 * All fixtures use fixed `TEST_*` uuids and
 * `privy_did='test:activity-unified'`; beforeAll clears leftovers from the
 * previous run and afterAll clears again (reverse foreign-key order). Both
 * accounts' `perps_synced_at` / `options_synced_at` are written as "just now"
 * — otherwise the data layer judges the data stale and runs a background
 * sync, which would hit the exchange.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'activity-unified',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '统一活动流水的真库集成测试',
});

const USER = '00000000-0000-4000-8000-0000000000c1';
/** Active account (OKX): in-flight orders are read only from here */
const ACC_LIVE = '00000000-0000-4000-8000-0000000000c2';
/** Unbound account (Bitget): absent from in-flight, still present in history */
const ACC_GONE = '00000000-0000-4000-8000-0000000000c3';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * Fixture timestamps are always written as **ISO strings + an explicit
 * `::timestamptz` cast**.
 *
 * Not a style choice: bound parameters in a raw `sql` template get no column
 * type mapping, and passing a `Date` makes the driver throw
 * `ERR_INVALID_ARG_TYPE` outright. That is exactly the pitfall the code under
 * test hit and documented in `keyset.ts` — the tests can't dodge it either.
 *
 * `T_SAME` is two rows in the same millisecond, the target for the cursor
 * tie-break (see item 1 of the file header).
 */
const T_SAME = '2026-08-01T10:00:00.000Z';
const T_OLD = '2026-07-01T10:00:00.000Z';
const T_NEW = '2026-08-02T10:00:00.000Z';
/**
 * A row in the same millisecond as T_OLD but with a microsecond tail
 * (precision target for the merge sort key)
 */
const T_OLD_US = '2026-07-01T10:00:00.000500Z';
/**
 * Terminated "just now" (inside the 24h window) vs "long ago" (outside the
 * window)
 */
const T_RECENT = new Date(Date.now() - 60_000).toISOString();
const T_STALE = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();

type Activity = typeof import('../apps/api/src/lib/activity');
let lib: Activity;
type Summary = typeof import('../apps/api/src/lib/position-summary');
let summary: Summary;

async function cleanup(): Promise<void> {
  if (!db) return;
  // Reverse FK order: fills / position snapshots → orders/conditional/plan →
  // accounts → user
  await db.execute(sql`delete from hoko.fills where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.perp_positions where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.option_positions where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_orders where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  if (!db) return;
  await db.execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:activity-unified',
      termsVersion: '2026-08-10',
    }),
  );
  // synced_at set to "just now": otherwise the read endpoint judges it stale
  // and hits the exchange in the background
  for (const [acc, exch, status] of [
    [ACC_LIVE, 'okx', 'active'],
    [ACC_GONE, 'bitget', 'unbound'],
  ] as const) {
    await db.execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
         kms_key_id, perps_synced_at, options_synced_at)
      values (${acc}, ${USER}, ${exch}, ${status}, 'x', 'x', 'test',
              now(), now())
    `);
  }

  const order = async (
    n: number,
    acc: string,
    market: 'perp' | 'option',
    symbol: string,
    status: string,
    createdAt: string,
    over: {
      exchangeOrderId?: string | null;
      /**
       * Order-time snapshot frozen by 0033; omitted = a historical row from
       * before the column existed (NULL)
       */
      marginMode?: 'cross' | 'isolated';
      leverage?: number;
    } = {},
  ) => {
    const exId = over.exchangeOrderId === null ? null : `ex-${n}`;
    await db?.execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         exchange_order_id, client_order_id, side, type, quantity,
         filled_quantity, status, margin_mode, leverage, created_at, updated_at)
      values (${id(n)}, ${USER}, ${acc},
              ${acc === ACC_LIVE ? 'okx' : 'bitget'}, ${market}, ${symbol},
              ${exId}, ${`cli-act-${n}`}, 'buy', 'limit', '1', '0',
              ${sql.raw(`'${status}'::hoko.order_status`)},
              ${over.marginMode ?? null}, ${over.leverage ?? null},
              ${createdAt}::timestamptz, ${createdAt}::timestamptz)
    `);
  };

  // In flight: 2 perp orders on the active account (same millisecond!) + 1
  // option order. 101 has the 0033 order-time snapshot (isolated 5x), 102
  // doesn't — the two branches of the panel badge
  await order(101, ACC_LIVE, 'perp', 'BTC-USDT-PERP', 'open', T_SAME, {
    marginMode: 'isolated',
    leverage: 5,
  });
  await order(102, ACC_LIVE, 'perp', 'ETH-USDT-PERP', 'open', T_SAME);
  await order(103, ACC_LIVE, 'option', 'BTC-27MAR26-70000-C', 'open', T_NEW);
  // In flight but the account is unbound: can't be canceled/amended, must not
  // appear in the in-flight list
  await order(104, ACC_GONE, 'perp', 'SOL-USDT-PERP', 'open', T_NEW);
  // In-flight order with no exchange ack yet (placement in flight / process
  // interrupted): **must be returned**; each caller decides to show or hide it
  // by hasExchangeId (see the test case below)
  await order(107, ACC_LIVE, 'option', 'ETH-27MAR26-3000-C', 'open', T_OLD, {
    exchangeOrderId: null,
  });
  // Terminal: one per account; the history list must show both
  await order(105, ACC_LIVE, 'perp', 'BTC-USDT-PERP', 'filled', T_OLD);
  await order(106, ACC_GONE, 'option', 'ETH-27MAR26-4000-P', 'canceled', T_OLD);

  const fill = async (
    n: number,
    market: 'perp' | 'option',
    symbol: string,
    source: 'hoko' | 'external',
    ts: string,
    orderId: string | null,
  ) => {
    await db?.execute(sql`
      insert into hoko.fills
        (id, order_id, user_id, exchange_account_id, exchange, market_type,
         symbol, side, exchange_fill_id, price, quantity, fee, fee_currency,
         liquidity, source, ts)
      values (${id(n)}, ${orderId}, ${USER}, ${ACC_LIVE}, 'okx', ${market},
              ${symbol}, 'buy', ${`f-${n}`}, '100', '1', '0.1', 'USDT',
              'taker', ${source}, ${ts}::timestamptz)
    `);
  };
  await fill(201, 'perp', 'BTC-USDT-PERP', 'hoko', T_SAME, id(105));
  await fill(202, 'option', 'BTC-27MAR26-70000-C', 'hoko', T_SAME, id(103));
  // Fill from another client: no local order row; must never appear under
  // the default basis
  await fill(203, 'perp', 'SOL-USDT-PERP', 'external', T_NEW, null);

  // Conditional orders: option TP leg + perp entry trigger
  await db.execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, source_order_id, spec, created_at)
    values (${id(301)}, ${USER}, ${ACC_LIVE}, 'okx', 'option',
            'ETH-27MAR26-4000-P', 'tp', 'active', 'cond-act-1', ${id(106)},
            ${JSON.stringify({
              kind: 'tp',
              ratioPct: '100',
              trigger: { price: '1200', source: 'premium' },
            })}::jsonb, ${T_NEW}::timestamptz)
  `);
  await db.execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, spec, created_at)
    values (${id(302)}, ${USER}, ${ACC_LIVE}, 'okx', 'perp',
            'BTC-USDT-PERP', 'entry', 'active', 'cond-act-2',
            ${JSON.stringify({
              kind: 'entry',
              order: { quantity: '0.5' },
              trigger: { price: '90000', source: 'last' },
            })}::jsonb, ${T_NEW}::timestamptz)
  `);

  await db.execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, client_order_id, source_order_id, spec, created_at)
    values (${id(303)}, ${USER}, ${ACC_LIVE}, 'okx', 'option',
            'BTC-27MAR26-70000-C', 'sl', 'active', 'cond-act-3', ${id(103)},
            ${JSON.stringify({
              kind: 'sl',
              ratioPct: '100',
              trigger: { price: '800', source: 'premium' },
            })}::jsonb, ${T_NEW}::timestamptz)
  `);

  /**
   * **Terminated conditional orders** (rows the user placed that never got a
   * single order out).
   *
   * These rows used to be entirely absent from the UI: the managed list
   * filters out terminal states via `VISIBLE_STATUSES`, and order history
   * queries only `orders` — a plan order rejected by the exchange on trigger
   * left the user nothing to look at afterwards. The fixture covers three
   * checks:
   * 1. `updated_at` decides whether it lands in the "last 24h" section (for
   *    an order that failed three days after being placed, the user cares
   *    that it "just died", not that it was "placed three days ago");
   * 2. tp/sl canceled rows are **not archived** (routine wind-down after a
   *    close, several per trade, would drown the real terminated rows);
   *    entry canceled rows are archived (that's the one the user canceled);
   * 3. `created_at` carries **microseconds**: merged into the history stream
   *    it shares one millisecond cursor with orders, and unless the sort key
   *    truncates to ms, rows in the same millisecond are skipped whole (see
   *    the precision contract in keyset.ts and the comment on
   *    listTerminatedConditionalsPage).
   */
  const terminated = async (
    n: number,
    kind: 'entry' | 'tp',
    status: 'failed' | 'expired' | 'canceled',
    createdAt: string,
    updatedAt: string,
    error: string | null = null,
  ) => {
    const spec =
      kind === 'entry'
        ? {
            kind: 'entry',
            order: { quantity: '1' },
            trigger: { price: '0.05', source: 'premium' },
          }
        : { kind: 'tp', ratioPct: '100', trigger: { price: '0.2' } };
    await db?.execute(sql`
      insert into hoko.conditional_orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
         status, client_order_id, spec, error, created_at, updated_at)
      values (${id(n)}, ${USER}, ${ACC_LIVE}, 'okx', 'option',
              'BTC-27MAR26-70000-C', ${sql.raw(`'${kind}'::hoko.conditional_kind`)},
              ${sql.raw(`'${status}'::hoko.conditional_status`)},
              ${`cond-term-${n}`},
              ${JSON.stringify(spec)}::jsonb, ${error},
              ${createdAt}::timestamptz, ${updatedAt}::timestamptz)
    `);
  };
  // Just failed (within 24h): the plan-order tab keeps it, history too
  await terminated(
    304,
    'entry',
    'failed',
    T_NEW,
    T_RECENT,
    'contract_not_found',
  );
  // Expired three days ago: history only. created_at deliberately has
  // microseconds, same millisecond as the two T_OLD orders
  await terminated(305, 'entry', 'expired', T_OLD_US, T_STALE);
  // canceled on a TP leg: excluded from both
  await terminated(306, 'tp', 'canceled', T_OLD, T_STALE);
  // Plan order the user canceled: goes to history (same meaning as "已撤销的委托"
  // (canceled orders)); out of the window, so not in the panel
  await terminated(307, 'entry', 'canceled', T_OLD, T_STALE);

  /**
   * One row per protection-leg state (plus an option position): this column
   * landed with main's #56, and `/positions/summary` only now carries it out.
   */
  const position = (symbol: string, side: string) => ({
    ref: { exchange: 'okx', marketType: 'perp', symbol },
    side,
    quantity: '1',
    entryPrice: '100',
    markPrice: '100',
    unrealizedPnl: '0',
    unrealizedPnlUsd: '0',
    notionalUsd: '100',
    ts: 1,
  });
  const perpPos = async (n: number, symbol: string, tpsl: unknown[] | null) => {
    await db?.execute(sql`
      insert into hoko.perp_positions
        (id, user_id, exchange_account_id, exchange, symbol, side, margin_mode,
         data, tpsl, synced_at)
      values (${id(n)}, ${USER}, ${ACC_LIVE}, 'okx', ${symbol}, 'long', 'cross',
              ${JSON.stringify(position(symbol, 'long'))}::jsonb,
              ${tpsl === null ? null : JSON.stringify(tpsl)}::jsonb, now())`);
  };
  // Protection attached
  await perpPos(511, 'BTC-USDT-PERP', [
    {
      leg: 'stopLoss',
      orderId: 'algo-1',
      triggerPrice: '80000',
      source: 'last',
      execution: 'market',
    },
  ]);
  // Read, and genuinely no protection
  await perpPos(512, 'ETH-USDT-PERP', []);
  // Not read (exchange not integrated / read failed / snapshot predates this
  // column)
  await perpPos(513, 'SOL-USDT-PERP', null);
  await db.execute(sql`
    insert into hoko.option_positions
      (id, user_id, exchange_account_id, exchange, symbol, side, data, synced_at)
    values (${id(514)}, ${USER}, ${ACC_LIVE}, 'okx', 'BTC-27MAR26-70000-C',
            'long', ${JSON.stringify({
              ...position('BTC-27MAR26-70000-C', 'long'),
              ref: {
                exchange: 'okx',
                marketType: 'option',
                symbol: 'BTC-27MAR26-70000-C',
              },
            })}::jsonb, now())`);

  await db.execute(sql`
    insert into hoko.perp_plan_orders
      (id, user_id, exchange_account_id, exchange, symbol, plan_order_id,
       simulated, data, exchange_created_at)
    values (${id(401)}, ${USER}, ${ACC_LIVE}, 'okx', 'BTC-USDT-PERP',
            'plan-1', false,
            ${JSON.stringify({
              planOrderId: 'plan-1',
              exchange: 'okx',
              symbol: 'BTC-USDT-PERP',
              quantity: '0.2',
              triggerPrice: '95000',
              triggerSource: 'last',
              execution: 'market',
            })}::jsonb, ${T_NEW}::timestamptz)
  `);
}

if (DB_UP) {
  beforeAll(async () => {
    await cleanup();
    await seed();
    lib = await import('../apps/api/src/lib/activity');
    summary = await import('../apps/api/src/lib/position-summary');
  });
  afterAll(cleanup);
}

describe.if(DB_UP)('unified activity feed: open orders', () => {
  test('default category = perp ∪ option, and only rows from active accounts', async () => {
    const r = await lib.listActivityOpenOrders(USER, {});
    const symbols = r.orders.map((o) => o.ref.symbol).sort();
    expect(symbols).toEqual([
      'BTC-27MAR26-70000-C',
      'BTC-USDT-PERP',
      'ETH-27MAR26-3000-C',
      'ETH-USDT-PERP',
    ]);
    // In-flight orders on an unbound account can't be canceled/amended;
    // showing them only misleads
    expect(symbols).not.toContain('SOL-USDT-PERP');
  });

  test('filtering by category is just a predicate, not a separate code path', async () => {
    const perp = await lib.listActivityOpenOrders(USER, {
      marketType: 'perp',
    });
    const option = await lib.listActivityOpenOrders(USER, {
      marketType: 'option',
    });
    expect(perp.orders.every((o) => o.ref.marketType === 'perp')).toBe(true);
    expect(option.orders.map((o) => o.ref.symbol).sort()).toEqual([
      'BTC-27MAR26-70000-C',
      'ETH-27MAR26-3000-C',
    ]);
  });

  /**
   * 0033: the leverage/margin mode frozen on the order row must reach the
   * contract unchanged.
   *
   * Absent and "has a value" must stay distinguishable: the panel uses it to
   * decide between printing the order's own value and falling back to the
   * position snapshot (`orderLeverageBadge`). Backfilling a default 'cross'
   * on historical rows here would make the panel show an isolated order as
   * cross, and never fall back.
   */
  test('marginMode/leverage frozen at order time appear in the contract as is; absent means default', async () => {
    const r = await lib.listActivityOpenOrders(USER, { marketType: 'perp' });
    const withSnapshot = r.orders.find((o) => o.ref.symbol === 'BTC-USDT-PERP');
    expect(withSnapshot?.marginMode).toBe('isolated');
    expect(withSnapshot?.leverage).toBe(5);
    const legacy = r.orders.find((o) => o.ref.symbol === 'ETH-USDT-PERP');
    expect(legacy?.marginMode).toBeUndefined();
    expect(legacy?.leverage).toBeUndefined();
  });

  test('paging over two rows in the same millisecond has no duplicates or gaps (cursor tie-break on primary key)', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 6; page++) {
      const r = await lib.listActivityOpenOrders(USER, {
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...r.orders.map((o) => o.localOrderId));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
  });

  test('open orders without an exchange id yet are still returned, flagged by hasExchangeId', async () => {
    const r = await lib.listActivityOpenOrders(USER, {});
    const inflight = r.orders.find(
      (o) => o.ref.symbol === 'ETH-27MAR26-3000-C',
    );
    // **Not filtering server-side** is intentional: the perp panel shows it
    // as a disabled row ("在途" (in flight)), the option panel hides it, the
    // position manager shows it with the cancel button disabled. Three
    // bases, one data source.
    expect(inflight?.hasExchangeId).toBe(false);
    // Empty string rather than a made-up id: a made-up one would let the user
    // cancel an order that doesn't exist
    expect(inflight?.orderId).toBe('');
  });
});

describe.if(DB_UP)('unified activity feed: history', () => {
  test('history spans all accounts — history must remain visible after unbinding', async () => {
    const r = await lib.listActivityOrderHistory(USER, {});
    const symbols = r.orders.map((o) => o.ref.symbol).sort();
    expect(symbols).toEqual(['BTC-USDT-PERP', 'ETH-27MAR26-4000-P']);
  });

  test('option order history comes for free with this consolidation (there was no such endpoint before)', async () => {
    const r = await lib.listActivityOrderHistory(USER, {
      marketType: 'option',
    });
    expect(r.orders.map((o) => o.ref.symbol)).toEqual(['ETH-27MAR26-4000-P']);
    expect(r.orders[0]?.status).toBe('canceled');
  });

  test('open option rows carry a summary of managed legs; history rows do not', async () => {
    // In flight: 103 has one managed SL leg → the panel shows the "已设置" (Set)
    // badge from it
    const open = await lib.listActivityOpenOrders(USER, {
      marketType: 'option',
    });
    const live = open.orders.find(
      (o) => o.ref.symbol === 'BTC-27MAR26-70000-C',
    );
    expect(live?.tpsl?.legs?.length).toBe(1);

    // History: 106 has a leg too, but "managed legs" don't apply to terminal
    // orders, and computing them costs two extra queries per page — pagination
    // shouldn't pay for what nobody renders
    const hist = await lib.listActivityOrderHistory(USER, {
      marketType: 'option',
    });
    expect(hist.orders.length).toBeGreaterThan(0);
    expect(hist.orders.every((o) => o.tpsl === undefined)).toBe(true);
  });

  test('fills default to source=hoko only: private orders from other clients must not leak into the panel basis', async () => {
    const r = await lib.listActivityFills(USER, {});
    expect(r.attribution).toBe('hoko');
    expect(r.fills.map((f) => f.source)).toEqual(['hoko', 'hoko']);
    // Under the ownership basis every row resolves to a local order row
    expect(r.fills.every((f) => f.localOrderId !== undefined)).toBe(true);
  });

  test('only attribution=all includes fills from other clients, with source labeled truthfully', async () => {
    const r = await lib.listActivityFills(USER, {
      attribution: 'all',
    });
    expect(r.attribution).toBe('all');
    expect(r.fills).toHaveLength(3);
    const external = r.fills.find((f) => f.source === 'external');
    expect(external?.ref.symbol).toBe('SOL-USDT-PERP');
    // Fills from other clients have no local order row: absent, not made up
    expect(external?.localOrderId).toBeUndefined();
  });

  test('fills are filtered by category too', async () => {
    const r = await lib.listActivityFills(USER, {
      marketType: 'option',
    });
    expect(r.fills.map((f) => f.ref.symbol)).toEqual(['BTC-27MAR26-70000-C']);
  });
});

describe.if(DB_UP)('unified activity feed: conditional orders', () => {
  test('the two arrays each keep their native shape, not flattened', async () => {
    const r = await lib.listActivityTriggerOrders(USER, {});
    expect(r.exchangeSide.map((o) => o.planOrderId)).toEqual(['plan-1']);
    expect(r.platformSide.map((o) => o.marketType).sort()).toEqual([
      'option',
      'option',
      'perp',
    ]);
    expect(r.truncated).toBeUndefined();
  });

  test('a plan a sync round just found gone from the exchange is left out before the mirror rebuild (spent-plan-overlay)', async () => {
    const overlay = await import('../apps/api/src/lib/spent-plan-overlay');
    try {
      overlay.hideSpentPlans(ACC_LIVE, ['plan-1']);
      const r = await lib.listActivityTriggerOrders(USER, {});
      expect(r.exchangeSide).toEqual([]);
      // Another account's id doesn't hide it
      overlay.resetSpentPlanOverlay();
      overlay.hideSpentPlans(ACC_GONE, ['plan-1']);
      const again = await lib.listActivityTriggerOrders(USER, {});
      expect(again.exchangeSide.map((o) => o.planOrderId)).toEqual(['plan-1']);
    } finally {
      overlay.resetSpentPlanOverlay();
    }
  });

  test('filtering by category: options keep only the platform-side one; the exchange-side block is skipped entirely', async () => {
    const r = await lib.listActivityTriggerOrders(USER, {
      marketType: 'option',
    });
    expect(r.exchangeSide).toEqual([]);
    expect(r.platformSide.map((o) => o.symbol).sort()).toEqual([
      'BTC-27MAR26-70000-C',
      'ETH-27MAR26-4000-P',
    ]);
  });
});

/**
 * **Terminated conditional orders**: kept on the panel for a day, queryable in
 * history long-term.
 *
 * Why they're kept apart: see conditional-orders.ts. Mixing dead legs into
 * the managed array distorts the tab count and empty-state check of the
 * "当前委托" (Open orders) tab; and a single notification leaves no trace —
 * when the user comes back the next day to check "what happened to my plan
 * order", there's nothing to find.
 */
describe.if(DB_UP)(
  'unified activity feed: terminated conditional orders',
  () => {
    test('not given unless asked: default order history has no conditional order rows', async () => {
      const r = await lib.listActivityOrderHistory(USER, {
        marketType: 'option',
      });
      expect(r.conditionals).toBeUndefined();
    });

    test('archive basis: all failed/expired, canceled only for plan orders', async () => {
      const r = await lib.listActivityOrderHistory(USER, {
        marketType: 'option',
        includeConditionals: true,
      });
      const ids = (r.conditionals ?? []).map((c) => c.id).sort();
      expect(ids).toEqual([id(304), id(305), id(307)].sort());
      // canceled on a TP leg is routine wind-down after a close, not "an order
      // that didn't go out"
      expect(ids).not.toContain(id(306));
      // The failure reason comes with the row: it's what that panel cell prints
      expect(r.conditionals?.find((c) => c.id === id(304))?.error).toBe(
        'contract_not_found',
      );
    });

    test('executed legs are not in history (the order they placed is already in order history)', async () => {
      const r = await lib.listActivityOrderHistory(USER, {
        includeConditionals: true,
      });
      expect((r.conditionals ?? []).every((c) => c.status !== 'done')).toBe(
        true,
      );
    });

    /**
     * Target for merged pagination: `orders` and `conditional_orders` share one
     * millisecond cursor, while the latter's `created_at` has default precision
     * (microseconds). Unless the sort key truncates to ms, rows in the same
     * millisecond are skipped whole when paging — in the fixture, the T_OLD
     * millisecond holds exactly two orders and one terminated conditional
     * order.
     */
    test('merged paging over two tables has no duplicates or gaps (including same-millisecond + microsecond-tail rows)', async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 12; page++) {
        const r = await lib.listActivityOrderHistory(USER, {
          limit: 1,
          includeConditionals: true,
          ...(cursor ? { cursor } : {}),
        });
        seen.push(
          ...r.orders.map((o) => o.localOrderId),
          ...(r.conditionals ?? []).map((c) => c.id),
        );
        if (!r.nextCursor) break;
        cursor = r.nextCursor;
      }
      // Order history: 2 orders (105/106) + 3 terminated conditionals
      // (304/305/307)
      expect(new Set(seen).size).toBe(5);
      expect(seen).toHaveLength(5);
    });

    /**
     * Date range (asset page picker): half-open `[fromTs, toTs)` on each
     * table's own sort column. The T_OLD millisecond holds two orders, a
     * conditional on the exact ms and one with a microsecond tail (305) —
     * the raw-column bound must keep the tail inside `[T_OLD, T_OLD+1ms)`.
     */
    test('date range on order history: both tables, microsecond tail kept, paging stays inside', async () => {
      const t = Date.parse(T_OLD);
      const r = await lib.listActivityOrderHistory(USER, {
        includeConditionals: true,
        fromTs: t,
        toTs: t + 1,
      });
      expect(r.orders.map((o) => o.localOrderId).sort()).toEqual(
        [id(105), id(106)].sort(),
      );
      expect((r.conditionals ?? []).map((c) => c.id).sort()).toEqual(
        [id(305), id(307)].sort(),
      );

      // Exclusive end: the T_OLD rows fall out at toTs = T_OLD
      const none = await lib.listActivityOrderHistory(USER, {
        includeConditionals: true,
        toTs: t,
      });
      expect(none.orders).toHaveLength(0);
      expect(none.conditionals ?? []).toHaveLength(0);

      const newer = await lib.listActivityOrderHistory(USER, {
        includeConditionals: true,
        fromTs: t + 1,
      });
      expect(newer.orders).toHaveLength(0);
      expect((newer.conditionals ?? []).map((c) => c.id)).toEqual([id(304)]);

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 12; page++) {
        const p = await lib.listActivityOrderHistory(USER, {
          limit: 1,
          includeConditionals: true,
          fromTs: t,
          toTs: t + 1,
          ...(cursor ? { cursor } : {}),
        });
        seen.push(
          ...p.orders.map((o) => o.localOrderId),
          ...(p.conditionals ?? []).map((c) => c.id),
        );
        if (!p.nextCursor) break;
        cursor = p.nextCursor;
      }
      expect(seen.sort()).toEqual([id(105), id(106), id(305), id(307)].sort());
    });

    test('date range on fills: by fill time, end exclusive', async () => {
      const tNew = Date.parse(T_NEW);
      const older = await lib.listActivityFills(USER, {
        attribution: 'all',
        toTs: tNew,
      });
      expect(older.fills.map((f) => f.fillId).sort()).toEqual([
        'f-201',
        'f-202',
      ]);
      const newer = await lib.listActivityFills(USER, {
        attribution: 'all',
        fromTs: tNew,
      });
      expect(newer.fills.map((f) => f.fillId)).toEqual(['f-203']);
    });

    test('the panel section keeps only the last 24h, and only when explicitly requested', async () => {
      const off = await lib.listActivityTriggerOrders(USER, {
        marketType: 'option',
      });
      expect(off.terminatedSide).toBeUndefined();

      const on = await lib.listActivityTriggerOrders(USER, {
        marketType: 'option',
        includeTerminated: true,
      });
      // The rows terminated three days ago aren't in this section (they're in
      // the order-history tab)
      expect(on.terminatedSide?.map((c) => c.id)).toEqual([id(304)]);
      // The managed array still has only live legs: mixing them in distorts the
      // tab count and empty-state check
      expect(on.platformSide.every((c) => c.status === 'active')).toBe(true);
    });
  },
);

/**
 * The three protection-leg states on `/positions/summary`.
 *
 * This column landed with main's #56 and was previously readable only on the
 * perp trading page — for the same position, the perp page could say
 * "保护未挂出" (protection not placed) while the position manager couldn't.
 * The easiest state to get wrong is the **empty array**: it means "read, and
 * genuinely none"; once a truthiness check demotes it to "not read", the very
 * row that most needs an attach prompt never prompts again.
 */
describe.if(DB_UP)(
  '/positions/summary: three states of position protection legs',
  () => {
    test('present / truly none / not read: each of the three states passes through to the row as is', async () => {
      const r = await summary.getPositionsSummary(USER, {});
      const bySymbol = new Map(
        r.positions.map((p) => [p.position.ref.symbol, p]),
      );

      expect(bySymbol.get('BTC-USDT-PERP')?.perpTpsl).toHaveLength(1);
      // The empty array must survive as is; `? :` must not turn it into absent
      expect(bySymbol.get('ETH-USDT-PERP')?.perpTpsl).toEqual([]);
      expect(bySymbol.get('SOL-USDT-PERP')?.perpTpsl).toBeUndefined();
    });

    test('option rows are always the default — coverage is a different algorithm; default does not mean "no protection"', async () => {
      const r = await summary.getPositionsSummary(USER, {});
      const opt = r.positions.find(
        (p) => p.position.ref.marketType === 'option',
      );
      expect(opt).toBeDefined();
      expect(opt?.perpTpsl).toBeUndefined();
    });
  },
);
