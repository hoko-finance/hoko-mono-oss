/**
 * One-off backfill (#2167): repair lots opened by a fill that was claimed
 * after it was projected.
 *
 * ## Background
 * A plan order's child (or any exchange-placed order) can fill before it
 * shows in order history. Its fills were stored as other-client with no
 * margin mode, projected into the `cross` default, and claimed into hoko with
 * the real mode only afterwards — the lots kept the guess. The reconcile then
 * force-closed them in the wrong bucket and seeded a genesis in the right
 * one; the review showed one trade as "全仓 · 对账冲平" + "来源不明", both
 * "无法归因" (production 2026-12-10, Bitget SKHY-USDT-PERP isolated short
 * 25.64). From this change on, projection relabels such lots before the
 * reconcile and repairs pairs within REATTRIBUTE_WINDOW_MS (7 days) by
 * itself; this script covers older history.
 *
 * ## What it does, per named account
 * Under the ledger lock, in one transaction: `relabelClaimedOpenLots` (lots
 * not touched yet) and `reclaimMislabeledOpenLots` over all history (force-
 * closed lots get their mode back, the genesis's closes move onto them at
 * the real entry price, the genesis is deleted). Groups it can't pair are
 * listed with the reason and left alone.
 *
 * ## Safety
 * - `--list` first: read-only, finds the accounts that have such lots (no
 *   credentials are read or decrypted anywhere in this script);
 * - repairs need named accounts (`--account`; scripts/lib/script-accounts.ts):
 *   the production DB needs `--allow-prod`, live rows `--allow-live`;
 * - dry-run by default: the writes run inside the transaction and roll back,
 *   so the printed result is what `--apply` would do; writes need
 *   `--confirm-host` (./lib/db-target-guard.ts).
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-2167-mislabeled-open-lots.ts --list
 *   bun --env-file=../../.env run scripts/backfill-2167-mislabeled-open-lots.ts --account=<id>
 *   bun --env-file=../../.env run scripts/backfill-2167-mislabeled-open-lots.ts --account=<id> --apply --confirm-host=localhost
 */
import { schema } from '@hoko/db';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { withLock } from '../src/lib/lock';
import {
  LOT_LOCK_TTL_MS,
  lotLockKey,
  type MislabeledLotRepair,
  reclaimMislabeledOpenLots,
  relabelClaimedOpenLots,
} from '../src/lib/position-lots';
import { guardDbTarget } from './lib/db-target-guard';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/backfill-2167-mislabeled-open-lots.ts --list | --account=<id>[,<id>…] [--allow-live] [--apply --confirm-host=<host>]';

const APPLY = process.argv.includes('--apply');
const { exchangeAccounts, fills, positionLots } = schema;

if (process.argv.includes('--list')) {
  const target = guardDbTarget({ url: env.DATABASE_URL, write: false });
  console.log(`目标库 ${target.label}（只读列出）`);
  const rows = await db
    .select({
      accountId: positionLots.exchangeAccountId,
      exchange: exchangeAccounts.exchange,
      simulated: exchangeAccounts.simulated,
      symbol: positionLots.symbol,
      side: positionLots.side,
      fromMode: positionLots.marginMode,
      toMode: fills.marginMode,
      lots: sql<number>`count(*)::int`,
      qty: sql<string>`sum(${positionLots.openQty}::numeric)::text`,
      firstOpen: sql<Date>`min(${positionLots.openedAt})`,
    })
    .from(positionLots)
    .innerJoin(fills, eq(fills.id, positionLots.openFillId))
    .innerJoin(
      exchangeAccounts,
      eq(exchangeAccounts.id, positionLots.exchangeAccountId),
    )
    .where(
      and(
        eq(positionLots.source, 'external'),
        eq(fills.source, 'hoko'),
        ne(fills.marginMode, positionLots.marginMode),
      ),
    )
    .groupBy(
      positionLots.exchangeAccountId,
      exchangeAccounts.exchange,
      exchangeAccounts.simulated,
      positionLots.symbol,
      positionLots.side,
      positionLots.marginMode,
      fills.marginMode,
    )
    .orderBy(asc(positionLots.exchangeAccountId), asc(positionLots.symbol));
  if (!rows.length) console.log('没有命中的账户');
  for (const r of rows) {
    console.log(
      `account=${r.accountId} (${r.exchange}${r.simulated ? ' 模拟盘' : ' 实盘'}) ${r.symbol} ${r.side} ${r.fromMode}→${r.toMode} 批次 ${r.lots} 个 共 ${r.qty} 最早 ${new Date(r.firstOpen).toISOString()}`,
    );
  }
  process.exit(0);
}

const accounts = await requireScriptAccounts({ usage: USAGE });
const target = guardDbTarget({ url: env.DATABASE_URL, write: APPLY });
console.log(
  `目标库 ${target.label}（${APPLY ? '写入' : 'dry-run，事务内试跑后回滚'}）`,
);

/** Sentinel that dry-run throws to roll back the transaction */
class Rollback extends Error {}

const REASON: Record<NonNullable<MislabeledLotRepair['skipped']>, string> = {
  no_genesis: '找不到配对的 genesis',
  genesis_force_closed: 'genesis 自己也被对账冲平，没有平仓价可挪',
  closes_dont_fit: 'genesis 的平仓量放不进这些批次',
  lots_partly_filled: '批次在旧模式下已有成交平仓',
};

for (const account of accounts) {
  const outcome = await withLock(
    lotLockKey(account.id),
    LOT_LOCK_TTL_MS,
    async () => {
      let relabeled = 0;
      let groups: MislabeledLotRepair[] = [];
      try {
        await db.transaction(async (tx) => {
          relabeled = await relabelClaimedOpenLots(account, tx);
          groups = await reclaimMislabeledOpenLots(account, tx);
          if (!APPLY) throw new Rollback();
        });
      } catch (e) {
        if (!(e instanceof Rollback)) throw e;
      }
      return { relabeled, groups };
    },
  );
  if (!outcome.acquired) {
    console.log(`account=${account.id} 台账锁被占，已跳过（稍后重跑）`);
    continue;
  }
  const { relabeled, groups } = outcome.value;
  const fixed = groups.filter((g) => !g.skipped);
  console.log(
    `account=${account.id} (${account.exchange}) ${APPLY ? '已' : '将'}改正未动过的批次 ${relabeled} 个，修复冲平 + genesis ${fixed.length} 组${APPLY ? '' : '（dry-run，未写入）'}`,
  );
  for (const g of groups) {
    const head = `  ${g.symbol} ${g.side} ${g.fromMode}→${g.toMode} 批次 ${g.lotIds.length} 个 共 ${g.qty} 冲平于 ${g.reconciledAt.toISOString()}`;
    console.log(
      g.skipped
        ? `${head} —— 未修：${REASON[g.skipped]}`
        : `${head} —— genesis ${g.genesisLotId} 的 ${g.movedCloses} 行平仓挪回真实批次（拆成 ${g.newCloses} 行，其中 ${g.attributedCloses} 行可归因）`,
    );
  }
}
process.exit(0);
