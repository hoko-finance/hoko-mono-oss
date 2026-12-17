/**
 * Probe: Issue #556 — **after a perp limit order partially fills and the
 * remainder is canceled, is the SL attached to the order still alive on the
 * exchange side**; if so, can the child order it triggers be claimed back to
 * that parent order.
 *
 * The candidate set for claiming a parent (attachedParents in claim-orders.ts)
 * only takes `status ∈ {filled, partiallyFilled}`. A parent whose remainder
 * was canceled after a partial fill lands locally as `canceled`
 * (settleGonePerpOrder closes it out with the real filledQuantity after
 * checking back) — if the attached leg still protects the filled part of the
 * position, the fourth key can't find it. Neither mirrored doc set covers
 * this lifecycle (OKX only has one sentence, "when the order is fully filled,
 * the attached algo orders are placed"), so it can only be measured.
 *
 * ## Steps (all via product paths; local rows have the same shape as prod)
 * 1. Precheck: the named account has no position / resting order / protection
 *    leg on SOL (Bitget presets are position-level with no id pointing back to
 *    the parent, so existing legs would make step 3 unable to tell whose is
 *    whose);
 * 2. Temporary strategy (a single market SL only) + a `placePerpOrder` limit
 *    order taking the opposite best level, size 1.2× that level (see the
 *    comment at the order site for why IOC is the default);
 * 3. Remainder canceled (IOC: by the exchange / `--mode=gtc`: by
 *    `cancelPerpOrder`), read back: exchange order details, raw payloads of
 *    live protection legs, `getPositionTpsl`, position, local row status /
 *    filledQuantity;
 * 4. Leg still there: use `amendPerpPositionTpsl` (product path, leaves an
 *    amend audit) to tighten the SL right next to last price, wait for the
 *    exchange to hit it, run `syncPerpActivity(force)` + one claim shot, and
 *    see whether the child order was claimed to this parent.
 *
 * ## Safety boundary
 * - Runs only on account rows with `simulated=true` that are explicitly named;
 *   instrument hard-coded to SOL-USDT-PERP (BTC has positions and plan orders
 *   not from this platform; ETH is in use by another session);
 * - Cleanup touches only what this run recorded: this run's parent order id,
 *   the position matching this run's fill size (closed only after checking
 *   position size == this run's fill size; on mismatch it does nothing and
 *   only warns), and this run's temporary strategy (soft-deleted);
 * - Never prints key material.
 *
 * Usage:
 *   cd apps/api && bun --env-file=../../.env run scripts/probe-556-partial-cancel-attached.ts \
 *     okx|bitget --account=<uuid> [--mode=ioc|gtc] [--side=buy|sell] [--qty=50|--mult=1.2] [--lev=10] [--sl-pct=1] [--tight-pct=0.08] \
 *     [--max-notional=60000] [--wait-min=12] [--no-trigger]
 *   Rerun only step 4's sync + claim (A/B on the same child order before and
 *   after a fix):
 *     … okx|bitget --account=<uuid> --reclaim=<local parent order id>
 */

import { randomUUID } from 'node:crypto';
import { schema } from '@hoko/db';
import type { ExchangeCredentials } from '@hoko/exchange-adapters';
import { getAdapter } from '@hoko/exchange-adapters';
import { and, desc, eq, gte } from 'drizzle-orm';
import { claimExchangeOrders } from '../src/lib/claim-orders';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { optionAdapterConfig } from '../src/lib/option-order';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  cancelPerpOrder,
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { amendPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import { perpRuleListColumns } from './lib/rule-list-template';

const { exchangeAccounts, orders, tpslTemplates } = schema;

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const EXCHANGE = (process.argv[2] ?? 'okx') as 'okx' | 'bitget';
const SYMBOL = 'SOL-USDT-PERP';
const INST =
  EXCHANGE === 'okx'
    ? { instId: 'SOL-USDT-SWAP' }
    : { symbol: 'SOLUSDT', category: 'USDT-FUTURES' };
const ACCOUNT_ID = arg('account');
const SL_PCT = arg('sl-pct') ?? '1';
const TIGHT_PCT = Number(arg('tight-pct') ?? '0.08');
const MAX_NOTIONAL = Number(arg('max-notional') ?? '60000');
const WAIT_MIN = Number(arg('wait-min') ?? '12');
const NO_TRIGGER = process.argv.includes('--no-trigger');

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
  console.error('找不到该 active 模拟盘账户行；拒绝运行');
  process.exit(1);
}
const userId = account.userId;
const client = getAdapter(EXCHANGE).createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  optionAdapterConfig(EXCHANGE),
);
/**
 * The adapter's signed GET is a private method; the probe borrows it as is
 * rather than copying the auth logic
 */
