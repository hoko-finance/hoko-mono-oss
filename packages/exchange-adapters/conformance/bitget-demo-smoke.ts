/**
 * Bitget demo trading (Demo Trading / paptrading) private-path smoke test:
 *   bun packages/exchange-adapters/conformance/bitget-demo-smoke.ts
 *
 * Needs the demo-only key in the repo-root .env (not interchangeable with
 * live keys):
 *   BITGET_API_KEY / BITGET_API_SECRET / BITGET_API_PASSPHRASE / BITGET_SIMULATED=1
 * Run from the repo root (bun loads .env automatically). Output contains no
 * secrets.
 *
 * Really places and then cancels orders on **demo trading** (a limit order
 * far from the book + a plan order with its trigger far from the current
 * price), without touching existing positions; paper funds only, no live
 * risk. Checks:
 * - credential verification (permType parsing of the demo key, accountMode
 *   uta detection)
 * - v3 assets / positions field basis
 * - demo v3 instrument symbol basis (tested 2026-08-25: regular symbols like
 *   BTCUSDT, not v2's S prefix)
 * - the current-fund-rate endpoint (nextUpdate / fundingRateInterval)
 * - the place → list → cancel loop for limit and plan orders
 * - isolated plan orders rejected fail-closed with
 *   PLAN_MARGIN_MODE_UNSUPPORTED
 */
import { getAdapter } from '../src';
import { bitgetAuthHeaders } from '../src/adapters/bitget/rest-private';

const creds = {
  exchange: 'bitget' as const,
  apiKey: process.env.BITGET_API_KEY ?? '',
  apiSecret: process.env.BITGET_API_SECRET ?? '',
  passphrase: process.env.BITGET_API_PASSPHRASE ?? '',
  simulated: process.env.BITGET_SIMULATED === '1',
};
if (!creds.apiKey || !creds.apiSecret || !creds.passphrase) {
  console.error('missing BITGET_* env（需从仓库根目录运行以加载 .env）');
  process.exit(1);
}
if (!creds.simulated) {
  // This script places real orders: only allowed to run against demo keys
  console.error('BITGET_SIMULATED != 1：拒绝对疑似实盘 Key 跑下单冒烟');
  process.exit(1);
}
console.log(`[env] simulated=${creds.simulated} keyLen=${creds.apiKey.length}`);

const adapter = getAdapter('bitget');
const priv = adapter.createPrivateClient(creds);
const pub = adapter.createPublicClient();
const REF = {
  exchange: 'bitget',
  marketType: 'perp',
  symbol: 'BTC-USDT-PERP',
} as const;

let failures = 0;
const phase = async (name: string, fn: () => Promise<void>) => {
  console.log(`\n===== ${name}`);
  try {
    await fn();
  } catch (e) {
    failures += 1;
    const err = e as Error & { reason?: string; raw?: unknown };
    console.log(
      `FAIL ${err.constructor?.name}${err.reason ? `(${err.reason})` : ''}: ${err.message}`,
    );
    if (err.raw) console.log('raw:', JSON.stringify(err.raw).slice(0, 300));
  }
};

// P0 credential verification: permType/accountMode parsing of the demo key
// (misdetecting classic would refuse binding on the binding page)
await phase('P0 verifyCredentials', async () => {
  const r = await (
    priv as unknown as { verifyCredentials(): Promise<unknown> }
  ).verifyCredentials();
  console.log(JSON.stringify(r, null, 1));
});

// P1 balances (v3 assets field basis)
await phase('P1 getBalances', async () => {
  const rows = (await priv.getBalances()) as Array<Record<string, unknown>>;
  console.log(rows.slice(0, 5));
});

// P2 positions
await phase('P2 getPositions(perp)', async () => {
  console.log(await priv.getPositions('perp'));
});

// P3 demo instrument basis: query v3 instruments with the paptrading header
// and confirm symbols don't have the S prefix
await phase('P3 demo instruments（raw, paptrading:1）', async () => {
  const path = '/api/v3/market/instruments?category=USDT-FUTURES';
  const res = await fetch(`https://api.bitget.com${path}`, {
    headers: bitgetAuthHeaders(creds, 'GET', path),
  });
  const body = (await res.json()) as {
    code?: string;
    msg?: string;
    data?: Array<{ symbol?: string }>;
  };
  const syms = (body.data ?? []).map((r) => r.symbol);
  console.log(
    `http=${res.status} code=${body.code} count=${syms.length} sample=${syms.slice(0, 8).join(',')} hasBTCUSDT=${syms.includes('BTCUSDT')}`,
  );
  if (!syms.includes('BTCUSDT')) throw new Error('demo 合约表缺 BTCUSDT');
});

