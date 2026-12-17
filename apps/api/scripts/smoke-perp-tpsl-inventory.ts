/**
 * Smoke test: the position protection leg **inventory** path, run on real
 * demo trading.
 *
 * The newly added panel screen (PerpPositionTpslDialog's ListPane) has to
 * answer two questions it couldn't before; this script verifies one by one
 * that they hold on a real exchange:
 *
 * 1. **Which order placed this leg** (attribution). On order placement OKX
 *    sends the main order's clOrdId into
 *    `attachAlgoOrds[].attachAlgoClOrdId`, echoed back as `algoClOrdId` on
 *    read-back, from which api looks up local orders to derive
 *    `sourceOrderId`. Bitget **has no such key** (the clientOid of a
 *    preset-style tpsl row is, as measured, a copy of its own orderId; see
 *    diag-tpsl-attribution.ts), so on Bitget the assertion is "honestly
 *    absent" — treating that as failure would force the code to guess.
 * 2. **Whether one of them can be cancelled in place**. The unit of
 *    cancellation is "one order" as the exchange defines it: oco /
 *    preset-style tpsl rows are each one order with two legs, and the ack
 *    must honestly report the legs that went away together.
 *
 * Safety boundaries (same as smoke-perp-gone-settle):
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - **Really opens a minimum position** (the only way to get a sample of
 *   position-level protection legs), closed in finally;
 * - Refuses to run if the contract already has a position — cleanup closes
 *   the whole position and must not touch anyone else's;
 * - Cancels only **the one placed by this run's open**, no domain-wide sweep
 *   like "cancel every in-flight order on the account".
 *
 * Usage:
 *   bun --env-file=../../.env run scripts/smoke-perp-tpsl-inventory.ts okx --account=<id>
 *   bun --env-file=../../.env run scripts/smoke-perp-tpsl-inventory.ts bitget --account=<id> --symbol=ETH-USDT-PERP
 */
import { schema } from '@hoko/db';
import { type ExchangeCredentials, getAdapter } from '@hoko/exchange-adapters';
import { canCancelAttachedPositionTpsl } from '@hoko/schemas';
import { and, eq, isNotNull } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import {
  listLocalPerpPositions,
  syncPerpActivity,
} from '../src/lib/perp-activity';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { cancelPerpPositionTpsl } from '../src/lib/perp-position-tpsl';
import { perpRuleListColumns } from './lib/rule-list-template';

const { exchangeAccounts, tpslTemplates } = schema;
const EXCHANGE = (process.argv[2] ?? 'okx') as 'okx' | 'bitget';
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);

