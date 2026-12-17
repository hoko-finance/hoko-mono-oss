/**
 * Smoke test: **read-back verification** of perp attached TP/SL and the
 * **position-level protection leg read path**, run on real demo trading.
 *
 * Why it exists: in both read paths, the Bitget half's row field names were
 * originally **inferred** (the v3 docs only spell out the trigger type). This
 * script prints real payloads, replacing inference with measurement — which
 * has since confirmed the field names were all right, and that the
 * "single-leg" shape doesn't exist at all (with only one leg placed it still
 * returns a preset-style row, the other leg an empty string), so the code
 * that identified leg kinds by planType was deleted. If the shape changes
 * again, fix it by the printed key names.
 *
 * Safety boundaries (same rules as smoke-perp-gone-settle):
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - Only places **limit buys at 60% of the current price**, which can't fill
 *   and won't change any position;
 * - Every step cancels what it placed when done, with a fallback in finally;
 * - Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-tpsl-attach.ts
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { stepDecimals } from '@hoko/schemas';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  cancelPerpOrder,
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { perpRuleListColumns } from './lib/rule-list-template';

const { exchangeAccounts, orders, tpslTemplates } = schema;
const EXCHANGE = 'bitget' as const;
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
/**
 * Phase 2 needs a **real fill** to get a sample of position-level tpsl rows:
 * on an unfilled resting limit order, preset protection is only an order
 * attribute on Bitget and won't appear in unfilled-strategy-orders (phase 1
 * measured type=tpsl as always 0 rows).
 *
 * So it's off by default and only runs with an explicit `--fill`. It will:
 * market-buy the **minimum orderable quantity** → read protection legs →
 * cancel the protection legs added this run → close the same quantity. All on
 * demo trading, printing positions before and after for checking. Off by
 * default because it really does move positions, even if only on demo
 * trading, even if it closes them back.
 */
const FILL = process.argv.includes('--fill');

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
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户`);
  process.exit(1);
}
// Redundant assertion: the where above already restricts this, but this line
// is the last gate for "never run on live"
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} ===\n`);

// —— Strategy template: single-shot TP/SL (staged / trailing / breakeven are
// fail-closed on the perp side and can't be placed) ——
let template = await db.query.tpslTemplates.findFirst({
  where: and(
    eq(tpslTemplates.userId, userId),
    eq(tpslTemplates.scope, 'perp'),
    eq(tpslTemplates.name, 'smoke 单发 tpsl'),
    // A row from before #1491 phase ④ (single legs) is refused at placement:
    // create a rule-list one beside it
    isNotNull(tpslTemplates.rules),
  ),
});
if (!template) {
  [template] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name: 'smoke 单发 tpsl',
      scope: 'perp',
      mode: 'all',
      // The rule list (#1491 phase ④), the same strategy
      ...perpRuleListColumns({
        takeProfit: {
          triggerType: 'market_trigger',
          value: '10',
          execution: 'market',
        },
        stopLoss: {
          triggerType: 'market_trigger',
          value: '5',
          execution: 'market',
        },
      }),
    })
    .returning();
}
if (!template) {
  console.error('模板创建失败');
  process.exit(1);
}
/**
 * A template declaring only an SL. Its sole reason to exist: answering "does
 * Bitget's tpsl row have a **single-leg** shape" — the code in
 * groupBitgetTpslOrders identifying leg kinds by planType/strategyType was
 * inferred. If with only one leg placed the exchange still returns a
 * preset-style row (the other field left empty), that code is dead code that
 * can never run and should be deleted rather than kept as "defense".
 */
let slOnly = await db.query.tpslTemplates.findFirst({
  where: and(
    eq(tpslTemplates.userId, userId),
    eq(tpslTemplates.scope, 'perp'),
    eq(tpslTemplates.name, 'smoke 仅止损'),
    isNotNull(tpslTemplates.rules),
  ),
});
if (!slOnly) {
  [slOnly] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name: 'smoke 仅止损',
      scope: 'perp',
      mode: 'all',
      ...perpRuleListColumns({
        stopLoss: {
          triggerType: 'market_trigger',
          value: '6',
          execution: 'market',
        },
      }),
    })
    .returning();
}
console.log(
  `策略模板 ${template.id} v${template.version}（止盈 +10% / 止损 -5%）\n单腿模板 ${slOnly?.id}（仅止损 -6%）\n`,
);

