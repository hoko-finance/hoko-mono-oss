/**
 * Mechanized assertions of the migration contract (**no DB connection**;
 * reads the drizzle snapshot).
 *
 * Why this layer exists: several pieces of this round's correctness rest on
 * "a certain column / partial unique index really exists with the right
 * domain" — `orders.conditional_order_id` (the only data source for six
 * child-order checks), `UNIQUE(group_id, kind) WHERE kind IN
 * ('entry','timed_close')` (without the WHERE, staged TP leg creation breaks
 * and not a single leg of a multi-stage TP gets created). Two release lines
 * add lines to the same set of files, and dropping a column during a rebase
 * causes no compile error; it's only found after launch. Count-based
 * acceptance ("four columns, two indexes") isn't reliable either, so each
 * item is asserted by **column / index name**.
 *
 * It runs against drizzle's latest snapshot (generate's output, same origin
 * as the SQL): forgetting to change the schema or to run generate both break
 * here. information_schema assertions on a real DB are done by the
 * pre-deploy migration smoke test; the two complement each other.
 */
import { describe, expect, test } from 'bun:test';
import journal from '../packages/db/drizzle/meta/_journal.json';

interface Snapshot {
  tables: Record<
    string,
    {
      columns: Record<string, unknown>;
      indexes: Record<
        string,
        { isUnique: boolean; where?: string; columns: { expression: string }[] }
      >;
      checkConstraints?: Record<string, { value: string }>;
    }
  >;
}

const last = journal.entries[journal.entries.length - 1];
const snapshot: Snapshot = await import(
  `../packages/db/drizzle/meta/${String(last?.idx).padStart(4, '0')}_snapshot.json`
).then((m) => m.default ?? m);

const orders = snapshot.tables['hoko.orders'];
const conditionals = snapshot.tables['hoko.conditional_orders'];

describe('migration contract: orders', () => {
  test.each([
    'time_in_force',
    'order_intent',
    'request_digest',
    'conditional_order_id',
    'tpsl',
    // 0033: leverage/margin mode frozen on the order row (the only reliable
    // source for the open-orders table badge; it used to fall back to "this
    // contract's current position row", and the badge vanished entirely
    // when the position was 0)
    'margin_mode',
    'leverage',
  ])('column %s exists', (col) => {
    expect(Object.keys(orders?.columns ?? {})).toContain(col);
  });

  test('conditional_order_id partial index (join key of six criteria)', () => {
    const idx = orders?.indexes.orders_conditional_order_idx;
    expect(idx).toBeDefined();
    expect(idx?.where).toContain('conditional_order_id');
  });

  test('template_id partial index (propagation inflight scan)', () => {
    expect(orders?.indexes.orders_template_idx).toBeDefined();
  });

  test('(exchange_account_id, market_type, status) composite index', () => {
    const idx = orders?.indexes.orders_account_market_status_idx;
    expect(idx?.columns.map((c) => c.expression)).toEqual([
      'exchange_account_id',
      'market_type',
      'status',
    ]);
  });

  test('CHECK constraint exists with the correct value set', () => {
    const checks = orders?.checkConstraints ?? {};
    expect(checks.orders_time_in_force_chk?.value).toContain('postOnly');
    expect(checks.orders_order_intent_chk?.value).toContain('market');
    expect(checks.orders_margin_mode_chk?.value).toContain('isolated');
    expect(checks.orders_leverage_chk?.value).toContain('> 0');
  });
});

describe('migration contract: template_propagations (P5 propagation run/item)', () => {
  const runs = snapshot.tables['hoko.template_propagations'];
  const items = snapshot.tables['hoko.template_propagation_items'];

  test.each([
    // Frozen target rules (execution must not join the template's current
    // row)
    'target_rules',
    'lease_owner',
    'lease_token',
    'lease_expires_at',
    // fencing: when an old owner wakes up the epoch has changed, so its
    // writes must fail
    'epoch',
    'attempt',
  ])('run column %s exists', (col) => {
    expect(Object.keys(runs?.columns ?? {})).toContain(col);
  });

  test.each(['frozen_mode', 'from_rules', 'source_spec_hash', 'skipped_legs'])(
    'item column %s exists',
    (col) => {
      expect(Object.keys(items?.columns ?? {})).toContain(col);
    },
  );

  /**
   * The slot-holding set must be identical to the "retryable set": without
   * partial, failed/partial runs don't hold a slot yet can still be retried,
   * so "retry an old run" and "create a new run" can coexist, with two runs
   * modifying the legs of the same orders at once.
   */
  test('only one unfinished run per template: WHERE must include pending/running/partial', () => {
    const idx = runs?.indexes.template_propagations_active_uq;
    expect(idx?.isUnique).toBe(true);
    for (const s of ['pending', 'running', 'partial']) {
      expect(idx?.where).toContain(`'${s}'`);
    }
  });

  test('list dedupe: UNIQUE(run_id, local_order_id)', () => {
    const idx = items?.indexes.template_propagation_items_run_order_uq;
    expect(idx?.isUnique).toBe(true);
    expect(idx?.columns.map((c) => c.expression)).toEqual([
      'run_id',
      'local_order_id',
    ]);
  });
});

