/**
 * Smoke test: **amending a platform-monitored leg's execution mode** (market
 * ↔ limit + offset), run on real demo trading.
 *
 * ## What part it verifies
 * Both amend entry points on the panel ("修改" (Edit) in the "止盈止损"
 * (TP/SL) tab, and the per-row "修改" (Edit) under a position's "已挂保护"
 * (Placed protection)) end up in the same function `amendConditionalOrder` —
 * the implementation of
 * `PATCH /positions/trigger-orders/{conditionalOrderId}`. The frontend half
 * is rendering and payload shape, pinnable by unit tests; **what nobody had
 * verified is this half**: what the DB actually becomes once the patch lands
 * on the spec.
 *
 * Phase 2's assertions (market ↔ limit + offset on a staged fixed leg,
 * no_changes, revision_conflict, source switch) ran on legs placed through
 * the per-lot attach and were removed with it in #1489; phase 2 now only
 * opens the position phase 3 works on.
 *
 * ## Phase 3: absolute offset track (`limitOffsetAbs`)
 * The offset of standalone trailing orders (Trail Stop Limit) is an
 * **absolute price spread in quote currency**, not a percentage; the frontend
 * used to lock that cell entirely (the form cell is labelled %, so stuffing
 * 300 USDT in would display as 300%, and since the patch replaces rather than
 * merges, submitting as is would quietly wipe the offset to "no offset").
 * After unlocking, this section is its acceptance test: amend the offset,
 * don't send when unchanged, out-of-range rejected, abs dropped entirely
 * after switching to market, other legs in the group untouched. The leg is
 * placed by `placePerpTrailOrder` — the only entry point in the product that
 * writes the abs track.
 *
 * ## Safety boundaries (same as smoke-perp-staged-trailing)
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - **The contract must have no position at startup**: cleanup closes the
 *   contract's whole position, and this gate guarantees it only closes the
 *   part the script itself opened (memory `scoped-sweeps-not-blanket`);
 * - Phase 3's trailing leg activates far away (+10%), so it can't trigger
 *   even if an external engine is running;
 * - Phase 1 opens no position (pure schema checks); phase 2 requires an
 *   explicit `--fill`;
 * - Cleanup: every conditional order created this run is finalized + the
 *   position is closed, with a fallback in finally;
 * - Prints no key material.
 *
 * Usage (`--account` required, memory `smoke-account-must-be-named`):
 *   bun --env-file=../../.env run scripts/smoke-platform-leg-exec-amend.ts \
 *     okx --account=<uuid> --fill
 *
 * Bitget uses `--symbol=ETH-USDT-PERP` (BTC has the user's existing position;
 * the startup gate would refuse to run).
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  type ConditionalState,
  conditionalAmendRequest,
} from '@hoko/schemas';
import { and, eq, inArray, or } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { decimalString } from '../src/lib/decimal';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { placePerpTrailOrder } from '../src/lib/perp-trail-order';
import { amendConditionalOrder } from '../src/lib/tpsl-amend';

const { conditionalOrders, exchangeAccounts } = schema;

const EXCHANGE = (process.argv[2] ?? 'okx') as 'okx' | 'bitget';
const SYMBOL =
  process.argv.find((a) => a.startsWith('--symbol='))?.split('=')[1] ??
  'BTC-USDT-PERP';
const FILL = process.argv.includes('--fill');
/**
 * `--keep`: **skip cleanup** after the run, leaving the position and that
 * group of legs on the account, and print the reclaim command — for the
 * browser pass (proving the payload the frontend really sends is accepted by
 * the real server, not just verified up to a mock). `--reap=<ref>[,<ref>]`
 * is that reclaim command: it finalizes only the named legs and closes only
 * this contract's position, the same scope as normal cleanup (memory
 * `scoped-sweeps-not-blanket`).
 *
 * **A ref can be a group id or a leg id**: phase 2's legs have a groupId,
 * while phase 3's standalone trailing order **always has groupId null** (it
 * belongs to no group, measured); reclaiming by group only would leave an
 * abs-track leg on the account. The command printed by --keep includes both;
 * copy it as is.
 *
 * Doesn't sweep "all in-flight orders on this account and contract": that
 * would wrongly cancel other sessions' and the user's own orders.
 */
const KEEP = process.argv.includes('--keep');
const REAP_GROUP = process.argv
  .find((a) => a.startsWith('--reap='))
  ?.slice('--reap='.length);
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
/**
 * Required, and a **hard exit** rather than a hint (memory
 * `smoke-account-must-be-named`, same as sibling scripts): the same exchange
 * may have several demo trading account rows bound; without it `findFirst`
 * picks whichever, and phase 2 **really opens a position** — on someone
 * else's account.
 */