const rawGet = (
  client as unknown as {
    get: (p: string, q?: Record<string, string>) => Promise<unknown>;
  }
).get.bind(client);
const ref = { exchange: EXCHANGE, marketType: 'perp' as const, symbol: SYMBOL };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`  ·  ${m}`);
const dump = (label: string, v: unknown) =>
  console.log(`  ┄ ${label}\n${JSON.stringify(v, null, 2)}`);

/**
 * OKX demo trading often returns 50004 timeouts: retry the same read up to 3
 * times before concluding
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

async function solPosition() {
  const pos = await retry('getPositions', () => client.getPositions('perp'));
  return pos.filter((p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0);
}
async function solTpsl() {
  return (
    (await retry('getPositionTpsl', async () =>
      client.getPositionTpsl ? client.getPositionTpsl('perp') : [],
    )) ?? []
  ).filter((t) => t.symbol === SYMBOL);
}

/**
 * Raw exchange payloads: parent order details + live protection legs (this
 * instrument) + protection leg history
 */
async function rawReadback(exOrderId: string, label: string) {
  console.log(`\n  【回读 ${label}】`);
  if (EXCHANGE === 'okx') {
    const ord = await retry('okx order', () =>
      rawGet('/api/v5/trade/order', { instId: INST.instId!, ordId: exOrderId }),
    );
    const o = (Array.isArray(ord) ? ord[0] : ord) as Record<string, unknown>;
    dump('okx /trade/order（节选）', {
      state: o?.state,
      sz: o?.sz,
      accFillSz: o?.accFillSz,
      attachAlgoClOrdId: o?.attachAlgoClOrdId,
      attachAlgoOrds: o?.attachAlgoOrds,
      linkedAlgoOrd: o?.linkedAlgoOrd,
    });
    const pending = await retry('okx algo pending', () =>
      rawGet('/api/v5/trade/orders-algo-pending', {
        ordType: 'conditional,oco',
        instType: 'SWAP',
        instId: INST.instId!,
      }),
    );
    dump(
      'okx /orders-algo-pending（conditional,oco / SOL）',
      (pending as Record<string, unknown>[]).map((r) => ({
        algoId: r.algoId,
        algoClOrdId: r.algoClOrdId,
        ordType: r.ordType,
        state: r.state,
        sz: r.sz,
        side: r.side,
        posSide: r.posSide,
        reduceOnly: r.reduceOnly,
        closeFraction: r.closeFraction,
        slTriggerPx: r.slTriggerPx,
        tpTriggerPx: r.tpTriggerPx,
        cTime: r.cTime,
      })),
    );
  } else {
    const ord = await retry('bitget order-info', () =>
      rawGet('/api/v3/trade/order-info', {
        category: INST.category!,
        orderId: exOrderId,
      }),
    );
    const o = (Array.isArray(ord) ? ord[0] : ord) as Record<string, unknown>;
    dump('bitget /trade/order-info（节选）', {
      orderStatus: o?.orderStatus,
      qty: o?.qty,
      cumExecQty: o?.cumExecQty,
      takeProfit: o?.takeProfit,
      stopLoss: o?.stopLoss,
      tpslType: o?.tpslType,
      cancelReason: o?.cancelReason,
    });
    const pending = await retry('bitget strategy pending', () =>
      rawGet('/api/v3/trade/unfilled-strategy-orders', {
        category: INST.category!,
        type: 'tpsl',
      }),
    );
    const rows = (
      Array.isArray(pending)
        ? pending
        : ((pending as { list?: unknown[] } | null)?.list ?? [])
    ) as Record<string, unknown>[];
    dump(
      'bitget /unfilled-strategy-orders（tpsl / SOL）',
      rows.filter((r) => r.symbol === INST.symbol),
    );
  }
  dump('adapter getPositionTpsl（SOL）', await solTpsl());
  dump(
    'adapter getPositions（SOL）',
    (await solPosition()).map((p) => ({
      side: p.side,
      quantity: p.quantity,
      entry: p.entryPrice,
    })),
  );
}

