/**
 * Probe T-B3: what Bitget `/api/v3/trade/modify-strategy-order` does with
 * **omitted fields** — the criterion for audit 2026-09-09 M-B3.
 *
 * ## The question
 * The endpoint's request table has `triggerBy` / `triggerOrderType` /
 * `tpTriggerBy` / `slTriggerBy` / `tpOrderType` / `slOrderType`, but **lacks**
 * the "omitted means unchanged" sentence found in the regular amend table.
 * The SKILL's measured-behavior section literally says "amending an algo
 * order rewrites it from the fields sent; if only the new trigger price is
 * sent, what the other fields become isn't backed by any measured sample".
 *
 * ## Conclusion (2026-09-09 demo trading): **omitted means kept**, not
 * "rewritten from the fields sent"
 * - Plan order: placed with `triggerBy=mark` + limit execution, sending only
 *   `{orderId, qty, triggerPrice}` → read-back triggerBy=mark,
 *   triggerOrderType=limit, triggerOrderPrice all unchanged;
 * - Protection legs: placed two-leg tpsl (mark trigger + limit execution),
 *   sending only `{orderId, qty, takeProfit}` → TP changed, stopLoss /
 *   slLimitPrice / the four type fields all unchanged.
 *
 * So "thought only the TP was amended, but the SL vanished" doesn't happen;
 * audit M-B3 is judged **not valid**. The adapter therefore doesn't resend
 * trigger source / execution type. Rerun this probe before changing those two
 * amend methods.
 *
 * ## Safety boundary
 * Runs only on account rows with `simulated=true` (asserted before running),
 * credentials from `exchange_accounts`; trigger prices ±30%+ from last, so
 * nothing triggers or fills; every step cleans up in finally; never prints
 * keys.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-bitget-modify-strategy-fields.ts --account=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const CATEGORY = 'USDT-FUTURES';
const SYMBOL = 'BTCUSDT';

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
if (account?.exchange !== 'bitget' || account.simulated !== true) {
  console.error('该账户行不是 bitget 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const credentials = decryptCredentials<ExchangeCredentials>(account);
const client = getAdapter('bitget').createPrivateClient(credentials, {
  simulated: true,
});
type Row = Record<string, string>;
/**
 * The adapter's signed GET/POST are private methods; the probe borrows them
 * as is rather than copying the auth logic
 */
const raw = client as unknown as {
  get: <T>(p: string, q?: Record<string, string>) => Promise<T>;
  post: <T>(p: string, body: unknown) => Promise<T>;
};
const get = raw.get.bind(raw);
const post = raw.post.bind(raw);

const insts = await get<unknown>('/api/v3/market/instruments', {
  category: CATEGORY,
  symbol: SYMBOL,
});
const rowsOf = (v: unknown): Row[] =>
  Array.isArray(v)
    ? (v as Row[])
    : (((v as { list?: Row[] })?.list ?? []) as Row[]);
const meta = rowsOf(insts)[0] ?? {};
// Field names follow measured payloads: the steps are priceMultiplier /
// quantityMultiplier; pricePrecision is a decimal count, not a step
const tickSz = Number(meta.priceMultiplier ?? 0.1);
const qtyStep = Number(meta.quantityMultiplier ?? 0.0001);
const minQty = meta.minOrderQty ?? '0.0001';
const tickers = await get<unknown>('/api/v3/market/tickers', {
  category: CATEGORY,
  symbol: SYMBOL,
});
const last = Number(rowsOf(tickers)[0]?.lastPrice);
const dp = String(tickSz).split('.')[1]?.length ?? 0;
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(dp);
// Notional floor minOrderAmount=5 USDT: minimum size resting at 0.7× last is
// 5.5 USDT, enough
const QTY = (Math.ceil(Number(minQty) / qtyStep) * qtyStep).toFixed(
  String(qtyStep).split('.')[1]?.length ?? 4,
);
console.log(
  `=== bitget 模拟盘 account=${account.id} ${SYMBOL} 现价 ${last} tick ${tickSz} qty ${QTY} ===\n`,
);

