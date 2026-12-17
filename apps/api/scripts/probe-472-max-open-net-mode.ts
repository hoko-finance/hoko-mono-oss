/**
 * Probe: Issue #472 — in **net mode**, does the exchange's "max openable
 * size" (OKX `max-size`, Bitget `max-open-available`) include the part that
 * "first closes the opposite position"?
 *
 * Script (run once per exchange, cross margin, market basis):
 * 1. Ask once with no position on the contract → buy0 / sell0;
 * 2. Market-open long X;
 * 3. Ask again → buy1 / sell1;
 * 4. If the sell side **includes the close part**: sell1 − sell0 ≈ +X (minus
 *    the size corresponding to the margin X occupies);
 *    if not: sell1 − sell0 ≈ buy1 − buy0 (both sides only lose the margin X
 *    occupies).
 *    The two shapes differ by a full X, so they can't be confused at
 *    leverage ≥ 3;
 * 5. Verify one more thing along the way: place a **limit sell 0.3% above
 *    market** at sell1 × 0.99 and see whether it's accepted — accepted means
 *    the exchange itself honors that size (canceled right after placing). The
 *    price can't be far from market: limit orders reserve margin at the order
 *    price, and +20% inevitably gives "insufficient margin", a price-gap
 *    problem rather than a size problem (the first version hit this);
 * 6. reduceOnly market-close X.
 *
 * ## Safety boundaries
 * - Runs only on `simulated=true` account rows named explicitly with
 *   `--okx=<uuid>` / `--bitget=<uuid>`; the position mode the adapter reads
 *   must be net (one-way);
 * - Startup gate: no position and no open orders on the contract — cleanup
 *   closes positions and cancels open orders on that contract;
 * - opens the minimum size (around 20 USDT notional by default); never prints
 *   key material.
 *
 * Usage: cd apps/api && bun --env-file=../../.env scripts/probe-472-max-open-net-mode.ts \
 *         --okx=<uuid> --bitget=<uuid> [--symbol=SOL-USDT-PERP] [--notional=20]
 */
import { schema } from '@hoko/db';
import type {
  ExchangeCredentials,
  PerpMaxOpenSize,
} from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';
import { perpInstrumentMeta } from '../src/lib/perp-order';

const { exchangeAccounts } = schema;
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const SYMBOL = arg('symbol') ?? 'SOL-USDT-PERP';
const NOTIONAL = Number(arg('notional') ?? '20');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (!ok) failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const n = (v: string | undefined) => (v === undefined ? Number.NaN : Number(v));
const fmt = (m: PerpMaxOpenSize | undefined) =>
  m ? `buy=${m.buy ?? '-'} sell=${m.sell ?? '-'}` : 'undefined';

