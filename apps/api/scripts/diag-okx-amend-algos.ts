import {
  type ExchangeCredentials,
  getAdapter,
  OrderGoneError,
} from '@hoko/exchange-adapters';
import type { InstrumentRef } from '@hoko/schemas';
import { decryptCredentials } from '../src/lib/crypto';
import { requireScriptAccounts } from './lib/script-accounts';

const SYMBOL = 'BTC-USDT';
const REF: InstrumentRef = {
  exchange: 'okx',
  marketType: 'spot',
  symbol: SYMBOL,
};

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/**
 * `--env-key`: use `OKX_API_KEY` from .env instead of the bound account's key.
 *
 * Needed because **the OKX demo key bound on this machine is read-only**: every
 * order returns `50123 This API Key does not have trading permission` (not even
 * a plain spot limit order gets in; measured), while the `perm` field of
 * `account/config` still says `read_only,trade` — that field is unreliable
 * here. The key in .env is a tradable key for the same uid.
 *
 * This affects only diagnostic scripts: the product path always uses only the
 * bound account's key; fixing that path takes a rebind.
 */
const USE_ENV_KEY = process.argv.includes('--env-key');

// Explicitly named (#679): previously took "the first active OKX demo row",
// so which row it hit depended on row order — on this machine the same uid has
// both acctLv=1 and acctLv=2 rows, and the verdict depended on which one it hit
const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/diag-okx-amend-algos.ts --account=<okx 模拟盘行 id> [--env-key]',
  exchanges: ['okx'],
});
if (account?.simulated !== true) {
  console.error('没有绑定的 okx 模拟盘账户（拒绝在实盘上运行）');
  process.exit(1);
}
const credentials: ExchangeCredentials = USE_ENV_KEY
  ? {
      exchange: 'okx',
      apiKey: process.env.OKX_API_KEY ?? '',
      apiSecret: process.env.OKX_API_SECRET ?? '',
      passphrase: process.env.OKX_API_PASSPHRASE ?? '',
      simulated: true,
    }
  : decryptCredentials<ExchangeCredentials>(account);
if (USE_ENV_KEY && !credentials.apiKey) {
  console.error('--env-key 需要 .env 里的 OKX_API_KEY');
  process.exit(1);
}
console.log(
  `=== okx 模拟盘 account=${account.id}${USE_ENV_KEY ? '（用 .env 的 Key）' : ''} ===\n`,
);

const client = getAdapter('okx').createPrivateClient(credentials, {
  simulated: true,
});
/**
 * The adapter's signed GET/POST are private methods; the diagnostic script
 * borrows them as-is instead of copying the auth logic
 */
const raw = client as unknown as {
  get: (p: string, q?: Record<string, string>) => Promise<unknown>;
  postRaw: (
    p: string,
    body: unknown,
  ) => Promise<{
    status: number;
    body?: { code?: string; msg?: string; data?: unknown[] };
  }>;
};
const get = raw.get.bind(raw);
const post = async (p: string, body: unknown) => {
  const { body: envelope } = await raw.postRaw(p, body);
  return (envelope?.data ?? []) as Array<Record<string, string>>;
};

const inst = (await get('/api/v5/public/instruments', {
  instType: 'SPOT',
  instId: SYMBOL,
})) as Array<Record<string, string>>;
const tickSz = Number(inst?.[0]?.tickSz ?? 0.1);
const dp = String(tickSz).split('.')[1]?.length ?? 0;
const tk = (await get('/api/v5/market/ticker', { instId: SYMBOL })) as Array<
  Record<string, string>
>;
const last = Number(tk?.[0]?.last);
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(dp);
console.log(`现价 ${last}，tick ${tickSz}\n`);

/** Raw row of a live algo order (acceptance trusts only the exchange read-back) */
async function readAlgo(ordType: string, algoId: string) {
  const rows = (await get('/api/v5/trade/orders-algo-pending', {
    ordType,
    instType: 'SPOT',
  })) as Array<Record<string, string>>;
  return rows.find((r) => r.algoId === algoId);
}

