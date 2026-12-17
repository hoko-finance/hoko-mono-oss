/**
 * Probe T-O1: which fields does the **plan order (trigger) branch** of OKX
 * `/api/v5/trade/amend-algos` actually require — reverse verification of audit
 * 2026-09-09 H3.
 *
 * ## Question
 * `algo-trading.md#post-amend-algo-order` splits the parameters into two
 * tables with different required rules:
 * - the TP/SL table (newTpTriggerPx / newSlTriggerPx …) is all "optional";
 * - the **plan order** table: `newTriggerPx` "yes", `newOrdPx` "yes".
 *
 * Yet the endpoint's **request example** sends only `{algoId, newSz, instId}`
 * — the example contradicts the table.
 *
 * ## Conclusion (2026-09-09, smoke-okx-master, BTC-USDT-SWAP, acctLv=2)
 * **The docs' two "yes" do not hold; the example is right.** All six shapes
 * return `sCode=0`, and read-back confirms they really changed while unsent
 * fields stayed as they were:
 *   (a) only newSz ✅  (b) only newTriggerPx ✅  (c) only newOrdPx ✅
 *   (e) market order, only newTriggerPx ✅ (still ordPx=-1)
 *   (h) price only, no newTriggerPxType → read-back still mark ✅ (omitted =
 *   kept)
 * So the adapter keeps "send only what changes", and audit H3 is judged **not
 * valid**; always sending both would require callers to supply current values
 * and reject locally when they cannot — trading a nonexistent problem for a
 * new failure path. Re-run this probe before changing amendConditionalOrder.
 *
 * ## Safety bounds
 * - Runs only on `simulated=true` account rows, asserted before running;
 *   credentials come from `exchange_accounts` (not .env) and must be named
 *   explicitly with `--account=<uuid>` (see the memory note "冒烟必须指认账户行"
 *   (smoke tests must name the account row)).
 * - Trigger prices are always **-30%** from last (a buy cannot trigger
 *   downward that far, likewise for sells), so nothing triggers or fills.
 * - Every step's finally cleans up; no key material is printed.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-okx-amend-algos-trigger.ts --account=<uuid>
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
 * as-is rather than copying the auth logic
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

const inst = (await get('/api/v5/public/instruments', {
  instType: 'SWAP',
  instId: SYMBOL,
})) as Array<Record<string, string>>;
const tickSz = Number(inst?.[0]?.tickSz ?? 0.1);
const lotSz = inst?.[0]?.lotSz ?? '1';
const minSz = inst?.[0]?.minSz ?? '1';
const dp = String(tickSz).split('.')[1]?.length ?? 0;
const tk = (await get('/api/v5/market/ticker', { instId: SYMBOL })) as Array<
  Record<string, string>
>;
const last = Number(tk?.[0]?.last);
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(dp);
console.log(
  `=== okx 模拟盘 account=${account.id} ${SYMBOL} 现价 ${last} tick ${tickSz} lotSz ${lotSz} minSz ${minSz} ===\n`,
);

/**
 * Trigger price: last -30% (a buy plan order triggers downward, kept far away)
 */
const TRIGGER = px(last * 0.7);
const ORD_PX = px(last * 0.69);

type Row = Record<string, string>;
const results: string[] = [];
function note(label: string, code: string, msg: string): void {
  const line = `${label}  →  code=${code}${msg ? ` msg=${msg}` : ''}`;
  results.push(line);
  console.log(`  ${line}`);
}

/**
 * Hits amend-algos directly; the real verdict in the response is in
 * data[0].sCode (when the envelope has code=1)
 */
async function amend(body: Record<string, unknown>): Promise<{
  code: string;
  msg: string;
}> {
  const { body: env } = await postRaw('/api/v5/trade/amend-algos', [body]);
  const row = (env?.data?.[0] ?? {}) as Row;
  const code = row.sCode && row.sCode !== '0' ? row.sCode : (env?.code ?? '?');
  const msg = row.sMsg || env?.msg || '';
  return { code, msg };
}

// posSide is required in long_short_mode, while sending it in net mode gets
// 51000
const cfg = (await get('/api/v5/account/config')) as Row[];
const posMode = cfg?.[0]?.posMode;
console.log(`账户 posMode=${posMode} acctLv=${cfg?.[0]?.acctLv}\n`);

