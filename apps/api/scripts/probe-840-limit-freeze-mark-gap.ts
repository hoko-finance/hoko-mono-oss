/**
 * Probe (PR #840): does the margin frozen by a limit order include the
 * immediate unrealized loss of the "order price − mark price" gap?
 *
 * Origin: a user's Bitget App screenshot, WLDUSDT 75x limit 0.5541, max open
 * long 265.41 / max open short 291.95 USDT, a 10% gap between sides. Working
 * back from "frozen = notional/leverage + fees + max(0, immediate unrealized
 * loss at mark price)", the limit is only 0.14% above mark, ×75 = 10% of
 * margin. This repo's `maxPerpQuantity` (the local fallback, relied on when
 * isolated Bitget cannot query the exchange) lacks this term, so max open
 * long comes out too large at high leverage. This measures the formula before
 * deciding whether to change it.
 *
 * Script (read-only, places no orders):
 * - Bitget: `POST /api/v3/account/max-open-available` with `size`, asked once
 *   at each of five limit prices mark ×(1−2%, −0.5%, 0, +0.5%, +2%), reading
 *   buyOpenCost / sellOpenCost and comparing with two candidate formulas:
 *   A = notional/leverage + two fees of 0.06%;
 *   B = A + the unrealized-loss term;
 * - OKX: `/api/v5/account/max-size` returns only size, not cost, so compare
 *   **size ratios**: qty(P)/qty(M) gets one prediction each from A and B; see
 *   which one the actual lands on.
 *
 * Usage: cd apps/api && bun --env-file=../../.env scripts/probe-840-limit-freeze-mark-gap.ts \
 *         --account=<bitget uuid>[,<okx uuid>] [--symbol=BTC-USDT-PERP] [--size=0.01]
 */
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';
import { perpInstrumentMeta } from '../src/lib/perp-order';
import { requireScriptAccounts } from './lib/script-accounts';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const SYMBOL = arg('symbol') ?? 'BTC-USDT-PERP';
const SIZE = Number(arg('size') ?? '0.01');
/**
 * Regular-tier taker fees on both exchanges (Bitget 0.06%, OKX 0.05%),
 * reserved for two fills (open + close)
 */
const FEE = { bitget: 0.0006, okx: 0.0005 } as const;
const OFFSETS = [-0.02, -0.005, 0, 0.005, 0.02];

const roundTo = (v: number, step: number) => {
  const dp = Math.max(0, Math.ceil(-Math.log10(step)));
  return (Math.round(v / step) * step).toFixed(dp);
};
const f = (v: number, dp = 4) => v.toFixed(dp);

interface BitgetRaw {
  available?: string;
  buyOpenCost?: string;
  sellOpenCost?: string;
  maxBuyOpen?: string;
  maxSellOpen?: string;
}

async function probeBitget(credentials: ExchangeCredentials): Promise<void> {
  const client = getAdapter('bitget').createPrivateClient(
    credentials,
    optionAdapterConfig('bitget'),
  );
  const ref = {
    exchange: 'bitget' as const,
    marketType: 'perp' as const,
    symbol: SYMBOL,
  };
  const lev = await client.getLeverage(ref, 'cross');
  const L = lev.long ?? lev.short;
  if (!L) throw new Error(`读不到全仓杠杆 ${JSON.stringify(lev)}`);
  const meta = await perpInstrumentMeta('bitget', SYMBOL, true);
  const t = await getPublicClient('bitget', { simulated: true }).getTicker(ref);
  const M = Number(t.markPrice);
  console.log(
    `\n=== bitget ${SYMBOL} 全仓 ${L}x 标记价=${M} 最新=${t.last} size=${SIZE} ===`,
  );
  // The endpoint is a private adapter method; the probe hits the raw endpoint
  // directly (read-only, 5 req/s)
  const post = (
    client as unknown as {
      post: (path: string, payload: unknown) => Promise<BitgetRaw | null>;
    }
  ).post.bind(client);
  const bitgetSymbol = SYMBOL.replace('-USDT-PERP', 'USDT');
  for (const off of OFFSETS) {
    const P = Number(roundTo(M * (1 + off), meta.tickSize));
    const data = await post('/api/v3/account/max-open-available', {
      category: 'USDT-FUTURES',
      symbol: bitgetSymbol,
      orderType: 'limit',
      side: 'buy',
      price: String(P),
      size: String(SIZE),
    });
    const base = (SIZE * P) / L;
    const fee2 = SIZE * P * FEE.bitget * 2;
    const gapBuy = Math.max(0, SIZE * (P - M));
    const gapSell = Math.max(0, SIZE * (M - P));
    const buy = Number(data?.buyOpenCost);
    const sell = Number(data?.sellOpenCost);
    console.log(
      `  P=${P} (${(off * 100).toFixed(1)}%)  buyOpenCost=${f(buy)} sellOpenCost=${f(sell)}  maxBuy=${data?.maxBuyOpen} maxSell=${data?.maxSellOpen}`,
    );
    console.log(
      `    预测 A(无浮亏)=${f(base + fee2)}  B买=${f(base + fee2 + gapBuy)} B卖=${f(base + fee2 + gapSell)}  |  实际−A: 买 ${f(buy - base - fee2)} 卖 ${f(sell - base - fee2)}  浮亏项: 买 ${f(gapBuy)} 卖 ${f(gapSell)}`,
    );
  }
}

