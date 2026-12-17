/**
 * Diagnostic script: reads the OKX account mode (acctLv) and the actual mgnMode
 * of option positions, to pin down 51010 (tdMode does not match the account
 * mode). Prints no key material.
 * Usage: bun run scripts/diag-account-mode.ts --account=<okx 行 id>[,<id>…] [--allow-live]
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

// Runs only explicitly named rows, no more full-table scan (#679; rationale in
// scripts/lib/script-accounts.ts)
const rows = await requireScriptAccounts({
  usage:
    'bun run scripts/diag-account-mode.ts --account=<okx 行 id>[,<id>…] [--allow-live]',
  exchanges: ['okx'],
});
for (const row of rows) {
  if (row.exchange !== 'okx' || row.status !== 'active') continue;
  const credentials = decryptCredentials<ExchangeCredentials>(row);
  console.log(
    `[account] ${row.id} simulated=${credentials.simulated ?? false} keyMasked=${row.apiKeyMasked}`,
  );
  const client = getAdapter('okx').createPrivateClient(credentials) as any;
  const [cfg] = await client.get('/api/v5/account/config');
  console.log(
    `[config] acctLv=${cfg.acctLv} posMode=${cfg.posMode} uid=${cfg.uid}`,
  );
  const positions = await client.get('/api/v5/account/positions', {
    instType: 'OPTION',
  });
  for (const p of positions) {
    console.log(
      `[position] ${p.instId} pos=${p.pos} posSide=${p.posSide} mgnMode=${p.mgnMode} ccy=${p.ccy}`,
    );
  }
  await client.close?.().catch(() => {});
}
process.exit(0);
