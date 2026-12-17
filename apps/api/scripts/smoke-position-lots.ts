/**
 * Smoke test: reconciliation results of the lot ledger (lib/position-lots.ts)
 * against **real exchange data**.
 *
 * Runs one sync round + ledger projection, then prints "snapshot vs ledger"
 * per (contract, side), and lists lot composition and recent close
 * attributions. Prints no key material.
 *
 * ## ⚠️ No-op warning (the same pitfall recorded in memory
 * `perp-gone-settle-done`)
 * Running this script as-is very likely verifies nothing — it will just tell
 * you "ledger and snapshot agree", which necessarily holds on an account with
 * **not a single other-client fill**. Both paths that actually need verifying
 * require **manually creating the window**:
 *
 * 1. **Other-client fill** (`source='external'`): add to the position once by
 *    hand in the exchange app, or let an exchange-side plan order / attached
 *    TP-SL trigger a close once. Without this step, not one line of
 *    `matchFillsToOrders`'s external branch runs, and that is exactly the core
 *    of this change (the original implementation did `return []` there).
 * 2. **Beyond the lookback window**: move an account's fill cursor
 *    (`perps_fills_cursor_at`) back more than 3 days, or close on the exchange
 *    side and wait out the lookback window, so the "ledger > snapshot" forced
 *    write-off branch really runs once (it writes `pnl_basis='unknown'` and
 *    emits an audit log).
 *
 * Script (one-to-one with the end-to-end cases at the end of
 * position-lots.test.ts):
 *   Hoko opens → manual add in exchange app → Hoko partial close → exchange-
 *   side triggered close
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-position-lots.ts
 */

import { schema } from '@hoko/db';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { syncPerpActivity } from '../src/lib/perp-activity';
import { projectAccountLots } from '../src/lib/position-lots';

const {
  exchangeAccounts,
  fills,
  optionPositions,
  perpPositions,
  positionLotCloses,
  positionLots,
} = schema;

const TOL = (total: number) => Math.max(1e-8, Math.abs(total) * 1e-6);

const rows = await db.query.exchangeAccounts.findMany({
  where: eq(exchangeAccounts.status, 'active'),
});

let mismatches = 0;

for (const row of rows) {
  console.log(
    `\n=== ${row.exchange} account=${row.id} simulated=${row.simulated} ===`,
  );

  // —— Run a sync round first (snapshots + fill ingestion + ledger projection
  // all hang off it) ——
  if (row.exchange === 'okx' || row.exchange === 'bitget') {
    const out = await syncPerpActivity(row.userId, row.exchange, {
      force: true,
      accountId: row.id,
    });
    console.log(
      `[同步] syncedAt=${out.syncedAt ?? '-'} error=${out.error ?? '-'}`,
    );
  }
  // Push the projection once more explicitly: the one inside sync is wrapped
  // fire-and-forget with catch; here we need its return value to see how many
  // fills were consumed
  const proj = await projectAccountLots(row);
  console.log(
    `[投影] 消费成交=${proj.consumed} 追平=${proj.caughtUp} 对账改写=${proj.reconciled}${proj.skipped ? ' (被并发锁跳过)' : ''}`,
  );

  // —— Fill attribution breakdown: external at 0 means the "other-client fill"
  // path went unverified ——
  const bySource = await db
    .select({
      source: fills.source,
      n: sql<string>`count(*)`,
    })
    .from(fills)
    .where(eq(fills.exchangeAccountId, row.id))
    .groupBy(fills.source);
  const external = Number(
    bySource.find((s) => s.source === 'external')?.n ?? 0,
  );
  console.log(
    `[成交] ${bySource.map((s) => `${s.source}=${s.n}`).join(' ') || '(无)'}`,
  );
  if (external === 0) {
    console.log(
      '   ⚠️ external=0：本轮**没有验到他端成交**。请在交易所 App 里手动加/平一次仓再跑，否则这一项是空转',
    );
  }

  // —— Snapshot vs ledger, per (contract, side) ——
  const [perps, options, lots] = await Promise.all([
    db.query.perpPositions.findMany({
      where: eq(perpPositions.exchangeAccountId, row.id),
    }),
    db.query.optionPositions.findMany({
      where: eq(optionPositions.exchangeAccountId, row.id),
    }),
    db
      .select()
      .from(positionLots)
      .where(
        and(
          eq(positionLots.exchangeAccountId, row.id),
          gt(sql`${positionLots.remainingQty}::numeric`, 0),
        ),
      )
      .orderBy(positionLots.openedAt),
  ]);

  const snapshot = new Map<string, number>();
  for (const p of [...perps, ...options]) {
    const key = `${p.symbol}:${p.side}`;
    snapshot.set(key, (snapshot.get(key) ?? 0) + Number(p.data.quantity || 0));
  }
  const ledger = new Map<string, { known: number; genesis: number }>();
  for (const l of lots) {
    const key = `${l.symbol}:${l.side}`;
    const slot = ledger.get(key) ?? { known: 0, genesis: 0 };
    const q = Number(l.remainingQty) || 0;
    if (l.source === 'genesis') slot.genesis += q;
    else slot.known += q;
    ledger.set(key, slot);
  }

  const keys = new Set([...snapshot.keys(), ...ledger.keys()]);
  if (keys.size === 0) console.log('[对账] 无持仓、无批次');
  for (const key of keys) {
    const snap = snapshot.get(key) ?? 0;
    const led = ledger.get(key) ?? { known: 0, genesis: 0 };
    const total = led.known + led.genesis;
    const ok = Math.abs(total - snap) <= TOL(Math.max(snap, total));
    if (!ok) mismatches += 1;
    console.log(
      `[对账] ${ok ? '✅' : '❌'} ${key} 快照=${snap} 台账=${total}（可归因 ${led.known} + 来源不明 ${led.genesis}）`,
    );
  }

  // —— Lot composition ——
  for (const l of lots) {
    console.log(
      `   批次 ${l.symbol} ${l.side} 余量=${l.remainingQty}/${l.openQty} 成本=${l.entryPrice ?? '(未知)'} 来源=${l.source} 开于=${l.openedAt.toISOString()}`,
    );
  }

  // —— Recent close attributions: the unknown ratio is the metric to watch
  // most for this change ——
  const closes = await db
    .select()
    .from(positionLotCloses)
    .where(eq(positionLotCloses.exchangeAccountId, row.id))
    .orderBy(desc(positionLotCloses.closedAt))
    .limit(10);
  const unknown = closes.filter((c) => c.pnlBasis === 'unknown').length;
  console.log(
    `[复盘] 最近 ${closes.length} 条平仓归集，其中无法归因 ${unknown} 条`,
  );
  for (const c of closes) {
    console.log(
      `   平仓 ${c.symbol} ${c.side} 量=${c.qty} 平仓价=${c.closePrice ?? '(未知)'} 盈亏=${c.realizedPnlUsd ?? '(无法归因)'} basis=${c.pnlBasis} 于=${c.closedAt.toISOString()}`,
    );
  }
}

console.log(
  `\n=== 结束：对账不一致 ${mismatches} 项 ===${mismatches ? '（不一致 = 投影或对账有 bug，不该出现：对账那一步本身就会把差额抹平）' : ''}`,
);
await db.$client.end({ timeout: 5 });
process.exit(mismatches > 0 ? 1 : 0);
