/**
 * Probe (round 2): **which path does** a Bitget plan order's TP/SL preset
 * actually take?
 *
 * Round 1 (probe-bitget-strategy-attach.ts) found "accepted but not
 * registered": `place-strategy-order type=trigger` with takeProfit/stopLoss
 * does not error, but on read-back the row's `takeProfit`/`stopLoss` keys are
 * **present but empty**; sending takeProfit via `modify-strategy-order` also
 * returns ok and the read-back is still empty.
 *
 * "Key present but empty" is an existing criterion in this repo (see
 * readBitgetPresetTpslEcho) — it means the field name is right and the row
 * really has the concept; it just **was not registered**. So a few
 * possibilities remain, one shot each:
 *
 * - (A) an invalid parameter combination is dropped as a whole (sending only
 *   takeProfit, without tpTriggerBy/tpOrderType);
 * - (B) v3 takes the v2 field names (presetStopSurplusPrice /
 *   presetStopLossPrice);
 * - (C) only accepted in hedge mode (with posSide + tradeSide=open);
 * - (D) control group: does a **regular order** with a preset work on the same
 *   key (the buildBitgetPresetTpsl path has long had smoke tests; this is just
 *   a control in the same run, ruling out account/environment factors);
 * - (E) whether the v2 mix plan-order endpoint (possibly what the App uses)
 *   works with a UTA key.
 *
 * Same safety bounds as round 1: runs only on simulated account rows, trigger
 * price −30% from last, finally cancels everything.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-bitget-strategy-attach2.ts --account=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';

const SYMBOL = 'BTCUSDT';
const CATEGORY = 'USDT-FUTURES';
const QTY = '0.001';

const accountId = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'bitget' || account.simulated !== true) {
  console.error('该账户行不是 bitget 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const client = getAdapter('bitget').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const raw = client as unknown as {
  get: (p: string, q?: Record<string, string>) => Promise<unknown>;
  post: (p: string, body: unknown) => Promise<unknown>;
  ensureUta: () => Promise<void>;
};
await raw.ensureUta();
const get = raw.get.bind(raw);
const post = raw.post.bind(raw);
type Row = Record<string, unknown>;

const pub = getPublicClient('bitget', { simulated: true });
const ref = {
  exchange: 'bitget' as const,
  marketType: 'perp' as const,
  symbol: 'BTC-USDT-PERP',
};
const meta = (await pub.getInstruments('perp')).find(
  (m) => m.ref.symbol === ref.symbol,
);
const tickSz = Number(meta?.tickSize ?? 0.1);
const dp = String(tickSz).split('.')[1]?.length ?? 1;
const ticker = await pub.getTicker(ref);
const last = Number(ticker.markPrice ?? ticker.last);
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(dp);
const TRIGGER = px(last * 0.7);
const ORD_PX = px(last * 0.69);
const TP = px(last * 0.77);
const SL = px(last * 0.63);

/** Position mode: decides whether shot (C) carries posSide */
const settings = (await get('/api/v3/account/settings').catch(
  () => undefined,
)) as Row[] | Row | undefined;
const holdMode = JSON.stringify(settings).match(/"holdMode":"(\w+)"/)?.[1];
console.log(
  `=== bitget 模拟盘 account=${account.id} 现价 ${last} tick ${tickSz} holdMode=${holdMode ?? '?'} ===\n`,
);

const results: string[] = [];
function note(label: string, line: string): void {
  const row = `${label}  →  ${line}`;
  results.push(row);
  console.log(`  ${row}`);
}

async function readStrategy(orderId: string): Promise<Row | undefined> {
  const rows = (await get('/api/v3/trade/unfilled-strategy-orders', {
    category: CATEGORY,
    type: 'trigger',
  })) as Row[];
  return rows.find((r) => r.orderId === orderId);
}
async function cancelStrategy(orderId: string): Promise<void> {
  await post('/api/v3/trade/cancel-strategy-order', { orderId }).catch(
    () => undefined,
  );
}

/**
 * One shot of "place a trigger order + read back the preset"; body holds the
 * field set being tried this time
 */
