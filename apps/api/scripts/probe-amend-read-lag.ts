/**
 * Probe (Issue #369): **after the amend ack returns, how long until the
 * exchange's read-back reflects the change?**
 *
 * ## Why measure it
 * Server-side amend is "amend on the exchange first, then patch the local
 * mirror in place" (`patchPlanSnapshot` / `patchPositionTpslMirror`). But
 * after a successful amend the frontend immediately pushes a `POST
 * /perps/sync` round (force, bypassing throttling), and a full sync round
 * **rebuilds `perp_plan_orders` wholesale per account via delete + insert**
 * and overwrites `perp_positions.tpsl` entirely with the exchange's readings.
 *
 * That suggested an inferred race: read back from the exchange ~200ms after
 * the ack, and **if the exchange's query side hasn't yet propagated the
 * amend**, the freshly patched new value is written back over with the old
 * one, which in the UI looks like "goes new, then jumps back to old".
 *
 * This is **only an inference**. This probe first checks the premise: is the
 * first read-back after the ack the new value or the old one?
 *
 * ## Conclusion (2026-09-22, demo trading, 10 rounds per exchange):
 * **premise does not hold**
 * - Bitget: first read after ack stale **0/10**, median convergence lag
 *   245ms ≈ read-back RTT 245ms;
 * - OKX:    first read after ack stale **0/10**, median convergence lag
 *   427ms ≈ read-back RTT 427ms.
 *
 * In other words: as soon as a read-back returns at all, it already reflects
 * the amended value; propagation delay is below measurement resolution.
 * **#369's inference of "exchange read-back not yet propagated" is wrong;
 * don't change code based on it.**
 *
 * The real cause was forced out by this round of measurements and lies in our
 * own sync dedupe: a full sync's `force` would **piggyback on the in-flight
 * round** (`if (running) return running;`), whose readings predate this
 * write — the snapshot is rebuilt wholesale, so the new value just patched
 * into the mirror is overwritten by the old one. Fixed; the check is
 * "force 同步不搭在途那轮的车" (force sync doesn't piggyback on the in-flight
 * round) in `src/lib/perp-activity.test.ts`.
 *
 * This probe is **kept**: it is the evidence for the conclusion "not the
 * exchange's fault". Anyone proposing fixes like "add a propagation wait"
 * should run it first.
 *
 * ## Criteria
 * Each round: amend the trigger price → record t0 the moment the ack returns
 * → immediately poll the open plan order list until the new value is read.
 * Two numbers are recorded:
 * - `firstReadStale`: **whether the first read-back after the ack is the old
 *   value**. This is the premise itself, not a latency estimate (the first
 *   read's duration includes an RTT; treating it as "latency" systematically
 *   overestimates).
 * - `lagMs`: wall-clock time from ack to the first read of the new value,
 *   **including at least one RTT**; only answers "how wide is this window",
 *   don't compare it directly against the 3s cutoff.
 *
 * The control is the RTT itself (`rttMs`, the duration of each read-back): if
 * `lagMs ≈ rttMs` and `firstReadStale=false`, propagation delay is below
 * measurement resolution and **the premise does not hold**.
 *
 * Three outcomes:
 * - most rounds `firstReadStale=true` → ✅ premise holds, #369's race is real;
 *   pick one of the three fixes in the ticket;
 * - all `firstReadStale=false`  → ❌ premise does not hold; "jumps back to old"
 *   has another cause, close the ticket and investigate elsewhere;
 * - the amend itself is rejected / can't be read back → ❓ verdict invalid,
 *   don't draw conclusions from it.
 *
 * ## Safety boundaries
 * - Runs only on `simulated=true` account rows (asserted up front);
 *   credentials come from `exchange_accounts`, not `.env` — **the account row
 *   must be named with `--account=<uuid>`**, otherwise it lands on another
 *   account;
 * - places a **plan order more than 40% away from the current price**: it
 *   neither triggers nor fills; only its trigger price is amended throughout;
 * - `finally` cancels only **the one id it placed itself**, never "cancel all
 *   open orders on the account";
 * - never prints any key.
 *
 * Usage:
 *   cd apps/api
 *   bun --env-file=../../.env run scripts/probe-amend-read-lag.ts --account=<uuid>
 *   bun --env-file=../../.env run scripts/probe-amend-read-lag.ts --account=<uuid> --rounds=20
 */
import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  getAdapter,
  type InstrumentRef,
} from '@hoko/exchange-adapters';
import { eq } from 'drizzle-orm';
import { decryptCredentials } from '../src/lib/crypto';
import { db } from '../src/lib/db';

const arg = (k: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);

