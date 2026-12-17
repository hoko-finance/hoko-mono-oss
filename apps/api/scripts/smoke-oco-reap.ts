/**
 * Smoke test: perp OCO reaping (audit R4-3) — "one leg goes away → cancel
 * the sibling legs of the same group still resting", run on **real demo
 * trading** (Bitget by default; the OKX dev account is in spot mode acctLv=1
 * and can't trade perps).
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-oco-reap.ts [exchange] \
 *         [--account=<uuid>] [--symbol=ETH-USDT-PERP]
 *
 * Only ever places **trigger orders far from market** (buy triggers at 60% /
 * 55% of the current price) that can't trigger; every step cancels what it
 * placed when done. Prints no key material.
 *
 * ## Why the window must be built by hand (this is the script's reason to
 * exist)
 * Reaping only acts in the window "one leg of the group is no longer in the
 * exchange's in-flight list, the other still is". And it has a 60-second
 * grace period (there's propagation delay between the order ack and the
 * in-flight list; a just-placed leg may not be in the list yet, and judging
 * it "gone" at that moment would cancel a just-placed SL on the spot).
 * Following the normal flow, both legs are either present or both still
 * within the grace period — reaping never triggers once, and the script goes
 * all green while actually testing a no-op. Hence: **manually move the ledger
 * rows' created_at back** to get past the grace period, and **manually cancel
 * one leg on the exchange side** to fabricate "one leg gone".
 * Same technique as reopenLocal in smoke-perp-gone-settle.
 *
 * ## What most needs pinning is the "no stray cancels" side
 * Reaping is code that **cancels users' real resting orders**. Its worst
 * failure isn't "missed a cancel" but cancelling every protection leg the
 * user still has resting in one go — which happens as soon as it gets an
 * empty / incomplete "full in-flight set". So scenario 1 (both legs present
 * → touch nothing) and scenario 2 (within the grace period → touch nothing)
 * are as important as scenario 3 (real window → cancel the sibling leg); any
 * one red blocks release.
 *
 * ## "Not in flight" is not "triggered" (audit H1, 2026-09-02)
 * This script used to fabricate "one leg gone" with `cancelPerpPlanOrder` and
 * assert that the sibling leg got cancelled — which **was exactly the defect
 * itself**: the user cancels the TP to let profits run, the SL is cancelled
 * along with it, and the position is left unprotected. After the fix,
 * reaping requires positive evidence of a trigger (the position really got
 * closed), and the construction techniques split into three that must be
 * kept apart:
 * - `rawCancel` (cancel directly via the adapter, bypassing local
 *   bookkeeping) = the leg vanishes on the exchange side out of nowhere,
 *   indistinguishable in the data from "triggered and gone" — use it + no
 *   position to construct a real trigger window;
 * - `rawCancel` + **position still there** = someone cancelled it in the app
 *   → the sibling leg must stay (scenario 3B);
 * - `cancelPerpPlanOrder` (in-product cancel) = ungroups on the spot; the
 *   sibling leg must stay (scenario 3C).
 */

import { schema } from '@hoko/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { resolveOptionAccount } from '../src/lib/option-order';
import { syncPerpActivity } from '../src/lib/perp-activity';
import { perpInstrumentMeta } from '../src/lib/perp-order';
import {
  cancelPerpPlanOrder,
  placePerpPlanOrder,
  reapSpentOcoGroups,
} from '../src/lib/perp-plan';

const { exchangeAccounts, perpPlanOrderRequests, perpPlanOrders } = schema;

const EXCHANGE = (process.argv[2] ?? 'bitget') as 'bitget' | 'okx';
/**
 * BTC by default, changeable (`--symbol=ETH-USDT-PERP`): the shared smoke
 * account has long had positions and plan orders from outside this platform
 * on BTC, and running with `--fill` would run into them (the carrier mutual
 * exclusion gate and other-client sell occupancy both count them) — those
 * aren't for the script to touch (memory scoped-sweeps-not-blanket); run on
 * a clean contract instead.
 */
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/**
 * The same exchange may have several demo trading account rows bound
 * (different users / master vs sub-account); just taking the first one may
 * hit an account you didn't mean to test. Name it with `--account=<uuid>`.
 */
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
    ...(ACCOUNT_ID ? [eq(exchangeAccounts.id, ACCOUNT_ID)] : []),
  ),
});
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户，先去绑定页绑一个`);
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 OCO 收割冒烟 account=${account.id} user=${userId} ===\n`,
);