describe('migration contract: conditional_orders', () => {
  test.each([
    'client_ref',
    'request_digest',
    // 3A: the three optimistic-lock columns (prerequisite for monitor's
    // end-to-end CAS)
    'revision',
    'amended_at',
    'spec_history',
    // 0037: the only ownership key of a plan order's attached platform legs
    // at pre-creation
    'plan_request_id',
  ])('column %s exists', (col) => {
    expect(Object.keys(conditionals?.columns ?? {})).toContain(col);
  });

  test('UNIQUE(client_ref) WHERE NOT NULL (plan order idempotency)', () => {
    const idx = conditionals?.indexes.conditional_orders_client_ref_uq;
    expect(idx?.isUnique).toBe(true);
    expect(idx?.where).toContain('client_ref');
  });

  /**
   * This pins a blocker-level regression: a table-wide UNIQUE(group_id, kind)
   * makes the second stage of a staged TP hit the constraint and fails the
   * whole batch insert, and that path's failure doesn't roll back the parent
   * — the user gets a naked order they believe is protected. The domain must
   * be restricted to entry/timed_close.
   */
  test("UNIQUE(group_id, kind) must have WHERE kind IN ('entry','timed_close')", () => {
    const idx = conditionals?.indexes.conditional_orders_group_kind_uq;
    expect(idx?.isUnique).toBe(true);
    expect(idx?.columns.map((c) => c.expression)).toEqual(['group_id', 'kind']);
    expect(idx?.where).toBeDefined();
    expect(idx?.where).toContain("'entry'");
    expect(idx?.where).toContain("'timed_close'");
  });

  /**
   * 0037: the reverse-lookup key of plan-order platform legs. **Must be a
   * partial index** — the vast majority of legs have this column empty, so a
   * full-table index just wastes write amplification (same basis as the
   * orders ones). Claim backfill of source_order_id, cancel cascade, and
   * engine advancing by ledger state all enter through this column; dropping
   * it causes no compile error, it just becomes a full table scan on every
   * patrol round once legs pile up.
   */
  test('plan_request_id partial index (reverse lookup key for plan order platform legs)', () => {
    const idx = conditionals?.indexes.conditional_orders_plan_request_idx;
    expect(idx).toBeDefined();
    expect(idx?.isUnique).toBe(false);
    expect(idx?.columns.map((c) => c.expression)).toEqual(['plan_request_id']);
    expect(idx?.where).toContain('plan_request_id');
  });
});

describe('migration contract: tpsl_templates', () => {
  const templates = snapshot.tables['hoko.tpsl_templates'];

  /**
   * The default strategy slot is **one per user per product**: if the index
   * reverted to user_id only, a user who set an option default could never
   * pick a default strategy on the perp panel (each panel filters the list by
   * scope); and without the WHERE, even "a user can have only one default"
   * can't be guaranteed. All four "clear the old default" scope conditions
   * on the api side follow this index.
   */
  test('default strategy partial unique index: UNIQUE(user_id, scope) WHERE is_default', () => {
    const idx = templates?.indexes.tpsl_templates_user_default_uq;
    expect(idx?.isUnique).toBe(true);
    expect(idx?.columns.map((c) => c.expression)).toEqual(['user_id', 'scope']);
    expect(idx?.where).toContain('is_default');
    expect(idx?.where).toContain('deleted_at');
  });

  /**
   * 0046 (Issue #468): the index shared by three hot queries: `mine()`,
   * one-off strategy dedupe, and the one-off strategy 24h quota. Column order
   * is part of correctness — move created_at forward and the quota count
   * degrades to scanning all of that user's rows by user_id; drop the WHERE
   * and it no longer matches the three queries' `deleted_at IS NULL` (the
   * planner can still use it, but soft-deleted rows waste index space).
   */
  test('per-user row index: (user_id, adhoc, created_at) WHERE deleted_at IS NULL', () => {
    const idx = templates?.indexes.tpsl_templates_user_adhoc_created_idx;
    expect(idx?.isUnique).toBe(false);
    expect(idx?.columns.map((c) => c.expression)).toEqual([
      'user_id',
      'adhoc',
      'created_at',
    ]);
    expect(idx?.where).toContain('deleted_at');
  });
});