// P4 public market data: ticker + funding rate (current-fund-rate's
// nextUpdate/interval)
let mark = 0;
await phase('P4 public ticker + fundingRate', async () => {
  const t = await pub.getTicker(REF);
  mark = Number(t.markPrice ?? t.last);
  console.log(`last=${t.last} mark=${t.markPrice}`);
  const fr = await pub.getFundingRate(REF);
  console.log(
    `rate=${fr.rate} nextFundingTs=${fr.nextFundingTs}（${fr.nextFundingTs ? new Date(fr.nextFundingTs).toISOString() : 'MISSING'}） intervalHours=${fr.intervalHours}`,
  );
  if (!(fr.nextFundingTs > Date.now())) {
    throw new Error(
      'nextFundingTs 缺失或已过期（current-fund-rate 端点异常？）',
    );
  }
});

// P5 limit order loop: place a buy far from the book → visible in list →
// cancel
let orderId: string | undefined;
await phase('P5 placeOrder（限价 buy @ mark*0.5, gtc, 0.001）', async () => {
  if (!(mark > 0)) throw new Error('no mark price from P4');
  const px = String(Math.floor((mark * 0.5) / 100) * 100);
  const o = await priv.placeOrder({
    ref: REF,
    side: 'buy',
    type: 'limit',
    price: px,
    quantity: '0.001',
    marginMode: 'cross',
    clientOrderId: `hksmoke${Date.now().toString(36)}`,
  });
  orderId = o.orderId;
  console.log(`placed orderId=${o.orderId} status=${o.status} px=${px}`);
});

await phase('P5b getOpenOrders + cancelOrder', async () => {
  const list = await priv.getOpenOrders('perp');
  console.log(
    `open=${list.length} containsOurs=${list.some((o) => o.orderId === orderId)}`,
  );
  if (orderId) {
    await priv.cancelOrder(REF, { orderId });
    console.log('canceled ok');
  }
});

// P6 plan order loop (no marginMode parameter sent; cross passes)
let algoId: string | undefined;
let algoClOid: string | undefined;
await phase(
  'P6 placeConditionalOrder（trigger buy market @ mark*1.5）',
  async () => {
    if (!(mark > 0)) throw new Error('no mark price');
    const trig = String(Math.ceil((mark * 1.5) / 100) * 100);
    algoClOid = `hksmokep${Date.now().toString(36)}`;
    const c = await priv.placeConditionalOrder({
      ref: REF,
      side: 'buy',
      quantity: '0.001',
      trigger: { source: 'mark', price: trig, direction: 'risesTo' },
      execution: { type: 'market' },
      marginMode: 'cross',
      clientOrderId: algoClOid,
    });
    algoId = c.conditionalOrderId;
    console.log(`placed algoId=${algoId} trigger=${trig} status=${c.status}`);
  },
);

await phase('P6b getOpenConditionalOrders + cancel', async () => {
  const list = await priv.getOpenConditionalOrders('perp');
  const ours = list.find((o) => o.conditionalOrderId === algoId);
  console.log(`open=${list.length} containsOurs=${!!ours}`);
  /**
   * The clientOid echo is **an observation, not an assertion**: the docs
   * state it is "Only valid when type=tpsl", so an empty readback for the
   * trigger type is expected. The platform's attribution now matches on
   * "clientOid or exchange-side orderId, either one" (see
   * perp-plan.resolvePlanLedger), so neither result affects the path. It's
   * printed to keep a record of real-account facts — if it ever echoes back,
   * Bitget has lifted the restriction and the ledger's fallback key can
   * degrade to pure insurance.
   */
  if (ours) {
    console.log(
      `clientOid echo: got=${JSON.stringify(ours.clientOrderId)} sent=${JSON.stringify(algoClOid)} matches=${ours.clientOrderId === algoClOid}`,
    );
  }
  if (algoId) {
    await priv.cancelConditionalOrder(REF, algoId);
    console.log('canceled ok');
  }
});

// P7 isolated plan orders must be rejected fail-closed (place-strategy-order
// has no marginMode parameter)
await phase('P7 isolated 计划委托应被拒', async () => {
  try {
    await priv.placeConditionalOrder({
      ref: REF,
      side: 'buy',
      quantity: '0.001',
      trigger: {
        source: 'mark',
        price: String(Math.ceil(mark * 1.5)),
        direction: 'risesTo',
      },
      execution: { type: 'market' },
      marginMode: 'isolated',
      clientOrderId: `hksmokei${Date.now().toString(36)}`,
    });
    throw new Error('UNEXPECTED: isolated plan accepted');
  } catch (e) {
    const err = e as Error & { reason?: string };
    if (err.reason !== 'PLAN_MARGIN_MODE_UNSUPPORTED') throw e;
    console.log(`rejected as expected: ${err.reason}`);
  }
});

console.log(`\n===== smoke done, failures=${failures}`);
process.exit(failures ? 1 : 0);
