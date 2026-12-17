/**
 * Lists deleted accounts whose Privy user isn't confirmed gone (#2399):
 * `users.deleted_at is not null and privy_deleted_at is null`. The deletion
 * calls Privy once after it commits, and only a later request from the same
 * identity retries (apps/api/src/lib/privy-user-deletion.ts) — this is the
 * list of what neither got done, for a person to follow up.
 *
 * **Read-only**: one select, no Privy call, no write, nothing decrypted. The
 * output is the user id, when it was deleted and the tombstone
 * (`deleted:<sha256(did)>`) — the raw DID and the email are gone from our
 * side by design. To find the Privy user, hash the DIDs from a Privy user
 * export with sha256 and match them against the tombstone.
 *
 * Refuses to run against the production DB unless `--allow-prod` is given
 * (same guard as the other scripts; ./lib/db-target-guard.ts).
 *
 * Usage: bun apps/api/scripts/list-privy-undeleted.ts [--allow-prod]
 */
import { schema } from '@hoko/db';
import { and, asc, isNotNull, isNull } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { guardDbTarget } from './lib/db-target-guard';

const target = guardDbTarget({ url: env.DATABASE_URL, write: false });
console.log(`目标库：${target.label}${target.isProd ? '（生产）' : ''}\n`);

const u = schema.users;
const rows = await db
  .select({ id: u.id, deletedAt: u.deletedAt, tombstone: u.privyDid })
  .from(u)
  .where(and(isNotNull(u.deletedAt), isNull(u.privyDeletedAt)))
  .orderBy(asc(u.deletedAt));

for (const r of rows) {
  console.log(
    `${r.id}  deleted_at=${r.deletedAt?.toISOString() ?? '-'}  ${r.tombstone}`,
  );
}
console.log(`\n共 ${rows.length} 个已删除账号的 Privy 用户未确认删除`);
process.exit(0);
