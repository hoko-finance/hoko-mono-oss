/**
 * Smoke test: `getPositionHistory` (#1283) against the real exchange, using
 * a named account row's credentials.
 *
 * Read-only: no orders, no DB writes, prints no key material. Reports what
 * the review page's funding pairing relies on: record keys unique (OKX
 * posId reuse), closed vs still-open (OKX type=1), and the window actually
 * covered (Bitget walks 30-day slices). An empty result is reported as such,
 * not as a pass.
 *
 * `--json=<file>` dumps the mapped records, for diffing against a raw
 * response from scripts/probe-exchange-raw-query.ts.
 *
 * `--sync` additionally runs one real `syncExchangePositionHistory` round
 * (#1284) — **writes exchange_position_history** for the named rows — and
 * checks the table against the adapter's records row by row. Running it
 * twice must give the same table.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-position-history.ts --account=<id>[,<id>…] [--days=90] [--json=<file>] [--sync] [--allow-live]
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { syncExchangePositionHistory } from '../src/lib/exchange-position-history';
import { requireScriptAccounts } from './lib/script-accounts';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const days = Number(arg('days') ?? 90);
const since = Date.now() - days * 86_400_000;
const jsonOut = arg('json');
const doSync = process.argv.includes('--sync');
const iso = (ms: number) => new Date(ms).toISOString();

const rows = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-position-history.ts --account=<id>[,<id>…] [--days=90] [--json=<file>] [--sync] [--allow-live]',
});
const dump: Record<string, unknown> = {};
for (const row of rows) {
  const client = getAdapter(row.exchange).createPrivateClient(
    decryptCredentials<ExchangeCredentials>(row),
  );
  console.log(
    `[account] ${row.exchange} simulated=${row.simulated} key=${row.apiKeyMasked}`,
  );
  if (!client.getPositionHistory) {
    console.log('  getPositionHistory: 未实现（capability-gated，跳过）');
    continue;
  }
  const t = Date.now();
  try {
    if (doSync) await syncExchangePositionHistory(row, client);
    const list = await client.getPositionHistory({ since });
    dump[row.id] = list;
    console.log(
      `  getPositionHistory: OK (${Date.now() - t}ms) ${list.length} 条（回看 ${days} 天）`,
    );
    if (list.length === 0) continue;
    const keys = new Set(list.map((r) => r.recordKey));
    console.log(
      `  recordKey 唯一: ${keys.size}/${list.length}${keys.size === list.length ? ' ✓' : ' ✗'}`,
    );
    const open = list.filter((r) => !r.closed).length;
    console.log(`  已平完 ${list.length - open} / 未平完 ${open}`);
    const ts = list.map((r) => r.updatedAt);
    console.log(
      `  updatedAt 跨度 ${iso(Math.min(...ts))} → ${iso(Math.max(...ts))}`,
    );
    const funded = list.filter((r) => Number(r.funding) !== 0);
    console.log(
      `  资金费非零 ${funded.length} 条，合计 ${funded.reduce((s, r) => s + Number(r.funding), 0)}`,
    );
    const noQty = list.filter((r) => r.openQuantity === undefined).length;
    if (noQty > 0) console.log(`  ⚠️ ${noQty} 条没有数量（合约表缺乘数）`);
    if (doSync) {
      const stored = await db
        .select()
        .from(schema.exchangePositionHistory)
        .where(eq(schema.exchangePositionHistory.exchangeAccountId, row.id));
      const byKey = new Map(stored.map((s) => [s.recordKey, s]));
      // Compare numerically: numeric columns come back normalized
      const same = (a: string | null | undefined, b: string | undefined) =>
        (a == null ? undefined : Number(a)) ===
        (b === undefined ? undefined : Number(b));
      const bad = list.filter((r) => {
        const s = byKey.get(r.recordKey);
        return (
          !s ||
          s.closed !== r.closed ||
          s.side !== r.side ||
          s.marginMode !== r.marginMode ||
          s.symbol !== r.ref.symbol ||
          s.openedAt.getTime() !== r.openedAt ||
          s.exchangeUpdatedAt.getTime() !== r.updatedAt ||
          !same(s.pnl, r.pnl) ||
          !same(s.fee, r.fee) ||
          !same(s.funding, r.funding) ||
          !same(s.openQuantity, r.openQuantity) ||
          !same(s.closedQuantity, r.closedQuantity)
        );
      });
      console.log(
        `  表内 ${stored.length} 行；与接口逐条比对 ${list.length - bad.length}/${list.length} 一致` +
          (bad.length
            ? ` ✗ 不一致：${bad
                .slice(0, 5)
                .map((r) => r.recordKey)
                .join(', ')}`
            : ' ✓'),
      );
      const open = stored.filter((s) => !s.closed);
      for (const s of open) {
        console.log(
          `  未平完：${s.symbol} ${s.side} ${s.marginMode} key=${s.recordKey} 已平 ${s.closedQuantity}/${s.openQuantity}`,
        );
      }
    }
  } catch (e) {
    let err = e as { name?: string; message?: string; cause?: unknown };
    console.log(`  getPositionHistory: FAIL ${err.name}: ${err.message}`);
    for (let depth = 1; err.cause && depth <= 4; depth++) {
      err = err.cause as typeof err;
      console.log(`      cause[${depth}]: ${err.name}: ${err.message}`);
    }
  }
}
if (jsonOut) await Bun.write(jsonOut, JSON.stringify(dump, null, 2));
process.exit(0);