if (!ACCOUNT_ID) {
  console.error(
    '必须用 --account=<exchange_accounts.id> 指认账户行（不指认会落到随便哪条模拟盘账户上，而阶段 2 会真开仓）',
  );
  process.exit(1);
}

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

const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
    ...(ACCOUNT_ID ? [eq(exchangeAccounts.id, ACCOUNT_ID)] : []),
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
  `=== ${EXCHANGE} 模拟盘 ${SYMBOL} account=${account.id} fill=${FILL} ===\n`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
if (!(mark > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
console.log(
  `tick=${meta.tickSize} lot=${meta.lotSize} min=${meta.minTradeSize} 标记价=${mark}\n`,
);

const createdConditionals = new Set<string>();
/**
 * Reclaim refs printed for the UI pass with `--keep`: the group if there's a
 * groupId, otherwise the leg id (standalone trailing orders are the latter).
 */
const keptRefs = new Set<string>();

/**
 * Align to tick **and convert to a clean decimal string**.
 *
 * Can't be written as `String(Math.round(v / tick) * tick)`: with tick=0.01
 * that prints `4.8100000000000005` / `2646.7200000000003` — binary noise
 * going straight into the string sent to the server (same as the old lesson
 * of `69797.729999999996` in this repo).
 *
 * Assertions compare the values the script itself sent, so there's no
 * misjudgment, but two things can't stay: the "same number, different
 * string" case would print unreadable stuff like `9.6200000000000010`; and
 * sending 16 significant digits into the real schema is luck, not design.
 *
 * `decimalString`'s default of 8 digits is enough — the noise sits at the
 * 15th–16th significant digit, and ticks on this path are no smaller than
 * 1e-8, so the aligned true value is within 8 digits anyway (it also strips
 * trailing zeros, with guards for scientific notation and underflow).
 */
const snapPx = (v: number): string =>
  decimalString(Math.round(v / meta.tickSize) * meta.tickSize);

const specOf = (r: { spec: unknown }) => r.spec as ConditionalSpec;
const stateOf = (r: { state: unknown }) =>
  (r.state ?? {}) as ConditionalState & { manualOverrideFields?: string[] };
const legRow = async (id: string) => {
  const row = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
  if (!row) throw new Error(`腿 ${id} 不见了`);
  return row;
};

// =====================================================================
// Phase 1: input layer (no position opened, no side effects)
// =====================================================================
console.log('--- 阶段 1：PATCH 入参层 ---');
{
  const ok = conditionalAmendRequest.safeParse({
    expectedRevision: 1,
    execution: { type: 'limit', limitOffsetPct: '3' },
  });
  check('限价 + 让价 3% 收得下', ok.success);

  const over = conditionalAmendRequest.safeParse({
    expectedRevision: 1,
    execution: { type: 'limit', limitOffsetPct: '150' },
  });
  check(
    '让价 150% 被拒（让满 100% 委托价归零 → 触发即 failed）',
    !over.success,
  );

  const both = conditionalAmendRequest.safeParse({
    expectedRevision: 1,
    execution: { type: 'limit', limitOffsetPct: '3', limitOffsetAbs: '30' },
  });
  check('百分比轨与绝对轨互斥（两个都送必拒）', !both.success);

  const exec = (e: Record<string, unknown>) =>
    conditionalAmendRequest.safeParse({ expectedRevision: 1, execution: e })
      .success;
  check(
    '限价 + 绝对让价 300（计价币）收得下',
    exec({ type: 'limit', limitOffsetAbs: '300' }),
  );
  check(
    '绝对让价必须为正（0 与负数都拒——负让价等于往难成交的一侧挂）',
    !exec({ type: 'limit', limitOffsetAbs: '0' }) &&
      !exec({ type: 'limit', limitOffsetAbs: '-30' }),
  );
  /**
   * ⚠️ **The schema accepts "market + leftover offset"**: it only checks
   * shape, not semantics. The backend replaces rather than merges, so
   * "drop the offset entirely when switching back to market" can only be
   * guaranteed by whoever builds the patch (the frontend's
   * `executionOfDraft`: `market` never carries an offset). This pins
   * "there's no second gate here" — don't count on the schema as a
   * fallback.
   */
  check(
    '市价带残留让价 schema 拦不住（故 patch 构造侧必须自己不带）',
    exec({ type: 'market', limitOffsetAbs: '30' }),
  );

  /**
   * Trigger price source: platform legs accept **last / mark / index**.
   *
   * This assertion used to pin "reject index", noting "change it once
   * engine supports index price triggers" — which is now (monitor's
   * `perpIndexPrice`). The criterion was never "the product won't allow
   * it" but "can engine evaluate it": the order-book source family still
   * can't be evaluated and is still rejected.
   *
   * An even earlier version pinned "the trigger price source has no entry
   * point", sending a nested field `trigger: {source}` that never existed
   * in the schema — so it was always success, always "no entry point",
   * verifying nothing. Same flaw as #175's `takeProfitSource`: **when
   * asserting a field isn't accepted, first confirm the field name you
   * wrote is really the one in the product**, or it's forever green.
   */
  check(
    '平台腿的触发源收 last / mark / index 三源',
    (['last', 'mark', 'index'] as const).every(
      (v) =>
        conditionalAmendRequest.safeParse({
          expectedRevision: 1,
          triggerSource: v,
        }).success,
    ),
  );
  check(
    '平台腿的触发源拒盘口源（engine 求值不了，收了就是死腿）',
    !conditionalAmendRequest.safeParse({
      expectedRevision: 1,
      triggerSource: 'bid',
    }).success,
  );
  /**
   * Switching source goes through **the top-level `triggerSource`**, not
   * nested in `trigger`. This pins "the whole trigger object isn't an amend
   * entry point": sent in, it's dropped wholesale, with no half-baked patch
   * like "only the source changed, but the trigger price got overwritten
   * back along with the old object".
   */
  const src = conditionalAmendRequest.safeParse({
    expectedRevision: 1,
    // @ts-expect-error deliberately send a field not in the schema
    trigger: { source: 'index' },
  });
  check(
    'trigger 对象整块不是改单入口（换源走顶层 triggerSource）',
    src.success && !('trigger' in (src.data as object)),
  );
}

// =====================================================================
// Phase 2: real path (open the position phase 3 works on)
// =====================================================================
async function livePosition(): Promise<{ side: string; qty: number } | null> {
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  }).catch(() => undefined);
  const rows = await db.query.perpPositions.findMany({
    where: and(
      eq(schema.perpPositions.exchangeAccountId, account?.id ?? ''),
      eq(schema.perpPositions.symbol, SYMBOL),
    ),
  });
  // Quantity is in the data snapshot (only side/marginMode are columns on the
  // table)
  const live = rows.find((r) => Math.abs(Number(r.data.quantity ?? 0)) > 0);
  return live ? { side: live.side, qty: Number(live.data.quantity) } : null;
}

