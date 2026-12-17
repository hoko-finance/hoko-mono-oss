/**
 * Probe (#1666): how a **resting** order's exchange-native attached TP/SL is
 * taken off before its legs move to the platform carrier — the step the
 * in-flight protection set (`PUT /perps/orders/protection`) runs when a set
 * migrates native → platform.
 *
 * ## Questions
 * - L  regular limit order (OKX `amend-order` `attachAlgoOrds`, Bitget
 *      `modify-order` preset), through the adapter's `amendAttachedTpsl`
 *      (the exact call the product makes):
 *      L1 remove the TP only → is the SL kept;
 *      L2 then remove the SL → both gone;
 *      L3 a fresh order, remove both legs in one call;
 *      each step read back with `getAttachedTpslState` (accepted ≠ removed).
 * - P  OKX plan (trigger) order with attached tp + sl, raw `amend-algos`:
 *      the adapter has **no** delete path here (its comment says so), and the
 *      docs only spell "0 deletes" out for `newTpTriggerRatio`; so try:
 *      P1 `newSlTriggerPx:'0'` + `newSlOrdPx:'0'`;
 *      P2 `newTpTriggerPx:'0'` alone (no order price);
 *      P3 `newTpTriggerRatio:'0'` (the documented spelling) on a fresh order.
 *      Bitget plan orders don't carry exchange tpsl at all (official reply
 *      2026-09-13), so there is nothing to remove there.
 *
 * ## Safety
 * - Demo rows only (`simulated=true`), `--account` required
 *   (scripts/lib/script-accounts); prints no key material;
 * - Buy orders only, limit price / trigger at 70% of mark: nothing fills;
 * - every order placed here is cancelled in `finally`; no position is
 *   opened; nothing is written to the database.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/probe-1666-native-attach-removal.ts \
 *     --account=<uuid> [--symbol=ETH-USDT-PERP]
 */
import type { PrivateTradingClient } from '@hoko/exchange-adapters';
import { generateClientOrderId } from '@hoko/exchange-adapters';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { getPublicClient } from '../src/lib/market';
import { perpInstrumentMeta } from '../src/lib/perp-order';
import { requireScriptAccounts } from './lib/script-accounts';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const SYMBOL = arg('symbol') ?? 'ETH-USDT-PERP';

