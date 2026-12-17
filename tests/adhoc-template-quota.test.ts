/**
 * **Real-DB** cases for the one-off strategy 24h quota (Issue #468); the
 * whole group skips when the DB is unreachable.
 *
 * Quota correctness rests on two things only a real DB can verify:
 * - Counting basis: count only "own, adhoc, within 24h, not soft-deleted" —
 *   counting one category too many (regular strategies, other users' rows,
 *   old rows from before 24h) puts normal users at the cap by mistake;
 *   counting one too few means the cap doesn't work;
 * - Query plan: the count runs inside a per-user advisory lock, and the
 *   predicate must land on `tpsl_templates_user_adhoc_created_idx`. A skewed
 *   predicate still returns the right result; only EXPLAIN shows it has
 *   fallen back to a seq scan.
 *
 * Lives in the root tests/ rather than next to api: the real-DB probe and
 * hard-fail switch (infra.ts) are here. Fixtures use fixed uuids and
 * `privy_did='test:adhoc-quota*'`, cleared before and after.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import {
  adhocQuotaExhausted,
  MAX_ADHOC_TEMPLATES_PER_24H,
  recentAdhocCountQuery,
} from '../apps/api/src/lib/adhoc-template-quota';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'adhoc-template-quota',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '一次性策略配额的真库测试',
});

const USER = '00000000-0000-4000-8000-0000000004a1';
const OTHER = '00000000-0000-4000-8000-0000000004a2';

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.tpsl_templates where user_id in (${USER}::uuid, ${OTHER}::uuid)`,
  );
  await db.execute(
    sql`delete from hoko.users where id in (${USER}::uuid, ${OTHER}::uuid)`,
  );
}

/** Insert n rows; createdAgo is interval text relative to the DB clock */
async function insertRows(opts: {
  user: string;
  n: number;
  adhoc: boolean;
  createdAgo?: string;
  deleted?: boolean;
}): Promise<void> {
  if (!db) return;
  const ago = opts.createdAgo ?? '0 seconds';
  await db.execute(sql`
    insert into hoko.tpsl_templates
      (user_id, name, scope, mode, adhoc, created_at, deleted_at)
    select ${opts.user}::uuid, 'test-adhoc-quota', 'perp', 'all', ${opts.adhoc},
           now() - ${ago}::interval,
           ${opts.deleted ? sql`now()` : sql`null`}
      from generate_series(1, ${opts.n})`);
}

async function exhausted(limit: number): Promise<boolean> {
  if (!db) throw new Error('unreachable');
  return db.transaction((tx) => adhocQuotaExhausted(tx, USER, limit));
}

beforeAll(async () => {
  if (!DB_UP || !db) return;
  await cleanup();
  await db.execute(
    testUsersInsert(
      { id: USER, privyDid: 'test:adhoc-quota' },
      { id: OTHER, privyDid: 'test:adhoc-quota-other' },
    ),
  );
});

afterAll(async () => {
  await cleanup();
});

describe('ad-hoc strategy quota basis', () => {
  // The cap is a gate against deliberate DB flooding, not against normal
  // order placement: lowering it to regular trading volume hurts real users
  test('the cap is far above normal manual order volume', () => {
    expect(MAX_ADHOC_TEMPLATES_PER_24H).toBeGreaterThanOrEqual(100);
  });
});

describe.skipIf(!DB_UP)('ad-hoc strategy 24h quota (real DB)', () => {
  test('counts only rows owned by the user, adhoc, within 24h, not soft-deleted', async () => {
    // The four categories that must not count: regular strategies / other
    // users' one-off strategies / ones from 25h ago / soft-deleted ones
    await insertRows({ user: USER, n: 5, adhoc: false });
    await insertRows({ user: OTHER, n: 5, adhoc: true });
    await insertRows({ user: USER, n: 5, adhoc: true, createdAgo: '25 hours' });
    await insertRows({ user: USER, n: 5, adhoc: true, deleted: true });
    expect(await exhausted(1)).toBe(false);

    // The ones that count: 23h old + just created, 3 rows in total — full at
    // 3, not yet at 4
    await insertRows({ user: USER, n: 2, adhoc: true, createdAgo: '23 hours' });
    await insertRows({ user: USER, n: 1, adhoc: true });
    expect(await exhausted(4)).toBe(false);
    expect(await exhausted(3)).toBe(true);
    // Six real-DB round trips; on a busy machine (parallel typecheck) this
    // exceeds the default 5 seconds
  }, 20_000);

  test('the count query uses tpsl_templates_user_adhoc_created_idx', async () => {
    if (!db) throw new Error('unreachable');
    const plan = await db.transaction(async (tx) => {
      // The test DB has few rows, so the planner prefers a seq scan; only if
      // the index still goes unused with seq scans off do the predicate and
      // index truly mismatch
      await tx.execute(sql`set local enable_seqscan = off`);
      const q = recentAdhocCountQuery(tx, USER).toSQL();
      let text = q.sql;
      // Params are only uuids and booleans; inline them as literals before
      // EXPLAIN (EXPLAIN doesn't take bound parameters)
      q.params.forEach((p, i) => {
        const lit = typeof p === 'boolean' ? String(p) : `'${String(p)}'`;
        text = text.replace(new RegExp(`\\$${i + 1}(?!\\d)`), lit);
      });
      const rows = await tx.execute(sql.raw(`explain ${text}`));
      return (rows as unknown as Record<string, string>[])
        .map((r) => r['QUERY PLAN'])
        .join('\n');
    });
    expect(plan).toContain('tpsl_templates_user_adhoc_created_idx');
  }, 20_000);
});
