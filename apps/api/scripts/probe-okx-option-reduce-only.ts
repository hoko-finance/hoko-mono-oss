/**
 * Probe (#222, Logic Audit 2026-08 H1 residual ②): does OKX honor `reduceOnly`
 * for **options** at all?
 *
 * The docs (trade-rest.md, place-order section) say reduceOnly "only applies to
 * margin spot, and to futures/perpetual in buy/sell mode" — options excluded,
 * so capability `optionReduceOnly=false`, and preventing naked shorts on close
 * relies entirely on our side (live position clamp + in-flight reservation +
 * close lock). The audit asked to measure per acctLv: if the exchange actually
 * enforces it, we get an extra hard guarantee on the exchange side.
 *
 * Method: with **no position in the contract**, place a `reduceOnly=true` buy
 * (far below best bid, can't fill).
 *   - Rejected with a "reduce-only would increase the position" kind of reason
 *     → the exchange recognizes and enforces reduceOnly;
 *   - Accepted → the param is silently ignored (cancel immediately);
 *   - Rejected as "parameter error / unsupported" → not applicable.
 * No opening: option positions opened on demo trading get stuck behind the
 * limit price band and can't be sold (see diag-okx-option-attach).
 *
 * Usage (credentials from exchange_accounts, the row must be named; demo rows
 * only):
 *   bun --env-file=../../.env run scripts/probe-okx-option-reduce-only.ts --account=<id>            # read-only: pick contract, check positions
 *   bun --env-file=../../.env run scripts/probe-okx-option-reduce-only.ts --account=<id> --confirm  # really place (cancel once accepted)
 */

import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const ACCOUNT_ID = arg('account');
const CONFIRM = process.argv.includes('--confirm');

if (!ACCOUNT_ID) {
  console.error('必须用 --account=<exchange_accounts.id> 指认账户行');
  process.exit(1);
}
const row = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, ACCOUNT_ID),
});
if (row?.exchange !== 'okx') {
  console.error(`账户行不存在或不是 OKX：${ACCOUNT_ID}`);
  process.exit(1);
}
const credentials = decryptCredentials<ExchangeCredentials>(row);
if (!('simulated' in credentials) || credentials.simulated !== true) {
  console.error('只接受模拟盘账户行（这个探针会真的挂单）');
  process.exit(1);
}

// The probe hits the native endpoint directly to see the exchange's raw ack
// (the product order path translates sCode away)
const client = getAdapter('okx').createPrivateClient(credentials) as any;
type Env<T> = { code?: string; msg?: string; data?: T[] };

const [cfg] = await client.get('/api/v5/account/config');
const acctLv = String(cfg?.acctLv);
console.log(
  `account=${row.id.slice(0, 8)} uid=${String(cfg?.uid).slice(0, 6)}… acctLv=${acctLv} posMode=${cfg?.posMode}`,
);

// Pick a contract: the nearest BTC coin-margined call expiring "next day or
// later" that has a best bid
const insts: {
  instId: string;
  expTime: string;
  optType: string;
  tickSz: string;
  minSz: string;
  state: string;
}[] = await client.get('/api/v5/public/instruments', {
  instType: 'OPTION',
  instFamily: 'BTC-USD',
});
const tomorrow = Date.now() + 86_400_000;
const candidates = insts
  .filter(
    (i) =>
      i.state === 'live' && i.optType === 'C' && Number(i.expTime) > tomorrow,
  )
  .sort((a, b) => Number(a.expTime) - Number(b.expTime));
const positions: { instId: string; pos: string }[] = await client.get(
  '/api/v5/account/positions',
  { instType: 'OPTION' },
);
const held = new Set(
  positions.filter((p) => Number(p.pos) !== 0).map((p) => p.instId),
);

let picked:
  | { instId: string; bid: number; tick: number; minSz: string }
  | undefined;
for (const i of candidates.slice(0, 60)) {
  // The method's precondition: no position in this contract
  if (held.has(i.instId)) continue;
  const [book] = await client.get('/api/v5/market/books', {
    instId: i.instId,
    sz: '1',
  });
  const bid = Number(book?.bids?.[0]?.[0] ?? 0);
  if (bid > 0) {
    picked = { instId: i.instId, bid, tick: Number(i.tickSz), minSz: i.minSz };
    break;
  }
}
if (!picked) {
  console.error('找不到有买一且无持仓的期权合约');
  process.exit(1);
}
// 40% of best bid, snapped to the price step; can't fill
const steps = Math.max(1, Math.floor((picked.bid * 0.4) / picked.tick));
const px = (steps * picked.tick).toFixed(
  Math.max(0, -Math.floor(Math.log10(picked.tick))),
);
// Option tdMode follows the account mode (resolveOkxOptionTdMode): spot mode
// accepts only cash, futures mode uses isolated for buyers
const tdMode = acctLv === '1' ? 'cash' : 'isolated';
const clOrdId = `hkprobe${Date.now().toString(36)}`;
const body = {
  instId: picked.instId,
  tdMode,
  side: 'buy',
  ordType: 'limit',
  px,
  sz: picked.minSz,
  clOrdId,
  reduceOnly: true,
};
console.log(
  `picked ${picked.instId} bid=${picked.bid} → probe px=${px} sz=${picked.minSz} tdMode=${tdMode} (无持仓)`,
);

if (!CONFIRM) {
  console.log('只读模式结束；加 --confirm 真挂单');
  process.exit(0);
}

const { status, body: env } = (await client.postRaw(
  '/api/v5/trade/order',
  body,
)) as {
  status: number;
  body: Env<{ ordId?: string; sCode?: string; sMsg?: string }>;
};
const r = env?.data?.[0];
console.log(
  `place → http=${status} code=${env?.code} msg=${env?.msg ?? ''} sCode=${r?.sCode} sMsg=${r?.sMsg ?? ''} ordId=${r?.ordId ?? '-'}`,
);

let verdict: string;
if (r?.sCode === '0') {
  verdict = 'ACCEPTED：reduceOnly 被静默忽略（无持仓的买单照样挂上）';
  const cancel = (await client.postRaw('/api/v5/trade/cancel-order', {
    instId: picked.instId,
    clOrdId,
  })) as { body: Env<{ sCode?: string; sMsg?: string }> };
  const c = cancel.body?.data?.[0];
  console.log(
    `cancel → code=${cancel.body?.code} sCode=${c?.sCode} sMsg=${c?.sMsg ?? ''}`,
  );
} else {
  verdict = `REJECTED：sCode=${r?.sCode ?? env?.code} ${r?.sMsg ?? env?.msg ?? ''}`;
}

// Final check: this order either never rested or has been canceled
const back = await client
  .get('/api/v5/trade/order', { instId: picked.instId, clOrdId })
  .then((rows: { state?: string; reduceOnly?: string }[]) => rows[0])
  .catch((e: unknown) => ({
    state: `n/a (${e instanceof Error ? e.message.slice(0, 80) : e})`,
  }));
console.log(
  `readback → state=${back?.state} reduceOnly=${'reduceOnly' in (back ?? {}) ? back?.reduceOnly : '-'}`,
);
console.log(`\nVERDICT acctLv=${acctLv}: ${verdict}`);
await client.close?.().catch(() => {});
process.exit(0);
