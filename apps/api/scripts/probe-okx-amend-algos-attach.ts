/**
 * Probe: can OKX `/api/v5/trade/amend-algos` amend **attachAlgoOrds** (the
 * TP/SL attached to a plan order) at all — the feasibility check for the
 * requirement "TP/SL trigger prices in the plan order list get an edit icon".
 *
 * ## Questions to answer
 * 1. On a trigger order with tp+sl, can sending only `newTpTriggerPx` (+ the
 *    required `newTpOrdPx`) amend it? **Does the other leg get cleared** —
 *    the costliest failure on this path;
 * 2. What about sending only the sl half;
 * 3. What about sending both;
 * 4. Is the trigger price type (`newXxTriggerPxType`) kept when omitted;
 * 5. Adding a leg to a trigger order **without attached legs** — does the
 *    exchange accept it (the product doesn't add legs, but we need to know
 *    what the rejection looks like to know what the "amend only, never add"
 *    gate is blocking).
 *
 * ## Safety boundaries (same as probe-okx-amend-algos-trigger.ts)
 * - Runs only on `simulated=true` account rows, asserted up front;
 *   credentials come from `exchange_accounts`, not `.env`, and must be named
 *   explicitly with `--account=<uuid>`;
 * - trigger prices are always −30% from the current price (a buy plan order
 *   triggering on a fall, so it neither triggers nor fills), with attached
 *   leg prices a further ±10% around the trigger price;
 * - every step cleans up in finally; never prints any key material.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-okx-amend-algos-attach.ts --account=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const SYMBOL = 'BTC-USDT-SWAP';

const accountId = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!accountId) {
  console.error(
    '需要 --account=<uuid>（凭据取自 exchange_accounts，不是 .env）',
  );
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'okx' || account.simulated !== true) {
  console.error('该账户行不是 okx 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const credentials = decryptCredentials<ExchangeCredentials>(account);
const client = getAdapter('okx').createPrivateClient(credentials, {
  simulated: true,
});
/**
 * The adapter's signed GET/POST are private methods; the probe borrows them
 * as is rather than copying the auth logic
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
const postRaw = raw.postRaw.bind(raw);

type Row = Record<string, string>;

const inst = (await get('/api/v5/public/instruments', {
  instType: 'SWAP',
  instId: SYMBOL,
})) as Row[];
const tickSz = Number(inst?.[0]?.tickSz ?? 0.1);
const minSz = inst?.[0]?.minSz ?? '1';
const dp = String(tickSz).split('.')[1]?.length ?? 0;
const tk = (await get('/api/v5/market/ticker', { instId: SYMBOL })) as Row[];
const last = Number(tk?.[0]?.last);
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(dp);
const cfg = (await get('/api/v5/account/config')) as Row[];
const posMode = cfg?.[0]?.posMode;
console.log(
  `=== okx 模拟盘 account=${account.id} ${SYMBOL} 现价 ${last} tick ${tickSz} ` +
    `posMode=${posMode} acctLv=${cfg?.[0]?.acctLv} ===\n`,
);

/**
 * Trigger price: current price −30% (buy, triggers on a fall, far away);
 * attached legs anchor on it at ±10%
 */
const TRIGGER = px(last * 0.7);
const ORD_PX = px(last * 0.69);
const TP0 = px(last * 0.77);
const SL0 = px(last * 0.63);

const results: string[] = [];
function note(label: string, line: string): void {
  const row = `${label}  →  ${line}`;
  results.push(row);
  console.log(`  ${row}`);
}

async function placeTrigger(attach?: {
  tp?: string;
  sl?: string;
  pxType?: string;
}): Promise<string> {
  const leg: Record<string, string> = {};
  if (attach?.tp) {
    leg.tpTriggerPx = attach.tp;
    leg.tpOrdPx = '-1';
    if (attach.pxType) leg.tpTriggerPxType = attach.pxType;
  }
  if (attach?.sl) {
    leg.slTriggerPx = attach.sl;
    leg.slOrdPx = '-1';
    if (attach.pxType) leg.slTriggerPxType = attach.pxType;
  }
  const { body: env } = await postRaw('/api/v5/trade/order-algo', {
    instId: SYMBOL,
    tdMode: 'cross',
    side: 'buy',
    ...(posMode === 'long_short_mode' ? { posSide: 'long' } : {}),
    ordType: 'trigger',
    sz: minSz,
    triggerPx: TRIGGER,
    orderPx: ORD_PX,
    ...(Object.keys(leg).length ? { attachAlgoOrds: [leg] } : {}),
  });
  const row = (env?.data?.[0] ?? {}) as Row;
  if (!row.algoId) {
    throw new Error(
      `挂计划委托失败 code=${row.sCode ?? env?.code} msg=${row.sMsg ?? env?.msg}`,
    );
  }
  return row.algoId;
}

async function cancel(algoId: string): Promise<void> {
  await postRaw('/api/v5/trade/cancel-algos', [
    { instId: SYMBOL, algoId },
  ]).catch(() => undefined);
}

/**
 * Read back this order's **current** attached legs (top-level fields first,
 * falling back to attachAlgoOrds[0], same as the adapter)
 */
async function readAttach(algoId: string): Promise<
  | {
      tp?: string;
      sl?: string;
      tpType?: string;
      slType?: string;
      tpOrdPx?: string;
    }
  | undefined
