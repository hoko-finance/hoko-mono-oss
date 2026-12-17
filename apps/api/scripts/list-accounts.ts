/**
 * Lists candidate exchange_accounts rows, for picking the `--account` of the
 * diag / smoke scripts (Issue #679). **Reads the DB only, decrypts nothing,
 * hits no exchange**: the output is only columns already stored in plaintext
 * (id, exchange, environment, status, label, masked key), no key material.
 *
 * Lists demo trading rows only by default; `--include-live` adds live rows.
 * Refuses to run against the production DB (same guard as the other scripts;
 * see ./lib/db-target-guard.ts).
 *
 * Usage: bun run scripts/list-accounts.ts [--exchange=okx] [--include-live] [--all-status]
 */
import { schema } from '@hoko/db';
import { and, asc, eq, type SQL } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { guardDbTarget } from './lib/db-target-guard';

guardDbTarget({ url: env.DATABASE_URL, write: false });

const arg = (n: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const t = schema.exchangeAccounts;
const where: SQL[] = [];
if (!process.argv.includes('--include-live')) where.push(eq(t.simulated, true));
if (!process.argv.includes('--all-status')) where.push(eq(t.status, 'active'));
const exchange = arg('exchange');
if (exchange)
  where.push(eq(t.exchange, exchange as typeof t.$inferSelect.exchange));

const rows = await db
  .select({
    id: t.id,
    exchange: t.exchange,
    simulated: t.simulated,
    status: t.status,
    label: t.label,
    apiKeyMasked: t.apiKeyMasked,
    exchangeAccountRef: t.exchangeAccountRef,
  })
  .from(t)
  .where(where.length ? and(...where) : undefined)
  .orderBy(asc(t.exchange), asc(t.id));

for (const r of rows) {
  console.log(
    `${r.id}  ${r.exchange.padEnd(8)} ${r.simulated ? 'sim ' : 'LIVE'} ${r.status.padEnd(8)} key=${r.apiKeyMasked ?? '-'} ref=${r.exchangeAccountRef ?? '-'}${r.label ? ` label=${r.label}` : ''}`,
  );
}
console.log(`\n共 ${rows.length} 行`);
process.exit(0);