// —— Order params: limit buy at 60% of the current price, can't fill ——
const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
// stepDecimals rather than counting digits after '.': ticks like 1e-7 become
// scientific notation via String() and count as 0 digits
const dp = stepDecimals(meta.tickSize);
const price = (
  Math.floor((mark * 0.6) / meta.tickSize) * meta.tickSize
).toFixed(dp);
const lot = meta.lotSize || meta.minTradeSize;
const lotDp = stepDecimals(lot);
const qty = (
  Math.max(meta.minTradeSize, Math.ceil(7 / Number(price) / lot) * lot) +
  Number.EPSILON
).toFixed(lotDp);
console.log(
  `挂 buy ${qty} @${price}（mark=${mark}，名义额约 ${(Number(qty) * Number(price)).toFixed(2)} USDT，成交不了）\n`,
);

const credentials = decryptCredentials<ExchangeCredentials>(account);
const client = getAdapter(EXCHANGE).createPrivateClient(credentials);
/**
 * The adapter's signed GET is a private method; the smoke script borrows it
 * as is rather than copying the auth logic
 */
const rawGet = (
  client as unknown as {
    get: (p: string, q?: Record<string, string>) => Promise<unknown>;
  }
).get.bind(client);

/**
 * v3 GETs come in three shapes: bare array, `{list:[...]}`, and **bare
 * object** (order-info is this one). The first version only recognized the
 * first two and printed order-info's echo as "0 rows" — nearly leading to the
 * opposite conclusion that "the field names were inferred wrong", when in
 * fact readBitgetPresetTpslEcho recognized it just fine.
 */
function dumpRows(label: string, data: unknown): void {
  const arr = Array.isArray(data)
    ? data
    : Array.isArray((data as { list?: unknown[] } | null)?.list)
      ? (data as { list: unknown[] }).list
      : data && typeof data === 'object'
        ? [data]
        : [];
  console.log(`  ${label}: ${arr.length} 行`);
  for (const r of arr.slice(0, 3)) {
    console.log(`      keys: ${Object.keys(r as object).join(',')}`);
    console.log(`      row : ${JSON.stringify(r)}`);
  }
}

let exchangeOrderId: string | undefined;
/**
 * Protection leg ids added in phase 2 (a set difference; never touches the
 * user's existing ones) and the filled qty, for cleanup
 */
