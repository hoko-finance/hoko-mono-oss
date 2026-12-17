/**
 * Probe: Issue #545 — ack_unknown protection rebuild misses orders that are
 * "canceled but partially filled".
 *
 * Real DB, synthetic account (same fixture shape as
 * tests/ack-unknown-protection-rebuild.test.ts, with the id segment changed to
 * 545); doesn't touch any exchange. Creates four template order rows with
 * rejectReason=ack_unknown:
 *   canceled + filled 0.4 / expired + filled 0.4 / canceled + filled 0 /
 *   filled (control)
 * Then asks three things:
 *   1. does `isProtectable` accept it (the attach entry's definition);
 *   2. does `ackUnknownRebuildCandidates` pick it up;
 *   3. fed directly to `rebuildProtectionAfterAckUnknown`, is the attach stub
 *      called, is the result 'skipped', and is a missing-protection marker
 *      left on the snapshot.
 * "1 accepts, 2 / 3 both don't" = the Issue is real.
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-545-ack-unknown-canceled.ts
 */
import { isProtectable } from '@hoko/tpsl-domain';
import { eq, sql } from 'drizzle-orm';
import { orders, users } from '../../../packages/db/src/schema';
import { newUserValues } from '../src/cloud-hooks';
import { db } from '../src/lib/db';
import {
  ackUnknownRebuildCandidates,
  rebuildProtectionAfterAckUnknown,
} from '../src/lib/tpsl-amend';
import { optionRuleListColumns } from './lib/rule-list-template';

const USER = '00000000-0000-4000-8000-000000545001';
const ACC = '00000000-0000-4000-8000-000000545002';
const TPL = '00000000-0000-4000-8000-000000545003';
const SYMBOL = 'PROBE545-USD-261231-100000-C';
const ROWS = {
  canceledPartial: '00000000-0000-4000-8000-000000545011',
  expiredPartial: '00000000-0000-4000-8000-000000545012',
  canceledZero: '00000000-0000-4000-8000-000000545013',
  filledControl: '00000000-0000-4000-8000-000000545014',
} as const;

/**
 * The frozen strategy as stored since #1491 phase ④: the option rule list
 * (a TP at +30%, a stop at −15%, both market on the premium axis)
 */
const RULES = {
  breakevenAfterTp: false,
  optionRules: optionRuleListColumns({
    takeProfit: {
      triggerType: 'market_trigger',
      triggerPriceSource: 'premium',
      value: '30',
      execution: 'market',
    },
    stopLoss: {
      triggerType: 'market_trigger',
      triggerPriceSource: 'premium',
      value: '15',
      execution: 'market',
    },
  }).rules,
};
const ACK_SNAPSHOT = {
  templateId: TPL,
  templateVersion: 1,
  name: 'probe-545',
  mode: 'pro',
  rules: RULES,
  anchorPremium: '0.05',
  origin: 'direct',
  anchorSource: 'order_price',
};

async function cleanup() {
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.tpsl_templates where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(id: string, status: string, filled: string) {
  await db.execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, price, quantity,
       filled_quantity, avg_fill_price, status, reject_reason, template_id,
       template_version, tpsl, time_in_force, created_at)
    values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
            ${`ex-${id}`}, ${`cl-${id}`}, 'buy', 'limit', '0.05', '1', ${filled},
            '0.05', ${status}::hoko.order_status, 'ack_unknown',
            ${TPL}, 1, ${JSON.stringify(ACK_SNAPSHOT)}::jsonb, 'ioc',
            ${new Date(Date.now() - 60_000).toISOString()}::timestamptz)
  `);
}

let failures = 0;
function check(name: string, ok: boolean, detail: string) {
  if (!ok) failures += 1;
  console.log(`${ok ? '✅' : '❌'} ${name} — ${detail}`);
}

await cleanup();
// The user row's insert values go through the seam: it fills in the extra NOT
// NULL columns that the hosted (commercial) edition's users table has (#899)
await db.insert(users).values({
  ...newUserValues('probe:545'),
  id: USER,
  termsVersion: '2026-08-10',
});
await db.execute(sql`
  insert into hoko.exchange_accounts
    (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext, kms_key_id)
  values (${ACC}, ${USER}, 'okx', 'active', 'x', 'x', 'probe')`);
await db.execute(sql`
  insert into hoko.tpsl_templates (id, user_id, name, scope, mode, version)
  values (${TPL}::uuid, ${USER}::uuid, 'probe-545', 'option', 'pro', 1)`);
try {
  await seed(ROWS.canceledPartial, 'canceled', '0.4');
  await seed(ROWS.expiredPartial, 'expired', '0.4');
  await seed(ROWS.canceledZero, 'canceled', '0');
  await seed(ROWS.filledControl, 'filled', '1');

  const all = await db.select().from(orders).where(eq(orders.userId, USER));
  const byId = new Map(all.map((r) => [r.id, r]));
  const candidates = new Set(
    (await ackUnknownRebuildCandidates(ACC)).map((r) => r.id),
  );

  for (const [label, id] of Object.entries(ROWS)) {
    const row = byId.get(id);
    if (!row) throw new Error(`row ${label} missing`);
    const protectable = isProtectable({
      status: row.status,
      filledBaseQty: row.filledQuantity,
    });
    const scanned = candidates.has(id);
    let attachCalls = 0;
    const outcome = await rebuildProtectionAfterAckUnknown(row, {
      attach: async () => {
        attachCalls += 1;
        return { ok: true, result: { legs: 2 } } as never;
      },
    });
    const after = byId.get(id)
      ? await db.select().from(orders).where(eq(orders.id, id))
      : [];
    const deferred =
      (after[0]?.tpsl as { deferred?: unknown[] } | null)?.deferred ?? [];
    console.log(
      `\n[${label}] status=${row.status} filled=${row.filledQuantity}\n` +
        `  isProtectable=${protectable} scanned=${scanned} rebuild=${outcome} attachCalls=${attachCalls} deferred=${JSON.stringify(deferred)}`,
    );
    const shouldProtect = protectable;
    check(
      `${label}: 候选扫描与 isProtectable 同口径`,
      scanned === shouldProtect,
      `isProtectable=${protectable} scanned=${scanned}`,
    );
    check(
      `${label}: 补保护与 isProtectable 同口径`,
      shouldProtect ? attachCalls === 1 : attachCalls === 0,
      `rebuild=${outcome} attachCalls=${attachCalls}`,
    );
  }
} finally {
  await cleanup();
}
console.log(
  `\n=== ${failures === 0 ? '未复现' : `Issue #545 属实：${failures} 条不符`} ===`,
);
process.exit(failures ? 1 : 0);