> {
  const rows = (await get('/api/v5/trade/orders-algo-pending', {
    ordType: 'trigger',
    instType: 'SWAP',
  })) as Array<Row & { attachAlgoOrds?: Row[] }>;
  const r = rows.find((x) => x.algoId === algoId);
  if (!r) return undefined;
  const a = r.attachAlgoOrds?.[0] ?? {};
  return {
    tp: r.tpTriggerPx || a.tpTriggerPx,
    sl: r.slTriggerPx || a.slTriggerPx,
    tpType: r.tpTriggerPxType || a.tpTriggerPxType,
    slType: r.slTriggerPxType || a.slTriggerPxType,
    tpOrdPx: r.tpOrdPx || a.tpOrdPx,
  };
}

async function amendAttach(
  algoId: string,
  leg: Record<string, string>,
): Promise<{ code: string; msg: string }> {
  const { body: env } = await postRaw('/api/v5/trade/amend-algos', [
    { instId: SYMBOL, algoId, attachAlgoOrds: [leg] },
  ]);
  const row = (env?.data?.[0] ?? {}) as Row;
  const code = row.sCode && row.sCode !== '0' ? row.sCode : (env?.code ?? '?');
  return { code, msg: row.sMsg || env?.msg || '' };
}

/**
 * One step = one amend + one read-back. **`sCode=0` only means accepted, not
 * amended** (same as the comment in the trigger probe): the costliest failure
 * on this path is precisely "accepted, then dropped", so every step uses the
 * read-back as the check, and each step uses distinct values.
 */
async function step(
  label: string,
  algoId: string,
  leg: Record<string, string>,
  expect: { tp?: string; sl?: string },
): Promise<void> {
  const { code, msg } = await amendAttach(algoId, leg);
  const after = await readAttach(algoId);
  const diffs = Object.entries(expect)
    .map(([k, want]) => {
      const got = after?.[k as 'tp' | 'sl'];
      return `${k}: want=${want} got=${got ?? '(空)'} ${
        Number(got) === Number(want) ? '✅' : '❌'
      }`;
    })
    .join('  ');
  note(label, `code=${code}${msg ? ` msg=${msg}` : ''} | ${diffs}`);
}

// ---------- ① Trigger order with both legs: amend leg by leg ----------
console.log('【① trigger 单带 tp+sl（market 执行的附带腿）】');
let algoId = await placeTrigger({ tp: TP0, sl: SL0, pxType: 'mark' });
try {
  const before = await readAttach(algoId);
  console.log(
    `  挂上：algoId=${algoId} tp=${before?.tp} sl=${before?.sl} ` +
      `tpType=${before?.tpType} slType=${before?.slType} tpOrdPx=${before?.tpOrdPx}\n`,
  );
  if (!before?.tp || !before?.sl) {
    console.log('  ⚠️ 附带腿没回读到，后面的判定无从谈起——先查下单形状\n');
  }

  const TP1 = px(last * 0.79);
  await step(
    '(a) 只送 tp（+ 必填的 tpOrdPx），sl 应原样保留',
    algoId,
    { newTpTriggerPx: TP1, newTpOrdPx: '-1' },
    { tp: TP1, sl: SL0 },
  );

  const SL1 = px(last * 0.61);
  await step(
    '(b) 只送 sl，tp 应保留 (a) 的新值',
    algoId,
    { newSlTriggerPx: SL1, newSlOrdPx: '-1' },
    { tp: TP1, sl: SL1 },
  );

  const TP2 = px(last * 0.81);
  const SL2 = px(last * 0.59);
  await step(
    '(c) 两条腿一起送（adapter 实际发出的形状）',
    algoId,
    {
      newTpTriggerPx: TP2,
      newTpOrdPx: '-1',
      newSlTriggerPx: SL2,
      newSlOrdPx: '-1',
    },
    { tp: TP2, sl: SL2 },
  );

  const after = await readAttach(algoId);
  note(
    '(d) 省略 newXxTriggerPxType 之后触发价类型是否保留',
    `tpType=${after?.tpType ?? '(空)'} slType=${after?.slType ?? '(空)'} ` +
      `${after?.tpType === 'mark' && after?.slType === 'mark' ? '✅ 保留' : '❌ 变了'}`,
  );

  // (e) Send TriggerPx without OrdPx — the docs say "must be paired"; see what
  // the rejection looks like
  const TP3 = px(last * 0.83);
  await step(
    '(e) 只送 newTpTriggerPx、不送 newTpOrdPx（文档说必填）',
    algoId,
    { newTpTriggerPx: TP3 },
    { tp: TP3, sl: SL2 },
  );
} finally {
  await cancel(algoId);
}

// ---------- ② Trigger order without attached legs: add one ----------
console.log('\n【② trigger 单原本没有附带腿，尝试新增】');
algoId = await placeTrigger();
try {
  const before = await readAttach(algoId);
  console.log(
    `  挂上：algoId=${algoId} tp=${before?.tp ?? '(无)'} sl=${before?.sl ?? '(无)'}\n`,
  );
  await step(
    '(f) 给一张没有附带腿的单新增 sl（产品侧不做，只看交易所收不收）',
    algoId,
    { newSlTriggerPx: SL0, newSlOrdPx: '-1' },
    { sl: SL0 },
  );
} finally {
  await cancel(algoId);
}

console.log('\n=== 汇总 ===');
for (const r of results) console.log(r);
await client.close().catch(() => {});
process.exit(0);
