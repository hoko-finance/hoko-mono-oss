/**
 * Probe: Issue #562 — **in net mode, is an order placed in the opposite
 * direction without reduce-only, which offsets the position, mistaken for the
 * parent of an attached stop-loss**?
 *
 * That offsetting order has `reduce_only = false` in the DB (the #559
 * exclusion does not catch it), has no lot in the lot ledger, and inherits all
 * of the long position's fingerprints via `buy → long`; when its size equals
 * the stop-loss child's, before the fix it is the only candidate in `sameQty`.
 * After the fix it is excluded by the ledger (its fills all land as write-off
 * rows) + the position mode (the account is known to be net mode, and the
 * order was placed after this mode was first seen locally).
 *
 * ## Steps (all via the product path, local rows shaped as in production)
 * 1. Pre-check: the named account is demo trading and the adapter reads **net
 *    mode**; no position / resting order / protection leg on SOL (Bitget's
 *    attached presets are position-level, and existing legs would make step 5
 *    unable to tell whose leg it is);
 * 2. Run one sync so `perp_position_mode = one_way` and since are established
 *    first (since must predate the orders below, or by design none of them is
 *    judged);
 * 3. S: market sell Q to open short; X: market buy Q **without reduce-only**;
 *    the exchange offsets S under net mode. Sync until all of X's fills land
 *    as write-off rows in the ledger;
 * 4. B: market buy 3Q with an attached stop-loss; M: manually close 2Q via
 *    `closePerpPosition`;
 * 5. Tighten the stop-loss to hug the last price (following it once a
 *    minute), wait for it to hit the remaining Q; sync + claim, and see whom
 *    the child is claimed for — X before the fix (`sameQty` has only it), B
 *    after.
 *
 * The above is written for `--dir=long`; `--dir=short` mirrors everything (S
 * opens long, X sells to offset, B opens short).
 *
 * ## Measured (2026-09-27, Bitget demo trading `c69e80be`, net mode)
 * `--dir=short --qty=5`: the stop-loss child (buy 5) was claimed for B; with a
 * copy of the DB and this claim undone, re-running main's (1ccace98) claim
 * code on the same child claimed X — reproducing the pre-fix behavior. The
 * first three long-direction runs saw the market rise all the way and the
 * stop-loss never hit (all cleaned up). When tightening in step 5 the product
 * path always returned 40725: leg size does not shrink with the position after
 * a manual partial close (#566); the script works around it via the adapter
 * with qty clamped to the position size.
 *
 * ## Safety bounds
 * - Runs only on `simulated=true`, explicitly named account rows; the symbol
 *   is hard-coded to SOL-USDT-PERP (BTC has positions and plan orders not from
 *   this platform; ETH is in use by another session);
 * - cleanup touches only what this run recorded: this run's order ids and its
 *   temporary strategy (soft-deleted); the position is closed only when "SOL
 *   position size on the exchange == the size this run expects to remain";
 *   otherwise it is left alone and only an alert is raised;
 * - no key material is printed.
 *
 * Usage:
 *   cd apps/api && bun --env-file=../../.env run scripts/probe-562-offset-parent.ts \
 *     bitget|okx --account=<uuid> [--qty=1] [--lev=10] [--sl-pct=1] [--tight-pct=0.05] \
 *     [--no-amend] [--dir=long|short] [--wait-min=15]
 */

import { randomUUID } from 'node:crypto';
import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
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
import { perpRuleListColumns } from './lib/rule-list-template';

const { exchangeAccounts, fills, orders, positionLotCloses, tpslTemplates } =
  schema;

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const EXCHANGE = (process.argv[2] ?? 'bitget') as 'okx' | 'bitget';
const SYMBOL = 'SOL-USDT-PERP';
const ACCOUNT_ID = arg('account');
const LEV = Number(arg('lev') ?? '10');
const TIGHT_PCT = Number(arg('tight-pct') ?? '0.05');
const WAIT_MIN = Number(arg('wait-min') ?? '15');
const SL_PCT = arg('sl-pct') ?? '1';
/**
 * Do not tighten; wait for the attached stop-loss to hit on its own (use with
 * a narrow stop such as `--sl-pct=0.25`)
 */
