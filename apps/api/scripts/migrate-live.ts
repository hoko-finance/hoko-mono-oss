/**
 * Schema migrations for a LIVE deployment of the docker stack (#2376): what
 * the full edition's server image runs as `migrate` when HOKO_PAPER is not
 * set. The paper counterpart is paper/migrate.ts, which also stamps.
 *
 *   bun apps/api/scripts/migrate-live.ts           # migrate, then refuse a paper-stamped database
 *   bun apps/api/scripts/migrate-live.ts --check   # exit 3 when migrations are pending
 *
 * Why a script of its own rather than `bun run db:migrate`: drizzle-kit
 * takes no lock (two containers starting at once would race), and nothing
 * would notice a live stack pointed at the paper database. The live
 * database is never stamped (packages/paper-venue/src/instance.ts: an
 * unstamped database reads as live, and auto-stamping defeats the check),
 * so the one thing to check here is that it does not carry the `paper`
 * stamp — a live engine on it would trade real keys against fake positions.
 * api and engine refuse that at boot too; failing in `migrate` stops the
 * stack before either starts, with the reason in one place.
 *
 * Lives directly under scripts/ (not scripts/paper/) on purpose: the
 * paper-only export drops `apps/api/scripts/*.ts`, and that edition has no
 * live stack to migrate.
 *
 * Exit codes: 0 done / nothing pending, 1 refused or failed, 2 usage,
 * 3 (`--check`) migrations pending. DATABASE_URL from the environment, or
 * the repository's root .env when run from a checkout.
 */

import { createDb } from '@hoko/db';
import { migrateWithLock, pendingMigrations } from '@hoko/db/migrate';
import { readInstanceKind } from '@hoko/paper-venue';
import { loadRootDotenv } from './paper/check-instance';

const USAGE = '用法：bun apps/api/scripts/migrate-live.ts [--check]';

async function main(argv: string[]): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.error(USAGE);
    return 0;
  }
  const check = argv.length === 1 && argv[0] === '--check';
  if (argv.length && !check) {
    console.error(`参数不对：${argv.join(' ')}\n${USAGE}`);
    return 2;
  }
  loadRootDotenv();
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('[migrate] DATABASE_URL 未设置');
    return 2;
  }

  if (check) {
    const pending = await pendingMigrations(url);
    if (pending.length === 0) return 0;
    console.error(
      `[migrate] 数据库缺 ${pending.length} 个迁移（${pending.at(-1)} 等）：先跑 migrate（或设 HOKO_MIGRATE_ON_START=1）`,
    );
    return 3;
  }

  const before = await pendingMigrations(url);
  console.error(
    before.length
      ? `[migrate] 待执行 ${before.length} 个迁移，取锁中`
      : '[migrate] 没有待执行的迁移',
  );
  // Migrate first: on a fresh database the identity table does not exist
  // yet. The migrations are the same for both kinds, so running them on a
  // database that turns out to be paper changes nothing it would not get
  // from its own migrate.
  await migrateWithLock(url);
  const db = createDb(url, { max: 1 });
  try {
    const reading = await readInstanceKind(db);
    if (reading.kind === 'paper') {
      console.error(
        "[migrate] 这个库盖的是 'paper' 戳：拒绝把实盘 api / engine 接到模拟交易的库上（检查 DATABASE_URL）",
      );
      return 1;
    }
    console.error('[migrate] 完成；实例身份 live（实盘库不盖戳）');
    return 0;
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