async function runExchange(
  exchange: 'okx' | 'bitget',
  accountId: string,
): Promise<void> {
  console.log(`\n=== ${exchange} account=${accountId} ${SYMBOL} ===`);
  const account = await db.query.exchangeAccounts.findFirst({
    where: and(
      eq(exchangeAccounts.id, accountId),
      eq(exchangeAccounts.exchange, exchange),
      eq(exchangeAccounts.status, 'active'),
      eq(exchangeAccounts.simulated, true),
    ),
  });
  if (account?.simulated !== true) {
    check('找到 active 的模拟盘账户行', false);
    return;
  }
  const client = getAdapter(exchange).createPrivateClient(
    decryptCredentials<ExchangeCredentials>(account),
    optionAdapterConfig(exchange),
  );
  const ref = { exchange, marketType: 'perp' as const, symbol: SYMBOL };
  const positions = async () =>
    (await client.getPositions('perp')).filter(
      (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
    );
  const openOrders = async () =>
    (await client.getOpenOrders('perp')).filter((o) => o.ref.symbol === SYMBOL);

  try {
    const mode = await client.getPerpPositionMode?.();
    console.log(`  持仓模式=${mode}`);
    if (mode !== 'one_way') {
      check(
        '单向持仓',
        false,
        `adapter 读到 ${mode}，#472 只在单向持仓下有意义`,
      );
      return;
    }
    if ((await positions()).length || (await openOrders()).length) {
      check('启动闸：该合约无仓位无挂单', false, '换 --symbol');
      return;
    }
    if (!client.getPerpMaxOpen) {
      check('adapter 有 getPerpMaxOpen', false);
      return;
    }
    const lev = await client.getLeverage(ref, 'cross');
    const L = lev.long ?? lev.short;
    if (!L) {
      check('读到全仓杠杆', false, JSON.stringify(lev));
      return;
    }
    const leverage = { long: lev.long ?? L, short: lev.short ?? L };
    console.log(`  全仓杠杆 long=${leverage.long} short=${leverage.short}`);
    const meta = await perpInstrumentMeta(exchange, SYMBOL, true);
    const ticker = await getPublicClient(exchange, {
      simulated: true,
    }).getTicker(ref);
    const px = Number(ticker.markPrice ?? ticker.last);
    const X = Number(
      (
        Math.ceil(Math.max(NOTIONAL / px, meta.minTradeSize) / meta.lotSize) *
        meta.lotSize
      ).toFixed(8),
    );
    console.log(`  标记价=${px} X=${X} lot=${meta.lotSize}`);

    const ask = () =>
      client.getPerpMaxOpen?.(ref, {
        marginMode: 'cross',
        orderType: 'market',
        leverage,
      });
    // Ask right before opening to narrow the price-drift window (Bitget's
    // number is rounded to lots, noise ±1 lot)
    const q0 = await ask();
    console.log(`  无仓：${fmt(q0)}`);
    if (!q0 || q0.buy === undefined || q0.sell === undefined) {
      check('无仓时两边都有数', false, fmt(q0));
      return;
    }

    // —— Open long X ——
    await client.placeOrder({
      ref,
      side: 'buy',
      type: 'market',
      quantity: String(X),
      marginMode: 'cross',
      clientOrderId: `p472${Date.now().toString(36)}`,
    });
    await sleep(2500);
    const held = await positions();
    console.log(
      `  持仓：${held.map((p) => `${p.marginMode}:${p.side}:${p.quantity}`).join(' ') || '无'}`,
    );
    const heldQty = held.reduce((s, p) => s + Number(p.quantity), 0);
    check('开多成交', heldQty > 0, `持仓 ${heldQty}`);

    const q1 = await ask();
    console.log(`  持多 ${heldQty}：${fmt(q1)}`);
    const dBuy = n(q1?.buy) - n(q0.buy);
    const dSell = n(q1?.sell) - n(q0.sell);
    console.log(
      `  Δbuy=${dBuy.toFixed(6)} Δsell=${dSell.toFixed(6)} X=${heldQty} X/L=${(heldQty / L).toFixed(6)}`,
    );
    // Includes the close part: Δsell − Δbuy ≈ X (both sides lose the same
    // margin occupancy; the sell side gains one X)
    const gap = dSell - dBuy;
    const includes = gap > heldQty * 0.5;
    const excludes = Math.abs(gap) < heldQty * 0.5;
    console.log(
      `  Δsell − Δbuy = ${gap.toFixed(6)} → ${includes ? '卖侧含平掉多仓的部分' : excludes ? '卖侧不含平仓部分' : '无法判定'}`,
    );
    check('形态可判定（含 / 不含 二选一）', includes || excludes);
    // Record the conclusion (no right/wrong: it's a fact to write back into
    // comments)
    console.log(
      `  结论[${exchange}]：单向持仓下 ${includes ? '含' : '不含'}反向仓位的平仓部分`,
    );

    // —— Verify: limit sell just above market at sell1 × 0.99 (doesn't fill,
    // canceled immediately) ——
    const sellQtyRaw = n(q1?.sell) * 0.99;
    const sellQty = Math.floor(sellQtyRaw / meta.lotSize) * meta.lotSize;
    const tick = meta.tickSize > 0 ? meta.tickSize : 0.01;
    const tickDp = Math.max(0, Math.ceil(-Math.log10(tick)));
    const live = await getPublicClient(exchange, { simulated: true }).getTicker(
      ref,
    );
    const refPx = Number(live.ask ?? live.last ?? px);
    const farPx = (Math.ceil((refPx * 1.003) / tick) * tick).toFixed(tickDp);
    let accepted = false;
    let rejectMsg = '';
    let placedId: string | undefined;
    try {
      const o = await client.placeOrder({
        ref,
        side: 'sell',
        type: 'limit',
        price: farPx,
        quantity: String(Number(sellQty.toFixed(8))),
        marginMode: 'cross',
        clientOrderId: `p472s${Date.now().toString(36)}`,
      });
      accepted = true;
      placedId = o.orderId;
    } catch (e) {
      rejectMsg = e instanceof Error ? e.message : String(e);
    }
    console.log(
      `  限价卖 ${sellQty}@${farPx}（sell1×0.99，市价+0.3%）：${accepted ? '受理' : `拒 ${rejectMsg}`}`,
    );
    check('交易所认自己报的卖侧最大可开量（×0.99 受理）', accepted, rejectMsg);
    if (placedId) {
      await client
        .cancelOrder(ref, { orderId: placedId })
        .catch((e) => console.log(`  撤单失败 ${e}`));
    }
  } finally {
    // —— Cleanup ——
    for (const o of await openOrders().catch(() => [])) {
      await client
        .cancelOrder(ref, { orderId: o.orderId })
        .then(() => console.log(`  撤挂单 ${o.orderId} ok`))
        .catch((e) => console.log(`  撤挂单 ${o.orderId}: ${e}`));
    }
    for (const p of await positions().catch(() => [])) {
      await client
        .placeOrder({
          ref,
          side: p.side === 'long' ? 'sell' : 'buy',
          type: 'market',
          quantity: p.quantity,
          marginMode: p.marginMode === 'isolated' ? 'isolated' : 'cross',
          reduceOnly: true,
          clientOrderId: `p472c${Date.now().toString(36)}`,
        })
        .then(() => console.log(`  平 ${p.side}:${p.quantity} ok`))
        .catch((e) => console.log(`  平 ${p.side}: ${e}`));
    }
    await sleep(2000);
    console.log(
      `  收尾后仓位 ${(await positions().catch(() => [])).length} 条`,
    );
    await client.close().catch(() => {});
  }
}

const okx = arg('okx');
const bitget = arg('bitget');
if (!okx && !bitget) {
  console.error('至少指认一个账户：--okx=<uuid> 和/或 --bitget=<uuid>');
  process.exit(1);
}
try {
  if (okx) await runExchange('okx', okx);
  if (bitget) await runExchange('bitget', bitget);
} catch (e) {
  failed++;
  console.error('探针异常', e);
}
console.log(`\n${failed ? `❌ ${failed} 项不成立` : '✅ 全部成立'}`);
process.exit(failed ? 1 : 0);
