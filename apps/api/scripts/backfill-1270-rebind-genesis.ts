/**
 * One-off backfill: undoes "force-closed against a dropped snapshot, then
 * re-seeded as genesis" pairs left before #1270.
 *
 * ## Background
 * Unbind / account switch deleted the mirror snapshots but left the synced-at
 * columns set. After the rebind, the first reconcile (perp sync covers both
 * markets) read the empty option snapshot as flat and force-closed the held
 * lots as unknown; the rebuilt snapshot then seeded the same qty back as a
 * genesis lot (production 2026-10-18, OKX BTC-27NOV26-84000-C). The review
 * page shows "对账冲平 / 无法归因" for a position that was never closed, and
 * closing it later would show "来源未知" again. #1270 stops new pairs; this
 * repairs existing ones via `reclaimRebindGenesis` (signature and limits in
 * its comment): still-open genesis → reconcile rows deleted, qty restored to
 * the original lots, genesis deleted. A genesis closed since is only listed.
 *
 * ## Safety
 * - dry-run by default: really runs once inside a transaction and rolls back,
 *   so the printed pairs are exactly what `--apply` would change;
 * - one transaction per account + the ledger lock (the same lock as the live
 *   projection); accounts whose lock cannot be taken are skipped and listed;
 * - target-DB guard in ./lib/db-target-guard.ts: production DB refused by
 *   default, writes need `--confirm-host`.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-1270-rebind-genesis.ts
 *   bun --env-file=../../.env run scripts/backfill-1270-rebind-genesis.ts --apply --confirm-host=localhost
 *   bun --env-file=../../.env.claude run scripts/backfill-1270-rebind-genesis.ts [--apply --confirm-host=…]
 */
import { schema } from '@hoko/db';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { withLock } from '../src/lib/lock';
import {
  LOT_LOCK_TTL_MS,
  lotLockKey,
  type RebindGenesisPair,
  reclaimRebindGenesis,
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
  .select({ id: exchangeAccounts.id, exchange: exchangeAccounts.exchange })
  .from(exchangeAccounts);

let repaired = 0;
let listed = 0;
const busy: string[] = [];

for (const account of accounts) {
  const outcome = await withLock(
    lotLockKey(account.id),
    LOT_LOCK_TTL_MS,
    async () => {
      let pairs: RebindGenesisPair[] = [];
      try {
        await db.transaction(async (tx) => {
          pairs = await reclaimRebindGenesis(account, tx);
          if (!APPLY) throw new Rollback();
        });
      } catch (e) {
        if (!(e instanceof Rollback)) throw e;
      }
      return pairs;
    },
  );
  if (!outcome.acquired) {
    busy.push(account.id);
    continue;
  }
  for (const p of outcome.value) {
    const what = `${p.marketType} ${p.symbol} ${p.side} ${p.qty} @ ${p.reconciledAt.toISOString()} genesis=${p.genesisLotId}`;
    if (p.skipped) {
      listed += 1;
      console.log(
        `account=${account.id} (${account.exchange}) 未修，只列出（genesis 之后已被平掉）：${what}`,
      );
    } else {
      repaired += 1;
      console.log(
        `account=${account.id} (${account.exchange}) ${APPLY ? '已修' : '将修'}：${what}`,
      );
    }
  }
}

console.log(
  `合计：修复 ${repaired} 对，只列出 ${listed} 对${APPLY ? '' : '（dry-run，未写入）'}`,
);
if (busy.length) {
  console.log(`台账锁被占、已跳过的账户（稍后重跑）：${busy.join(', ')}`);
}
process.exit(0);
