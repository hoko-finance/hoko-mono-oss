/**
 * Probe #556 pre-check (read-only): SOL perp order-book depth + whether the
 * named account is clean on SOL.
 *
 * A partial fill has to be manufactured with "limit = best opposite level,
 * size > that level's resting size"; the size at the best level decides how
 * much notional this order costs — look first, then pick the size. If the
 * account has an existing position / resting order / protection leg on SOL,
 * reading back "is the attached leg still there" cannot tell whose leg it is
 * (Bitget presets are position-level, with no id pointing back to the parent
 * order), hence the account must be clean.
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-556-inspect.ts okx --account=<uuid>
 */
import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';

const { exchangeAccounts } = schema;
const EXCHANGE = (process.argv[2] ?? 'okx') as 'okx' | 'bitget';
const SYMBOL = 'SOL-USDT-PERP';
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!ACCOUNT_ID) {
  console.error('必须用 --account=<uuid> 指认账户行');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.simulated, true),
  ),
});
if (account?.simulated !== true) {
  console.error('找不到该模拟盘账户行');
  process.exit(1);
}
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  optionAdapterConfig(EXCHANGE),
);
const pub = getPublicClient(EXCHANGE, { simulated: true });
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
try {
  const book = await pub.getOrderBook(ref, 5);
  console.log('asks', JSON.stringify(book.asks.slice(0, 5)));
  console.log('bids', JSON.stringify(book.bids.slice(0, 5)));
  const pos = (await client.getPositions('perp')).filter(
    (p) => p.ref.symbol === SYMBOL,
  );
  console.log('SOL positions', JSON.stringify(pos));
  const open = (await client.getOpenOrders('perp')).filter(
    (o) => o.ref.symbol === SYMBOL,
  );
  console.log('SOL open orders', open.length);
  const tpsl = (await client.getPositionTpsl?.('perp'))?.filter(
    (t) => t.symbol === SYMBOL,
  );
  console.log('SOL position tpsl', JSON.stringify(tpsl));
  const cond = (await client.getOpenConditionalOrders('perp')).filter(
    (c) => c.ref.symbol === SYMBOL,
  );
  console.log('SOL conditional', cond.length);
} finally {
  await client.close().catch(() => {});
}
process.exit(0);
