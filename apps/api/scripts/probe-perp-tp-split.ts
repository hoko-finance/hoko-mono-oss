/**
 * Probe: splitting one take-profit tier into two (and merging them back)
 * through the protection-set endpoint (`setPerpPositionProtection`), on real
 * demo trading. Input for the "drag a TP line to fork off a tier" design on
 * the Vela chart: the chart would only ever send protection-set requests, so
 * what matters is which request shapes each carrier accepts and what the
 * exchange looks like afterwards.
 *
 * Phases (each re-reads the live state first; a phase whose precondition no
 * longer holds is reported as skipped, never forced):
 *
 * - E  exchange carrier (whole-position legs attached at open: OKX
 *      attachAlgoOrds, Bitget attached preset — one order, two legs):
 *      E1 naive: shrink the attached TP's qty to ½ + one new ½ TP;
 *      E2 naive: remove only the TP (keep the attached SL) + two new ½ TPs;
 *      E3 replace: remove the TP (and the SL when it shares the order) + two
 *         new ½ TPs (+ a new SL at the old SL's price when it was removed).
 * - P  split without breakeven, from E3's result (Bitget: plan orders; OKX
 *      net-mode accounts can't place reduce-only plan orders (#718), so the
 *      legs are platform legs):
 *      P1 shrink TP1 to ¼ + a new ¼ tier;  P2 merge back (remove that tier,
 *      TP1 back to ½);  P3 off-grid qty (½ lot) and below-min qty.
 * - B  with breakeven on (everything lands on the platform carrier):
 *      B0 turn breakeven on;  B1 split TP1 into ¼ + ¼;  B2 merge back.
 *
 * Results go to stdout as `[phase] request → receipt` plus the exchange /
 * platform state after it; the script doesn't judge "expected", it records.
 *
 * ## Safety boundaries
 * - Demo-trading rows only (`simulated=true`); `--account` is required
 *   (scripts/lib/script-accounts);
 * - **Stop any local engine first**: B creates platform legs, and an engine
 *   poll would evaluate them against live market data;
 * - **The contract must have no position at startup** (cleanup closes it);
 * - All triggers ≥ 3% from the mark price: market data won't reach them in
 *   these few minutes;
 * - Cleanup: platform rows created this run are finalized, plan orders /
 *   position-level legs created this run are cancelled, the position is
 *   closed, then self-checked. Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/probe-perp-tp-split.ts \
 *         --account=<uuid> [--symbol=ETH-USDT-PERP] [--qty=0.04]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  deriveTemplateFlags,
  type PerpProtectionSetRequestInput,
  type PerpTpslRule,
  perpProtectionSetRequest,
} from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { cancelPerpPlanOrder } from '../src/lib/perp-plan';
import { cancelPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import { setPerpPositionProtection } from '../src/lib/perp-protection-set';
import { requireScriptAccounts } from './lib/script-accounts';

const { conditionalOrders, tpslTemplates } = schema;
const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
const SYMBOL = arg('symbol') ?? 'ETH-USDT-PERP';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const [account] = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/probe-perp-tp-split.ts --account=<id> [--symbol=ETH-USDT-PERP] [--qty=0.04]',
  exchanges: ['okx', 'bitget'],
});
if (account?.simulated !== true || account.status !== 'active') {
  console.error('只在状态正常的模拟盘账户上运行');
  process.exit(1);
}
const EXCHANGE = account.exchange as 'okx' | 'bitget';
const userId = account.userId;
const ACC = account.id;
console.log(
  `=== probe TP split · ${EXCHANGE} 模拟盘 ${SYMBOL} account=${ACC} ===`,
);

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const tick = meta.tickSize;
const lot = meta.lotSize;
const dp = Math.max(0, Math.round(-Math.log10(tick)));
const qdp = Math.max(0, Math.round(-Math.log10(lot)));
const px = (v: number, up: boolean) =>
  (
    (up ? Math.ceil(v / tick - 1e-9) : Math.floor(v / tick + 1e-9)) * tick
  ).toFixed(dp);
const q = (v: number) => (Math.floor(v / lot + 1e-9) * lot).toFixed(qdp);

async function markNow(): Promise<number> {
  const t = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
    exchange: EXCHANGE,
    marketType: 'perp',
    symbol: SYMBOL,
  });
  return Number(t.markPrice ?? t.last);
}
const mark0 = await markNow();
if (!(mark0 > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
console.log(
  `tick=${tick} lot=${lot} meta=${JSON.stringify(meta)} mark=${mark0}`,
);

// ---------- State readers ----------
type NativeLeg = {
  carrier: 'exchange' | 'plan';
  id: string;
  side: 'tp' | 'sl';
  triggerPrice: string;
  quantity?: string;
  orderPrice?: string;
  source?: 'last' | 'mark' | 'index';
};
async function nativeLegs(): Promise<NativeLeg[]> {
  const client = privateClientFor(account as AccountRow);
  try {
    const out: NativeLeg[] = [];
    for (const g of (await client.getPositionTpsl?.('perp')) ?? []) {
      if (g.symbol !== SYMBOL) continue;
      for (const l of g.legs) {
        out.push({
          carrier: 'exchange',
          id: l.orderId,
          side: l.leg === 'takeProfit' ? 'tp' : 'sl',
          triggerPrice: l.triggerPrice,
          ...(l.quantity ? { quantity: l.quantity } : {}),
          ...(l.orderPrice ? { orderPrice: l.orderPrice } : {}),
          ...(l.source ? { source: l.source } : {}),
        });
      }
    }
    for (const o of await client.getOpenConditionalOrders('perp')) {
      if (o.ref.symbol !== SYMBOL || o.status !== 'active') continue;
      const src = o.request.trigger.source;
      out.push({
        carrier: 'plan',
        id: o.conditionalOrderId,
        side: Number(o.request.trigger.price) < mark0 ? 'sl' : 'tp',
        triggerPrice: o.request.trigger.price,
        quantity: o.request.quantity,
        ...(o.request.execution.price
          ? { orderPrice: o.request.execution.price }
          : {}),
        ...(src === 'last' || src === 'mark' || src === 'index'
          ? { source: src }
          : {}),
      });
    }
    return out;
  } finally {
    await client.close().catch(() => {});
  }
}
async function livePosition() {
  const client = privateClientFor(account as AccountRow);
  try {
    const p = (await client.getPositions('perp')).find(
      (x) => x.ref.symbol === SYMBOL && Number(x.quantity) > 0,
    );
    return p
      ? { side: p.side, qty: Number(p.quantity), avg: Number(p.entryPrice) }
      : undefined;
  } finally {
    await client.close().catch(() => {});
  }
}
async function waitPosition(want: 'open' | 'flat', timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const p = await livePosition();
    if ((want === 'open') === (p !== undefined) || Date.now() > deadline) {
      return p;
    }
    await sleep(2_000);
  }
}
const preexistingConds = new Set<string>();
const preexistingNative = new Set<string>();
async function platformRows() {
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, ACC),
      eq(conditionalOrders.symbol, SYMBOL),
      inArray(conditionalOrders.status, ['pending', 'active']),
    ),
  });
  return rows.filter((r) => !preexistingConds.has(r.id));
}
const specOf = (r: { spec: ConditionalSpec }) =>
  r.spec as Partial<Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>>;

async function dumpState(tag: string) {
  // Give the exchange a moment: reads right after a write can lag
  await sleep(2_500);
  const native = (await nativeLegs()).filter(
    (l) => !preexistingNative.has(`${l.carrier}:${l.id}`),
  );
  const plat = await platformRows();
  console.log(`  [${tag}] 状态：`);
  for (const l of native) {
    console.log(
      `    native ${l.carrier} ${l.side} id=${l.id} trig=${l.triggerPrice} qty=${l.quantity ?? '整仓'}`,
    );
  }
  for (const r of plat) {
    const s = specOf(r);
    console.log(
      `    platform ${r.kind} id=${r.id} rev=${r.revision} group=${r.groupId?.slice(0, 8)} trig=${s.trigger?.price} base=${s.baseQty} ratio=${s.ratioPct} stage=${s.stageIndex ?? '-'} be=${s.breakevenAfterTp ?? '-'}`,
    );
  }
  return { native, plat };
}

// ---------- Request helpers ----------
let keySeq = 0;
async function submit(
  tag: string,
  body: Omit<
    PerpProtectionSetRequestInput,
    | 'exchange'
    | 'accountId'
    | 'symbol'
    | 'idempotencyKey'
    | 'positionSide'
    | 'marginMode'
  >,
) {
  const req = perpProtectionSetRequest.parse({
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    positionSide: 'long',
    marginMode: 'cross',
    idempotencyKey: `probe-split-${Date.now()}-${keySeq++}`,
    ...body,
  });
  const t0 = Date.now();
  const r = await setPerpPositionProtection(userId, req);
  console.log(`  [${tag}] → ${Date.now() - t0}ms ${JSON.stringify(r)}`);
  return r;
}
type ExistingOrigin =
  | {
      type: 'existing';
      carrier: 'exchange';
      orderId: string;
      seen: Record<string, string>;
    }
  | {
      type: 'existing';
      carrier: 'plan';
      planOrderId: string;
      seen: Record<string, string>;
    }
  | {
      type: 'existing';
      carrier: 'platform';
      conditionalId: string;
      seen: { revision: number };
    };
function nativeOrigin(l: NativeLeg): ExistingOrigin {
  const seen = {
    triggerPrice: l.triggerPrice,
    ...(l.quantity ? { quantity: l.quantity } : {}),
    ...(l.orderPrice ? { orderPrice: l.orderPrice } : {}),
    ...(l.source ? { source: l.source } : {}),
  };
  return l.carrier === 'exchange'
    ? { type: 'existing', carrier: 'exchange', orderId: l.id, seen }
    : { type: 'existing', carrier: 'plan', planOrderId: l.id, seen };
}
const platOrigin = (r: { id: string; revision: number }): ExistingOrigin => ({
  type: 'existing',
  carrier: 'platform',
  conditionalId: r.id,
  seen: { revision: r.revision },
});
function leg(
  ref: string,
  side: 'tp' | 'sl',
  trigger: string,
  qty: string,
  origin: ExistingOrigin | { type: 'new' },
) {
  return {
    ref,
    side,
    kind: 'fixed' as const,
    trigger,
    qty,
    exec: { type: 'market' as const },
    src: 'mark' as const,
    origin,
  };
}
const removal = (ref: string, side: 'tp' | 'sl', origin: ExistingOrigin) => ({
  ref,
  side,
  origin,
});
/** A leg as it stands (carrier-agnostic), for "keep unchanged" */
type Live =
  | { kind: 'native'; l: NativeLeg }
  | {
      kind: 'platform';
      r: Awaited<ReturnType<typeof platformRows>>[number];
    };