const accountId = arg('account');
if (!accountId) {
  console.error(
    '需要 --account=<uuid>（凭据取自 exchange_accounts，不是 .env）\n' +
      '  select id, exchange, simulated, label from hoko.exchange_accounts where simulated;',
  );
  process.exit(1);
}
const ROUNDS = Number(arg('rounds') ?? 10);
const SYMBOL = arg('symbol') ?? 'BTC-USDT-PERP';
/**
 * Poll interval: OKX's orders-algo-pending allows 20 req/2s; one read per
 * 250ms is half the limit
 */
const POLL_MS = Number(arg('poll') ?? 250);
/**
 * Per-round wait cap: past it the round counts as "did not converge"; never
 * waits forever
 */
const POLL_BUDGET_MS = 8_000;

const account = await db.query.exchangeAccounts.findFirst({
  where: eq(schema.exchangeAccounts.id, accountId),
});
if (!account) {
  console.error(`账户行 ${accountId} 不存在`);
  process.exit(1);
}
if (account.simulated !== true) {
  console.error('该账户行不是模拟盘（拒绝在实盘上运行）');
  process.exit(1);
}
if (account.exchange !== 'okx' && account.exchange !== 'bitget') {
  console.error(`本探针只覆盖 okx / bitget，该行是 ${account.exchange}`);
  process.exit(1);
}
const exchange = account.exchange;
const credentials = decryptCredentials<ExchangeCredentials>(account);
const adapter = getAdapter(exchange);
const client = adapter.createPrivateClient(credentials, { simulated: true });
// Market data goes through the product path (createPublicClient with
// simulated): the demo trading instrument list differs from live, and using
// the live one would place on contracts the exchange doesn't recognize
const publicClient = adapter.createPublicClient({ simulated: true });

const ref: InstrumentRef = { exchange, marketType: 'perp', symbol: SYMBOL };

const inst = (await publicClient.getInstruments('perp')).find(
  (i) => i.ref.symbol === SYMBOL,
);
if (!inst) throw new Error(`${exchange} 模拟盘没有 ${SYMBOL}`);
const tick = Number(inst.tickSize);
const lot = Number(inst.lotSize);
const minQty = Number(inst.minTradeSize);
const ticker = await publicClient.getTicker(ref);
const last = Number(ticker.last ?? ticker.mark);
if (!(last > 0)) throw new Error(`拿不到 ${SYMBOL} 现价`);

const priceDp = String(tick).split('.')[1]?.length ?? 0;
const qtyDp = String(lot).split('.')[1]?.length ?? 4;
const px = (v: number) => (Math.round(v / tick) * tick).toFixed(priceDp);
/**
 * Round notional up to ~50 USDT (both exchanges' minimum order value is in
 * single digits; plenty of headroom)
 */
const qty = (Math.ceil(Math.max(minQty, 50 / last) / lot) * lot).toFixed(qtyDp);

/**
 * Starting trigger price: 60% of the current price, triggers on a fall
 * through — neither triggers nor fills
 */
const BASE = last * 0.6;
/**
 * Move the trigger price down 20 ticks per round: large enough not to be
 * swallowed by sameStep's half-tick check
 */
const STEP = tick * 20;

console.log(
  `=== ${exchange} 模拟盘 account=${account.id} ${SYMBOL}\n` +
    `    现价 ${last} tick ${tick} 下单量 ${qty}（名义 ≈ ${(Number(qty) * last).toFixed(1)} USDT）\n` +
    `    计划委托触发价从 ${px(BASE)} 起，每轮 −${STEP.toFixed(priceDp)}；轮询 ${POLL_MS}ms 一枪，单轮上限 ${POLL_BUDGET_MS}ms\n` +
    `    共 ${ROUNDS} 轮 ===\n`,
);

if (!client.amendConditionalOrder) {
  console.error(`${exchange} 的 adapter 没有 amendConditionalOrder，测不了`);
  process.exit(1);
}
const amend = client.amendConditionalOrder.bind(client);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Read the open plan orders once; return this order's current trigger price
 * + this read's duration
 */
async function readTrigger(
  id: string,
): Promise<{ trigger?: string; rttMs: number }> {
  const t = Date.now();
  const rows = await client.getOpenConditionalOrders('perp');
  const rttMs = Date.now() - t;
  const row = rows.find((o) => o.conditionalOrderId === id);
  // The trigger price lives in `request` (that is the "raw parameter
  // read-back"; see the ConditionalOrder comment), not a top-level field on
  // the row
  return {
    ...(row ? { trigger: String(row.request.trigger.price) } : {}),
    rttMs,
  };
}

