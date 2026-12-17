/**
 * Diagnostic: print Bitget's **order history verbatim**, marking row by row how
 * our mapping classifies it.
 *
 * ## Why this script exists
 * Claiming "child orders placed by the exchange" relies entirely on
 * `delegateType` to classify them (`bitgetOrderKind` → `kind='trigger'`). That
 * enum has nearly a hundred values, and the docs disagree with measurements
 * (docs say `position_stop_loss_market`, it actually returns
 * `pos_loss_market`); when classification fails, the whole claim chain **fails
 * silently**: order row, fill attribution and notification all go missing
 * together (Issue #344: a live TP closed the position and nothing showed up in
 * the app).
 *
 * The only thing missing to fix this class of problem is **the child order's
 * real `delegateType`**. The existing probe `probe-exchange-raw-query.ts` hard-
 * rejects live account rows (a safety guard; don't dismantle it), so this one
 * is separate: **read-only, sends one hard-coded GET only** — enough, and can't
 * be repurposed.
 *
 * ## Safety
 * - Only ever sends `GET /api/v3/trade/history-orders`; path and method are
 *   module-level constants, no parameters accepted;
 * - Live account rows require an explicit `--live` (omitting it only prints a
 *   hint, no request);
 * - Credentials go only into the signature, never stdout (same repo-wide rule:
 *   plaintext keys must never hit disk or logs).
 *
 *   bun --env-file=../../.env run scripts/diag-bitget-trigger-child.ts \
 *     --account=<uuid> [--live] [--symbol=BTCUSDT] [--hours=6] [--limit=100]
 *
 * The account row id comes from `exchange_accounts` (**must be named**, like
 * the smoke scripts: without it you land on a different account and take its
 * result as the verdict). For the production DB, point `--env-file` at that
 * file.
 */
import { createHmac } from 'node:crypto';
import { schema } from '@hoko/db';
import {
  bitgetIsReduceOnly,
  bitgetOrderKind,
  bitgetTriggerLeg,
} from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

/**
 * Read-only: path and method are hard-coded here, not taken from the command
 * line — that is the script's entire capability
 */
const METHOD = 'GET';
const PATH = '/api/v3/trade/history-orders';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const accountId = arg('account');
if (!accountId) {
  console.error('需要 --account=<exchange_accounts.id>');
  process.exit(1);
}
const hours = Number(arg('hours') ?? 6);
const limit = arg('limit') ?? '100';
const symbol = arg('symbol');

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (!account) {
  console.error(`账户行不存在：${accountId}`);
  process.exit(1);
}
if (account.exchange !== 'bitget') {
  console.error(`这一行是 ${account.exchange}，本脚本只认 bitget`);
  process.exit(1);
}
if (!account.simulated && !process.argv.includes('--live')) {
  console.error(
    '这是**实盘**账户行。确认要对实盘发一条只读查询就加 --live 重跑。',
  );
  process.exit(1);
}

const cred = decryptCredentials<{
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}>(account);
const qs = new URLSearchParams({
  category: 'USDT-FUTURES',
  limit,
  startTime: String(Date.now() - hours * 3_600_000),
  ...(symbol ? { symbol } : {}),
}).toString();
const ts = Date.now().toString();
const sign = createHmac('sha256', cred.apiSecret)
  .update(`${ts}${METHOD}${PATH}?${qs}`)
  .digest('base64');
const res = await fetch(`https://api.bitget.com${PATH}?${qs}`, {
  method: METHOD,
  headers: {
    'ACCESS-KEY': cred.apiKey,
    'ACCESS-SIGN': sign,
    'ACCESS-TIMESTAMP': ts,
    'ACCESS-PASSPHRASE': cred.passphrase,
    'Content-Type': 'application/json',
    locale: 'en-US',
    // Only for demo account rows; on live it would query a different book
    ...(account.simulated ? { paptrading: '1' } : {}),
  },
});
const body = (await res.json()) as {
  code?: string;
  msg?: string;
  data?: { list?: Record<string, string | null>[] };
};
if (body.code && body.code !== '00000') {
  console.error(`Bitget 回了 ${body.code}：${body.msg ?? ''}`);
  process.exit(1);
}
const list = body.data?.list ?? [];
console.log(
  `账户 ${accountId}（${account.simulated ? '模拟盘' : '实盘'}）近 ${hours}h ${list.length} 行\n`,
);
for (const r of list) {
  const kind = bitgetOrderKind(r);
  const leg = bitgetTriggerLeg(r);
  const reduceOnly = bitgetIsReduceOnly(r);
  /**
   * The first three criteria of the fourth claim key (see claim-orders'
   * matchAttachedParent): not a known non-trigger kind + reduce-only + actually
   * filled. This line is printed so you can **see at a glance which criterion
   * blocked it** — otherwise you're guessing at a wall of undefined.
   */
  const claimable =
    (kind === undefined || kind === 'trigger') &&
    reduceOnly &&
    Number(r.cumExecQty ?? '0') > 0;
  console.log(
    [
      `${claimable ? '✅' : '  '} ${r.orderId}`,
      `${r.symbol} ${r.side}/${r.posSide ?? '-'} ${r.orderType}`,
      `成交 ${r.cumExecQty}@${r.avgPrice ?? '-'} ${r.orderStatus}`,
      `delegateType=${r.delegateType ?? '-'} execType=${r.execType ?? '-'}`,
      `reduceOnly=${r.reduceOnly ?? '-'}/${reduceOnly} tradeSide=${r.tradeSide ?? '-'} holdMode=${r.holdMode ?? '-'}`,
      `→ kind=${kind ?? 'undefined'} leg=${leg ?? '-'}`,
      `clientOid=${r.clientOid || '(空)'}`,
      new Date(Number(r.createdTime)).toISOString(),
    ].join('\n     '),
  );
  console.log('');
}
process.exit(0);