const liveTrigger = (x: Live) =>
  x.kind === 'native' ? x.l.triggerPrice : String(specOf(x.r).trigger?.price);
/** Native legs of one OKX oco share an id; the side tells them apart */
const liveId = (x: Live) =>
  x.kind === 'native' ? `${x.l.carrier}:${x.l.id}:${x.l.side}` : x.r.id;
const liveOrigin = (x: Live) =>
  x.kind === 'native' ? nativeOrigin(x.l) : platOrigin(x.r);
function liveSide(x: Live): 'tp' | 'sl' {
  return x.kind === 'native' ? x.l.side : (x.r.kind as 'tp' | 'sl');
}
async function liveLegs(): Promise<Live[]> {
  const native = (await nativeLegs()).filter(
    (l) => !preexistingNative.has(`${l.carrier}:${l.id}`),
  );
  const plat = await platformRows();
  return [
    ...native.map((l) => ({ kind: 'native' as const, l })),
    ...plat.map((r) => ({ kind: 'platform' as const, r })),
  ];
}
const byTrigger = (a: Live, b: Live) =>
  Number(liveTrigger(a)) - Number(liveTrigger(b));

// ---------- Template: single TP + single SL attached at open ----------
async function ensureTemplate(): Promise<string> {
  const name = 'probe tp-split 单档止盈 +4% / 止损 −4%';
  const rules: PerpTpslRule[] = [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '4',
      ratio: '100',
      exec: 'market',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '4',
      ratio: '100',
      exec: 'market',
    },
  ];
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
    ),
  });
  if (found) return found.id;
  const [row] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name,
      scope: 'perp',
      mode: 'all',
      breakevenAfterTp: false,
      rules,
      triggerPriceType: 'mark',
      ...deriveTemplateFlags({ rules }),
    })
    .returning();
  if (!row) throw new Error('建模板失败');
  return row.id;
}

