/**
 * One-off backfill: fill in the margin mode of claimed child orders that
 * were stored without one, then rerun the #768 recompute.
 *
 * ## Background
 * Claimed child orders took their margin mode only from the parent order. A
 * TP/SL set on the position after opening has no parent, so the claimed row
 * and (via repairFillAttribution) its fills stayed `margin_mode=null`. Those
 * fills had usually been projected before the claim (still external, no
 * reduce-only flag → unknown in hedge mode), and the #768 recompute that
 * should upgrade them requires a known fill mode — so they stayed "无法归因"
 * (production 2026-10-15, Bitget MUBARAK isolated short: 3 of 4 close rows).
 * New claims now fall back to the child order's own read-back; this repairs
 * the rows claimed before that.
 *
 * ## What it does, per named account
 * 1. Lists perp orders with `origin='exchange'` and `margin_mode` null;
 * 2. re-reads each from the exchange (`getOrder`, read-only) for its mode —
 *    never inferred from the lot it closed: that would make the recompute's
 *    "fill mode = lot mode" check pass by construction. Not found (past the
 *    exchange's retention) or no mode → left null and listed;
 * 3. under the ledger lock, in one transaction: writes the mode onto the
 *    order and onto its fills that are still null, then runs
 *    `reattributeRepairedCloses` (the production recompute, all history).
 *
 * ## Safety
 * - accounts must be named (`--account`; candidates via
 *   `scripts/list-accounts.ts`), live rows need `--allow-live`, the
 *   production DB needs `--allow-prod` (scripts/lib/script-accounts.ts);
 * - dry-run by default: exchange reads happen, DB writes run inside the
 *   transaction and roll back, so the printed counts are what `--apply`
 *   would change; writes need `--confirm-host` (./lib/db-target-guard.ts).
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/backfill-claimed-margin-mode.ts --account=<id>
 *   bun --env-file=../../.env run scripts/backfill-claimed-margin-mode.ts --account=<id> --apply --confirm-host=localhost
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { env } from '../src/lib/env';
import { withLock } from '../src/lib/lock';
import {
  LOT_LOCK_TTL_MS,
  lotLockKey,
  reattributeRepairedCloses,
} from '../src/lib/position-lots';
import { guardDbTarget } from './lib/db-target-guard';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/backfill-claimed-margin-mode.ts --account=<id>[,<id>…] [--allow-live] [--apply --confirm-host=<host>]';

const APPLY = process.argv.includes('--apply');
const rows = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['okx', 'bitget'],
});
const target = guardDbTarget({ url: env.DATABASE_URL, write: APPLY });
console.log(
  `目标库 ${target.label}（${APPLY ? '写入' : 'dry-run，事务内试跑后回滚'}）`,
);

const { fills, orders } = schema;

/** Sentinel that dry-run throws to roll back the transaction */
class Rollback extends Error {}

/** All history in one call: this is a one-off, not the per-round batch */
const RECOMPUTE_LIMIT = 100_000;

for (const account of rows) {
  const pending = await db
    .select({
      id: orders.id,
      symbol: orders.symbol,
      exchangeOrderId: orders.exchangeOrderId,
    })
    .from(orders)
    .where(
      and(
        eq(orders.exchangeAccountId, account.id),
        eq(orders.marketType, 'perp'),
        eq(orders.origin, 'exchange'),
        isNull(orders.marginMode),
        isNotNull(orders.exchangeOrderId),
      ),
    );
  console.log(
    `account=${account.id} (${account.exchange}) 缺保证金模式的代发单 ${pending.length} 张`,
  );
  if (!pending.length) continue;

  const client = getAdapter(account.exchange).createPrivateClient(
    decryptCredentials<ExchangeCredentials>(account),
  );
  const resolved: { id: string; mode: 'cross' | 'isolated' }[] = [];
  for (const o of pending) {
    try {
      const order = await client.getOrder(
        { exchange: account.exchange, marketType: 'perp', symbol: o.symbol },
        { orderId: o.exchangeOrderId as string },
      );
      if (order.marginMode) {
        resolved.push({ id: o.id, mode: order.marginMode });
      } else {
        console.log(
          `  未修：${o.symbol} ${o.exchangeOrderId} 交易所没回保证金模式`,
        );
      }
    } catch (e) {
      console.log(
        `  未修：${o.symbol} ${o.exchangeOrderId} 回查失败（${e instanceof Error ? e.message : String(e)}）`,
      );
    }
  }

  const outcome = await withLock(
    lotLockKey(account.id),
    LOT_LOCK_TTL_MS,
    async () => {
      const r = { orders: 0, fills: 0, closes: 0 };
      try {
        await db.transaction(async (tx) => {
          for (const { id, mode } of resolved) {
            const o = await tx
              .update(orders)
              .set({ marginMode: mode })
              .where(and(eq(orders.id, id), isNull(orders.marginMode)))
              .returning({ id: orders.id });
            const f = await tx
              .update(fills)
              .set({ marginMode: mode })
              .where(and(eq(fills.orderId, id), isNull(fills.marginMode)))
              .returning({ id: fills.id });
            r.orders += o.length;
            r.fills += f.length;
          }
          r.closes = await reattributeRepairedCloses(account, {
            conn: tx,
            limit: RECOMPUTE_LIMIT,
          });
          if (!APPLY) throw new Rollback();
        });
      } catch (e) {
        if (!(e instanceof Rollback)) throw e;
      }
      return r;
    },
  );
  if (!outcome.acquired) {
    console.log(`  台账锁被占，已跳过（稍后重跑）`);
    continue;
  }
  const { orders: o, fills: f, closes: c } = outcome.value;
  console.log(
    `  ${APPLY ? '已' : '将'}补订单 ${o} 张、成交 ${f} 笔，平仓行改为可归因 ${c} 行${APPLY ? '' : '（dry-run，未写入）'}`,
  );
}
process.exit(0);
