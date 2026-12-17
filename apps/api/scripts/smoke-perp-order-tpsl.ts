/**
 * Smoke test: **add / amend / delete** of a resting order's attached TP/SL
 * (`amendPerpOrderTpsl`), run on real demo trading.
 *
 * Covers the whole path of the 4c "edit TP/SL" dialog on "open orders":
 * 1. Place an unprotected limit buy far from market (60%) → **won't fill**;
 * 2. Add tp + sl → exchange read-back shows both;
 * 3. Amend only tp → sl **still there unchanged** (the costliest failure on
 *    this path is "thought I only changed the TP, and the SL is gone");
 * 4. Delete only sl → tp still there, sl gone;
 * 5. Delete tp → both gone;
 * 6. A trigger price on the wrong side is rejected locally
 *    (tp_trigger_side_invalid); the exchange side is untouched;
 * 7. Resend an existing leg unchanged → no_changes, **never hits the
 *    exchange** (Bitget hits 25571 when the same preset is sent back; this
 *    step is the gatekeeper case for that filter);
 * 8. Contract doesn't match the local row → order_not_found; delete a
 *    manually injected `registered:false` fake leg → only local is cleared,
 *    exchange side untouched (round-two review #2 / #5); delete another fake
 *    leg whose `registered` is not false → really hits the exchange, and both
 *    exchanges' "the thing to delete doesn't exist" responses are accepted as
 *    success (OKX 51000/51527, Bitget 25571), local cleaned up;
 * 9. finally cancels the order.
 *
 * Verdicts always go by the **exchange read-back** (getAttachedTpslState);
 * local `orders.raw.tpsl` is only a second check. Same safety boundaries as
 * the other smoke tests: runs only on simulated=true accounts, prints no keys.
 *
 * `--account` is **required** (repo convention): credentials come from the
 * exchange_accounts row, not .env; without naming one it lands on "the first
 * active demo row" — most likely a different Key with a different account
 * mode, and the rejection reasons it produces aren't what this run means to
 * verify.
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/smoke-perp-order-tpsl.ts --exchange=bitget --account=<uuid>
 *   bun --env-file=../../.env run scripts/smoke-perp-order-tpsl.ts --exchange=okx --account=<uuid>
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { and, eq, sql } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import {
  cancelPerpOrder,
  perpInstrumentMeta,
  placePerpOrder,
  readFrozenTpslLegs,
} from '../src/lib/perp-order';
import { amendPerpOrderTpsl } from '../src/lib/perp-order-tpsl';

const EXCHANGE = (process.argv
  .find((a) => a.startsWith('--exchange='))
  ?.split('=')[1] ?? 'bitget') as 'okx' | 'bitget';
const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'BTC-USDT-PERP';
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!ACCOUNT_ID) {
  console.error(
    '必须指认账户行：--account=<exchange_accounts.id>（见文件头的说明）',
  );
  process.exit(1);
}

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}

const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(schema.exchangeAccounts.exchange, EXCHANGE),
    eq(schema.exchangeAccounts.status, 'active'),
    eq(schema.exchangeAccounts.simulated, true),
    eq(schema.exchangeAccounts.id, ACCOUNT_ID),
  ),
});
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户`);
  process.exit(1);
}
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 account=${account.id} symbol=${SYMBOL} ===\n`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
const priceDp = String(meta.tickSize).split('.')[1]?.length ?? 0;
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
const px = (v: number) =>
  (Math.round(v / meta.tickSize) * meta.tickSize).toFixed(priceDp);
const qtyFor = (notionalUsd: number, price: number) => {
  const steps = Math.max(1, Math.ceil(notionalUsd / price / lot));
  return (Math.max(meta.minTradeSize, steps * lot) + Number.EPSILON).toFixed(
    lotDp,
  );
};
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
const readState = async (exOrdId: string) =>
  (await client.getAttachedTpslState?.(ref, exOrdId)) ?? {};
const readLocal = async (exOrdId: string) => {
  const row = await db.query.orders.findFirst({
    where: and(
      eq(schema.orders.userId, userId),
      eq(schema.orders.exchange, EXCHANGE),
      eq(schema.orders.exchangeOrderId, exOrdId),
    ),
  });
  return readFrozenTpslLegs(row?.raw) ?? [];
};

// A buy far from market: at 60% of the price, never fills; the order price is
// the anchor
const orderPx = Number(px(mark * 0.6));
const qty = qtyFor(120, orderPx);
let exOrdId: string | undefined;
try {
  console.log(`挂单 buy ${qty} @ ${orderPx}（mark ${mark}）`);
  const placed = await placePerpOrder(userId, {
    idempotencyKey: `smoke-order-tpsl-${Date.now()}`,
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'limit',
    price: String(orderPx),
    quantity: qty,
    marginMode: 'cross',
  });
  if (!placed.ok) throw new Error(`下单失败 ${JSON.stringify(placed)}`);
  exOrdId = placed.result.exchangeOrderId;
  console.log(`  exOrdId=${exOrdId}`);
  const s0 = await readState(exOrdId);
  check('挂单后无附带腿', !s0.takeProfit && !s0.stopLoss, JSON.stringify(s0));

  // —— 1. Add two legs ——
  const tp1 = px(orderPx * 1.3);
  const sl1 = px(orderPx * 0.8);
  const r1 = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    takeProfit: { triggerPrice: tp1, source: 'mark', execution: 'market' },
    stopLoss: { triggerPrice: sl1, source: 'mark', execution: 'market' },
  });
  check('新增 tp+sl 受理', r1.ok, r1.ok ? '' : JSON.stringify(r1));
  if (r1.ok) {
    /**
     * The ack must have two legs, and **none of them `registered:false`**.
     *
     * Can't assert "all three === true": the default is the tri-state's
     * "unverified", which the contract explicitly says is not false (a
     * read-back timeout lands here — measured: on a cold connection the
     * api-side 4s VERIFY_TIMEOUT_MS gets eaten by the first handshake; a
     * second run returns true). Whether the legs actually exist goes by the
     * "exchange read-back" below; this only pins "no explicit missing
     * protection".
     */
    check(
      '回执两条腿、没有 registered:false',
      r1.legs.length === 2 && !r1.legs.some((l) => l.registered === false),
      JSON.stringify(r1.legs.map((l) => [l.leg, l.registered ?? '未核实'])),
    );
  }
  const s1 = await readState(exOrdId);
  check(
    '交易所回读 tp+sl 都在',
    !!s1.takeProfit && !!s1.stopLoss,
    JSON.stringify(s1),
  );
  const l1 = await readLocal(exOrdId);
  check(
    '本地冻结腿 = 2 条（tp/sl）',
    l1.length === 2 &&
      l1.some((l) => l.leg === 'takeProfit') &&
      l1.some((l) => l.leg === 'stopLoss'),
    JSON.stringify(l1.map((l) => [l.leg, l.triggerPrice, l.registered])),
  );

  // —— 2. Amend only tp: sl must still be there unchanged ——
  const tp2 = px(orderPx * 1.35);
  const r2 = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    takeProfit: { triggerPrice: tp2, source: 'mark', execution: 'market' },
  });
  check('只改 tp 受理', r2.ok, r2.ok ? '' : JSON.stringify(r2));
  const s2 = await readState(exOrdId);
  check(
    '只改 tp 之后 sl 还在',
    !!s2.stopLoss && !!s2.takeProfit,
    JSON.stringify(s2),
  );
  const l2 = await readLocal(exOrdId);
  check(
    '本地 tp 已更新、sl 原值',
    Number(l2.find((l) => l.leg === 'takeProfit')?.triggerPrice) ===
      Number(tp2) &&
      Number(l2.find((l) => l.leg === 'stopLoss')?.triggerPrice) ===
        Number(sl1),
    JSON.stringify(l2.map((l) => [l.leg, l.triggerPrice])),
  );

  // —— 3. Delete only sl ——
  const r3 = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    stopLoss: { remove: true },
  });
  check('只删 sl 受理', r3.ok, r3.ok ? '' : JSON.stringify(r3));
  const s3 = await readState(exOrdId);
  check(
    '删 sl 之后 tp 还在、sl 没了',
    !!s3.takeProfit && !s3.stopLoss,
    JSON.stringify(s3),
  );
  const l3 = await readLocal(exOrdId);
  check(
    '本地只剩 tp',
    l3.length === 1 && l3[0]?.leg === 'takeProfit',
    JSON.stringify(l3),
  );

  // —— 4. Wrong side: tp set below the order price; rejected locally,
  // exchange untouched ——
  const r4 = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    takeProfit: {
      triggerPrice: px(orderPx * 0.9),
      source: 'mark',
      execution: 'market',
    },
  });
  check(
    '方向错的 tp 被拒 tp_trigger_side_invalid',
    !r4.ok && r4.error === 'tp_trigger_side_invalid',
    JSON.stringify(r4),
  );
  const s4 = await readState(exOrdId);
  check(
    '被拒后交易所侧 tp 原样',
    !!s4.takeProfit && !s4.stopLoss,
    JSON.stringify(s4),
  );

  // —— 5. Add a limit-executed sl (with an order price) ——
  const sl5 = px(orderPx * 0.85);
  const r5 = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    stopLoss: {
      triggerPrice: sl5,
      source: 'last',
      execution: 'limit',
      price: px(orderPx * 0.84),
    },
  });
  check('限价 sl 新增受理', r5.ok, r5.ok ? '' : JSON.stringify(r5));
  const s5 = await readState(exOrdId);
  check('限价 sl 回读在', !!s5.stopLoss && !!s5.takeProfit, JSON.stringify(s5));

  // —— 5b. Resend tp unchanged: must be no_changes (gatekeeper case for
  // Bitget 25571 — sending back a preset identical to the current value is
  // rejected outright by the exchange as "price and qty is the same") ——
  const r5b = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    takeProfit: { triggerPrice: tp2, source: 'mark', execution: 'market' },
  });
  check(
    '原样重发 tp → no_changes（没打到交易所）',
    !r5b.ok && r5b.error === 'no_changes',
    JSON.stringify(r5b),
  );
  const s5b = await readState(exOrdId);
  check(
    '被判 no_changes 后两条腿原样都在',
    !!s5b.takeProfit && !!s5b.stopLoss,
    JSON.stringify(s5b),
  );

  // —— 6. Delete tp (each of the two deleted once; both gone at the end) ——
  const r6 = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    takeProfit: { remove: true },
    stopLoss: { remove: true },
  });
  check('删两条受理', r6.ok, r6.ok ? '' : JSON.stringify(r6));
  const s6 = await readState(exOrdId);
  check('删完两条都没了', !s6.takeProfit && !s6.stopLoss, JSON.stringify(s6));
  const l6 = await readLocal(exOrdId);
  check('本地冻结腿清空', l6.length === 0, JSON.stringify(l6));

  // —— 7. no_changes: naming nothing → rejected at the schema layer; deleting
  // a named leg the local row doesn't have → no_changes ——
  const r7 = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    stopLoss: { remove: true },
  });
  check(
    '删一条本地没有的腿 → no_changes',
    !r7.ok && r7.error === 'no_changes',
    JSON.stringify(r7),
  );

  // —— 7b. Contract doesn't match the local row → order_not_found (tick and
  // adapter metadata are both taken by req.symbol, and Bitget deliberately
  // doesn't send symbol, so a wrong contract would just be rounded to another
  // grid and sent silently) ——
  const r7b = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL.startsWith('ETH') ? 'BTC-USDT-PERP' : 'ETH-USDT-PERP',
    orderId: exOrdId,
    takeProfit: { triggerPrice: tp1, source: 'mark', execution: 'market' },
  });
  check(
    '合约不符 → order_not_found（不打交易所）',
    !r7b.ok && r7b.error === 'order_not_found',
    JSON.stringify(r7b),
  );

  // —— 7c. Delete a registered:false fake leg: only local is cleared,
  // exchange untouched (round-two review #2). The fake leg must be built by
  // hand: a real lost leg on the exchange can't be reproduced on demand, so
  // write one straight into raw.tpsl ——
  await db
    .update(schema.orders)
    .set({
      raw: sql`coalesce(${schema.orders.raw}, '{}'::jsonb) || ${JSON.stringify({
        tpsl: [
          {
            leg: 'stopLoss',
            triggerPrice: sl1,
            source: 'mark',
            carrier: 'native',
            registered: false,
          },
        ],
      })}::jsonb`,
    })
    .where(
      and(
        eq(schema.orders.userId, userId),
        eq(schema.orders.exchange, EXCHANGE),
        eq(schema.orders.exchangeOrderId, exOrdId),
      ),
    );
  const l7c0 = await readLocal(exOrdId);
  check(
    '假腿已注入本地（registered:false）',
    l7c0.length === 1 && l7c0[0]?.registered === false,
    JSON.stringify(l7c0),
  );
  const r7c = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    stopLoss: { remove: true },
  });
  check(
    '删假腿受理（remove_local）',
    r7c.ok,
    r7c.ok ? '' : JSON.stringify(r7c),
  );
  const s7c = await readState(exOrdId);
  check(
    '交易所侧原样（仍然两条都没有）',
    !s7c.takeProfit && !s7c.stopLoss,
    JSON.stringify(s7c),
  );
  const l7c = await readLocal(exOrdId);
  check('本地假腿已清', l7c.length === 0, JSON.stringify(l7c));

  /**
   * 7d. Delete a fake leg whose **registered is not false** (local thinks it
   * exists, the exchange doesn't have it).
   *
   * Unlike 7c it **really hits the exchange**: `remove_local` only accepts
   * `registered:false`, while "unverified" (read-back timeout at place /
   * amend time, the field left unset) leaves such legs too. The two exchanges
   * each say "deleting something that doesn't exist" their own way
   * (2026-09-12 demo measurement: OKX returns generic param error 51000 when
   * there's no attachAlgoId, Bitget returns 25571 "no change"); without
   * closing it out it bounces back as 502 / 422, and the leg can never be
   * deleted from the panel. The end state is consistent, so accept it as
   * success.
   */
  await db
    .update(schema.orders)
    .set({
      raw: sql`coalesce(${schema.orders.raw}, '{}'::jsonb) || ${JSON.stringify({
        tpsl: [
          {
            leg: 'stopLoss',
            triggerPrice: sl1,
            source: 'mark',
            carrier: 'native',
            registered: true,
          },
        ],
      })}::jsonb`,
    })
    .where(
      and(
        eq(schema.orders.userId, userId),
        eq(schema.orders.exchange, EXCHANGE),
        eq(schema.orders.exchangeOrderId, exOrdId),
      ),
    );
  const r7d = await amendPerpOrderTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: exOrdId,
    stopLoss: { remove: true },
  });
  check(
    '删「以为在」的腿（真打交易所）受理',
    r7d.ok,
    r7d.ok ? '' : JSON.stringify(r7d),
  );
  const l7d = await readLocal(exOrdId);
  check('本地这条也已清', l7d.length === 0, JSON.stringify(l7d));
  const s7d = await readState(exOrdId);
  check(
    '交易所侧仍然两条都没有',
    !s7d.takeProfit && !s7d.stopLoss,
    JSON.stringify(s7d),
  );
} finally {
  if (exOrdId) {
    const c = await cancelPerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: exOrdId,
    });
    console.log(`\n撤单 ${exOrdId}: ${c.ok ? 'ok' : JSON.stringify(c)}`);
  }
  await client.close().catch(() => {});
}
console.log(`\n=== ${pass} pass / ${failed} fail ===`);
process.exit(failed ? 1 : 0);
