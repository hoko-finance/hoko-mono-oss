/**
 * Smoke test: perp "positionless protection leg reaping" — **when the
 * position is gone, leftover reduceOnly protection orders must be
 * cancelled**; run on **real demo trading** (Bitget by default; the OKX dev
 * account is in spot mode acctLv=1 and can't trade perps).
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-positionless-reap.ts \
 *         [exchange] --account=<uuid>
 *
 * Only ever places **trigger orders far from market** (break-below triggers
 * at 60% / 55% of the current price) that can't trigger; every step cancels
 * what it placed when done. Prints no key material.
 *
 * ## What gap this reaping fills (customer complaint 2026-09-15)
 * "The position got stopped out, but the TP I added later is still resting on
 * the exchange." The cause: OCO reaping scans by `oco_group_id`, and **a group
 * is only created when one attach places both legs at once**. Place an
 * SL-only template first, add a TP later, and the two are each single-leg,
 * neither joins a group, so nothing can reap them. `reduceOnly` only
 * guarantees no reversal into a new position; it can't stop a leftover leg
 * from closing a **later, same-direction position** the user opens.
 *
 * ## Why the window must be built by hand (this is the script's reason to
 * exist)
 * Reaping needs three conditions at once: the leg is still in flight, that
 * side has no position, and "no position" has been **observed continuously
 * for 90 seconds**. Run the normal flow and the leg is still in its 60s grace
 * period right after placement, with the observation clock barely started —
 * reaping never acts once, and the script goes all green while actually
 * testing a no-op. Hence: **manually move the ledger row's created_at back**
 * past the grace period, and **really wait out the confirmation period** (a
 * single ~95s wait mid-script, the only one in the whole script, shared by
 * the three scenarios spanning it). Same technique as backdate in
 * smoke-oco-reap.
 *
 * ## What most needs pinning is the "no stray cancels" side
 * This is code that **cancels users' real resting orders**; the worst failure
 * isn't missing a cancel but cancelling an SL still protecting a real
 * position — leaving the user unprotected on the spot. So scenario 1
 * (position still there → touch nothing), scenario 2 (empty in-flight set →
 * no-op, not cancel-all), scenario 3 (first round only observes), scenario 4
 * (opening orders never become candidates) and scenario 6 (real window →
 * cancel) are equally important; any one red blocks release.
 *
 * Scenario 7 pins the clock itself: if the position reappears midway, the
 * clock must reset, not sum "no position 89s → position → no position 1s"
 * into 90 seconds.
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
  positionlessProtectionCandidates,
  reapPositionlessProtectionLegs,
} from '../src/lib/perp-plan';

const {
  exchangeAccounts,
  notifications,
  perpPlanOrderRequests,
  perpPlanOrders,
} = schema;

/**
 * The first positional argument not starting with `--` is the exchange name;
 * defaults to bitget
 */
const EXCHANGE = (process.argv.slice(2).find((a) => !a.startsWith('--')) ??
  'bitget') as 'bitget' | 'okx';
/**
 * BTC by default, but **changeable** (`--symbol=ETH-USDT-PERP`).
 *
 * This script's premise is "no existing position on the contract", and the
 * shared demo account has long carried a BTC position left by someone else
 * — hardcoding BTC means "this one can never run on this account", and that
 * position isn't for this script to touch (memory
 * `scoped-sweeps-not-blanket`). Switching contracts makes it runnable.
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
  `=== ${EXCHANGE} 模拟盘 无仓保护腿收割冒烟 account=${account.id} user=${userId} ===\n`,
);

const resolved = await resolveOptionAccount(userId, EXCHANGE, account.id);
if ('ok' in resolved) {
  console.error(`凭证解析失败：${JSON.stringify(resolved)}`);
  process.exit(1);
}
const { credentials } = resolved;

const { getAdapter } = await import('@hoko/exchange-adapters');
const withClient = async <T>(
  fn: (c: import('@hoko/exchange-adapters').PrivateTradingClient) => Promise<T>,
): Promise<T> => {
  const client = getAdapter(EXCHANGE).createPrivateClient(credentials, {
    simulated: true,
  });
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
};

/**
 * Pre-flight check: the contract **must have no position**. With a position
 * the whole script's premise fails (the reaping criterion is exactly "no
 * position on that side"), and continuing would only yield a string of
 * baffling reds.
 */
