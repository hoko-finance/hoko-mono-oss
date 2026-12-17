/**
 * Smoke (#1666): the in-flight protection set (`setPerpInflightProtection`,
 * `PUT /perps/orders/protection`) on real demo trading, through the product
 * functions the route calls.
 *
 * Phases (each prints `✅ / ❌` with the evidence; nothing is forced):
 * - L  resting **limit** order (both exchanges): L1 add a native TP + SL
 *      (stays native, read back on the exchange); L2 split the TP 50 / 50 →
 *      migrates to platform legs, the exchange no longer carries the
 *      attachments; L3 drag the SL / the TP with the per-leg PATCH — judged
 *      against the order price, not the current one; L4 the open-orders row
 *      shows the legs as they are now; L5 merge back (stays platform).
 * - P  **plan** order: OKX — add native TP + SL, then split → migration by
 *      `amend-algos` removal; Bitget — add TP + SL (platform only), PATCH the
 *      SL; both — the trigger-orders row shows the live legs.
 * - I  **idempotency key** (#1674), on a second limit order: same key + same
 *      body replays the receipt (native add and platform split) with no new
 *      conditional rows, no amend audit rows and the exchange attachments
 *      unchanged; same key + other body → 409 `idempotency_conflict`; no key
 *      (pre-#1674 web) → the old 409 `protection_stale` on a blind retry.
 *
 * ## Safety
 * - Demo rows only (`simulated=true`), `--account` required; prints no key
 *   material;
 * - buy orders at 80 % of mark (limit price / trigger): nothing fills in the
 *   minutes this runs; **no engine needed** (pending legs only go on duty
 *   after a fill);
 * - cleanup in `finally`: the orders / plans placed here are cancelled and
 *   the platform legs bound to them finalized (by source, nothing else).
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/smoke-1666-inflight-protection.ts \
 *     --account=<uuid> [--symbol=ETH-USDT-PERP]
 */
import { schema } from '@hoko/db';
import {
  type PerpInflightProtectionSetRequestInput,
  perpInflightProtectionSetRequest,
} from '@hoko/schemas';
import { and, eq, inArray, or } from 'drizzle-orm';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import {
  listActivityOpenOrders,
  listActivityTriggerOrders,
} from '../src/lib/activity';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { setPerpInflightProtection } from '../src/lib/perp-inflight-protection-set';
import {
  cancelPerpOrder,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { cancelPerpPlanOrder, placePerpPlanOrder } from '../src/lib/perp-plan';
import { amendConditionalOrder } from '../src/lib/tpsl-amend';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders, orders, perpPlanOrderRequests, perpTpslAmendments } =
  schema;
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const SYMBOL = arg('symbol') ?? 'ETH-USDT-PERP';

const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-1666-inflight-protection.ts --account=<id> [--symbol=ETH-USDT-PERP]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EX = account.exchange as 'okx' | 'bitget';
const ACC = account.id;
const userId = account.userId;
const ref = { exchange: EX, marketType: 'perp' as const, symbol: SYMBOL };

const meta = await perpInstrumentMeta(EX, SYMBOL, true);
const tick = meta.tickSize;
const dp = Math.max(0, Math.round(-Math.log10(tick)));
const qdp = Math.max(0, Math.round(-Math.log10(meta.lotSize)));
const px = (v: number) => (Math.round(v / tick) * tick).toFixed(dp);
const t = await getPublicClient(EX, { simulated: true }).getTicker(ref);
const mark = Number(t.markPrice ?? t.last);
// Two tiers of 50 % must each meet the minimum, and the order a sane notional
const QTY = (
  Math.ceil(
    Math.max(meta.minTradeSize * 2, 12 / (mark * 0.8)) / meta.lotSize - 1e-9,
  ) * meta.lotSize
).toFixed(qdp);
const ENTRY = px(mark * 0.8);
const e = Number(ENTRY);
console.log(
  `=== #1666 smoke · ${EX} 模拟盘 ${SYMBOL} account=${ACC} mark=${mark} entry=${ENTRY} qty=${QTY} ===`,
);

