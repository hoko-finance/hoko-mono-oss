/**
 * packages/db/src/migrate.ts against a real database (#2106): concurrent
 * migrations from several replicas must apply each migration once and all
 * succeed. Runs on a throwaway migrations folder and schema of its own, never
 * on hoko's migrations or bookkeeping.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateWithLock, pendingMigrations } from '@hoko/db/migrate';
import { createDb } from '../packages/db/src/client';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const probe = DATABASE_URL
  ? createDb(DATABASE_URL, { max: 1 }).$client
  : undefined;

const DB_UP = await infraUp({
  tag: 'db-migrate-lock',
  probe: probe ? () => probe`select 1` : undefined,
  what: 'DATABASE_URL',
  group: '带咨询锁的迁移',
});

const schema = `hoko_test_migrate_${process.pid}_${Date.now()}`;
const folder = mkdtempSync(join(tmpdir(), 'hoko-migrate-'));
mkdirSync(join(folder, 'meta'));
const entries = [
  {
    tag: '0000_first',
    sql: `CREATE TABLE "${schema}"."runs" ("n" integer);--> statement-breakpoint
INSERT INTO "${schema}"."runs" VALUES (1);`,
  },
  {
    tag: '0001_second',
    sql: `INSERT INTO "${schema}"."runs" VALUES (2);`,
  },
];
writeFileSync(
  join(folder, 'meta/_journal.json'),
  JSON.stringify({
    version: '7',
    dialect: 'postgresql',
    entries: entries.map((e, idx) => ({
      idx,
      version: '7',
      when: 1_700_000_000_000 + idx,
      tag: e.tag,
      breakpoints: true,
    })),
  }),
);
for (const e of entries) writeFileSync(join(folder, `${e.tag}.sql`), e.sql);

const target = {
  migrationsFolder: folder,
  migrationsSchema: schema,
  migrationsTable: 'migrations',
  // Own key: never waits on, or blocks, a real hoko migration
  lockKey: BigInt(process.pid) * 1_000_003n,
};

afterAll(async () => {
  rmSync(folder, { recursive: true, force: true });
  if (probe) {
    await probe.unsafe(
      `SET client_min_messages = warning; DROP SCHEMA IF EXISTS "${schema}" CASCADE`,
    );
    await probe.end({ timeout: 5 });
  }
});

describe.skipIf(!DB_UP)('migrateWithLock', () => {
  test('a fresh database lists every migration as pending', async () => {
    expect(await pendingMigrations(DATABASE_URL ?? '', target)).toEqual([
      '0000_first',
      '0001_second',
    ]);
  });

  test('five concurrent runs all succeed and apply each migration once', async () => {
    const runs = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        migrateWithLock(DATABASE_URL ?? '', target),
      ),
    );
    expect(runs.map((r) => r.status)).toEqual(new Array(5).fill('fulfilled'));
    const rows = await probe?.unsafe(
      `SELECT n FROM "${schema}"."runs" ORDER BY n`,
    );
    expect(rows?.map((r) => r.n)).toEqual([1, 2]);
    expect(await pendingMigrations(DATABASE_URL ?? '', target)).toEqual([]);
  });
});
