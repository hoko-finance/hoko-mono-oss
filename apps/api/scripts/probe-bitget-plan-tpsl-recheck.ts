/**
 * Probe (recheck, 2026-10-22): do Bitget UTA plan orders (`place-strategy-order
 * type=trigger`) carry attached TP/SL **now**?
 *
 * The adapter's `attachedTpSl: false` / `amendAttachedTpSl: false`
 * (adapters/bitget/index.ts) rest on the 2026-09-13 rounds
 * (probe-bitget-strategy-attach{,2}.ts) and Bitget support's answer that the
 * feature is in the backlog: the API **accepted** takeProfit / stopLoss on
 * place and modify with `00000`, yet read-back had the keys present but
 * empty. That silent drop is why "accepted" proves nothing here — only the
 * read-back counts.
 *
 * This one reruns the decisive shots against the current API, through
 * script-accounts (#679; the old rounds predate it):
 *
 * - (A) place trigger + the full TP/SL field set of the `tpsl` variant
 *   (takeProfit / stopLoss / tp|slTriggerBy / tp|slOrderType), limit
 *   execution;
 * - (B) the same, market execution;
 * - (C) the same with posSide (+ tradeSide=open) — only in hedge mode;
 * - (D) a bare trigger order, then `modify-strategy-order` adding
 *   takeProfit / stopLoss;
 * - (E) control: a regular limit order with the same preset on the same key
 *   (that path has smoke coverage) — if it doesn't register either, the run
 *   says nothing about plan orders.
 *
 * For each, the read-back row's every key mentioning tp / sl / profit / loss
 * is printed raw, so a renamed field shows up instead of reading as "empty".
 * Verdict per shot: registered = both prices read back equal to what was
 * sent.
 *
 * Safety: demo rows only (live is refused outright, `--allow-live` doesn't
 * apply here); triggers and limit prices 30% below the market, so nothing
 * triggers or fills; everything placed is canceled in `finally`, and the
 * script lists the account's resting trigger orders at the end to show none
 * of its own are left.
 *
 * Usage (from apps/api):
 *   bun --env-file=../../.env run scripts/probe-bitget-plan-tpsl-recheck.ts --account=<bitget demo row id>
 */
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import { getPublicClient } from '../src/lib/market';
import { requireScriptAccounts } from './lib/script-accounts';

const USAGE =
  'bun --env-file=../../.env run scripts/probe-bitget-plan-tpsl-recheck.ts --account=<bitget 模拟盘行 id>';
const SYMBOL = 'BTCUSDT';
const CATEGORY = 'USDT-FUTURES';
const QTY = '0.001';

const [row] = await requireScriptAccounts({
  usage: USAGE,
  exchanges: ['bitget'],
});
if (row?.simulated !== true) {
  console.error('只在 bitget 模拟盘账户行上运行（实盘一律拒绝）');
  process.exit(2);
}
const client = getAdapter('bitget').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(row),
  { simulated: true },
);
// The adapter's raw signed calls: the probe sends field sets the adapter
// deliberately doesn't build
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
const meta = (await pub.getInstruments('perp')).find(
  (m) => m.ref.symbol === 'BTC-USDT-PERP',
);
const tick = Number(meta?.tickSize ?? 0.1);
const dp = String(tick).split('.')[1]?.length ?? 1;
const ticker = await pub.getTicker({
  exchange: 'bitget',
  marketType: 'perp',
  symbol: 'BTC-USDT-PERP',
});
const last = Number(ticker.markPrice ?? ticker.last);
const px = (v: number) => (Math.round(v / tick) * tick).toFixed(dp);
// Far below the market: a Buy trigger that never fires in the run
const TRIGGER = px(last * 0.7);
const ORD_PX = px(last * 0.69);
const TP = px(last * 0.77);
const SL = px(last * 0.63);
const TPSL = {
  takeProfit: TP,
  stopLoss: SL,
  tpTriggerBy: 'mark',
  slTriggerBy: 'mark',
  tpOrderType: 'market',
  slOrderType: 'market',
};

const settings = (await get('/api/v3/account/settings').catch(
  () => undefined,
)) as unknown;
const hedge =
  JSON.stringify(settings).match(/"holdMode":"(\w+)"/)?.[1] === 'hedge_mode';
console.log(
  `=== bitget 模拟盘 account=${row.id} mark ${last} tick ${tick} hedge=${hedge} ` +
    `trigger ${TRIGGER} tp ${TP} sl ${SL} ===\n`,
);

const results: string[] = [];
function note(label: string, line: string): void {
  const r = `${label}  →  ${line}`;
  results.push(r);
  console.log(`  ${r}`);
}

/** Every key of the row that could be a TP/SL field, raw */
function tpslKeys(r: Row | undefined): string {
  if (!r) return '(读不到这一行)';
  const hit = Object.entries(r).filter(([k]) =>
    /tp|sl|profit|loss|surplus|preset/i.test(k),
  );
  return hit.length ? JSON.stringify(Object.fromEntries(hit)) : '(无相关键)';
}
const same = (a: unknown, b: string) =>
  typeof a === 'string' && a !== '' && Number(a) === Number(b);
