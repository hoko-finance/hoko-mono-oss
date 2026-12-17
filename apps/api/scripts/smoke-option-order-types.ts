/**
 * Smoke test: **option** order types (limit / postOnly / IOC / FOK, entry
 * trigger, timed close) and the three TP/SL carriers (limit execution /
 * staged / trailing), run on OKX demo trading / Deribit Test.
 *
 * Parallel to the perp one (smoke-perp-staged-trailing): that tests the two
 * perp carriers; this tests the lifecycle of option-side platform legs —
 * attached at entry, real engine triggers, orphan legs.
 *
 * Originally a temporary script during the 2026-09-02 audit
 * (`tmp-smoke-options.ts`); it produced the two findings M4-option and the
 * option side of H7, so it was brought into the repo to keep long-term.
 *
 * Safety boundaries (same rules as the other smoke tests):
 * - Must explicitly name `--account=<uuid>`; runs only on `simulated=true`
 *   rows, asserted before running. **Credentials come from the
 *   exchange_accounts row, not .env** — without naming one it lands on
 *   another account;
 * - Phase A only places orders far from market (40% of the best bid), which
 *   can't fill and touch no positions;
 * - Phases B/C really fill, so they require an explicit `--fill` /
 *   `--engine`, and refuse to run if the contract already has a position;
 * - Every step cleans up; `finally` cancels orders and legs as a fallback
 *   and soft-deletes templates built this run;
 * - Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-option-order-types.ts \
 *         --exchange=okx|deribit --account=<uuid> [--fill|--engine] [--close=<symbol>]
 *
 * Phase A (default): order types + TP/SL attached at entry + cancel
 * close-out, zero fills throughout. (The per-order attach / rebind / cancel
 * steps A3 / A3b and the position batch attach B3 / B3b went with #1492
 * stage 7: those entries are retired; the position protection set has its
 * own smoke, smoke-option-protection-set.ts.)
 * Phase B (--fill): really open a minimum position → ledger → market close.
 * Phase C (--engine): a price-feed stub drives engine to verify real
 * platform-leg triggers / reaping / orphan legs.
 *   `--only-c4` runs only C4; `--only-c5` only C5 (entry TP/SL → other-client
 *   partial close → SL triggers, Issue #521); `--only-c6` only C6 (same-side
 *   total > 100%, first come first served, Issue #729); `--only-c7` only C7
 *   (staged TP tiers as limit, Issue #730); `--only-c8` only C8 (trailing SL
 *   tracking from entry, Issue #734); `--only-c9` only C9 (staged TP +
 *   trailing finisher, Issue #736); `--only-c10` only C10 (breakeven
 *   backstop with a stop covering 25%, Issue #1488).
 * --close=<symbol>: run one product-path market close on an existing position
 * (limit band).
 * --symbol=<symbol>: pick the contract (to avoid the contract another session
 *   is using when sharing a demo account); it still has to pass both filters,
 *   "can open and can close" and "no position / resting orders on this
 *   account".
 */
import { schema } from '@hoko/db';
import { getAdapter } from '@hoko/exchange-adapters';
import { isProtectable } from '@hoko/tpsl-domain';
import { and, desc, eq, gt, gte, inArray } from 'drizzle-orm';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import {
  ConditionalOrderMonitor,
  lotsOpenFeeRate,
  optionBreakevenFeePct,
  optionFeePremiumCapPct,
  optionPremiumCcys,
} from '../../engine/src/conditional-orders/monitor';
import type { AccountRow } from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { cancelConditionalOrder } from '../src/lib/conditional-orders';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncOptionActivity } from '../src/lib/option-activity';
import {
  amendOptionOrder,
  cancelOptionOrder,
  closeOptionPosition,
  optionAdapterConfig,
  optionPriceTick,
  placeProOptionOrder,
  resolveOptionAccount,
} from '../src/lib/option-order';
import { legFloor } from './lib/leg-lines';
import { optionRuleListColumns } from './lib/rule-list-template';

const {
  conditionalOrders,
  exchangeAccounts,
  orders,
  positionLotCloses,
  positionLots,
  tpslTemplates,
} = schema;

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
/**
 * Script start time: phase B's ledger assertions only look at lots created
 * after this (rationale at the B2 comment)
 */
const RUN_STARTED_AT = new Date();
const EXCHANGE = (arg('exchange') ?? 'okx') as 'okx' | 'deribit';
const ACCOUNT_ID = arg('account');
const FILL = process.argv.includes('--fill');
const CLOSE_SYMBOL = arg('close');
const ENGINE = process.argv.includes('--engine');
const ONLY_C4 = process.argv.includes('--only-c4');
const ONLY_C5 = process.argv.includes('--only-c5');
const ONLY_C6 = process.argv.includes('--only-c6');
const ONLY_C7 = process.argv.includes('--only-c7');
const ONLY_C8 = process.argv.includes('--only-c8');
const ONLY_C9 = process.argv.includes('--only-c9');
const ONLY_C10 = process.argv.includes('--only-c10');
const SYMBOL_OVERRIDE = arg('symbol');

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) pass++;
  else failed++;
  console.log(`  ${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`);
}
const j = (v: unknown) => JSON.stringify(v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (!ACCOUNT_ID) {
  console.error('需要 --account=<uuid>');
  process.exit(1);
}
const account = await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.id, ACCOUNT_ID),
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.simulated, true),
    eq(exchangeAccounts.status, 'active'),
  ),
});
if (!account) {
  console.error('账户不存在 / 不是模拟盘 / 未激活');
  process.exit(1);
}
const userId = account.userId;
const resolved = await resolveOptionAccount(userId, EXCHANGE, account.id);
if ('ok' in resolved) {
  console.error(j(resolved));
  process.exit(1);
}
const client = getAdapter(EXCHANGE).createPrivateClient(
  resolved.credentials,
  optionAdapterConfig(EXCHANGE),
);
const pub = getPublicClient(EXCHANGE, { simulated: true });
console.log(
  `=== ${EXCHANGE} 模拟盘 account=${account.id} user=${userId} fill=${FILL} ===\n`,
);

// ---------- Pick a contract: near-month, near ATM, two-sided quotes, BTC
// coin-margined call ----------
const index = Number(await pub.getIndexPrice('BTC'));
const all = (await pub.getInstruments('option')).filter((i) => {
  const parts = i.ref.symbol.split('-');
  return parts[0] === 'BTC' && parts.length === 4 && parts[3] === 'C';
});
const now = Date.now();
/**
 * Contracts that **already have positions / resting orders** on the account
 * are never picked.
 *
 * A10's criterion is "close without a position → no_position", which
 * assumes this contract is clean on this account. Demo accounts perpetually
 * carry positions left by others' runs (the kind from memory
 * `okx-demo-option-band-blocks-close`, where minSell is above the best bid
 * and they can't be closed); if one happens to be picked it returns
 * `no_closable_quantity` — the criterion itself doesn't hold, yet it's
 * reported as a red. Phase B has long had the same guard ("refuse to run if
 * the contract already has a position"); phase A missed it, so whether that
 * red appeared was down to the luck of contract selection.
 *
 * If it can't be fetched, don't block (fail-open): this only stabilizes the
 * criterion and shouldn't in turn block the whole smoke run.
 */
const dirty = new Set<string>();
for (const p of await client.getPositions('option').catch(() => [])) {
  if (Number(p.quantity) !== 0) dirty.add(p.ref.symbol);
}
for (const o of await client.getOpenOrders('option').catch(() => [])) {
  dirty.add(o.ref.symbol);
}
if (dirty.size)
  console.log(`  跳过账户上已有仓位/挂单的合约: ${[...dirty].join(', ')}`);
const cands = all
  .filter((i) => {
    const exp = i.option?.expiryTs ?? 0;
    const strike = Number(i.ref.symbol.split('-')[2]);
    if (SYMBOL_OVERRIDE) {
      return i.ref.symbol === SYMBOL_OVERRIDE && !dirty.has(i.ref.symbol);
    }
    return (
      !dirty.has(i.ref.symbol) &&
      exp - now > 5 * 86_400_000 &&
      exp - now < 200 * 86_400_000 &&
      strike > index * 0.8 &&
      // Upper bound raised to 4×: **the deep OTM range is where closable
      // contracts are** (see the pickable comment below)
      strike < index * 4
    );
  })
  .sort(
    (a, b) =>
      (a.option?.expiryTs ?? 0) - (b.option?.expiryTs ?? 0) ||
      Math.abs(Number(a.ref.symbol.split('-')[2]) - index) -
        Math.abs(Number(b.ref.symbol.split('-')[2]) - index),
  );
type Picked = {
  symbol: string;
  bid: number;
  ask: number;
  /**
   * The **base** tick: for options it's only the smallest band; the real step
   * is in tickAt
   */
  tick: number;
  /**
   * Price step bands (OKX's instrument-tick-bands / Deribit's
   * tick_size_steps)
   */
  tickSteps: { abovePrice: number; tickSize: number }[];
  expiryTs: number;
  multiplier: number;
};
let picked: Picked | undefined;
const expiries = [...new Set(cands.map((i) => i.option?.expiryTs ?? 0))].slice(
  0,
  3,
);
for (const exp of expiries) {
  const chain = await pub
    .getOptionChain('BTC', exp, 'coin')
    .catch(() => undefined);
  const quotes = (chain?.quotes ?? [])
    .filter((q) => cands.some((c) => c.ref.symbol === q.ref.symbol))
    .map((q) => ({
      q,
      bid: Number((q.bid as { price?: string } | undefined)?.price ?? 0),
      ask: Number((q.ask as { price?: string } | undefined)?.price ?? 0),
    }))
    .filter((x) => x.bid > 0 && x.ask > 0)
    .sort(
      (a, b) =>
        Math.abs(Number(a.q.ref.symbol.split('-')[2]) - index) -
        Math.abs(Number(b.q.ref.symbol.split('-')[2]) - index),
    );
  console.log(
    `  到期 ${new Date(exp).toISOString().slice(0, 10)}: 有双边报价 ${quotes.length} 张`,
  );
  /**
   * The contract-selection criterion must be "**can open and can close**",
   * not just whether there are two-sided quotes.
   *
   * On OKX demo trading the two diverge: for near-month / near-ATM calls,
   * the exchange's limit band floor (`minSell`) is **above the best bid** —
   * no sell order may be quoted at the best bid, so once bought it can't be
   * closed at market or limit (our own out-of-band clamp honestly returns
   * `price_band_blocked`). Measured on 25SEP26-65000-C: best bid 0.0655
   * while minSell 0.117.
   *
   * The consequence isn't "some assertion went red" but **the smoke test
   * leaving an unclosable position on demo trading**, and the next run
   * hitting "refuse to run if the contract already has a position". So
   * closability is made a **hard condition** of contract selection, rather
   * than discovered only at B4.
   *
   * In the deep OTM range `minSell` is always 0.0001 (no floor), so that's
   * where the closable contracts are — which is also why the strike upper
   * bound above went from 1.3× to 4×. Still sorted by nearest to ATM, just
   * picked from the closable set. The old `ask/bid < 3` (a liquidity proxy)
   * was dropped along with it: closability is a more accurate proxy, and
   * that rule filtered out all deep OTM.
   */
  let x: (typeof quotes)[number] | undefined;
  for (const cand of quotes.slice(0, 24)) {
    const band = pub.getPriceLimit
      ? await pub.getPriceLimit(cand.q.ref).catch(() => undefined)
      : undefined;
    const minSell = Number(
      (band as { minSell?: string } | undefined)?.minSell ?? 0,
    );
    const maxBuy = Number(
      (band as { maxBuy?: string } | undefined)?.maxBuy ?? 0,
    );
    // Can't get the limit band (exchange not wired) → don't block; keep the
    // old behavior
    const openable = !(maxBuy > 0) || cand.ask <= maxBuy;
    const closable = !(minSell > 0) || cand.bid >= minSell;
    if (openable && closable) {
      x = cand;
      break;
    }
    console.log(
      `    跳过 ${cand.q.ref.symbol}（${closable ? '买不进' : '卖不掉'}）bid=${cand.bid} ask=${cand.ask} band=[${minSell || '-'},${maxBuy || '-'}]`,
    );
  }
  if (x) {
    const inst = cands.find((c) => c.ref.symbol === x.q.ref.symbol)!;
    picked = {
      symbol: inst.ref.symbol,
      bid: x.bid,
      ask: x.ask,
      tick: Number(inst.tickSize),
      tickSteps: (inst.tickSizeSteps ?? []).map((st) => ({
        abovePrice: Number(st.abovePrice),
        tickSize: Number(st.tickSize),
      })),
      expiryTs: exp,
      multiplier: Number(
        x.q.contractMultiplier ?? inst.contractMultiplier ?? 0,
      ),
    };
    break;
  }
}
if (!picked && CLOSE_SYMBOL)
  picked = {
    symbol: CLOSE_SYMBOL,
    bid: 0,
    ask: 0,
    tick: 0.0001,
    tickSteps: [],
    expiryTs: 0,
    multiplier: 0.01,
  };