const NO_AMEND = process.argv.includes('--no-amend');
/**
 * Direction of the position the stop-loss protects. Default long (open long,
 * stop below); when the market keeps rising the stop never catches up, so
 * switch to `--dir=short`: everything mirrored (S opens long, X sells to
 * offset, B opens short with a stop), the stop sits above and gets hit in a
 * rally. Both directions test the same thing: X inherits all fingerprints of
 * B's position via `side → position side`.
 */
const DIR = (arg('dir') ?? 'long') as 'long' | 'short';
/** B's open side; S is opposite to it, X opposite to S (= same as B) */
const OPEN_SIDE: 'buy' | 'sell' = DIR === 'long' ? 'buy' : 'sell';
const OTHER_SIDE: 'buy' | 'sell' = DIR === 'long' ? 'sell' : 'buy';

if (!ACCOUNT_ID) {
  console.error(
    '必须用 --account=<uuid> 指认账户行（记忆 smoke-account-must-be-named）',
  );
  process.exit(1);
}
const found = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
  ),
});
if (found?.simulated !== true) {
  console.error('找不到该 active 模拟盘账户行；拒绝运行');
  process.exit(1);
}
// A separate constant after narrowing: closures do not see the if branch's
// narrowing
const account = found;
const userId = account.userId;
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  optionAdapterConfig(EXCHANGE),
);
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`  ·  ${m}`);
const dump = (label: string, v: unknown) =>
  console.log(`  ┄ ${label}\n${JSON.stringify(v, null, 2)}`);

/**
 * Demo-trading reads occasionally time out: retry the same read up to 3 times
 * before concluding
 */
async function retry<T>(what: string, f: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      return await f();
    } catch (e) {
      last = e;
      log(`${what} 第 ${i + 1} 次失败：${String(e).slice(0, 160)}`);
      await sleep(1500);
    }
  }
  throw last;
}

async function solPositions() {
  const pos = await retry('getPositions', () => client.getPositions('perp'));
  return pos.filter((p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0);
}
async function solHeld(): Promise<number> {
  return (await solPositions()).reduce((s, p) => s + Number(p.quantity), 0);
}
async function solTpsl() {
  return (
    (await retry('getPositionTpsl', async () =>
      client.getPositionTpsl ? client.getPositionTpsl('perp') : [],
    )) ?? []
  ).filter((t) => t.symbol === SYMBOL);
}

async function sync(label: string) {
  const out = await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });
  if (out.error) log(`同步（${label}）：error=${out.error}`);
}

/**
 * Total write-off quantity of this local order's fills (matched by fill id,
 * same basis as the fix's criterion)
 */
async function closedQtyOf(orderId: string): Promise<number> {
  const [row] = await db
    .select({ q: sql<string>`coalesce(sum(${positionLotCloses.qty}), 0)` })
    .from(positionLotCloses)
    .innerJoin(fills, eq(fills.id, positionLotCloses.closeFillId))
    .where(
      and(
        eq(positionLotCloses.exchangeAccountId, account.id),
        eq(fills.orderId, orderId),
      ),
    );
  return Number(row?.q ?? 0);
}

async function localRow(id: string) {
  return db.query.orders.findFirst({
    where: eq(orders.id, id),
    columns: {
      status: true,
      filledQuantity: true,
      reduceOnly: true,
      createdAt: true,
      exchangeAccountId: true,
    },
  });
}

async function marketOrder(
  label: string,
  side: 'buy' | 'sell',
  quantity: string,
  extra: { templateId?: string } = {},
): Promise<string> {
  const placed = await placePerpOrder(
    userId,
    {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side,
      type: 'market',
      quantity,
      marginMode: 'cross',
      leverage: LEV,
      ...extra,
    },
    { idempotencyKey: `probe-562-${label}-${started}` },
  );
  if (!('ok' in placed && placed.ok)) {
    throw new Error(`${label} 下单失败：${JSON.stringify(placed)}`);
  }
  const id = placed.result.orderId;
  mine.push(id);
  log(
    `${label}：${side} ${quantity} → 本地 ${id} / 交易所 ${placed.result.exchangeOrderId}`,
  );
  return id;
}