const heldNow = await withClient((c) => c.getPositions('perp'));
const heldHere = heldNow.filter(
  (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
);
if (heldHere.length) {
  console.error(
    `账户在 ${SYMBOL} 上还有仓位（${heldHere
      .map((p) => `${p.side} ${p.quantity}`)
      .join(' / ')}），本脚本的前提是「该合约无仓」，先平掉再跑`,
  );
  process.exit(1);
}

/**
 * Pre-flight check two: the account **must not already have** positionless
 * reduceOnly plan orders.
 *
 * Scenario 8 goes through the production entry, where reaping runs **per
 * account** — if the account still has other orphan legs (left uncleaned by
 * a previous smoke run, or placed by the user), that round cancels them too,
 * while the script's assertions only watch its own legs. Better to stop here
 * and have someone look first.
 */
const preExisting = await positionlessProtectionCandidates(
  account.id,
  await withClient(async (c) => {
    const list = await c.getOpenConditionalOrders('perp');
    return new Set(
      list
        .map((o) => o.conditionalOrderId)
        .filter((v): v is string => Boolean(v)),
    );
  }),
);
if (preExisting.length) {
  console.error(
    `账户上已有 ${preExisting.length} 条无仓的 reduceOnly 计划委托` +
      `（${preExisting.map((c) => `${c.symbol}/${c.planOrderId}`).join(', ')}）。` +
      '场景 8 的生产入口会把它们一并收割，先在面板上处理掉再跑本脚本。',
  );
  process.exit(1);
}

// —— Order params: break-below triggers at 60% / 55% of the current price +
// reduceOnly (close-long direction), can't trigger ——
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
  `合约 ${SYMBOL} mark=${mark} tick=${meta.tickSize} → 每腿 sell ${qty} @触发 ${trigA}/${trigB}\n`,
);

// ---------- Utilities ----------

let seq = 0;
/**
 * Place one plan order. `reduceOnly` is this script's protagonist: only a
 * reduce-only order with nothing to reduce is an orphan; an opening order
 * with no position is the normal state (scenario 4 pins exactly this
 * boundary).
 */
async function placeLeg(
  triggerPrice: string,
  label: string,
  opts: { reduceOnly?: boolean } = {},
): Promise<string | undefined> {
  const r = await placePerpPlanOrder(
    userId,
    {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side: 'sell',
      quantity: qty,
      triggerPrice,
      triggerSource: 'last',
      execution: 'market',
      marginMode: 'cross',
      ...(opts.reduceOnly === false ? {} : { reduceOnly: true }),
    },
    { idempotencyKey: `smoke-positionless:${Date.now()}:${seq++}` },
  );
  if (!r.ok) {
    console.log(`  ⚠️ ${label} 挂单失败：${r.status} ${r.error}`);
    return undefined;
  }
  console.log(
    `  ${label} planOrderId=${r.result.planOrderId} reduceOnly=${r.result.reduceOnly}`,
  );
  return r.result.planOrderId;
}

const ledgerOf = (planOrderId: string) =>
  db.query.perpPlanOrderRequests.findFirst({
    where: eq(perpPlanOrderRequests.planOrderId, planOrderId),
  });

const snapshotOf = (planOrderId: string) =>
  db.query.perpPlanOrders.findFirst({
    where: and(
      eq(perpPlanOrders.exchangeAccountId, account.id),
      eq(perpPlanOrders.planOrderId, planOrderId),
    ),
  });

/**
 * The cancel notification (the persisted row is the sole criterion for "was
 * this sent").
 *
 * The dedupe key **includes the account** (since #429, see
 * notifyProtectionLegReaped): exchange order ids are unique only within
 * "exchange × account". This used to be stuck on the old key without the
 * account; the notifications were clearly persisted, yet each exchange
 * reported 2 reds (2026-09-26 release smoke test).
 */