if (!picked) {
  console.error(
    `没找到合适合约 all=${all.length} cands=${cands.length} sample=${JSON.stringify(all.slice(0, 2).map((i) => ({ s: i.ref.symbol, exp: i.option?.expiryTs, tick: i.tickSize })))}`,
  );
  process.exit(1);
}
/**
 * The step that really applies at this price. Option ticks are **banded**;
 * the instrument table's `tickSize` is only the smallest band (OKX BTC-USD
 * reports 0.0001 throughout, while the ≥0.005 range is 0.0005). Building
 * prices on the smallest band lands off the real grid, making this script's
 * "+1 tick / half tick" probes meaningless. Same implementation as the
 * server (optionPriceTick), so the basis is bound to agree.
 */
const tickAt = (p: number) =>
  optionPriceTick(
    { tickSize: picked!.tick, tickSizeSteps: picked!.tickSteps },
    p,
  ) || picked!.tick;
const decs = (t: number) =>
  String(t).includes('e') ? 8 : (String(t).split('.')[1]?.length ?? 4);
const toTick = (p: number, dir: 'floor' | 'ceil' = 'floor') => {
  const t = tickAt(p);
  const eps = 1e-9;
  const steps =
    dir === 'floor' ? Math.floor(p / t + eps) : Math.ceil(p / t - eps);
  return (steps * t).toFixed(decs(t)).replace(/0+$/, '').replace(/\.$/, '');
};
console.log(
  `合约 ${picked.symbol} index=${index} bid=${picked.bid} ask=${picked.ask} tick=${picked.tick} steps=${j(picked.tickSteps)} mult=${picked.multiplier}`,
);
const ref = {
  exchange: EXCHANGE,
  marketType: 'option' as const,
  symbol: picked.symbol,
};

/**
 * A buy price "certain to cross the book" (shared by phases B and C).
 *
 * Both places used to place an IOC at `ceil(ask)` — which fails to cross on
 * demo trading's **thin / stale books**: measured, the OKX option book
 * returned ask=0.1145 while the exchange's limit band had `minSell=0.117`,
 * i.e. no sell order was **allowed** to quote at 0.1145, so that IOC was
 * bound to expire with zero fills. And every criterion in phases B/C
 * presumes "a position really got built"; once B1 doesn't fill, what follows
 * is a string of false failures presenting as no_position — one root cause,
 * reported as four.
 *
 * An IOC fills at the **resting counter-order's price**, not its own limit:
 * putting the limit at the band's upper edge only guarantees crossing; it
 * doesn't mean filling at that price. Hence `min(maxBuy, max(ask×1.05,
 * minSell))` — determined to cross, yet not exceeding the exchange's allowed
 * buy-price cap. When the limit band is unavailable (exchange doesn't expose
 * that endpoint), fall back to `ask×1.1`.
 */
async function crossingBuyPx(): Promise<string> {
  const bk = await pub.getOrderBook(ref, 5);
  const bestAsk = Number(bk.asks?.[0]?.[0] ?? picked!.ask);
  let want = bestAsk * 1.05;
  let cap = bestAsk * 1.1;
  const band = pub.getPriceLimit
    ? await pub.getPriceLimit(ref).catch(() => undefined)
    : undefined;
  const maxBuy = Number((band as { maxBuy?: string } | undefined)?.maxBuy ?? 0);
  const minSell = Number(
    (band as { minSell?: string } | undefined)?.minSell ?? 0,
  );
  // Even the lowest price sellers may quote is above the book's ask → the book
  // is stale; go by the limit band
  if (minSell > 0) want = Math.max(want, minSell);
  if (maxBuy > 0) cap = maxBuy;
  return toTick(Math.min(want, cap), 'ceil');
}
const LOTS = EXCHANGE === 'deribit' ? '0.1' : '1';
if (!(picked.multiplier > 0))
  picked.multiplier = EXCHANGE === 'deribit' ? 1 : 0.01;
const BASE = String(Number(LOTS) * picked.multiplier);
const lowPx = toTick(picked.bid * 0.4);

// ---------- Templates ----------
const mkTemplate = async (
  name: string,
  tp: unknown,
  sl: unknown,
  be = false,
) => {
  const [row] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name: `${name}-${Date.now()}`,
      scope: 'option',
      mode: 'all',
      // The rule list (#1491 phase ④): single-leg rows are refused at
      // placement; the helper raises the legs into what the routes store
      ...optionRuleListColumns({
        takeProfit: tp as never,
        stopLoss: sl as never,
        breakevenAfterTp: be,
      }),
    })
    .returning();
  if (!row) throw new Error('模板创建失败');
  return row;
};
const T_LIMIT = await mkTemplate(
  'audit-limit',
  {
    triggerType: 'market_trigger',
    value: '30',
    execution: 'limit',
    limitOffset: '1',
  },
  {
    triggerType: 'market_trigger',
    value: '20',
    execution: 'limit',
    limitOffset: '1',
  },
);
const T_STAGED = await mkTemplate(
  'audit-staged-trail',
  {
    triggerType: 'market_trigger',
    execution: 'staged',
    stages: [
      { value: '10', ratio: '50' },
      { value: '20', ratio: '50' },
    ],
  },
  {
    triggerType: 'market_trigger',
    value: '5',
    execution: 'trailing',
    trailingOffset: '2',
  },
  true,
);

const legsOf = (localOrderId: string) =>
  db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, localOrderId),
    orderBy: desc(conditionalOrders.createdAt),
  });
const legsSummary = (rows: { kind: string; status: string; spec: unknown }[]) =>
  rows
    .map(
      (r) =>
        `${r.kind}:${r.status}:${(r.spec as { execution?: { type?: string } })?.execution?.type ?? '?'}`,
    )
    .join(',');
const rowOf = (id: string) =>
  db.query.orders.findFirst({ where: eq(orders.id, id) });
const exOpenForSymbol = async () =>
  (await client.getOpenOrders('option')).filter(
    (o) => o.ref.symbol === picked!.symbol,
  );
const sync = () =>
  syncOptionActivity(userId, EXCHANGE, { force: true, accountId: account.id });

const created: string[] = []; // local order ids we placed
const condCreated: string[] = [];
const t0 = new Date();

const base = {
  exchange: EXCHANGE,
  underlying: 'BTC' as const,
  settle: 'coin' as const,
  expiryTs: picked.expiryTs,
  symbol: picked.symbol,
  quantity: LOTS,
};

async function place(label: string, req: Record<string, unknown>) {
  const r = await placeProOptionOrder(userId, { ...base, ...req } as never);
  if (r.ok && 'scheduled' in r) {
    console.log(`  [${label}] scheduled → ${j(r.scheduled)}`);
  } else if (r.ok) {
    const res = r.result as Record<string, unknown>;
    if (typeof res.orderId === 'string') created.push(res.orderId);
    console.log(
      `  [${label}] ok → ${j({ orderId: res.orderId, status: res.status, filled: res.filledQuantity, price: res.price, tif: res.timeInForce, type: res.orderType, tpsl: res.tpsl, scheduled: res.scheduled ?? res.conditionalOrderId })}`,
    );
  } else {
    console.log(`  [${label}] fail → ${j(r)}`);
  }
  return r;
}