// ---------- Cleanup ----------
let snapshotOk = false;
async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  if (!snapshotOk) return;
  const ours = (await platformRows()).map((r) => r.id);
  const triggered = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, ACC),
      eq(conditionalOrders.symbol, SYMBOL),
      eq(conditionalOrders.status, 'triggered'),
    ),
    columns: { id: true },
  });
  const all = [
    ...ours,
    ...triggered.map((r) => r.id).filter((id) => !preexistingConds.has(id)),
  ];
  if (all.length) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'probe_cleanup' })
      .where(inArray(conditionalOrders.id, all));
    console.log(`  条件单终态化 ${all.length} 条`);
  }
  for (const l of await nativeLegs().catch(() => [])) {
    if (preexistingNative.has(`${l.carrier}:${l.id}`)) continue;
    const r =
      l.carrier === 'plan'
        ? await cancelPerpPlanOrder(userId, {
            exchange: EXCHANGE,
            accountId: ACC,
            symbol: SYMBOL,
            planOrderId: l.id,
          })
        : await cancelPerpPositionTpsl(userId, {
            exchange: EXCHANGE,
            accountId: ACC,
            symbol: SYMBOL,
            orderId: l.id,
          });
    console.log(
      `  撤 ${l.carrier} ${l.id}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  const pos = await waitPosition('open', 10_000);
  if (pos) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      accountId: ACC,
      symbol: SYMBOL,
      positionSide: pos.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(
      `  平仓 ${pos.side} ${pos.qty}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
    );
  }
  const flat = (await waitPosition('flat', 45_000)) === undefined;
  const left = (await nativeLegs().catch(() => [])).filter(
    (l) => !preexistingNative.has(`${l.carrier}:${l.id}`),
  );
  console.log(
    `  收尾自查：仓位${flat ? '已平' : '未平！'}，本轮原生腿残留 ${left.length}`,
  );
}