const resolved = await resolveOptionAccount(userId, EXCHANGE, account.id);
if ('ok' in resolved) {
  console.error(`凭证解析失败：${JSON.stringify(resolved)}`);
  process.exit(1);
}
const { credentials } = resolved;

// —— Order params: buy triggers at 60% / 55% of the current price, can't
// trigger ——
const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
const align = (px: number) =>
  (Math.floor(px / meta.tickSize) * meta.tickSize).toFixed(
    String(meta.tickSize).split('.')[1]?.length ?? 0,
  );
/**
 * Each leg's own trigger price (spread apart, to tell them apart in the
 * logs)
 */
const trigA = align(mark * 0.6);
const trigB = align(mark * 0.55);
/**
 * Bitget has a 5 USDT minimum notional (45110); size 7 USDT at the lowest
 * price, leaving headroom
 */
const MIN_NOTIONAL_USDT = 7;
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = String(lot).split('.')[1]?.length ?? 0;
const qty = (
  Math.max(
    meta.minTradeSize,
    Math.ceil(MIN_NOTIONAL_USDT / Number(trigB) / lot) * lot,
  ) + Number.EPSILON
).toFixed(lotDp);
console.log(
  `合约 ${SYMBOL} mark=${mark} tick=${meta.tickSize} → 每腿 buy ${qty} @触发 ${trigA}/${trigB}\n`,
);

// ---------- Utilities ----------

let groupSeq = 0;
/**
 * Group id dedicated to this smoke run (the real path derives it from (lot,
 * template, version); here it only needs to be unique)
 */
const newGroupId = () =>
  `00000000-0000-4000-8000-${String(Date.now() % 1e12).padStart(12, '0')}`.replace(
    /.$/,
    String(groupSeq++ % 10),
  );

/**
 * Place one plan order carrying an OCO group marker; returns the
 * exchange-side planOrderId
 */
async function placeLeg(
  groupId: string,
  triggerPrice: string,
  label: string,
): Promise<string | undefined> {
  const r = await placePerpPlanOrder(
    userId,
    {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'buy',
      quantity: qty,
      triggerPrice,
      triggerSource: 'last',
      execution: 'market',
      marginMode: 'cross',
    },
    { ocoGroupId: groupId },
  );
  if (!r.ok) {
    console.log(`  ⚠️ ${label} 挂单失败：${r.status} ${r.error}`);
    return undefined;
  }
  console.log(`  ${label} planOrderId=${r.result.planOrderId}`);
  return r.result.planOrderId;
}

/** Ledger row (looked up by exchange-side planOrderId) */
const ledgerOf = (planOrderId: string) =>
  db.query.perpPlanOrderRequests.findFirst({
    where: eq(perpPlanOrderRequests.planOrderId, planOrderId),
  });

/** Snapshot row */
const snapshotOf = (planOrderId: string) =>
  db.query.perpPlanOrders.findFirst({
    where: and(
      eq(perpPlanOrders.exchangeAccountId, account.id),
      eq(perpPlanOrders.planOrderId, planOrderId),
    ),
  });

/**
 * (Construction) Move the whole group's ledger rows' created_at back past the
 * 60-second grace period. Without this every reaping round is blocked by the
 * grace period; the script goes all green without ever really running.
 */
async function backdate(groupId: string): Promise<void> {
  await db
    .update(perpPlanOrderRequests)
    .set({ createdAt: sql`now() - interval '10 minutes'` })
    .where(eq(perpPlanOrderRequests.ocoGroupId, groupId));
}

/**
 * The full set of plan order ids currently in flight on the exchange (the
 * reaper's input basis)
 */
