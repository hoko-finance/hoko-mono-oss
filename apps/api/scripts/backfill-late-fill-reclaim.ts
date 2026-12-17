/**
 * One-off backfill: perp close fills that came after reconciliation had
 * already force-closed their position — two shapes #769's script doesn't
 * cover.
 *
 * ## Background
 * Production OKX BEAT-USDT-PERP left three "无法归因" review rows:
 * - 2026-09-01: an exchange-placed stop-loss bought back a short 847 at
 *   00:16:42 (71 fills, no reduce-only flag); reconcile force-closed the short
 *   at 00:16:44 before the fills were visible, and the fills then opened a
 *   phantom long 847 that the next round force-closed as well;
 * - 2026-08-30: a long 767 was force-closed at 08:37 and its close fill was
 *   never stored at all.
 * The live projection handles the first since #769 (late fills reclaim
 * reconcile rows); neither rewrites existing rows.
 *
 * ## What it does, per named account
 * 1. Optional, `--recover=<symbol>@<from>..<to>` (ISO times): reads the
 *    exchange's deep fill history (read-only; OKX `fills-history` keeps
 *    3 months) for that window and contract, and lists fills missing from
 *    the local table. Under `--apply` they are stored the same way perp sync
 *    stores them (matchFillsToOrders);
 * 2. `undoInvertedLateFillReclaims`: reverses what the first production run
 *    (2026-10-28) got wrong — opening fills written off against lots opened
 *    after them — restoring the real lot and releasing the fills that
 *    really closed it;
 * 3. `reclaimWithRecoveredFills` over the released fills and every stored
 *    fill of the recover window (a re-run picks up fills an earlier run
 *    stored but couldn't place);
 * 4. `reclaimPhantomOppositeLots`: finds wholly force-closed lots opened by a
 *    late close fill and re-records the opposite force-close as that fill's
 *    write-off.
 * Both use the production `reclaimReconciledCloses`; details and the
 * one-way-only rule are on the two functions in src/lib/position-lots.ts.
 *
 * ## Safety
 * - accounts must be named (`--account`; candidates via
 *   `scripts/list-accounts.ts`), live rows need `--allow-live`, the
 *   production DB needs `--allow-prod` (scripts/lib/script-accounts.ts);
 * - dry-run by default: the exchange read happens, DB writes run inside one
 *   transaction under the ledger lock and roll back, so the printed numbers
 *   are what `--apply` would change; writes need `--confirm-host`
 *   (./lib/db-target-guard.ts).
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-late-fill-reclaim.ts --account=<id>
 *   bun --env-file=../../.env run scripts/backfill-late-fill-reclaim.ts --account=<id> \
 *     --recover=BEAT-USDT-PERP@2026-08-30T00:30:00Z..2026-08-30T08:40:00Z
 *   … --apply --confirm-host=<host>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import type { Fill } from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { withLock } from '../src/lib/lock';
import { matchFillsToOrders } from '../src/lib/perp-activity';
import {
  LOT_LOCK_TTL_MS,
  lotLockKey,
  reclaimPhantomOppositeLots,
  reclaimWithRecoveredFills,
  undoInvertedLateFillReclaims,
} from '../src/lib/position-lots';
import { guardDbTarget } from './lib/db-target-guard';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/backfill-late-fill-reclaim.ts --account=<id>[,<id>…] [--recover=<symbol>@<fromISO>..<toISO>] [--allow-live] [--apply --confirm-host=<host>]';

const APPLY = process.argv.includes('--apply');
const rows = await requireScriptAccounts({ usage: USAGE, exchanges: ['okx'] });
const target = guardDbTarget({ url: env.DATABASE_URL, write: APPLY });
console.log(
  `目标库 ${target.label}（${APPLY ? '写入' : 'dry-run，事务内试跑后回滚'}）`,
);

const { fills } = schema;

function parseRecover():
  | { symbol: string; from: number; to: number }
  | undefined {
  const raw = process.argv
    .find((a) => a.startsWith('--recover='))
    ?.slice('--recover='.length);
  if (!raw) return undefined;
  const m = /^([^@]+)@(.+)\.\.(.+)$/.exec(raw);
  const from = m?.[2] ? Date.parse(m[2]) : Number.NaN;
  const to = m?.[3] ? Date.parse(m[3]) : Number.NaN;
  if (!m?.[1] || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    console.error(`--recover 格式不对：${raw}\n用法：${USAGE}`);
    process.exit(2);
  }
  return { symbol: m[1], from, to };
}
const recover = parseRecover();

/** Exchange fill ids seen in the recover window, per account */
let windowExchangeIds: string[] = [];

/**
 * Local ids of the window's fills, read inside the transaction (so the ones
 * inserted a moment ago are included)
 */
function inWindowIds(accountId: string, symbol: string) {
  return async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    if (!windowExchangeIds.length) return [];
    const rows = await tx
      .select({ id: fills.id })
      .from(fills)
      .where(
        and(
          eq(fills.exchangeAccountId, accountId),
          eq(fills.symbol, symbol),
          inArray(fills.exchangeFillId, windowExchangeIds),
        ),
      );
    return rows.map((r) => r.id);
  };
}

/** Sentinel that dry-run throws to roll back the transaction */
class Rollback extends Error {}

