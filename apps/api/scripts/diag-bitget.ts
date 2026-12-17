/**
 * Diagnostic: how bound Bitget accounts behave on the perp sync pipeline.
 *
 * Runs each read that perp-activity.doSync makes, one at a time, and peels
 * back layer by layer the real `cause` wrapped inside NetworkError that nobody
 * ever printed — "bitget request failed: /path" by itself carries nothing you
 * can locate. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/diag-bitget.ts --account=<bitget row id>[,<id>…] [--allow-live]
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

function report(label: string, e: unknown): void {
  const err = e as { name?: string; message?: string; cause?: unknown };
  console.log(`  ${label}: FAIL ${err.name}: ${err.message}`);
  let c = err.cause as
    | { name?: string; message?: string; code?: string; cause?: unknown }
    | undefined;
  let depth = 0;
  while (c && depth++ < 6) {
    console.log(
      `      cause[${depth}]: ${c.name ?? typeof c}: ${c.message ?? String(c)}${
        c.code ? ` (code=${c.code})` : ''
      }`,
    );
    c = c.cause as typeof c;
  }
}

// Only run explicitly named rows; no more full-table scans (#679, rationale in
// scripts/lib/script-accounts.ts)
const rows = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/diag-bitget.ts --account=<bitget 行 id>[,<id>…] [--allow-live]',
  exchanges: ['bitget'],
});
for (const row of rows) {
  if (row.exchange !== 'bitget' || row.status !== 'active') continue;
  const credentials = decryptCredentials<ExchangeCredentials>(row);
  console.log(
    `[account] ${row.id} simulated=${row.simulated} keyMasked=${row.apiKeyMasked}`,
  );
  const client = getAdapter('bitget').createPrivateClient(credentials);

  const calls: [string, () => Promise<unknown>][] = [
    ['verifyCredentials', () => client.verifyCredentials()],
    ['getOpenOrders(perp)', () => client.getOpenOrders('perp')],
    ['getPositions(perp)', () => client.getPositions('perp')],
    [
      'getOpenConditionalOrders(perp)',
      () => client.getOpenConditionalOrders('perp'),
    ],
    [
      'getFills(perp)',
      () => client.getFills({ since: Date.now() - 86_400_000, type: 'perp' }),
    ],
  ];
  for (const [label, fn] of calls) {
    const t = Date.now();
    try {
      const r = await fn();
      console.log(
        `  ${label}: OK (${Date.now() - t}ms) ${
          Array.isArray(r) ? `${r.length} 行` : JSON.stringify(r).slice(0, 140)
        }`,
      );
    } catch (e) {
      console.log(`  —— 耗时 ${Date.now() - t}ms`);
      report(label, e);
    }
  }
  await client.close().catch(() => {});
}
process.exit(0);