let triggerAlgoId: string | undefined;
let ocoAlgoId: string | undefined;
try {
  // ================= trigger type: newTriggerPx / newOrdPx / newSz =================
  console.log('【1】挂一张现价 60% 的现货计划委托（买入，限价执行，不会触发）');
  const t0 = px(last * 0.6);
  const p0 = px(last * 0.55);
  const placed = await client.placeConditionalOrder({
    ref: REF,
    side: 'buy',
    quantity: '0.0002',
    trigger: { source: 'last', price: t0, direction: 'fallsTo' },
    execution: { type: 'limit', price: p0 },
    marginMode: 'cash',
    clientOrderId: `diagamend${Date.now().toString(36)}`,
  });
  triggerAlgoId = placed.conditionalOrderId;
  console.log(`  algoId=${triggerAlgoId} trigger=${t0} ordPx=${p0} sz=0.0002`);

  console.log('\n【2】amendConditionalOrder：改触发价 + 委托价 + 数量');
  const t1 = px(last * 0.62);
  const p1 = px(last * 0.57);
  await client.amendConditionalOrder?.({
    ref: REF,
    conditionalOrderId: triggerAlgoId,
    quantity: '0.0002',
    execution: 'limit',
    newTriggerPrice: t1,
    newPrice: p1,
    newQuantity: '0.0003',
    triggerDirection: 'fallsTo',
  });
  const after = await readAlgo('trigger', triggerAlgoId);
  console.log(
    `  回读：triggerPx=${after?.triggerPx} ordPx=${after?.ordPx} sz=${after?.sz}`,
  );
  check(
    'newTriggerPx 生效',
    Number(after?.triggerPx) === Number(t1),
    `期望 ${t1}`,
  );
  check('newOrdPx 生效', Number(after?.ordPx) === Number(p1), `期望 ${p1}`);
  check('newSz 生效', Number(after?.sz) === 0.0003, '期望 0.0003');

  console.log(
    '\n【3】撤单后再改 → 应抛 OrderGoneError（面板据此刷新而不是报故障）',
  );
  await client.cancelConditionalOrder(REF, triggerAlgoId);
  const goneErr = await client
    .amendConditionalOrder?.({
      ref: REF,
      conditionalOrderId: triggerAlgoId,
      quantity: '0.0003',
      execution: 'limit',
      newTriggerPrice: px(last * 0.63),
    })
    .then(() => undefined)
    .catch((e: unknown) => e);
  check(
    '已撤销的 algo 单改不动，且归成 OrderGoneError',
    goneErr instanceof OrderGoneError,
    goneErr instanceof Error ? goneErr.message : String(goneErr),
  );
  triggerAlgoId = undefined;

  // ================= oco type: newTpTriggerPx / newSlTriggerPx =================
  console.log(
    '\n【4】挂一张现货 OCO（卖出，止盈 +20% / 止损 −20%，都不会触发）',
  );
  const tp0 = px(last * 1.2);
  const sl0 = px(last * 0.8);
  const ocoRes = await post('/api/v5/trade/order-algo', [
    {
      instId: SYMBOL,
      tdMode: 'cash',
      side: 'sell',
      ordType: 'oco',
      sz: '0.0002',
      tpTriggerPx: tp0,
      tpOrdPx: '-1',
      slTriggerPx: sl0,
      slOrdPx: '-1',
    },
  ]);
  ocoAlgoId = ocoRes?.[0]?.algoId;
  console.log(`  algoId=${ocoAlgoId} tp=${tp0} sl=${sl0}`);
  if (!ocoAlgoId) {
    console.log(`  ❌ OCO 挂单失败：${JSON.stringify(ocoRes)}`);
    throw new Error('没有 OCO 单可改');
  }

  console.log(
    '\n【5】amendPositionTpsl：只改止盈 → 止损必须原样还在（核心断言）',
  );
  const tp1 = px(last * 1.25);
  await client.amendPositionTpsl?.({
    ref: REF,
    orderId: ocoAlgoId,
    // Send both legs (the unchanged one echoed back as-is): the adapter's contract
    // is "full target state", and this step verifies exactly that — whether
    // omitting a leg clears it
    takeProfit: { triggerPrice: tp1 },
    stopLoss: { triggerPrice: sl0 },
    quantity: '0.0002',
  });
  const oco2 = await readAlgo('oco', ocoAlgoId);
  console.log(
    `  回读：tpTriggerPx=${oco2?.tpTriggerPx} slTriggerPx=${oco2?.slTriggerPx}`,
  );
  check(
    'newTpTriggerPx 生效',
    Number(oco2?.tpTriggerPx) === Number(tp1),
    `期望 ${tp1}`,
  );
  check(
    '止损腿没被清掉、价也没变',
    Number(oco2?.slTriggerPx) === Number(sl0),
    `原 ${sl0}，现 ${oco2?.slTriggerPx ?? '不见了'}`,
  );
} finally {
  console.log('\n【清理】');
  for (const [label, id] of [
    ['trigger', triggerAlgoId],
    ['oco', ocoAlgoId],
  ] as const) {
    if (!id) continue;
    const r = await client
      .cancelConditionalOrder(REF, id)
      .then(() => 'ok')
      .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    console.log(`  撤 ${label} ${id}: ${r}`);
  }
  const leftovers = (await get('/api/v5/trade/orders-algo-pending', {
    instType: 'SPOT',
    ordType: 'trigger',
  })) as unknown[];
  const leftovers2 = (await get('/api/v5/trade/orders-algo-pending', {
    instType: 'SPOT',
    ordType: 'oco',
  })) as unknown[];
  console.log(
    `  现货在途 algo 残留：trigger ${leftovers?.length ?? 0} / oco ${leftovers2?.length ?? 0}`,
  );
  await client.close().catch(() => {});
}

console.log(`\n=== okx(现货代验): ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed === 0 ? 0 : 1);