// ---------- Phases ----------
async function main(): Promise<void> {
  if (await livePosition()) {
    console.error(`${SYMBOL} 启动时已有仓位，换 --symbol 再跑`);
    return;
  }
  for (const r of await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, ACC),
      eq(conditionalOrders.symbol, SYMBOL),
    ),
    columns: { id: true },
  })) {
    preexistingConds.add(r.id);
  }
  for (const l of await nativeLegs())
    preexistingNative.add(`${l.carrier}:${l.id}`);
  snapshotOk = true;

  const qty = arg('qty') ?? q(lot * 8);
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    accountId: ACC,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: qty,
    marginMode: 'cross',
    templateId: await ensureTemplate(),
  });
  console.log(`开仓 ${qty}: ${placed.ok ? 'ok' : JSON.stringify(placed)}`);
  if (!placed.ok) return;
  const pos = await waitPosition('open');
  if (!pos) {
    console.log('开仓后读不到仓位');
    return;
  }
  // Attached legs show up a little after the fill
  for (let i = 0; i < 10; i++) {
    if (
      (await nativeLegs()).filter((l) => l.carrier === 'exchange').length >= 2
    )
      break;
    await sleep(2_000);
  }
  await syncPerpActivity(userId, EXCHANGE, { force: true, accountId: ACC });
  const Q = pos.qty;
  const half = q(Q / 2);
  const quarter = q(Q / 4);
  console.log(`仓位 ${Q}，½=${half} ¼=${quarter}`);
  const tp1Px = px(mark0 * 1.04, true);
  const tp2Px = px(mark0 * 1.07, true);
  const tp3Px = px(mark0 * 1.055, true);
  const slPx = px(mark0 * 0.96, false);

  // ===== E: exchange carrier =====
  console.log('\n===== E 交易所整仓腿 =====');
  let s = await dumpState('E0');
  const exTp = s.native.find(
    (l) => l.carrier === 'exchange' && l.side === 'tp',
  );
  const exSl = s.native.find(
    (l) => l.carrier === 'exchange' && l.side === 'sl',
  );
  console.log(
    `  TP 与 SL 同一张单：${exTp && exSl ? exTp.id === exSl.id : '（缺腿）'}`,
  );
  if (exTp && exSl) {
    // --skip-e1: E1 succeeding (OKX net mode migrates the pair) leaves E2
    // without its precondition; skip it to observe E2 on its own
    const skipE1 = process.argv.includes('--skip-e1');
    let e1: { ok: boolean } = { ok: false };
    if (skipE1) {
      console.log('\n--- E1 跳过（--skip-e1）---');
    } else {
      console.log('\n--- E1 原地缩量 + 新挂 ½ ---');
      e1 = await submit('E1', {
        legs: [
          leg('tp1', 'tp', exTp.triggerPrice, half, nativeOrigin(exTp)),
          leg('tp2', 'tp', tp2Px, half, { type: 'new' }),
          leg('sl', 'sl', exSl.triggerPrice, String(Q), nativeOrigin(exSl)),
        ],
        breakeven: false,
      });
      s = await dumpState('E1');
    }
    const stillEx = s.native.some((l) => l.id === exTp.id && l.side === 'tp');
    if (e1.ok && !stillEx) {
      console.log('  E1 被受理且原 TP 已不在：E2 / E3 前提不成立，跳过');
    } else {
      if (e1.ok) {
        console.log('  E1 受理但原 TP 仍在（见状态）');
      }
      console.log('\n--- E2 只撤 TP、留随单 SL + 新挂两档 ½ ---');
      const e2 = await submit('E2', {
        legs: [
          leg('tp1', 'tp', tp1Px, half, { type: 'new' }),
          leg('tp2', 'tp', tp2Px, half, { type: 'new' }),
          leg('sl', 'sl', exSl.triggerPrice, String(Q), nativeOrigin(exSl)),
        ],
        remove: [removal('rm-tp', 'tp', nativeOrigin(exTp))],
        breakeven: false,
      });
      s = await dumpState('E2');
      const tpGone = !s.native.some((l) => l.id === exTp.id && l.side === 'tp');
      if (!(e2.ok && tpGone)) {
        console.log('\n--- E3 撤 TP + SL，新挂两档 ½ 止盈 + 同价止损 ---');
        await submit('E3', {
          legs: [
            leg('tp1', 'tp', tp1Px, half, { type: 'new' }),
            leg('tp2', 'tp', tp2Px, half, { type: 'new' }),
            leg('sl', 'sl', exSl.triggerPrice, String(Q), { type: 'new' }),
          ],
          remove: [
            removal('rm-tp', 'tp', nativeOrigin(exTp)),
            removal('rm-sl', 'sl', nativeOrigin(exSl)),
          ],
          breakeven: false,
        });
        s = await dumpState('E3');
      }
    }
  }

  // ===== P: split without breakeven =====
  console.log('\n===== P 无保本拆档（计划委托 / 平台腿）=====');
  let live = await liveLegs();
  let tps = live.filter((x) => liveSide(x) === 'tp').sort(byTrigger);
  let sl = live.find((x) => liveSide(x) === 'sl');
  if (tps.length < 1 || !sl) {
    console.log(
      `  前提不成立（tp=${tps.length} sl=${sl ? 1 : 0}），用新挂的两档 + 止损起步`,
    );
    await submit('P0', {
      legs: [
        leg('tp1', 'tp', tp1Px, half, { type: 'new' }),
        leg('tp2', 'tp', tp2Px, half, { type: 'new' }),
        leg('sl', 'sl', slPx, String(Q), { type: 'new' }),
      ],
      breakeven: false,
    });
    await dumpState('P0');
    live = await liveLegs();
    tps = live.filter((x) => liveSide(x) === 'tp').sort(byTrigger);
    sl = live.find((x) => liveSide(x) === 'sl');
  }
  const keep = (x: Live, ref: string, qtyStr: string) =>
    leg(
      ref,
      liveSide(x),
      liveTrigger(x),
      qtyStr,
      liveOrigin(x) as ExistingOrigin,
    );
  const [t1, ...restTps] = tps;
  if (t1 && sl) {
    console.log('\n--- P1 TP1 缩到 ¼ + 新挂一档 ¼ ---');
    await submit('P1', {
      legs: [
        keep(t1, 'tp1', quarter),
        leg('tpN', 'tp', tp3Px, quarter, { type: 'new' }),
        ...restTps.map((x, i) => keep(x, `tp${i + 2}`, half)),
        keep(sl, 'sl', String(Q)),
      ],
      breakeven: false,
    });
    await dumpState('P1');

    console.log('\n--- P2 合并回去：撤新档、TP1 回到 ½ ---');
    live = await liveLegs();
    const tpsP1 = live.filter((x) => liveSide(x) === 'tp');
    // By identity, not price: two tiers may sit at the same price
    const beforeP1 = new Set([t1, ...restTps].map(liveId));
    const newTier = tpsP1.find((x) => !beforeP1.has(liveId(x)));
    const t1Now = tpsP1.find((x) => liveId(x) === liveId(t1));
    const others = tpsP1.filter((x) => x !== newTier && x !== t1Now);
    const slNow = live.find((x) => liveSide(x) === 'sl');
    if (newTier && t1Now && slNow) {
      await submit('P2', {
        legs: [
          keep(t1Now, 'tp1', half),
          ...others.map((x, i) => keep(x, `tp${i + 2}`, half)),
          keep(slNow, 'sl', String(Q)),
        ],
        remove: [removal('rm', 'tp', liveOrigin(newTier))],
        breakeven: false,
      });
      await dumpState('P2');
    } else {
      console.log('  P2 前提不成立（找不到新档 / TP1 / SL），跳过');
    }

    console.log('\n--- P3 数量不在网格 / 低于最小量 ---');
    live = await liveLegs();
    const t1b = live.filter((x) => liveSide(x) === 'tp').sort(byTrigger)[0];
    const others3 = live.filter((x) => liveSide(x) === 'tp' && x !== t1b);
    const sl3 = live.find((x) => liveSide(x) === 'sl');
    if (t1b && sl3) {
      const offGrid = (Number(half) - lot / 2).toFixed(qdp + 1);
      await submit('P3a 半个 lot', {
        legs: [
          keep(t1b, 'tp1', offGrid),
          leg('tpN', 'tp', tp3Px, (lot / 2).toFixed(qdp + 1), { type: 'new' }),
          ...others3.map((x, i) => keep(x, `tp${i + 2}`, half)),
          keep(sl3, 'sl', String(Q)),
        ],
        breakeven: false,
      });
      await dumpState('P3a');
      live = await liveLegs();
      const t1c = live.filter((x) => liveSide(x) === 'tp').sort(byTrigger)[0];
      const others3c = live.filter((x) => liveSide(x) === 'tp' && x !== t1c);
      const sl3c = live.find((x) => liveSide(x) === 'sl');
      if (t1c && sl3c) {
        await submit('P3b 一个 lot', {
          legs: [
            keep(t1c, 'tp1', q(Number(half) - lot)),
            leg('tpN', 'tp', tp3Px, q(lot), { type: 'new' }),
            ...others3c.map((x, i) => keep(x, `tp${i + 2}`, half)),
            keep(sl3c, 'sl', String(Q)),
          ],
          breakeven: false,
        });
        await dumpState('P3b');
      }
    }
  }

  // ===== B: breakeven on =====
  console.log('\n===== B 开保本（平台腿）=====');
  // Back to two ½ tiers + SL from whatever P left
  live = await liveLegs();
  tps = live.filter((x) => liveSide(x) === 'tp').sort(byTrigger);
  sl = live.find((x) => liveSide(x) === 'sl');
  if (!sl || tps.length < 2) {
    console.log('  B 前提不成立，跳过');
    return;
  }
  const [b1, b2, ...bRest] = tps;
  if (!b1 || !b2) return;
  await submit('B0 两档 ½ + 止损 + 保本', {
    legs: [
      keep(b1, 'tp1', half),
      keep(b2, 'tp2', half),
      keep(sl, 'sl', String(Q)),
    ],
    remove: bRest.map((x, i) => removal(`rm${i}`, 'tp', liveOrigin(x))),
    breakeven: true,
  });
  await dumpState('B0');

  live = await liveLegs();
  tps = live.filter((x) => liveSide(x) === 'tp').sort(byTrigger);
  sl = live.find((x) => liveSide(x) === 'sl');
  const [c1, c2] = tps;
  if (!c1 || !c2 || !sl) {
    console.log('  B1 前提不成立，跳过');
    return;
  }
  console.log('\n--- B1 TP1 拆成 ¼ + ¼（保本开着）---');
  await submit('B1', {
    legs: [
      keep(c1, 'tp1', quarter),
      leg('tpN', 'tp', tp3Px, quarter, { type: 'new' }),
      keep(c2, 'tp2', half),
      keep(sl, 'sl', String(Q)),
    ],
    breakeven: true,
  });
  await dumpState('B1');

  console.log('\n--- B2 合并回去（保本开着）---');
  live = await liveLegs();
  const bTps = live.filter((x) => liveSide(x) === 'tp');
  const beforeB1 = new Set([c1, c2].map(liveId));
  const bNew = bTps.find((x) => !beforeB1.has(liveId(x)));
  const b1Now = bTps.find((x) => liveId(x) === liveId(c1));
  const b2Now = bTps.find((x) => liveId(x) === liveId(c2));
  const bSl = live.find((x) => liveSide(x) === 'sl');
  if (bNew && b1Now && b2Now && bSl) {
    await submit('B2', {
      legs: [
        keep(b1Now, 'tp1', half),
        keep(b2Now, 'tp2', half),
        keep(bSl, 'sl', String(Q)),
      ],
      remove: [removal('rm', 'tp', liveOrigin(bNew))],
      breakeven: true,
    });
    await dumpState('B2');
  } else {
    console.log('  B2 前提不成立，跳过');
  }
}

try {
  await main();
} catch (e) {
  console.error('异常：', e);
} finally {
  await cleanup().catch((e) => console.error('收尾异常：', e));
  process.exit(0);
}
