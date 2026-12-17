/**
 * Probe: Issue #547 item 4 — does "cancel says it's not there (OrderGone)
 * while the order query says it's still resting" really happen on the
 * exchange side.
 *
 * engine's settleGoneOrder reads back after a cancel hits OrderGone and
 * returns 'gone' **without checking whether the read-back state is
 * terminal**. At the code level this is a hole (provable by unit test), but it
 * is only hit when the exchange's two endpoints disagree. OKX 51400's text is
 * "filled, canceled, or **does not exist**": a cancel by clOrdId (rows with no
 * local order id — order result unknown / order id write-back lost, exactly
 * the cancelLocalOrderByClientId path) that reaches matching before the order
 * itself returns "does not exist", while the order then rests anyway.
 *
 * Method (each round): new clOrdId → **simultaneously** send "cancel by
 * clOrdId" and "a limit buy far from market" (cancel sent first, order right
 * after, simulating "engine cancels it while the order result is unknown") →
 * record the cancel result → query the order by clOrdId. "Cancel = OrderGone
 * and query = live" is a hit.
 *
 * Safety boundary:
 * - Must be named via `--account=<uuid>`, and runs only on okx +
 *   simulated=true rows;
 * - The limit buy rests at 50% of last and won't fill; each round ends by
 *   canceling by this round's clOrdId, and cleanup checks every clOrdId
 *   generated this run one by one, **never touching other resting orders on
 *   the account** (scoped-sweeps-not-blanket).
 *
 * Usage: cd apps/api && bun --env-file=../../.env run scripts/probe-547-cancel-gone-but-live.ts \
 *         --account=<exchange_accounts.id> [--rounds=8] [--symbol=BTC-USDT-PERP]
 */
import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  generateClientOrderId,
  getAdapter,
  type InstrumentRef,
  OrderGoneError,
} from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';

const arg = (n: string) =>
  process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const accountId = arg('account');
const ROUNDS = Number(arg('rounds') ?? 8);
const SYMBOL = arg('symbol') ?? 'BTC-USDT-PERP';
if (!accountId) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (account?.exchange !== 'okx' || account.simulated !== true) {
  console.error('该账户行不是 okx 模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
const client = getAdapter('okx').createPrivateClient(
  decryptCredentials<ExchangeCredentials>(account),
  { simulated: true },
);
const ref: InstrumentRef = {
  exchange: 'okx',
  marketType: 'perp',
  symbol: SYMBOL,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errName = (e: unknown) =>
  e instanceof Error
    ? `${e.constructor.name}: ${e.message.slice(0, 80)}`
    : String(e);

const ticker = await getPublicClient('okx', { simulated: true }).getTicker(ref);
const last = Number(ticker.last ?? ticker.markPrice);
const price = (Math.floor((last * 0.5) / 0.1) * 0.1).toFixed(1);
console.log(
  `合约 ${SYMBOL} 现价 ${last}，探针限价买单挂在 ${price}（不会成交）\n`,
);

const used: string[] = [];
let hits = 0;
let cancelGone = 0;

async function readBack(clientOrderId: string) {
  for (let i = 0; i < 4; i++) {
    try {
      return await client.getOrder(ref, { clientOrderId });
    } catch (e) {
      if (e instanceof OrderGoneError) return 'gone' as const;
      await sleep(800);
    }
  }
  return 'read_failed' as const;
}

async function cleanupOne(clientOrderId: string): Promise<string> {
  for (let i = 0; i < 4; i++) {
    try {
      await client.cancelOrder(ref, { clientOrderId });
      return 'canceled';
    } catch (e) {
      if (e instanceof OrderGoneError) return 'gone';
      await sleep(800);
    }
  }
  return 'cleanup_failed';
}

try {
  for (let round = 1; round <= ROUNDS; round++) {
    const clientOrderId = generateClientOrderId();
    used.push(clientOrderId);
    // Cancel goes out first, order right after (within the same event loop
    // tick); both requests are in flight concurrently
    const cancelP = client.cancelOrder(ref, { clientOrderId }).then(
      () => 'ok' as const,
      (e: unknown) => e,
    );
    const placeP = client
      .placeOrder({
        ref,
        side: 'buy',
        type: 'limit',
        price,
        quantity: '0.01',
        marginMode: 'cross',
        clientOrderId,
      })
      .then(
        (o) => o,
        (e: unknown) => e,
      );
    const [cancelRes, placeRes] = await Promise.all([cancelP, placeP]);
    const cancelLabel =
      cancelRes === 'ok'
        ? '撤成功'
        : cancelRes instanceof OrderGoneError
          ? 'OrderGone'
          : errName(cancelRes);
    const placeLabel =
      placeRes instanceof Error ? errName(placeRes) : `受理 ${placeRes.status}`;
    await sleep(300);
    const rb = await readBack(clientOrderId);
    const rbLabel =
      typeof rb === 'string' ? rb : `${rb.status} filled=${rb.filledQuantity}`;
    const live =
      typeof rb !== 'string' &&
      ['pending', 'open', 'partiallyFilled'].includes(rb.status);
    if (cancelRes instanceof OrderGoneError) cancelGone++;
    const hit = cancelRes instanceof OrderGoneError && live;
    if (hit) hits++;
    const cleaned = live ? await cleanupOne(clientOrderId) : '-';
    console.log(
      `第 ${round} 轮 撤单=${cancelLabel}  下单=${placeLabel}  查单=${rbLabel}${hit ? '  ← 命中：撤单说不在、单却挂着' : ''}${live ? `  收口=${cleaned}` : ''}`,
    );
    await sleep(500);
  }
} finally {
  // Cleanup: no clOrdId generated this run may still be resting
  let leftover = 0;
  for (const id of used) {
    const rb = await readBack(id);
    if (
      typeof rb !== 'string' &&
      ['pending', 'open', 'partiallyFilled'].includes(rb.status)
    ) {
      leftover++;
      console.log(`  收尾：${id} 仍在途 → ${await cleanupOne(id)}`);
    }
  }
  console.log(
    `\n结论：${ROUNDS} 轮里撤单回 OrderGone ${cancelGone} 次，其中「单其实挂着」${hits} 次；收尾残留 ${leftover} 张（已逐一撤掉）`,
  );
  await client.close?.();
  process.exit(0);
}