describe('migration contract: fills include fills from other clients', () => {
  const fills = snapshot.tables['hoko.fills'];

  /**
   * `order_id` must be nullable. It's the pivot of the lot-ledger path:
   * exchange-side triggered closes (plan orders, attached TP/SL, manual
   * closes by the user in the app) match no local order row, and NOT NULL
   * would make these fills **keep getting silently dropped** — the ledger
   * then never matches the position snapshot, and the only symptom is
   * "there's always a chunk of remainder of unknown origin", which doesn't
   * look like a batch of missed fills.
   */
  test('order_id is nullable', () => {
    expect(
      (fills?.columns.order_id as { notNull?: boolean } | undefined)?.notNull,
    ).toBe(false);
  });

  /**
   * `source` is the **only carrier** of the ownership basis (panel queries
   * filter on it; the ledger consumes both kinds by it). Without it, the
   * product decision "orders only mirror Hoko orders" has nowhere to be
   * expressed.
   */
  test.each(['source', 'reduce_only'])('column %s exists', (col) => {
    expect(Object.keys(fills?.columns ?? {})).toContain(col);
  });

  /**
   * The key **must not have market_type in the middle** (migration 0027
   * removed it from this index; see the comment on fills_account_ts_idx in
   * schema/orders.ts): the projection query filters only by account + cursor,
   * and market_type in the middle prevents the index from providing (ts, id)
   * order, so every batch needs a top-N sort over all fills after the cursor
   * — on the lock-holding hot path at the end of every doSync. This test used
   * to pin 0026's old shape and was updated with 0027.
   */
  test('ledger projection watermark scan index (account, ts, id)', () => {
    const idx = fills?.indexes.fills_account_ts_idx;
    expect(idx).toBeDefined();
    expect(idx?.columns.map((c) => c.expression)).toEqual([
      'exchange_account_id',
      'ts',
      'id',
    ]);
  });
});

describe('migration contract: lot ledger', () => {
  const lots = snapshot.tables['hoko.position_lots'];
  const closes = snapshot.tables['hoko.position_lot_closes'];
  const accounts = snapshot.tables['hoko.exchange_accounts'];

  test.each([
    'source',
    'open_qty',
    'remaining_qty',
    'entry_price',
    'entry_fee',
    'open_fill_id',
    'order_id',
    'template_id',
    'margin_mode',
    'opened_at',
    'closed_at',
  ])('position_lots column %s exists', (col) => {
    expect(Object.keys(lots?.columns ?? {})).toContain(col);
  });

  /** Pivot of projection idempotency: one fill can create only one lot */
  test('position_lots unique constraint includes open_fill_id', () => {
    const idx = lots?.indexes.position_lots_open_fill_uq;
    expect(idx?.isUnique).toBe(true);
    expect(idx?.columns.map((c) => c.expression)).toContain('open_fill_id');
  });

  /**
   * Scan key for FIFO consumption: without the WHERE it degrades to a full
   * table scan (closed lots are the vast majority)
   */
  test('position_lots FIFO scan is a partial index (remaining_qty > 0)', () => {
    const idx = lots?.indexes.position_lots_open_scan_idx;
    expect(idx).toBeDefined();
    expect(idx?.where).toContain('remaining_qty');
  });

  /**
   * The other half of idempotency: one large close spans multiple lots, so
   * the key must include lot_id
   */
  test('position_lot_closes unique constraint is (lot_id, close_fill_id)', () => {
    const idx = closes?.indexes.position_lot_closes_lot_fill_uq;
    expect(idx?.isUnique).toBe(true);
    expect(idx?.columns.map((c) => c.expression)).toEqual([
      'lot_id',
      'close_fill_id',
    ]);
  });

  /**
   * The review is a cursor-paginated list; the sort key must land on a
   * **single-table** index (same reason as the two on orders). The redundant
   * columns (user_id etc.) exist solely so this index can work.
   */
  /**
   * The review fetches rows by candidate group (#785):
   * `close_group_key = any(...)` relies on it to avoid scanning all history
   */
  test('position_lot_closes group key column is NOT NULL with a (user_id, close_group_key) index', () => {
    expect(
      (closes?.columns.close_group_key as { notNull?: boolean } | undefined)
        ?.notNull,
    ).toBe(true);
    const idx = closes?.indexes.position_lot_closes_user_group_idx;
    expect(idx?.columns.map((c) => c.expression)).toEqual([
      'user_id',
      'close_group_key',
    ]);
  });

  test('position_lot_closes cursor pagination index (user_id, closed_at desc, id desc)', () => {
    const idx = closes?.indexes.position_lot_closes_user_closed_idx;
    expect(idx).toBeDefined();
    expect(idx?.columns.map((c) => c.expression)).toEqual([
      'user_id',
      'closed_at',
      'id',
    ]);
  });

  test('pnl_basis column exists (unknown rows never enter stats)', () => {
    expect(Object.keys(closes?.columns ?? {})).toContain('pnl_basis');
  });

  /**
   * The watermark is a pair of columns. Missing one degrades it to a
   * "by time" cursor, and multiple fills in the same millisecond get
   * consumed twice or skipped wholesale on a crash rerun.
   */
  test.each([
    'lots_cursor_ts',
    'lots_cursor_fill_id',
    'options_fills_cursor_at',
  ])('exchange_accounts column %s exists', (col) => {
    expect(Object.keys(accounts?.columns ?? {})).toContain(col);
  });
});

