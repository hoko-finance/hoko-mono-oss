/**
 * Smoke test: this round's two new upstream chains, against the real exchange
 * (using a bound account's credentials).
 *
 * 1. `getFundingHistory` — OKX / Bitget paid funding-fee records (the
 *    separate row on the review page);
 * 2. Deribit `getFills` — option fill details (prerequisite for the lot
 *    ledger; previously a throw TODO).
 *
 * Read-only: no orders, no DB writes; prints no key material. An empty result
 * **does not count as a pass**; it is reported explicitly as "fetched 0
 * rows" — on demo trading with no fills / no overnight positions it is 0 by
 * nature, which is idling, not verification.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-funding-deribit-fills.ts --account=<id>[,<id>…] [--allow-live]
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

const LOOKBACK_MS = 7 * 86_400_000;
const since = Date.now() - LOOKBACK_MS;

function fail(label: string, e: unknown): void {
  const err = e as { name?: string; message?: string; cause?: unknown };
  console.log(`  ${label}: FAIL ${err.name}: ${err.message}`);
  let c = err.cause as
    | { name?: string; message?: string; cause?: unknown }
    | undefined;
  let depth = 0;
  while (c && depth++ < 4) {
    console.log(
      `      cause[${depth}]: ${c.name ?? typeof c}: ${c.message ?? String(c)}`,
    );
    c = c.cause as typeof c;
  }
}

// Only run explicitly named rows; no more full-table scans (#679, rationale in
// scripts/lib/script-accounts.ts)
const rows = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-funding-deribit-fills.ts --account=<id>[,<id>…] [--allow-live]',
});
for (const row of rows) {
  if (row.status !== 'active') continue;
  const credentials = decryptCredentials<ExchangeCredentials>(row);
  const client = getAdapter(row.exchange).createPrivateClient(credentials);
  console.log(
    `[account] ${row.exchange} simulated=${row.simulated} key=${row.apiKeyMasked}`,
  );

  if (client.getFundingHistory) {
    const t = Date.now();
    try {
      const list = await client.getFundingHistory({ since, type: 'perp' });
      console.log(
        `  getFundingHistory: OK (${Date.now() - t}ms) ${list.length} 条`,
      );
      for (const r of list.slice(0, 3)) {
        console.log(
          `      ${r.ref.symbol} ${r.amount} ${r.currency || '(无币种)'} ` +
            `id=${r.recordId} ts=${new Date(r.ts).toISOString()}`,
        );
      }
      // The dedupe key must really be unique, or onConflictDoNothing swallows
      // real records
      const ids = new Set(list.map((r) => r.recordId));
      console.log(
        `      recordId 唯一性: ${ids.size}/${list.length}` +
          (ids.size === list.length ? ' ✓' : ' ✗ 有重复，去重键不成立'),
      );
      const noCcy = list.filter((r) => !r.currency).length;
      if (noCcy > 0)
        console.log(`      ⚠️ ${noCcy} 条没有币种（会落进「未折算」计数）`);
    } catch (e) {
      fail('getFundingHistory', e);
    }
  } else {
    console.log('  getFundingHistory: 未实现（capability-gated，跳过）');
  }

  if (row.exchange === 'deribit') {
    const t = Date.now();
    try {
      const list = await client.getFills({ since, type: 'option' });
      console.log(
        `  getFills(option): OK (${Date.now() - t}ms) ${list.length} 条`,
      );
      for (const f of list.slice(0, 3)) {
        console.log(
          `      ${f.ref.symbol} ${f.side} qty=${f.quantity} px=${f.price} ` +
            `fee=${f.fee} ${f.feeCurrency} ${f.liquidity} ts=${new Date(f.ts).toISOString()}`,
        );
      }
      const ids = new Set(list.map((f) => f.fillId));
      console.log(
        `      fillId 唯一性: ${ids.size}/${list.length}` +
          (ids.size === list.length ? ' ✓' : ' ✗ 翻页去重没兜住'),
      );
      const bad = list.filter((f) => f.ref.marketType !== 'option');
      if (bad.length) console.log(`      ✗ ${bad.length} 条非期权混入`);
      // Perp input must return empty (this exchange is options-only here)
      const perp = await client.getFills({ since, type: 'perp' });
      console.log(`      getFills(perp) → ${perp.length} 条（应为 0）`);
    } catch (e) {
      fail('getFills(option)', e);
    }
  }
}
process.exit(0);