let newLegIds: string[] = [];
let addedQty: string | undefined;
try {
  console.log('【1】带策略下单 → 走完整 placePerpOrder（含回读核实）');
  const placed = await placePerpOrder(userId, {
    idempotencyKey: `smoke-tpsl-${Date.now()}`,
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'limit',
    price,
    quantity: qty,
    marginMode: 'cross',
    templateId: template.id,
  });
  if ('error' in placed) {
    console.log(`  ❌ 下单被拒：${JSON.stringify(placed)}`);
    process.exit(1);
  }
  exchangeOrderId = placed.result.exchangeOrderId;
  console.log(`  下单成功 exchangeOrderId=${exchangeOrderId}`);
  console.log(`  回执 tpsl=${JSON.stringify(placed.result.tpsl)}`);
  const legs = placed.result.tpsl?.attached ?? [];
  check('回执带出两条腿', legs.length === 2, `${legs.length} 条`);

  console.log('\n【2】order-info 原始报文（回读核实的字段名依据）');
  const info = await rawGet('/api/v3/trade/order-info', {
    category: 'USDT-FUTURES',
    orderId: exchangeOrderId,
  });
  dumpRows('order-info', info);
  const registered = legs.map((l) => `${l.leg}=${l.registered ?? '未核实'}`);
  console.log(`  核实结果：${registered.join(' ')}`);
  check(
    '核实结果不是「确认未登记」（false 意味着保护真的没挂上）',
    legs.every((l) => l.registered !== false),
    registered.join(' '),
  );

  console.log('\n【3】unfilled-strategy-orders 两种 type 的原始报文');
  dumpRows(
    'type=tpsl',
    await rawGet('/api/v3/trade/unfilled-strategy-orders', {
      category: 'USDT-FUTURES',
      type: 'tpsl',
      limit: '20',
    }),
  );
  dumpRows(
    'type=trigger',
    await rawGet('/api/v3/trade/unfilled-strategy-orders', {
      category: 'USDT-FUTURES',
      type: 'trigger',
      limit: '20',
    }),
  );

  console.log('\n【4】getPositionTpsl（本次改动的读路径）');
  const groups = await client.getPositionTpsl?.('perp');
  console.log(`  ${JSON.stringify(groups)}`);
  check(
    'getPositionTpsl 没抛（抛=解析不出，会整体降级为未知）',
    groups !== undefined,
  );

  if (!FILL) {
    console.log(
      '\n【5】跳过（加 --fill 才跑）：仓位级 tpsl 行样本需要一笔真成交',
    );
  } else {
    /**
     * Run one round of "market fill → read position-level protection legs".
     * Once per template:
     * - two-leg template → gets the preset-style two-leg row;
     * - SL-only template → **answers whether the single-leg shape exists**.
     *   If the exchange still returns preset-style (takeProfit field left
     *   empty), the planType leg-kind code in groupBitgetTpslOrders is dead
     *   code that never runs and should be deleted.
     */
    async function fillRound(label: string, templateId: string): Promise<void> {
      console.log(`\n  —— ${label} ——`);
      const preIds = new Set(
        (await client.getPositionTpsl?.('perp'))?.flatMap((g) =>
          g.legs.map((l) => l.orderId),
        ) ?? [],
      );
      /**
       * Size by **notional**, not the minimum order qty: both exchanges also
       * have a "minimum order value" gate (Bitget 45110 less than the
       * minimum amount 5 USDT). On BTC the minimum qty alone clears it, but
       * on low-priced contracts like DOGE (`--symbol`) the minimum qty is
       * worth only a few dimes, the whole market order gets rejected, and
       * phase 2 effectively never runs (same basis as qtyFor in
       * smoke-perp-tpsl-amend).
       */
      const mktQty = (
        Math.max(meta.minTradeSize, Math.ceil(7 / mark / lot) * lot) +
        Number.EPSILON
      ).toFixed(lotDp);
      const filled = await placePerpOrder(userId, {
        idempotencyKey: `smoke-tpsl-mkt-${label}-${Date.now()}`,
        exchange: EXCHANGE,
        symbol: SYMBOL,
        side: 'buy',
        type: 'market',
        quantity: mktQty,
        marginMode: 'cross',
        templateId,
      });
      if ('error' in filled) {
        // Counted as a failure: previously it was only printed, not counted —
        // phase 2 ran nothing and the summary still said "0 failures"
        check('市价单受理', false, JSON.stringify(filled));
        return;
      }
      addedQty = (Number(addedQty ?? 0) + Number(mktQty)).toFixed(lotDp);
      console.log(
        `  市价买入 ${mktQty} 成交，回执 tpsl=${JSON.stringify(filled.result.tpsl)}`,
      );
      // The exchange converts presets into position-level algo orders with a
      // beat of delay; reading too early comes back empty-handed
      await new Promise((r) => setTimeout(r, 2500));

      dumpRows(
        'type=tpsl 真实行',
        await rawGet('/api/v3/trade/unfilled-strategy-orders', {
          category: 'USDT-FUTURES',
          type: 'tpsl',
          limit: '20',
        }),
      );
      const after = await client.getPositionTpsl?.('perp');
      console.log(`  getPositionTpsl → ${JSON.stringify(after)}`);
      check(
        `${label}：getPositionTpsl 解析出了保护腿（空 = 字段名没对上，会整体降级为未知）`,
        !!after?.length,
        `${after?.length ?? 0} 组`,
      );
      // Dedupe: **both legs share the same orderId** (confirmed by
      // measurement); without dedupe the same id is cancelled twice and the
      // second is bound to hit 25575 "strategy does not exist"
      newLegIds = [
        ...new Set([
          ...newLegIds,
          ...(after ?? [])
            .flatMap((g) => g.legs.map((l) => l.orderId))
            .filter((id) => !preIds.has(id)),
        ]),
      ];
    }

    console.log('\n【5】市价成交（带策略）→ 取仓位级 tpsl 行样本');
    const before = await client.getPositions('perp');
    console.log(
      `  成交前仓位：${before.map((p) => `${p.ref.symbol} ${p.side} ${p.quantity}`).join(' | ') || '（无）'}`,
    );
    await fillRound('双腿（止盈+止损）', template.id);
    if (slOnly) await fillRound('单腿（仅止损）', slOnly.id);
  }

  /**
   * [6] Sync-side **re-verification**.
   *
   * registered must be erased by hand to recreate the window, otherwise it's
   * a no-op: the phase 1 order was verified successfully at placement, so a
   * sync scan has nothing to do (same rationale as reopenLocal in
   * smoke-perp-gone-settle — close-out logic can only be tested in "a state
   * that should be closed out").
   *
   * This window isn't hypothetical: measured, the post-order read-back
   * **really does time out** (4s cap; one in three hit it), leaving both legs
   * unverified. Without this re-verification that order would stay unverified
   * forever, and on the panel "核实通过" (Verified) and "never verified" look
   * exactly the same.
   */
  console.log('\n【6】同步侧补核实（手工抹掉 registered 重建窗口）');
  const localRow = await db.query.orders.findFirst({
    where: and(
      eq(orders.userId, userId),
      eq(orders.exchangeOrderId, exchangeOrderId),
    ),
  });
  const frozen = (localRow?.raw as { tpsl?: Record<string, unknown>[] } | null)
    ?.tpsl;
  if (!localRow || !frozen?.length) {
    console.log('  ⚠️ 跳过：这张单没有冻结的保护腿');
  } else {
    await db
      .update(orders)
      .set({
        raw: sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify({
          tpsl: frozen.map(({ registered: _drop, ...rest }) => rest),
        })}::jsonb`,
      })
      .where(eq(orders.id, localRow.id));
    console.log('  已抹掉 registered，跑同步…');
    await syncPerpActivity(userId, EXCHANGE, { force: true });
    const after = await db.query.orders.findFirst({
      where: eq(orders.id, localRow.id),
    });
    const legs =
      (after?.raw as { tpsl?: { leg: string; registered?: boolean }[] } | null)
        ?.tpsl ?? [];
    console.log(`  同步后 tpsl=${JSON.stringify(legs)}`);
    check(
      '同步把未核实的腿补核实了',
      legs.length > 0 && legs.every((l) => l.registered === true),
      legs.map((l) => `${l.leg}=${l.registered ?? '未核实'}`).join(' '),
    );
  }
} finally {
  if (exchangeOrderId) {
    console.log('\n【清理】撤单');
    const r = await cancelPerpOrder(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: exchangeOrderId,
    });
    console.log(`  ${JSON.stringify(r)}`);
    const row = await db.query.orders.findFirst({
      where: and(
        eq(orders.userId, userId),
        eq(orders.exchangeOrderId, exchangeOrderId),
      ),
    });
    check('本地行已收口为 canceled', row?.status === 'canceled', row?.status);
  }
  // Cancel protection legs before closing: the other way round, the leg is
  // still resting at the moment of closing and may be left on the account by
  // the exchange as an orphan order (and since this run created it, this run
  // must clean it up)
  for (const id of newLegIds) {
    try {
      await (
        client as unknown as {
          post: (p: string, b: unknown) => Promise<unknown>;
        }
      ).post.call(client, '/api/v3/trade/cancel-strategy-order', {
        orderId: id,
      });
      console.log(`  已撤销本次新增的保护腿 ${id}`);
    } catch (e) {
      console.log(
        `  ⚠️ 保护腿 ${id} 撤销失败，请手动检查：${e instanceof Error ? e.message : e}`,
      );
    }
  }
  if (addedQty) {
    console.log('【清理】把市价买入的数量平回去');
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: 'long',
      marginMode: 'cross',
      execution: 'market',
      quantity: addedQty,
    });
    console.log(`  ${JSON.stringify(r).slice(0, 300)}`);
  }
  // The final read has its own error guard: the cleanup actions (cancel
  // orders / cancel legs / close) are all done; this last bit is only printed
  // for humans. Letting its network jitter throw the whole script would bury
  // the "cleanup succeeded" conclusion along with it — measured: hit an
  // ECONNRESET once; the close was clearly filled, yet only a stack trace was
  // left on screen.
  try {
    const restored = await client.getPositions('perp');
    console.log(
      `  收尾仓位：${restored.map((p) => `${p.ref.symbol} ${p.side} ${p.quantity}`).join(' | ') || '（无）'}`,
    );
  } catch (e) {
    console.log(
      `  ⚠️ 收尾仓位读取失败（不影响上面的清理结果，用 diag-position-tpsl.ts 复核）：${e instanceof Error ? e.message : e}`,
    );
  }
  await client.close().catch(() => {});
}

console.log(`\n结果：${pass} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