async function tryPlace(
  label: string,
  extra: Record<string, unknown>,
): Promise<void> {
  let orderId: string | undefined;
  try {
    const r = (await post('/api/v3/trade/place-strategy-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      type: 'trigger',
      side: 'buy',
      qty: QTY,
      marginMode: 'crossed',
      triggerBy: 'mark',
      triggerPrice: TRIGGER,
      triggerOrderType: 'limit',
      triggerOrderPrice: ORD_PX,
      ...extra,
    })) as { orderId?: string } | undefined;
    orderId = r?.orderId;
    if (!orderId) {
      note(label, '❌ 没拿到 orderId');
      return;
    }
    const row = await readStrategy(orderId);
    const tp = row?.takeProfit ?? row?.presetStopSurplusPrice;
    const sl = row?.stopLoss ?? row?.presetStopLossPrice;
    note(
      label,
      `受理 | 回读 takeProfit=${JSON.stringify(tp)} stopLoss=${JSON.stringify(sl)} ` +
        `${tp && sl ? '✅ 登记上了' : '❌ 没登记'}`,
    );
  } catch (e) {
    note(label, `被拒：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (orderId) await cancelStrategy(orderId);
  }
}

// (A) Only the two prices, no type fields
await tryPlace('(A) 只送 takeProfit/stopLoss（不带 tpTriggerBy/tpOrderType）', {
  takeProfit: TP,
  stopLoss: SL,
});

// (B) v2 field names
await tryPlace('(B) v2 字段名 presetStopSurplusPrice/presetStopLossPrice', {
  presetStopSurplusPrice: TP,
  presetStopLossPrice: SL,
});

// (C) With posSide / tradeSide (the hedge-mode form)
await tryPlace('(C) 带 posSide=long + tradeSide=open', {
  posSide: 'long',
  tradeSide: 'open',
  takeProfit: TP,
  stopLoss: SL,
  tpTriggerBy: 'mark',
  slTriggerBy: 'mark',
});

// (D) Control: a regular limit order with a preset, same key
console.log('\n【对照组：普通委托带预设（这条链路本来就有冒烟）】');
{
  let orderId: string | undefined;
  try {
    const r = (await post('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'buy',
      orderType: 'limit',
      qty: QTY,
      price: px(last * 0.7),
      marginMode: 'crossed',
      timeInForce: 'gtc',
      // This account is in hedge_mode: without posSide/tradeSide it is
      // rejected with 25236, which would void this control (exactly what
      // tripped up the first version)
      ...(holdMode === 'hedge_mode'
        ? { posSide: 'long', tradeSide: 'open' }
        : {}),
      takeProfit: TP,
      stopLoss: SL,
      tpTriggerBy: 'mark',
      slTriggerBy: 'mark',
    })) as { orderId?: string } | undefined;
    orderId = r?.orderId;
    const row = (await get('/api/v3/trade/order-info', {
      category: CATEGORY,
      orderId: String(orderId),
    })) as Row | Row[];
    const one = (Array.isArray(row) ? row[0] : row) ?? {};
    note(
      '(D) 普通委托带预设',
      `takeProfit=${JSON.stringify(one.takeProfit)} stopLoss=${JSON.stringify(one.stopLoss)} ` +
        `${one.takeProfit && one.stopLoss ? '✅ 登记上了（说明账户/Key/环境都没问题）' : '❌ 也没登记'}`,
    );
  } catch (e) {
    note(
      '(D) 普通委托带预设',
      `被拒：${e instanceof Error ? e.message : String(e)}`,
    );
  } finally {
    if (orderId) {
      await post('/api/v3/trade/cancel-order', {
        category: CATEGORY,
        orderId,
      }).catch(() => undefined);
    }
  }
}

// (E) The v2 mix plan-order endpoint (the App may use it)
console.log('\n【(E) v2 mix 计划委托端点在这把 UTA Key 上通不通】');
try {
  const r = (await post('/api/v2/mix/order/place-plan-order', {
    planType: 'normal_plan',
    symbol: SYMBOL,
    productType: 'susdt-futures',
    marginMode: 'crossed',
    marginCoin: 'SUSDT',
    size: QTY,
    side: 'buy',
    orderType: 'limit',
    price: ORD_PX,
    triggerPrice: TRIGGER,
    triggerType: 'mark_price',
    presetStopSurplusPrice: TP,
    presetStopLossPrice: SL,
  })) as { orderId?: string } | undefined;
  note('(E) v2 place-plan-order', `受理 orderId=${r?.orderId ?? '(空)'}`);
  if (r?.orderId) {
    await post('/api/v2/mix/order/cancel-plan-order', {
      orderId: r.orderId,
      symbol: SYMBOL,
      productType: 'susdt-futures',
      marginCoin: 'SUSDT',
    }).catch(() => undefined);
  }
} catch (e) {
  note(
    '(E) v2 place-plan-order',
    `被拒：${e instanceof Error ? e.message : String(e)}`,
  );
}

console.log('\n=== 汇总 ===');
for (const r of results) console.log(r);
await client.close().catch(() => {});
process.exit(0);