/**
 * Sync until the local row's filled size ≥ the expected value (accepted ≠
 * filled; the final state comes from read-back)
 */
async function waitFilled(label: string, id: string, want: number) {
  for (let i = 0; i < 12; i++) {
    await sync(`${label} 成交`);
    const r = await localRow(id);
    if (r?.exchangeAccountId !== account.id) {
      throw new Error(`${label} 落到了别的账户行上`);
    }
    if (Number(r.filledQuantity) >= want - 1e-9) {
      log(`${label} 本地 status=${r.status} filled=${r.filledQuantity}`);
      return;
    }
    await sleep(5000);
  }
  throw new Error(`${label} 等不到成交 ${want}`);
}

console.log(`=== #562 探针 ${EXCHANGE} account=${account.id} ${SYMBOL} ===\n`);
const started = Date.now();
/**
 * All local order ids placed this run (cleanup and claim results look only at
 * these)
 */
const mine: string[] = [];
let templateId: string | undefined;
let expectRemain = 0;
let verdict = '未得出';
const ids: { S?: string; X?: string; B?: string } = {};

try {
  // ── 1. Pre-check ──
  const mode = await client.getPerpPositionMode?.();
  log(`adapter 读到的持仓模式：${mode ?? '读不到'}`);
  if (mode !== 'one_way') {
    console.error('账户不是单向持仓，这个场景造不出来；拒绝运行');
    process.exit(1);
  }
  const [pos0, tpsl0, open0] = await Promise.all([
    solPositions(),
    solTpsl(),
    retry('getOpenOrders', () => client.getOpenOrders('perp')),
  ]);
  const openSol = open0.filter((o) => o.ref.symbol === SYMBOL);
  if (pos0.length || tpsl0.length || openSol.length) {
    console.error(
      `账户在 ${SYMBOL} 上不干净（仓位 ${pos0.length} / 保护腿 ${tpsl0.length} / 挂单 ${openSol.length}），拒绝运行`,
    );
    process.exit(1);
  }

  // ── 2. Persist position mode and since first ──
  await sync('立 since');
  const acc = await db.query.exchangeAccounts.findFirst({
    where: eq(exchangeAccounts.id, account.id),
    columns: { perpPositionMode: true, perpPositionModeSince: true },
  });
  log(
    `库里：perp_position_mode=${acc?.perpPositionMode} since=${acc?.perpPositionModeSince?.toISOString()}`,
  );
  if (acc?.perpPositionMode !== 'one_way' || !acc.perpPositionModeSince) {
    throw new Error(
      '同步后库里没有落下 one_way（refreshPerpPositionMode 没跑到？）',
    );
  }

  const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
  const lot = Number(meta.lotSize || meta.minTradeSize);
  const lotDp =
    String(meta.lotSize || meta.minTradeSize).split('.')[1]?.length ?? 0;
  const Q = Math.max(Number(arg('qty') ?? '1'), lot);
  const fmt = (n: number) => (n + Number.EPSILON).toFixed(lotDp);

  // ── 3. S opens the opposite position, X offsets it ──
  ids.S = await marketOrder('S 开反向仓', OTHER_SIDE, fmt(Q));
  await waitFilled('S', ids.S, Q);
  ids.X = await marketOrder('X 对冲（不勾只减仓）', OPEN_SIDE, fmt(Q));
  await waitFilled('X', ids.X, Q);
  const heldAfterX = await solHeld();
  log(`X 之后交易所 SOL 仓位：${heldAfterX}（单向持仓应已对冲为 0）`);
  if (heldAfterX > 0) {
    verdict = 'X 没有对冲掉 S（账户不是单向持仓？）';
    throw new Error(verdict);
  }
  for (let i = 0; i < 12; i++) {
    const closed = await closedQtyOf(ids.X);
    if (closed >= Q - 1e-9) {
      log(`台账：X 的成交全部落成核销行（核销 ${closed}）`);
      break;
    }
    if (i === 11) throw new Error(`台账等不到 X 的核销（${closed}/${Q}）`);
    await sleep(5000);
    await sync('等台账投影 X');
  }
  const xRow = await localRow(ids.X);
  log(
    `X 本地 reduce_only=${xRow?.reduceOnly} created_at=${xRow?.createdAt.toISOString()}（since 之后：${
      (xRow?.createdAt.getTime() ?? 0) >=
      (acc.perpPositionModeSince?.getTime() ?? Number.POSITIVE_INFINITY)
    }）`,
  );

  // ── 4. B opens with a stop-loss, manually close 2Q ──
  templateId = randomUUID();
  await db.insert(tpslTemplates).values({
    id: templateId,
    userId,
    name: `probe-562 止损 ${SL_PCT}%`,
    scope: 'perp',
    mode: 'all',
    // The rule list (#1491 phase ④): single-leg rows are refused at placement
    ...perpRuleListColumns({
      stopLoss: {
        triggerType: 'market_trigger',
        value: SL_PCT,
        execution: 'market',
      },
    }),
    isDefault: false,
    version: 1,
  });
  ids.B = await marketOrder('B 开仓带止损', OPEN_SIDE, fmt(3 * Q), {
    templateId,
  });
  await waitFilled('B', ids.B, 3 * Q);
  expectRemain = 3 * Q;
  const closed = await closePerpPosition(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    positionSide: DIR,
    marginMode: 'cross',
    execution: 'market',
    quantity: fmt(2 * Q),
  });
  log(`M 手动平 ${fmt(2 * Q)}：${JSON.stringify(closed).slice(0, 160)}`);
  await sleep(3000);
  await sync('M 之后');
  const heldAfterM = await solHeld();
  expectRemain = heldAfterM;
  log(`M 之后交易所 SOL ${DIR} 仓：${heldAfterM}（应为 ${fmt(Q)}）`);
  if (Math.abs(heldAfterM - Q) > 1e-9) {
    verdict = `手动平仓后剩余 ${heldAfterM} ≠ ${Q}，场景不成立`;
    throw new Error(verdict);
  }

  // ── 5. Tighten the stop → wait for trigger → sync and claim ──
  const pub = getPublicClient(EXCHANGE, { simulated: true });
  const tickDp = String(meta.tickSize).split('.')[1]?.length ?? 2;
  const deadline = Date.now() + WAIT_MIN * 60_000;
  let triggered = false;
  let lastAmend = 0;
  while (Date.now() < deadline) {
    if (!NO_AMEND && Date.now() - lastAmend > 60_000) {
      const leg = (await solTpsl())
        .flatMap((t) => t.legs)
        .find((l) => l.leg === 'stopLoss');
      if (!leg) {
        if ((await solHeld()) <= 0) {
          triggered = true;
          break;
        }
        verdict = '仓位还在，但读不到止损腿';
        throw new Error(verdict);
      }
      const tk = await pub.getTicker(ref);
      const last = Number(tk.last ?? tk.markPrice);
      const tight = (
        last * (DIR === 'long' ? 1 - TIGHT_PCT / 100 : 1 + TIGHT_PCT / 100)
      ).toFixed(tickDp);
      const amended = await amendPerpPositionTpsl(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        orderId: leg.orderId,
        stopLossTriggerPrice: tight,
      });
      log(
        `收紧止损到 ${tight}（现价 ${last}）：${JSON.stringify(amended).slice(0, 120)}`,
      );
      if (!('ok' in amended && amended.ok)) {
        /**
         * #566: on Bitget the leg size does not shrink with the position after
         * a manual partial close (here 3Q / Q); the product path sends the leg
         * size back unchanged → always 40725. Workaround: call the adapter
         * directly with qty clamped to the position size (measured: accepted).
         * This shot is not recorded in the amend audit; a sync right after puts
         * the new price into the sightings record — the claim's fourth
         * fingerprint source, which X and B both inherit as "seen after open",
         * so the comparison stays fair.
         */
        const held = await solHeld();
        try {
          await client.amendPositionTpsl?.({
            ref,
            orderId: leg.orderId,
            quantity: fmt(held),
            stopLoss: { triggerPrice: tight },
          });
          log(`  改走 adapter、qty 钳到仓位量 ${fmt(held)}：受理`);
          await sync('记录收紧后的目击价');
        } catch (e) {
          log(`  改走 adapter 也失败：${String(e).slice(0, 120)}`);
        }
      }
      lastAmend = Date.now();
    }
    await sleep(10_000);
    const held = await solHeld();
    process.stdout.write(
      `\r     等止损触发… 剩余仓位 ${held}（${Math.round((deadline - Date.now()) / 1000)}s）   `,
    );
    if (held <= 0) {
      triggered = true;
      break;
    }
  }
  process.stdout.write('\n');
  if (!triggered) {
    verdict = '等待窗内止损没打到';
    throw new Error(verdict);
  }
  expectRemain = 0;

  // Did another process claim first (it may not be running this code)
  const pre = await db.query.orders.findMany({
    where: and(
      eq(orders.exchangeAccountId, account.id),
      eq(orders.origin, 'exchange'),
      eq(orders.symbol, SYMBOL),
      gte(orders.createdAt, new Date(started)),
    ),
    columns: { id: true, parentOrderId: true },
  });
  if (pre.length)
    log(`⚠️ 同步前已有认领行（别的进程抢先）：${JSON.stringify(pre)}`);

  for (let i = 0; i < 6; i++) {
    await sync(`认领 ${i + 1}`);
    const got = await db.query.orders.findMany({
      where: and(
        eq(orders.exchangeAccountId, account.id),
        eq(orders.origin, 'exchange'),
        eq(orders.symbol, SYMBOL),
        gte(orders.createdAt, new Date(started)),
      ),
      columns: {
        id: true,
        exchangeOrderId: true,
        side: true,
        filledQuantity: true,
        parentOrderId: true,
        execKind: true,
        templateId: true,
      },
    });
    if (got.length) {
      dump('认领结果', { children: got, ids });
      const child = got[0];
      verdict =
        child?.parentOrderId === ids.B
          ? '✅ 止损子单认到了真主单 B'
          : child?.parentOrderId === ids.X
            ? '❌ 止损子单认到了对冲单 X（修复前的行为）'
            : `❌ 父单是 ${child?.parentOrderId ?? '无'}（既不是 B 也不是 X）`;
      break;
    }
    await sleep(8000);
  }
  if (verdict === '未得出') verdict = '止损子单没有被认领（fail-closed）';
} catch (e) {
  console.error(`\n  ✖ ${String(e)}`);
} finally {
  console.log('\n收尾（只动本次记下的东西）');
  try {
    const held = await solHeld();
    if (held <= 0) {
      log('SOL 上已无仓位');
    } else if (Math.abs(held - expectRemain) > 1e-9) {
      log(
        `⚠️ SOL 仓位 ${held} ≠ 本次预期剩余 ${expectRemain}，不是只有本次的仓——不动，人工核对`,
      );
    } else {
      const side = (await solPositions())[0]?.side;
      const c = await closePerpPosition(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        ...(side ? { positionSide: side } : {}),
        marginMode: 'cross',
        execution: 'market',
      });
      log(`平掉本次剩余 ${held}：${JSON.stringify(c).slice(0, 160)}`);
    }
  } catch (e) {
    log(`收尾平仓失败：${String(e)}`);
  }
  await sleep(3000);
  const [posEnd, tpslEnd] = await Promise.all([solPositions(), solTpsl()]);
  log(
    `收尾后 SOL：仓位 ${posEnd.length} 条 / 保护腿 ${tpslEnd.length} 组${
      tpslEnd.length ? ` ${JSON.stringify(tpslEnd)}` : ''
    }`,
  );
  if (mine.length) {
    const rows = await db.query.orders.findMany({
      where: inArray(orders.id, mine),
      columns: { id: true, status: true, filledQuantity: true },
    });
    dump('本次本地单终态', rows);
  }
  if (templateId) {
    await db
      .update(tpslTemplates)
      .set({ deletedAt: new Date() })
      .where(eq(tpslTemplates.id, templateId));
    log(`临时策略已软删 ${templateId}`);
  }
  await client.close().catch(() => {});
}
console.log(`\n=== ${EXCHANGE}：${verdict} ===`);
process.exit(0);