const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/probe-1666-native-attach-removal.ts --account=<id> [--symbol=ETH-USDT-PERP]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const tick = meta.tickSize;
const dp = Math.max(0, Math.round(-Math.log10(tick)));
const px = (v: number) => (Math.round(v / tick) * tick).toFixed(dp);
const t = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(ref);
const mark = Number(t.markPrice ?? t.last);
if (!(mark > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
const ENTRY = px(mark * 0.7);
const TP = px(mark * 0.8);
const SL = px(mark * 0.6);
const QTY = String(meta.minTradeSize);
console.log(
  `=== #1666 probe · ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} mark=${mark} entry=${ENTRY} tp=${TP} sl=${SL} qty=${QTY} ===`,
);

const client: PrivateTradingClient = privateClientFor(account as AccountRow);
const mode = await client.getPerpPositionMode?.().catch(() => undefined);
const hedge = mode === 'hedge';
const results: string[] = [];
const note = (label: string, line: string) => {
  const row = `${label} → ${line}`;
  results.push(row);
  console.log(`  ${row}`);
};
const errText = (e: unknown) =>
  e instanceof Error ? `${e.name}: ${e.message}` : String(e);

const placedOrders: string[] = [];
async function placeAttached(): Promise<string> {
  const r = await client.placeOrder({
    ref,
    side: 'buy',
    type: 'limit',
    quantity: QTY,
    price: ENTRY,
    marginMode: 'cross',
    ...(hedge ? { positionSide: 'long' as const } : {}),
    clientOrderId: generateClientOrderId(),
    attached: {
      takeProfit: { triggerPrice: TP, source: 'last', execution: 'market' },
      stopLoss: { triggerPrice: SL, source: 'mark', execution: 'market' },
    },
  });
  placedOrders.push(r.orderId);
  return r.orderId;
}
async function state(orderId: string): Promise<string> {
  const s = await client.getAttachedTpslState?.(ref, orderId);
  return `tp=${s?.takeProfit ?? '?'} sl=${s?.stopLoss ?? '?'}`;
}
async function removeLegs(
  label: string,
  orderId: string,
  legs: { takeProfit?: 'remove'; stopLoss?: 'remove' },
): Promise<void> {
  try {
    await client.amendAttachedTpsl?.({ ref, orderId, side: 'buy', ...legs });
    note(label, `accepted | read back ${await state(orderId)}`);
  } catch (e) {
    note(label, `rejected ${errText(e)} | read back ${await state(orderId)}`);
  }
}

try {
  console.log('【L 限价单附带腿删除（adapter.amendAttachedTpsl）】');
  const o1 = await placeAttached();
  note('L0 挂单带 tp+sl', await state(o1));
  await removeLegs('L1 只删 TP（SL 应保留）', o1, { takeProfit: 'remove' });
  await removeLegs('L2 再删 SL（两腿都应不在）', o1, { stopLoss: 'remove' });
  const o2 = await placeAttached();
  note('L3a 新单带 tp+sl', await state(o2));
  await removeLegs('L3 一次删两腿', o2, {
    takeProfit: 'remove',
    stopLoss: 'remove',
  });

  if (EXCHANGE === 'okx') {
    console.log('【P OKX 计划委托附带腿删除（raw amend-algos）】');
    const raw = client as unknown as {
      get: (p: string, q?: Record<string, string>) => Promise<unknown>;
      postRaw: (
        p: string,
        body: unknown,
      ) => Promise<{
        body?: { code?: string; msg?: string; data?: unknown[] };
      }>;
    };
    const instId = SYMBOL.replace('-PERP', '-SWAP');
    const inst = (await raw.get.call(raw, '/api/v5/public/instruments', {
      instType: 'SWAP',
      instId,
    })) as Record<string, string>[];
    const minSz = inst[0]?.minSz ?? '1';
    const algos: string[] = [];
    const placeTrigger = async (): Promise<string> => {
      const { body } = await raw.postRaw.call(raw, '/api/v5/trade/order-algo', {
        instId,
        tdMode: 'cross',
        side: 'buy',
        ...(hedge ? { posSide: 'long' } : {}),
        ordType: 'trigger',
        sz: minSz,
        triggerPx: ENTRY,
        orderPx: '-1',
        attachAlgoOrds: [
          { tpTriggerPx: TP, tpOrdPx: '-1', slTriggerPx: SL, slOrdPx: '-1' },
        ],
      });
      const row = (body?.data?.[0] ?? {}) as Record<string, string>;
      if (!row.algoId) {
        throw new Error(
          `挂计划委托失败 ${row.sCode ?? body?.code} ${row.sMsg ?? body?.msg}`,
        );
      }
      algos.push(row.algoId);
      return row.algoId;
    };
    const readAttach = async (algoId: string): Promise<string> => {
      const rows = (await raw.get.call(
        raw,
        '/api/v5/trade/orders-algo-pending',
        {
          ordType: 'trigger',
          instType: 'SWAP',
        },
      )) as (Record<string, string> & {
        attachAlgoOrds?: Record<string, string>[];
      })[];
      const r = rows.find((x) => x.algoId === algoId);
      if (!r) return '(order not pending)';
      const a = r.attachAlgoOrds?.[0] ?? {};
      return `tp=${r.tpTriggerPx || a.tpTriggerPx || '(空)'} sl=${r.slTriggerPx || a.slTriggerPx || '(空)'}`;
    };
    const amend = async (
      label: string,
      algoId: string,
      leg: Record<string, string>,
    ) => {
      const { body } = await raw.postRaw.call(
        raw,
        '/api/v5/trade/amend-algos',
        {
          instId,
          algoId,
          attachAlgoOrds: [leg],
        },
      );
      const row = (body?.data?.[0] ?? {}) as Record<string, string>;
      const code = row.sCode && row.sCode !== '0' ? row.sCode : body?.code;
      note(
        label,
        `code=${code} ${row.sMsg || body?.msg || ''} | read back ${await readAttach(algoId)}`,
      );
    };
    try {
      const a1 = await placeTrigger();
      note('P0 trigger 单带 tp+sl', await readAttach(a1));
      await amend('P1 newSlTriggerPx=0 + newSlOrdPx=0', a1, {
        newSlTriggerPx: '0',
        newSlOrdPx: '0',
      });
      await amend('P2 newTpTriggerPx=0（不带委托价）', a1, {
        newTpTriggerPx: '0',
      });
      await amend('P2b newTpTriggerPx=0 + newTpOrdPx=0', a1, {
        newTpTriggerPx: '0',
        newTpOrdPx: '0',
      });
      const a2 = await placeTrigger();
      note('P3a 新 trigger 单', await readAttach(a2));
      await amend('P3 newTpTriggerRatio=0', a2, { newTpTriggerRatio: '0' });
      await amend('P3b newSlTriggerRatio=0', a2, { newSlTriggerRatio: '0' });
    } finally {
      for (const algoId of algos) {
        await raw.postRaw
          .call(raw, '/api/v5/trade/cancel-algos', [{ instId, algoId }])
          .catch(() => undefined);
      }
      console.log(`  （已撤 ${algos.length} 张计划委托）`);
    }
  }
} finally {
  for (const orderId of placedOrders) {
    await client.cancelOrder(ref, { orderId }).catch((e) => {
      console.warn(`撤单失败 ${orderId}: ${errText(e)}`);
    });
  }
  console.log(`  （已撤 ${placedOrders.length} 张限价单）`);
  await client.close().catch(() => {});
}
console.log('\n=== 结论原文 ===');
for (const r of results) console.log(r);
process.exit(0);
