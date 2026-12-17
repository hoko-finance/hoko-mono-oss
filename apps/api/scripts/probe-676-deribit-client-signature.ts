/**
 * #676 live verification: after Deribit token exchange switches to
 * `client_signature`, HTTP GET `public/auth` really accepts it, and the token
 * obtained can complete private read-only calls.
 *
 * The docs (.claude/skills/deribit-api/references/articles/authentication.md)
 * only describe the signature method in the WebSocket section; the
 * `public/auth` parameter table lists the grant_type enum but doesn't say
 * whether HTTP works — so it takes one real call. Read-only:
 * verifyCredentials (public/auth + get_account_summaries) + getBalances; no
 * placing, no canceling. Outputs only the verdict; prints no key material.
 *
 * Usage: bun run scripts/probe-676-deribit-client-signature.ts \
 *         --account=<deribit demo exchange_accounts.id>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (n: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const accountId = arg('account');
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(2);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
// Test environment only: this probe verifies an auth method; there is no
// reason to touch a live key
if (account?.exchange !== 'deribit' || account.simulated !== true) {
  console.error('账户须为 deribit 且 simulated=true');
  process.exit(2);
}

const client = getAdapter('deribit').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
);
try {
  const check = await client.verifyCredentials();
  console.log(
    `[verify] valid=${check.valid} accountId=${check.accountId ?? '-'} ` +
      `read=${check.permissions.read} trade=${check.permissions.trade} ` +
      `withdraw=${check.permissions.withdraw}` +
      (check.reason
        ? ` reason=${check.reason.code} ${check.reason.message}`
        : ''),
  );
  const balances = await client.getBalances();
  console.log(
    `[balances] ${balances.length} currencies: ${balances.map((b) => b.currency).join(',')}`,
  );
} finally {
  await client.close();
  process.exit(0);
}
