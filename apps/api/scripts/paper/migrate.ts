/**
 * Schema migrations for a paper deployment (#2106, epic #2103): what the
 * server image runs as `migrate`, a k8s Job, an ECS task, or the api before
 * it starts (HOKO_MIGRATE_ON_START=1).
 *
 *   bun apps/api/scripts/paper/migrate.ts           # migrate, then stamp the database 'paper'
 *   bun apps/api/scripts/paper/migrate.ts --check   # exit 3 when migrations are pending
 *
 * Migrating takes the advisory lock in @hoko/db/migrate, so any number of
 * these may start at once; the stamp is check-instance.ts' `--stamp paper`
 * (same refusals: never on a database with users, never over another
 * stamp). `--check` is what api / engine run first in the image: starting
 * new code on an older schema fails later and less clearly than refusing to
 * start.
 *
 * Exit codes: 0 done / nothing pending, 1 refused or failed, 2 usage,
 * 3 (`--check`) migrations pending. DATABASE_URL from the environment, or
 * the repository's root .env when run from a checkout.
 */

import { createDb } from '@hoko/db';
import { migrateWithLock, pendingMigrations } from '@hoko/db/migrate';
import { checkInstance, loadRootDotenv } from './check-instance';

const USAGE = '用法：bun apps/api/scripts/paper/migrate.ts [--check]';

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
  await migrateWithLock(url);
  const db = createDb(url, { max: 1 });
  try {
    const result = await checkInstance(db, 'paper');
    if (!result.ok) {
      console.error(`[migrate] ${result.reason}`);
      return 1;
    }
    console.error(
      `[migrate] 完成；实例身份 ${result.kind}${result.stamped ? '（本次盖章）' : ''}`,
    );
    return 0;
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
