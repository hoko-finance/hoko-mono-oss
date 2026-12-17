/**
 * Every script that decrypts credentials takes its account rows from here
 * (Issue #679).
 *
 * Previously a batch of diag / smoke scripts did a full-table
 * `exchangeAccounts.findMany()` scan and decrypted row by row to hit the
 * exchange — whichever DB they ran against, they decrypted the key of **every
 * user** in it; and the master key was once shared by all three environments
 * (#675), so adding `--env-file=../../.env.prod` meant every real user. Another
 * kind grabbed an arbitrary row with `findFirst`; which row it landed on
 * depended on row order, and it reported reject reasons unrelated to the change
 * (an old pitfall from the smoke-test conventions).
 *
 * Three rules here:
 * 1. **Must be named explicitly**: `--account=<id>[,<id>…]`, otherwise exit —
 *    there is no "run everything if none given" fallback. To pick an account,
 *    first run `scripts/list-accounts.ts` (lists rows only, no decryption);
 * 2. **Refuses to run against the production DB** unless `--allow-prod` (guard
 *    in ./db-target-guard.ts);
 * 3. **Live rows need `--allow-live`**: diagnostic scripts almost always target
 *    demo trading; naming a live key is most likely a slip and must be stated
 *    explicitly.
 */
import { schema } from '@hoko/db';
import type { ExchangeId } from '@hoko/schemas';
import { inArray } from 'drizzle-orm';
import { db } from '../../src/lib/db';
import { env } from '../../src/lib/env';
import { guardDbTarget } from './db-target-guard';

export type ScriptAccount = typeof schema.exchangeAccounts.$inferSelect;

function fail(message: string, usage: string): never {
  console.error(`${message}\n用法：${usage}`);
  process.exit(2);
}

export async function requireScriptAccounts(opts: {
  /** The script's usage line (printed along with any error) */
  usage: string;
  /** Exchanges this script supports; naming any other exits immediately */
  exchanges?: readonly ExchangeId[];
  argv?: string[];
}): Promise<ScriptAccount[]> {
  const argv = opts.argv ?? process.argv;
  guardDbTarget({ url: env.DATABASE_URL, write: false, argv });

  const ids = [
    ...new Set(
      (argv.find((a) => a.startsWith('--account='))?.slice(10) ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (!ids.length) {
    fail(
      '需要 --account=<exchange_accounts.id>[,<id>…]（候选行用 scripts/list-accounts.ts 列，不解密）',
      opts.usage,
    );
  }
  const found = await db
    .select()
    .from(schema.exchangeAccounts)
    .where(inArray(schema.exchangeAccounts.id, ids));
  const byId = new Map(found.map((r) => [r.id, r]));
  const rows: ScriptAccount[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) fail(`找不到账户行 ${id}`, opts.usage);
    if (opts.exchanges && !opts.exchanges.includes(row.exchange)) {
      fail(
        `账户行 ${id} 是 ${row.exchange}，本脚本只支持 ${opts.exchanges.join(' / ')}`,
        opts.usage,
      );
    }
    if (!row.simulated && !argv.includes('--allow-live')) {
      fail(
        `账户行 ${id} 是实盘 Key；确认要对实盘跑请加 --allow-live`,
        opts.usage,
      );
    }
    rows.push(row);
  }
  return rows;
}