let pass = 0;
let failed = 0;
const check = (label: string, ok: boolean, detail = ''): void => {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
// Redundant assertion: where already restricts this; this line is the last
// gate for "never run on live"
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(
  `=== ${EXCHANGE} 模拟盘 保护腿清单 account=${account.id} symbol=${SYMBOL} ===\n`,
);

/**
 * The user's position on this contract on **this exchange**.
 * `listLocalPerpPositions` spans exchanges (that's how the panel shows it);
 * without filtering by `ref.exchange` a same-named contract position on
 * another exchange gets counted too — the startup gate would then misjudge
 * "position already exists" and refuse to run, and cleanup would close on the
 * wrong exchange.
 */
const positionsOf = async () =>
  (await listLocalPerpPositions(userId)).positions.filter(
    (p) =>
      p.ref.exchange === EXCHANGE &&
      p.ref.symbol === SYMBOL &&
      Number(p.quantity) > 0,
  );

const livePosition = async () => (await positionsOf())[0];

/**
 * Ask the exchange directly which protection legs are still resting right
 * now. Once the position is closed the local snapshot no longer has the row,
 * so "is the leg still there" can only be asked upstream — and that's exactly
 * what the close cleanup has to assert.
 */
const positionTpslOnExchange = async () => {
  const credentials = decryptCredentials<ExchangeCredentials>(account);
  const c = getAdapter(EXCHANGE).createPrivateClient(credentials, {
    simulated: true,
  });
  try {
    return ((await c.getPositionTpsl?.('perp')) ?? []).filter(
      (g) => g.symbol === SYMBOL,
    );
  } finally {
    await c.close().catch(() => {});
  }
};

await syncPerpActivity(userId, EXCHANGE, {
  force: true,
  accountId: account.id,
});
if ((await positionsOf()).length > 0) {
  console.error(`启动检查失败：${SYMBOL} 已有持仓，拒跑（收尾会平整仓）`);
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

let template = await db.query.tpslTemplates.findFirst({
  where: and(
    eq(tpslTemplates.userId, userId),
    eq(tpslTemplates.scope, 'perp'),
    eq(tpslTemplates.name, 'smoke 清单 tpsl'),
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
      name: 'smoke 清单 tpsl',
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

try {
  console.log('【1】市价开仓，随主单挂出止盈止损');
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
  const localOrderId = opened.result.orderId;
  console.log(
    `  本地委托 ${localOrderId} clOrdId=${opened.result.clientOrderId}`,
  );

  await sleep(2500);
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  });

  console.log('\n【2】仓位行读到逐条保护腿');
  const p = await livePosition();
  check('仓位已建立', !!p, p ? `${p.side} ${p.quantity}` : '读不到仓位');
  if (!p) throw new Error('没有仓位');
  const legs = p.tpsl ?? [];
  console.log(`  保护腿：${JSON.stringify(legs)}`);
  // Tri-state: absent = not read, which differs from "read and there really
  // are none" (see perpPanelPosition.tpsl)
  check('交易所侧保护腿读到了（不是缺省）', p.tpsl !== undefined);
  check('两条腿都在（止盈 + 止损）', legs.length === 2, `${legs.length} 条`);
  check(
    '每条腿都带触发价与执行方式（清单要逐列显示）',
    legs.every((l) => Number(l.triggerPrice) > 0 && !!l.execution),
  );

  console.log('\n【3】归属：这条腿是哪一笔委托挂的');
  if (EXCHANGE === 'okx') {
    check(
      'OKX：每条腿都归到刚才那笔开仓单',
      legs.length > 0 && legs.every((l) => l.sourceOrderId === localOrderId),
      legs.map((l) => l.sourceOrderId ?? '—').join(','),
    );
  } else {
    // Measured: the clientOid of a preset-style tpsl row is a copy of its own
    // orderId, not the main order's. Without a key, honestly leave it absent
    // — guessing an attribution is worse than giving none
    check(
      'Bitget：如实缺省（该所不回传归属，面板显示「—」）',
      legs.every((l) => l.sourceOrderId === undefined),
      legs.map((l) => l.sourceOrderId ?? '—').join(','),
    );
  }

  console.log('\n【4】就地撤掉这张保护单');
  const target = legs[0];
  if (!target) throw new Error('没有可撤的腿');
  const canceled = await cancelPerpPositionTpsl(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: target.orderId,
  });
  if (canCancelAttachedPositionTpsl(EXCHANGE)) {
    check('撤销受理', canceled.ok, JSON.stringify(canceled));
    check(
      '回执如实报出一起没掉的腿（一张单两条腿一起走）',
      canceled.ok && canceled.canceledLegs.length === 2,
      canceled.ok ? canceled.canceledLegs.join('+') : '',
    );

    await sleep(2500);
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account.id,
    });
    const after = await livePosition();
    console.log(`  撤销后保护腿：${JSON.stringify(after?.tpsl)}`);
    check(
      '撤销后仓位行显示「读到了、确实没有」（空数组，不是缺省）',
      after?.tpsl !== undefined && (after?.tpsl?.length ?? -1) === 0,
      JSON.stringify(after?.tpsl),
    );

    console.log('\n【5】重复撤销 → order_gone（不是 502，前端据此刷新即可）');
    const again = await cancelPerpPositionTpsl(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      orderId: target.orderId,
    });
    check(
      '已撤销的单再撤一次回 order_gone',
      !again.ok && again.status === 422 && again.error === 'order_gone',
      JSON.stringify(again),
    );
  } else {
    /**
     * OKX: an oco placed with the main order can't be cancelled
     * (cancel-algos / cancel-advance-algos, both by algoId and by
     * algoClOrdId, all 51412, still the same retrying 5 seconds later; see
     * diag-okx-cancel-attached-algo.ts). The assertion here is **an honest
     * rejection**: sending it would only get back a lie like "please retry
     * later", and the user would keep trying.
     */
    check(
      '如实拒绝：cancel_not_supported（422），不是让人一直重试的 502',
      !canceled.ok &&
        canceled.status === 422 &&
        canceled.error === 'cancel_not_supported',
      JSON.stringify(canceled),
    );
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account.id,
    });
    const after = await livePosition();
    check(
      '拒绝之后保护腿原封不动还挂着（没把用户的保护弄丢）',
      (after?.tpsl?.length ?? 0) === 2,
      `${after?.tpsl?.length ?? 0} 条`,
    );

    console.log('\n【5】替代路径：平仓时这张单自己消失（面板文案据此写）');
    // The assertion is made after finally (the close happens there); this
    // only marks the intent
  }
} finally {
  console.log('\n【清理】');
  const left = await livePosition();
  if (left) {
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: left.side,
      execution: 'market',
    }).catch((e) => ({ ok: false, error: String(e) }));
    console.log(`  平仓: ${JSON.stringify(r).slice(0, 200)}`);
  } else {
    console.log('  无持仓');
  }
  await sleep(2000);
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account.id,
  }).catch(() => {});
  const stale = await livePosition();
  if (stale) console.log(`  ⚠️ 仍有持仓 ${stale.side} ${stale.quantity}`);
  if (!canCancelAttachedPositionTpsl(EXCHANGE)) {
    // On exchanges where it can't be cancelled, the only removal path is
    // closing — the panel's line "平仓时它会自动消失" (It disappears
    // automatically on close) is a promise and needs an assertion pinning it
    const groups = await positionTpslOnExchange();
    check(
      '平仓后随单保护腿自动消失（撤不掉的所唯一的去除路径）',
      groups.length === 0,
      JSON.stringify(groups),
    );
  }
}

console.log(`\n=== ${EXCHANGE}: ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed > 0 ? 1 : 0);
