/**
 * The instance stamp tool (#1903, apps/api/scripts/paper/check-instance.ts):
 * deploy scripts trust its one-word stdout, and an operator trusts
 * `--stamp` not to stamp the wrong database.
 *
 * - `planStamp` is pinned as a pure table, including the one branch the
 *   real-DB group cannot reach: "unstamped and empty → stamp paper" would
 *   need an empty `hoko.users`, and the dev database is shared (the DB
 *   role has no CREATEDB for a throwaway one).
 * - Real-DB cases run inside a rolled-back transaction: stamping the
 *   shared dev database `hoko` would change what every process on it
 *   reads at boot.
 * - The CLI is spawned only for arguments it rejects before connecting,
 *   plus one plain read (no `--stamp`).
 */
import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { instanceIdentity } from '@hoko/db/paper';
import { sql } from 'drizzle-orm';
import {
  checkInstance,
  type DataCounts,
  planStamp,
} from '../apps/api/scripts/paper/check-instance';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const SCRIPT = resolve(
  import.meta.dir,
  '../apps/api/scripts/paper/check-instance.ts',
);

const EMPTY: DataCounts = { users: 0, nonPaperAccounts: 0 };
const USED: DataCounts = { users: 3, nonPaperAccounts: 2 };
const UNSTAMPED = { kind: 'live', stamped: false } as const;
const PAPER = { kind: 'paper', stamped: true } as const;
const LIVE = { kind: 'live', stamped: true } as const;

describe('planStamp (pure)', () => {
  test('no --stamp only reports, whatever the data', () => {
    expect(planStamp(UNSTAMPED, undefined, USED)).toEqual({
      action: 'none',
      kind: 'unstamped',
    });
    expect(planStamp(PAPER, undefined, EMPTY)).toEqual({
      action: 'none',
      kind: 'paper',
    });
    expect(planStamp(LIVE, undefined, EMPTY)).toEqual({
      action: 'none',
      kind: 'live',
    });
  });

  test('unstamped + empty: paper and live both stamp', () => {
    expect(planStamp(UNSTAMPED, 'paper', EMPTY)).toEqual({
      action: 'stamp',
      kind: 'paper',
    });
    expect(planStamp(UNSTAMPED, 'live', EMPTY)).toEqual({
      action: 'stamp',
      kind: 'live',
    });
  });

  test('unstamped + any user: paper refused, live still stamps', () => {
    const p = planStamp(UNSTAMPED, 'paper', USED);
    expect(p.action).toBe('refuse');
    if (p.action === 'refuse') {
      expect(p.reason).toContain('hoko.users 有 3 行');
      expect(p.reason).toContain('exchange_accounts 有 2 行');
    }
    // A user without non-paper accounts is still refused: the rule is
    // "never had a user", not "looks like paper"
    expect(
      planStamp(UNSTAMPED, 'paper', { users: 1, nonPaperAccounts: 0 }).action,
    ).toBe('refuse');
    expect(planStamp(UNSTAMPED, 'live', USED)).toEqual({
      action: 'stamp',
      kind: 'live',
    });
  });

  test('an existing stamp: same = no-op, different = refused', () => {
    expect(planStamp(PAPER, 'paper', USED)).toEqual({
      action: 'none',
      kind: 'paper',
    });
    expect(planStamp(LIVE, 'live', USED)).toEqual({
      action: 'none',
      kind: 'live',
    });
    expect(planStamp(PAPER, 'live', EMPTY).action).toBe('refuse');
    expect(planStamp(LIVE, 'paper', EMPTY).action).toBe('refuse');
  });
});

describe('check-instance CLI arguments (no database touched)', () => {
  test.each([
    [['--stamp']],
    [['--stamp', 'staging']],
    [['--stamp=paperx']],
    [['paper']],
    [['--stamp', 'paper', '--force']],
  ])('%p → exit 2', (args) => {
    const r = Bun.spawnSync(['bun', SCRIPT, ...args], {
      env: { ...process.env, DATABASE_URL: 'postgres://nobody@127.0.0.1:1/x' },
    });
    expect(r.exitCode).toBe(2);
    expect(r.stdout.toString()).toBe('');
  });
});

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'paper-check-instance',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '身份戳工具 check-instance 的真库用例',
});

/** Id owned by this file */
const USER = '00000000-0000-4000-8000-000000190301';

describe.skipIf(!DB_UP)('check-instance on a real database (#1903)', () => {
  test('read / refuse / stamp, all inside a rolled-back transaction', async () => {
    if (!db) throw new Error('db unavailable');
    const rollback = new Error('rollback');
    await expect(
      db.transaction(async (tx) => {
        // Whatever the dev database carries: start unstamped, with at
        // least one user
        await tx.delete(instanceIdentity);
        await tx.execute(
          testUsersInsert({ id: USER, privyDid: 'test:1903-check-instance' }),
        );

        expect(await checkInstance(tx)).toEqual({
          ok: true,
          kind: 'unstamped',
          stamped: false,
        });

        const refused = await checkInstance(tx, 'paper');
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.reason).toContain('hoko.users');
        // The refusal wrote nothing
        expect(await tx.select().from(instanceIdentity)).toEqual([]);

        expect(await checkInstance(tx, 'live')).toEqual({
          ok: true,
          kind: 'live',
          stamped: true,
        });
        expect(await checkInstance(tx)).toEqual({
          ok: true,
          kind: 'live',
          stamped: false,
        });
        // Same stamp again: no-op
        expect(await checkInstance(tx, 'live')).toEqual({
          ok: true,
          kind: 'live',
          stamped: false,
        });
        const flip = await checkInstance(tx, 'paper');
        expect(flip.ok).toBe(false);
        if (!flip.ok) expect(flip.reason).toContain("已盖章为 'live'");

        // A paper stamp (written directly: planStamp's empty branch is
        // covered above) reads back as `paper` and refuses `live`
        await tx.delete(instanceIdentity);
        await tx.insert(instanceIdentity).values({ kind: 'paper' });
        expect(await checkInstance(tx)).toEqual({
          ok: true,
          kind: 'paper',
          stamped: false,
        });
        expect((await checkInstance(tx, 'live')).ok).toBe(false);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  test('a plain read prints exactly one word on stdout', () => {
    const r = Bun.spawnSync(['bun', SCRIPT], { env: process.env });
    expect(r.exitCode).toBe(0);
    expect(['paper', 'live', 'unstamped']).toContain(
      r.stdout.toString().trim(),
    );
    expect(r.stdout.toString().trim().split('\n')).toHaveLength(1);
  });
});
