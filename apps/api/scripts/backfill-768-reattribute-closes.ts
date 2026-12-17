/**
 * One-off backfill: after fills of claimed child orders get their attribution
 * repaired, recompute lot close rows that were frozen as "unattributable"
 * (Issue #768).
 *
 * ## Background
 * Fills of exchange-issued child orders (TP/SL, plan orders) are often first
 * persisted as other-client fills (`reduce_only/margin_mode=null`), and at
 * that moment the ledger judges the close rows as direction-unknown /
 * mode-ambiguous, stamping PnL as unknown; the next claim round switches the
 * fills back to hoko, but already-consumed fills aren't projected again. #768
 * fixed two things: `repairFillAttribution` now fills in `margin_mode`, and
 * each projection round recomputes such rows within a 7-day window
 * (`reattributeRepairedCloses`). This cleans up existing data:
 *
 * 1. Fills already repaired back to hoko but with `margin_mode` still null
 *    get the mode from their order row (the column repairFillAttribution
 *    missed before the fix);
 * 2. Per account, holding the ledger lock, run `reattributeRepairedCloses`
 *    once with no time window.
 *    The criterion is the same pure function as the live path; the script
 *    doesn't keep a copy of its own.
 *
 * ## Safety
 * - dry-run by default: both steps **really run inside one transaction and
 *   then roll back**, so the printed numbers are exactly what `--apply` would
 *   change (step 2 sees the modes step 1 filled in);
 * - one transaction per account + the ledger lock (the same lock as the live
 *   projection); accounts whose lock can't be taken are skipped and listed;
 * - target DB guardrails in ./lib/db-target-guard.ts: production DB refused
 *   by default, writes require `--confirm-host`.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-768-reattribute-closes.ts
 *   bun --env-file=../../.env run scripts/backfill-768-reattribute-closes.ts --apply --confirm-host=localhost
 *   bun --env-file=../../.env.claude run scripts/backfill-768-reattribute-closes.ts [--apply --confirm-host=…]
 */
import { schema } from '@hoko/db';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { withLock } from '../src/lib/lock';
import {
  LOT_LOCK_TTL_MS,
  lotLockKey,
  reattributeRepairedCloses,
} from '../src/lib/position-lots';
import { guardDbTarget } from './lib/db-target-guard';

const APPLY = process.argv.includes('--apply');
const target = guardDbTarget({ url: env.DATABASE_URL, write: APPLY });
console.log(
  `目标库 ${target.label}（${APPLY ? '写入' : 'dry-run，事务内试跑后回滚'}）`,
);

const { exchangeAccounts, fills, orders } = schema;

/** Sentinel used by dry-run to roll back the transaction */
class Rollback extends Error {}

const accounts = await db
  .select({
    id: exchangeAccounts.id,
    exchange: exchangeAccounts.exchange,
    perpPositionMode: exchangeAccounts.perpPositionMode,
  })
  .from(exchangeAccounts);

let totalModes = 0;
let totalCloses = 0;
const busy: string[] = [];

for (const account of accounts) {
  const outcome = await withLock(
    lotLockKey(account.id),
    LOT_LOCK_TTL_MS,
    async () => {
      let modes = 0;
      let closes = 0;
      try {
        await db.transaction(async (tx) => {
          // 1) Fill in margin_mode: only for fills already linked to a local
          // order row whose order row has a mode
          const patched = await tx
            .update(fills)
            .set({ marginMode: sql`${orders.marginMode}` })
            .from(orders)
            .where(
              and(
                eq(fills.exchangeAccountId, account.id),
                isNull(fills.marginMode),
                eq(fills.orderId, orders.id),
                isNotNull(orders.marginMode),
              ),
            )
            .returning({ id: fills.id });
          modes = patched.length;
          // 2) Recompute: no time window, everything in one pass
          closes = await reattributeRepairedCloses(account, {
            conn: tx,
            limit: 1_000_000,
          });
          if (!APPLY) throw new Rollback();
        });
      } catch (e) {
        if (!(e instanceof Rollback)) throw e;
      }
      return { modes, closes };
    },
  );
  if (!outcome.acquired) {
    busy.push(account.id);
    continue;
  }
  const { modes, closes } = outcome.value;
  if (modes || closes) {
    console.log(
      `account=${account.id} (${account.exchange}) 补模式 ${modes} 笔成交，重算 ${closes} 条核销行`,
    );
  }
  totalModes += modes;
  totalCloses += closes;
}

console.log(
  `合计：补模式 ${totalModes} 笔成交，重算 ${totalCloses} 条核销行${APPLY ? '' : '（dry-run，未写入）'}`,
);
if (busy.length) {
  console.log(`台账锁被占、已跳过的账户（稍后重跑）：${busy.join(', ')}`);
}
process.exit(0);