let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
};
const put = (
  body: Omit<
    PerpInflightProtectionSetRequestInput,
    'exchange' | 'accountId' | 'symbol'
  >,
) =>
  setPerpInflightProtection(
    userId,
    perpInflightProtectionSetRequest.parse({
      exchange: EX,
      accountId: ACC,
      symbol: SYMBOL,
      ...body,
    }),
  );
const client = privateClientFor(account as AccountRow);

type LegRow = {
  id: string;
  kind: string;
  status: string;
  revision: number;
  spec: { trigger?: { price?: string }; ratioPct?: string };
};
async function legsOf(where: {
  orderId?: string;
  ledgerId?: string;
}): Promise<LegRow[]> {
  return (await db.query.conditionalOrders.findMany({
    where: and(
      where.orderId
        ? eq(conditionalOrders.sourceOrderId, where.orderId)
        : eq(conditionalOrders.planRequestId, where.ledgerId as string),
      inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
    ),
    columns: { id: true, kind: true, status: true, revision: true, spec: true },
    orderBy: (c, { asc }) => [asc(c.createdAt), asc(c.id)],
  })) as LegRow[];
}
const platformOrigin = (r: LegRow) => ({
  type: 'existing' as const,
  carrier: 'platform' as const,
  conditionalId: r.id,
  seen: { revision: r.revision },
});

