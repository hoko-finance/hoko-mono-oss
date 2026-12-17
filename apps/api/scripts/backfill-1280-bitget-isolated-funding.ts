/**
 * One-off backfill: correct Bitget isolated funding rows stored as 0 (#1280).
 *
 * ## Background
 * Bitget books isolated funding against the position margin: the financial
 * record's `amount` is always "0" and the fee is in `positionAmount`. The
 * adapter read only `amount`, so every isolated funding fee landed in
 * `funding_payments` as 0. The adapter is fixed, but sync inserts with
 * `onConflictDoNothing` on `(exchange_account_id, exchange_record_id)`, so
 * rows already stored are never corrected by later syncs.
 *
 * ## Why re-fetch and update, not delete and let sync refill
 * Sync only looks back 7 days; a deleted row older than that never comes
 * back, and the review page would read "never paid" for it. Bitget keeps
 * financial records for 90 days, so this script re-reads the whole range of
 * the zero rows through the (fixed) adapter and updates `amount` by record
 * id — nothing is deleted.
 *
 * ## What it does, per named account
 * 1. Lists the account's rows with `amount = 0`;
 * 2. re-reads funding history from just before the oldest of them
 *    (`getFundingHistory`, read-only; clamped to Bitget's 90-day retention);
 * 3. for each zero row whose record id comes back non-zero, updates
 *    `amount` (guarded by `amount = 0`, so reruns are no-ops). Rows not
 *    found (past retention, or genuinely zero and so skipped by the adapter)
 *    are left as they are and counted.
 *
 * ## Safety
 * - accounts must be named (`--account`; candidates via
 *   `scripts/list-accounts.ts`), live rows need `--allow-live`, the
 *   production DB needs `--allow-prod` (scripts/lib/script-accounts.ts);
 * - dry-run by default (exchange reads happen, no DB writes); writes need
 *   `--apply --confirm-host=<host>` (./lib/db-target-guard.ts).
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-1280-bitget-isolated-funding.ts --account=<id>
 *   bun --env-file=../../.env run scripts/backfill-1280-bitget-isolated-funding.ts --account=<id> --apply --confirm-host=localhost
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { and, eq, sql } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { guardDbTarget } from './lib/db-target-guard';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/backfill-1280-bitget-isolated-funding.ts --account=<id>[,<id>…] [--allow-live] [--apply --confirm-host=<host>]';

const APPLY = process.argv.includes('--apply');
const accounts = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['bitget'],
});
const target = guardDbTarget({ url: env.DATABASE_URL, write: APPLY });
console.log(`目标库 ${target.label}（${APPLY ? '写入' : 'dry-run，不写库'}）`);

const { fundingPayments } = schema;

/**
 * Bitget financial-records retention (`account-assets-balance.md`: "获取账户
 * 90天内流水信息"), minus a minute so the request isn't rejected at the edge
 */
const RETENTION_MS = 90 * 86_400_000 - 60_000;
const isZero = sql`${fundingPayments.amount}::numeric = 0`;

for (const account of accounts) {
  const zeros = await db
    .select({
      id: fundingPayments.id,
      recordId: fundingPayments.exchangeRecordId,
      settledAt: fundingPayments.settledAt,
    })
    .from(fundingPayments)
    .where(and(eq(fundingPayments.exchangeAccountId, account.id), isZero));
  console.log(`account=${account.id} 金额为 0 的资金费行 ${zeros.length} 条`);
  if (!zeros.length) continue;

  const now = Date.now();
  const oldest = Math.min(...zeros.map((z) => z.settledAt.getTime()));
  const since = Math.max(oldest - 60_000, now - RETENTION_MS);
  const client = getAdapter('bitget').createPrivateClient(
    decryptCredentials<ExchangeCredentials>(account),
  );
  if (!client.getFundingHistory)
    throw new Error('adapter 没有 getFundingHistory');
  const fetched = await client.getFundingHistory({ since, type: 'perp' });
  const byRecord = new Map(fetched.map((r) => [r.recordId, r.amount]));

  const fixes: { id: string; amount: string }[] = [];
  let pastRetention = 0;
  let notReturned = 0;
  for (const z of zeros) {
    const amount = byRecord.get(z.recordId);
    if (amount) fixes.push({ id: z.id, amount });
    else if (z.settledAt.getTime() < since) pastRetention++;
    else notReturned++;
  }
  const delta = fixes.reduce((s, f) => s + Number(f.amount), 0);
  console.log(
    `  交易所回读 ${fetched.length} 条；可修 ${fixes.length} 条（合计 ${delta.toFixed(8)}），超出 90 天留存 ${pastRetention} 条，窗口内未回读到 ${notReturned} 条（仍为 0，不动）`,
  );
  if (!APPLY || !fixes.length) continue;

  const updated = await db.transaction(async (tx) => {
    let n = 0;
    for (const f of fixes) {
      const r = await tx
        .update(fundingPayments)
        .set({ amount: f.amount })
        .where(and(eq(fundingPayments.id, f.id), isZero))
        .returning({ id: fundingPayments.id });
      n += r.length;
    }
    return n;
  });
  console.log(`  已更新 ${updated} 条`);
}
process.exit(0);