async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  if (createdConditionals.size) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(
        and(
          inArray(conditionalOrders.id, [...createdConditionals]),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      );
    console.log(`  条件单终态化 ${createdConditionals.size} 条`);
  }
  const pos = await livePosition();
  if (pos) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: pos.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(
      `  平仓 ${pos.side} ${pos.qty}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  }).catch(() => undefined);
}

async function phase2(): Promise<void> {
  console.log('\n--- 阶段 2：开仓（供阶段 3 使用）---');

  const before = await livePosition();
  if (before) {
    console.error(
      `启动闸：${SYMBOL} 已有持仓（${before.side} ${before.qty}），拒跑——收尾平的是整仓，不能动存量`,
    );
    process.exit(1);
  }

  // At least 3 lots (the size phase 2's staged template needed; kept so
  // phase 3's leg has the same position under it)
  const lots = Math.max(3, Math.ceil(20 / (mark * meta.lotSize)));
  const qty = Number((lots * meta.lotSize).toFixed(8));
  console.log(
    `  开仓 ${qty}（${lots} lot，名义 ≈ ${(qty * mark).toFixed(1)} USDT）`,
  );
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: String(qty),
    marginMode: 'cross',
  });
  if (!placed.ok) {
    check('开仓', false, JSON.stringify(placed));
    return;
  }

  check('开仓成交', true, `order=${placed.result.orderId}`);

  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });

  // Removed in #1489: steps ①–⑥ (market ↔ limit + offset, no_changes,
  // revision_conflict, source switch, sibling untouched) amended a staged
  // fixed leg placed through the per-lot attach (POST /perps/positions/tpsl),
  // which is gone. Bringing them back means placing a platform-carried fixed
  // leg on this position first — through the protection set
  // (`setPerpPositionProtection`) with breakeven on, or a trailing leg, since
  // plain fixed legs land there on native plan orders.
}

// =====================================================================
// Phase 3: absolute offset track (standalone trailing order offset)
// =====================================================================
/**
 * Runs on the position phase 2 opened (same contract, no new one). The leg
 * is placed by `placePerpTrailOrder`: the only entry point in the product
 * that writes `limitOffsetAbs`.
 *
 * **The activation price is explicitly set far away** (long +10%): left empty
 * it would "activate on placement", the extreme would start tracking, and
 * any market move during these few minutes of smoke testing might really
 * trigger and close the position. With an activation price the leg stays
 * "监控中" (Monitoring) throughout, and it's also exactly the upper-bound
 * reference for the abs offset (the server's amend check, absDistanceOk,
 * uses activationPrice for trailing legs).
 */
async function phase3Abs(): Promise<void> {
  console.log('\n--- 阶段 3：绝对偏移轨（limitOffsetAbs）---');

  const pos = await livePosition();
  if (!pos) {
    check('阶段 3 需要阶段 2 的仓位还在', false, '没有持仓');
    return;
  }
  /**
   * Revisions of phase 2's legs, to prove phase 3's amends didn't splash onto
   * them
   */
  const otherIds = [...createdConditionals];
  const beforeOthers = await db.query.conditionalOrders.findMany({
    where: inArray(conditionalOrders.id, otherIds),
  });

  const activation = snapPx(mark * 1.1);
  const absOffset = snapPx(mark * 0.002);
  const placed = await placePerpTrailOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    triggerSource: 'mark',
    activationPrice: activation,
    callback: { type: 'abs', value: snapPx(mark * 0.01) },
    execution: 'limit',
    limitOffsetAbs: absOffset,
  });
  if (!placed.ok) {
    check('挂 Trail Stop Limit（abs 让价）', false, JSON.stringify(placed));
    return;
  }
  const legId = placed.result.conditionalId;
  createdConditionals.add(legId);
  const t0 = await legRow(legId);
  // A standalone trailing order **belongs to no group** (groupId always null,
  // measured): reclaiming by group only would miss it, so record the leg id
  // itself here
  keptRefs.add(t0.groupId ?? t0.id);
  const e0 = specOf(t0).execution;
  check(
    '腿落在 abs 轨上（limitOffsetAbs 有值、pct 缺省）',
    e0.type === 'limit' &&
      e0.limitOffsetAbs === absOffset &&
      e0.limitOffsetPct === undefined,
    JSON.stringify(e0),
  );
  check(
    '未激活（激活价在远处，冒烟期间不会真触发）',
    // #1487: the activation price lives only in trailing.activationPrice
    specOf(t0).trailing?.activationPrice === activation,
    `activation=${specOf(t0).trailing?.activationPrice} mark=${mark}`,
  );

  // ---- ① amend offset: still written back as limitOffsetAbs, never
  // switched to pct ----
  const next = snapPx(mark * 0.004);
  const r1 = await amendConditionalOrder(userId, legId, {
    expectedRevision: t0.revision,
    execution: { type: 'limit', limitOffsetAbs: next },
  });
  check('① 改绝对让价受理', r1.ok, JSON.stringify(r1).slice(0, 160));
  const b1 = await legRow(legId);
  check(
    '① 写回 limitOffsetAbs（没有被换成百分比轨）',
    specOf(b1).execution.limitOffsetAbs === next &&
      specOf(b1).execution.limitOffsetPct === undefined,
    JSON.stringify(specOf(b1).execution),
  );
  check(
    '① 激活价与回调一动不动（只改让价的 patch 不该顺手改别的）',
    specOf(b1).trailing?.activationPrice === activation &&
      specOf(b1).trailing?.callbackAbs === specOf(t0).trailing?.callbackAbs,
    `activation=${specOf(b1).trailing?.activationPrice} cb=${specOf(b1).trailing?.callbackAbs}`,
  );
  check(
    '① revision +1 且 manualOverrideFields 记上 execution',
    b1.revision === t0.revision + 1 &&
      (stateOf(b1).manualOverrideFields ?? []).includes('execution'),
    `rev ${t0.revision} → ${b1.revision}`,
  );

  // ---- ② don't send when unchanged: same patch again → no_changes ----
  const r2 = await amendConditionalOrder(userId, legId, {
    expectedRevision: b1.revision,
    execution: { type: 'limit', limitOffsetAbs: next },
  });
  check(
    '② 与现值相同不算改动 → 422 no_changes',
    !r2.ok && r2.error === 'no_changes',
    JSON.stringify(r2).slice(0, 120),
  );
  /**
   * ⚠️ The server **compares as strings** (`patch.execution.limitOffsetAbs
   * !== next...`): the same number written differently is accepted as a
   * real change, needlessly recording execution in manualOverrideFields and
   * **permanently blocking system's fill-driven re-anchoring from then on**,
   * when the user actually changed nothing. That's why the frontend's
   * `conditionalExecutionPatch` must **compare numbers, not strings** —
   * there's no second gate here. The criterion itself is pinned by web unit
   * tests; this only proves it's the sole gate.
   */
  const sameNumOtherText = `${next}0`;
  const r2b = await amendConditionalOrder(userId, legId, {
    expectedRevision: b1.revision,
    execution: { type: 'limit', limitOffsetAbs: sameNumOtherText },
  });
  check(
    `② 同数不同串（${next} → ${sameNumOtherText}）服务端会受理 → 「没改就不送」只能靠前端`,
    r2b.ok,
    JSON.stringify(r2b).slice(0, 120),
  );
  const b2 = await legRow(legId);

  // ---- ③ out of range: offset ≥ reference price → rejected (otherwise the
  // order price goes negative and fails on trigger) ----
  const r3 = await amendConditionalOrder(userId, legId, {
    expectedRevision: b2.revision,
    execution: { type: 'limit', limitOffsetAbs: activation },
  });
  check(
    '③ 让价 ≥ 激活价被拒（让穿了委托价为负，触发那一刻整条腿 failed）',
    !r3.ok && r3.error === 'invalid_callback',
    JSON.stringify(r3).slice(0, 120),
  );
  const b3 = await legRow(legId);
  check(
    '③ 被拒的这次没有推进 revision',
    b3.revision === b2.revision,
    `${b2.revision} → ${b3.revision}`,
  );

  // ---- ④ switch to market: abs dropped entirely ----
  const r4 = await amendConditionalOrder(userId, legId, {
    expectedRevision: b3.revision,
    execution: { type: 'market' },
  });
  check('④ 切回市价受理', r4.ok, JSON.stringify(r4).slice(0, 120));
  const b4 = await legRow(legId);
  check(
    '④ abs 让价被整体丢掉（execution 是替换不是合并）',
    specOf(b4).execution.type === 'market' &&
      specOf(b4).execution.limitOffsetAbs === undefined &&
      specOf(b4).execution.limitOffsetPct === undefined,
    JSON.stringify(specOf(b4).execution),
  );

  // ---- ⑤ market → limit + abs: the other dimension going from unset to set
  // is still a real change ----
  const back = snapPx(mark * 0.003);
  const r5 = await amendConditionalOrder(userId, legId, {
    expectedRevision: b4.revision,
    execution: { type: 'limit', limitOffsetAbs: back },
  });
  check('⑤ 市价 → 限价 + abs 受理', r5.ok, JSON.stringify(r5).slice(0, 120));
  const b5 = await legRow(legId);
  check(
    '⑤ abs 回到 spec 上',
    specOf(b5).execution.limitOffsetAbs === back,
    JSON.stringify(specOf(b5).execution),
  );

  // ---- ⑥ other legs in the group (phase 2's) untouched ----
  const afterOthers = await db.query.conditionalOrders.findMany({
    where: inArray(conditionalOrders.id, otherIds),
  });
  check(
    '⑥ 阶段 2 的腿一条都没被溅到（revision 与 execution 都没动）',
    afterOthers.every((a) => {
      const b = beforeOthers.find((x) => x.id === a.id);
      return (
        b !== undefined &&
        a.revision === b.revision &&
        JSON.stringify(specOf(a).execution) ===
          JSON.stringify(specOf(b).execution)
      );
    }),
    `${afterOthers.length} 条`,
  );
}

if (REAP_GROUP) {
  const refs = REAP_GROUP.split(',').filter((g) => g.trim() !== '');
  // A ref may be a group id or a leg id (standalone trailing orders have no
  // group); query both
  const rows = await db.query.conditionalOrders.findMany({
    where: or(
      inArray(conditionalOrders.groupId, refs),
      inArray(conditionalOrders.id, refs),
    ),
  });
  for (const r of rows) createdConditionals.add(r.id);
  console.log(`--- 回收 ${refs.length} 个凭据（${rows.length} 条腿）---`);
  await cleanup();
  process.exit(0);
}

try {
  if (FILL) {
    await phase2();
    await phase3Abs();
  } else {
    console.log('\n（阶段 2 需要 --fill：它会真开一笔最小仓并在收尾平回去）');
  }
} finally {
  if (FILL && !KEEP) await cleanup();
  if (KEEP) {
    console.log(
      `\n--- --keep：仓位与腿都留着，验完用这条回收 ---\n  bun --env-file=../../.env run scripts/smoke-platform-leg-exec-amend.ts ${EXCHANGE} --symbol=${SYMBOL} --account=${account?.id} --reap=${[...keptRefs].join(',') || '<groupId|legId>'}`,
    );
  }
  console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
  process.exit(failed > 0 ? 1 : 0);
}