interface Round {
  target: string;
  /** Trigger price from the first read-back after the ack */
  firstRead?: string;
  firstReadStale: boolean;
  /**
   * ack → first read of the new value (includes at least one RTT); undefined
   * when it did not converge
   */
  lagMs?: number;
  rttMs: number;
  polls: number;
}
const rounds: Round[] = [];

let orderId: string | undefined;
try {
  const placed = await client.placeConditionalOrder({
    ref,
    side: 'buy',
    quantity: qty,
    trigger: { source: 'last', price: px(BASE), direction: 'fallsTo' },
    execution: { type: 'market' },
    marginMode: 'cross',
    clientOrderId: `hklag${Date.now().toString(36)}`,
  });
  orderId = placed.conditionalOrderId;
  console.log(`挂出计划委托 id=${orderId} 触发价 ${px(BASE)}\n`);
  // Let it settle into the open list first, so the first round doesn't count
  // "not there yet" as "stale"
  await sleep(1_500);

  for (let i = 1; i <= ROUNDS; i++) {
    const target = px(BASE - STEP * i);
    await amend({
      ref,
      conditionalOrderId: orderId,
      newTriggerPrice: target,
      quantity: qty,
      execution: 'market',
      triggerDirection: 'fallsTo',
    });
    const t0 = Date.now();

    let firstRead: string | undefined;
    let rttMs = 0;
    let polls = 0;
    let lagMs: number | undefined;
    while (Date.now() - t0 < POLL_BUDGET_MS) {
      const r = await readTrigger(orderId);
      polls++;
      rttMs = r.rttMs;
      if (polls === 1) firstRead = r.trigger;
      if (r.trigger !== undefined && Number(r.trigger) === Number(target)) {
        lagMs = Date.now() - t0;
        break;
      }
      await sleep(POLL_MS);
    }
    const firstReadStale =
      firstRead === undefined || Number(firstRead) !== Number(target);
    rounds.push({
      target,
      ...(firstRead !== undefined ? { firstRead } : {}),
      firstReadStale,
      ...(lagMs !== undefined ? { lagMs } : {}),
      rttMs,
      polls,
    });
    console.log(
      `  第 ${String(i).padStart(2)} 轮 改到 ${target}：` +
        `第一枪回读 ${firstRead ?? '（列表里没有这张单）'}` +
        `${firstReadStale ? ' ← 陈旧' : ''}，` +
        `收敛 ${lagMs !== undefined ? `${lagMs}ms（${polls} 枪，末枪 RTT ${rttMs}ms）` : `超时未收敛（${polls} 枪）`}`,
    );
  }
} catch (e) {
  console.error(`\n探针中断：${errText(e)}`);
} finally {
  if (orderId) {
    // Cancel only the one id we placed (not "cancel all open orders on the
    // account")
    await client
      .cancelConditionalOrder(ref, orderId)
      .then(() => console.log(`\n已撤销本探针挂出的 ${orderId}`))
      .catch((e) => console.error(`\n撤销 ${orderId} 失败：${errText(e)}`));
  }
  await client.close().catch(() => {});
  await publicClient.close?.().catch(() => {});
}

// ---------- Verdict ----------
console.log(`\n=== 判定（${exchange}，${rounds.length} 轮）===`);
if (rounds.length === 0) {
  console.log('没有有效轮次 → ❓ 判定无效');
} else {
  const stale = rounds.filter((r) => r.firstReadStale).length;
  const converged = rounds.filter((r) => r.lagMs !== undefined);
  const lags = converged.map((r) => r.lagMs as number).sort((a, b) => a - b);
  const rtts = rounds.map((r) => r.rttMs).sort((a, b) => a - b);
  const mid = (xs: number[]) =>
    xs.length ? (xs[Math.floor(xs.length / 2)] as number) : Number.NaN;
  console.log(
    `  ack 后第一枪回读陈旧：${stale}/${rounds.length} 轮\n` +
      `  收敛：${converged.length}/${rounds.length} 轮；lag 中位数 ${mid(lags)}ms，最大 ${lags.at(-1) ?? '-'}ms\n` +
      `  回读 RTT 中位数 ${mid(rtts)}ms（lag 的下界）`,
  );
  console.log(
    stale === 0
      ? '  → ❌ 前提不成立：ack 之后第一枪就能读到新值，#369 那条竞态在本所不成立'
      : stale === rounds.length
        ? '  → ✅ 前提成立：每一轮 ack 之后的第一枪都是旧值'
        : `  → ⚠️ 前提部分成立：${stale}/${rounds.length} 轮陈旧，窗口存在但不是每次都撞上`,
  );
}
process.exit(0);