async function liveIds(): Promise<Set<string>> {
  const { getAdapter } = await import('@hoko/exchange-adapters');
  const client = getAdapter(EXCHANGE).createPrivateClient(credentials, {
    simulated: true,
  });
  try {
    const list = await client.getOpenConditionalOrders('perp');
    return new Set(
      list
        .map((o) => o.conditionalOrderId)
        .filter((v): v is string => Boolean(v)),
    );
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * (Construction) Cancel a plan order **directly via the adapter**, bypassing
 * cancelPerpPlanOrder's local bookkeeping (no snapshot deletion, no
 * ungrouping). This is the faithful construction of "the leg vanished on the
 * exchange side out of nowhere" — triggered and gone, or cancelled by the user
 * in the exchange app, both look exactly like this from our side. Building it
 * with an in-product cancel would test a different path (which now ungroups
 * on the spot).
 */
async function rawCancel(planOrderId: string): Promise<boolean> {
  const { getAdapter } = await import('@hoko/exchange-adapters');
  const client = getAdapter(EXCHANGE).createPrivateClient(credentials, {
    simulated: true,
  });
  try {
    await client.cancelConditionalOrder(
      { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
      planOrderId,
    );
    return true;
  } catch (e) {
    console.log(`  ⚠️ rawCancel ${planOrderId} 失败：${e}`);
    return false;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Run one reaping round (using the real input basis: read the exchange's full
 * in-flight set first).
 *
 * `positionQty` is the positive evidence of a trigger (audit H1). The default
 * empty Map = no position on the contract, corresponding to the "leg
 * triggered and gone, position already closed" case; pass it explicitly to
 * construct "position still there".
 */
async function reap(
  positionQty: ReadonlyMap<string, number> = new Map(),
): Promise<number> {
  const live = await liveIds();
  return reapSpentOcoGroups({
    account: {
      id: account.id,
      userId: account.userId,
      exchange: account.exchange,
    },
    credentials,
    livePlanOrderIds: live,
    positionQty,
  });
}

/**
 * This script's legs are buy (close short), so the position evidence lands
 * on the short side
 */
const openPositionEvidence = new Map([[`${SYMBOL}:short`, Number(qty)]]);

/** Run one sync round (so the snapshot table catches up with the exchange) */
async function sync(): Promise<void> {
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });
}

const cleanup: string[] = [];

// ══════════ Scenario 1: both legs still resting → touch nothing ══════════
// This is the guardrail for reaping's most dangerous failure direction: this
// code really cancels users' resting orders.
console.log('【场景 1】两腿都在途 → 收割一张都不许撤');
const g1 = newGroupId();
const a1 = await placeLeg(g1, trigA, '腿A');
const b1 = await placeLeg(g1, trigB, '腿B');
if (!a1 || !b1) {
  console.error('  两腿没都挂上，无法继续');
  process.exit(1);
}
cleanup.push(a1, b1);
await sync();
check(
  '两腿台账都带同一个 OCO 组',
  (await ledgerOf(a1))?.ocoGroupId === g1 &&
    (await ledgerOf(b1))?.ocoGroupId === g1,
  `group=${g1}`,
);
// Get past the grace period first, otherwise this round is blocked by it and
// can't prove "both legs present, so nothing moves"
await backdate(g1);
check('（构造）台账 created_at 往前拨 10 分钟，越过 60s 宽限期', true);
const canceled1 = await reap();
check('收割没撤任何单', canceled1 === 0, `canceled=${canceled1}`);
const live1 = await liveIds();
check(
  '两腿在交易所侧都还挂着（修复失控的话这里会被一次撤光）',
  live1.has(a1) && live1.has(b1),
  `A=${live1.has(a1)} B=${live1.has(b1)}`,
);
check(
  '组标记未被清（还没了结，下轮还要继续看着）',
  (await ledgerOf(a1))?.ocoGroupId === g1,
);

// ══════════ Scenario 2: one leg gone but within grace period → still touch
// nothing ══════════
// The grace period is the second line of defense: there's propagation delay
// between the order ack and the in-flight list, a just-placed leg may not be
// in the list yet, and judging it "gone" at that moment would cancel a
// just-placed protection leg on the spot.
console.log('\n【场景 2】一腿走掉但整组还在宽限期内 → 仍然不许撤');
const g2 = newGroupId();
const a2 = await placeLeg(g2, trigA, '腿A');
const b2 = await placeLeg(g2, trigB, '腿B');
if (!a2 || !b2) {
  console.error('  两腿没都挂上，无法继续');
  process.exit(1);
}
cleanup.push(a2, b2);
await sync();
// Manually cancel leg A on the exchange side to fabricate "one leg gone".
// **Directly via the adapter**: an in-product cancel ungroups on the spot
// (audit H1), so the group would never reach the reaper and we wouldn't be
// testing the grace period
check('（构造）交易所侧凭空撤掉腿A（绕开本地记账）', await rawCancel(a2));
// **No** backdate: the whole group is still within the 60s grace period
const canceled2 = await reap();
check('宽限期内收割不动手', canceled2 === 0, `canceled=${canceled2}`);
const live2 = await liveIds();
check('腿B 仍挂着', live2.has(b2), `B=${live2.has(b2)}`);
check(
  '组标记未被清（宽限期过后还要再看）',
  (await ledgerOf(b2))?.ocoGroupId === g2,
);

// ══════════ Scenario 3: real window — one leg triggered and gone, position
// closed → cancel the sibling ══════════
// "Past the grace period" + "position gone" holding at the same time is the
// real trigger window (audit H1).
console.log('\n【场景 3】一腿走掉、过了宽限期、仓位已平 → 撤掉兄弟腿并收口');
await backdate(g2);
check('（构造）台账 created_at 往前拨，越过宽限期', true);
check('收割前腿B 的快照行在', !!(await snapshotOf(b2)));
const canceled3 = await reap();
check('收割撤了 1 张（兄弟腿）', canceled3 === 1, `canceled=${canceled3}`);
const live3 = await liveIds();
check(
  '腿B 已不在交易所在途列表（修复前：止盈成交后它原样挂着，日后砍掉新仓）',
  !live3.has(b2),
  `B still live=${live3.has(b2)}`,
);
check('腿B 的快照行已删（条件单页签不该再显示它）', !(await snapshotOf(b2)));
check(
  '整组的 oco_group_id 已清空（已了结，不再每轮重扫）',
  (await ledgerOf(a2))?.ocoGroupId === null &&
    (await ledgerOf(b2))?.ocoGroupId === null,
  `A=${(await ledgerOf(a2))?.ocoGroupId} B=${(await ledgerOf(b2))?.ocoGroupId}`,
);
check(
  '幂等台账行本身还在（删了同 key 重放会再挂一张单）',
  !!(await ledgerOf(a2)) && !!(await ledgerOf(b2)),
);
check(
  '台账 status 未被收割改写（placed 的语义是"交易所受理过"，撤掉之后依然成立）',
  (await ledgerOf(b2))?.status === 'placed',
  `status=${(await ledgerOf(b2))?.status}`,
);

// ══════════ Scenario 3B: one leg gone but **position still there** → sibling
// must stay ══════════
// The positive guardrail of audit H1. "A leg disappears from the in-flight
// list" has two causes with opposite consequences: triggered and gone means
// cancel the sibling; cancelled by someone means it must stay. If the
// position is still intact, that reduceOnly whole-lot close order can't have
// triggered — cancelling the sibling here = the user cancelled the TP, the
// SL got cancelled along with it, the position is left unprotected, with
// nothing but an audit log line left. If this one is red, never ship.
console.log('\n【场景 3B】一腿走掉但仓位仍在 → 只解组，兄弟腿必须留着');
const g3b = newGroupId();
const a3b = await placeLeg(g3b, trigA, '腿A');
const b3b = await placeLeg(g3b, trigB, '腿B');
if (!a3b || !b3b) {
  console.error('  两腿没都挂上，无法继续');
  process.exit(1);
}
cleanup.push(a3b, b3b);
await sync();
check(
  '（构造）交易所侧凭空撤掉腿A（模拟用户在 App 里撤）',
  await rawCancel(a3b),
);
await backdate(g3b);
check('（构造）越过宽限期', true);
// The only difference from scenario 3 is this position evidence
const canceled3b = await reap(openPositionEvidence);
check(
  '收割没撤兄弟腿（仓位还在 = 那条腿不是触发走的）',
  canceled3b === 0,
  `canceled=${canceled3b}`,
);
const live3b = await liveIds();
check(
  '腿B 仍挂在交易所（修复前：这里会被静默撤掉，仓位裸奔）',
  live3b.has(b3b),
  `B still live=${live3b.has(b3b)}`,
);
check('腿B 的快照行还在（面板照常显示它）', !!(await snapshotOf(b3b)));
check(
  '组标记已清（就地解组：剩下那条腿降级成普通计划委托，不再被每轮重扫）',
  (await ledgerOf(a3b))?.ocoGroupId === null &&
    (await ledgerOf(b3b))?.ocoGroupId === null,
);
// After ungrouping, no collateral cancel even once the position is gone — the
// group no longer exists
const canceled3bAgain = await reap();
check(
  '解组后再收割一轮仍然不动手',
  canceled3bAgain === 0,
  `canceled=${canceled3bAgain}`,
);

// ══════════ Scenario 3C: in-product cancel of one leg → ungroup on the spot;
// the ack must say the sibling is still there ══════════
console.log('\n【场景 3C】产品内撤掉一腿 → 就地解组 + 回执带 ocoSiblingsKept');
const g3c = newGroupId();
const a3c = await placeLeg(g3c, trigA, '腿A');
const b3c = await placeLeg(g3c, trigB, '腿B');
if (!a3c || !b3c) {
  console.error('  两腿没都挂上，无法继续');
  process.exit(1);
}
cleanup.push(a3c, b3c);
await sync();
const c3c = await cancelPerpPlanOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  planOrderId: a3c,
});
check('产品内撤掉腿A', c3c.ok, c3c.ok ? '' : `${c3c.status} ${c3c.error}`);
check(
  '回执带 ocoSiblingsKept=1（界面据此提示"止损仍在"，否则用户只能自己去列表里数）',
  c3c.ok && c3c.ocoSiblingsKept === 1,
  `ocoSiblingsKept=${c3c.ok ? c3c.ocoSiblingsKept : '(失败)'}`,
);
check(
  '整组标记当场清空（不清的话下一轮收割正是按"一腿不在途"去撤兄弟腿）',
  (await ledgerOf(a3c))?.ocoGroupId === null &&
    (await ledgerOf(b3c))?.ocoGroupId === null,
);
await backdate(g3c);
const canceled3c = await reap();
check(
  '越过宽限期再收割，兄弟腿依然没被撤',
  canceled3c === 0,
  `canceled=${canceled3c}`,
);
check('腿B 仍挂在交易所', (await liveIds()).has(b3c));