const placedOrders: string[] = [];
const placedPlans: string[] = [];
try {
  // ================= L: resting limit order =================
  console.log('\n【L 限价单】');
  const placed = await placePerpOrder(userId, {
    exchange: EX,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'limit',
    price: ENTRY,
    quantity: QTY,
    marginMode: 'cross',
  });
  if (!placed.ok) throw new Error(`限价单被拒 ${JSON.stringify(placed)}`);
  const orderId = placed.result.exchangeOrderId;
  placedOrders.push(orderId);
  const row = await db.query.orders.findFirst({
    where: and(
      eq(orders.exchangeAccountId, ACC),
      eq(orders.exchangeOrderId, orderId),
    ),
  });
  if (!row) throw new Error('本地订单行不在');
  const src = { type: 'order' as const, orderId };
  const TP0 = px(e * 1.1);
  const SL0 = px(e * 0.9);

  const l1 = await put({
    source: src,
    legs: [
      {
        ref: 'tp',
        side: 'tp',
        kind: 'fixed',
        trigger: TP0,
        ratioPct: '100',
        exec: { type: 'market' },
        src: 'last',
        origin: { type: 'new' },
      },
      {
        ref: 'sl',
        side: 'sl',
        kind: 'fixed',
        trigger: SL0,
        ratioPct: '100',
        exec: { type: 'market' },
        src: 'mark',
        origin: { type: 'new' },
      },
    ],
    breakeven: false,
  });
  check(
    'L1 加 TP+SL 走原生',
    l1.ok && l1.receipt.targetCarrier === 'native' && l1.receipt.ok,
    JSON.stringify(l1),
  );
  const st1 = await client.getAttachedTpslState?.(ref, orderId);
  check(
    'L1 交易所回读两腿都在',
    st1?.takeProfit === true && st1?.stopLoss === true,
    JSON.stringify(st1),
  );

  const nativeSeen = (p: string, s: 'last' | 'mark') => ({
    type: 'existing' as const,
    carrier: 'native' as const,
    seen: { triggerPrice: p, source: s },
  });
  const TP2 = px(e * 1.2);
  const l2 = await put({
    source: src,
    legs: [
      {
        ref: 'tp1',
        side: 'tp',
        kind: 'fixed',
        trigger: TP0,
        ratioPct: '50',
        exec: { type: 'market' },
        src: 'last',
        origin: nativeSeen(TP0, 'last'),
      },
      {
        ref: 'tp2',
        side: 'tp',
        kind: 'fixed',
        trigger: TP2,
        ratioPct: '50',
        exec: { type: 'market' },
        src: 'last',
        origin: { type: 'new' },
      },
      {
        ref: 'sl',
        side: 'sl',
        kind: 'fixed',
        trigger: SL0,
        ratioPct: '100',
        exec: { type: 'market' },
        src: 'mark',
        origin: nativeSeen(SL0, 'mark'),
      },
    ],
    breakeven: false,
  });
  check(
    'L2 拆止盈 → 迁平台腿',
    l2.ok && l2.receipt.targetCarrier === 'platform' && l2.receipt.ok,
    JSON.stringify(l2.ok ? l2.receipt.items : l2),
  );
  const st2 = await client.getAttachedTpslState?.(ref, orderId);
  check(
    'L2 交易所回读原生附带腿已撤',
    st2?.takeProfit === false && st2?.stopLoss === false,
    JSON.stringify(st2),
  );
  let rows = await legsOf({ orderId: row.id });
  check(
    'L2 平台腿三条 pending',
    rows.length === 3 && rows.every((r) => r.status === 'pending'),
    rows
      .map((r) => `${r.kind}@${r.spec.trigger?.price}×${r.spec.ratioPct}`)
      .join(' '),
  );

  const sl = rows.find((r) => r.kind === 'sl');
  const SL1 = px(e * 0.95);
  const a1 = sl
    ? await amendConditionalOrder(userId, sl.id, {
        expectedRevision: sl.revision,
        triggerPrice: SL1,
      })
    : undefined;
  check(
    `L3 PATCH 止损 ${SL0}→${SL1}（低于挂单价，合法）`,
    a1?.ok === true,
    JSON.stringify(a1),
  );
  const tp1 = rows.find((r) => r.kind === 'tp');
  const a2 = tp1
    ? await amendConditionalOrder(userId, tp1.id, {
        expectedRevision: tp1.revision,
        triggerPrice: px(e * 0.99),
      })
    : undefined;
  check(
    'L3 PATCH 止盈到挂单价之下 → trigger_price_crossed',
    a2?.ok === false && a2.error === 'trigger_price_crossed',
    JSON.stringify(a2),
  );

  const open = await listActivityOpenOrders(userId, {
    marketType: 'perp',
    symbol: SYMBOL,
  });
  const mine = open.orders.find((o) => o.orderId === orderId);
  const shown = mine?.perpTpsl
    ?.map((l) => `${l.leg}@${l.triggerPrice}${l.conditionalId ? '#' : ''}`)
    .join(' ');
  check(
    'L4 当前委托行回填在管腿现价（含 conditionalId）',
    !!mine?.perpTpsl?.some(
      (l) =>
        l.leg === 'stopLoss' &&
        Number(l.triggerPrice) === Number(SL1) &&
        l.conditionalId,
    ),
    shown ?? '(无)',
  );

  rows = await legsOf({ orderId: row.id });
  const [t1, t2] = rows.filter((r) => r.kind === 'tp');
  const sl2 = rows.find((r) => r.kind === 'sl');
  if (t1 && t2 && sl2) {
    const l5 = await put({
      source: src,
      legs: [
        {
          ref: 'tp',
          side: 'tp',
          kind: 'fixed',
          trigger: TP0,
          ratioPct: '100',
          exec: { type: 'market' },
          src: 'last',
          origin: platformOrigin(t1),
        },
        {
          ref: 'sl',
          side: 'sl',
          kind: 'fixed',
          trigger: SL1,
          ratioPct: '100',
          exec: { type: 'market' },
          src: 'mark',
          origin: platformOrigin(sl2),
        },
      ],
      remove: [{ ref: 'tp2', side: 'tp', origin: platformOrigin(t2) }],
      breakeven: false,
    });
    check(
      'L5 合并回一档（仍在平台）',
      l5.ok && l5.receipt.ok && l5.receipt.targetCarrier === 'platform',
      JSON.stringify(l5.ok ? l5.receipt.items : l5),
    );
    const after = await legsOf({ orderId: row.id });
    check(
      'L5 剩两条平台腿',
      after.length === 2,
      after.map((r) => `${r.kind}×${r.spec.ratioPct}`).join(' '),
    );
  }

  // ================= I: idempotency key (#1674) =================
  console.log('\n【I 幂等键（#1674）】');
  const iPlaced = await placePerpOrder(userId, {
    exchange: EX,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'limit',
    price: ENTRY,
    quantity: QTY,
    marginMode: 'cross',
  });
  if (!iPlaced.ok) throw new Error(`限价单被拒 ${JSON.stringify(iPlaced)}`);
  const iOrderId = iPlaced.result.exchangeOrderId;
  placedOrders.push(iOrderId);
  const iRow = await db.query.orders.findFirst({
    where: and(
      eq(orders.exchangeAccountId, ACC),
      eq(orders.exchangeOrderId, iOrderId),
    ),
  });
  if (!iRow) throw new Error('本地订单行不在');
  const isrc = { type: 'order' as const, orderId: iOrderId };
  const runTag = Date.now().toString(36);
  /** Every conditional row on the order (any status) + its amend audit rows */
  const footprint = async () => {
    const legRows = await db.query.conditionalOrders.findMany({
      where: eq(conditionalOrders.sourceOrderId, iRow.id),
      columns: { id: true, status: true, revision: true },
    });
    const audits = await db.query.perpTpslAmendments.findMany({
      where: and(
        eq(perpTpslAmendments.exchangeAccountId, ACC),
        eq(perpTpslAmendments.exchangeOrderId, iOrderId),
      ),
      columns: { id: true },
    });
    const st = await client.getAttachedTpslState?.(ref, iOrderId);
    return JSON.stringify({
      legs: legRows.map((r) => `${r.id}:${r.status}:${r.revision}`).sort(),
      audits: audits.length,
      exchange: st,
    });
  };
  const addBody = (idempotencyKey?: string) => ({
    source: isrc,
    legs: [
      {
        ref: 'tp',
        side: 'tp' as const,
        kind: 'fixed' as const,
        trigger: TP0,
        ratioPct: '100',
        exec: { type: 'market' as const },
        src: 'last' as const,
        origin: { type: 'new' as const },
      },
      {
        ref: 'sl',
        side: 'sl' as const,
        kind: 'fixed' as const,
        trigger: SL0,
        ratioPct: '100',
        exec: { type: 'market' as const },
        src: 'mark' as const,
        origin: { type: 'new' as const },
      },
    ],
    breakeven: false,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
  const K1 = `smoke1674-add-${runTag}`;
  const i1 = await put(addBody(K1));
  check(
    'I1 带键加 TP+SL（原生）',
    i1.ok && i1.receipt.ok && i1.receipt.targetCarrier === 'native',
    JSON.stringify(i1),
  );
  const fp1 = await footprint();
  const i1b = await put(addBody(K1));
  const fp1b = await footprint();
  check(
    'I2 同键同内容重放 → 同一回执',
    JSON.stringify(i1b) === JSON.stringify(i1),
    JSON.stringify(i1b),
  );
  check(
    'I2 重放后交易所附带腿 / 改单审计 / 条件单无变化（没再调交易所）',
    fp1b === fp1,
    fp1b,
  );

  const splitIBody = (idempotencyKey?: string, tp2 = TP2) => ({
    source: isrc,
    legs: [
      {
        ref: 'tp1',
        side: 'tp' as const,
        kind: 'fixed' as const,
        trigger: TP0,
        ratioPct: '50',
        exec: { type: 'market' as const },
        src: 'last' as const,
        origin: nativeSeen(TP0, 'last'),
      },
      {
        ref: 'tp2',
        side: 'tp' as const,
        kind: 'fixed' as const,
        trigger: tp2,
        ratioPct: '50',
        exec: { type: 'market' as const },
        src: 'last' as const,
        origin: { type: 'new' as const },
      },
      {
        ref: 'sl',
        side: 'sl' as const,
        kind: 'fixed' as const,
        trigger: SL0,
        ratioPct: '100',
        exec: { type: 'market' as const },
        src: 'mark' as const,
        origin: nativeSeen(SL0, 'mark'),
      },
    ],
    breakeven: false,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
  const K2 = `smoke1674-split-${runTag}`;
  const i3 = await put(splitIBody(K2));
  check(
    'I3 带键拆止盈 → 迁平台腿',
    i3.ok && i3.receipt.ok && i3.receipt.targetCarrier === 'platform',
    JSON.stringify(i3.ok ? i3.receipt.items : i3),
  );
  const fp3 = await footprint();
  const i3b = await put(splitIBody(K2));
  const fp3b = await footprint();
  check(
    'I4 同键重放拆分 → 同一回执（含平台腿 id）',
    JSON.stringify(i3b) === JSON.stringify(i3),
    JSON.stringify(i3b.ok ? i3b.receipt.items : i3b),
  );
  check('I4 重放后条件单表 / 交易所侧无新增', fp3b === fp3, fp3b);
  const i5 = await put(splitIBody(K2, px(e * 1.3)));
  check(
    'I5 同键换内容 → 409 idempotency_conflict',
    !i5.ok && i5.status === 409 && i5.error === 'idempotency_conflict',
    JSON.stringify(i5),
  );
  const i6 = await put(splitIBody());
  check(
    'I6 无键盲重发（过渡期旧前端）→ 409 protection_stale（现状）',
    !i6.ok && i6.status === 409 && i6.error === 'protection_stale',
    JSON.stringify(i6),
  );
  check('I5/I6 之后仍无新增', (await footprint()) === fp3);

  // ================= P: plan order =================
  console.log('\n【P 计划委托】');
  const plan = await placePerpPlanOrder(userId, {
    exchange: EX,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    quantity: QTY,
    triggerPrice: ENTRY,
    triggerSource: 'last',
    execution: 'market',
    marginMode: 'cross',
  });
  if (!('ok' in plan) || !plan.ok)
    throw new Error(`计划委托被拒 ${JSON.stringify(plan)}`);
  const planOrderId = plan.result.planOrderId;
  placedPlans.push(planOrderId);
  const ledger = await db.query.perpPlanOrderRequests.findFirst({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, ACC),
      eq(perpPlanOrderRequests.planOrderId, planOrderId),
    ),
  });
  if (!ledger) throw new Error('台账行不在');
  const psrc = { type: 'plan' as const, planOrderId };
  const p1 = await put({
    source: psrc,
    legs: [
      {
        ref: 'tp',
        side: 'tp',
        kind: 'fixed',
        trigger: TP0,
        ratioPct: '100',
        exec: { type: 'market' },
        src: 'last',
        origin: { type: 'new' },
      },
      {
        ref: 'sl',
        side: 'sl',
        kind: 'fixed',
        trigger: SL0,
        ratioPct: '100',
        exec: { type: 'market' },
        src: 'last',
        origin: { type: 'new' },
      },
    ],
    breakeven: false,
  });
  const wantCarrier = EX === 'okx' ? 'native' : 'platform';
  check(
    `P1 计划委托补 TP+SL → ${wantCarrier}`,
    p1.ok && p1.receipt.ok && p1.receipt.targetCarrier === wantCarrier,
    JSON.stringify(p1.ok ? p1.receipt : p1),
  );
  if (EX === 'okx') {
    const live = (await client.getOpenConditionalOrders('perp')).find(
      (o) => o.conditionalOrderId === planOrderId,
    );
    check(
      'P1 交易所回读计划委托附带两腿',
      !!live?.attached?.takeProfit && !!live?.attached?.stopLoss,
      JSON.stringify(live?.attached),
    );
    const p2 = await put({
      source: psrc,
      legs: [
        {
          ref: 'tp1',
          side: 'tp',
          kind: 'fixed',
          trigger: TP0,
          ratioPct: '50',
          exec: { type: 'market' },
          src: 'last',
          origin: nativeSeen(
            live?.attached?.takeProfit?.triggerPrice ?? TP0,
            'last',
          ),
        },
        {
          ref: 'tp2',
          side: 'tp',
          kind: 'fixed',
          trigger: TP2,
          ratioPct: '50',
          exec: { type: 'market' },
          src: 'last',
          origin: { type: 'new' },
        },
        {
          ref: 'sl',
          side: 'sl',
          kind: 'fixed',
          trigger: SL0,
          ratioPct: '100',
          exec: { type: 'market' },
          src: 'last',
          origin: nativeSeen(
            live?.attached?.stopLoss?.triggerPrice ?? SL0,
            'last',
          ),
        },
      ],
      breakeven: false,
    });
    check(
      'P2 拆止盈 → amend-algos 撤原生、迁平台腿',
      p2.ok && p2.receipt.ok && p2.receipt.targetCarrier === 'platform',
      JSON.stringify(p2.ok ? p2.receipt.items : p2),
    );
    const live2 = (await client.getOpenConditionalOrders('perp')).find(
      (o) => o.conditionalOrderId === planOrderId,
    );
    check(
      'P2 交易所回读附带腿已撤',
      !live2?.attached?.takeProfit && !live2?.attached?.stopLoss,
      JSON.stringify(live2?.attached),
    );
  }
  const plegs = await legsOf({ ledgerId: ledger.id });
  check(
    'P 平台腿挂在台账行上',
    EX === 'okx' ? plegs.length === 3 : plegs.length === 2,
    plegs.map((r) => `${r.kind}@${r.spec.trigger?.price}`).join(' '),
  );
  const psl = plegs.find((r) => r.kind === 'sl');
  const PSL = px(e * 0.95);
  const pa = psl
    ? await amendConditionalOrder(userId, psl.id, {
        expectedRevision: psl.revision,
        triggerPrice: PSL,
      })
    : undefined;
  check(
    `P3 PATCH 计划委托止损 →${PSL}（按触发价锚点判）`,
    pa?.ok === true,
    JSON.stringify(pa),
  );
  const trig = await listActivityTriggerOrders(userId, {
    marketType: 'perp',
    symbol: SYMBOL,
  });
  const prow = trig.exchangeSide.find((p) => p.planOrderId === planOrderId);
  check(
    'P4 计划委托行带在管腿现价',
    !!prow?.tpsl?.attached.some(
      (l) =>
        l.leg === 'stopLoss' &&
        Number(l.triggerPrice) === Number(PSL) &&
        l.conditionalId,
    ),
    JSON.stringify(prow?.tpsl ?? '(行不在或无 tpsl；快照未同步时属正常)'),
  );
} catch (err) {
  failures++;
  console.error(`❌ 中止：${err instanceof Error ? err.message : err}`);
} finally {
  // — Cleanup: only what this run placed —
  for (const orderId of placedOrders) {
    const r = await cancelPerpOrder(userId, {
      exchange: EX,
      accountId: ACC,
      symbol: SYMBOL,
      orderId,
    });
    console.log(
      `  清理：撤限价单 ${orderId} ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  for (const planOrderId of placedPlans) {
    const r = await cancelPerpPlanOrder(userId, {
      exchange: EX,
      accountId: ACC,
      symbol: SYMBOL,
      planOrderId,
    });
    console.log(
      `  清理：撤计划委托 ${planOrderId} ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  const localOrders = placedOrders.length
    ? await db.query.orders.findMany({
        where: and(
          eq(orders.exchangeAccountId, ACC),
          inArray(orders.exchangeOrderId, placedOrders),
        ),
        columns: { id: true },
      })
    : [];
  const ledgers = placedPlans.length
    ? await db.query.perpPlanOrderRequests.findMany({
        where: and(
          eq(perpPlanOrderRequests.exchangeAccountId, ACC),
          inArray(perpPlanOrderRequests.planOrderId, placedPlans),
        ),
        columns: { id: true },
      })
    : [];
  const owners = [
    ...(localOrders.length
      ? [
          inArray(
            conditionalOrders.sourceOrderId,
            localOrders.map((o) => o.id),
          ),
        ]
      : []),
    ...(ledgers.length
      ? [
          inArray(
            conditionalOrders.planRequestId,
            ledgers.map((l) => l.id),
          ),
        ]
      : []),
  ];
  if (owners.length) {
    const done = await db
      .update(conditionalOrders)
      .set({
        status: 'canceled',
        error: 'smoke_cleanup',
        updatedAt: new Date(),
      })
      .where(
        and(
          or(...owners),
          inArray(conditionalOrders.status, ['pending', 'active']),
        ),
      )
      .returning({ id: conditionalOrders.id });
    console.log(`  清理：平台腿收尾 ${done.length} 条`);
  }
  await client.close().catch(() => {});
}
console.log(failures ? `\n❌ ${failures} 项未过` : '\n✅ 全部通过');
process.exit(failures ? 1 : 0);
