/**
 * Probe helper: send one signed request directly for an OKX / Bitget **demo
 * trading** account row and print the envelope verbatim. Used to check state
 * between probes (positions, strategy orders, child orders) and to clean up
 * after probes (close leftover positions, cancel orders). Bypasses the
 * adapter.
 *
 *   bun --env-file=../../.env run scripts/probe-exchange-raw-query.ts --account=<uuid> \
 *     --path=/api/v3/position/current-position --q='category=USDT-FUTURES&symbol=ADAUSDT'
 *   bun --env-file=../../.env run scripts/probe-exchange-raw-query.ts --account=<uuid> \
 *     --path=/api/v3/trade/place-order --body='{"category":"USDT-FUTURES",...}'   # --body given means POST
 */
import { createHmac } from 'node:crypto';
import { schema } from '@hoko/db';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const accountId = arg('account');
const path = arg('path');
if (!accountId || !path) {
  console.error('需要 --account 与 --path');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.simulated !== true) {
  console.error('只允许模拟盘账户行');
  process.exit(1);
}
const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);
const qs = arg('q') ? `?${arg('q')}` : '';
const body = arg('body');
const method = body ? 'POST' : 'GET';
let res: Response;
if (account.exchange === 'okx') {
  const ts = new Date().toISOString();
  const sign = createHmac('sha256', cred.apiSecret)
    .update(`${ts}${method}${path}${qs}${body ?? ''}`)
    .digest('base64');
  res = await fetch(`https://www.okx.com${path}${qs}`, {
    method,
    body,
    headers: {
      'OK-ACCESS-KEY': cred.apiKey,
      'OK-ACCESS-SIGN': sign,
      'OK-ACCESS-TIMESTAMP': ts,
      'OK-ACCESS-PASSPHRASE': cred.passphrase,
      'Content-Type': 'application/json',
      'x-simulated-trading': '1',
    },
  });
} else {
  const ts = Date.now().toString();
  const sign = createHmac('sha256', cred.apiSecret)
    .update(`${ts}${method}${path}${qs}${body ?? ''}`)
    .digest('base64');
  res = await fetch(`https://api.bitget.com${path}${qs}`, {
    method,
    body,
    headers: {
      'ACCESS-KEY': cred.apiKey,
      'ACCESS-SIGN': sign,
      'ACCESS-TIMESTAMP': ts,
      'ACCESS-PASSPHRASE': cred.passphrase,
      'Content-Type': 'application/json',
      locale: 'en-US',
      paptrading: '1',
    },
  });
}
console.log(JSON.stringify(await res.json(), null, 2));
process.exit(0);