async function probeOkx(credentials: ExchangeCredentials): Promise<void> {
  const client = getAdapter('okx').createPrivateClient(
    credentials,
    optionAdapterConfig('okx'),
  );
  const ref = {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: SYMBOL,
  };
  // OKX max-size accepts a leverage param, so other multiples can be queried
  // without changing account settings (--lev=10)
  const lev = await client.getLeverage(ref, 'cross');
  const L = Number(arg('lev') ?? lev.long ?? lev.short);
  if (!L || !client.getPerpMaxOpen)
    throw new Error('读不到杠杆或无 getPerpMaxOpen');
  const meta = await perpInstrumentMeta('okx', SYMBOL, true);
  const t = await getPublicClient('okx', { simulated: true }).getTicker(ref);
  const M = Number(t.markPrice);
  console.log(`\n=== okx ${SYMBOL} 全仓 ${L}x 标记价=${M} 最新=${t.last} ===`);
  const at = async (P: number) =>
    client.getPerpMaxOpen?.(ref, {
      marginMode: 'cross',
      orderType: 'limit',
      price: String(P),
      leverage: { long: L, short: L },
    });
  const unitA = (P: number) => P / L + P * FEE.okx * 2;
  const unitB = (P: number, side: 'buy' | 'sell') =>
    unitA(P) + Math.max(0, side === 'buy' ? P - M : M - P);
  const q0 = await at(M);
  console.log(`  P=M: buy=${q0?.buy} sell=${q0?.sell}`);
  for (const off of OFFSETS) {
    if (off === 0) continue;
    const P = Number(roundTo(M * (1 + off), meta.tickSize));
    const q = await at(P);
    const rb = Number(q?.buy) / Number(q0?.buy);
    const rs = Number(q?.sell) / Number(q0?.sell);
    console.log(
      `  P=${P} (${(off * 100).toFixed(1)}%)  buy=${q?.buy} sell=${q?.sell}  比值 买 ${f(rb)} 卖 ${f(rs)}  |  预测A 买 ${f(unitA(M) / unitA(P))} 卖 同  预测B 买 ${f(unitB(M, 'buy') / unitB(P, 'buy'))} 卖 ${f(unitB(M, 'sell') / unitB(P, 'sell'))}`,
    );
  }
}

const rows = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env scripts/probe-840-limit-freeze-mark-gap.ts --account=<bitget uuid>[,<okx uuid>] [--symbol=BTC-USDT-PERP] [--size=0.01]',
  exchanges: ['bitget', 'okx'],
});
for (const row of rows) {
  const credentials = decryptCredentials<ExchangeCredentials>(row);
  try {
    if (row.exchange === 'bitget') await probeBitget(credentials);
    else await probeOkx(credentials);
  } catch (e) {
    console.log(
      `  ❌ ${row.exchange}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
process.exit(0);