// ══════════ Scenario 4: both legs gone → only clear markers, cancel nothing
// ══════════
console.log('\n【场景 4】两腿都已走掉 → 只清组标记，不撤任何单');
const g4 = newGroupId();
const a4 = await placeLeg(g4, trigA, '腿A');
const b4 = await placeLeg(g4, trigB, '腿B');
if (!a4 || !b4) {
  console.error('  两腿没都挂上，无法继续');
  process.exit(1);
}
cleanup.push(a4, b4);
await sync();
for (const [id, label] of [
  [a4, '腿A'],
  [b4, '腿B'],
] as const) {
  check(`（构造）交易所侧凭空撤掉${label}`, await rawCancel(id));
}
await backdate(g4);
const canceled4 = await reap();
check(
  '收割没撤任何单（本就一张不剩）',
  canceled4 === 0,
  `canceled=${canceled4}`,
);
check(
  '组标记已清（否则每轮同步都白扫一遍这一组）',
  (await ledgerOf(a4))?.ocoGroupId === null &&
    (await ledgerOf(b4))?.ocoGroupId === null,
);

// ══════════ Scenario 5: a leg in the group hasn't settled → leave the whole
// group alone ══════════
// pending / ack_unknown rows in the ledger aren't even sure whether they were
// placed; judging them "not in flight" then treats an unknown as "it's gone"
// and would cancel a sibling leg that's resting just fine.
console.log('\n【场景 5】组里有腿停在 ack_unknown → 整组不动');
const g5 = newGroupId();
const a5 = await placeLeg(g5, trigA, '腿A');
const b5 = await placeLeg(g5, trigB, '腿B');
if (!a5 || !b5) {
  console.error('  两腿没都挂上，无法继续');
  process.exit(1);
}
cleanup.push(a5, b5);
await sync();
await backdate(g5);
// Cancel leg A on the exchange side (fabricating "one leg gone") while
// forcing leg A's ledger row down to ack_unknown
check('（构造）交易所侧凭空撤掉腿A', await rawCancel(a5));
await db
  .update(perpPlanOrderRequests)
  .set({ status: 'ack_unknown' })
  .where(eq(perpPlanOrderRequests.planOrderId, a5));