for (const account of rows) {
  console.log(
    `account=${account.id} (${account.exchange}${account.simulated ? ' 模拟盘' : ''}, ${account.perpPositionMode ?? '持仓模式未知'})`,
  );

  let missing: Fill[] = [];
  windowExchangeIds = [];
  if (recover) {
    const client = getAdapter(account.exchange).createPrivateClient(
      decryptCredentials<ExchangeCredentials>(account),
    );
    const list = await client.getFills({
      since: recover.from,
      until: recover.to,
      type: 'perp',
      deep: true,
    });
    const inWindow = list.filter(
      (f) =>
        f.ref.symbol === recover.symbol &&
        f.ts >= recover.from &&
        f.ts <= recover.to,
    );
    // The deep read pages from the newest row and stops at the adapter's page
    // cap (OKX: 10 × 100). A read that size may have lost the window's oldest
    // rows; the oldest row being later than `from` alone proves nothing —
    // there may simply be no earlier fill
    const PAGE_CAP_ROWS = 1000;
    if (list.length >= PAGE_CAP_ROWS) {
      const oldest = list.reduce(
        (m, f) => Math.min(m, f.ts),
        Number.POSITIVE_INFINITY,
      );
      console.log(
        `  ⚠ 读满分页上限（${list.length} 笔），最早只到 ${new Date(oldest).toISOString()}；缩小 --recover 窗口重跑`,
      );
    }
    const known = inWindow.length
      ? await db
          .select({ exchangeFillId: fills.exchangeFillId })
          .from(fills)
          .where(
            and(
              eq(fills.exchangeAccountId, account.id),
              eq(fills.symbol, recover.symbol),
              inArray(
                fills.exchangeFillId,
                inWindow.map((f) => f.fillId),
              ),
            ),
          )
      : [];
    const knownIds = new Set(known.map((k) => k.exchangeFillId));
    missing = inWindow.filter((f) => !knownIds.has(f.fillId));
    windowExchangeIds = inWindow.map((f) => f.fillId);
    console.log(
      `  交易所窗口内 ${recover.symbol} 成交 ${inWindow.length} 笔，本地缺 ${missing.length} 笔`,
    );
    for (const f of missing) {
      console.log(
        `    ${new Date(f.ts).toISOString()} ${f.side} ${f.quantity} @ ${f.price} ordId=${f.orderId} kind=${f.kind ?? '-'}`,
      );
    }
  }

  const windowFillIds = recover
    ? inWindowIds(account.id, recover.symbol)
    : undefined;

  const outcome = await withLock(
    lotLockKey(account.id),
    LOT_LOCK_TTL_MS,
    async () => {
      let undo: Awaited<ReturnType<typeof undoInvertedLateFillReclaims>> = {
        lotsRestored: 0,
        phantomLotsDeleted: 0,
        releasedFillIds: [],
        skipped: [],
      };
      let recovered: Awaited<ReturnType<typeof reclaimWithRecoveredFills>> = {
        fills: 0,
        reclaimedQty: 0,
        unreclaimed: [],
      };
      let phantom: Awaited<ReturnType<typeof reclaimPhantomOppositeLots>> = {
        lots: 0,
        reclaimedQty: 0,
      };
      let inserted = 0;
      try {
        await db.transaction(async (tx) => {
          if (missing.length) {
            const values = await matchFillsToOrders(account, missing);
            const ids = await tx
              .insert(fills)
              .values(values)
              .onConflictDoNothing()
              .returning({ id: fills.id });
            inserted = ids.length;
          }
          // Undo first: it releases the fills the bad run wrote off and
          // restores the lot they really closed
          undo = await undoInvertedLateFillReclaims(account, tx);
          // Every stored fill of the recover window, not only the ones just
          // inserted: a previous run may have stored them without being able
          // to place them (production BEAT 08-30); already-placed ones are
          // skipped inside
          const retry = [
            ...undo.releasedFillIds,
            ...(windowFillIds ? await windowFillIds(tx) : []),
          ];
          recovered = await reclaimWithRecoveredFills(account, tx, retry);
          phantom = await reclaimPhantomOppositeLots(account, tx);
          if (!APPLY) throw new Rollback();
        });
      } catch (e) {
        if (!(e instanceof Rollback)) throw e;
      }
      return { undo, recovered, phantom, inserted };
    },
  );
  if (!outcome.acquired) {
    console.log('  台账锁被占，已跳过（稍后重跑）');
    continue;
  }
  const { undo, recovered, phantom, inserted } = outcome.value;
  const verb = APPLY ? '已' : '将';
  console.log(
    `  撤销倒置核销：${verb}恢复批次 ${undo.lotsRestored} 个、删除幽灵批次 ${undo.phantomLotsDeleted} 个，释放成交 ${undo.releasedFillIds.length} 笔`,
  );
  for (const sk of undo.skipped) console.log(`    跳过：${sk}`);
  if (recovered.skipped) {
    console.log(`  成交回收：跳过（${recovered.skipped}）`);
  }
  console.log(
    `  成交回收：${verb}写入找回成交 ${inserted} 笔；${recovered.fills} 笔成交回收冲平量 ${recovered.reclaimedQty}`,
  );
  for (const u of recovered.unreclaimed) {
    console.log(
      `    成交 ${u.fillId} 还剩 ${u.qty} 无冲平行可回收（不开新批次，只写成交）`,
    );
  }
  if (phantom.skipped) {
    console.log(`  反向幽灵批次：跳过（${phantom.skipped}）`);
  } else {
    console.log(
      `  反向幽灵批次：${verb}修复 ${phantom.lots} 个，回收冲平量 ${phantom.reclaimedQty}`,
    );
  }
  if (!APPLY) console.log('  （dry-run，未写入）');
}
process.exit(0);