/**
 * Second half of step 4: run two rounds of product sync (force) + one extra
 * claim shot, and report whom that SL child order was claimed to.
 * `--reclaim=<local parent order id>` runs only this part — comparing the
 * **same** triggered child order before and after a fix (the pre-fix round
 * already ran claim without a match, so the child row doesn't exist and it
 * can be redone as is).
 */
async function syncClaimAndReport(parentId: string, since: number) {
  for (let i = 0; i < 2; i++) {
    const out = await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account.id,
    });
    if (out.error) log(`同步 ${i + 1}：error=${out.error}`);
    await sleep(3000);
  }
  await claimExchangeOrders(
    (await db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, account.id),
    })) ?? account,
    client,
    'perp',
  );
  // Prefer a child claimed to this parent; otherwise take the newest
  // placed-on-behalf child in the window (to see whom it was claimed to)
  const child =
    (await db.query.orders.findFirst({
      where: and(
        eq(orders.exchangeAccountId, account.id),
        eq(orders.parentOrderId, parentId),
      ),
    })) ??
    (await db.query.orders.findFirst({
      where: and(
        eq(orders.exchangeAccountId, account.id),
        eq(orders.origin, 'exchange'),
        eq(orders.symbol, SYMBOL),
        gte(orders.createdAt, new Date(since)),
      ),
      orderBy: desc(orders.createdAt),
    }));
  const parent = await db.query.orders.findFirst({
    where: eq(orders.id, parentId),
    columns: { status: true, filledQuantity: true },
  });
  dump('子单认领结果', {
    child: child
      ? {
          id: child.id,
          exchangeOrderId: child.exchangeOrderId,
          side: child.side,
          filledQuantity: child.filledQuantity,
          parentOrderId: child.parentOrderId,
          execKind: child.execKind,
          templateId: child.templateId,
        }
      : null,
    expectedParent: parentId,
    parentRow: parent,
  });
  console.log(
    `\n  ▶ 认领：${
      child?.parentOrderId === parentId
        ? '✅ 认到了本次主单'
        : child
          ? `❌ 认领了子单但父单不对（${child.parentOrderId ?? '无'}）`
          : '❌ 子单没有被认领'
    }`,
  );
}

const RECLAIM = arg('reclaim');
if (RECLAIM) {
  const p = await db.query.orders.findFirst({
    where: and(
      eq(orders.id, RECLAIM),
      eq(orders.exchangeAccountId, account.id),
    ),
    columns: { createdAt: true },
  });
  if (!p) {
    console.error('--reclaim 指的主单不在这个账户行上');
    process.exit(1);
  }
  console.log(
    `=== #556 重跑认领 ${EXCHANGE} account=${account.id} parent=${RECLAIM} ===`,
  );
  await syncClaimAndReport(RECLAIM, p.createdAt.getTime());
  await client.close().catch(() => {});
  process.exit(0);
}

console.log(`=== #556 探针 ${EXCHANGE} account=${account.id} ${SYMBOL} ===\n`);
const started = Date.now();
let templateId: string | undefined;
let localOrderId: string | undefined;
let exOrderId: string | undefined;
let filledQty = 0;
let side: 'buy' | 'sell' = 'buy';
let positionOpen = false;
let verdict = '未得出';

