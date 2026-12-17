/**
 * Diagnostic script: verifies whether active exchange accounts' ciphertext
 * can be decrypted with the current master key, and whether the decrypted
 * credentials pass exchange verification. Outputs only conclusions; never
 * prints key material.
 * Usage: bun run scripts/diag-credentials.ts --account=<id>[,<id>…] [--allow-live]
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

// Run only explicitly named rows, no more full-table scans (#679; rationale
// in scripts/lib/script-accounts.ts)
const rows = await requireScriptAccounts({
  usage:
    'bun run scripts/diag-credentials.ts --account=<id>[,<id>…] [--allow-live]',
});
for (const row of rows) {
  if (row.status !== 'active') {
    console.log(`[skip] ${row.exchange} ${row.id} status=${row.status}`);
    continue;
  }
  let credentials: ExchangeCredentials;
  try {
    credentials = decryptCredentials<ExchangeCredentials>(row);
    console.log(
      `[decrypt] ${row.exchange} ${row.id} OK (simulated=${credentials.simulated ?? false}, keyMasked=${row.apiKeyMasked})`,
    );
  } catch (err) {
    console.log(
      `[decrypt] ${row.exchange} ${row.id} FAILED: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
    );
    continue;
  }
  try {
    const client = getAdapter(row.exchange).createPrivateClient(credentials);
    const check = await client.verifyCredentials();
    console.log(
      `[verify] ${row.exchange} ${row.id} valid=${check.valid} permissions=${JSON.stringify(check.permissions)} reason=${check.valid ? '-' : JSON.stringify(check.reason?.code ?? null)}`,
    );
    await client.close?.().catch(() => {});
  } catch (err) {
    console.log(
      `[verify] ${row.exchange} ${row.id} ERROR: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
    );
  }
}
process.exit(0);
