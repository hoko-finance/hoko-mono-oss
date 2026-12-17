/**
 * Smoke test: **end-to-end** persistence and aggregation of the funding fee
 * log (hits the real exchange + writes the local DB).
 *
 * Covers three things pure unit tests can't prove:
 * 1. Exchange response → persisted field basis (sign, currency, timestamp);
 * 2. **Idempotency**: overlapping windows within a round are the norm, so
 *    running twice must not change the row count (unique key +
 *    onConflictDoNothing);
 * 3. Aggregation basis: the USD family counts toward the total; everything
 *    else goes into the "未折算" (not converted) count.
 *
 * Locally bound accounts are all demo trading, while `loadFundingSummary` only
 * counts live — so item 3 here uses the same SQL with the simulated filter
 * lifted to verify the algorithm itself, says so explicitly, and doesn't
 * pretend the live path was verified.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-funding-sync.ts --account=<id>[,<id>…]
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { and, eq, sql } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { syncFundingPayments } from '../src/lib/funding-payments';
import { requireScriptAccounts } from './lib/script-accounts';

const { fundingPayments } = schema;

async function countFor(accountId: string): Promise<number> {
  const [r] = await db
    .select({ n: sql<string>`count(*)` })
    .from(fundingPayments)
    .where(eq(fundingPayments.exchangeAccountId, accountId));
  return Number(r?.n ?? 0);
}

// Only explicitly named rows, no more full-table scans (#679; rationale in
// scripts/lib/script-accounts.ts)
const rows = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-funding-sync.ts --account=<id>[,<id>…]',
});
for (const row of rows) {
  if (row.status !== 'active') continue;
  const credentials = decryptCredentials<ExchangeCredentials>(row);
  const client = getAdapter(row.exchange).createPrivateClient(credentials);
  if (!client.getFundingHistory) continue;

  console.log(`[account] ${row.exchange} simulated=${row.simulated}`);
  const before = await countFor(row.id);
  await syncFundingPayments(row, client);
  const after = await countFor(row.id);
  console.log(`  第一轮：${before} → ${after} 行`);

  // Idempotency: throttling would block a second call, so bypass it and pull
  // the same window again directly
  const list = await client.getFundingHistory({
    since: Date.now() - 7 * 86_400_000,
    type: 'perp',
  });
  if (list.length > 0) {
    await db
      .insert(fundingPayments)
      .values(
        list.map((r) => ({
          userId: row.userId,
          exchangeAccountId: row.id,
          exchange: row.exchange,
          simulated: row.simulated,
          symbol: r.ref.symbol,
          amount: r.amount,
          currency: r.currency,
          exchangeRecordId: r.recordId,
          settledAt: new Date(r.ts),
        })),
      )
      .onConflictDoNothing();
  }
  const again = await countFor(row.id);
  console.log(
    `  重放同一窗口（${list.length} 条）：${after} → ${again} 行` +
      (again === after ? ' ✓ 幂等' : ' ✗ 撞不上唯一键，产生了重复'),
  );

  const sample = await db
    .select()
    .from(fundingPayments)
    .where(eq(fundingPayments.exchangeAccountId, row.id))
    .limit(3);
  for (const s of sample) {
    console.log(
      `      落库: ${s.symbol} ${s.amount} ${s.currency || '(无币种)'} ` +
        `simulated=${s.simulated} ${s.settledAt.toISOString()}`,
    );
  }

  // Aggregation basis (simulated filter lifted only to verify the algorithm;
  // for the live path see loadFundingSummary)
  const usdRow = sql`${fundingPayments.currency} like 'USD%'`;
  const [agg] = await db
    .select({
      netUsd: sql<string>`coalesce(sum(${fundingPayments.amount}::numeric) filter (where ${usdRow}), 0)`,
      uncounted: sql<string>`count(*) filter (where not ${usdRow})`,
      rows: sql<string>`count(*)`,
      sinceTs: sql<Date | null>`min(${fundingPayments.settledAt})`,
    })
    .from(fundingPayments)
    .where(and(eq(fundingPayments.exchangeAccountId, row.id)));
  console.log(
    `  聚合（含模拟盘，仅验算法）：净额 ${Number(agg?.netUsd ?? 0).toFixed(2)} USD、` +
      `未折算 ${agg?.uncounted} 笔、共 ${agg?.rows} 行、` +
      `起点 ${agg?.sinceTs ? new Date(agg.sinceTs).toISOString() : '(无)'}`,
  );
}
process.exit(0);