check('（构造）腿A 台账按成 ack_unknown', true);
const canceled5 = await reap();
check(
  '有腿没落定时整组不动（未知 ≠ 走掉了）',
  canceled5 === 0,
  `canceled=${canceled5}`,
);
const live5 = await liveIds();
check('腿B 仍挂着', live5.has(b5), `B=${live5.has(b5)}`);
check('组标记未被清', (await ledgerOf(b5))?.ocoGroupId === g5);

// ══════════ Scenario 6: run the same window through the **production
// entry** (syncPerpActivity) ══════════
// The first five scenarios call reapSpentOcoGroups directly, proving the
// reaper itself is right. But reaping really runs in every perp sync round,
// which also carries a **key** precondition: `planOrders.ok` (the plan order
// list read succeeded). When the read fails the "full in-flight set" is
// empty, and judging by it would cancel every protection leg the user still
// has resting in one go — this if is the single most dangerous line in the
// whole fix. A direct call can't test it: the input is read fresh by the
// script itself. This scenario goes through syncPerpActivity instead, proving
// ① reaping really is wired into sync, ② that if doesn't block the normal
// path along with it.
console.log('\n【场景 6】走生产入口 syncPerpActivity 跑通同一条窗口');
const g6 = newGroupId();
const a6 = await placeLeg(g6, trigA, '腿A');
const b6 = await placeLeg(g6, trigB, '腿B');
if (!a6 || !b6) {
  console.error('  两腿没都挂上，无法继续');
  process.exit(1);
}
cleanup.push(a6, b6);
await sync();
check('（构造）交易所侧凭空撤掉腿A（绕开本地记账）', await rawCancel(a6));
await backdate(g6);
check('（构造）越过宽限期', true);
check('同步前腿B 还挂着', (await liveIds()).has(b6));
// This round does **not** call the reaper directly; it's all left to the
// production entry
await sync();
const live6 = await liveIds();
check(
  '生产入口跑完，兄弟腿已被撤（证明收割真的接在同步里）',
  !live6.has(b6),
  `B still live=${live6.has(b6)}`,
);
check(
  '组标记已清',
  (await ledgerOf(a6))?.ocoGroupId === null &&
    (await ledgerOf(b6))?.ocoGroupId === null,
);
check('腿B 快照行已删', !(await snapshotOf(b6)));