function verdict(r: Row | undefined): string {
  if (!r) return '❓ 读不到';
  const tp = same(r.takeProfit, TP);
  const sl = same(r.stopLoss, SL);
  return tp && sl
    ? '✅ 两条都登记上了'
    : tp || sl
      ? `⚠️ 只登记了 ${tp ? '止盈' : '止损'}`
      : '❌ 没登记';
}

async function readStrategy(orderId: string): Promise<Row | undefined> {
  const rows = (await get('/api/v3/trade/unfilled-strategy-orders', {
    category: CATEGORY,
    type: 'trigger',
  })) as Row[] | { list?: Row[] };
  const list = Array.isArray(rows) ? rows : (rows.list ?? []);
  return list.find((r) => r.orderId === orderId);
}
const placed: string[] = [];
async function placeTrigger(
  extra: Record<string, unknown>,
): Promise<string | undefined> {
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
    ...(hedge ? { posSide: 'long' } : {}),
    ...extra,
  })) as { orderId?: string } | undefined;
  if (r?.orderId) placed.push(r.orderId);
  return r?.orderId;
}

async function shot(label: string, extra: Record<string, unknown>) {
  try {
    const id = await placeTrigger(extra);
    if (!id) return note(label, '❌ 受理了但没拿到 orderId');
    const r = await readStrategy(id);
    note(label, `受理 | ${verdict(r)} | ${tpslKeys(r)}`);
  } catch (e) {
    note(label, `被拒：${e instanceof Error ? e.message : String(e)}`);
  }
}

try {
  console.log('【下单时带止盈止损】');
  await shot('(A) trigger 限价执行 + 全套 tpsl 字段', TPSL);
  await shot('(B) trigger 市价执行 + 全套 tpsl 字段', {
    ...TPSL,
    triggerOrderType: 'market',
    triggerOrderPrice: undefined,
  });
  if (hedge)
    await shot('(C) 双向持仓带 posSide=long + tradeSide=open', {
      ...TPSL,
      tradeSide: 'open',
    });
  else note('(C) posSide + tradeSide', '跳过（账户是单向持仓）');

  console.log('\n【先挂裸计划委托，再改单补止盈止损】');
  try {
    const id = await placeTrigger({});
    if (!id) note('(D) modify 补 tpsl', '❌ 裸单没拿到 orderId');
    else {
      await post('/api/v3/trade/modify-strategy-order', {
        category: CATEGORY,
        orderId: id,
        qty: QTY,
        ...TPSL,
      });
      const r = await readStrategy(id);
      note('(D) modify 补 tpsl', `受理 | ${verdict(r)} | ${tpslKeys(r)}`);
    }
  } catch (e) {
    note(
      '(D) modify 补 tpsl',
      `被拒：${e instanceof Error ? e.message : String(e)}`,
    );
  }

  console.log('\n【对照组：普通限价委托带预设】');
  let normalId: string | undefined;
  try {
    const r = (await post('/api/v3/trade/place-order', {
      category: CATEGORY,
      symbol: SYMBOL,
      side: 'buy',
      orderType: 'limit',
      qty: QTY,
      price: ORD_PX,
      marginMode: 'crossed',
      timeInForce: 'gtc',
      ...(hedge ? { posSide: 'long', tradeSide: 'open' } : {}),
      takeProfit: TP,
      stopLoss: SL,
      tpTriggerBy: 'mark',
      slTriggerBy: 'mark',
    })) as { orderId?: string } | undefined;
    normalId = r?.orderId;
    const info = (await get('/api/v3/trade/order-info', {
      category: CATEGORY,
      orderId: String(normalId),
    })) as Row | Row[];
    const one = Array.isArray(info) ? info[0] : info;
    note('(E) 普通委托带预设', `${verdict(one)} | ${tpslKeys(one)}`);
  } catch (e) {
    note(
      '(E) 普通委托带预设',
      `被拒：${e instanceof Error ? e.message : String(e)}`,
    );
  } finally {
    if (normalId)
      await post('/api/v3/trade/cancel-order', {
        category: CATEGORY,
        orderId: normalId,
      }).catch((e) => console.error(`撤普通委托 ${normalId} 失败`, e));
  }
} finally {
  for (const id of placed)
    await post('/api/v3/trade/cancel-strategy-order', {
      category: CATEGORY,
      orderId: id,
    }).catch((e) => console.error(`撤计划委托 ${id} 失败`, e));
}

const left = await Promise.all(placed.map((id) => readStrategy(id)));
console.log(
  `\n清理：本脚本挂的 ${placed.length} 张计划委托，仍在挂的 ${left.filter(Boolean).length} 张`,
);
console.log('\n=== 汇总 ===');
for (const r of results) console.log(r);
await client.close().catch(() => {});
process.exit(0);
