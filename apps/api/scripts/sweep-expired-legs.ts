/**
 * One-off: close out conditional orders whose **contract has expired** as
 * `expired` via the monitor's existing path (Issue #553): calls
 * `ConditionalOrderMonitor.pollRow` row by row; its first section is
 * "`expiresAt <= now` and not triggered → notify + finalize", so expired rows
 * never reach the market-data evaluation after it.
 *
 * ## Why it's needed
 * In production engine polls every 3s, so something is always scanning; the
 * **local dev DB** is only scanned during the few minutes engine is running,
 * and smoke scripts each drive ttlScan / the executor, never poll — so when
 * checking leftovers during the 2026-09-26 release smoke test, the OKX smoke
 * account still had 12 option legs created 09-03 / 09-19 that expired 09-25
 * (engine last touched them on 09-21).
 *
 * ## Why not a full poll() round, and why not start engine
 * The first version called the private `poll()` directly; a dry run found 6
 * **unexpired** active legs from other accounts sitting in the DB at the same
 * time — a full poll round would really evaluate them against live market
 * data; starting the whole engine would additionally spin up chasing, copy
 * trading and liquidation alerts. So only expired rows are fed to `pollRow`,
 * each row only takes the close-out branch, and not a single unexpired leg is
 * touched (the dry run lists them but doesn't touch them).
 *
 * Usage:
 *   cd apps/api && bun --env-file=../../.env run scripts/sweep-expired-legs.ts --dry-run
 *   cd apps/api && bun --env-file=../../.env run scripts/sweep-expired-legs.ts [--account=<uuid>]
 */
import { schema } from '@hoko/db';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import { ConditionalOrderMonitor } from '../../engine/src/conditional-orders/monitor';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { db } from '../src/lib/db';

const DRY = process.argv.includes('--dry-run');
const ACCOUNT = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const { conditionalOrders } = schema;
const LIVE = ['pending', 'active', 'triggered'] as const;

const live = await db.query.conditionalOrders.findMany({
  where: and(
    inArray(conditionalOrders.status, [...LIVE]),
    ...(ACCOUNT ? [eq(conditionalOrders.exchangeAccountId, ACCOUNT)] : []),
  ),
});
const now = Date.now();
const expired = live.filter(
  (r) =>
    r.expiresAt && r.expiresAt.getTime() <= now && r.status !== 'triggered',
);
const unexpired = live.filter((r) => !expired.includes(r));
console.log(
  `活跃腿 ${live.length} 条：到期 ${expired.length} / 未到期 ${unexpired.length}`,
);
for (const r of expired) {
  console.log(
    `  到期 ${r.id.slice(0, 8)} acct=${r.exchangeAccountId.slice(0, 8)} ${r.symbol} ${r.kind} ${r.status} expires=${r.expiresAt?.toISOString()} err=${r.error ?? '-'}`,
  );
}
for (const r of unexpired) {
  console.log(
    `  · 未到期，不碰 ${r.id.slice(0, 8)} acct=${r.exchangeAccountId.slice(0, 8)} ${r.symbol} ${r.kind} ${r.status}`,
  );
}
if (DRY) {
  console.log('\n--dry-run：不动库');
  process.exit(0);
}
const monitor = new ConditionalOrderMonitor(
  new PriceBus(),
  new ConditionalExecutor(),
);
type Row = (typeof expired)[number];
type Account = NonNullable<
  Awaited<ReturnType<typeof db.query.exchangeAccounts.findFirst>>
>;
/**
 * pollRow is a private method: the expiry close-out at its start is exactly
 * the path to take; bypassing it would mean writing a second copy
 */
const pollRow = (row: Row, account: Account, now: number): Promise<void> =>
  (
    monitor as unknown as {
      pollRow(r: Row, a: Account, n: number): Promise<void>;
    }
  ).pollRow(row, account, now);
const t0 = Date.now();
for (const row of expired) {
  const account = await db.query.exchangeAccounts.findFirst({
    where: eq(schema.exchangeAccounts.id, row.exchangeAccountId),
  });
  if (!account) {
    console.log(`  ✗ ${row.id.slice(0, 8)} 账户行不存在，跳过`);
    continue;
  }
  await pollRow(row, account, Date.now());
}
console.log(`\n逐行收口 ${expired.length} 条，${Date.now() - t0}ms`);

const after = await db.query.conditionalOrders.findMany({
  where: inArray(
    conditionalOrders.id,
    expired.map((r) => r.id),
  ),
  columns: { id: true, status: true, error: true, updatedAt: true },
});
let bad = 0;
for (const r of after) {
  const ok = r.status === 'expired';
  if (!ok) bad += 1;
  console.log(
    `  ${ok ? '✅' : '❌'} ${r.id.slice(0, 8)} → ${r.status} err=${r.error ?? '-'}`,
  );
}
const notes = await db.execute(sql`
  select category, count(*) as n from hoko.notifications
   where created_at >= ${new Date(t0).toISOString()}::timestamptz
   group by category`);
console.log(`本轮新增通知：${JSON.stringify([...notes])}`);
const stillLive = await db.query.conditionalOrders.findMany({
  where: and(
    inArray(conditionalOrders.status, [...LIVE]),
    lte(conditionalOrders.expiresAt, new Date()),
  ),
  columns: { id: true },
});
console.log(`仍在活跃集里的到期腿：${stillLive.length}`);
console.log(
  `\n=== ${bad === 0 && stillLive.length === 0 ? '收口完成' : `${bad} 条没收口`} ===`,
);
process.exit(bad || stillLive.length ? 1 : 0);
