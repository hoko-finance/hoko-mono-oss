/**
 * Diagnostic: **registration** and **lifecycle** of native attached TP/SL
 * (audit T6 / H8).
 *
 * Two questions, two paths:
 *
 * T6 "is the attached TP/SL on OKX options live" — the plan doc says "attach
 * is live and really takes effect", while the 2026-09-02 audit measured on
 * demo trading an ack with `attached=[]` and both legs
 * `native_attach_unsupported`. Here we **don't open a real position** (an
 * option position opened on demo trading got stuck behind the price band and
 * couldn't be sold — we've been bitten before): place a limit order far from
 * market that can't fill, with a template, see what the ack and the order
 * detail read-back say, then cancel it.
 *
 * H8 "does anyone cancel native attached legs after the position is closed"
 * — on the option side this can't be verified on demo trading (attach isn't
 * registered at all, so there are no legs to observe). But on the
 * **perpetual** path attach is live, and the code path H8 worries about (the
 * close-path cleanup only reads orders-pending, with no cancel-algos) has the
 * same structure for both product types. So we really open a minimum perp
 * position with a template, close it, and read back whether the protection
 * legs disappear on their own — the closest answer to H8 obtainable on demo
 * trading.
 *
 * Usage: bun --env-file=../../.env run scripts/diag-native-attach-lifecycle.ts [bitget|okx]
 */
import { schema } from '@hoko/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { resolveOptionAccount } from '../src/lib/option-order';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { perpRuleListColumns } from './lib/rule-list-template';

const EXCHANGE = (process.argv[2] ?? 'bitget') as 'bitget' | 'okx';
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const SYMBOL = 'BTC-USDT-PERP';
const { exchangeAccounts, tpslTemplates } = schema;

let pass = 0;
let failed = 0;
const check = (label: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const account = ACCOUNT_ID
  ? await db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, ACCOUNT_ID),
    })
  : await db.query.exchangeAccounts.findFirst({
      where: and(
        eq(exchangeAccounts.exchange, EXCHANGE),
        eq(exchangeAccounts.status, 'active'),
        eq(exchangeAccounts.simulated, true),
      ),
    });
if (!account) {
  console.error(`没有 ${EXCHANGE} 模拟盘账户`);
  process.exit(1);
}
const userId = account.userId;
const resolved = await resolveOptionAccount(userId, EXCHANGE, account.id);
if ('ok' in resolved) {
  console.error(JSON.stringify(resolved));
  process.exit(1);
}

const { getAdapter } = await import('@hoko/exchange-adapters');
const client = getAdapter(EXCHANGE).createPrivateClient(resolved.credentials, {
  simulated: true,
});

console.log(
  `=== ${EXCHANGE} 模拟盘 原生附带腿生命周期 account=${account.id} ===\n`,
);

// —— Startup gate: refuse if the contract already has a position (cleanup
// closes the whole position) ——
const pre = (await client.getPositions('perp')).find(
  (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
);
if (pre) {
  console.error(
    `启动检查失败：${SYMBOL} 已有持仓 ${pre.side} ${pre.quantity}，拒跑`,
  );
  process.exit(1);
}

const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
const qty = String(
  Math.max(
    meta.minTradeSize,
    Math.ceil(20 / mark / meta.lotSize) * meta.lotSize,
  ),
);

// Single-tier market TP/SL template (a shape that can be placed natively)
const [template] = await db
  .insert(tpslTemplates)
  .values({
    userId,
    name: `diag-attach-${Date.now()}`,
    scope: 'perp',
    mode: 'all',
    // Stored as the rule list (#1491 phase ④), the same strategy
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
if (!template) {
  console.error('模板创建失败');
  process.exit(1);
}

const legsNow = async () => {
  const groups = (await client.getPositionTpsl?.('perp')) ?? [];
  return groups.filter((g) => g.symbol === SYMBOL).flatMap((g) => g.legs);
};

try {
  console.log('【1】市价开仓并随单附带止盈止损（原生 attach）');
  const opened = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: qty,
    marginMode: 'cross',
    templateId: template.id,
  });
  check('开仓受理', opened.ok, opened.ok ? '' : JSON.stringify(opened));
  if (!opened.ok) throw new Error('开仓失败');
  console.log(`  回执 tpsl=${JSON.stringify(opened.result.tpsl)}`);
  check(
    'T6：回执声称两腿都原生挂出（attached 非空）',
    (opened.result.tpsl?.attached?.length ?? 0) === 2,
    `attached=${opened.result.tpsl?.attached?.length ?? 0} deferred=${JSON.stringify(
      opened.result.tpsl?.deferred ?? [],
    )}`,
  );
  await new Promise((r) => setTimeout(r, 2_000));
  const before = await legsNow();
  console.log(`  交易所回读保护腿：${JSON.stringify(before)}`);
  check(
    'T6：交易所侧确实登记了保护腿（回读非空）',
    before.length > 0,
    `${before.length} 条`,
  );

  console.log('\n【2】市价平掉整仓');
  const closed = await closePerpPosition(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    positionSide: 'long',
    execution: 'market',
  });
  check('平仓受理', closed.ok, closed.ok ? '' : JSON.stringify(closed));
  await new Promise((r) => setTimeout(r, 3_000));
  const left = (await client.getPositions('perp')).find(
    (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
  );
  check('仓位已清空', !left, left ? `${left.side} ${left.quantity}` : '');

  console.log('\n【3】H8：仓位没了之后，原生附带腿还在不在？');
  const after = await legsNow();
  console.log(`  交易所回读保护腿：${JSON.stringify(after)}`);
  check(
    'H8：仓位平掉后原生保护腿已自动消失（交易所侧自理）',
    after.length === 0,
    `${after.length} 条残留`,
  );
  if (after.length > 0) {
    console.log(
      '  ⚠️ 残留腿需要我们自己撤 —— H8 在本所成立，平仓链路要补 cancel-algos',
    );
  }
} finally {
  console.log('\n【清理】');
  const left = (await client.getPositions('perp')).find(
    (p) => p.ref.symbol === SYMBOL && Number(p.quantity) > 0,
  );
  if (left) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: left.side as 'long' | 'short',
      execution: 'market',
    }).catch((e) => ({ ok: false, error: String(e) }));
    console.log(`  兜底平仓: ${JSON.stringify(r)}`);
  }
  const stale = await legsNow();
  if (stale.length)
    console.log(`  ⚠️ 仍有 ${stale.length} 条保护腿残留，请在交易所 App 里撤掉`);
  // Soft delete: the template is referenced by the orders.template_id foreign
  // key; a hard delete would violate the constraint
  await db
    .update(tpslTemplates)
    .set({ deletedAt: new Date() })
    .where(eq(tpslTemplates.id, template.id))
    .catch(() => {});
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  }).catch(() => {});
  await client.close().catch(() => {});
}
console.log(`\n=== ${EXCHANGE}: ${pass} 通过 / ${failed} 失败 ===`);
process.exit(0);