// In hedge mode posSide is required; in net mode sending it is rejected
const settings = await get<{ holdMode?: string } | null>(
  '/api/v3/account/settings',
);
const hedge = settings?.holdMode === 'hedge_mode';
console.log(`账户 holdMode=${settings?.holdMode}\n`);

const results: string[] = [];
function note(label: string, detail: string): void {
  const line = `${label}  →  ${detail}`;
  results.push(line);
  console.log(`  ${line}`);
}

async function readStrategy(
  type: 'trigger' | 'tpsl',
  orderId: string,
): Promise<Row | undefined> {
  const rows = rowsOf(
    await get<unknown>('/api/v3/trade/unfilled-strategy-orders', {
      category: CATEGORY,
      type,
    }),
  );
  return rows.find((r) => r.orderId === orderId);
}

async function cancel(orderId: string): Promise<void> {
  await post('/api/v3/trade/cancel-strategy-order', { orderId }).catch(
    () => undefined,
  );
}

const cmp = (label: string, before?: string, after?: string) =>
  `${label}: ${before ?? '-'} → ${after ?? '-'} ${before === after ? '✅ 保留' : '❌ 被重置'}`;

// ---------- Plan order (trigger): triggerBy / triggerOrderType ----------
console.log('【计划委托 trigger：mark 触发 + 限价执行，只改触发价】');
const placed = await post<{ orderId?: string }>(
  '/api/v3/trade/place-strategy-order',
  {
    category: CATEGORY,
    symbol: SYMBOL,
    // without it the endpoint parses as tpsl type and returns 40310 (requires
    // stopLoss/takeProfit)
    type: 'trigger',
    marginMode: 'crossed',
    side: 'buy',
    ...(hedge ? { posSide: 'long' } : {}),
    qty: QTY,
    triggerPrice: px(last * 0.7),
    triggerBy: 'mark',
    triggerOrderType: 'limit',
    triggerOrderPrice: px(last * 0.69),
    clientOid: `probe${Date.now()}`,
  },
);
const triggerId = placed?.orderId;
if (!triggerId) throw new Error('挂计划委托失败（无 orderId）');
try {
  const before = await readStrategy('trigger', triggerId);
  console.log(
    `  挂上：orderId=${triggerId} triggerBy=${before?.triggerBy} triggerOrderType=${before?.triggerOrderType} triggerOrderPrice=${before?.triggerOrderPrice}\n`,
  );

  // The shape the adapter sent before the fix: qty + triggerPrice +
  // triggerOrderType, **without triggerBy**
  await post('/api/v3/trade/modify-strategy-order', {
    orderId: triggerId,
    qty: QTY,
    triggerPrice: px(last * 0.71),
    triggerOrderType: 'limit',
    triggerOrderPrice: px(last * 0.69),
  });
  const after = await readStrategy('trigger', triggerId);
  note(
    '(1) 改单不送 triggerBy',
    cmp('triggerBy', before?.triggerBy, after?.triggerBy),
  );

  // One more shot: don't even send triggerOrderType / triggerOrderPrice (only
  // the required qty + trigger price)
  await post('/api/v3/trade/modify-strategy-order', {
    orderId: triggerId,
    qty: QTY,
    triggerPrice: px(last * 0.72),
  });
  const after2 = await readStrategy('trigger', triggerId);
  note(
    '(2) 改单只送 qty + triggerPrice',
    [
      cmp('triggerBy', before?.triggerBy, after2?.triggerBy),
      cmp(
        'triggerOrderType',
        before?.triggerOrderType,
        after2?.triggerOrderType,
      ),
      cmp(
        'triggerOrderPrice',
        before?.triggerOrderPrice,
        after2?.triggerOrderPrice,
      ),
    ].join('  '),
  );
} finally {
  await cancel(triggerId);
}

