/**
 * Smoke test: **amend position SL → really triggers → claim the child order →
 * query "amends before trigger"**, run on real demo trading (Issue #392).
 *
 * ## What it verifies
 * When a user asks "why did my SL fill at this price", we must be able to
 * trace from the claimed exchange-issued child order back to **the last amend
 * before triggering**. Unit tests can only use hand-written audit and child
 * order rows; this strings the three real paths together:
 * 1. `amendPerpPositionTpsl` amends the position SL on the exchange → one
 *    audit row is written (#390, write side);
 * 2. The exchange takes the position out at the **amended** price → sync
 *    claims a child order with `origin='exchange'`, whose
 *    `exchange_created_at` is the exchange-side trigger moment;
 * 3. `perpTpslAmendmentsAtOrder` / HTTP `/perps/tpsl-amendments/at-order`
 *    uses the child order to answer "each leg's last amend before trigger" —
 *    it must be exactly **the last one** from step 1, with the trigger price
 *    matching what was sent and the time no later than the trigger moment.
 * To actually get hit within a few minutes, the SL is tightened **several
 * times** (each writing an audit row), so "the last one" itself is verified
 * too: the answer is neither the first amend nor the price declared with the
 * order.
 *
 * ## Safety boundaries (same as smoke-attached-tpsl-claim)
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - Opens at the minimum notional; finally cleans up by what this run
 *   recorded (close any leftover position, soft-delete the temporary
 *   strategy), no account-wide sweep (memory scoped-sweeps-not-blanket);
 * - Prints no key material.
 *
 * The HTTP part goes through the dev auth bypass, with the identity pointed
 * at the account row's owner (all three env vars are required):
 *
 *   cd apps/api && PRIVY_APP_ID= ALLOW_DEV_FALLBACKS=1 HOST=127.0.0.1 \
 *     DEV_AUTH_DID=<privy_did of the account row's owner> \
 *     bun --env-file=../../.env run scripts/smoke-tpsl-amend-query.ts \
 *     <bitget|okx> --account=<uuid> [--side=buy|sell] [--symbol=ETH-USDT-PERP] [--no-sync]
 */

import { randomUUID } from 'node:crypto';
import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { perpTpslAmendmentsResult } from '@hoko/schemas';
import { and, desc, eq, gte, ne } from 'drizzle-orm';
import { claimExchangeOrders } from '../src/lib/claim-orders';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { amendPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import {
  latestPerpTpslAmendments,
  listPerpTpslAmendments,
  perpTpslAmendmentsAtOrder,
} from '../src/lib/perp-tpsl-amendments-query';
import { perpRuleListColumns } from './lib/rule-list-template';

const { exchangeAccounts, orders, tpslTemplates, users } = schema;

const EXCHANGE = (process.argv[2] ?? 'bitget') as 'bitget' | 'okx';
/**
 * When the account already has another position (multiple sessions share the
 * demo account), run on a different contract; don't close someone else's
 * position
 */
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';
const SIDE = (process.argv
  .find((a) => a.startsWith('--side='))
  ?.slice('--side='.length) ?? 'buy') as 'buy' | 'sell';
const LONG = SIDE === 'buy';
/**
 * SL declared with the order: far enough not to get hit right after opening,
 * so there's something for the amend to change
 */
const INITIAL_SL_PCT = '1.5';
/**
 * How far from the current price (ratio) each round tightens to. Closer hits
 * sooner, but too close and both exchanges reject (already crossed)
 */
const TIGHT = [0.0015, 0.001, 0.0007, 0.0005, 0.0004, 0.0003];
const WAIT_MS = 12 * 60_000;
const NO_SYNC = process.argv.includes('--no-sync');

let pass = 0;
let failed = 0;
function check(ok: boolean, label: string, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
/**
 * Compare prices numerically, not as strings: the script sends toFixed by the
 * tick's decimals (`85198.00`), the audit stores the fixed-point string per
 * #394 (`85198`); both are the same price.
 */
const samePrice = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && Number(a) === Number(b);
const note = (m: string) => console.log(`  ·  ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
if (!ACCOUNT_ID) {
  console.error(
    '必须用 --account=<uuid> 指认账户行（记忆 smoke-account-must-be-named）',
  );
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
  ),
});
if (account?.simulated !== true) {
  console.error(`没有这条 ${EXCHANGE} 模拟盘账户行：${ACCOUNT_ID}`);
  process.exit(1);
}
const userId = account.userId;
const owner = await db.query.users.findFirst({
  where: eq(users.id, userId),
  columns: { privyDid: true },
});
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  optionAdapterConfig(EXCHANGE),
);
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} side=${SIDE} ===\n`);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const priceDp = String(meta.tickSize).split('.')[1]?.length ?? 0;
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
const pub = getPublicClient(EXCHANGE, { simulated: true });
async function refPrice(): Promise<number> {
  const tk = await pub.getTicker({
    exchange: EXCHANGE,
    marketType: 'perp',
    symbol: SYMBOL,
  });
  const last = Number(tk.last);
  const mark = Number(tk.markPrice ?? tk.last);
  // The SL must sit "beyond the adverse side" of both price tracks: the lower
  // of the two for longs, the higher for shorts, so it isn't judged crossed
  return LONG ? Math.min(last, mark) : Math.max(last, mark);
}
/**
 * Directional tick alignment: down for long SLs, up for short SLs — only ever
 * farther, never crossing
 */
const slPrice = (ref: number, pct: number) => {
  const raw = LONG ? ref * (1 - pct) : ref * (1 + pct);
  const steps = LONG
    ? Math.floor(raw / meta.tickSize)
    : Math.ceil(raw / meta.tickSize);
  return (steps * meta.tickSize).toFixed(priceDp);
};

/**
 * Simulates the product's scheduled sync: position snapshots (perp_positions)
 * are only built by sync, and the post-amend mirror patch
 * (patchPositionTpslMirror) only patches **existing** snapshot rows. Bitget
 * child-order claims rely entirely on the trigger-price fingerprint, and the
 * amended price can only come from the mirror — if the script runs no sync at
 * all, the claim can only compare against the old price declared with the
 * order and is bound to fail (hit in measurement 2026-09-23; in production
 * several sync rounds usually separate opening and triggering, so this is a
 * script-vs-production mismatch, not a problem in the code under test).
 */
async function scheduledSync(): Promise<void> {
  // --no-sync: deliberately reproduce "open → amend SL → trigger" all within
  // one sync interval (#397 path A). Before the fix, running Bitget this way
  // was bound to fail to claim; after the fix it should still claim
  if (NO_SYNC) return;
  const out = await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });
  if (out.error) note(`同步 error=${out.error}`);
}