const noticeOf = (planOrderId: string) =>
  db.query.notifications.findFirst({
    where: and(
      eq(notifications.userId, userId),
      eq(notifications.dedupeKey, `tpsl:reaped:${account.id}:${planOrderId}`),
    ),
  });

/**
 * (Construction) Move the ledger row's created_at back past the 60-second
 * grace period. Without this every reaping round is blocked by the grace
 * period; the script goes all green without ever really running.
 */
async function backdate(planOrderId: string): Promise<void> {
  await db
    .update(perpPlanOrderRequests)
    .set({ createdAt: sql`now() - interval '10 minutes'` })
    .where(eq(perpPlanOrderRequests.planOrderId, planOrderId));
}

/**
 * The full set of plan order ids currently in flight on the exchange (the
 * reaper's input basis)
 */
const liveIds = async (): Promise<Set<string>> =>
  withClient(async (c) => {
    const list = await c.getOpenConditionalOrders('perp');
    return new Set(
      list
        .map((o) => o.conditionalOrderId)
        .filter((v): v is string => Boolean(v)),
    );
  });

/**
 * Run one reaping round.
 *
 * `positionQty` defaults to an empty Map = no position on the contract (the
 * pre-flight check confirmed this is true); pass it explicitly to construct
 * "position still there".
 *
 * `scope` is a **construction technique**, not product behavior: reaping runs
 * per account, while this script keeps several legs in different
 * observation stages at once (the mid-script wait is shared by three
 * scenarios). Without narrowing, scenario 6's round would also cancel the
 * legs of scenarios 7 and 8, and those two could never be tested. Narrowing
 * uses exactly the production caller's own input (this round's full
 * in-flight set), changing no criterion. Scenario 2 passes an empty set and
 * scenario 8 takes the real full set via the production entry — those two
 * are this input's true form.
 */
async function reap(
  positionQty: ReadonlyMap<string, number> = new Map(),
  scope?: ReadonlySet<string>,
): Promise<number> {
  return reapPositionlessProtectionLegs({
    account: {
      id: account.id,
      userId: account.userId,
      exchange: account.exchange,
      simulated: account.simulated,
    },
    credentials,
    livePlanOrderIds: scope ?? (await liveIds()),
    positionQty,
  });
}

/**
 * This script's legs are sell + reduceOnly (close long), so the position
 * evidence lands on the long side
 */
const openPositionEvidence = new Map([[`${SYMBOL}:long`, Number(qty)]]);

const sync = async (): Promise<void> => {
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });
};

const cleanup: string[] = [];

// ══════════ Scenario 1: position still there → touch nothing ══════════
// The guardrail for reaping's most dangerous failure direction: this code
// really cancels users' resting orders, and what it cancels might be exactly
// an SL still protecting a real position.
console.log('【场景 1】该侧仓位还在 → 一张都不许撤');
const l1 = await placeLeg(trigA, '腿1');
if (!l1) {
  console.error('  腿没挂上，无法继续');
  process.exit(1);
}
cleanup.push(l1);
await backdate(l1);
check('（构造）台账 created_at 往前拨 10 分钟，越过 60s 宽限期', true);
const scope1 = new Set([l1]);
check(
  '带仓位证据跑一轮：没撤任何单',
  (await reap(openPositionEvidence, scope1)) === 0,
);
check(
  '再跑一轮仍然不动（计时被仓位清零，永远攒不满确认时长）',
  (await reap(openPositionEvidence, scope1)) === 0,
);
check('腿1 在交易所侧还挂着', (await liveIds()).has(l1), `live=${l1}`);