// ---------- Protection legs (tpsl): tpTriggerBy / slTriggerBy / tpOrderType /
// slOrderType ----------
// This half is the costliest failure ("thought only the TP was amended, but
// the SL vanished"). tpsl-type algo orders require a position (placing tpsl
// with no position returns 31008), so open a minimal position first and close
// it right after.
console.log('\n【保护腿 tpsl：先开最小仓，再挂两条腿，只改止盈】');
let opened = false;
try {
  await post('/api/v3/trade/place-order', {
    category: CATEGORY,
    symbol: SYMBOL,
    side: 'buy',
    ...(hedge ? { posSide: 'long' } : {}),
    orderType: 'market',
    qty: QTY,
    marginMode: 'crossed',
    clientOid: `probeopen${Date.now()}`,
  });
  opened = true;
  await new Promise((r) => setTimeout(r, 1500));

  const tpsl = await post<{ orderId?: string }>(
    '/api/v3/trade/place-strategy-order',
    {
      category: CATEGORY,
      symbol: SYMBOL,
      type: 'tpsl',
      marginMode: 'crossed',
      ...(hedge ? { posSide: 'long' } : {}),
      qty: QTY,
      takeProfit: px(last * 1.3),
      tpTriggerBy: 'mark',
      tpOrderType: 'limit',
      tpLimitPrice: px(last * 1.29),
      stopLoss: px(last * 0.7),
      slTriggerBy: 'mark',
      slOrderType: 'limit',
      slLimitPrice: px(last * 0.69),
      clientOid: `probetpsl${Date.now()}`,
    },
  );
  const tpslId = tpsl?.orderId;
  if (!tpslId) throw new Error('挂 tpsl 失败（无 orderId）');
  try {
    const before = await readStrategy('tpsl', tpslId);
    console.log(
      `  挂上：orderId=${tpslId} tp=${before?.takeProfit} tpTriggerBy=${before?.tpTriggerBy} tpOrderType=${before?.tpOrderType} sl=${before?.stopLoss} slTriggerBy=${before?.slTriggerBy} slOrderType=${before?.slOrderType}\n`,
    );

    // The shape the adapter sent before the fix: both legs' prices sent, but
    // the four type fields **not** sent
    await post('/api/v3/trade/modify-strategy-order', {
      orderId: tpslId,
      qty: QTY,
      takeProfit: px(last * 1.35),
      tpLimitPrice: px(last * 1.34),
      stopLoss: px(last * 0.7),
      slLimitPrice: px(last * 0.69),
    });
    const after = await readStrategy('tpsl', tpslId);
    note(
      '(3) 改单不送四个类型字段',
      [
        cmp('tpTriggerBy', before?.tpTriggerBy, after?.tpTriggerBy),
        cmp('slTriggerBy', before?.slTriggerBy, after?.slTriggerBy),
        cmp('tpOrderType', before?.tpOrderType, after?.tpOrderType),
        cmp('slOrderType', before?.slOrderType, after?.slOrderType),
      ].join('  '),
    );

    // A harsher shot: send only the TP, omitting the whole SL group — does the
    // SL vanish?
    await post('/api/v3/trade/modify-strategy-order', {
      orderId: tpslId,
      qty: QTY,
      takeProfit: px(last * 1.4),
    });
    const after2 = await readStrategy('tpsl', tpslId);
    note(
      '(4) 改单只送 takeProfit（止损那一组整个省掉）',
      [
        `takeProfit: ${before?.takeProfit} → ${after2?.takeProfit}`,
        cmp('stopLoss', before?.stopLoss, after2?.stopLoss),
        cmp('slLimitPrice', before?.slLimitPrice, after2?.slLimitPrice),
      ].join('  '),
    );
  } finally {
    await cancel(tpslId);
  }
} finally {
  if (opened) {
    // Close that minimal position (in hedge mode, an opposite order with
    // posSide + reduceOnly semantics)
    await post('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'sell',
      ...(hedge ? { posSide: 'long' } : { reduceOnly: 'yes' }),
      orderType: 'market',
      qty: QTY,
      marginMode: 'crossed',
      clientOid: `probeclose${Date.now()}`,
    }).catch((e) => console.log(`  ⚠️ 平仓失败，请手动检查：${e}`));
    console.log('  已平掉探针开的最小仓');
  }
}

console.log('\n=== 汇总 ===');
for (const l of results) console.log(`  ${l}`);
await client.close().catch(() => {});
process.exit(0);
