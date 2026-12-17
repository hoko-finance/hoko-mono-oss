/**
 * Lists perpetual TP/SL strategies in the DB that **were saved but can't
 * place orders** (Issue #926).
 *
 * Since #926 the save gate blocks new strategies of this kind, but those
 * saved before the gate shipped remain: the strategy page shows
 * "规则清单 · 暂不可下单" (Rule list · Not orderable yet) and the order panel
 * is greyed out. Which rule to change is the strategy owner's call, so the
 * script doesn't modify data; it only lists them to decide how to notify /
 * handle.
 *
 * The criterion is the same function as the save gate
 * (`perpRulesSaveRejection`), so "what gets listed" is exactly "what would be
 * blocked if edited and saved now". **Reads the DB only; no decryption, no
 * exchange calls**. Refuses to run on the production DB
 * (./lib/db-target-guard.ts); querying production is done by a human with
 * `--allow-prod`.
 *
 * Usage: bun run scripts/list-unusable-perp-templates.ts [--include-adhoc]
 */
import { schema } from '@hoko/db';
import { perpRulesSaveRejection } from '@hoko/schemas';
import { and, asc, eq, isNotNull, isNull, type SQL } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { guardDbTarget } from './lib/db-target-guard';

guardDbTarget({ url: env.DATABASE_URL, write: false });

const t = schema.tpslTemplates;
const where: SQL[] = [
  eq(t.scope, 'perp'),
  isNotNull(t.rules),
  isNull(t.deletedAt),
];
// One-off strategies (the order panel's "自定义…" (Custom…)) go through
// lowering at creation, so normally don't appear; excluded by default
if (!process.argv.includes('--include-adhoc')) where.push(eq(t.adhoc, false));

const rows = await db
  .select({
    id: t.id,
    userId: t.userId,
    name: t.name,
    adhoc: t.adhoc,
    isDefault: t.isDefault,
    rules: t.rules,
    triggerPriceType: t.triggerPriceType,
  })
  .from(t)
  .where(and(...where))
  .orderBy(asc(t.userId), asc(t.id));

const byReason = new Map<string, number>();
let unusable = 0;
for (const r of rows) {
  if (!r.rules) continue;
  const reason = perpRulesSaveRejection(r.rules);
  if (!reason) continue;
  unusable++;
  byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  console.log(
    `${r.id}  user=${r.userId}  ${reason.padEnd(28)} ${r.isDefault ? '[默认] ' : ''}${r.adhoc ? '[一次性] ' : ''}${r.name}`,
  );
}
console.log(`\n检查 ${rows.length} 份规则清单策略，下不了单的 ${unusable} 份`);
for (const [reason, n] of byReason) console.log(`  ${reason}: ${n}`);
process.exit(0);
