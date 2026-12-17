/**
 * **Real-database integration regression** for template propagation runs
 * (the whole group skips when the DB is unreachable).
 *
 * Covers the layer pure functions and a fake tx can't reach — after the last
 * round fixed "terminal states must be persisted", unit tests only proved the
 * domain layer's behavior on a **fake tx**, while this blocker's real shape is
 * a **cross-table state machine**:
 *
 *   pre-check skipped not written to the item row → item stays pending
 *   forever → finalize always computes partial
 *   → `template_propagations_active_uq` permanently occupies the template's
 *     propagation slot → the user can't create a new run, and retry just
 *     skips the same orders again, never converging.
 *
 * "Slot permanently occupied" can only be verified on a database that **really
 * has that unique index**, so this group connects directly to local/CI
 * Postgres: it asserts the worker writeback path updated the rows, fencing
 * blocks the old owner, the run converges to done when every item is skipped,
 * and **a next run can be created right away**.
 *
 * ── Why the worker's polling loop isn't run ─────────────────────────────────
 * `PropagationWorker.claim()` claims **the oldest pending run in the whole
 * database**, so one run on a dev database could claim and rewrite real
 * users' order legs. So the final writes were extracted into two pure entry
 * points in `apps/engine/.../propagation-writeback.ts`, which the test calls
 * directly — covering the same SQL and the same fencing conditions, but never
 * touching rows not owned by this test.
 *
 * ── Data hygiene ────────────────────────────────────────────────────────────
 * All fixtures use fixed `TEST_*` uuids and
 * `privy_did='test:propagation-run'`; beforeAll first clears leftovers from
 * the previous run, and afterAll clears again (in reverse foreign key order).
 * No transaction rollback: the code under test opens its own transactions,
 * and nesting them would turn into savepoints, masking the real commit
 * semantics.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import {
  finalizeRun,
  persistItemOutcome,
} from '../apps/engine/src/conditional-orders/propagation-writeback';
import { createDb } from '../packages/db/src/client';
import { applyPropagationItem } from '../packages/tpsl-domain/src/propagation';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'propagation-run',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '传播 run 的真库集成测试',
});

const USER = '00000000-0000-4000-8000-0000000000a1';
const ACCOUNT = '00000000-0000-4000-8000-0000000000a2';
const TPL_A = '00000000-0000-4000-8000-0000000000a3';
const TPL_B = '00000000-0000-4000-8000-0000000000a4';
const ORDER_1 = '00000000-0000-4000-8000-0000000000a5';
const ORDER_2 = '00000000-0000-4000-8000-0000000000a6';
const RUN_A = '00000000-0000-4000-8000-0000000000a7';
const RUN_B = '00000000-0000-4000-8000-0000000000a8';
const ITEM_A1 = '00000000-0000-4000-8000-0000000000a9';
const ITEM_A2 = '00000000-0000-4000-8000-0000000000aa';
const ITEM_B1 = '00000000-0000-4000-8000-0000000000ab';
const TOKEN_A = 'test-lease-token-a';
const TOKEN_B = 'test-lease-token-b';
const EPOCH = 7;

/** Cleans up in reverse foreign key order so reruns leave nothing behind */
async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(sql`
    delete from hoko.template_propagation_items
     where run_id in (select id from hoko.template_propagations where user_id = ${USER}::uuid)`);
  await db.execute(
    sql`delete from hoko.template_propagations where user_id = ${USER}::uuid`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}::uuid`);
  await db.execute(
    sql`delete from hoko.tpsl_templates where user_id = ${USER}::uuid`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}::uuid`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}::uuid`);
}

async function seed(): Promise<void> {
  if (!db) return;
  await db.execute(
    testUsersInsert({ id: USER, privyDid: 'test:propagation-run' }),
  );
  await db.execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, simulated, status,
       credentials_ciphertext, dek_ciphertext, kms_key_id)
    values (${ACCOUNT}::uuid, ${USER}::uuid, 'okx', true, 'active',
            'test-ciphertext', 'test-dek', 'test-kms')`);
  for (const [id, name] of [
    [TPL_A, 'test-tpl-a'],
    [TPL_B, 'test-tpl-b'],
  ] as const) {
    await db.execute(sql`
      insert into hoko.tpsl_templates (id, user_id, name, scope, mode, version)
      values (${id}::uuid, ${USER}::uuid, ${name}, 'option', 'pro', 3)`);
  }
  for (const [id, clOrdId] of [
    [ORDER_1, 'testproprun01'],
    [ORDER_2, 'testproprun02'],
  ] as const) {
    await db.execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, simulated, market_type,
         symbol, client_order_id, side, type, price, quantity, filled_quantity,
         avg_fill_price, status, template_id, template_version)
      values (${id}::uuid, ${USER}::uuid, ${ACCOUNT}::uuid, 'okx', true, 'option',
              'BTC-01JAN99-99999-C', ${clOrdId}, 'buy', 'limit', '0.02', '1', '1',
              '0.02', 'filled', ${TPL_A}::uuid, 3)`);
  }
  // run A: two items, simulating "worker has claimed it and holds the lease"
  await db.execute(sql`
    insert into hoko.template_propagations
      (id, user_id, template_id, from_version, to_version, target_rules,
       status, lease_owner, lease_token, lease_expires_at, epoch)
    values (${RUN_A}::uuid, ${USER}::uuid, ${TPL_A}::uuid, 3, 4,
            ${JSON.stringify({ name: 'test-tpl-a', mode: 'pro', scope: 'option', breakevenAfterTp: false })}::jsonb,
            'running', 'test-owner', ${TOKEN_A}, now() + interval '5 minutes', ${EPOCH})`);
  for (const [id, orderId] of [
    [ITEM_A1, ORDER_1],
    [ITEM_A2, ORDER_2],
  ] as const) {
    await db.execute(sql`
      insert into hoko.template_propagation_items
        (id, run_id, local_order_id, status, frozen_mode, from_version, source_spec_hash)
      values (${id}::uuid, ${RUN_A}::uuid, ${orderId}::uuid, 'pending', 'amend', 3, 'frozen-hash-that-no-longer-matches')`);
  }
  // run B: one item stuck in pending forever (negative case: the run still
  // occupies the slot)
  await db.execute(sql`
    insert into hoko.template_propagations
      (id, user_id, template_id, from_version, to_version, target_rules,
       status, lease_owner, lease_token, lease_expires_at, epoch)
    values (${RUN_B}::uuid, ${USER}::uuid, ${TPL_B}::uuid, 3, 4,
            ${JSON.stringify({ name: 'test-tpl-b', mode: 'pro', scope: 'option', breakevenAfterTp: false })}::jsonb,
            'running', 'test-owner', ${TOKEN_B}, now() + interval '5 minutes', ${EPOCH})`);
  await db.execute(sql`
    insert into hoko.template_propagation_items
      (id, run_id, local_order_id, status, frozen_mode, from_version)
    values (${ITEM_B1}::uuid, ${RUN_B}::uuid, ${ORDER_1}::uuid, 'pending', 'amend', 3)`);
}

async function itemRow(
  id: string,
): Promise<{ status: string; error: string | null }> {
  const rows = await (db as NonNullable<typeof db>).execute(
    sql`select status, error from hoko.template_propagation_items where id = ${id}::uuid`,
  );
  const r = [...rows][0] as { status: string; error: string | null };
  return r;
}

async function runStatus(id: string): Promise<string> {
  const rows = await (db as NonNullable<typeof db>).execute(
    sql`select status from hoko.template_propagations where id = ${id}::uuid`,
  );
  return String(([...rows][0] as { status: string }).status);
}

/**
 * Creates a new run to take the slot — success proves the old run no longer
 * occupies `..._active_uq`
 */
async function insertFreshRun(templateId: string): Promise<void> {
  await (db as NonNullable<typeof db>).execute(sql`
    insert into hoko.template_propagations
      (user_id, template_id, from_version, to_version, target_rules, status)
    values (${USER}::uuid, ${templateId}::uuid, 4, 5,
            ${JSON.stringify({ name: 'next', mode: 'pro', scope: 'option', breakevenAfterTp: false })}::jsonb,
            'pending')`);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
});

afterAll(async () => {
  if (!DB_UP) return;
  await cleanup();
});

describe.skipIf(!DB_UP)(
  'propagation run · terminal state persistence and slot release (real DB)',
  () => {
    test('pre-skipped (exchange-side attached) is written into item rows by the worker', async () => {
      const wrote = await persistItemOutcome(db as NonNullable<typeof db>, {
        itemId: ITEM_A1,
        leaseToken: TOKEN_A,
        epoch: EPOCH,
        // The domain layer rejected this one before entering the transaction,
        // hence no persisted
        outcome: { status: 'skipped', error: 'exchange_attached_tpsl' },
      });
      expect(wrote).toBe(true);
      expect(await itemRow(ITEM_A1)).toEqual({
        status: 'skipped',
        error: 'exchange_attached_tpsl',
      });
    });

    test('fencing: mismatched token/epoch cannot modify the row (an old owner waking up may not write again)', async () => {
      const wrote = await persistItemOutcome(db as NonNullable<typeof db>, {
        itemId: ITEM_A2,
        leaseToken: 'stale-token',
        epoch: EPOCH,
        outcome: { status: 'failed', error: 'should_not_land' },
      });
      expect(wrote).toBe(false);
      expect((await itemRow(ITEM_A2)).status).toBe('pending');
    });

    test('source_changed: the domain layer persists it itself in the in-lock transaction (persisted)', async () => {
      const outcome = await applyPropagationItem(
        db as NonNullable<typeof db>,
        {
          // Locks are injected at this layer; this test verifies DB effects, so
          // let it through
          withLocks: async (_a: unknown, fn: () => Promise<unknown>) => ({
            acquired: true,
            value: await fn(),
          }),
          planLegs: async () => ({
            specs: [
              {
                kind: 'tp',
                trigger: {
                  source: 'premium',
                  direction: 'risesTo',
                  price: '0.03',
                },
                execution: { type: 'market' },
                ratioPct: '100',
                anchorPremium: '0.02',
              },
            ],
          }),
          newClientOrderId: () => 'testproprunx',
        } as never,
        {
          runId: RUN_A,
          localOrderId: ORDER_2,
          itemId: ITEM_A2,
          toVersion: 4,
          targetRules: { breakevenAfterTp: false },
          frozenMode: 'amend',
          // This order has no active legs, so the recomputed fingerprint must
          // differ from the frozen value = changed after the run was created
          sourceSpecHash: 'frozen-hash-that-no-longer-matches',
          fence: { leaseToken: TOKEN_A, epoch: EPOCH },
        },
      );
      expect(outcome).toMatchObject({
        status: 'skipped',
        error: 'source_changed',
        persisted: true,
      });
      expect(await itemRow(ITEM_A2)).toEqual({
        status: 'skipped',
        error: 'source_changed',
      });
    });

    test('all items skipped → run converges to done, and the slot is reusable immediately', async () => {
      const final = await finalizeRun(db as NonNullable<typeof db>, {
        runId: RUN_A,
        leaseToken: TOKEN_A,
        epoch: EPOCH,
      });
      expect(final?.status).toBe('done');
      expect(final?.counts).toEqual({ skipped: 2 });
      expect(await runStatus(RUN_A)).toBe('done');
      // This line is the blocker's **final check**: after done, the unique index
      // no longer blocks a new run
      await insertFreshRun(TPL_A);
    });

    test('runs with pending items → partial, and keep the slot (slot-holding set = retryable set)', async () => {
      const final = await finalizeRun(db as NonNullable<typeof db>, {
        runId: RUN_B,
        leaseToken: TOKEN_B,
        epoch: EPOCH,
      });
      expect(final?.status).toBe('partial');
      expect(await runStatus(RUN_B)).toBe('partial');
      // partial is still one of the three active states → a new run must be
      // blocked by the unique index
      await expect(insertFreshRun(TPL_B)).rejects.toThrow();
    });
  },
);
