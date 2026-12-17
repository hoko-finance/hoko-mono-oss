/**
 * One-off backfill of users.email from Privy for accounts created before
 * signup started recording it (lib/users.ts recordSignupEmail). Display-only
 * copy: e.g. the masked friend column on the hosted edition's invite page
 * joins users.email.
 *
 * - Only rows with email IS NULL are touched; existing values are never
 *   overwritten (writeEmailIfEmpty, shared with the signup path, so the two
 *   can race safely).
 * - Privy marks getUserById as strictly rate limited: calls are serial with
 *   `--interval-ms` between them (default 300). X / wallet logins have no
 *   email and are counted as "none", not errors.
 * - Default is a dry run that only counts; `--apply --confirm-host=<host>`
 *   writes; the prod DB also needs `--allow-prod` (lib/db-target-guard.ts).
 *   Emails are never printed, only counts.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-user-emails.ts [--limit=50]
 *   bun --env-file=../../.env.prod run scripts/backfill-user-emails.ts --apply --confirm-host=… --allow-prod
 */
import { schema } from '@hoko/db';
import { asc, isNull } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { writeEmailIfEmpty } from '../src/lib/users';
import { fetchPrivyEmails } from '../src/middleware/auth';
import { guardDbTarget } from './lib/db-target-guard';

const { users } = schema;

function numArg(name: string, fallback: number): number {
  const raw = process.argv
    .find((a) => a.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`--${name} 必须是非负整数，收到 ${raw}`);
    process.exit(2);
  }
  return n;
}

const APPLY = process.argv.includes('--apply');
const LIMIT = numArg('limit', 0); // 0 = all
const INTERVAL_MS = numArg('interval-ms', 300);
const target = guardDbTarget({ url: env.DATABASE_URL, write: APPLY });

if (!env.PRIVY_APP_ID) {
  console.error('PRIVY_APP_ID 未配置，取不到邮箱');
  process.exit(1);
}

const base = db
  .select({ id: users.id, privyDid: users.privyDid })
  .from(users)
  .where(isNull(users.email))
  .orderBy(asc(users.createdAt));
const rows = LIMIT > 0 ? await base.limit(LIMIT) : await base;

console.log(
  `目标库：${target.label}${target.isProd ? '（生产）' : ''}；待补 ${rows.length} 行${APPLY ? '' : '（只读预览）'}`,
);

let found = 0;
let none = 0;
let failed = 0;
for (const [i, row] of rows.entries()) {
  if (i > 0) await Bun.sleep(INTERVAL_MS);
  const emails = await fetchPrivyEmails(row.privyDid);
  const email = emails?.[0];
  if (emails === null) failed++;
  else if (!email) none++;
  else {
    found++;
    if (APPLY) await writeEmailIfEmpty(row.id, email);
  }
}

console.log(
  `有邮箱 ${found}${APPLY ? '（已写入）' : ''}，无邮箱 ${none}，Privy 查询失败 ${failed}`,
);
process.exit(failed > 0 ? 1 : 0);
