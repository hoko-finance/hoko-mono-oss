/**
 * **Real-DB** cases for reaping unreferenced one-off strategies (Issue #471);
 * the whole group skips when the DB is unreachable.
 *
 * Both criteria from the Issue land here one by one:
 * - A row with any reference is never reaped — **one test case per reference
 *   carrier** (the three FK columns + those of the eight jsonb columns that
 *   actually hold template ids), plus a full comparison against
 *   pg_constraint: if someone later adds an FK pointing at tpsl_templates
 *   without registering it in the reap criteria, this goes red;
 * - Reaping is a soft delete: the row stays, only deleted_at is set.
 *
 * Correctness rests entirely on one SQL statement and every mistake is silent
 * (one missing not exists deletes strategies in use; one extra means nothing
 * is ever reaped); only a real DB can verify it.
 *
 * Fixtures use fixed uuids and `privy_did='test:adhoc-reaper*'`, cleared
 * before and after; the reaper takes `onlyUserIds` and doesn't touch other
 * rows in the dev DB.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { sql } from 'drizzle-orm';
import {
  ADHOC_TEMPLATE_REAP_GRACE_DAYS,
  FK_REFERENCES,
  reapOrphanAdhocTemplates,
} from '../apps/api/src/lib/adhoc-template-reaper';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'adhoc-template-reaper',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '一次性策略回收的真库测试',
});

const USER = '00000000-0000-4000-8000-000000047101';
const OTHER = '00000000-0000-4000-8000-000000047102';
const ACC = '00000000-0000-4000-8000-000000047103';

let seq = 0;
/** Each test case's own template id, so cases don't bleed into each other */
function newId(): string {
  seq += 1;
  return `00000000-0000-4000-8000-0000004712${String(seq).padStart(2, '0')}`;
}

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

async function cleanup(): Promise<void> {
  if (!db) return;
  const users = sql`(${USER}::uuid, ${OTHER}::uuid)`;
  await db.execute(
    sql`delete from hoko.position_lots where user_id in ${users}`,
  );
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id in ${users}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_orders where user_id in ${users}`,
  );
  await db.execute(
    sql`delete from hoko.perp_plan_order_requests where user_id in ${users}`,
  );
  await db.execute(sql`delete from hoko.orders where user_id in ${users}`);
  await db.execute(
    sql`delete from hoko.template_propagations where user_id in ${users}`,
  );
  await db.execute(
    sql`delete from hoko.tpsl_templates where user_id in ${users}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id in ${users}`,
  );
  await db.execute(sql`delete from hoko.users where id in ${users}`);
}

/**
 * Insert one template row; createdAgo / lastUsedAgo are interval text
 * relative to the DB clock
 */
async function insertTemplate(opts: {
  id?: string;
  user?: string;
  adhoc?: boolean;
  createdAgo?: string;
  lastUsedAgo?: string;
}): Promise<string> {
  const id = opts.id ?? newId();
  await conn().execute(sql`
    insert into hoko.tpsl_templates
      (id, user_id, name, scope, mode, adhoc, created_at, last_used_at)
    values (${id}::uuid, ${opts.user ?? USER}::uuid, '自定义', 'perp', 'all',
            ${opts.adhoc ?? true},
            now() - ${opts.createdAgo ?? '30 days'}::interval,
            ${opts.lastUsedAgo ? sql`now() - ${opts.lastUsedAgo}::interval` : sql`null`})`);
  return id;
}

async function deletedAt(id: string): Promise<Date | null | 'missing'> {
  const rows = (await conn().execute(
    sql`select deleted_at from hoko.tpsl_templates where id = ${id}::uuid`,
  )) as unknown as { deleted_at: Date | null }[];
  return rows[0] ? rows[0].deleted_at : 'missing';
}

function reap(
  opts: {
    batchSize?: number;
    maxBatches?: number;
    budgetMs?: number;
    statementTimeoutMs?: number;
    now?: () => number;
  } = {},
) {
  return reapOrphanAdhocTemplates(conn(), {
    ...opts,
    onlyUserIds: [USER, OTHER],
  });
}

async function insertOrder(opts: {
  templateId?: string;
  tpsl?: unknown;
  raw?: unknown;
}): Promise<string> {
  const id = newId().replace('0000004712', '0000004713');
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status, template_id, template_version, tpsl, raw)
    values (${id}::uuid, ${USER}::uuid, ${ACC}::uuid, 'okx', 'perp',
            'BTC-USDT-PERP', ${`ex-${id}`}, ${`x:${id}`}, 'buy', 'market',
            '0.01', '0', 'canceled'::hoko.order_status,
            ${opts.templateId ?? null}::uuid,
            ${opts.templateId ? 1 : null}::int,
            ${opts.tpsl ? JSON.stringify(opts.tpsl) : null}::jsonb,
            ${opts.raw ? JSON.stringify(opts.raw) : null}::jsonb)`);
  return id;
}