// ══════════ Scenario 2: empty in-flight set → no-op, not cancel-all
// ══════════
// When reading the plan order list fails, that full set is empty. Unlike
// orphan reaping, "in flight" here is a **necessary condition**, so an empty
// set means nothing is picked up, rather than every protection leg being
// cancelled.
console.log('\n【场景 2】在途全集为空（读失败的形态）→ 空转，不是全撤');
check('空全集跑一轮：没撤任何单', (await reap(new Map(), new Set())) === 0);
check(
  '空全集那一轮连候选都取不到（「在途」在这里是必要条件，不是排除条件）',
  (await positionlessProtectionCandidates(account.id, new Set())).length === 0,
);
check('腿1 仍挂着', (await liveIds()).has(l1));
// Scenario 1/2's legs end here — later the production-entry sync runs, which
// would count this leg as a candidate by the account's real snapshot (no
// position); left in place it would bleed into other scenarios
const c1 = await cancelPerpPlanOrder(userId, {
  exchange: EXCHANGE,
  symbol: SYMBOL,
  planOrderId: l1,
});
check('收尾撤掉腿1', c1.ok, c1.ok ? '' : `${c1.status} ${c1.error}`);

// ══════════ Scenario 3: no position, but first round → only record, don't
// act ══════════
// This guards against getPositions' transient empty list: cancelling on one
// empty read would cancel a real position's SL. At least two independent
// position reads must say none before that "none" is accepted.
console.log('\n【场景 3】无仓但第一次看见 → 只记账，不动手');
const l6 = await placeLeg(trigA, '腿6（将在场景 6 被收割）');
const l7 = await placeLeg(trigB, '腿7（场景 7：计时会被仓位打断）');
const l8 = await placeLeg(trigA, '腿8（场景 8：走生产入口）');
if (!l6 || !l7 || !l8) {
  console.error('  腿没挂全，无法继续');
  process.exit(1);
}
cleanup.push(l6, l7, l8);
for (const id of [l6, l7, l8]) await backdate(id);
check('（构造）三条腿的 created_at 都往前拨，越过宽限期', true);
const scope678 = new Set([l6, l7, l8]);
check(
  '第一轮收割（无仓）：一张都没撤',
  (await reap(new Map(), scope678)) === 0,
);
check(
  '三条腿都还挂着',
  await (async () => {
    const live = await liveIds();
    return [l6, l7, l8].every((id) => live.has(id));
  })(),
);

// ══════════ Scenario 4: opening order (not reduceOnly) without position →
// never a candidate ══════════
// "No position" is the **normal state** for an opening order; it must never be
// touched. Leave reduceOnly out of the criterion and every entry order the
// user has waiting to trigger gets cancelled in one go.
console.log('\n【场景 4】开仓单（非 reduceOnly）无仓 → 永远不进候选');
const l4 = await placeLeg(trigB, '腿4（开仓单）', { reduceOnly: false });
if (!l4) {
  console.error('  开仓单没挂上，无法继续');
  process.exit(1);
}
cleanup.push(l4);
await backdate(l4);
const cands4 = await positionlessProtectionCandidates(
  account.id,
  await liveIds(),
);
check(
  '候选取法里没有它（判据写漏一个 reduceOnly，用户所有在等触发的入场单会被一次撤光）',
  !cands4.map((c) => c.planOrderId).includes(l4),
  `候选=${cands4.map((c) => c.planOrderId).join(',') || '无'}`,
);

// ══════════ Wait: accumulate "continuously no position" up to the
// confirmation period (the only wait in the script) ══════════
const WAIT_MS = 95_000;
console.log(
  `\n【等待】${WAIT_MS / 1000}s —— 收割要求「无仓」连续观察满 90s 才动手，` +
    '这段等待是场景 6/7/8 共用的（不等就永远测的是场景 3 那一档）',
);
await new Promise((r) => setTimeout(r, WAIT_MS));

// ══════════ Scenario 6: no position continuously for the confirmation period
// → cancel + delete snapshot + notify ══════════
console.log('\n【场景 6】连续无仓满确认时长 → 撤掉遗留的保护腿');
check('收割前腿6 的快照行在', !!(await snapshotOf(l6)));
// Narrowed to leg 6 and opening-order leg 4: legs 7/8 are kept for the next
// two scenarios (see the scope comment on reap); putting leg 4 into the
// in-flight set too is precisely to prove, **in the same round**, that it
// isn't touched
const canceled6 = await reap(new Map(), new Set([l6, l4]));
check('收割正好撤了 1 张', canceled6 === 1, `canceled=${canceled6}`);
const live6 = await liveIds();
check(
  '腿6 已不在交易所在途列表（修复前：止损打掉仓位后它原样挂着，日后砍掉新仓）',
  !live6.has(l6),
  `still live=${live6.has(l6)}`,
);
check('腿6 的快照行已删（条件单页签不该再显示它）', !(await snapshotOf(l6)));
const notice6 = await noticeOf(l6);
check(
  '撤单通知已落库（系统替用户撤掉一张他以为还挂着的单，不能不吭声）',
  !!notice6,
  notice6 ? `「${notice6.title}」` : '没找到',
);
if (notice6?.body)
  console.log(`     正文：${notice6.body.replace(/\n/g, ' / ')}`);