try {
  // ── 1. Precheck ──
  const [pos0, tpsl0, open0] = await Promise.all([
    solPosition(),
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

  // ── 2. Temporary strategy + limit order to produce a partial fill ──
  templateId = randomUUID();
  await db.insert(tpslTemplates).values({
    id: templateId,
    userId,
    name: `probe-556 止损 ${SL_PCT}%`,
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
  log(`临时策略 ${templateId}（止损 −${SL_PCT}%，市价执行）`);

  const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
  const lot = meta.lotSize || meta.minTradeSize;
  const lotDp = String(lot).split('.')[1]?.length ?? 0;
  const pub = getPublicClient(EXCHANGE, { simulated: true });
  const forced = arg('side') as 'buy' | 'sell' | undefined;
  const mult = Number(arg('mult') ?? '1.2');
  /**
   * Wait for a thin enough best level: on demo trading SOL's best level jumps
   * between tens and hundreds of SOL; size is a multiple of the level, so
   * when the level is thick the notional would exceed --max-notional. Waits
   * at most 60s.
   */
  let lvlPx = '';
  let lvlSz = '';
  for (let i = 0; i < 30; i++) {
    const book = await pub.getOrderBook(ref, 5);
    const ask = book.asks[0];
    const bid = book.bids[0];
    if (!ask || !bid) throw new Error('盘口为空');
    // Take the side whose best level has less resting size: smaller notional
    side = forced ?? (Number(ask[1]) <= Number(bid[1]) ? 'buy' : 'sell');
    [lvlPx, lvlSz] = (side === 'buy' ? ask : bid).map(String) as [
      string,
      string,
    ];
    if (Number(lvlSz) * mult * Number(lvlPx) <= MAX_NOTIONAL) break;
    await sleep(2000);
  }
  /**
   * **How to produce "partial fill, remainder canceled" on demo trading** —
   * learned from two measured runs:
   *
   * - "Limit = opposite best level, size > that level" as GTC: fills come back
   *   first as taker eating the level (OKX measured 83.36 @121.22
   *   execType=T); the remainder rests on the book for **under a second**
   *   before demo trading's market-maker bot eats it all at the same price
   *   (250.08 execType=M) — by the polling read-back it's already filled;
   * - Resting on our own best level as maker waiting to be hit: once price
   *   crosses, the whole order fills, on both exchanges.
   *
   * So the default is **IOC** (`--mode=ioc`): eat opposite orders ≤ the order
   * price, the exchange cancels the remainder on the spot, and the terminal
   * state is `canceled + filled size > 0` — exactly the #545 / #556 shape, and
   * the remainder never gets a chance to be eaten by the bot. `--mode=gtc` is
   * "place GTC then cancel immediately", racing the bot; only if it wins does
   * it take the manual-cancel-remainder path.
   */
  const MODE = (arg('mode') ?? 'ioc') as 'ioc' | 'gtc';
  /**
   * Size: IOC's remainder is canceled on the spot, so the extra only needs to
   * cover the level thickening between reading the book and matching;
   * default 1.2×. gtc races the bot, so size doesn't matter. Demo trading's
   * best level is often hundreds of SOL; notional is capped by
   * --max-notional and margin tuned by --lev.
   */
  const qtyNum = arg('qty')
    ? Number(arg('qty'))
    : Math.max(
        Math.ceil((Number(lvlSz) * mult) / lot) * lot,
        Number(lvlSz) + lot,
      );
  const qty = (qtyNum + Number.EPSILON).toFixed(lotDp);
  const notional = qtyNum * Number(lvlPx);
  log(
    `${MODE} ${side} 限价 ${lvlPx} × ${qty}（对手一档 ${lvlSz}，名义额 ≈ ${notional.toFixed(0)} USDT）`,
  );
  if (notional > MAX_NOTIONAL) {
    throw new Error(
      `名义额超过 --max-notional=${MAX_NOTIONAL}，换时机或调参再跑`,
    );
  }

  const placed = await placePerpOrder(
    userId,
    {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      side,
      type: 'limit',
      price: String(lvlPx),
      quantity: qty,
      ...(MODE === 'ioc' ? { timeInForce: 'ioc' as const } : {}),
      marginMode: 'cross',
      leverage: Number(arg('lev') ?? '10'),
      templateId,
    },
    { idempotencyKey: `probe-556-${EXCHANGE}-${started}` },
  );
  if (!('ok' in placed && placed.ok)) {
    throw new Error(`下单失败：${JSON.stringify(placed)}`);
  }
  localOrderId = placed.result.orderId;
  exOrderId = placed.result.exchangeOrderId;
  positionOpen = true; // conservative: there may already be fills
  if (!exOrderId) throw new Error('回执没有交易所订单 id');

  // ── 3. Cancel the remainder (product path) — gtc cancels right away; for
  // ioc the exchange cancels, here we only close out the local row ──
  if (MODE === 'gtc') {
    const canceled = await cancelPerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: exOrderId,
    });
    log(`立刻撤余量：${JSON.stringify(canceled)}`);
  }
  log(`本地 ${localOrderId} / 交易所 ${exOrderId}`);
  dump('回执 tpsl.attached', placed.result.tpsl?.attached);
  const st = await retry('getOrder', () =>
    client.getOrder(ref, { orderId: exOrderId }),
  );
  log(`主单终态 ${st.status}，成交 ${st.filledQuantity} / ${st.quantity}`);
  // Record this run's fill size first: if any step below throws, cleanup
  // checks the position against it
  filledQty = Number(st.filledQuantity);
  if (st.status === 'filled') {
    verdict = '整单成交，没造出部分成交——重跑';
    throw new Error(verdict);
  }
  if (!(filledQty > 0)) {
    verdict = '一张都没成交（盘口已走开）——重跑';
    throw new Error(verdict);
  }
  if (MODE === 'ioc') {
    // Product-path terminal close-out for IOC: the same settleGonePerpOrder
    // as cancel
    const c = await cancelPerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: exOrderId,
    });
    log(`按本次 id 收口本地行（预期 order_gone）：${JSON.stringify(c)}`);
  }
  const row = await db.query.orders.findFirst({
    where: eq(orders.id, localOrderId),
    columns: { status: true, filledQuantity: true, exchangeAccountId: true },
  });
  log(
    `本地行 status=${row?.status} filledQuantity=${row?.filledQuantity} account=${row?.exchangeAccountId}`,
  );
  if (row?.exchangeAccountId !== account.id) {
    throw new Error('下单落到了别的账户行上，下面的回读不作数');
  }

  await sleep(2000);
  await rawReadback(exOrderId, '撤单后 2s');
  await sleep(8000);
  await rawReadback(exOrderId, '撤单后 10s');

  const legs = await solTpsl();
  const slLeg = legs.flatMap((t) => t.legs).find((l) => l.leg === 'stopLoss');
  if (!slLeg) {
    verdict = '主单余量撤掉后，交易所侧没有存活的附带止损';
    console.log(`\n  ▶ 结论：${verdict}`);
  } else {
    verdict = `附带止损存活（orderId=${slLeg.orderId} trigger=${slLeg.triggerPrice} qty=${slLeg.quantity ?? '-'}）`;
    console.log(`\n  ▶ 结论：${verdict}`);

    if (!NO_TRIGGER) {
      // ── 4. Tighten SL → wait for trigger → sync → claim ──
      const tk = await getPublicClient(EXCHANGE, { simulated: true }).getTicker(
        ref,
      );
      const last = Number(tk.last ?? tk.markPrice);
      const tickDp = String(meta.tickSize).split('.')[1]?.length ?? 2;
      const tight = (
        side === 'buy'
          ? last * (1 - TIGHT_PCT / 100)
          : last * (1 + TIGHT_PCT / 100)
      ).toFixed(tickDp);
      const amended = await amendPerpPositionTpsl(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        orderId: slLeg.orderId,
        stopLossTriggerPrice: tight,
      });
      log(
        `收紧止损到 ${tight}（现价 ${last}）：${JSON.stringify(amended).slice(0, 200)}`,
      );

      const deadline = Date.now() + WAIT_MIN * 60_000;
      let triggered = false;
      while (Date.now() < deadline) {
        await sleep(15_000);
        const held = (await solPosition()).reduce(
          (s, p) => s + Number(p.quantity),
          0,
        );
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
        log('等待窗内没打到（行情顺风/太平）——换 --side 重跑');
      } else {
        positionOpen = false;
        await syncClaimAndReport(localOrderId, started);
      }
    }
  }
} catch (e) {
  console.error(`\n  ✖ ${String(e)}`);
} finally {
  console.log('\n收尾（只动本次记下的东西）');
  if (exOrderId) {
    // If the remainder is still resting (mid-run exception) cancel by this
    // run's id; if already terminal it returns order_gone, harmless
    const c = await cancelPerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: exOrderId,
    }).catch((e) => ({ error: String(e) }));
    log(`按本次 id 撤主单：${JSON.stringify(c).slice(0, 120)}`);
  }
  if (positionOpen || filledQty > 0) {
    const held = await solPosition();
    const total = held.reduce((s, p) => s + Number(p.quantity), 0);
    const mine = filledQty;
    if (total <= 0) {
      log('SOL 上已无仓位');
    } else if (!(mine > 0) || Math.abs(total - mine) > 1e-9) {
      log(
        `⚠️ SOL 仓位 ${total} ≠ 本次成交 ${mine}，不是只有本次的仓——不动，人工核对`,
      );
    } else {
      const closed = await closePerpPosition(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        positionSide: side === 'buy' ? 'long' : 'short',
        marginMode: 'cross',
        execution: 'market',
      }).catch((e) => ({ error: String(e) }));
      log(`平掉本次成交 ${mine}：${JSON.stringify(closed).slice(0, 160)}`);
    }
  }
  await sleep(3000);
  const [posEnd, tpslEnd] = await Promise.all([solPosition(), solTpsl()]);
  log(
    `收尾后 SOL：仓位 ${posEnd.length} 条 / 保护腿 ${tpslEnd.length} 组${
      tpslEnd.length ? ` ${JSON.stringify(tpslEnd)}` : ''
    }`,
  );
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