describe('migration contract: equity_snapshots', () => {
  const eq = snapshot.tables['hoko.equity_snapshots'];

  test.each(['day', 'equity_usd', 'net_deposit_usd', 'incomplete_accounts'])(
    'column %s exists',
    (col) => {
      expect(Object.keys(eq?.columns ?? {})).toContain(col);
    },
  );

  /**
   * One row per day: reruns of the day-rollover job converge idempotently on
   * it (the first success of the day is the baseline)
   */
  test('UNIQUE(user_id, day)', () => {
    const idx = eq?.indexes.equity_snapshots_user_day_uq;
    expect(idx?.isUnique).toBe(true);
    expect(idx?.columns.map((c) => c.expression)).toEqual(['user_id', 'day']);
  });

  /**
   * Net deposit must be nullable: 0 means "genuinely no deposits or
   * withdrawals", null means "unknown"
   */
  test('net_deposit_usd is nullable', () => {
    expect(
      (eq?.columns.net_deposit_usd as { notNull?: boolean } | undefined)
        ?.notNull,
    ).toBe(false);
  });
});

/**
 * Audit R4-3: the OCO group is the **only carrier** of the lifecycle "when
 * one leg goes, cancel the sibling".
 *
 * Without this column, TP and SL are two plan orders on the exchange that
 * don't know each other: after the TP fills the SL stays in place, and when
 * the user re-opens a position they get cut by a stop-loss they long thought
 * gone. The reaper (perp-plan.reapSpentOcoGroups) scans by (account, group)
 * every sync round, and a missing index degrades it to a full table scan —
 * neither causes a compile error, so each is pinned here.
 */
describe('migration contract: OCO groups of perp plan orders', () => {
  const ledger = snapshot.tables['hoko.perp_plan_order_requests'];

  test('column oco_group_id exists', () => {
    expect(Object.keys(ledger?.columns ?? {})).toContain('oco_group_id');
  });

  test('reap scan key (account, oco_group_id), as a partial index', () => {
    const idx = ledger?.indexes.perp_plan_order_requests_oco_idx;
    expect(idx).toBeDefined();
    expect(idx?.columns.map((c) => c.expression)).toEqual([
      'exchange_account_id',
      'oco_group_id',
    ]);
    // The vast majority of rows belong to no group (single leg / attached to
    // the parent); a full-table index just wastes write amplification
    expect(idx?.where).toContain('oco_group_id');
  });
});

/**
 * `users.lang` is the **only** language source when the server sends
 * notifications (see resolveUserLang in @hoko/notifications). Without this
 * column, pushes don't error; everyone just falls back to Chinese — English
 * users get notifications they can't read, and no log mentions it.
 */
describe('migration contract: users', () => {
  const users = snapshot.tables['hoko.users'];
  test('lang column exists (the server picks push copy language by it)', () => {
    expect(users?.columns).toHaveProperty('lang');
  });
});

/**
 * 0047 (#510, 2026-09-25 review item 21): the amendment audit's target allows
 * `plan_attached`. Missing it **doesn't error**: amending a plan order's
 * attached legs still succeeds, but the audit row is rejected by CHECK and
 * the failed write only logs console.error — a stop-loss price amended on a
 * plan order before trigger leaves no record afterwards. The real-DB side is
 * guarded by the 0047 section of the migration smoke test (see
 * migration-smoke-coverage.test.ts).
 */
describe('migration contract: perp_tpsl_amendments', () => {
  const amendments = snapshot.tables['hoko.perp_tpsl_amendments'];
  test('target CHECK accepts plan_attached (amend audit of plan order attached legs)', () => {
    const v =
      amendments?.checkConstraints?.perp_tpsl_amendments_target_chk?.value;
    expect(v).toContain("'plan_attached'");
    expect(v).toContain("'position_leg'");
    expect(v).toContain("'order_attached'");
  });
});
