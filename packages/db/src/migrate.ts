/**
 * Applies the migrations in packages/db/drizzle under a Postgres advisory
 * lock, and reports which ones a database still lacks (#2106, epic #2103).
 *
 * Why not `drizzle-kit migrate` (what `bun run db:migrate` runs): it takes no
 * lock. Prebuilt images start a migration from every replica, a k8s Job, an
 * ECS task or the api itself (HOKO_MIGRATE_ON_START); two of them at once
 * would both see a migration as pending, both run it, and the slower one fail
 * halfway through on objects the faster one just created. With the lock the
 * second waits, then finds nothing pending.
 *
 * The lock and the migration must share one session (an advisory lock
 * belongs to the connection that took it), hence a client with max: 1 that
 * nothing else uses. The bookkeeping is drizzle's own migrator's — the same
 * table, hashes and order as `drizzle-kit migrate` — so databases migrated
 * either way stay interchangeable.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

/**
 * pg_advisory_lock key, one bigint for "Hoko schema migration". Arbitrary
 * but fixed: every process migrating this database must use the same one.
 */
export const MIGRATION_LOCK_KEY = 0x484f4b4f_4d494721n; // 'HOKOMIG!'

export const DEFAULT_MIGRATIONS_FOLDER = fileURLToPath(
  new URL('../drizzle', import.meta.url),
);

export interface MigrationTarget {
  /** Default: packages/db/drizzle */
  migrationsFolder?: string;
  /** Defaults match drizzle-kit's: drizzle.__drizzle_migrations */
  migrationsSchema?: string;
  migrationsTable?: string;
  /** Default: MIGRATION_LOCK_KEY; tests use their own */
  lockKey?: bigint;
}

function resolved(t: MigrationTarget) {
  return {
    migrationsFolder: t.migrationsFolder ?? DEFAULT_MIGRATIONS_FOLDER,
    migrationsSchema: t.migrationsSchema ?? 'drizzle',
    migrationsTable: t.migrationsTable ?? '__drizzle_migrations',
    lockKey: t.lockKey ?? MIGRATION_LOCK_KEY,
  };
}

/**
 * Migrations in the folder newer than the newest one the database recorded:
 * the same comparison drizzle's migrator makes before applying them.
 */
export async function pendingMigrations(
  url: string,
  target: MigrationTarget = {},
): Promise<string[]> {
  const t = resolved(target);
  const files = readMigrationFiles({ migrationsFolder: t.migrationsFolder });
  const tags = journalTags(t.migrationsFolder);
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const [table] = await sql<{ exists: boolean }[]>`
      select to_regclass(${`${t.migrationsSchema}.${t.migrationsTable}`}) is not null as exists`;
    let last = -1;
    if (table?.exists) {
      const [row] = await sql<{ created_at: string | null }[]>`
        select max(created_at)::text as created_at
        from ${sql(t.migrationsSchema)}.${sql(t.migrationsTable)}`;
      if (row?.created_at) last = Number(row.created_at);
    }
    return files.flatMap((m, i) =>
      m.folderMillis > last ? [tags[i] ?? String(m.folderMillis)] : [],
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Applies the pending migrations, one process at a time. */
export async function migrateWithLock(
  url: string,
  target: MigrationTarget = {},
): Promise<void> {
  const t = resolved(target);
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql`select pg_advisory_lock(${t.lockKey.toString()}::bigint)`;
    try {
      await migrate(drizzle(sql), {
        migrationsFolder: t.migrationsFolder,
        migrationsSchema: t.migrationsSchema,
        migrationsTable: t.migrationsTable,
      });
    } finally {
      await sql`select pg_advisory_unlock(${t.lockKey.toString()}::bigint)`;
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function journalTags(folder: string): string[] {
  const journal = JSON.parse(
    readFileSync(`${folder}/meta/_journal.json`, 'utf8'),
  ) as { entries: { tag: string }[] };
  return journal.entries.map((e) => e.tag);
}