async function placeTrigger(
  ordPx: string,
  triggerPxType?: string,
): Promise<string> {
  const { body: env } = await postRaw('/api/v5/trade/order-algo', {
    instId: SYMBOL,
    tdMode: 'cross',
    side: 'buy',
    ...(posMode === 'long_short_mode' ? { posSide: 'long' } : {}),
    ordType: 'trigger',
    sz: minSz,
    triggerPx: TRIGGER,
    orderPx: ordPx,
    ...(triggerPxType ? { triggerPxType } : {}),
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

async function readAlgo(algoId: string): Promise<Row | undefined> {
  const rows = (await get('/api/v5/trade/orders-algo-pending', {
    ordType: 'trigger',
    instType: 'SWAP',
  })) as Row[];
  return rows.find((r) => r.algoId === algoId);
}

/**
 * One step = one amend + one read-back.
 *
 * **`sCode=0` only means "accepted", not "changed"** — the costliest failure on
 * this path is exactly "accepted then dropped": the user clicks amend, the ack
 * says success, and the order rests unchanged. So every step must use the
 * exchange's read-back as the criterion, with a distinct value per step,
 * otherwise there is no telling which shot took effect.
 */
async function step(
  label: string,
  algoId: string,
  body: Record<string, unknown>,
  expect: Partial<Record<'triggerPx' | 'ordPx' | 'sz', string>>,
): Promise<void> {
  const { code, msg } = await amend({ instId: SYMBOL, algoId, ...body });
  const after = await readAlgo(algoId);
  const diffs = Object.entries(expect)
    .map(([k, want]) => {
      const got = after?.[k];
      return `${k}: want=${want} got=${got} ${Number(got) === Number(want) ? '✅' : '❌'}`;
    })
    .join('  ');
  note(label, code, msg ? `${msg} | ${diffs}` : diffs);
}

// ---------- Plan order with limit execution ----------
console.log('【限价执行的 trigger 单】');
let algoId = await placeTrigger(ORD_PX);
try {
  const before = await readAlgo(algoId);
  console.log(
    `  挂上：algoId=${algoId} triggerPx=${before?.triggerPx} ordPx=${before?.ordPx} sz=${before?.sz}\n`,
  );

  // (a) Size only — the shape "size only" sent before the fix
  await step(
    '(a) 只送 newSz',
    algoId,
    { newSz: String(Number(minSz) * 3) },
    { sz: String(Number(minSz) * 3), triggerPx: TRIGGER, ordPx: ORD_PX },
  );

  // (b) Trigger price only — the shape "trigger price only" sent before the
  // fix
  await step(
    '(b) 只送 newTriggerPx',
    algoId,
    { newTriggerPx: px(last * 0.71) },
    { triggerPx: px(last * 0.71), ordPx: ORD_PX },
  );

  // (c) Order price only
  await step(
    '(c) 只送 newOrdPx',
    algoId,
    { newOrdPx: px(last * 0.68) },
    { ordPx: px(last * 0.68), triggerPx: px(last * 0.71) },
  );

  // (d) The post-fix shape: both "required" fields + newSz
  await step(
    '(d) newTriggerPx + newOrdPx + newSz（修复后的形状）',
    algoId,
    {
      newTriggerPx: px(last * 0.66),
      newOrdPx: px(last * 0.65),
      newSz: String(Number(minSz) * 4),
    },
    {
      triggerPx: px(last * 0.66),
      ordPx: px(last * 0.65),
      sz: String(Number(minSz) * 4),
    },
  );
} finally {
  await cancel(algoId);
}

// ---------- Plan order with market execution ----------
console.log('\n【市价执行的 trigger 单（orderPx=-1）】');
algoId = await placeTrigger('-1');
try {
  const before = await readAlgo(algoId);
  console.log(
    `  挂上：algoId=${algoId} triggerPx=${before?.triggerPx} ordPx=${before?.ordPx}\n`,
  );

  // (e) Market order, trigger price only — the pre-fix shape (the adapter
  // only sent newOrdPx for limit execution)
  await step(
    '(e) 市价单只送 newTriggerPx',
    algoId,
    { newTriggerPx: px(last * 0.71) },
    { triggerPx: px(last * 0.71), ordPx: '-1' },
  );

  // (f) The post-fix shape: newOrdPx sent as -1 (does it break market
  // execution?)
  await step(
    '(f) 市价单 newTriggerPx + newOrdPx=-1（修复后的形状）',
    algoId,
    { newTriggerPx: px(last * 0.72), newOrdPx: '-1' },
    { triggerPx: px(last * 0.72), ordPx: '-1' },
  );

  // (g) Market order, size only: after the fix newOrdPx=-1 goes along;
  // confirm it does not turn the order into a limit
  await step(
    '(g) 市价单 newSz + newTriggerPx 回送 + newOrdPx=-1',
    algoId,
    {
      newSz: String(Number(minSz) * 2),
      newTriggerPx: px(last * 0.72),
      newOrdPx: '-1',
    },
    { sz: String(Number(minSz) * 2), ordPx: '-1', triggerPx: px(last * 0.72) },
  );
} finally {
  await cancel(algoId);
}

// -------- Does an amend that omits triggerPxType reset it --------
// This is what really matters on the OKX side (same as Bitget's M-B3): the docs
// mark newTriggerPxType as "defaults to last". If omitting resets it, a
// mark-triggered stop-loss moves onto the last-price track after one price
// amend — the protection line looks unchanged, but the price source it watches
// has changed.
console.log('\n【triggerPxType 是否被省略的改单重置】');
algoId = await placeTrigger(ORD_PX, 'mark');
try {
  const before = await readAlgo(algoId);
  console.log(
    `  挂上（triggerPxType=mark）：回读 triggerPxType=${before?.triggerPxType}`,
  );
  const r = await amend({
    instId: SYMBOL,
    algoId,
    newTriggerPx: px(last * 0.71),
  });
  const after = await readAlgo(algoId);
  note(
    '(h) 只改触发价、不送 newTriggerPxType',
    r.code,
    `triggerPxType: ${before?.triggerPxType} → ${after?.triggerPxType} ${
      after?.triggerPxType === before?.triggerPxType ? '✅ 保留' : '❌ 被重置'
    }`,
  );
} finally {
  await cancel(algoId);
}

console.log('\n=== 汇总 ===');
for (const l of results) console.log(`  ${l}`);
await client.close().catch(() => {});
process.exit(0);
