/**
 * Probe: **can Bitget v3 plan orders (trigger strategy orders) carry TP/SL
 * presets at all**, and can they be amended once attached?
 *
 * ## Why measure it
 * In the oneOf variant table of `trade-strategy.md#place-strategy-order`, the
 * `trigger` section lists only qty / reduceOnly / triggerBy / triggerPrice /
 * triggerOrderType / triggerOrderPrice, with **no** takeProfit/stopLoss (those
 * fields are listed under the `tpsl` variant), so the capability declares
 * `conditional.attachedTpSl=false`.
 *
 * Yet users **can see and amend** TP/SL on plan orders in the Bitget App —
 * meaning either the docs mirror dropped variant fields (see memory "Bitget
 * docs mirrored as a skill": catalog pages render only the first oneOf
 * variant), or the App takes a different route. The docs can't settle it; one
 * request will.
 *
 * ## Questions to answer
 * 1. `place-strategy-order` type=trigger with takeProfit/stopLoss → accepted?
 * 2. Readable via `unfilled-strategy-orders?type=trigger`? Under which field
 *    names?
 * 3. `modify-strategy-order` sending only takeProfit → does it amend? **Does
 *    stopLoss get cleared**?
 * 4. A trigger order originally without presets, with one added later via
 *    modify → accepted?
 *
 * ## Safety boundaries (same as probe-bitget-modify-strategy-fields.ts)
 * - Runs only on `simulated=true` account rows, asserted up front;
 *   credentials come from `exchange_accounts` and must be named explicitly
 *   with `--account=<uuid>`;
 * - trigger prices are always −30% from the current price (buy, triggers on a
 *   fall), so nothing triggers or fills;
 * - every step cleans up in finally; never prints any key material.
 *
 * ## Conclusion (2026-09-13)
 * **Official reply: UTA plan orders (strategy orders) don't currently support
 * tpsl parameters; the feature is in the backlog with no release date.** This
 * probe and the second round (-attach2) match that: always `00000` success,
 * read-back always empty, nothing visible in the App either. Once upstream
 * enables it, rerun both scripts before flipping the capability.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-bitget-strategy-attach.ts --account=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const SYMBOL = 'BTCUSDT';
const CATEGORY = 'USDT-FUTURES';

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
const client = getAdapter('bitget').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
/**
 * The adapter's signed GET/POST are private methods; the probe borrows them
 * as is rather than copying the auth logic
 */
const raw = client as unknown as {
  get: (p: string, q?: Record<string, string>) => Promise<unknown>;
  post: (p: string, body: unknown) => Promise<unknown>;
  ensureUta: () => Promise<void>;
};
await raw.ensureUta();
const get = raw.get.bind(raw);
const post = raw.post.bind(raw);

type Row = Record<string, unknown>;

/**
 * Contract rules and current price go through the adapter's public client
 * (field names differ per exchange; the probe no longer assembles them itself
 * — the previous version guessed tickSz/lastPr wrong, the current price became
 * NaN, and the whole probe idled on "invalid trigger price").
 */
const { getPublicClient } = await import('../src/lib/market');
const pub = getPublicClient('bitget', { simulated: true });
const ref = {
  exchange: 'bitget' as const,
  marketType: 'perp' as const,
  symbol: 'BTC-USDT-PERP',
};
const metas = await pub.getInstruments('perp');
const meta = metas.find((m) => m.ref.symbol === ref.symbol);
const tickSz = Number(meta?.tickSize ?? 0.1);
const dp = String(tickSz).split('.')[1]?.length ?? 1;
const ticker = await pub.getTicker(ref);
const last = Number(ticker.markPrice ?? ticker.last);
const px = (v: number) => (Math.round(v / tickSz) * tickSz).toFixed(dp);
console.log(
  `=== bitget 模拟盘 account=${account.id} ${SYMBOL} 现价 ${last} tick ${tickSz} ===\n`,
);

const TRIGGER = px(last * 0.7);
const ORD_PX = px(last * 0.69);
const TP0 = px(last * 0.77);
const SL0 = px(last * 0.63);
const QTY = '0.001';

const results: string[] = [];
function note(label: string, line: string): void {
  const row = `${label}  →  ${line}`;
  results.push(row);
  console.log(`  ${row}`);
}

async function place(attach: boolean): Promise<string | undefined> {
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
      ...(attach
        ? {
            takeProfit: TP0,
            stopLoss: SL0,
            tpTriggerBy: 'mark',
            slTriggerBy: 'mark',
            tpOrderType: 'market',
            slOrderType: 'market',
          }
        : {}),
    })) as { orderId?: string } | undefined;
    return r?.orderId;
  } catch (e) {
    note(
      attach ? '① 带 tp/sl 挂 trigger 单' : '挂裸 trigger 单',
      `❌ 被拒：${e instanceof Error ? e.message : String(e)}`,
    );
    return undefined;
  }
}