try {
  if (CLOSE_SYMBOL) {
    console.log(`\n--- 既有仓位市价平仓（产品路径） ${CLOSE_SYMBOL} ---`);
    await sync();
    const pos = await db.query.optionPositions.findFirst({
      where: and(
        eq(schema.optionPositions.exchangeAccountId, account.id),
        eq(schema.optionPositions.symbol, CLOSE_SYMBOL),
      ),
    });
    console.log(`  本地快照: ${j(pos?.data)}`);
    const lim = await (pub.getPriceLimit
      ? pub
          .getPriceLimit({
            exchange: EXCHANGE,
            marketType: 'option',
            symbol: CLOSE_SYMBOL,
          })
          .catch((e: Error) => `ERR ${e.message}`)
      : 'n/a');
    const bk = await pub
      .getOrderBook(
        { exchange: EXCHANGE, marketType: 'option', symbol: CLOSE_SYMBOL },
        3,
      )
      .catch(() => undefined);
    console.log(
      `  限价带: ${j(lim)}  盘口 bid=${bk?.bids?.[0]?.[0]} ask=${bk?.asks?.[0]?.[0]}`,
    );
    const qty = String((pos?.data as { quantity?: string })?.quantity ?? '0');
    const r = await closeOptionPosition(userId, {
      exchange: EXCHANGE,
      symbol: CLOSE_SYMBOL,
      positionSide: 'long',
      baseQty: qty,
      execution: 'market',
    });
    console.log(`  平仓回执: ${j(r)}`);
    check(
      '市价平仓要么受理要么给出确定性拒因',
      r.ok ||
        (r.status === 422 &&
          [
            'price_band_blocked',
            'no_position',
            'no_closable_quantity',
          ].includes(r.error)),
      j(
        r.ok
          ? (r.result as { filledQuantity?: string }).filledQuantity
          : r.error,
      ),
    );
    await sync();
    const after = await db.query.optionPositions.findFirst({
      where: and(
        eq(schema.optionPositions.exchangeAccountId, account.id),
        eq(schema.optionPositions.symbol, CLOSE_SYMBOL),
      ),
    });
    console.log(`  平仓后快照: ${j(after?.data ?? null)}`);
    const closes = await db.query.positionLotCloses.findMany({
      where: and(
        eq(positionLotCloses.exchangeAccountId, account.id),
        eq(positionLotCloses.symbol, CLOSE_SYMBOL),
        gt(positionLotCloses.closedAt, t0),
      ),
    });
    console.log(
      `  本轮 lot close 行: ${j(closes.map((c) => ({ qty: c.qty, px: c.closePrice, pnl: c.realizedPnlUsd, basis: c.pnlBasis })))}`,
    );
    if (r.ok)
      check(
        '平仓成交后 lot close 行 pnl_basis 不是 unknown',
        closes.length > 0 && closes.every((c) => c.pnlBasis !== 'unknown'),
        j(closes.map((c) => c.pnlBasis)),
      );
  } else if (ENGINE) {
    // ================= Phase C: engine drives real platform-leg triggers
    const T_ENG = await mkTemplate(
      'audit-engine',
      { triggerType: 'market_trigger', value: '30', execution: 'market' },
      {
        triggerType: 'market_trigger',
        value: '20',
        execution: 'limit',
        limitOffset: '1',
      },
    );
    let stubPrice = 0;
    const bus = new PriceBus();
    const busStub = bus as unknown as {
      lastTicker: (...a: unknown[]) => unknown;
      lastIndex: (...a: unknown[]) => unknown;
      subscribeTicker: (...a: unknown[]) => () => void;
    };
    // The same stub for the underlying index price (the C8 underlying-source
    // branch): which track gets fed is decided by the leg's own source
    busStub.lastIndex = () => ({ price: String(stubPrice), ts: Date.now() });
    busStub.lastTicker = () => ({
      ref,
      last: String(stubPrice),
      bid: String(stubPrice),
      ask: String(stubPrice),
      markPrice: String(stubPrice),
      volume24h: '0',
      change24hPct: '0',
      ts: Date.now(),
    });
    busStub.subscribeTicker = () => () => {};
    const monitor = new ConditionalOrderMonitor(bus, new ConditionalExecutor());
    type Tracked = {
      row: typeof conditionalOrders.$inferSelect;
      state: Record<string, unknown>;
      unsubs: (() => void)[];
      executing: boolean;
      lastStatePersist: number;
      cycleAttempts: number;
      rearms: number;
      rearmUntil: number;
      entryWaits: number;
    };
    const m = monitor as unknown as {
      tracked: Map<string, Tracked>;
      inflight: Set<Promise<void>>;
      evaluate(t: Tracked, a: AccountRow): void;
      checkActivation(t: Tracked, a: AccountRow): Promise<void>;
    };
    const acct = account as unknown as AccountRow;
    const track = async (id: string): Promise<Tracked> => {
      const row = await db.query.conditionalOrders.findFirst({
        where: eq(conditionalOrders.id, id),
      });
      if (!row) throw new Error('leg gone');
      const ex = m.tracked.get(id);
      if (ex) {
        ex.row = row;
        if (!ex.executing)
          ex.state = (row.state ?? {}) as Record<string, unknown>;
        return ex;
      }
      const t: Tracked = {
        row,
        state: (row.state ?? {}) as Record<string, unknown>,
        unsubs: [],
        executing: false,
        lastStatePersist: 0,
        cycleAttempts: 0,
        rearms: 0,
        rearmUntil: 0,
        entryWaits: 0,
      };
      m.tracked.set(id, t);
      return t;
    };
    const feed = async (t: Tracked, price: number) => {
      stubPrice = price;
      m.evaluate(t, acct);
      await Promise.allSettled([...m.inflight]);
      await sleep(400);
    };
    const activate = async (ids: string[]) => {
      for (const id of ids) {
        const t = await track(id);
        await m.checkActivation(t, acct);
      }
    };
    const legRow = (id: string) =>
      db.query.conditionalOrders.findFirst({
        where: eq(conditionalOrders.id, id),
      });
    const childOrders = (legId: string) =>
      db.query.orders.findMany({ where: eq(orders.conditionalOrderId, legId) });
    const exPos = async () =>
      (await client.getPositions('option')).find(
        (p) => p.ref.symbol === picked!.symbol,
      );
    const openWith = async (
      label: string,
      templateId: string,
      lots: string,
    ) => {
      const r = await place(label, {
        quantity: lots,
        priceOption: 'custom',
        customPrice: await crossingBuyPx(),
        orderType: 'limit',
        timeInForce: 'ioc',
        templateId,
        cancelConflicts: true,
      });
      if (!r.ok || 'scheduled' in r) throw new Error(`${label} 开仓失败`);
      const res = r.result as {
        orderId: string;
        filledQuantity?: string;
        avgFillPrice?: string;
      };
      check(
        `${label} 成交`,
        Number(res.filledQuantity ?? 0) > 0,
        `${res.filledQuantity}@${res.avgFillPrice}`,
      );
      await sync();
      const legs = await legsOf(res.orderId);
      await activate(legs.map((l) => l.id));
      const after = await legsOf(res.orderId);
      check(
        `${label} 成交后腿全部 active`,
        after.length > 0 && after.every((l) => l.status === 'active'),
        legsSummary(after),
      );
      console.log(
        `  ${label} 腿: ${j(after.map((l) => ({ id: l.id.slice(0, 8), kind: l.kind, st: l.status, spec: l.spec, state: l.state })))}`,
      );
      return {
        orderId: res.orderId,
        legs: after,
        fill: Number(res.avgFillPrice ?? 0),
      };
    };
    const trig = (l: { spec: unknown }) =>
      Number((l.spec as { trigger?: { price?: string } }).trigger?.price ?? 0);

    /**
     * C5 (Issue #521): with per-order legs on two orders of one contract, the
     * user partially closes in the exchange app, then one order's SL
     * triggers — the SL may close only "what this order has left right now",
     * not extra from other orders on the same contract.
     *
     * A and B open 2 contracts each in turn (A older, deducted first by FIFO)
     * **with the template attached at entry** → sell 1 contract **directly
     * via the adapter** (no local order = other-client fill, same as closing
     * in the app) → sync records it on A in the ledger → feed a price to hit
     * A's SL. Expected: A's SL closes 1 contract, the position keeps B's 2;
     * before the fix: it closed 2, eating 1 of B's.
     *
     * Until #1492 stage 7 the legs came from the position batch attach
     * (`scope=all`, base frozen into each leg from the ledger). That entry
     * is retired; per-order legs now only come from the order itself, and
     * an option entry leg isn't frozen (engine monitor `frozenBaseQtyFor`):
     * its base is the source fill, shrunk by the manual closes the ledger
     * books on the order's lots (executor `ledgerShrunkBase`) — the same
     * #521 guarantee through the unfrozen path.
     */
    const runC5 = async () => {
      console.log(
        '\n--- C5 随单止盈止损 → 他端部分平仓 → 止损只平本单剩余（#521） ---',
      );
      const T_C5 = await mkTemplate('audit-521', null, {
        triggerType: 'market_trigger',
        value: '20',
        execution: 'market',
      });
      try {
        const lots2 = String(Number(LOTS) * 2);
        const base2 = Number(lots2) * picked!.multiplier;
        const lot1 = Number(LOTS) * picked!.multiplier;
        const openWithTpsl = async (label: string) => {
          const r = await place(label, {
            quantity: lots2,
            templateId: T_C5.id,
            priceOption: 'custom',
            customPrice: await crossingBuyPx(),
            orderType: 'limit',
            timeInForce: 'ioc',
            cancelConflicts: true,
          });
          if (!r.ok || 'scheduled' in r) throw new Error(`${label} 开仓失败`);
          // The ack's filledQuantity is in contracts (same basis as the order
          // quantity), not base
          const res = r.result as { orderId: string; filledQuantity?: string };
          const full =
            Math.abs(Number(res.filledQuantity ?? 0) - Number(lots2)) < 1e-9;
          check(`${label} 开 ${lots2} 张全部成交`, full, res.filledQuantity);
          if (!full) throw new Error(`${label} 未全部成交，判据不成立`);
          return res.orderId;
        };
        const a = await openWithTpsl('C5-A');
        // The two fills land in different milliseconds, fixing FIFO order
        await sleep(1100);
        const b = await openWithTpsl('C5-B');
        await sync();
        const slOf = async (orderId: string) =>
          (await legsOf(orderId)).find(
            (l) => l.kind === 'sl' && ['pending', 'active'].includes(l.status),
          );
        const slA = await slOf(a);
        const slB = await slOf(b);
        if (!slA || !slB) throw new Error('C5 开仓后找不到两单的止损腿');
        for (const [n, l] of [
          ['A', slA],
          ['B', slB],
        ] as const)
          console.log(`  C5 ${n} 止损腿 spec=${j(l.spec)}`);
        const specOf = (l: { spec: unknown }) => l.spec as { baseQty?: string };
        // Entry legs aren't frozen: the base is each order's own fill,
        // shrunk by the ledger at trigger (see the C5 header)
        check(
          'C5 随单腿不冻结（基数取本单成交，触发时按台账扣减）',
          specOf(slA).baseQty === undefined &&
            specOf(slB).baseQty === undefined,
          `${specOf(slA).baseQty}/${specOf(slB).baseQty}`,
        );

        // —— Other-client sell of 1 contract: directly via the adapter, no
        // local order row ——
        const pos0 = await exPos();
        if (!pos0) throw new Error('C5 开仓后交易所查不到仓位');
        const bk = await pub.getOrderBook(ref, 5);
        const bestBid = Number(bk.bids?.[0]?.[0] ?? picked!.bid);
        const band = pub.getPriceLimit
          ? await pub.getPriceLimit(ref).catch(() => undefined)
          : undefined;
        const minSell = Number(
          (band as { minSell?: string } | undefined)?.minSell ?? 0,
        );
        const sellPx = toTick(Math.max(bestBid * 0.95, minSell), 'ceil');
        const ext = await client.placeOrder({
          ref,
          side: 'sell',
          type: 'limit',
          price: sellPx,
          quantity: String(lot1),
          timeInForce: 'ioc',
          ...(pos0.marginMode ? { marginMode: pos0.marginMode } : {}),
          clientOrderId: `ext521${Date.now().toString(36)}`,
        });
        console.log(`  C5 他端卖出 1 张 @${sellPx}: ${j(ext)}`);
        // The fills endpoint is slower than the positions endpoint: sync until
        // the ledger records this 1 contract on A's lot
        let manualOnA = 0;
        for (let i = 0; i < 12 && manualOnA < lot1 - 1e-9; i++) {
          await sleep(2500);
          await sync();
          // How much of A's lot got closed = 2 contracts − remainder (A had no
          // closes before this)
          const lotsA = await db.query.positionLots.findMany({
            where: eq(positionLots.orderId, a),
          });
          manualOnA =
            base2 - lotsA.reduce((n, l) => n + Number(l.remainingQty), 0);
        }
        const posMid = await exPos();
        check(
          'C5 他端卖出后台账把 1 张记在 A 上（FIFO）',
          Math.abs(manualOnA - lot1) < 1e-9,
          `A 已被平 ${manualOnA} 仓位 ${posMid?.quantity}`,
        );
        if (Math.abs(manualOnA - lot1) > 1e-9)
          throw new Error('C5 台账没追上他端成交，后面的判据不成立');

        // —— Hit A's SL ——
        const tA = await track(slA.id);
        await m.checkActivation(tA, acct);
        await feed(await track(slA.id), trig(slA) * 0.95);
        await sleep(1500);
        const rA = await legRow(slA.id);
        const chA = await childOrders(slA.id);
        const soldByA = chA.reduce((n, o) => n + Number(o.filledQuantity), 0);
        const posEnd = await exPos();
        console.log(
          `  C5 A 止损腿: ${rA?.status} err=${rA?.error}; 子单 ${j(chA.map((o) => `${o.status}/${o.filledQuantity}/${o.quantity}`))} 仓位 ${posEnd?.quantity ?? 0}`,
        );
        check(
          'C5 A 的止损只平 A 此刻剩下的 1 张（不多平 B）',
          Math.abs(soldByA - lot1) < 1e-9,
          `平了 ${soldByA}（修复前会平 ${base2}）`,
        );
        check(
          'C5 仓位剩 B 的 2 张',
          !!posEnd && Math.abs(Number(posEnd.quantity) - base2) < 1e-9,
          String(posEnd?.quantity ?? 0),
        );
        const rB = await legRow(slB.id);
        check('C5 B 的止损腿仍在管', rB?.status === 'active', rB?.status);
      } finally {
        await db
          .update(tpslTemplates)
          .set({ deletedAt: new Date() })
          .where(eq(tpslTemplates.id, T_C5.id));
      }
    };

    /**
     * C6 (Issue #729): same-side total > 100%, first come first served. TP
     * +10% close 50%, +20% close 100% (150% total), opening 2 contracts: tier
     * 1 closes half; tier 2 is a whole leg with ratio 100 whose target qty =
     * base − already closed in the group (executor's wholeLeg branch), so it
     * can only close the remaining half — closing 100% × base would be an
     * over-close (for an option buyer an over-close = selling to open short).
     * Once fully closed, the group's SL is reaped by whole-leg OCO.
     *
     * The quantity criteria **don't compare units**: the child order qty basis
     * (contracts / coins) varies by exchange, so this only compares "tier 2
     * child order total = tier 1 child order total" and "position at zero";
     * together the two mean "closes only the remainder".
     */
    const runC6 = async () => {
      console.log(
        '\n--- C6 同侧合计 > 100%：+10% 平 50% / +20% 平 100%，先到先得（#729） ---',
      );
      const T_C6 = await mkTemplate(
        'audit-729',
        {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [
            { value: '10', ratio: '50' },
            { value: '20', ratio: '100' },
          ],
        },
        { triggerType: 'market_trigger', value: '50', execution: 'market' },
      );
      try {
        const c6 = await openWith('C6', T_C6.id, String(Number(LOTS) * 2));
        const tps = c6.legs
          .filter((l) => l.kind === 'tp')
          .sort((a, b) => trig(a) - trig(b));
        const sl6 = c6.legs.find((l) => l.kind === 'sl');
        const ratioOf = (l: { spec: unknown }) =>
          (l.spec as { ratioPct?: string }).ratioPct;
        check(
          'C6 两档止盈按比例原样落库（50 / 100，合计 150 不被拒）',
          j(tps.map(ratioOf)) === j(['50', '100']) && !!sl6,
          j(tps.map(ratioOf)),
        );
        const [s0, s1] = tps;
        if (!s0 || !s1 || !sl6) return;
        const qtySum = (rows: { quantity: string }[]) =>
          rows.reduce((a, o) => a + Number(o.quantity), 0);

        await feed(await track(s0.id), trig(s0) * 1.001);
        const st0 = await legRow(s0.id);
        const ch0 = await childOrders(s0.id);
        check(
          'C6 首档 done 且只平一半',
          st0?.status === 'done' &&
            Math.abs(Number((await exPos())?.quantity ?? 0) - Number(BASE)) <
              1e-9,
          `${st0?.status} 子单 ${j(ch0.map((o) => `${o.status}/${o.filledQuantity}/${o.quantity}`))} 仓位 ${j((await exPos()) ?? null)}`,
        );

        await feed(await track(s1.id), trig(s1) * 1.001);
        await sleep(1200);
        const st1 = await legRow(s1.id);
        const ch1 = await childOrders(s1.id);
        const posEnd = await exPos();
        console.log(
          `  C6 第二档: ${st1?.status} 子单 ${j(ch1.map((o) => `${o.status}/${o.filledQuantity}/${o.quantity}`))} 仓位 ${j(posEnd ?? null)}`,
        );
        check(
          'C6 第二档（100%）只平剩余：子单总量 = 首档，且仓位归零',
          st1?.status === 'done' &&
            ch1.length > 0 &&
            Math.abs(qtySum(ch1) - qtySum(ch0)) < 1e-9 &&
            !posEnd,
          `首档 ${qtySum(ch0)} 第二档 ${qtySum(ch1)} 仓位 ${j(posEnd ?? null)}`,
        );
        const sl6End = await legRow(sl6.id);
        check(
          'C6 组平满后止损腿被收割（不再 active）',
          sl6End?.status !== 'active' && sl6End?.status !== 'pending',
          `${sl6End?.status} err=${sl6End?.error}`,
        );
      } finally {
        await db
          .update(tpslTemplates)
          .set({ deletedAt: new Date() })
          .where(eq(tpslTemplates.id, T_C6.id));
      }
    };

    /**
     * C7 (Issue #730): staged TP tiers as limit. +10% close 50% (limit, 1%
     * offset) / +20% close 50% (market), opening 2 contracts. Guards what's
     * unique to limit tiers — the same criteria as C2 (single-tier limit SL):
     * the child order is a limit, price = trigger price offset by 1% (an
     * option buyer's close is always a sell, offset downward), GTC, and it
     * really reached the exchange; the other tier is still market and managed
     * as is.
     *
     * "Resting or filled" both pass: the fed price is a stub, the real book
     * didn't move, and whether it fills is up to the book (same as the C2
     * comment). A resting limit order must be **cancelled first, then synced
     * locally**, otherwise it occupies the closable qty and cleanup can't
     * close (C2 hit this).
     */
    const runC7 = async () => {
      console.log(
        '\n--- C7 止盈分批档限价：+10% 限价平 50%（让价 1%）/ +20% 市价平 50%（#730） ---',
      );
      const T_C7 = await mkTemplate(
        'audit-730',
        {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [
            { value: '10', ratio: '50', execution: 'limit', limitOffset: '1' },
            { value: '20', ratio: '50' },
          ],
        },
        { triggerType: 'market_trigger', value: '50', execution: 'market' },
      );
      try {
        const c7 = await openWith('C7', T_C7.id, String(Number(LOTS) * 2));
        const tps = c7.legs
          .filter((l) => l.kind === 'tp')
          .sort((a, b) => trig(a) - trig(b));
        const [s0, s1] = tps;
        const execOf = (l: { spec: unknown }) =>
          (l.spec as { execution?: unknown }).execution;
        check(
          'C7 两档的执行方式原样落库（限价 + 让价 1% / 市价）',
          j(tps.map(execOf)) ===
            j([{ type: 'limit', limitOffsetPct: '1' }, { type: 'market' }]),
          j(tps.map(execOf)),
        );
        if (!s0 || !s1) return;

        await feed(await track(s0.id), trig(s0) * 1.001);
        await sleep(1500);
        let ch = await childOrders(s0.id);
        console.log(
          `  C7 限价档子单: ${j(ch.map((o) => ({ st: o.status, type: o.type, px: o.price, tif: o.timeInForce, filled: o.filledQuantity, exId: o.exchangeOrderId })))}`,
        );
        const wantPx = trig(s0) * 0.99;
        check(
          'C7 限价档子单是 GTC 限价、价格 = 触发价让价 1%',
          ch.length === 1 &&
            ch[0]!.type === 'limit' &&
            ch[0]!.timeInForce === 'gtc' &&
            Math.abs(Number(ch[0]!.price) - wantPx) <= picked.tick * 5 + 1e-9,
          `type=${ch[0]?.type} tif=${ch[0]?.timeInForce} px=${ch[0]?.price} want≈${wantPx}`,
        );
        const exChild = ch[0]?.exchangeOrderId
          ? await client
              .getOrder(ref, { orderId: ch[0].exchangeOrderId })
              .catch(() => undefined)
          : undefined;
        check(
          'C7 限价子单到达交易所且状态正常（挂住或成交，随盘口而定）',
          !!exChild &&
            ['open', 'partiallyFilled', 'filled'].includes(exChild.status),
          `ex=${exChild?.status ?? '查不到'}`,
        );
        const s1Row = await legRow(s1.id);
        check(
          'C7 市价档不受影响：仍在管',
          s1Row?.status === 'active',
          s1Row?.status,
        );
        // Cleanup: cancel the resting limit order and persist locally, then
        // close at market (same order as C2; rationale there)
        if (ch[0]?.exchangeOrderId && exChild?.status !== 'filled') {
          await client
            .cancelOrder(ref, { orderId: ch[0].exchangeOrderId })
            .catch(() => {});
          await sync();
          ch = await childOrders(s0.id);
        }
        for (const l of await legsOf(c7.orderId)) {
          if (l.status === 'active' || l.status === 'pending')
            await cancelConditionalOrder(userId, l.id).catch(() => {});
        }
        const pos7 = await exPos();
        if (pos7) {
          const back = await closeOptionPosition(userId, {
            exchange: EXCHANGE,
            symbol: picked.symbol,
            positionSide: 'long',
            baseQty: String(pos7.quantity),
            execution: 'market',
          });
          console.log(`  C7 收尾市价平回: ${j(back)}`);
        }
        await sync();
        check(
          'C7 收尾后仓位归零',
          !(await exPos()),
          j((await exPos()) ?? null),
        );
      } finally {
        await db
          .update(tpslTemplates)
          .set({ deletedAt: new Date() })
          .where(eq(tpslTemplates.id, T_C7.id));
      }
    };

    if (ONLY_C5) {
      await runC5();
    }
    if (ONLY_C6) {
      await runC6();
    }
    /**
     * C8 (Issue #734): trailing SL tracks from entry — **no rise first; a
     * straight X% pullback triggers**. A trailing SL used to require rising to
     * the activation price first, leaving no SL at all until then; this
     * branch is exactly that gap. Two branches: the premium axis (anchor = avg
     * fill price, callback 10%) and the underlying price (anchor = underlying
     * index price at order time, callback 2% — a cross-contract source's
     * anchor isn't re-anchored on fill). The script picks a call; the put
     * direction (line above) is covered by planner unit tests.
     */
    const runC8 = async () => {
      console.log(
        '\n--- C8 止损移动开仓即跟踪：不先涨、直接回撤即触发（#734） ---',
      );
      const branches = [
        { tag: 'C8a 权利金', source: 'premium' as const, cb: '10' },
        { tag: 'C8b 标的价', source: 'underlying' as const, cb: '2' },
      ];
      for (const b of branches) {
        const T = await mkTemplate(`audit-734-${b.source}`, null, {
          triggerType: 'market_trigger',
          execution: 'trailing',
          trailingOffset: b.cb,
          triggerPriceSource: b.source,
        });
        try {
          const o = await openWith(b.tag, T.id, LOTS);
          const sl = o.legs.find((l) => l.kind === 'sl');
          if (!sl) {
            check(`${b.tag} 止损腿已建`, false, j(o.legs));
            continue;
          }
          const sp = sl.spec as {
            anchorPremium?: string;
            trigger?: { refPrice?: string; price?: string };
            trailing?: { activationPrice?: string; hardStopPrice?: string };
          };
          const anchor = Number(
            b.source === 'premium' ? sp.anchorPremium : sp.trigger?.refPrice,
          );
          const want = anchor * (1 - Number(b.cb) / 100);
          check(
            `${b.tag}：激活价 = 锚点、硬止损线 = 锚点 × (1 − ${b.cb}%)`,
            anchor > 0 &&
              Number(sp.trailing?.activationPrice) === anchor &&
              Math.abs(Number(sp.trailing?.hardStopPrice) - want) <=
                want * 1e-9,
            j(sp),
          );
          // Between the anchor and the hard stop line: not activated, but not
          // crossed either — no trigger
          await feed(await track(sl.id), anchor * (1 - Number(b.cb) / 200));
          check(
            `${b.tag}：回撤一半不触发`,
            (await legRow(sl.id))?.status === 'active',
            (await legRow(sl.id))?.status,
          );
          // Drop straight through the hard stop line (never having risen):
          // triggers, closes
          await feed(await track(sl.id), want * 0.995);
          await sleep(1200);
          const end = await legRow(sl.id);
          const ch = await childOrders(sl.id);
          console.log(
            `  ${b.tag} 触发后: ${end?.status} 子单 ${j(ch.map((c) => `${c.status}/${c.filledQuantity}`))}`,
          );
          check(
            `${b.tag}：不先涨、直接跌穿硬止损线即触发平仓`,
            end?.status === 'done' && !(await exPos()),
            `${end?.status} err=${end?.error} 仓位 ${j((await exPos()) ?? null)}`,
          );
        } finally {
          await db
            .update(tpslTemplates)
            .set({ deletedAt: new Date() })
            .where(eq(tpslTemplates.id, T.id));
        }
      }
    };
    if (ONLY_C7) {
      await runC7();
    }
    /**
     * C9 (Issue #736): staged TP + trailing finisher. +10% close 50%, the
     * remaining 50% taken by the finisher leg: activation +15%, callback 2%.
     * Opening 2 contracts. Guards: the finisher leg is persisted with its ratio
     * as is and stageIndex continues the sequence; tier 1 closes only half;
     * after the finisher activates, the callback trigger closes only the
     * remaining half and the position goes to zero; once the group is fully
     * closed the SL is reaped. The template is persisted directly (bypassing
     * lowering): this branch verifies engine and the planner; lowering and zod
     * are guarded by unit tests.
     */
    const runC9 = async () => {
      console.log(
        '\n--- C9 止盈分批 + 移动收尾：+10% 平 50% / 收尾 激活 +15% 回撤 2% 平 50%（#736） ---',
      );
      const T_C9 = await mkTemplate(
        'audit-736',
        {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [{ value: '10', ratio: '50' }],
          trailingTail: { value: '15', trailingOffset: '2', ratio: '50' },
        },
        { triggerType: 'market_trigger', value: '50', execution: 'market' },
      );
      try {
        const c9 = await openWith('C9', T_C9.id, String(Number(LOTS) * 2));
        const tps = c9.legs.filter((l) => l.kind === 'tp');
        const sp = (l: { spec: unknown }) =>
          l.spec as {
            stageIndex?: number;
            ratioPct?: string;
            trailing?: { activationPrice?: string; callbackPct?: string };
          };
        const stage = tps.find((l) => !sp(l).trailing);
        const tail = tps.find((l) => sp(l).trailing);
        const sl9 = c9.legs.find((l) => l.kind === 'sl');
        check(
          'C9 收尾腿落库：比例 50、stageIndex 接在分档后面、回撤 2%',
          !!stage &&
            !!tail &&
            sp(tail).ratioPct === '50' &&
            sp(tail).stageIndex === 1 &&
            sp(stage).stageIndex === 0 &&
            sp(tail).trailing?.callbackPct === '2',
          j(tps.map((l) => sp(l))),
        );
        if (!stage || !tail || !sl9) return;
        const act = Number(sp(tail).trailing?.activationPrice);

        await feed(await track(stage.id), trig(stage) * 1.001);
        check(
          'C9 首档 done 且只平一半',
          (await legRow(stage.id))?.status === 'done' &&
            Math.abs(Number((await exPos())?.quantity ?? 0) - Number(BASE)) <
              1e-9,
          j((await exPos()) ?? null),
        );
        /**
         * Finisher: cross the activation price → a 3% (> 2%) pullback from
         * that moment's extreme triggers. No "push it up a bit more" first:
         * before every feed this script's `track()` overwrites memory with the
         * DB state, and the extreme is persisted with throttling
         * (STATE_PERSIST_MS), so the extra rise would be washed out, the
         * callback would be computed from a lower extreme and never reach 2%
         * (the first run went red exactly this way). The extreme at the moment
         * of activation is persisted along with activation, so it's reliable.
         */
        await feed(await track(tail.id), act * 1.01);
        const tr9 = await legRow(tail.id);
        check(
          'C9 收尾腿越过激活价后开始跟踪',
          !!(tr9?.state as { trailingActivated?: boolean })
            ?.trailingActivated && tr9?.status === 'active',
          j(tr9?.state),
        );
        const peak = Number(
          (tr9?.state as { trailingExtreme?: string })?.trailingExtreme ??
            act * 1.01,
        );
        await feed(await track(tail.id), peak * 0.97);
        await sleep(1200);
        const tailEnd = await legRow(tail.id);
        const chTail = await childOrders(tail.id);
        const chStage = await childOrders(stage.id);
        const qty = (rows: { quantity: string }[]) =>
          rows.reduce((a, o) => a + Number(o.quantity), 0);
        console.log(
          `  C9 收尾: ${tailEnd?.status} 子单 ${j(chTail.map((o) => `${o.status}/${o.filledQuantity}/${o.quantity}`))} 仓位 ${j((await exPos()) ?? null)}`,
        );
        check(
          'C9 收尾回撤触发只平剩余（子单量 = 首档），仓位归零',
          tailEnd?.status === 'done' &&
            chTail.length > 0 &&
            Math.abs(qty(chTail) - qty(chStage)) < 1e-9 &&
            !(await exPos()),
          `首档 ${qty(chStage)} 收尾 ${qty(chTail)} 仓位 ${j((await exPos()) ?? null)}`,
        );
        const slEnd = await legRow(sl9.id);
        check(
          'C9 组平满后止损腿被收割（不再 active）',
          slEnd?.status !== 'active' && slEnd?.status !== 'pending',
          `${slEnd?.status} err=${slEnd?.error}`,
        );
      } finally {
        await db
          .update(tpslTemplates)
          .set({ deletedAt: new Date() })
          .where(eq(tpslTemplates.id, T_C9.id));
      }
    };
    if (ONLY_C8) {
      await runC8();
    }
    if (ONLY_C9) {
      await runC9();
    }
    /**
     * C10 (Issue #1488): breakeven backstop. TP +10% / +20% close 50% each,
     * stop −30% close **25%** + breakeven → the planner adds a backstop
     * (ratio 100, no trigger price). Opening 2 contracts. Guards: the
     * backstop is stored dormant; before TP1 a premium below the anchor
     * (above the −30% stop) fires nothing; TP1 fills → settle's ratchet arms
     * it (#728 fee basis, or the entry price when the real breakeven is past
     * the fed price); a premium under that line → the backstop closes the
     * **whole remaining contract** (the user stop's 25% wouldn't), the group
     * is reaped.
     */
    const runC10 = async () => {
      console.log(
        '\n--- C10 保本兜底：止损只平 25%，首档止盈后剩余仓位全在保本价止损（#1488） ---',
      );
      const T_C10 = await mkTemplate(
        'audit-1488',
        {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [
            { value: '10', ratio: '50' },
            { value: '20', ratio: '50' },
          ],
        },
        {
          triggerType: 'market_trigger',
          execution: 'staged',
          stages: [{ value: '30', ratio: '25' }],
        },
        true,
      );
      try {
        const c10 = await openWith('C10', T_C10.id, String(Number(LOTS) * 2));
        const sp = (l: { spec: unknown }) =>
          l.spec as {
            role?: string;
            ratioPct?: string;
            anchorPremium?: string;
            breakevenAfterTp?: boolean;
            trigger?: { price?: string };
          };
        const tps = c10.legs
          .filter((l) => l.kind === 'tp')
          .sort((a, b) => trig(a) - trig(b));
        const backstop = c10.legs.find(
          (l) => sp(l).role === 'breakevenBackstop',
        );
        const userSl = c10.legs.find(
          (l) => l.kind === 'sl' && sp(l).role === undefined,
        );
        check(
          'C10 落腿：两档止盈 + 25% 止损 + 保本兜底（比例 100、无触发价、带保本标记）',
          tps.length === 2 &&
            sp(userSl ?? { spec: {} }).ratioPct === '25' &&
            !!backstop &&
            sp(backstop).ratioPct === '100' &&
            sp(backstop).trigger?.price === undefined &&
            sp(backstop).breakevenAfterTp === true,
          j(c10.legs.map((l) => ({ kind: l.kind, ...sp(l) }))),
        );
        if (!backstop || !userSl || !tps[0]) return;
        const anchor = Number(sp(backstop).anchorPremium);
        await feed(await track(backstop.id), anchor * 0.9);
        check(
          'C10 首档前权利金跌破开仓价（仍在 −30% 止损之上）：兜底不触发',
          (await legRow(backstop.id))?.status === 'active',
          (await legRow(backstop.id))?.status,
        );
        await feed(await track(tps[0].id), trig(tps[0]) * 1.001);
        const armed = await legRow(backstop.id);
        const floor = Number(
          (armed?.state as { breakevenFloor?: string } | null)
            ?.breakevenFloor ?? 0,
        );
        check(
          'C10 首档止盈成交 → 兜底被抬到保本线（≥ 开仓价）',
          (await legRow(tps[0].id))?.status === 'done' &&
            (armed?.state as { breakevenApplied?: boolean } | null)
              ?.breakevenApplied === true &&
            floor >= anchor,
          `floor=${floor} anchor=${anchor} state=${j(armed?.state)}`,
        );
        await feed(await track(backstop.id), floor * 0.98);
        await sleep(1200);
        const end = await legRow(backstop.id);
        check(
          'C10 跌破保本线：兜底整腿平掉剩余（仓位归零，不止 25%）',
          end?.status === 'done' && !(await exPos()),
          `${end?.status} err=${end?.error} 仓位 ${j((await exPos()) ?? null)}`,
        );
        const rest = await Promise.all(
          [tps[1], userSl].flatMap((l) => (l ? [legRow(l.id)] : [])),
        );
        check(
          'C10 组里其余腿（二档止盈、用户止损）被收割',
          rest.every((r) => r?.status !== 'active' && r?.status !== 'pending'),
          j(rest.map((r) => `${r?.kind}:${r?.status}/${r?.error}`)),
        );
      } finally {
        await db
          .update(tpslTemplates)
          .set({ deletedAt: new Date() })
          .where(eq(tpslTemplates.id, T_C10.id));
      }
    };
    if (ONLY_C10) {
      await runC10();
    }
    const onlyOne =
      ONLY_C4 ||
      ONLY_C5 ||
      ONLY_C6 ||
      ONLY_C7 ||
      ONLY_C8 ||
      ONLY_C9 ||
      ONLY_C10;
    if (!onlyOne) {
      console.log('\n--- C1 市价止盈触发 → IOC 平仓 → 兄弟止损收割 ---');
      const c1 = await openWith('C1', T_ENG.id, LOTS);
      const tp1 = c1.legs.find((l) => l.kind === 'tp')!;
      const sl1 = c1.legs.find((l) => l.kind === 'sl')!;
      await feed(await track(tp1.id), trig(tp1) * 0.99);
      check(
        'C1 未到价不触发',
        (await legRow(tp1.id))?.status === 'active',
        (await legRow(tp1.id))?.status,
      );
      await feed(await track(tp1.id), trig(tp1) * 1.01);
      const r1 = await legRow(tp1.id);
      let ch = await childOrders(tp1.id);
      console.log(
        `  C1 tp 腿: ${r1?.status} err=${r1?.error} state=${j(r1?.state)}; 子单: ${j(ch.map((o) => ({ st: o.status, px: o.price, filled: o.filledQuantity, tif: o.timeInForce, ro: o.reduceOnly })))}`,
      );
      check(
        'C1 止盈腿 done 且子单成交',
        r1?.status === 'done' && ch.some((o) => Number(o.filledQuantity) > 0),
        `${r1?.status}/${ch.length}`,
      );
      check('C1 平仓后交易所无仓位', !(await exPos()), j(await exPos()));
      await activate([sl1.id]);
      await feed(await track(sl1.id), c1.fill);
      const s1 = await legRow(sl1.id);
      check(
        'C1 兄弟止损腿被收割（不再 active）',
        s1?.status !== 'active',
        `${s1?.status} err=${s1?.error}`,
      );

      console.log('\n--- C2 限价止损触发 → 让价 1% 的 GTC 限价单 → 成交 ---');
      const c2 = await openWith('C2', T_ENG.id, LOTS);
      const sl2 = c2.legs.find((l) => l.kind === 'sl')!;
      await feed(await track(sl2.id), trig(sl2) * 0.99);
      await sleep(1500);
      const r2 = await legRow(sl2.id);
      ch = await childOrders(sl2.id);
      console.log(
        `  C2 sl 腿: ${r2?.status} err=${r2?.error}; 子单: ${j(ch.map((o) => ({ st: o.status, px: o.price, filled: o.filledQuantity, tif: o.timeInForce, ro: o.reduceOnly, exId: o.exchangeOrderId })))}`,
      );
      const wantPx = trig(sl2) * 0.99;
      check(
        'C2 止损子单是限价且价格 = 触发价让价 1%',
        ch.length === 1 &&
          ch[0]!.type === 'limit' &&
          Math.abs(Number(ch[0]!.price) - wantPx) <= picked.tick * 5 + 1e-9,
        `px=${ch[0]?.price} want≈${wantPx}`,
      );
      if (ch[0] && Number(ch[0].filledQuantity) === 0) {
        const ex = await client
          .getOrder(ref, { orderId: ch[0].exchangeOrderId! })
          .catch((e: Error) => ({ status: `ERR ${e.message}` }));
        console.log(`  C2 子单交易所状态: ${j(ex)}`);
        await sync();
        ch = await childOrders(sl2.id);
      }
      /**
       * Judge "the child order **is resting**", not "it filled".
       *
       * The fed price is a stub: engine thinks the price fell to the trigger
       * line, while **the exchange's real book didn't move**. The limit
       * child's order price = trigger price offset by 1%, around 0.0043 on
       * this contract, while the real best bid is 0.0007 (demo option spreads
       * are often 8×) — it just rests on the book, never getting filled.
       * This isn't a product defect; it's an inherent limit of the "stub
       * price + real matching" combination.
       *
       * The chain "fill → position at zero → sibling legs reaped by
       * oco_sibling_done" is covered by **C1** (the market IOC child takes
       * the real best bid and really fills), not repeated here. What C2
       * guards is unique to the limit branch: order type, offset direction
       * and size, TTL, and really reaching the exchange.
       */
      const exChild = ch[0]?.exchangeOrderId
        ? await client
            .getOrder(ref, { orderId: ch[0].exchangeOrderId })
            .catch(() => undefined)
        : undefined;
      /**
       * "Resting **or** filled" both pass, because **whether it fills is
       * decided by the book, not by this repo's code**: Deribit Test has a
       * narrow spread (bid 0.019 / ask 0.02), so a sell offset by 1% takes
       * the bid on the spot; OKX demo has an 8× spread, so the same code can
       * only rest. Hard-coding either outcome would false-red on the other
       * exchange.
       *
       * What's guarded here is "the order really reached the exchange and its
       * status is normal" — not found, or landing in rejected/canceled, means
       * the child wasn't sent or was rejected, and that's a defect.
       */
      check(
        'C2 限价子单到达交易所且状态正常（挂住或成交，随盘口而定）',
        !!exChild &&
          ['open', 'partiallyFilled', 'filled'].includes(exChild.status),
        `ex=${exChild?.status ?? '查不到'} local=${j(ch.map((o) => `${o.status}/${o.filledQuantity}`))}`,
      );
      /**
       * Clean up back to a flat state, otherwise C3 opens another position
       * on top of "an existing position" and every later staged quantity
       * criterion is misaligned (that's exactly how it failed by
       * association in measurement). Cancel the child + close at market.
       */
      if (ch[0]?.exchangeOrderId) {
        await client
          .cancelOrder(ref, { orderId: ch[0].exchangeOrderId })
          .catch(() => {});
        /**
         * The cancel was sent **directly via the adapter**, so the local
         * orders row still records that in-flight sell; `closeOptionPosition`'s
         * closable qty = position − in-flight reduce-only orders, so the whole
         * position is occupied and it returns `no_closable_quantity` straight
         * away — the position is carried into C3, and every later quantity
         * criterion fails by association. The cancel result must be synced
         * locally first, then close.
         */
        await sync();
      }
      const c2pos = await exPos();
      if (c2pos) {
        const back = await closeOptionPosition(userId, {
          exchange: EXCHANGE,
          symbol: picked.symbol,
          positionSide: 'long',
          baseQty: String(c2pos.quantity),
          execution: 'market',
        });
        console.log(`  C2 收尾市价平回: ${j(back)}`);
      }
      await sync();
      check(
        'C2 收尾后仓位归零（不带仓进 C3）',
        !(await exPos()),
        j((await exPos()) ?? null),
      );

      console.log(
        '\n--- C3 移动止损：开仓即跟踪（#734）→ 追踪极值 → 回撤 2% 触发（市价） + 分批止盈两档 ---',
      );
      const c3 = await openWith('C3', T_STAGED.id, String(Number(LOTS) * 2));
      /**
       * Breakeven (#728) reads the actual fee charged on this open from the
       * lot ledger. The ledger is projected by option sync, and the exchange's
       * fill ledger takes a few seconds to appear: syncing only once after
       * opening and then feeding the price, engine reads an empty ledger and
       * takes the capped fallback — the criterion can't test the actual-fee
       * branch (the first run went red exactly this way). In production the
       * first TP tier comes long after scheduled sync; here we poll until it's
       * readable before moving on, same as the perp breakeven smoke test.
       */
      const c3OpenRate = async () =>
        lotsOpenFeeRate(
          await db.query.positionLots.findMany({
            where: eq(positionLots.orderId, c3.orderId),
          }),
          optionPremiumCcys(picked.symbol),
        );
      for (const deadline = Date.now() + 30_000; ; ) {
        if ((await c3OpenRate()) !== undefined || Date.now() > deadline) break;
        await sleep(2_000);
        await sync();
      }
      const trail = c3.legs.find((l) => l.kind === 'sl')!;
      const stages = c3.legs
        .filter((l) => l.kind === 'tp')
        .sort((a, b) => trig(a) - trig(b));
      console.log(
        `  阶梯档位触发价: ${j(stages.map(trig))} 移动止损激活价: ${trig(trail)} 成交价 ${c3.fill}`,
      );
      /**
       * Since #734 the trailing SL tracks from entry: the template's stored
       * +5% activation is ignored under the new semantics; activation price =
       * entry price, hard stop line = entry price × 0.98. This used to assert
       * "not activated at +3%, activated only at +6%".
       */
      const trSpec = trail.spec as {
        anchorPremium?: string;
        trailing?: { activationPrice?: string; hardStopPrice?: string };
      };
      check(
        'C3 止损移动开仓即跟踪：激活价 = 锚点、硬止损线 = 锚点 × 0.98',
        Number(trSpec.trailing?.activationPrice) ===
          Number(trSpec.anchorPremium) &&
          Math.abs(
            Number(trSpec.trailing?.hardStopPrice) -
              Number(trSpec.anchorPremium) * 0.98,
          ) < 1e-9,
        j(trSpec),
      );
      await feed(await track(trail.id), c3.fill * 1.03);
      let tr = await legRow(trail.id);
      check(
        'C3 +3% 已开始跟踪（越过开仓价即激活）',
        !!(tr?.state as { trailingActivated?: boolean })?.trailingActivated,
        j(tr?.state),
      );
      await feed(await track(trail.id), c3.fill * 1.06);
      tr = await legRow(trail.id);
      await feed(await track(trail.id), c3.fill * 1.09);
      tr = await legRow(trail.id);
      console.log(`  C3 +9% state=${j(tr?.state)}`);
      await feed(await track(trail.id), c3.fill * 1.08);
      tr = await legRow(trail.id);
      check('C3 回撤 <2% 不触发', tr?.status === 'active', tr?.status);
      // Hit the first TP tier first: closes half
      await feed(await track(stages[0]!.id), trig(stages[0]!) * 1.001);
      const st0 = await legRow(stages[0]!.id);
      const ch0 = await childOrders(stages[0]!.id);
      console.log(
        `  C3 第一档: ${st0?.status} 子单 ${j(ch0.map((o) => `${o.status}/${o.filledQuantity}/${o.quantity}`))} 仓位 ${j(await exPos())}`,
      );
      check(
        'C3 第一档止盈 done 且只平一半',
        // Position qty is on a **base basis** (BASE = contracts × contract
        // multiplier), not contracts. Comparing with LOTS (contracts) is
        // always false: 0.01 vs 1.
        st0?.status === 'done' &&
          Math.abs(Number((await exPos())?.quantity ?? 0) - Number(BASE)) <
            1e-9,
        j(await exPos()),
      );
      const trAfter1 = await legRow(trail.id);
      console.log(
        `  C3 首档后移动止损 state=${j(trAfter1?.state)}（保本棘轮开启）`,
      );
      /**
       * #728: breakeven line = anchor ×(1 + round-trip %), the round trip
       * estimated symmetrically from **the opening fee actually charged on
       * this order's lot** (optionBreakevenFeePct); when the real breakeven
       * price is beyond the current price (here, the first tier's fed price)
       * it drops to the entry price. Options used to use a constant 0.1% — the
       * actual fee rate is dozens of times that, so a "breakeven" placed by the
       * old basis actually exits losing the round-trip fees. Trailing SL legs
       * have no "existing trigger line" (audit H4), so the floor is decided by
       * these two branches alone.
       */
      {
        const c3Lots = await db.query.positionLots.findMany({
          where: eq(positionLots.orderId, c3.orderId),
        });
        const openRate = await c3OpenRate();
        const feePct = optionBreakevenFeePct({
          openRate,
          capPct: optionFeePremiumCapPct(EXCHANGE),
        });
        const anchor = Number(
          (trAfter1?.spec as { anchorPremium?: string })?.anchorPremium ?? 0,
        );
        const full = anchor * (1 + feePct / 100);
        const fedPx = trig(stages[0]!) * 1.001;
        const want = fedPx > full ? full : anchor;
        // #1487: the trailing leg's floor through the shared reader
        const got = Number(legFloor(trAfter1) ?? 0);
        console.log(
          `  C3 保本: 开仓实收费率=${openRate ?? '读不到'} 往返=${feePct.toFixed(4)}% 锚=${anchor} 真实保本=${full} 首档喂价=${fedPx} → 期望 ${want}${want === anchor ? '（越线降到开仓价）' : ''}`,
        );
        check(
          'C3 开仓批次读得到实收手续费（不走封顶回落）',
          openRate !== undefined,
          j(c3Lots.map((l) => [l.entryFee, l.feeCurrency])),
        );
        check(
          'C3 保本线 = 按实收手续费手算的保本价（#728）',
          anchor > 0 && Math.abs(got - want) <= want * 1e-9,
          `got=${got} want=${want} 旧口径=${anchor * 1.001}`,
        );
      }
      check(
        'C3 首档后止损腿仍在管（还有一半仓位要保护）',
        trAfter1?.status === 'active',
        trAfter1?.status,
      );
      // Then hit the second tier: position at zero → staged TP reaping should
      // reap the SL leg (option side of audit H7)
      await feed(await track(stages[1]!.id), trig(stages[1]!) * 1.001);
      await sleep(1200);
      const st1 = await legRow(stages[1]!.id);
      const ch1 = await childOrders(stages[1]!.id);
      const posEnd = await exPos();
      console.log(
        `  C3 第二档: ${st1?.status} 子单 ${j(ch1.map((o) => `${o.status}/${o.filledQuantity}`))} 仓位 ${j(posEnd ?? null)}`,
      );
      check(
        'C3 第二档止盈 done 且仓位归零',
        st1?.status === 'done' && !posEnd,
        j(posEnd ?? null),
      );
      const trEnd = await legRow(trail.id);
      console.log(
        `  C3 收尾时移动止损腿: ${trEnd?.status} err=${trEnd?.error}`,
      );
      check(
        'C3 分批止盈全成后止损腿被收割（不再 active）',
        trEnd?.status !== 'active',
        `${trEnd?.status} err=${trEnd?.error}`,
      );
      await sync();
      const closes = await db.query.positionLotCloses.findMany({
        where: and(
          eq(positionLotCloses.exchangeAccountId, account.id),
          eq(positionLotCloses.symbol, picked.symbol),
          gt(positionLotCloses.closedAt, t0),
        ),
      });
      console.log(
        `  本轮 lot closes: ${j(closes.map((c) => ({ qty: c.qty, px: c.closePrice, basis: c.pnlBasis })))}`,
      );
    }
    if (!onlyOne) {
      await runC6();
      await runC7();
      await runC8();
      await runC9();
      await runC10();
    }
    if (!ONLY_C5 && !ONLY_C6 && !ONLY_C7 && !ONLY_C8 && !ONLY_C9 && !ONLY_C10) {
      console.log(
        '\n--- C4 孤儿止损腿：止盈平光 → 止损腿仍活 → 同合约重新开仓 → 旧腿平掉新仓？ ---',
      );
      const c4 = await openWith('C4', T_ENG.id, LOTS);
      const tp4 = c4.legs.find((l) => l.kind === 'tp')!;
      const sl4 = c4.legs.find((l) => l.kind === 'sl')!;
      await feed(await track(tp4.id), trig(tp4) * 1.01);
      check(
        'C4 止盈平光仓位',
        (await legRow(tp4.id))?.status === 'done' && !(await exPos()),
        j(await exPos()),
      );
      await activate([sl4.id]);
      const sl4a = await legRow(sl4.id);
      /**
       * The option side of H7 **is fixed** (8575e77 "before a whole-leg close,
       * sibling legs in the group step aside; options get reaped too"): once
       * the TP closes the whole position, the group's SL leg is reaped as
       * `oco_sibling_done` and no longer left as an orphan. This assertion used
       * to pin the behavior **before** the fix ("no reaping on the option
       * side"); left as is it would report an already-fixed defect as a
       * regression on every run. The "an old leg mustn't close the new
       * position" check below stays — it guards the last-line consequence
       * should reaping ever fail.
       */
      check(
        'C4 止盈平光后止损腿被收割（H7 期权侧已修）',
        sl4a?.status === 'canceled',
        `${sl4a?.status} err=${sl4a?.error}`,
      );
      // Open a brand-new position (simulating "opening a new same-direction
      // position three days later")
      const bk4 = await pub.getOrderBook(ref, 5);
      const newOpen = await place('C4-new', {
        quantity: LOTS,
        priceOption: 'custom',
        customPrice: toTick(Number(bk4.asks?.[0]?.[0] ?? picked.ask), 'ceil'),
        orderType: 'limit',
        timeInForce: 'ioc',
        cancelConflicts: true,
      });
      if (newOpen.ok && !('scheduled' in newOpen)) {
        const nres = newOpen.result as {
          orderId: string;
          filledQuantity?: string;
          avgFillPrice?: string;
        };
        check(
          'C4 新仓成交（无止盈止损）',
          Number(nres.filledQuantity ?? 0) > 0,
          `${nres.filledQuantity}@${nres.avgFillPrice}`,
        );
        await sync();
        console.log(`  C4 新仓: ${j(await exPos())}`);
        // Feed the old leg's SL price: it watches the cost of "the position
        // already closed"
        await feed(await track(sl4.id), trig(sl4) * 0.99);
        const sl4b = await legRow(sl4.id);
        const ch4 = await childOrders(sl4.id);
        const posAfter = await exPos();
        console.log(
          `  C4 旧止损腿: ${sl4b?.status} err=${sl4b?.error} 子单 ${j(ch4.map((o) => `${o.status}/${o.filledQuantity}`))} 新仓 ${j(posAfter)}`,
        );
        check(
          'C4 旧止损腿不该平掉新仓',
          !!posAfter && Number(posAfter.quantity) > 0,
          posAfter ? `新仓还在 ${posAfter.quantity}` : '新仓被旧腿平掉了',
        );
        if (!posAfter)
          console.log('  ⚠️ 复现 H7 期权侧：孤儿保护腿平掉了后来的新仓');
      }
    }
    await db
      .update(tpslTemplates)
      .set({ deletedAt: new Date() })
      .where(eq(tpslTemplates.id, T_ENG.id));
  } else if (!FILL) {
    // ================= Phase A =================
    console.log('\n--- A1 限价买（40% 买一）+ 模板 → 平台腿 pending ---');
    const a1 = await place('A1', {
      priceOption: 'custom',
      customPrice: lowPx,
      orderType: 'limit',
      templateId: T_LIMIT.id,
    });
    check('A1 下单受理', a1.ok, a1.ok ? '' : j(a1));
    if (!a1.ok) throw new Error('A1 失败，后续无意义');
    const a1res = a1.result as {
      orderId: string;
      tpsl?: {
        attached: unknown[];
        deferred: { leg: string; reason: string }[];
      };
    };
    const a1id = a1res.orderId;
    check(
      'A1 回执 attached 为空（本所不支持/不发原生附带）',
      (a1res.tpsl?.attached.length ?? 0) === 0,
      j(a1res.tpsl),
    );
    check(
      'A1 两腿 deferred 且带原因',
      (a1res.tpsl?.deferred.length ?? 0) === 2,
      j(a1res.tpsl?.deferred),
    );
    let legs = await legsOf(a1id);
    check(
      'A1 平台腿 2 条 pending',
      legs.length === 2 && legs.every((l) => l.status === 'pending'),
      legsSummary(legs),
    );
    console.log(`  腿 spec: ${j(legs.map((l) => l.spec))}`);
    const row1 = await rowOf(a1id);
    check(
      'A1 本地行 open 且有交易所单号',
      row1?.status === 'open' && !!row1.exchangeOrderId,
      `${row1?.status}/${row1?.exchangeOrderId}`,
    );
    const exId = row1!.exchangeOrderId!;

    console.log(
      '\n--- A2 改单：定向取整 / 先对齐再判 no_changes / 交易所回读 ---',
    );
    const eTick = tickAt(Number(lowPx));
    console.log(`  该价位适用步进 tick=${eTick}（基础 tick=${picked.tick}）`);
    const same = await amendOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      orderId: exId,
      newPrice: lowPx,
    });
    check(
      'A2 同价改单 → 422 no_changes',
      !same.ok && same.status === 422 && same.error === 'no_changes',
      j(same),
    );
    /**
     * Half-tick probe: an amend that lands back on the original price after
     * alignment **honestly returns no_changes**.
     *
     * Before the fix this shot was "changed" (compared with the unaligned
     * requested price) and got sent anyway — the exchange rounded it back to
     * the original price, the ack was still ok:true, and the user thought
     * it changed.
     */
    const halfBack = toTick(Number(lowPx) + eTick / 2, 'floor');
    const half = await amendOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      orderId: exId,
      newPrice: String(Number(lowPx) + eTick / 2),
    });
    check(
      'A2 半档改动（对齐后落回原格）→ 422 no_changes',
      !half.ok && half.status === 422 && half.error === 'no_changes',
      `req=${Number(lowPx) + eTick / 2} 对齐后=${halfBack} → ${j(half)}`,
    );
    /**
     * A real change that isn't a whole multiple of the tick: +1.5 ticks.
     * **Buys must round down** (floor) — rounding to nearest would push it to
     * +2 ticks, i.e. **above** the price the user wrote: it either fills
     * immediately at a worse price or is rejected outright by the exchange.
     * The order path has long done buy floor / sell ceil per userPricedLimit
     * (audit R4-11), and perp amend does it too; only option amend had
     * missed it.
     */
    const px2 = toTick(Number(lowPx) + eTick, 'ceil');
    const want = String(Number(lowPx) + eTick * 1.5);
    const up = await amendOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      orderId: exId,
      newPrice: want,
    });
    check(
      'A2 +1.5 档改单通过（对齐后是真改动）',
      up.ok,
      `req=${want} ${j(up)}`,
    );
    const ex1 = await client.getOrder(ref, { orderId: exId });
    check(
      'A2 买单向下取整：回读价不越过用户写下的价',
      Number(ex1.price) <= Number(want) + 1e-12,
      `ex=${ex1.price} want=${want}`,
    );
    check(
      'A2 回读价恰是对齐后的那一格（+1 档，不是 +2 档）',
      Math.abs(Number(ex1.price) - Number(px2)) < eTick / 2,
      `ex=${ex1.price} aligned=${px2} was=${lowPx}`,
    );
    const sameAgain = await amendOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      orderId: exId,
      newPrice: px2,
    });
    check(
      'A2 再发同一新价（本地行未同步）仍 no_changes（参照交易所实时值）',
      !sameAgain.ok && sameAgain.error === 'no_changes',
      j(sameAgain),
    );
    const localAfter = await rowOf(a1id);
    check(
      'A2 本地行回写的是**对齐后**的价（与交易所同一把尺）',
      Math.abs(Number(localAfter?.price) - Number(px2)) < eTick / 2,
      `local=${localAfter?.price} aligned=${px2}`,
    );
    const qtyUp = await amendOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      orderId: exId,
      newQuantity: String(Number(LOTS) * 2),
    });
    console.log(`  A2 买单加量改单: ${j(qtyUp)}`);
    if (qtyUp.ok) {
      const ex2 = await client.getOrder(ref, { orderId: exId });
      check(
        'A2 加量后交易所回读数量翻倍',
        Math.abs(Number(ex2.quantity) - Number(BASE) * 2) < 1e-9 ||
          Math.abs(Number(ex2.quantity) - Number(LOTS) * 2) < 1e-9,
        `ex qty=${ex2.quantity}`,
      );
    }

    console.log('\n--- A4 撤单 → 本地行 canceled，平台腿收口 ---');
    const c1 = await cancelOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      orderId: exId,
    });
    check('A4 撤单通过', c1.ok, j(c1));
    const row1b = await rowOf(a1id);
    check('A4 本地行 canceled', row1b?.status === 'canceled', row1b?.status);
    legs = await legsOf(a1id);
    console.log(`  撤单后腿: ${legsSummary(legs)}`);
    await sync();
    legs = await legsOf(a1id);
    /**
     * The close-out is performed by **engine** (monitor.checkActivation →
     * `source_unfilled`), not api's sync path — the api-side comment says
     * so too. This phase doesn't run engine, so the criterion takes the
     * **precondition** for "engine will certainly reap it": the source order
     * is terminal with zero fills and `isProtectable` is false. Asserting the
     * legs are already canceled at this point blames the wrong party and is
     * always red.
     */
    check(
      'A4 源单终态且零成交 → 腿已不可保护（engine 据此按 source_unfilled 收口）',
      !isProtectable({
        status: row1b?.status ?? '',
        filledBaseQty: row1b?.filledQuantity ?? 0,
      }),
      `${row1b?.status}/${row1b?.filledQuantity} legs=${legsSummary(legs)}`,
    );
    const gone = await amendOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      orderId: exId,
      newPrice: px2,
    });
    check(
      'A11 已撤单再改 → order_gone',
      !gone.ok && gone.error === 'order_gone',
      j(gone),
    );
    const gone2 = await cancelOptionOrder(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      orderId: exId,
    });
    console.log(`  A11 已撤单再撤: ${j(gone2)}`);

    console.log('\n--- A5 postOnly：挂得住 / 穿越盘口 ---');
    const p1 = await place('A5a', {
      priceOption: 'custom',
      customPrice: lowPx,
      orderType: 'limit',
      timeInForce: 'postOnly',
    });
    check(
      'A5a postOnly 挂单受理且 open',
      p1.ok && (p1.result as { status: string }).status === 'open',
      j(p1.ok ? (p1.result as { status: string }).status : p1),
    );
    if (p1.ok) {
      const r = await rowOf((p1.result as { orderId: string }).orderId);
      const cc = await cancelOptionOrder(userId, {
        exchange: EXCHANGE,
        symbol: picked.symbol,
        orderId: r!.exchangeOrderId!,
      });
      check('A5a 撤单', cc.ok, j(cc));
    }
    const crossPx = toTick(picked.ask * 1.3, 'ceil');
    const p2 = await place('A5b', {
      priceOption: 'custom',
      customPrice: crossPx,
      orderType: 'limit',
      timeInForce: 'postOnly',
    });
    if (p2.ok) {
      const res = p2.result as {
        orderId: string;
        status: string;
        filledQuantity?: string;
      };
      const r = await rowOf(res.orderId);
      const exo = await exOpenForSymbol();
      console.log(
        `  A5b 本地=${r?.status}/${r?.filledQuantity} 交易所在途=${j(exo.map((o) => ({ id: o.orderId, px: o.price, st: o.status })))}`,
      );
      check(
        'A5b 穿越盘口的 postOnly 不能留下成交',
        Number(r?.filledQuantity ?? 0) === 0,
        `filled=${r?.filledQuantity}`,
      );
      check(
        'A5b 本地终态与交易所一致（open⇔交易所在途；canceled⇔不在途）',
        (r?.status === 'open') ===
          exo.some((o) => o.orderId === r?.exchangeOrderId),
        `${r?.status} vs ${exo.length} open`,
      );
      for (const o of exo)
        await client.cancelOrder(ref, { orderId: o.orderId }).catch(() => {});
    } else {
      check(
        'A5b 穿越盘口的 postOnly 被拒且带确定性错误',
        p2.status === 422,
        j(p2),
      );
    }

    console.log('\n--- A6/A7 IOC / FOK 零成交 → 终态 canceled，无腿残留 ---');
    for (const tif of ['ioc', 'fok'] as const) {
      const r = await place(`A6-${tif}`, {
        priceOption: 'custom',
        customPrice: lowPx,
        orderType: 'limit',
        timeInForce: tif,
        templateId: T_LIMIT.id,
      });
      if (r.ok) {
        const res = r.result as {
          orderId: string;
          status: string;
          filledQuantity?: string;
          tpsl?: { attached: unknown[]; deferred: unknown[] };
        };
        /**
         * The IOC/FOK terminal read-back is **best effort**:
         * `confirmIocOutcome` returns null after three reads without a
         * terminal state, the ack falls back to the "submitted" basis, and
         * 60s reconciliation converges it (that comment spells it out). So
         * "the ack is always terminal" **really does false-red
         * intermittently** — measured, the same order on the same contract
         * returned canceled once and open once.
         *
         * The real invariant isn't "the ack is terminal on the spot" but
         * "this row **never stays open**": either the read-back closes it out
         * on the spot or reconciliation does. When the ack isn't terminal, run
         * one more sync and re-read the local row, covering both paths without
         * relying on luck. A filled qty must never appear in the ack — that's
         * a hard criterion: an expired zero-fill order reporting a filled qty
         * is a different matter and can't be let through.
         */
        check(
          `A6-${tif} 回执不谎报成交（零成交）`,
          Number(res.filledQuantity ?? 0) === 0,
          `${res.status}/${res.filledQuantity}`,
        );
        let row = await rowOf(res.orderId);
        const settled = (st?: string) =>
          ['canceled', 'rejected'].includes(st ?? '');
        if (!settled(row?.status)) {
          // The read-back didn't close it out on the spot → take the
          // reconciliation path; it must close it out
          await sync();
          row = await rowOf(res.orderId);
        }
        check(
          `A6-${tif} 本地行终态（回查或对账收口，不停在 open）`,
          settled(row?.status),
          `回执=${res.status} 本地=${row?.status}`,
        );
        // Neither the ack nor the DB copy may have legs. It used to be written
        // `A && B ? C : true`: when the DB copy had no attached key the whole
        // assertion was simply true — **it passed even if the ack really echoed
        // legs**, i.e. it tested nothing.
        const receiptLegs = res.tpsl?.attached?.length ?? 0;
        const rowLegs =
          (row?.tpsl as { attached?: unknown[] } | null)?.attached?.length ?? 0;
        check(
          `A6-${tif} 零成交主单不回显 tpsl 腿（M4-option）`,
          receiptLegs === 0 && rowLegs === 0,
          j({ receipt: res.tpsl, row: row?.tpsl }),
        );
        const lg = await legsOf(res.orderId);
        // Same as A4: closing out legs belongs to engine; here we check the
        // "not protectable" precondition
        check(
          `A6-${tif} 源单零成交终态 → 腿不可保护（engine 收口）`,
          !isProtectable({
            status: row?.status ?? '',
            filledBaseQty: row?.filledQuantity ?? 0,
          }),
          `${row?.status}/${row?.filledQuantity} legs=${legsSummary(lg) || '无腿'}`,
        );
      } else {
        check(`A6-${tif} 若被拒须为 422 确定性拒因`, r.status === 422, j(r));
      }
    }

    console.log(
      '\n--- A9 入场触发 + 定时平仓 → 撤 entry 连坐 timed_close（T4） ---',
    );
    const e1 = await place('A9a', {
      priceOption: 'custom',
      customPrice: lowPx,
      entryTrigger: {
        source: 'premium',
        price: toTick(picked.bid * 0.5),
        execution: 'limit',
      },
      closeAt: Date.now() + 2 * 3600_000,
      templateId: T_LIMIT.id,
    });
    check('A9a 入场触发单受理为 scheduled', e1.ok, j(e1));
    const conds = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.userId, userId),
        eq(conditionalOrders.symbol, picked.symbol),
        gt(conditionalOrders.createdAt, t0),
        inArray(conditionalOrders.kind, ['entry', 'timed_close']),
      ),
      orderBy: desc(conditionalOrders.createdAt),
    });
    console.log(
      `  条件单: ${j(conds.map((c) => ({ id: c.id, kind: c.kind, status: c.status, src: c.sourceOrderId, spec: c.spec })))}`,
    );
    const entry = conds.find((c) => c.kind === 'entry');
    const timed = conds.find((c) => c.kind === 'timed_close');
    // entry / timed_close are **active on creation** (no pending — pending
    // means "waiting for the source order to fill", and these two have no
    // source order). monitor.checkActivation dispatches exactly this way at
    // its start.
    check(
      'A9a 建了 entry + timed_close 两条 active',
      !!entry &&
        !!timed &&
        entry.status === 'active' &&
        timed.status === 'active' &&
        !timed.sourceOrderId,
      `${entry?.status}/${timed?.status}/src=${timed?.sourceOrderId}`,
    );
    if (entry) {
      condCreated.push(entry.id);
      const cr = await cancelConditionalOrder(userId, entry.id);
      check(
        'A9a 撤 entry → ok 且 canceledSiblings=1',
        cr.ok && cr.canceledSiblings === 1,
        j(cr),
      );
      const timedAfter = timed
        ? await db.query.conditionalOrders.findFirst({
            where: eq(conditionalOrders.id, timed.id),
          })
        : undefined;
      check(
        'A9a timed_close 被连坐 canceled',
        timedAfter?.status === 'canceled',
        timedAfter?.status,
      );
    }
    const e2 = await place('A9b', {
      entryTrigger: {
        source: 'index',
        price: String(Math.round(index * 0.85)),
        execution: 'market',
      },
    });
    check('A9b 指数源 + 触发后市价 受理', e2.ok, j(e2));
    const e3 = await place('A9c', {
      priceOption: 'custom',
      customPrice: lowPx,
      entryTrigger: {
        source: 'premium',
        price: toTick(picked.ask * 1.5, 'ceil'),
        execution: 'limit',
      },
    });
    check('A9c premium 上破触发（买方追高）受理', e3.ok, j(e3));
    const e4 = await place('A9d', {
      priceOption: 'custom',
      customPrice: lowPx,
      entryTrigger: {
        source: 'premium',
        price: toTick(picked.ask * 1.5, 'ceil'),
        execution: 'limit',
      },
      closeAt: Date.now() - 1000,
    });
    check(
      'A9d closeAt 在过去 → 422 close_at_in_past',
      !e4.ok && e4.error === 'close_at_in_past',
      j(e4),
    );
    const later = await db.query.conditionalOrders.findMany({
      where: and(
        eq(conditionalOrders.userId, userId),
        eq(conditionalOrders.symbol, picked.symbol),
        gt(conditionalOrders.createdAt, t0),
        inArray(conditionalOrders.status, ['pending', 'active']),
      ),
    });
    for (const c of later) {
      condCreated.push(c.id);
      const cr = await cancelConditionalOrder(userId, c.id);
      console.log(`  撤条件单 ${c.kind} ${c.id.slice(0, 8)} → ${j(cr)}`);
    }

    console.log('\n--- A10 无仓位平仓 → no_position ---');
    const np = await closeOptionPosition(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      positionSide: 'long',
      baseQty: BASE,
      execution: 'market',
    });
    check(
      'A10 无仓位市价平仓 → 422 no_position',
      !np.ok && np.status === 422 && np.error === 'no_position',
      j(np),
    );
  } else {
    // ================= Phase B (real fills) =================
    const bal = await client
      .getBalances()
      .catch((e: Error) => `ERR ${e.message}`);
    console.log(`  余额: ${j(bal).slice(0, 300)}`);
    const before = await client.getPositions('option');
    if (before.some((p) => p.ref.symbol === picked.symbol)) {
      console.log('  该合约已有仓位，拒跑（范围收敛）');
      process.exit(2);
    }
    const lim = await (pub.getPriceLimit
      ? pub.getPriceLimit(ref).catch((e: Error) => `ERR ${e.message}`)
      : 'n/a');
    console.log(`  限价带: ${j(lim)}`);

    console.log('\n--- B1 按卖一 IOC 买入最小量 + 模板 ---');
    const bk0 = await pub.getOrderBook(ref, 5);
    const b1px = await crossingBuyPx();
    console.log(`  真实盘口 asks=${j(bk0.asks?.slice(0, 3))} 穿越价=${b1px}`);
    const b1 = await place('B1', {
      priceOption: 'custom',
      customPrice: b1px,
      orderType: 'limit',
      timeInForce: 'ioc',
      templateId: T_LIMIT.id,
      cancelConflicts: true,
    });
    check('B1 下单受理', b1.ok, j(b1));
    if (!b1.ok) throw new Error('B1 失败');
    const b1res = b1.result as {
      orderId: string;
      status: string;
      filledQuantity?: string;
      avgFillPrice?: string;
      tpsl?: unknown;
    };
    check(
      'B1 回执带成交量（受理≠成交，回执须回查终态）',
      Number(b1res.filledQuantity ?? 0) > 0,
      `${b1res.status}/${b1res.filledQuantity}@${b1res.avgFillPrice}`,
    );
    const filledBase = Number(b1res.filledQuantity ?? 0) > 0;
    /**
     * Every criterion in B2/B3/B4 presumes "a position really got built".
     * Running on after B1 fills zero would report one root cause (no fill)
     * as three false failures presenting as no_position, and whoever reads
     * the log would have to chase each one to find they're all the same
     * thing. Same rule as phase A's "A1 失败，后续无意义" (A1 failed; the
     * rest is meaningless).
     */
    if (!filledBase) {
      throw new Error(
        `B1 零成交（status=${b1res.status}），后续无意义：模拟盘盘口稀薄/滞后时` +
          '常见，重跑一次或换一张流动性好些的合约',
      );
    }

    console.log('\n--- B2 立即同步 → 仓位与 lot 台账（T1 期权版） ---');
    const s1 = await sync();
    console.log(`  sync: ${j(s1).slice(0, 200)}`);
    const pos = await db.query.optionPositions.findFirst({
      where: and(
        eq(schema.optionPositions.exchangeAccountId, account.id),
        eq(schema.optionPositions.symbol, picked.symbol),
      ),
    });
    console.log(`  快照: ${j(pos?.data)}`);
    check(
      'B2 本地仓位快照存在',
      !!pos && Number((pos.data as { quantity?: string }).quantity ?? 0) > 0,
      j((pos?.data as { quantity?: string })?.quantity),
    );
    /**
     * Only look at lots created **after this script started**: the smoke
     * account is shared by several sessions, and genesis lots left earlier
     * on the same contract (other-client fills / reconciliation backfills)
     * are irrelevant to this run's criterion "same-round fill precedes
     * reconciliation" — the 2026-09-26 release smoke test was turned red by
     * a genesis lot from 3 hours earlier.
     */
    let lots = await db.query.positionLots.findMany({
      where: and(
        eq(positionLots.exchangeAccountId, account.id),
        eq(positionLots.symbol, picked.symbol),
        gte(positionLots.openedAt, RUN_STARTED_AT),
      ),
    });
    console.log(
      `  lots: ${j(lots.map((l) => ({ src: l.source, open: l.openQty, rem: l.remainingQty, px: l.entryPrice })))}`,
    );
    check(
      'B2 台账无 genesis 批次（同轮成交先于对账）',
      !lots.some((l) => l.source === 'genesis'),
      j(lots.map((l) => l.source)),
    );
    let legs = await legsOf(b1res.orderId);
    console.log(
      `  源单腿: ${legsSummary(legs)}  spec=${j(legs.map((l) => (l.spec as { triggerPrice?: string; trigger?: unknown }).triggerPrice ?? l.spec))}`,
    );
    check(
      'B2 成交后平台腿存在（pending→active 由 engine 推进）',
      legs.length === 2,
      legsSummary(legs),
    );

    console.log('\n--- B4 市价平仓（IOC + 限价带钳制） ---');
    const qty = String((pos?.data as { quantity?: string })?.quantity ?? BASE);
    const cl = await closeOptionPosition(userId, {
      exchange: EXCHANGE,
      symbol: picked.symbol,
      positionSide: 'long',
      baseQty: qty,
      execution: 'market',
    });
    console.log(`  平仓: ${j(cl)}`);
    let closedQty = cl.ok
      ? Number((cl.result as { filledQuantity?: string }).filledQuantity ?? 0)
      : 0;
    check(
      'B4 市价平仓受理或确定性拒因',
      cl.ok || (cl.status === 422 && cl.error === 'price_band_blocked'),
      cl.ok ? `filled=${closedQty}` : cl.error,
    );
    if (!cl.ok || closedQty < Number(qty) - 1e-9) {
      const bk = await pub.getOrderBook(ref, 3);
      const bid = Number(bk.bids?.[0]?.[0] ?? 0);
      const l2 = await closeOptionPosition(userId, {
        exchange: EXCHANGE,
        symbol: picked.symbol,
        positionSide: 'long',
        baseQty: qty,
        execution: 'limit',
        price: toTick(bid),
      });
      console.log(`  兜底限价平仓@bid ${toTick(bid)}: ${j(l2)}`);
      if (l2.ok)
        closedQty = Math.max(
          closedQty,
          Number(
            (l2.result as { filledQuantity?: string }).filledQuantity ?? 0,
          ),
        );
    }
    await sleep(1500);
    const s2 = await sync();
    console.log(`  sync: ${j(s2).slice(0, 200)}`);
    const pos2 = await db.query.optionPositions.findFirst({
      where: and(
        eq(schema.optionPositions.exchangeAccountId, account.id),
        eq(schema.optionPositions.symbol, picked.symbol),
      ),
    });
    const exPos = (await client.getPositions('option')).find(
      (p) => p.ref.symbol === picked.symbol,
    );
    console.log(
      `  平仓后 本地=${j(pos2?.data ?? null)} 交易所=${j(exPos ?? null)}`,
    );
    const flat = !exPos || Number(exPos.quantity) === 0;
    check('B4 平仓后交易所无仓位', flat, j(exPos ?? null));
    check(
      'B4 本地快照与交易所一致',
      flat ===
        (!pos2 ||
          Number((pos2.data as { quantity?: string }).quantity ?? 0) === 0),
      j(pos2?.data ?? null),
    );
    legs = await legsOf(b1res.orderId);
    console.log(`  平仓后源单腿: ${legsSummary(legs)}`);
    /**
     * After a market **full close**, the contract's managed legs are
     * cancelled on the spot (2026-09-25 review item 16, #510,
     * `cancelLegsAfterPositionClosed`). The earlier design was "don't rush
     * to cancel; let engine close them out with proof via `no_position`
     * when they trigger", but option legs always return active on
     * `no_position` until expiry: the panel keeps showing "监控中"
     * (Monitoring) (a false protection signal), each time the price is
     * reached a failure notification is pushed, and when the user reopens
     * the same contract the old legs close the new position by the old
     * anchor. This assertion used to pin that old design, and in the
     * 2026-09-26 release smoke test it went red precisely as evidence that
     * "the new behavior took effect".
     *
     * The criterion looks at **managed legs**, not how many legs this order
     * has ever had: B3b switched source once (cancel template legs → rebuild
     * from custom), and the previous generation's two canceled legs stay in
     * the table forever with different cancel reasons — so it counts the two
     * `position_closed` ones, not the canceled total.
     */
    const liveAfterClose = legs.filter(
      (l) => l.status === 'pending' || l.status === 'active',
    );
    check(
      'B4 整仓平光后没有在管腿（不留假保护、不去平后来的新仓）',
      liveAfterClose.length === 0,
      legsSummary(legs),
    );
    const closedLegs = legs.filter(
      (l) => l.status === 'canceled' && l.error === 'position_closed',
    );
    check(
      'B4 平仓前的两条在管腿以 position_closed 撤销',
      closedLegs.length === 2,
      legs.map((l) => `${l.kind}:${l.status}:${l.error ?? '-'}`).join(','),
    );
    const closes = await db.query.positionLotCloses.findMany({
      where: and(
        eq(positionLotCloses.exchangeAccountId, account.id),
        eq(positionLotCloses.symbol, picked.symbol),
        gt(positionLotCloses.closedAt, t0),
      ),
    });
    console.log(
      `  lot closes: ${j(closes.map((c) => ({ qty: c.qty, px: c.closePrice, pnlUsd: c.realizedPnlUsd, basis: c.pnlBasis })))}`,
    );
    if (flat && filledBase) {
      /**
       * Every close of a fresh fill is attributable, coin-margined
       * included. This used to expect `unknown` for coin-margined
       * (BTC-quoted) options — "no FX guessing" — but #774 converts their
       * PnL to USD at the index price at close time (Deribit: the trade's
       * own index_price; OKX: the minute's index candle), so a live close
       * comes out `attributed`. `unknown` is now only the backlog #775
       * backfills, never a close this run just made.
       */
      check(
        `B4 平仓 lot close 行存在，且盈亏已归因（${base.settle}，#774 按平仓时指数价折 USD）`,
        closes.length > 0 && closes.every((c) => c.pnlBasis === 'attributed'),
        j(closes.map((c) => c.pnlBasis)),
      );
    }
    lots = await db.query.positionLots.findMany({
      where: and(
        eq(positionLots.exchangeAccountId, account.id),
        eq(positionLots.symbol, picked.symbol),
        gte(positionLots.openedAt, RUN_STARTED_AT),
      ),
    });
    if (flat)
      check(
        'B4 平仓后台账余量归零且无 genesis',
        lots.every((l) => Number(l.remainingQty) === 0) &&
          !lots.some((l) => l.source === 'genesis'),
        j(lots.map((l) => ({ src: l.source, rem: l.remainingQty }))),
      );
  }
} catch (e) {
  console.log(`\n!!! 异常: ${(e as Error).stack ?? e}`);
  failed++;
} finally {
  console.log('\n--- 收尾 ---');
  for (const id of created) {
    const r = await rowOf(id);
    if (
      r?.exchangeOrderId &&
      ['open', 'pending', 'partiallyFilled'].includes(r.status)
    ) {
      await cancelOptionOrder(userId, {
        exchange: EXCHANGE,
        symbol: r.symbol,
        orderId: r.exchangeOrderId,
      })
        .then((x) => console.log(`  兜底撤 ${id.slice(0, 8)}: ${j(x)}`))
        .catch(() => {});
    }
  }
  const stray = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.userId, userId),
      eq(conditionalOrders.symbol, picked.symbol),
      gt(conditionalOrders.createdAt, t0),
      inArray(conditionalOrders.status, ['pending', 'active']),
    ),
  });
  for (const c of stray) {
    // Legs from the real fill are left for the user to see (they should
    // already be closed out once the position is closed)
    if (FILL && c.sourceOrderId) continue;
    await cancelConditionalOrder(userId, c.id)
      .then((x) =>
        console.log(`  兜底撤条件单 ${c.kind} ${c.id.slice(0, 8)}: ${j(x)}`),
      )
      .catch(() => {});
  }
  const exo = await exOpenForSymbol().catch(() => []);
  const ours = new Set(
    (
      await db.query.orders.findMany({
        where: inArray(
          orders.id,
          created.length ? created : ['00000000-0000-0000-0000-000000000000'],
        ),
      })
    ).map((o) => o.exchangeOrderId),
  );
  for (const o of exo)
    if (ours.has(o.orderId))
      await client.cancelOrder(ref, { orderId: o.orderId }).catch(() => {});
  /**
   * Close the position this script left on **this contract** (only phases
   * B/C produce one).
   *
   * Cleanup used to only cancel orders without closing: at the end of C4 we
   * hold a freshly opened position (that step's premise is "open another new
   * position and see whether the old legs close it"), left on demo trading
   * after the run. The next run would be blocked by "refuse to run if the
   * contract already has a position" and need closing by hand — a smoke test
   * must clean up after itself.
   *
   * **Narrowed by picked.symbol**, not "close all option positions on the
   * account": the same demo account often has positions left from elsewhere
   * (this run saw two not opened by this script), and a blanket close would
   * close the user's positions too. Cancels likewise — the section above
   * also filters by "orders we placed".
   */
  if (FILL || ENGINE) {
    // Sync first: cancels / fills must land locally, otherwise in-flight
    // orders occupy the closable qty (no_closable_quantity)
    await sync().catch(() => undefined);
    const left = (await client.getPositions('option').catch(() => [])).find(
      (p) => p.ref.symbol === picked!.symbol && Number(p.quantity) > 0,
    );
    if (left) {
      const back = await closeOptionPosition(userId, {
        exchange: EXCHANGE,
        symbol: picked!.symbol,
        positionSide: 'long',
        baseQty: String(left.quantity),
        execution: 'market',
      }).catch((e: Error) => ({ ok: false as const, error: e.message }));
      console.log(`  兜底平掉本脚本的仓位 ${left.quantity}: ${j(back)}`);
    }
  }
  await db
    .update(tpslTemplates)
    .set({ deletedAt: new Date() })
    .where(inArray(tpslTemplates.id, [T_LIMIT.id, T_STAGED.id]));
  console.log(`\n=== ${pass} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}