async function heldQty(): Promise<number> {
  const pos = await client.getPositions('perp');
  return Number(pos.find((p) => p.ref.symbol === SYMBOL)?.quantity ?? 0);
}

const started = Date.now();
let templateId: string | undefined;
let opened = false;
/** Every **accepted** amend this run: trigger price + local initiation time */
const amends: { price: string; at: number }[] = [];

try {
  if ((await heldQty()) > 0) {
    console.error(
      `该账户 ${SYMBOL} 上已有持仓，请先平掉再跑（本段靠仓位归零判触发）`,
    );
    process.exit(1);
  }

  // ── 1. Open + one far SL attached to the order ──
  console.log('1. 开最小仓，随单附带一条远止损');
  const ref0 = await refPrice();
  const qty = (
    Math.max(meta.minTradeSize, Math.ceil(8 / ref0 / lot) * lot) +
    Number.EPSILON
  ).toFixed(lotDp);
  templateId = randomUUID();
  await db.insert(tpslTemplates).values({
    id: templateId,
    userId,
    name: `smoke #392 止损 ${INITIAL_SL_PCT}%`,
    scope: 'perp',
    mode: 'all',
    // The rule list (#1491 phase ④): single-leg rows are refused at placement
    ...perpRuleListColumns({
      stopLoss: {
        triggerType: 'market_trigger',
        value: INITIAL_SL_PCT,
        execution: 'market',
      },
    }),
    isDefault: false,
    version: 1,
  });
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: SIDE,
    type: 'market',
    quantity: qty,
    marginMode: 'cross',
    leverage: 3,
    templateId,
  });
  const ok = 'ok' in placed && placed.ok;
  check(
    ok,
    `市价${LONG ? '开多' : '开空'} ${qty}，随单止损 ${INITIAL_SL_PCT}%`,
    ok ? `${placed.result.exchangeOrderId}` : JSON.stringify(placed),
  );
  if (!ok) throw new Error('开仓失败');
  opened = true;
  const declaredSl = placed.result.tpsl?.attached?.find(
    (l) => l.leg === 'stopLoss',
  )?.triggerPrice;
  note(`随单申报的止损 ${declaredSl ?? '-'}`);

  // ── 2. Find the protection order on the position ──
  let protId: string | undefined;
  for (let i = 0; i < 10 && !protId; i++) {
    const groups = (await client.getPositionTpsl?.('perp')) ?? [];
    protId = groups
      .filter((g) => g.symbol === SYMBOL)
      .flatMap((g) => g.legs)
      .find((l) => l.leg === 'stopLoss')?.orderId;
    if (!protId) await sleep(3_000);
  }
  check(protId !== undefined, '仓位上读得到止损保护单', protId ?? '');
  if (!protId) throw new Error('读不到保护单');
  await scheduledSync();

  // ── 3. Keep tightening the SL until it gets hit ──
  console.log('\n2. 收紧仓位止损（每次都落审计），等交易所按改后的价打掉');
  const deadline = Date.now() + WAIT_MS;
  let triggered = false;
  let round = 0;
  while (Date.now() < deadline && !triggered) {
    const pct = TIGHT[Math.min(round, TIGHT.length - 1)] as number;
    const price = slPrice(await refPrice(), pct);
    const at = Date.now();
    const res = await amendPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: protId,
      stopLossTriggerPrice: price,
    });
    if (res.ok) {
      amends.push({ price, at });
      await scheduledSync();
      note(
        `第 ${round + 1} 次改单受理：止损 → ${price}（距现价 ${pct * 100}%）`,
      );
    } else {
      // Already crossed (the market swept past at the moment of amending) is
      // also a kind of "about to hit"; check the position next round
      note(`第 ${round + 1} 次改单被拒：${res.error}`);
    }
    round++;
    // The protection order id may change on amend (OKX order-attached legs
    // keep the same id after a price change; re-read every round to be safe)
    const groups = (await client.getPositionTpsl?.('perp')) ?? [];
    protId =
      groups
        .filter((g) => g.symbol === SYMBOL)
        .flatMap((g) => g.legs)
        .find((l) => l.leg === 'stopLoss')?.orderId ?? protId;
    for (let s = 0; s < 6; s++) {
      await sleep(10_000);
      const held = await heldQty();
      process.stdout.write(
        `\r     等触发… 仓位 ${held}（剩 ${Math.round((deadline - Date.now()) / 1000)}s）   `,
      );
      if (held <= 0) {
        triggered = true;
        break;
      }
    }
    process.stdout.write('\n');
  }
  check(amends.length > 0, '至少一次改单被交易所受理', `${amends.length} 次`);
  check(
    triggered,
    '止损在交易所侧被触发（仓位归零）',
    triggered ? '' : '等待窗内没打到——行情太平，换 --side 再跑',
  );
  if (!triggered) throw new Error('没触发，后续无从验起');
  opened = false;

  // ── 4. Audit rows (write side + history/latest endpoints) ──
  console.log('\n3. 审计行');
  const hist = await listPerpTpslAmendments(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    leg: 'stopLoss',
    sinceTs: started,
  });
  const accepted = hist.amendments.filter((a) => a.outcome === 'accepted');
  check(
    accepted.length === amends.length,
    '每次受理的改单各落一行 accepted（历史端点读得回来）',
    `${accepted.length} 行 / 受理 ${amends.length} 次；ack_unknown ${hist.amendments.length - accepted.length} 行`,
  );
  check(
    hist.amendments.every((a) => a.target === 'position_leg'),
    '全部是仓位级保护单那一类',
  );
  const lastAmend = amends[amends.length - 1];
  check(
    samePrice(hist.amendments[0]?.after?.triggerPrice, lastAmend?.price),
    '历史最新一行的改后触发价 = 最后一次送出去的价',
    `${hist.amendments[0]?.after?.triggerPrice} vs ${lastAmend?.price}`,
  );

  // ── 5. Sync and claim the child order ──
  console.log('\n4. 同步认领交易所代发子单');
  for (let i = 0; i < 2; i++) {
    const out = await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account.id,
    });
    if (out.error) note(`同步 ${i + 1}：error=${out.error}`);
    await sleep(3_000);
  }
  await claimExchangeOrders(
    (await db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, account.id),
    })) ?? account,
    client,
    'perp',
  );
  const child = await db.query.orders.findFirst({
    where: and(
      eq(orders.exchangeAccountId, account.id),
      eq(orders.origin, 'exchange'),
      eq(orders.symbol, SYMBOL),
      // Filter by exchange-side creation time, not local insert time: the
      // same sync round may also claim leftover child orders from earlier
      // (it will once #397 is fixed), and those rows' local created_at is
      // also "just now"
      gte(orders.exchangeCreatedAt, new Date(started)),
    ),
    orderBy: desc(orders.exchangeCreatedAt),
  });
  check(
    child !== undefined,
    '子单被认领进 orders',
    child
      ? `${child.exchangeOrderId} ${child.side} ${child.filledQuantity}@${child.avgFillPrice ?? '-'} exCreated=${child.exchangeCreatedAt?.toISOString() ?? '-'}`
      : '一行都没有',
  );
  if (!child) throw new Error('没认领到子单');

  // ── 6. Amends before trigger: lib ──
  console.log('\n5. 触发前改单（lib）');
  const atOrder = await perpTpslAmendmentsAtOrder(userId, child.id);
  check(
    atOrder !== undefined &&
      perpTpslAmendmentsResult.safeParse(atOrder).success,
    '返回值符合出参 schema',
  );
  check(!atOrder?.error, '没有 error', atOrder?.error ?? '');
  check(
    atOrder?.atTs === child.exchangeCreatedAt?.getTime(),
    'atTs = 子单的交易所侧创建时刻（触发时刻）',
    `${atOrder?.atTs} vs ${child.exchangeCreatedAt?.getTime()}`,
  );
  const sl = atOrder?.amendments.find((a) => a.leg === 'stopLoss');
  check(
    samePrice(sl?.after?.triggerPrice, lastAmend?.price),
    '止损 = 最后一次改单（不是第一次改动、也不是随单申报的价）',
    `${sl?.after?.triggerPrice} vs 最后 ${lastAmend?.price}，首次 ${amends[0]?.price}，申报 ${declaredSl}`,
  );
  check(sl?.outcome === 'accepted', 'outcome 如实带出', sl?.outcome ?? '-');
  check(
    sl !== undefined && sl.createdTs <= (atOrder?.atTs ?? 0),
    '答案的时刻不晚于触发时刻',
  );
  const fill = Number(child.avgFillPrice ?? 0);
  if (fill > 0 && lastAmend) {
    const gap = Math.abs(fill - Number(lastAmend.price)) / fill;
    note(
      `成交均价 ${fill} 与改后触发价的偏差 ${(gap * 100).toFixed(3)}%（市价执行有滑点，仅供参考）`,
    );
  }
  const latest = await latestPerpTpslAmendments(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    atTs: atOrder?.atTs ?? 0,
    leg: 'stopLoss',
  });
  check(latest.amendments[0]?.id === sl?.id, 'latest 端点在同一时刻给出同一行');

  // ── 7. HTTP layer (auth + routing + rate limiting + schema) ──
  console.log('\n6. HTTP /perps/tpsl-amendments/at-order');
  const devDid = process.env.DEV_AUTH_DID;
  if (process.env.PRIVY_APP_ID || process.env.ALLOW_DEV_FALLBACKS !== '1') {
    note(
      '跳过：需 PRIVY_APP_ID= ALLOW_DEV_FALLBACKS=1 HOST=127.0.0.1 DEV_AUTH_DID=…',
    );
  } else if (devDid !== owner?.privyDid) {
    note(`跳过：DEV_AUTH_DID 必须是账户行主人 ${owner?.privyDid}`);
  } else {
    const { app } = await import('../src/app');
    const res = await app.request(
      `/perps/tpsl-amendments/at-order?localOrderId=${child.id}`,
    );
    const body = (await res.json()) as unknown;
    const parsed = perpTpslAmendmentsResult.safeParse(body);
    check(
      res.status === 200 && parsed.success,
      'HTTP 200 且出参合 schema',
      `${res.status}`,
    );
    check(
      parsed.success &&
        parsed.data.amendments.find((a) => a.leg === 'stopLoss')?.id === sl?.id,
      'HTTP 与 lib 给出同一行',
    );
    const list = await app.request(
      `/perps/tpsl-amendments?exchange=${EXCHANGE}&symbol=${SYMBOL}&leg=stopLoss&sinceTs=${started}`,
    );
    const listBody = perpTpslAmendmentsResult.safeParse(await list.json());
    check(
      list.status === 200 &&
        listBody.success &&
        listBody.data.amendments.length === hist.amendments.length,
      'HTTP 历史端点条数与 lib 一致',
      `${listBody.success ? listBody.data.amendments.length : '-'}`,
    );
    // Someone else's order: ask about any order not belonging to this user;
    // must be 404 (read-only, no content echoed)
    const foreignRow = await db.query.orders.findFirst({
      where: ne(orders.userId, userId),
      columns: { id: true, userId: true },
    });
    if (foreignRow && foreignRow.userId !== userId) {
      const r = await app.request(
        `/perps/tpsl-amendments/at-order?localOrderId=${foreignRow.id}`,
      );
      check(r.status === 404, '别人的单 → 404', `${r.status}`);
    } else {
      note('库里找不到别的用户的单，越权那条跳过');
    }
  }
} catch (e) {
  console.log(`\n  !! 中止：${e instanceof Error ? e.message : e}`);
  failed++;
} finally {
  console.log('\n收尾');
  if (opened || (await heldQty().catch(() => 0)) > 0) {
    const closed = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: LONG ? 'long' : 'short',
      marginMode: 'cross',
      execution: 'market',
    }).catch((e) => ({ error: String(e) }));
    note(`平掉本次开的仓：${JSON.stringify(closed).slice(0, 160)}`);
  }
  if (templateId) {
    await db
      .update(tpslTemplates)
      .set({ deletedAt: new Date() })
      .where(eq(tpslTemplates.id, templateId));
    note(`临时策略已软删 ${templateId}`);
  }
  await client.close().catch(() => {});
}

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed > 0 ? 1 : 0);