/**
 * Read back this strategy order's **whole row**: the field names are one of
 * the things this probe most wants to learn
 */
async function read(orderId: string): Promise<Row | undefined> {
  const rows = (await get('/api/v3/trade/unfilled-strategy-orders', {
    category: CATEGORY,
    type: 'trigger',
  })) as Row[];
  return rows.find((r) => r.orderId === orderId);
}

async function cancel(orderId: string): Promise<void> {
  await post('/api/v3/trade/cancel-strategy-order', { orderId }).catch(
    () => undefined,
  );
}

async function modify(
  orderId: string,
  body: Record<string, unknown>,
): Promise<string> {
  try {
    await post('/api/v3/trade/modify-strategy-order', {
      orderId,
      qty: QTY,
      ...body,
    });
    return 'ok';
  } catch (e) {
    return `❌ ${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---------- ① Place a plan order with tp/sl ----------
console.log('【① place-strategy-order type=trigger 带 takeProfit/stopLoss】');
let orderId = await place(true);
if (!orderId) {
  console.log('  下单没拿到 orderId，后面的步骤无从谈起\n');
} else {
  try {
    const row = await read(orderId);
    console.log(`  回读整行：${JSON.stringify(row)}\n`);
    note(
      '(a) 交易所收下带预设的 trigger 单',
      `orderId=${orderId} takeProfit=${row?.takeProfit ?? '(空)'} stopLoss=${row?.stopLoss ?? '(空)'} ` +
        `${row?.takeProfit && row?.stopLoss ? '✅ 回读得到' : '❌ 回读不到（可能被静默丢弃）'}`,
    );

    // ---------- ② Amend TP only; SL must remain ----------
    const TP1 = px(last * 0.79);
    const r1 = await modify(orderId, { takeProfit: TP1 });
    const a1 = await read(orderId);
    note(
      '(b) modify 只送 takeProfit',
      `${r1} | tp: want=${TP1} got=${a1?.takeProfit ?? '(空)'} ` +
        `${Number(a1?.takeProfit) === Number(TP1) ? '✅' : '❌'}  ` +
        `sl 保留: want=${SL0} got=${a1?.stopLoss ?? '(空)'} ` +
        `${Number(a1?.stopLoss) === Number(SL0) ? '✅' : '❌'}`,
    );

    // ---------- ③ Amend both together ----------
    const TP2 = px(last * 0.81);
    const SL2 = px(last * 0.59);
    const r2 = await modify(orderId, { takeProfit: TP2, stopLoss: SL2 });
    const a2 = await read(orderId);
    note(
      '(c) modify 两条腿一起送',
      `${r2} | tp=${a2?.takeProfit} ${Number(a2?.takeProfit) === Number(TP2) ? '✅' : '❌'} ` +
        `sl=${a2?.stopLoss} ${Number(a2?.stopLoss) === Number(SL2) ? '✅' : '❌'}`,
    );

    // ---------- ④ Does the amend also touch trigger/order price? ----------
    note(
      '(d) 改预设之后触发价/触发后委托价原样保留',
      `triggerPrice=${a2?.triggerPrice} triggerOrderPrice=${a2?.triggerOrderPrice} ` +
        `${Number(a2?.triggerPrice) === Number(TRIGGER) ? '✅' : '❌'}`,
    );
  } finally {
    await cancel(orderId);
  }
}

// ---------- ⑤ Add a preset later to a bare trigger order ----------
console.log('\n【② 原本没有预设的 trigger 单，事后 modify 加一条】');
orderId = await place(false);
if (orderId) {
  try {
    const before = await read(orderId);
    console.log(
      `  挂上：orderId=${orderId} takeProfit=${before?.takeProfit ?? '(无)'} stopLoss=${before?.stopLoss ?? '(无)'}\n`,
    );
    const r = await modify(orderId, { stopLoss: SL0 });
    const after = await read(orderId);
    note(
      '(e) 事后新增 stopLoss',
      `${r} | sl: want=${SL0} got=${after?.stopLoss ?? '(空)'} ` +
        `${Number(after?.stopLoss) === Number(SL0) ? '✅ 收' : '❌ 不收'}`,
    );
  } finally {
    await cancel(orderId);
  }
}

console.log('\n=== 汇总 ===');
for (const r of results) console.log(r);
await client.close().catch(() => {});
process.exit(0);
