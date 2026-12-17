/**
 * Smoke test: reconciliation results of the perp sync pipeline
 * (lib/perp-activity.ts) against **real exchange data**.
 *
 * Runs one round of syncPerpActivity, then prints what landed in the DB for
 * the three snapshots + the fill ledger, compared item by item against live
 * reads from the exchange. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-sync.ts --account=<okx/bitget row id>[,<id>…]
 */

import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { and, eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { syncPerpActivity } from '../src/lib/perp-activity';
import { requireScriptAccounts } from './lib/script-accounts';

const { exchangeAccounts, fills, orders, perpPlanOrders, perpPositions } =
  schema;

// Run only explicitly named rows; no more full-table scans (#679, rationale in
// scripts/lib/script-accounts.ts). This script **writes to the DB** (runs a
// real sync round); a full-table scan would sync every user in the DB
const rows = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-perp-sync.ts --account=<okx/bitget 行 id>[,<id>…]',
  exchanges: ['okx', 'bitget'],
});

for (const row of rows) {
  if (row.exchange !== 'bitget' && row.exchange !== 'okx') continue;
  console.log(
    `\n=== ${row.exchange} account=${row.id} simulated=${row.simulated} ===`,
  );

  // —— Live reads from the exchange (control group) ——
  let live = { orders: 0, positions: 0, plans: 0, fills: 0 };
  try {
    const credentials = decryptCredentials<ExchangeCredentials>(row);
    const c = getAdapter(row.exchange).createPrivateClient(credentials);
    const [o, p, pl, f] = await Promise.all([
      c.getOpenOrders('perp').catch(() => []),
      c.getPositions('perp').catch(() => []),
      c.getOpenConditionalOrders('perp').catch(() => []),
      c
        .getFills({ since: Date.now() - 86_400_000, type: 'perp' })
        .catch(() => []),
    ]);
    live = {
      orders: o.length,
      positions: p.length,
      plans: pl.length,
      fills: f.length,
    };
    console.log(
      `[交易所] 在途委托=${live.orders} 持仓=${live.positions} 计划委托=${live.plans} 24h成交=${live.fills}`,
    );
    for (const x of o) {
      console.log(
        `   委托 ${x.ref.symbol} ${x.side} ${x.quantity} @${x.price ?? 'mkt'} status=${x.status} clOrdId=${x.clientOrderId || '(无)'}`,
      );
    }
    for (const x of p) {
      console.log(
        `   持仓 ${x.ref.symbol} ${x.side} ${x.quantity} mode=${x.marginMode ?? '-'} upl=${x.unrealizedPnl}`,
      );
    }
    await c.close().catch(() => {});
  } catch (e) {
    console.log(`[交易所] 读取失败: ${(e as Error).message}`);
  }

  // —— Run one sync round ——
  const t = Date.now();
  const out = await syncPerpActivity(row.userId, row.exchange, {
    force: true,
    accountId: row.id,
  });
  console.log(
    `[同步] ${Date.now() - t}ms → ${out.error ? `error=${out.error}` : `syncedAt=${new Date(out.syncedAt ?? 0).toISOString()}`}`,
  );

  // —— What landed in the local DB ——
  const [pos, plans, localOrders, localFills, acct] = await Promise.all([
    db.query.perpPositions.findMany({
      where: eq(perpPositions.exchangeAccountId, row.id),
    }),
    db.query.perpPlanOrders.findMany({
      where: eq(perpPlanOrders.exchangeAccountId, row.id),
    }),
    db.query.orders.findMany({
      where: and(
        eq(orders.exchangeAccountId, row.id),
        eq(orders.marketType, 'perp'),
      ),
    }),
    db.query.fills.findMany({
      where: and(
        eq(fills.exchangeAccountId, row.id),
        eq(fills.marketType, 'perp'),
      ),
    }),
    db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, row.id),
    }),
  ]);
  const open = localOrders.filter((o) =>
    ['pending', 'open', 'partiallyFilled'].includes(o.status),
  );
  console.log(
    `[本地] 仓位快照=${pos.length} 计划委托快照=${plans.length} 订单行=${localOrders.length}(在途 ${open.length}) 成交行=${localFills.length}`,
  );
  console.log(
    `[本地] perps_synced_at=${acct?.perpsSyncedAt?.toISOString() ?? '(空)'} fills_cursor=${acct?.perpsFillsCursorAt?.toISOString() ?? '(空)'}`,
  );
  for (const p of pos) {
    console.log(
      `   仓位快照 ${p.symbol} ${p.side} mode=${p.marginMode} qty=${(p.data as { quantity?: string }).quantity}`,
    );
  }
  for (const o of open) {
    console.log(
      `   本地在途 ${o.symbol} ${o.side} ${o.quantity} status=${o.status} exOrdId=${o.exchangeOrderId ?? '(无)'}`,
    );
  }
  for (const f of localFills) {
    console.log(
      `   成交 ${f.symbol} ${f.side} ${f.quantity}@${f.price} fee=${f.fee}${f.feeCurrency} exOrdId=${f.exchangeOrderId ?? '(无)'}`,
    );
  }

  // —— Compare: is the exchange-has / local-lacks difference all "other-client
  // orders"? ——
  if (live.orders !== open.length) {
    console.log(
      `   ⓘ 在途委托 交易所 ${live.orders} vs 本地 ${open.length}：差额应当全部是他端单（产品决策：只镜像经本平台下的单）`,
    );
  }
  if (live.positions !== pos.length) {
    console.log(
      `   ⚠️ 持仓 交易所 ${live.positions} vs 本地 ${pos.length}：仓位是全量镜像，这里**不该**有差额`,
    );
  }
}
process.exit(0);