check(
  '幂等台账行还在、status 未被收割改写（placed 的语义是"交易所受理过"）',
  (await ledgerOf(l6))?.status === 'placed',
  `status=${(await ledgerOf(l6))?.status}`,
);
check(
  '开仓单腿4 毫发无伤（同一轮收割里，它一次都不该被碰）',
  live6.has(l4),
  `live=${live6.has(l4)}`,
);

// ══════════ Scenario 7: position reappears midway → clock resets ══════════
// "No position 89s → position → no position 1s" is not "no position for 90s
// continuously". Summing them would cancel a just-attached protection leg on
// the spot when the user closes and reopens a same-direction position.
console.log('\n【场景 7】计时中途仓位又出现 → 清零重来，不许撤');
check('腿7 此刻已攒满确认时长（与腿6 同一轮开始观察）', true);
const scope7 = new Set([l7]);
check(
  '这一轮带仓位证据：不撤，且计时清零',
  (await reap(openPositionEvidence, scope7)) === 0,
);
check(
  '紧接着再跑一轮无仓：仍不撤（计时从刚才那一刻重新起算）',
  (await reap(new Map(), scope7)) === 0,
);
check('腿7 仍挂在交易所', (await liveIds()).has(l7), `live=${l7}`);
check('腿7 没有产生撤单通知', !(await noticeOf(l7)));

// ══════════ Scenario 8: run the same window through the **production
// entry** (syncPerpActivity) ══════════
// The earlier scenarios call the reaper directly, proving the reaper itself
// is right. But reaping really runs in every perp sync round, which carries
// a **key** precondition: `planOrders.ok` (the plan order list read
// succeeded). When the read fails the in-flight set is empty — scenario 2
// proved that's a no-op; this proves the converse: the normal path isn't
// blocked along with it by that if, and it uses the account's **real**
// position snapshot.
console.log('\n【场景 8】走生产入口 syncPerpActivity 跑通同一条窗口');
check('同步前腿8 还挂着', (await liveIds()).has(l8));
await sync();
const live8 = await liveIds();
check(
  '生产入口跑完，腿8 已被撤（证明收割真的接在同步里）',
  !live8.has(l8),
  `still live=${live8.has(l8)}`,
);
check('腿8 的撤单通知也落了库', !!(await noticeOf(l8)));
check(
  '同一轮里腿7 没被撤（它的计时刚在场景 7 被仓位清零，重新起算还不满）',
  live8.has(l7),
  `live=${live8.has(l7)}`,
);
check(
  '开仓单腿4 依然毫发无伤（生产入口同样不许碰它）',
  live8.has(l4),
  `live=${live8.has(l4)}`,
);

// ══════════ Cleanup: cancel anything still resting, clear notifications
// created this run ══════════
console.log('\n【收尾】清理残留在途计划委托与本次冒烟产生的通知');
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
// Notifications fabricated by the smoke test shouldn't stay in the user's
// in-app list
await db.delete(notifications).where(
  and(
    eq(notifications.userId, userId),
    inArray(
      notifications.dedupeKey,
      cleanup.map((id) => `tpsl:reaped:${id}`),
    ),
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
    ? `\n无仓保护腿收割冒烟通过 ✓（${pass}/${pass + failed}）`
    : `\n无仓保护腿收割冒烟失败 ✗（${failed} 项，${pass}/${pass + failed}）`,
);
process.exit(failed === 0 ? 0 : 1);
