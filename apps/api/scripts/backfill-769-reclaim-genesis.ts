/**
 * One-off backfill: repairs the wrong row pairs left by "snapshot before the
 * close fill" (Issue #769).
 *
 * ## Background
 * In the round where the position snapshot is already 0 but the close fill has
 * not yet appeared on the fills endpoint, reconciliation force-closed the real
 * lots FIFO as unknown; when the close fill arrived next round there was no lot
 * left to close, so the reduce-only fill seeded a genesis lot and wrote it off.
 * One trade became two "unattributable" groups (production Bitget SOL
 * 2026-09-30). #769 makes the live projection first reclaim reconcile rows
 * whose force-close is later than the fill; this repairs existing data:
 *
 * Runs `reclaimSeededGenesis` per account while holding the ledger lock — it
 * recognizes genesis lots whose opened_at exactly equals the time of the fill
 * that wrote them off (the seeding signature of the reduce-only branch), uses
 * the same pure function as production, `reclaimReconciledCloses`, to reclaim
 * reconcile rows on the same symbol / side / mode whose force-close is later
 * than that fill, and shrinks or deletes the genesis lot by the reclaimed
 * quantity.
 *
 * ## Safety
 * - dry-run by default: really runs once inside a transaction and rolls back,
 *   so the printed numbers are exactly what `--apply` would change;
 * - one transaction per account + the ledger lock (the same lock as the live
 *   projection); accounts whose lock cannot be taken are skipped and listed;
 * - target-DB guard in ./lib/db-target-guard.ts: production DB refused by
 *   default, writes need `--confirm-host`.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-769-reclaim-genesis.ts
 *   bun --env-file=../../.env run scripts/backfill-769-reclaim-genesis.ts --apply --confirm-host=localhost
 *   bun --env-file=../../.env.claude run scripts/backfill-769-reclaim-genesis.ts [--apply --confirm-host=…]
 */
import { schema } from '@hoko/db';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { withLock } from '../src/lib/lock';
import {
  LOT_LOCK_TTL_MS,
  lotLockKey,
  reclaimSeededGenesis,
} from '../src/lib/position-lots';
import { guardDbTarget } from './lib/db-target-guard';

const APPLY = process.argv.includes('--apply');
const target = guardDbTarget({ url: env.DATABASE_URL, write: APPLY });
console.log(
  `目标库 ${target.label}（${APPLY ? '写入' : 'dry-run，事务内试跑后回滚'}）`,
);

const { exchangeAccounts } = schema;

/** Sentinel that dry-run throws to roll back the transaction */
class Rollback extends Error {}

const accounts = await db
  .select({
    id: exchangeAccounts.id,
    userId: exchangeAccounts.userId,
    exchange: exchangeAccounts.exchange,
  })
  .from(exchangeAccounts);

let totalLots = 0;
let totalQty = 0;
const busy: string[] = [];

for (const account of accounts) {
  const outcome = await withLock(
    lotLockKey(account.id),
    LOT_LOCK_TTL_MS,
    async () => {
      let r = { genesisLots: 0, reclaimedQty: 0 };
      try {
        await db.transaction(async (tx) => {
          r = await reclaimSeededGenesis(account, tx);
          if (!APPLY) throw new Rollback();
        });
      } catch (e) {
        if (!(e instanceof Rollback)) throw e;
      }
      return r;
    },
  );
  if (!outcome.acquired) {
    busy.push(account.id);
    continue;
  }
  const { genesisLots, reclaimedQty } = outcome.value;
  if (genesisLots) {
    console.log(
      `account=${account.id} (${account.exchange}) 回收 ${genesisLots} 条 genesis 批次，合计 ${reclaimedQty}`,
    );
  }
  totalLots += genesisLots;
  totalQty += reclaimedQty;
}

console.log(
  `合计：回收 ${totalLots} 条 genesis 批次，量 ${totalQty}${APPLY ? '' : '（dry-run，未写入）'}`,
);
if (busy.length) {
  console.log(`台账锁被占、已跳过的账户（稍后重跑）：${busy.join(', ')}`);
}
process.exit(0);
