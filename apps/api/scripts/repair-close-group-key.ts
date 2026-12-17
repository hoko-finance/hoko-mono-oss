/**
 * Rewrites `position_lot_closes.close_group_key` rows whose stored key no
 * longer matches the key recomputed from their evidence columns — the rows
 * that make `db:smoke`'s 0052 check ("close_group_key 与按凭据重算的归组键逐行
 * 一致") fail.
 *
 * Where they come from: the settlement upgrade of reconcile write-offs and the
 * "unattributable" repair used to change evidence (`settlement_id`,
 * `close_order_id`) without touching the key. Both now refresh it in the same
 * UPDATE; this script fixes what they left behind (prod on 2026-11-05: 5 rows,
 * `x:` stored vs `o:` recomputed, from the 10-28 attribution repairs). The
 * key only steers how the review groups rows into "one close action";
 * nothing in the trading path reads it.
 *
 * Default is a dry run: prints the per-tier breakdown and the rows, writes
 * nothing. `--execute` rewrites them. Production additionally needs
 * `--allow-prod`, and any write needs `--confirm-host=<host>`
 * (../lib/db-target-guard.ts). Doesn't decrypt anything, so it doesn't go
 * through script-accounts.ts.
 *
 *   bun apps/api/scripts/repair-close-group-key.ts
 *   bun --env-file=.env.prod apps/api/scripts/repair-close-group-key.ts --execute --allow-prod --confirm-host=<host>
 *
 * Afterwards `bun run db:smoke:prod` should pass the 0052 check again.
 */
import {
  closeGroupKeyDrift,
  closeGroupKeyDriftRows,
  repairCloseGroupKeys,
} from '../src/lib/close-group-key-repair';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { guardDbTarget } from './lib/db-target-guard';

const EXECUTE = process.argv.includes('--execute');
const target = guardDbTarget({ url: env.DATABASE_URL, write: EXECUTE });
console.log(
  `目标库：${target.label}${target.isProd ? '（生产）' : ''}${EXECUTE ? '' : '  （dry-run，不写入）'}`,
);

const buckets = await closeGroupKeyDrift(db);
const total = buckets.reduce((n, b) => n + b.n, 0);
if (total === 0) {
  console.log('没有不一致的 close_group_key 行，无需修复');
  process.exit(0);
}
console.log(`不一致 ${total} 行：`);
for (const b of buckets) {
  console.log(
    `  ${b.storedTier} → ${b.recomputedTier}  close_kind=${b.closeKind.padEnd(10)} ${b.n} 行`,
  );
}
const rows = await closeGroupKeyDriftRows(db);
console.log(`\n明细（最多 ${rows.length} 行）：`);
for (const r of rows) {
  console.log(
    `  ${r.id}  ${r.closedAt}  ${r.symbol.padEnd(22)} ${r.closeKind.padEnd(10)} ${r.stored}  →  ${r.recomputed}`,
  );
}

if (!EXECUTE) {
  console.log(
    '\n加 --execute 写入（生产库另加 --allow-prod，写入要 --confirm-host=<host>）',
  );
  process.exit(0);
}
const changed = await repairCloseGroupKeys(db);
console.log(`\n已改写 ${changed} 行`);
const left = await closeGroupKeyDrift(db);
if (left.length > 0) {
  console.error(
    `仍有 ${left.reduce((n, b) => n + b.n, 0)} 行不一致（写入期间有新的漂移？再跑一次）`,
  );
  process.exit(1);
}
console.log('复查：0 行不一致 ✓');
process.exit(0);
