/**
 * Diagnostic script: prints the currency names from getBalances() for each
 * bound account, and the settlement currency of the two option settlement
 * families under the **exchange's own definition**. Never prints key material.
 *
 * Background: engine's plan order size-down at trigger
 * (executor.affordableBaseQty) computes how many contracts are affordable
 * from "available balance in the settlement currency", but which stablecoin
 * the premium of USDT-margined options is booked in differs across exchanges
 * (the web form has always hardcoded 'USDC'). Guessing wrong reads the balance
 * as 0 → an order that could have filled is killed, so that code is now
 * fail-open (no size-down if unreadable). This script provides the facts
 * needed to narrow the candidate set to a definite value.
 *
 * Two data sources cross-check each other:
 * ① getBalances(): which currency rows **actually exist** in the account
 *    (name casing as returned by the exchange);
 * ② getInstruments('option'): the settle column in contract metadata — the
 *    exchange's own statement of "what this contract settles in", more
 *    authoritative than balance rows (a balance only proves existence, not
 *    purpose).
 *
 * Usage: bun run scripts/diag-settle-ccy.ts --account=<id>[,<id>…] [--allow-live]
 */
import {
  type ExchangeCredentials,
  getAdapter,
  marketEnvFor,
  publicEnvConfig,
} from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

/**
 * Account environment → which public market data set to query (demo trading
 * and live have separate instrument lists)
 */
const envSeen = new Set<string>();

// Only explicitly named rows, no more full-table scans (#679; rationale in
// scripts/lib/script-accounts.ts)
const rows = await requireScriptAccounts({
  usage:
    'bun run scripts/diag-settle-ccy.ts --account=<id>[,<id>…] [--allow-live]',
});
if (!rows.length) console.log('[warn] 没有任何 exchange_accounts 行');

for (const row of rows) {
  if (row.status !== 'active') {
    console.log(`[skip] ${row.exchange} ${row.id} status=${row.status}`);
    continue;
  }
  const credentials = decryptCredentials<ExchangeCredentials>(row);
  const simulated = credentials.simulated ?? false;
  console.log(
    `\n=== [account] ${row.exchange} ${row.id} simulated=${simulated} key=${row.apiKeyMasked} ===`,
  );

  // —— ① Balance rows ——
  const client = getAdapter(row.exchange as ExchangeId).createPrivateClient(
    credentials,
  );
  try {
    const balances = await client.getBalances();
    if (!balances.length) console.log('[balances] （空）');
    for (const b of balances) {
      console.log(
        `[balance] currency=${JSON.stringify(b.currency)} available=${b.available} total=${b.total} frozen=${b.frozen} usdValue=${b.usdValue ?? '-'}`,
      );
    }
    // Account-level margin (only where implemented; e.g. Bitget UTA doesn't)
    if (client.getAccountMargin) {
      const m = await client.getAccountMargin();
      console.log(
        `[margin] available=${m.available ?? '-'} equityUsd=${m.equityUsd ?? '-'}`,
      );
    }
  } catch (e) {
    console.log(`[balances] FAILED: ${e instanceof Error ? e.message : e}`);
  } finally {
    await client.close?.().catch(() => {});
  }

  // —— ② Settlement currency in contract metadata (queried once per
  // "exchange × environment") ——
  const env = marketEnvFor(row.exchange as ExchangeId, simulated);
  const envKey = `${row.exchange}:${env}`;
  if (envSeen.has(envKey)) continue;
  envSeen.add(envKey);

  const pub = getAdapter(row.exchange as ExchangeId).createPublicClient(
    publicEnvConfig(row.exchange as ExchangeId, env),
  );
  try {
    const metas = await pub.getInstruments('option');
    /**
     * option.settle (coin/usd) → settle currency reported by the exchange →
     * count + one sample
     */
    const bySettle = new Map<
      string,
      Map<string, { count: number; sample: string }>
    >();
    for (const m of metas) {
      const kind = m.option?.settle ?? 'unknown';
      const ccy = m.settle;
      const inner = bySettle.get(kind) ?? new Map();
      const cur = inner.get(ccy);
      inner.set(ccy, {
        count: (cur?.count ?? 0) + 1,
        sample: cur?.sample ?? m.rawSymbol,
      });
      bySettle.set(kind, inner);
    }
    console.log(
      `[instruments] ${row.exchange} env=${env} 共 ${metas.length} 条`,
    );
    for (const [kind, inner] of bySettle) {
      for (const [ccy, v] of inner) {
        console.log(
          `[settle] option.settle=${kind} → settleCcy=${JSON.stringify(ccy)} 条数=${v.count} 样本=${v.sample}`,
        );
      }
    }
  } catch (e) {
    console.log(`[instruments] FAILED: ${e instanceof Error ? e.message : e}`);
  } finally {
    await pub.close?.().catch(() => {});
  }
}

process.exit(0);
