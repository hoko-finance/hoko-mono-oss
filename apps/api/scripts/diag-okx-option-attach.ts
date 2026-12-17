/**
 * Diagnostic T6: is the attached TP/SL on OKX **options** actually
 * registered?
 *
 * The plan doc "Order Types & Tpsl Lifecycle Plan" says "OKX attach is live
 * and really takes effect"; the 2026-09-02 audit measured on demo trading an
 * ack with `attached=[]` and both legs `native_attach_unsupported`. This
 * re-verifies once and pins the conclusion into the doc.
 *
 * **No real position**: place a limit buy far from market that can't fill
 * (40% of the best bid), see what the ack and the order detail read-back say,
 * then cancel it. Option positions opened on demo trading get stuck behind
 * the price band and can't be sold — that audit left a position in the
 * sub-account that still can't be closed; don't repeat it.
 */
import { schema } from '@hoko/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import {
  cancelOptionOrder,
  resolveOptionAccount,
} from '../src/lib/option-order';
import { optionRuleListColumns } from './lib/rule-list-template';

const { exchangeAccounts, tpslTemplates } = schema;
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);

const account = ACCOUNT_ID
  ? await db.query.exchangeAccounts.findFirst({
      where: eq(exchangeAccounts.id, ACCOUNT_ID),
    })
  : await db.query.exchangeAccounts.findFirst({
      where: and(
        eq(exchangeAccounts.exchange, 'okx'),
        eq(exchangeAccounts.status, 'active'),
        eq(exchangeAccounts.simulated, true),
      ),
    });
if (!account) {
  console.error('没有 okx 模拟盘账户');
  process.exit(1);
}
const userId = account.userId;
const resolved = await resolveOptionAccount(userId, 'okx', account.id);
if ('ok' in resolved) {
  console.error(JSON.stringify(resolved));
  process.exit(1);
}

console.log(`=== T6：OKX 期权随单附带 account=${account.id} ===\n`);

// Pick a near-month contract that still has quotes
const pub = getPublicClient('okx', { simulated: true });
const instruments = (await pub.getInstruments('option')).filter((i) =>
  i.ref.symbol.startsWith('BTC-'),
);
if (!instruments.length) {
  console.error('取不到期权合约');
  process.exit(1);
}
let picked:
  | {
      symbol: string;
      bid: number;
      tick: number;
      underlying: 'BTC';
      settle: 'coin' | 'usd';
      expiryTs: number;
    }
  | undefined;
for (const inst of instruments.slice(0, 40)) {
  const book = await pub.getOrderBook(inst.ref, 5).catch(() => undefined);
  const bid = Number(book?.bids?.[0]?.[0] ?? 0);
  if (bid > 0 && inst.option?.expiryTs) {
    picked = {
      symbol: inst.ref.symbol,
      bid,
      tick: Number(inst.tickSize),
      underlying: 'BTC',
      settle: inst.ref.symbol.includes('-USD_UM') ? 'usd' : 'coin',
      expiryTs: inst.option.expiryTs,
    };
    break;
  }
}
if (!picked) {
  console.error('没找到有买一报价的合约');
  process.exit(1);
}
console.log(`  合约 ${picked.symbol} 买一=${picked.bid} tick=${picked.tick}`);

const [template] = await db
  .insert(tpslTemplates)
  .values({
    userId,
    name: `diag-t6-${Date.now()}`,
    scope: 'option',
    mode: 'all',
    // Stored as the option rule list (#1491 phase ④), the same strategy
    ...optionRuleListColumns({
      takeProfit: {
        triggerType: 'market_trigger',
        value: '30',
        execution: 'limit',
        limitOffset: '1',
      },
      stopLoss: {
        triggerType: 'market_trigger',
        value: '20',
        execution: 'limit',
        limitOffset: '1',
      },
    }),
  })
  .returning();
if (!template) {
  console.error('模板创建失败');
  process.exit(1);
}

const { placeProOptionOrder } = await import('../src/lib/option-order');
// 40% of the best bid: rests without filling
const dp = String(picked.tick).split('.')[1]?.length ?? 4;
const px = (Math.floor((picked.bid * 0.4) / picked.tick) * picked.tick).toFixed(
  dp,
);
const placed = await placeProOptionOrder(userId, {
  exchange: 'okx',
  underlying: picked.underlying,
  settle: picked.settle,
  expiryTs: picked.expiryTs,
  symbol: picked.symbol,
  priceOption: 'custom',
  customPrice: px,
  quantity: '1',
  orderType: 'limit',
  templateId: template.id,
});
console.log(`  下单 px=${px} → ${placed.ok ? 'ok' : JSON.stringify(placed)}`);
if (placed.ok) {
  console.log(`\n  回执 tpsl = ${JSON.stringify(placed.result.tpsl, null, 2)}`);
  const attached = placed.result.tpsl?.attached ?? [];
  const deferred = placed.result.tpsl?.deferred ?? [];
  console.log(
    `\n  → attached ${attached.length} 条；deferred ${JSON.stringify(deferred.map((d) => `${d.leg}:${d.reason}`))}`,
  );
  console.log(
    attached.length > 0
      ? '  → 结论：OKX 模拟盘**接受**期权随单附带（文档说法成立）'
      : '  → 结论：OKX 模拟盘**丢弃**期权随单附带，已降级平台侧（文档说法在模拟盘不成立）',
  );
  // Cancel needs the **exchange-side** order id; placed.result.orderId is the
  // local row id
  const row = await db.query.orders.findFirst({
    where: eq(schema.orders.id, placed.result.orderId),
    columns: { exchangeOrderId: true },
  });
  if (row?.exchangeOrderId) {
    await cancelOptionOrder(userId, {
      exchange: 'okx',
      symbol: picked.symbol,
      orderId: row.exchangeOrderId,
    })
      .then((r) => console.log(`  撤单: ${r.ok ? 'ok' : JSON.stringify(r)}`))
      .catch((e) => console.log(`  撤单失败: ${e}`));
  } else {
    console.log('  ⚠️ 取不到交易所单号，请手动撤掉这张单');
  }
}
await db
  .update(tpslTemplates)
  .set({ deletedAt: new Date() })
  .where(eq(tpslTemplates.id, template.id))
  .catch(() => {});
process.exit(0);
