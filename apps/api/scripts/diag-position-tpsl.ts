/**
 * Diagnostic: **raw payloads** of the exchange-side "position-level TP/SL"
 * read path.
 *
 * The reason it exists is specific: this read path's row fields are the only
 * part of the adapter without measured evidence. OKX's oco/conditional rows
 * share the shape of the trigger rows in orders-algo-pending (already pinned
 * by types and unit tests); Bitget's `type=tpsl` rows **don't** — the docs
 * only list fields for the trigger type, and the tpsl type was written by
 * inference. Printing the raw keys replaces inference with measurement.
 *
 * Read-only: GET throughout; no orders, no cancels, no change to any exchange
 * state. Never prints key material.
 *
 * Usage: bun --env-file=../../.env run scripts/diag-position-tpsl.ts --account=<okx/bitget row id>[,<id>…] [--allow-live]
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

/**
 * The adapter's signed GET is a private method; the diagnostic script
 * borrows it as is (rather than copying the auth logic)
 */
type RawGet = (
  path: string,
  params?: Record<string, string>,
) => Promise<unknown>;

function dump(label: string, rows: unknown): void {
  const arr = Array.isArray(rows) ? rows : [rows];
  console.log(`  ${label}: ${arr.length} 行`);
  for (const r of arr.slice(0, 3)) {
    if (r && typeof r === 'object') {
      console.log(`      keys: ${Object.keys(r as object).join(',')}`);
      console.log(`      row : ${JSON.stringify(r).slice(0, 600)}`);
    } else {
      console.log(`      row : ${JSON.stringify(r)}`);
    }
  }
}

// Run only explicitly named rows, no more full-table scans (#679; rationale
// in scripts/lib/script-accounts.ts)
const rows = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/diag-position-tpsl.ts --account=<okx/bitget 行 id>[,<id>…] [--allow-live]',
  exchanges: ['okx', 'bitget'],
});
for (const row of rows) {
  if (row.status !== 'active') continue;
  if (row.exchange !== 'okx' && row.exchange !== 'bitget') continue;
  const credentials = decryptCredentials<ExchangeCredentials>(row);
  const client = getAdapter(row.exchange).createPrivateClient(credentials);
  console.log(
    `[account] ${row.exchange} ${row.id} simulated=${row.simulated} keyMasked=${row.apiKeyMasked}`,
  );
  const get = (
    client as unknown as { get: RawGet; ensureUta?: () => Promise<void> }
  ).get.bind(client);

  const calls: [string, () => Promise<unknown>][] =
    row.exchange === 'okx'
      ? [
          ['positions', () => client.getPositions('perp')],
          [
            'algo-pending(oco)',
            () =>
              get('/api/v5/trade/orders-algo-pending', {
                ordType: 'oco',
                instType: 'SWAP',
                limit: '20',
              }),
          ],
          [
            'algo-pending(conditional)',
            () =>
              get('/api/v5/trade/orders-algo-pending', {
                ordType: 'conditional',
                instType: 'SWAP',
                limit: '20',
              }),
          ],
        ]
      : [
          ['positions', () => client.getPositions('perp')],
          [
            'unfilled-strategy(tpsl)',
            () =>
              get('/api/v3/trade/unfilled-strategy-orders', {
                category: 'USDT-FUTURES',
                type: 'tpsl',
                limit: '20',
              }),
          ],
          [
            'unfilled-strategy(trigger)',
            () =>
              get('/api/v3/trade/unfilled-strategy-orders', {
                category: 'USDT-FUTURES',
                type: 'trigger',
                limit: '20',
              }),
          ],
        ];

  for (const [label, fn] of calls) {
    try {
      dump(label, await fn());
    } catch (e) {
      const err = e as { name?: string; message?: string };
      console.log(`  ${label}: FAIL ${err.name}: ${err.message}`);
    }
  }
  await client.close();
}
process.exit(0);