// ══════════ Cleanup: cancel anything still resting ══════════
console.log('\n【收尾】清理残留在途计划委托');
const stillLive = await liveIds();
for (const id of cleanup) {
  if (!stillLive.has(id)) continue;
  const r = await cancelPerpPlanOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    planOrderId: id,
  });
  console.log(`  撤 ${id}: ${r.ok ? 'ok' : `${r.status} ${r.error}`}`);
}
// Clear the group markers this smoke run created, so the next reaping round
// doesn't scan them
await db
  .update(perpPlanOrderRequests)
  .set({ ocoGroupId: null })
  .where(
    and(
      eq(perpPlanOrderRequests.exchangeAccountId, account.id),
      inArray(perpPlanOrderRequests.planOrderId, cleanup),
    ),
  );
await sync();
const leftovers = await liveIds();
check(
  '收尾后本次挂出的单一张不剩',
  cleanup.every((id) => !leftovers.has(id)),
  `残留 ${cleanup.filter((id) => leftovers.has(id)).join(',') || '无'}`,
);

console.log(
  failed === 0
    ? `\nOCO 收割冒烟通过 ✓（${pass}/${pass + failed}）`
    : `\nOCO 收割冒烟失败 ✗（${failed} 项，${pass}/${pass + failed}）`,
);
process.exit(failed === 0 ? 0 : 1);
