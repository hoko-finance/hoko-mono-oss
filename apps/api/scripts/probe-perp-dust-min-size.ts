/**
 * Probe (demo trading only): can a position that is **below the contract's
 * minimum order size** still get a whole-position take-profit? PR #1444
 * review left this open: the protection-set entry (#1427, `legQtyGridError`)
 * refuses a new leg below `minTradeSize`, the plan-order path
 * (`placePerpPlanOrder`) refused it before that, and the engine treats a
 * position below the minimum as `nothing_closable` when a platform leg fires
 * (`alignCloseQty`). That is only right if the exchange itself refuses such
 * an order — this asks the exchange directly, bypassing Hoko's checks.
 *
 * Only contracts whose minimum is above the lot can have such a position.
 * Measured 2026-11-10 from the public instrument lists: OKX — none of 543
 * swaps (minSz = lotSz everywhere); Bitget — 3 of 884 (ENJUSDT lot 0.1 min
 * 3, KNCUSDT lot 0.1 min 1, CHZUSDT lot 1 min 20).
 *
 * Steps: open `min + extra` at market → close `min` (reduce-only) → the
 * position is now below the minimum → place a reduce-only TP plan order for
 * the whole remainder straight through the adapter → report → cancel it and
 * close the remainder (Hoko's close path, then the adapter if that refuses).
 * On a contract whose minimum equals the lot it instead checks that a
 * whole-position TP on the smallest position (1 lot) is accepted.
 *
 *   bun --env-file=../../.env run scripts/probe-perp-dust-min-size.ts \
 *     --account=<id> [--symbol=CHZ-USDT-PERP]
 *
 * Account rules as every script here (`requireScriptAccounts`): `--account`
 * required, demo accounts only. Cleans up after itself and prints what is
 * left.
 */
import { randomUUID } from 'node:crypto';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { getPublicClient } from '../src/lib/market';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { requireScriptAccounts } from './lib/script-accounts';

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/probe-perp-dust-min-size.ts --account=<id> [--symbol=CHZ-USDT-PERP]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const SYMBOL =
  arg('symbol') ?? (EXCHANGE === 'bitget' ? 'CHZ-USDT-PERP' : 'ETH-USDT-PERP');
const userId = account.userId;
const ACC = account.id;
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const lot = meta.lotSize;
const min = meta.minTradeSize > 0 ? meta.minTradeSize : lot;
const qdp = Math.max(0, Math.round(-Math.log10(lot)));
const dp = Math.max(0, Math.round(-Math.log10(meta.tickSize)));
const q = (v: number) => (Math.round(v / lot) * lot).toFixed(qdp);
console.log(
  `=== probe dust min size · ${EXCHANGE} 模拟盘 ${SYMBOL} account=${ACC} ===\nlot=${lot} min=${min} tick=${meta.tickSize}`,
);

async function position(): Promise<{ qty: number; side: string } | undefined> {
  const client = privateClientFor(account as AccountRow);
  try {
    const p = (await client.getPositions('perp')).find(
      (x) => x.ref.symbol === SYMBOL && Number(x.quantity) > 0,
    );
    return p ? { qty: Number(p.quantity), side: p.side } : undefined;
  } finally {
    await client.close().catch(() => {});
  }
}
async function waitQty(want: (q: number) => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = await position();
    if (want(p?.qty ?? 0)) return p;
    await sleep(1500);
  }
  return position();
}

const placedPlans: string[] = [];
async function cleanup(): Promise<void> {
  console.log('— 收尾 —');
  const client = privateClientFor(account as AccountRow);
  try {
    for (const id of placedPlans) {
      try {
        await client.cancelConditionalOrder(ref, id);
        console.log(`  撤计划委托 ${id}: ok`);
      } catch (e) {
        console.log(`  撤计划委托 ${id}: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.close().catch(() => {});
  }
  const p = await position();
  if (p) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      positionSide: p.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(
      `  Hoko 平仓 ${p.side} ${p.qty}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
    if (!r.ok) {
      const c = privateClientFor(account as AccountRow);
      try {
        await c.placeOrder({
          ref,
          side: p.side === 'long' ? 'sell' : 'buy',
          type: 'market',
          quantity: q(p.qty),
          reduceOnly: true,
          marginMode: 'cross',
          clientOrderId: `ho${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        });
        console.log('  适配器 reduce-only 市价平剩余: 已受理');
      } catch (e) {
        console.log(`  适配器平剩余: ${(e as Error).message}`);
      }
    }
  }
  const left = await waitQty((x) => x === 0, 30_000);
  console.log(`  收尾自查：仓位${left ? `未平！${left.qty}` : '已平'}`);
}

async function tryTp(qty: string, label: string): Promise<void> {
  const t = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(ref);
  const mark = Number(t.markPrice ?? t.last);
  const trigger = (
    Math.ceil((mark * 1.2) / meta.tickSize) * meta.tickSize
  ).toFixed(dp);
  const client = privateClientFor(account as AccountRow);
  try {
    const o = await client.placeConditionalOrder({
      ref,
      side: 'sell',
      quantity: qty,
      trigger: { source: 'mark', price: trigger, direction: 'risesTo' },
      execution: { type: 'market' },
      reduceOnly: true,
      marginMode: 'cross',
      clientOrderId: `ho${randomUUID().replace(/-/g, '').slice(0, 20)}`,
    });
    const id = o.conditionalOrderId;
    placedPlans.push(id);
    console.log(`  ${label}：交易所**受理** qty=${qty} @${trigger} id=${id}`);
  } catch (e) {
    const err = e as { code?: string; message?: string };
    console.log(
      `  ${label}：交易所**拒绝** qty=${qty} code=${err.code ?? '-'} ${err.message ?? e}`,
    );
  } finally {
    await client.close().catch(() => {});
  }
}

async function main(): Promise<void> {
  if (await position()) {
    console.error(`${SYMBOL} 启动时已有仓位，换 --symbol 再跑`);
    return;
  }
  const dust = min > lot + 1e-12;
  const openQty = dust
    ? q(min + Math.max(lot, Math.floor(min / 4 / lot) * lot))
    : q(lot);
  const opened = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: openQty,
    marginMode: 'cross',
  });
  console.log(`开仓 ${openQty}: ${opened.ok ? 'ok' : JSON.stringify(opened)}`);
  const p0 = await waitQty((x) => x > 0);
  if (!p0) {
    console.log('开仓后读不到仓位');
    return;
  }
  if (!dust) {
    console.log(`最小量 = lot：仓位到不了最小量以下。最小仓位 ${p0.qty}：`);
    await tryTp(q(p0.qty), '整仓 TP（1 lot）');
    return;
  }
  const closed = await closePerpPosition(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    execution: 'market',
    quantity: q(min),
  });
  console.log(`减仓 ${q(min)}: ${closed.ok ? 'ok' : JSON.stringify(closed)}`);
  const p1 = await waitQty((x) => x > 0 && x < min);
  if (!p1 || !(p1.qty < min)) {
    console.log(`没拿到最小量以下的仓位（现在 ${p1?.qty}）`);
    return;
  }
  console.log(`仓位 ${p1.qty} < 最小量 ${min}：`);
  await tryTp(q(p1.qty), '整仓 reduce-only TP（低于最小量）');
}

try {
  await main();
} finally {
  await cleanup();
  process.exit(0);
}