beforeAll(async () => {
  if (!DB_UP || !db) return;
  await cleanup();
  await db.execute(
    testUsersInsert(
      { id: USER, privyDid: 'test:adhoc-reaper', termsVersion: '2026-08-10' },
      {
        id: OTHER,
        privyDid: 'test:adhoc-reaper-other',
        termsVersion: '2026-08-10',
      },
    ),
  );
  await db.execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
       kms_key_id)
    values (${ACC}::uuid, ${USER}::uuid, 'okx', 'active', 'x', 'x', 'test')`);
});

afterAll(async () => {
  await cleanup();
});

describe('reaper criterion constants', () => {
  // The quota counts only non-soft-deleted rows: with a grace period ≤ 24h,
  // "create → wait for reap → create again" bypasses the 24h quota
  test('grace period is longer than the quota window (24h)', () => {
    expect(ADHOC_TEMPLATE_REAP_GRACE_DAYS).toBeGreaterThan(1);
  });
});

describe.skipIf(!DB_UP)(
  'the full FK set matches the reaper criterion (real DB)',
  () => {
    test('FKs pointing at tpsl_templates = FK_REFERENCES', async () => {
      const rows = (await conn().execute(sql`
      select cl.relname as tbl, a.attname as col
        from pg_constraint c
        join pg_class cl on cl.oid = c.conrelid
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
       where c.contype = 'f'
         and c.confrelid = 'hoko.tpsl_templates'::regclass`)) as unknown as {
        tbl: string;
        col: string;
      }[];
      const actual = rows.map((r) => `${r.tbl}.${r.col}`).sort();
      expect(actual).toEqual([...FK_REFERENCES].sort());
    });
  },
);

describe.skipIf(!DB_UP)('ad-hoc strategy reaping (real DB)', () => {
  beforeEach(async () => {
    // Each case sees only the rows it inserted: clear orphans left by the
    // previous case first
    await conn().execute(
      sql`update hoko.tpsl_templates set deleted_at = now()
           where user_id in (${USER}::uuid, ${OTHER}::uuid) and deleted_at is null`,
    );
  });

  test('ad-hoc strategies idle past the grace period with no references are soft-deleted (row remains)', async () => {
    const id = await insertTemplate({});
    const r = await reap();
    expect(r.ids).toEqual([id]);
    expect(r.reaped).toBe(1);
    expect(r.more).toBe(false);
    const d = await deletedAt(id);
    expect(d).not.toBe('missing');
    expect(d).not.toBeNull();
    // Another round doesn't double count (soft-deleted rows are no longer
    // candidates)
    expect((await reap()).reaped).toBe(0);
  });

  test('not reaped within the grace period: newly created, or recently reused by dedupe', async () => {
    const young = await insertTemplate({ createdAgo: '3 days' });
    const touched = await insertTemplate({
      createdAgo: '30 days',
      lastUsedAgo: '1 day',
    });
    expect((await reap()).reaped).toBe(0);
    expect(await deletedAt(young)).toBeNull();
    expect(await deletedAt(touched)).toBeNull();
  });

  test('regular strategies (adhoc=false) are not reaped even without references', async () => {
    const id = await insertTemplate({ adhoc: false });
    expect((await reap()).reaped).toBe(0);
    expect(await deletedAt(id)).toBeNull();
  });

  describe('rows with any reference are never reaped', () => {
    test('orders.template_id', async () => {
      const id = await insertTemplate({});
      await insertOrder({ templateId: id });
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });

    test('orders.tpsl (after rebinding to custom the FK column is null; the original template id survives only in the snapshot trail)', async () => {
      const id = await insertTemplate({});
      await insertOrder({
        tpsl: {
          rules: { breakevenAfterTp: false },
          anchorPremium: '100',
          origin: 'direct',
          currentTemplate: 'custom',
          amendments: [
            { at: 1, kind: 'template_rebound', actor: 'user', to: id },
          ],
        },
      });
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });

    test('orders.raw', async () => {
      const id = await insertTemplate({});
      await insertOrder({
        raw: { tpsl: { templateId: id, templateVersion: 1, attached: [] } },
      });
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });

    test('position_lots.template_id', async () => {
      const id = await insertTemplate({});
      await conn().execute(sql`
        insert into hoko.position_lots
          (user_id, exchange_account_id, exchange, market_type, symbol, side,
           margin_mode, source, open_qty, remaining_qty, entry_price,
           entry_fee, template_id, opened_at)
        values (${USER}::uuid, ${ACC}::uuid, 'okx', 'perp', 'BTC-USDT-PERP',
                'long', 'cross', 'hoko', '0.01', '0', '100', '0',
                ${id}::uuid, now() - interval '20 days')`);
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });

    test('template_propagations.template_id', async () => {
      const id = await insertTemplate({});
      await conn().execute(sql`
        insert into hoko.template_propagations
          (user_id, template_id, from_version, to_version, target_rules, status)
        values (${USER}::uuid, ${id}::uuid, 1, 2,
                ${JSON.stringify({ name: 'x', mode: 'all', scope: 'perp', breakevenAfterTp: false })}::jsonb,
                'done')`);
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });

    test('conditional_orders.spec (untriggered entry order: no order rows at all)', async () => {
      const id = await insertTemplate({});
      const spec = {
        kind: 'entry',
        trigger: { source: 'underlying', direction: 'fallsTo', price: '90000' },
        order: {
          underlying: 'BTC',
          settle: 'BTC',
          expiryTs: 1_800_000_000_000,
          symbol: 'BTC-USD-261225-100000-C',
          priceOption: 'ask',
          quantity: '1',
          template: { id, version: 1, breakevenAfterTp: false },
        },
      };
      await conn().execute(sql`
        insert into hoko.conditional_orders
          (user_id, exchange_account_id, exchange, market_type, symbol, kind,
           status, client_order_id, spec)
        values (${USER}::uuid, ${ACC}::uuid, 'okx', 'option',
                'BTC-USD-261225-100000-C', 'entry', 'pending',
                ${`reap-entry-${id}`}, ${JSON.stringify(spec)}::jsonb)`);
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });

    test('conditional_orders.spec_history', async () => {
      const id = await insertTemplate({});
      await conn().execute(sql`
        insert into hoko.conditional_orders
          (user_id, exchange_account_id, exchange, market_type, symbol, kind,
           status, client_order_id, spec, spec_history)
        values (${USER}::uuid, ${ACC}::uuid, 'okx', 'option',
                'BTC-USD-261225-100000-C', 'entry', 'canceled',
                ${`reap-hist-${id}`}, ${JSON.stringify({ kind: 'timed_close' })}::jsonb,
                ${JSON.stringify([{ at: 1, actor: 'user', reason: 'template_rebound', fromRevision: 0, prevSpec: { order: { template: { id } } } }])}::jsonb)`);
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });

    test('perp_plan_order_requests.result (ack of the attached TP/SL of the plan order)', async () => {
      const id = await insertTemplate({});
      await conn().execute(sql`
        insert into hoko.perp_plan_order_requests
          (user_id, exchange_account_id, exchange, symbol, client_order_id,
           request_digest, status, result)
        values (${USER}::uuid, ${ACC}::uuid, 'okx', 'BTC-USDT-PERP',
                ${`reap-plan-${id}`}, 'digest', 'placed',
                ${JSON.stringify({ tpsl: { templateId: id, templateVersion: 1, carrier: 'native', attached: [] } })}::jsonb)`);
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });

    test('perp_plan_orders.data', async () => {
      const id = await insertTemplate({});
      await conn().execute(sql`
        insert into hoko.perp_plan_orders
          (user_id, exchange_account_id, exchange, symbol, plan_order_id, data)
        values (${USER}::uuid, ${ACC}::uuid, 'okx', 'BTC-USDT-PERP',
                ${`ex-plan-${id}`},
                ${JSON.stringify({ tpsl: { templateId: id, templateVersion: 1, attached: [] } })}::jsonb)`);
      expect((await reap()).reaped).toBe(0);
      expect(await deletedAt(id)).toBeNull();
    });
  });

  test('references mixed with orphans: only orphans are reaped', async () => {
    const used = await insertTemplate({});
    await insertOrder({ templateId: used });
    const orphan = await insertTemplate({});
    // Other users' orphans are in reap scope too (reaping isn't per user)
    const otherOrphan = await insertTemplate({ user: OTHER });
    const r = await reap();
    expect(r.ids.sort()).toEqual([orphan, otherOrphan].sort());
    expect(await deletedAt(used)).toBeNull();
  });

  test('batching: reports more when a single round hits the cap, the next round continues reaping', async () => {
    const ids = [
      await insertTemplate({}),
      await insertTemplate({}),
      await insertTemplate({}),
    ];
    // A referenced row sorted first must not stall progress (LIMIT applies
    // after all criteria)
    const used = await insertTemplate({
      id: '00000000-0000-4000-8000-000000047100',
    });
    await insertOrder({ tpsl: { templateId: used } });

    const first = await reap({ batchSize: 1, maxBatches: 2 });
    expect(first.reaped).toBe(2);
    expect(first.more).toBe(true);
    const second = await reap({ batchSize: 1, maxBatches: 2 });
    expect(second.reaped).toBe(1);
    expect(second.more).toBe(false);
    expect([...first.ids, ...second.ids].sort()).toEqual(ids.sort());
    expect(await deletedAt(used)).toBeNull();
  });

  test('wall-clock budget exhausted: the first batch still runs, then stops and reports more (PR #824 review item 2)', async () => {
    const ids = [await insertTemplate({}), await insertTemplate({})];
    // Each clock read advances 1 minute: the budget is necessarily spent
    // after the first batch
    let tick = 0;
    const clock = () => tick++ * 60_000;
    const first = await reap({
      batchSize: 1,
      maxBatches: 5,
      budgetMs: 30_000,
      now: clock,
    });
    expect(first.reaped).toBe(1);
    expect(first.more).toBe(true);
    const second = await reap({ batchSize: 1, maxBatches: 5 });
    expect(second.reaped).toBe(1);
    expect(second.more).toBe(false);
    expect([...first.ids, ...second.ids].sort()).toEqual(ids.sort());
  });

  test('DB-side timeout on a single batch: aborts and throws, never silently returns a partial result', async () => {
    await insertTemplate({});
    // 1ms isn't enough for any real query: what's expected is the DB's
    // query_canceled (57014), not 0 rows. drizzle wraps pg errors in
    // DrizzleQueryError; the original error is on cause
    const err = await reap({ statementTimeoutMs: 1 }).then(
      () => {
        throw new Error('expected the batch to be cancelled');
      },
      (e: unknown) => e as { cause?: { code?: string } },
    );
    expect(err.cause?.code).toBe('57014');
  });
});
