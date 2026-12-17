/**
 * Smoke test: perp **platform-side** staged / trailing / breakeven TP/SL +
 * standalone trailing orders (Phase 0-5 of feat/perp-conditional-tpsl), run
 * on **real Bitget demo trading**. Maps item by item to the checklist in plan
 * §6:
 *
 * ① staged template attached to the order → legs pending→active → tier by
 *    tier market reduceOnly, SL closes only the remainder → SL trigger
 *    cancels the remaining tiers (OCO reaping); plus the breakeven ratchet
 *    (both long and short);
 * ② trailing: activation → extreme tracking → callback trigger (once each
 *    for pct and abs);
 * ③ standalone trailing order: activates on placement → trigger market /
 *    trigger limit + TTL expiry cancel close-out (leg revived);
 * ④ check where the Trail Stop Limit's limit offset lands.
 *
 * ## Why drive the monitor ourselves rather than monitor.start()
 * `poll()` is a **whole-DB** scan: it evaluates every user's in-flight
 * protection legs in this DB against market data and really closes on
 * reaching price. A smoke test must never have that side effect. So this
 * script builds its own Tracked, swaps PriceBus for a stub with injectable
 * prices, and calls `evaluate`/`checkActivation` only on **rows it
 * fabricated**. The whole path after triggering (CAS → placeClose → real
 * order → settle → OCO reaping) is real. Likewise ttlScan/breakevenSweep
 * don't run DB-wide either; only their internal units are called on our own
 * rows (cancelLocalOrder + rearmAfterLegExpired / applyBreakeven).
 *
 * ## Safety boundaries
 * - Runs only on a Bitget account with `simulated=true`, asserted before
 *   running; exits if not met;
 * - **Stop any external engine before running**: the DB-sweep gate now admits
 *   perp, and this script writes real conditional_orders rows — a resident
 *   engine's poll would evaluate these legs against real market data (staged
 *   tiers sit at ±0.5%, so everyday volatility is enough to trigger), racing
 *   the script's fed-price evaluation into double execution (CAS lets one
 *   side win, the loser's assertions flake; a real trigger on the engine side
 *   really closes);
 * - **The contract must have no position at startup**: the fallback close in
 *   cleanup closes the contract's whole position (the scope narrowing rule —
 *   only the positions the script itself opened may be closed, guaranteed by
 *   this startup gate); if the account already holds BTC it refuses to run,
 *   never touching the user's existing positions;
 * - Phase 1 (create-side conversion) only places **limit orders at 60% / 160%
 *   of the current price**, which can't fill and are cancelled after the run;
 * - Phase 2 (execution path) requires an explicit `--fill`: it really opens a
 *   position of the **minimum orderable qty**, closed by the script when done
 *   (each scenario reconciles the position at its end; finally closes and
 *   cancels as a fallback);
 * - Prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-perp-staged-trailing.ts \
 *         [bitget|okx] [--fill] [--account=<exchange_accounts.id>] [--only=2E|2F|2G|2H|2I|2J|2K|2L|2M]
 */
import { schema } from '@hoko/db';
import {
  type ConditionalSpec,
  deriveTemplateFlags,
  type PerpTpslRule,
  type TpslRule,
} from '@hoko/schemas';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { ConditionalExecutor } from '../../engine/src/conditional-orders/executor';
import {
  ConditionalOrderMonitor,
  SOURCE_UNFILLED_SETTLE_MS,
} from '../../engine/src/conditional-orders/monitor';
import {
  type AccountRow,
  privateClientFor,
} from '../../engine/src/lib/clients';
import { PriceBus } from '../../engine/src/market-data/price-bus';
import { cancelConditionalOrder } from '../src/lib/conditional-orders';
import { db } from '../src/lib/db';
import { getPublicClient } from '../src/lib/market';
import { syncPerpActivity } from '../src/lib/perp-activity';
import {
  cancelPerpOrder,
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { placePerpTrailOrder } from '../src/lib/perp-trail-order';
import { amendConditionalOrder } from '../src/lib/tpsl-amend';
import { legFloor, legShownLine } from './lib/leg-lines';
import { perpRuleListColumns } from './lib/rule-list-template';

const {
  conditionalOrders,
  exchangeAccounts,
  fills,
  orders,
  positionLotCloses,
  positionLots,
  tpslTemplates,
} = schema;
/**
 * Exchange chosen by positional argument (default bitget): the two are
 * isomorphic; the script takes the grid from meta at every point
 */
const EXCHANGE = (process.argv.slice(2).find((a) => !a.startsWith('--')) ??
  'bitget') as 'bitget' | 'okx';
/**
 * BTC by default, but **changeable** (`--symbol=ETH-USDT-PERP`).
 *
 * The startup gate requires no existing position on the contract (cleanup
 * closes the whole position), and the demo account has long carried a BTC
 * position left by someone else — hardcoding BTC means "this one can never
 * run on this account", and that position isn't for this script to touch
 * (memory `scoped-sweeps-not-blanket`). Switching contracts makes it
 * runnable. Sibling scripts (smoke-native-leg-exec-amend /
 * smoke-perp-index-trigger) already accept this argument.
 */
const SYMBOL =
  process.argv
    .find((a) => a.startsWith('--symbol='))
    ?.slice('--symbol='.length) ?? 'BTC-USDT-PERP';
const FILL = process.argv.includes('--fill');
/**
 * `--only=2E|2F|2G|2H|2I|2J|2K|2L`: run only the named phase (skipping phase 1
 * and other execution scenarios); phases 2x still require --fill
 */
const ONLY = process.argv
  .find((a) => a.startsWith('--only='))
  ?.slice('--only='.length);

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

// ---------- Account ----------
/**
 * The same exchange may have several demo trading account rows bound
 * (different users / master vs sub-account); just taking the first one may
 * hit an account you didn't mean to test. Name it with `--account=<uuid>`.
 */
const ACCOUNT_ID = process.argv
  .find((a) => a.startsWith('--account='))
  ?.slice('--account='.length);
const account = (await db.query.exchangeAccounts.findFirst({
  where: and(
    eq(exchangeAccounts.exchange, EXCHANGE),
    eq(exchangeAccounts.status, 'active'),
    eq(exchangeAccounts.simulated, true),
    ...(ACCOUNT_ID ? [eq(exchangeAccounts.id, ACCOUNT_ID)] : []),
  ),
})) as AccountRow | undefined;
if (!account) {
  console.error(`没有绑定的 ${EXCHANGE} 模拟盘账户`);
  process.exit(1);
}
// Redundant assertion: the last gate for never running on live
if (account.simulated !== true) {
  console.error('拒绝在非模拟盘账户上运行');
  process.exit(1);
}
const userId = account.userId;
console.log(`=== ${EXCHANGE} 模拟盘 account=${account.id} fill=${FILL} ===\n`);

// ---------- Contract metadata and current price ----------
const meta = await perpInstrumentMeta(EXCHANGE, SYMBOL, true);
const ticker = await getPublicClient(EXCHANGE, { simulated: true }).getTicker({
  exchange: EXCHANGE,
  marketType: 'perp',
  symbol: SYMBOL,
});
const mark = Number(ticker.markPrice ?? ticker.last);
if (!(mark > 0)) {
  console.error('取不到标记价');
  process.exit(1);
}
console.log(
  `合约 ${SYMBOL} tick=${meta.tickSize} lot=${meta.lotSize} min=${meta.minTradeSize} 标记价=${mark}\n`,
);

// ---------- Cleanup ledger ----------
const createdConditionals = new Set<string>();
const createdOrders = new Set<string>();

// ---------- Templates (find-or-create, kept for reuse after the run)
// ----------
async function template(
  name: string,
  rules: {
    takeProfit?: TpslRule;
    stopLoss?: TpslRule;
    breakevenAfterTp?: boolean;
  },
): Promise<typeof tpslTemplates.$inferSelect> {
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
      // A row from before #1491 phase ④ (single legs) is refused at
      // placement: create a rule-list one beside it
      isNotNull(tpslTemplates.rules),
    ),
  });
  if (found) return found;
  const [row] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name,
      scope: 'perp',
      mode: 'all',
      // Stored as the rule list (#1491 phase ④): the same strategy, on mark
      // like the single legs were
      ...perpRuleListColumns(rules),
    })
    .returning();
  if (!row) throw new Error(`模板 ${name} 创建失败`);
  return row;
}

/**
 * Staged TP (0.5% close 40%, 1% close 60%) + single-tier SL 0.5% + breakeven
 * ratchet
 */
const stagedTpl = await template('smoke 分批止盈+保本', {
  takeProfit: {
    triggerType: 'market_trigger',
    execution: 'staged',
    stages: [
      { value: '0.5', ratio: '40' },
      { value: '1', ratio: '60' },
    ],
  },
  stopLoss: {
    triggerType: 'market_trigger',
    execution: 'market',
    value: '0.5',
  },
  breakevenAfterTp: true,
});
/** Trailing TP: activation +1%, callback 0.5% */
const trailingTpl = await template('smoke 移动止盈', {
  takeProfit: {
    triggerType: 'market_trigger',
    execution: 'trailing',
    value: '1',
    trailingOffset: '0.5',
  },
});
/**
 * For phase 2G: two staged TP tiers of 30% each (+1% / +2%), no SL. The 60%
 * total < 100 is deliberate — the last tier "absorbing the remainder" is
 * computed from Σ ratio, and only when ratios don't reach 100 does the
 * over-closed part fall outside the position cap, making the regression most
 * visible (see phase2G).
 */
const stagedPartialTpl = await template('smoke 分批 30/30 无止损（2G）', {
  takeProfit: {
    triggerType: 'market_trigger',
    execution: 'staged',
    stages: [
      { value: '1', ratio: '30' },
      { value: '2', ratio: '30' },
    ],
  },
});

/**
 * Rule-list-format template (find-or-create): `rules` + `triggerPriceType`
 * stored as is, lowered at order time by resolvePerpTemplate → lowerPerpRules
 * — the same path as strategies saved in the browser.
 */
async function rulesTemplate(
  name: string,
  rules: PerpTpslRule[],
): Promise<typeof tpslTemplates.$inferSelect> {
  const found = await db.query.tpslTemplates.findFirst({
    where: and(
      eq(tpslTemplates.userId, userId),
      eq(tpslTemplates.scope, 'perp'),
      eq(tpslTemplates.name, name),
    ),
  });
  if (found) return found;
  const [row] = await db
    .insert(tpslTemplates)
    .values({
      userId,
      name,
      scope: 'perp',
      mode: 'all',
      breakevenAfterTp: false,
      rules,
      triggerPriceType: 'last',
      ...deriveTemplateFlags({ rules }),
    })
    .returning();
  if (!row) throw new Error(`模板 ${name} 创建失败`);
  return row;
}
/**
 * Staged + trailing finisher (internal plan "Perp Tpsl Fixed + Trailing Tail
 * Plan"): TP fixed +0.5% close 50 + trailing activation +1% callback 0.5%
 * close 50; SL −0.5% close 100; breakeven. 50/50 rather than the more common
 * 5/95 in the product: both tiers need ≥ 1 lot to really split.
 */
const tailTpl = await rulesTemplate('smoke 分批+移动收尾', [
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '0.5',
    ratio: '50',
    exec: 'market',
  },
  {
    kind: 'trailing',
    side: 'tp',
    actBasis: 'change',
    act: '1',
    cbMode: 'ratio',
    cb: '0.5',
    ratio: '50',
  },
  {
    kind: 'fixed',
    side: 'sl',
    basis: 'change',
    value: '0.5',
    ratio: '100',
    exec: 'market',
  },
  { kind: 'breakeven', side: 'sl' },
]);

/**
 * Breakeven ladder (#2232): TP +0.3 / +0.6 / +0.9 % closing 30 / 30 / 40,
 * SL −0.5 % 100, breakeven `mode: 'ladder'` — TP1 → breakeven, TP2 → TP1's
 * line less 2 ticks (phase 2M)
 */
const ladderTpl = await rulesTemplate('smoke 阶梯保本（2M）', [
  ...(['0.3', '0.6', '0.9'] as const).map(
    (value, i): PerpTpslRule => ({
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value,
      ratio: i === 2 ? '40' : '30',
      exec: 'market',
    }),
  ),
  {
    kind: 'fixed',
    side: 'sl',
    basis: 'change',
    value: '0.5',
    ratio: '100',
    exec: 'market',
  },
  { kind: 'breakeven', side: 'sl', mode: 'ladder' },
]);

// ---------- Price stub: monitor reads prices only from the bus ----------
let stubPrice = mark;
const bus = new PriceBus();
const busStub = bus as unknown as {
  lastTicker: (...a: unknown[]) => unknown;
  subscribeTicker: (...a: unknown[]) => () => void;
};
busStub.lastTicker = () => ({
  ref: { exchange: EXCHANGE, marketType: 'perp', symbol: SYMBOL },
  last: String(stubPrice),
  bid: String(stubPrice),
  ask: String(stubPrice),
  markPrice: String(stubPrice),
  volume24h: '0',
  change24hPct: '0',
  ts: Date.now(),
});
busStub.subscribeTicker = () => () => {};

const executor = new ConditionalExecutor();
const monitor = new ConditionalOrderMonitor(bus, executor);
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
  activationProbes: Map<string, number>;
  applyBreakeven(groupId: string, tpRowId: string): Promise<void>;
  ttlSweeper: {
    rearmAfterLegExpired(o: typeof orders.$inferSelect): Promise<void>;
  };
  /**
   * The step poll does for each row (including the crash-recovery branch);
   * phase 2H calls it by hand to simulate the DB sweep
   */
  pollRow(
    row: typeof conditionalOrders.$inferSelect,
    a: AccountRow,
    now: number,
  ): Promise<void>;
};

/**
 * #438: for a source order terminal with zero fills, engine waits
 * SOURCE_UNFILLED_SETTLE_MS and then verifies zero fills with the exchange
 * before cancelling legs. The smoke test doesn't wait 30 seconds; it manually
 * pushes **our own** source order's terminal time past the window (manually
 * constructing the window, per the AGENTS.md smoke-test convention); the
 * verification step still really hits the exchange.
 */
async function ageSourcePastSettle(orderId: string): Promise<void> {
  await db
    .update(orders)
    .set({
      updatedAt: new Date(Date.now() - SOURCE_UNFILLED_SETTLE_MS - 1_000),
    })
    .where(eq(orders.id, orderId));
}

/**
 * After cancelling the main order, push our own legs to close-out: once the
 * source order's terminal time is past the window, checkActivation each leg.
 * When the read-back hits an exchange read failure, engine by design **waits
 * for the next round** (can't read ≠ not filled); the smoke test doesn't wait
 * out the 60s throttle — it clears that leg's throttle and goes another
 * round, up to three rounds.
 */
async function settleLegsAfterCancel(
  orderId: string,
  legIds: readonly string[],
): Promise<void> {
  await ageSourcePastSettle(orderId);
  for (let round = 0; round < 3; round++) {
    const rows = await legsOfOrder(orderId);
    const live = rows.filter(
      (r) => legIds.includes(r.id) && r.status === 'pending',
    );
    if (live.length === 0) return;
    for (const l of live) {
      m.activationProbes.delete(l.id);
      const t = await trackLeg(l.id);
      await m.checkActivation(t, account as AccountRow);
    }
  }
}

async function trackLeg(id: string): Promise<Tracked> {
  const row = await db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
  if (!row) throw new Error(`条件单 ${id} 不见了`);
  const existing = m.tracked.get(id);
  if (existing) {
    existing.row = row;
    // Same basis as poll: the DB state is authoritative (the breakeven ratchet
    // / amend write the DB directly); refreshing only row and not state,
    // evaluate would still read the empty state from activation
    if (!existing.executing) {
      existing.state = (row.state ?? {}) as Record<string, unknown>;
    }
    return existing;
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
}

/**
 * Feed a price and evaluate one round; wait for in-flight execution to
 * settle
 */
async function feed(t: Tracked, price: number): Promise<void> {
  stubPrice = price;
  m.evaluate(t, account as AccountRow);
  await Promise.allSettled([...m.inflight]);
  // The execution path still has voided wrap-up writes (notifications etc.);
  // give it a moment
  await sleep(300);
}

/**
 * Narrows tp/sl leg specs. `ConditionalSpec` is a union split by kind (the
 * timed_close branch has no trigger/ratioPct); writing
 * `spec.kind === 'tp' && ...` at every assertion would only drown the real
 * assertions, so it's narrowed once here.
 */
type ProtectiveSpec = Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>;
const legSpec = (
  l?: { spec: ConditionalSpec } | null,
): Partial<ProtectiveSpec> => (l?.spec ?? {}) as Partial<ProtectiveSpec>;

async function legRow(id: string) {
  return db.query.conditionalOrders.findFirst({
    where: eq(conditionalOrders.id, id),
  });
}

async function legsOfOrder(orderId: string) {
  return db.query.conditionalOrders.findMany({
    where: eq(conditionalOrders.sourceOrderId, orderId),
  });
}

/**
 * Cancel the main order: `cancelPerpOrder` takes the **exchange order id**
 * (which the panel naturally holds), not the local row id. The first version
 * of the smoke test passed the local id, and the exchange returned 40020
 * Parameter orderId error.
 */
async function cancelMain(
  localOrderId: string,
): Promise<{ ok: boolean; detail: string }> {
  const row = await db.query.orders.findFirst({
    where: eq(orders.id, localOrderId),
  });
  if (!row?.exchangeOrderId) return { ok: false, detail: 'no exchangeOrderId' };
  const r = await cancelPerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    orderId: row.exchangeOrderId,
  });
  return { ok: r.ok, detail: r.ok ? '' : JSON.stringify(r) };
}

/** Real exchange-side position (this contract) */
async function livePosition(): Promise<
  { side: string; qty: number } | undefined
> {
  const client = privateClientFor(account as AccountRow);
  try {
    const positions = await client.getPositions('perp');
    const p = positions.find(
      (x) => x.ref.symbol === SYMBOL && Number(x.quantity) > 0,
    );
    return p ? { side: p.side, qty: Number(p.quantity) } : undefined;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * The lot ledger **drift criterion** (audit T1, 2026-09-02).
 *
 * The smoke test never used to look at the ledger, so the high-severity "our
 * own platform's orders recorded as of unknown origin" stayed green all the
 * way: in each sync round, the "position snapshot" and the "fill backfill"
 * are reads at two different moments; OKX's fills endpoint is 0.4–1s slower
 * than positions, so the round right after a fill is always "snapshot
 * already includes it, fills don't yet", and reconciliation seeds a genesis
 * from that; when the real fill arrives a round late the ledger doubles, and
 * forced write-off by FIFO happens to kill the real lot first. The result:
 * one open and one close leave 0 attributed and 3 unknown rows, and the
 * attach/amend gates 422 for the whole life of that position without
 * self-healing.
 *
 * Three criteria (sub-report §3.1); any hit is red:
 * 1. The same (symbol, side) has both a genesis lot and a real lot with
 *    remaining qty;
 * 2. A forced close row (close_fill_id empty) has closed_at within < 2s of
 *    some fills.ts — a close that truly fell outside the window and went
 *    uncaptured wouldn't happen to hug a fill;
 * 3. A genesis row with opened_at = closed_at (opened and closed at once).
 *
 * **Deliberately no sleep before sync**: waiting a bit would indeed sidestep
 * this window, but that's "a measured workaround without changing code", not
 * a fix. The product's main path (the frontend POSTs /perps/sync right after
 * a successful order) lands in the blind spot anyway; the smoke test must run
 * that real timing, or this assertion becomes a no-op again.
 *
 * All three criteria **only look at rows produced by this run**
 * (`SCRIPT_STARTED_AT`). The ledger is a book, and historical dirty rows sit
 * there forever — without a time bound these assertions would be forever red
 * on any account ever affected, and once red long enough nobody looks, while
 * what they're meant to answer is "is there new drift this round".
 */
async function checkLedgerClean(label: string): Promise<void> {
  const lots = (
    await db.query.positionLots.findMany({
      where: and(
        eq(positionLots.exchangeAccountId, account?.id ?? ''),
        eq(positionLots.symbol, SYMBOL),
      ),
    })
  ).filter((l) => l.openedAt.getTime() >= SCRIPT_STARTED_AT);
  const live = lots.filter((l) => Number(l.remainingQty) > 0);
  const bySide = new Map<string, { genesis: number; real: number }>();
  for (const l of live) {
    const e = bySide.get(l.side) ?? { genesis: 0, real: 0 };
    if (l.source === 'genesis') e.genesis += 1;
    else e.real += 1;
    bySide.set(l.side, e);
  }
  const mixed = [...bySide.entries()].filter(
    ([, e]) => e.genesis > 0 && e.real > 0,
  );
  check(
    `${label} 台账无 genesis/真实批次并存（判据①）`,
    mixed.length === 0,
    mixed
      .map(([side, e]) => `${side}: genesis=${e.genesis} real=${e.real}`)
      .join('; '),
  );

  const instaClosed = lots.filter(
    (l) =>
      l.source === 'genesis' &&
      l.closedAt !== null &&
      Math.abs(l.closedAt.getTime() - l.openedAt.getTime()) < 1_000,
  );
  check(
    `${label} 无即开即平的 genesis 批次（判据③）`,
    instaClosed.length === 0,
    instaClosed.map((l) => l.id).join(','),
  );

  const closes = await db.query.positionLotCloses.findMany({
    where: and(
      eq(positionLotCloses.exchangeAccountId, account?.id ?? ''),
      eq(positionLotCloses.symbol, SYMBOL),
    ),
    columns: { id: true, closeFillId: true, closedAt: true },
  });
  const forced = closes.filter(
    (c) => c.closeFillId === null && c.closedAt.getTime() >= SCRIPT_STARTED_AT,
  );
  let nearFill = 0;
  if (forced.length) {
    const fillRows = await db.query.fills.findMany({
      where: and(
        eq(schema.fills.exchangeAccountId, account?.id ?? ''),
        eq(schema.fills.symbol, SYMBOL),
      ),
      columns: { ts: true },
    });
    const ts = fillRows.map((f) => f.ts.getTime());
    nearFill = forced.filter((c) =>
      ts.some((t) => Math.abs(c.closedAt.getTime() - t) < 2_000),
    ).length;
  }
  check(
    `${label} 强平行不贴着某笔成交（判据②）`,
    nearFill === 0,
    `${nearFill} 条强平行落在某笔成交的 2s 内`,
  );
}

/**
 * This run's starting point: ledger criteria only look at rows produced after
 * this (see checkLedgerClean)
 */
const SCRIPT_STARTED_AT = Date.now();

const alignDown = (v: number) => Math.floor(v / meta.tickSize) * meta.tickSize;
/**
 * Bitget has a 5 USDT minimum notional (45110), tighter than minTradeSize:
 * 0.0001 BTC at 60% of the current price is only 4.7 USDT and gets rejected
 * outright. Derive the qty from notional (8 USDT by default). On OKX the lot
 * itself is 0.01 BTC (ctVal), so notional is never the constraint; taking
 * the max is enough.
 */
function qtyForNotional(px: number, usdt = 8): number {
  const raw = Math.max(usdt / px, meta.minTradeSize);
  const lots = Math.ceil(raw / meta.lotSize);
  return Number((lots * meta.lotSize).toFixed(8));
}

// =====================================================================
// Phase 1: create-side conversion (no fills, no position side effects)
// =====================================================================
async function phase1(): Promise<void> {
  console.log('\n--- 阶段 1：随单平台侧腿的创建与换算 ---');

  const client = privateClientFor(account as AccountRow);
  let baselineConditional = 0;
  try {
    baselineConditional = (await client.getOpenConditionalOrders('perp'))
      .length;
  } finally {
    await client.close().catch(() => {});
  }

  // —— 1A long staged + breakeven ——
  const buyPx = alignDown(mark * 0.6);
  const buyQty = String(qtyForNotional(buyPx));
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'limit',
    price: String(buyPx),
    quantity: buyQty,
    marginMode: 'cross',
    templateId: stagedTpl.id,
  });
  if (!placed.ok) {
    check('1A 多头 staged 随单受理', false, JSON.stringify(placed));
    return;
  }
  const orderId = placed.result.orderId;
  createdOrders.add(orderId);
  check('1A 多头 staged 随单受理', true, `order=${orderId}`);

  const orderRow = await db.query.orders.findFirst({
    where: eq(orders.id, orderId),
  });
  const raw = (orderRow?.raw ?? {}) as {
    tpslCarrier?: string;
    tpsl?: { carrier?: string; ratioPct?: string; leg: string }[];
    tpslAnchorPrice?: string;
  };
  check(
    '1A 冻结载体标 platform',
    raw.tpslCarrier === 'platform',
    String(raw.tpslCarrier),
  );
  check(
    '1A 冻结腿全部 carrier=platform',
    (raw.tpsl?.length ?? 0) === 3 &&
      raw.tpsl?.every((l) => l.carrier === 'platform') === true,
    `legs=${raw.tpsl?.length}`,
  );
  const anchor = Number(raw.tpslAnchorPrice);
  check(
    '1A 锚点 = 限价（可成交收敛口径）',
    near(anchor, buyPx, meta.tickSize),
    `${anchor} vs ${buyPx}`,
  );

  const legs = await legsOfOrder(orderId);
  for (const l of legs) createdConditionals.add(l.id);
  const tps = legs
    .filter((l) => l.kind === 'tp')
    .sort(
      (a, b) =>
        Number(legSpec(a).trigger?.price) - Number(legSpec(b).trigger?.price),
    );
  const sl = legs.find((l) => l.kind === 'sl');
  check(
    '1A 落 3 条 pending 腿',
    legs.length === 3 && legs.every((l) => l.status === 'pending'),
    legs.map((l) => `${l.kind}:${l.status}`).join(','),
  );
  check(
    '1A 腿品类 perp / 同组 = 主单 id',
    legs.every((l) => l.marketType === 'perp' && l.groupId === orderId),
    '',
  );
  const tp0 = tps[0];
  const tp1 = tps[1];
  if (tp0 && tp1 && sl) {
    const expTp0 = Math.ceil((anchor * 1.005) / meta.tickSize) * meta.tickSize;
    const expTp1 = Math.ceil((anchor * 1.01) / meta.tickSize) * meta.tickSize;
    const expSl = Math.floor((anchor * 0.995) / meta.tickSize) * meta.tickSize;
    check(
      '1A 分档触发价（多头向上、定向取整）',
      near(Number(legSpec(tp0).trigger?.price), expTp0, 1e-6) &&
        near(Number(legSpec(tp1).trigger?.price), expTp1, 1e-6),
      `${legSpec(tp0).trigger?.price} / ${legSpec(tp1).trigger?.price}`,
    );
    check(
      '1A 止损触发价（多头向下）',
      near(Number(legSpec(sl).trigger?.price), expSl, 1e-6),
      String(legSpec(sl).trigger?.price),
    );
    check(
      '1A 分档比例 40/60、止损整腿 100',
      legSpec(tp0).ratioPct === '40' &&
        legSpec(tp1).ratioPct === '60' &&
        legSpec(sl).ratioPct === '100',
      `${legSpec(tp0).ratioPct}/${legSpec(tp1).ratioPct}/${legSpec(sl).ratioPct}`,
    );
    check(
      '1A stageIndex 有序',
      legSpec(tp0).stageIndex === 0 && legSpec(tp1).stageIndex === 1,
      '',
    );
    check(
      '1A 止损腿带 breakevenAfterTp',
      legSpec(sl).kind === 'sl' &&
        (legSpec(sl) as { breakevenAfterTp?: boolean }).breakevenAfterTp ===
          true,
      '',
    );
    check(
      '1A 腿带 positionSide=long',
      legs.every(
        (l) => (l.spec as { positionSide?: string }).positionSide === 'long',
      ),
      '',
    );
  }

  // Carrier mutual exclusion: not a single extra native conditional order
  // should appear on the exchange side
  const client2 = privateClientFor(account as AccountRow);
  try {
    const after = (await client2.getOpenConditionalOrders('perp')).length;
    check(
      '1A 交易所侧无原生附带腿（载体互斥）',
      after === baselineConditional,
      `${baselineConditional} → ${after}`,
    );
  } finally {
    await client2.close().catch(() => {});
  }

  // —— Cancel the main order → legs closed out along with it ——
  const canceled = await cancelMain(orderId);
  check('1A 撤主单', canceled.ok, canceled.detail);
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });
  for (const l of legs) {
    const t = await trackLeg(l.id);
    await m.checkActivation(t, account as AccountRow);
  }
  /**
   * #438: zero-fill terminal state **doesn't** cancel legs on the spot — the
   * local "zero fills" may be a stale read after a cancel (in prod, an order
   * that had just filled got its SL cancelled exactly this way). First assert
   * the legs are still there this round, then manually push the source
   * order's terminal time past the settle window (the smoke test doesn't wait
   * 30 seconds); in the next round engine closes them out only after
   * verifying zero fills with the exchange.
   */
  const heldAfterCancel = await legsOfOrder(orderId);
  check(
    '1A 撤单当轮不撤腿（未核实前等待）',
    heldAfterCancel.every((l) => l.status === 'pending'),
    heldAfterCancel.map((l) => `${l.kind}:${l.status}/${l.error}`).join(','),
  );
  await settleLegsAfterCancel(
    orderId,
    legs.map((l) => l.id),
  );
  const afterCancel = await legsOfOrder(orderId);
  check(
    '1A 主单未成交撤销 → 核实零成交后腿 canceled(source_unfilled)',
    afterCancel.every(
      (l) => l.status === 'canceled' && l.error === 'source_unfilled',
    ),
    afterCancel.map((l) => `${l.kind}:${l.status}/${l.error}`).join(','),
  );

  // —— 1B short, direction flipped ——
  const sellPx = alignDown(mark * 1.6);
  const shortPlaced = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'sell',
    type: 'limit',
    price: String(sellPx),
    quantity: String(qtyForNotional(sellPx)),
    marginMode: 'cross',
    templateId: stagedTpl.id,
  });
  if (!shortPlaced.ok) {
    check('1B 空头 staged 随单受理', false, JSON.stringify(shortPlaced));
  } else {
    const sid = shortPlaced.result.orderId;
    createdOrders.add(sid);
    check('1B 空头 staged 随单受理', true, `order=${sid}`);
    const srow = await db.query.orders.findFirst({ where: eq(orders.id, sid) });
    const sAnchor = Number(
      (srow?.raw as { tpslAnchorPrice?: string })?.tpslAnchorPrice,
    );
    const slegs = await legsOfOrder(sid);
    for (const l of slegs) createdConditionals.add(l.id);
    const stp = slegs.filter((l) => l.kind === 'tp');
    const ssl = slegs.find((l) => l.kind === 'sl');
    check(
      '1B 锚点 = max(限价, 标记价)',
      near(sAnchor, sellPx, meta.tickSize),
      `${sAnchor} vs ${sellPx}`,
    );
    check(
      '1B 空头止盈在锚点下方、止损在上方',
      stp.every((l) => Number(legSpec(l).trigger?.price) < sAnchor) &&
        Number(legSpec(ssl).trigger?.price) > sAnchor,
      `tp=${stp.map((l) => legSpec(l).trigger?.price).join('/')} sl=${legSpec(ssl).trigger?.price}`,
    );
    check(
      '1B 触发方向 fallsTo/risesTo 与方向一致',
      stp.every((l) => legSpec(l).trigger?.direction === 'fallsTo') &&
        legSpec(ssl).trigger?.direction === 'risesTo',
      '',
    );
    check(
      '1B 腿带 positionSide=short',
      slegs.every(
        (l) => (l.spec as { positionSide?: string }).positionSide === 'short',
      ),
      '',
    );
    const c = await cancelMain(sid);
    check('1B 撤主单', c.ok, c.detail);
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
    // #438: same as 1A
    await settleLegsAfterCancel(
      sid,
      slegs.map((l) => l.id),
    );
    const sAfter = await legsOfOrder(sid);
    check(
      '1B 腿随主单撤销收口',
      sAfter.every((l) => l.status === 'canceled'),
      sAfter.map((l) => l.status).join(','),
    );
  }

  // —— 1C trailing attached to the order ——
  const trailPlaced = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'limit',
    price: String(buyPx),
    quantity: buyQty,
    marginMode: 'cross',
    templateId: trailingTpl.id,
  });
  if (!trailPlaced.ok) {
    check('1C 移动止盈随单受理', false, JSON.stringify(trailPlaced));
  } else {
    const tid = trailPlaced.result.orderId;
    createdOrders.add(tid);
    const trow = await db.query.orders.findFirst({ where: eq(orders.id, tid) });
    const tAnchor = Number(
      (trow?.raw as { tpslAnchorPrice?: string })?.tpslAnchorPrice,
    );
    const tlegs = await legsOfOrder(tid);
    for (const l of tlegs) createdConditionals.add(l.id);
    const leg = tlegs[0];
    check(
      '1C 落 1 条 trailing 腿',
      tlegs.length === 1 && leg?.kind === 'tp',
      `legs=${tlegs.length}`,
    );
    if (leg) {
      const expAct =
        Math.ceil((tAnchor * 1.01) / meta.tickSize) * meta.tickSize;
      check(
        '1C 激活价 = 锚点 +1%',
        near(Number(legSpec(leg).trailing?.activationPrice), expAct, 1e-6),
        String(legSpec(leg).trailing?.activationPrice),
      );
      check(
        '1C 回调 0.5% / 整腿 100 / 市价执行',
        legSpec(leg).trailing?.callbackPct === '0.5' &&
          legSpec(leg).ratioPct === '100' &&
          legSpec(leg).execution?.type === 'market',
        '',
      );
    }
    const c = await cancelMain(tid);
    check('1C 撤主单', c.ok, c.detail);
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
    // #438: same as 1A
    await settleLegsAfterCancel(
      tid,
      tlegs.map((l) => l.id),
    );
    const tAfter = await legsOfOrder(tid);
    check(
      '1C 腿随主单撤销收口',
      tAfter.every((l) => l.status === 'canceled'),
      tAfter.map((l) => l.status).join(','),
    );
  }
}

// ---------- Cleanup ----------
async function cleanup(): Promise<void> {
  console.log('\n--- 收尾 ---');
  // Cancel main orders this script placed that are still in flight
  for (const id of createdOrders) {
    const row = await db.query.orders.findFirst({ where: eq(orders.id, id) });
    if (!row) continue;
    if (['pending', 'open', 'partiallyFilled'].includes(row.status)) {
      const r = await cancelMain(id);
      console.log(`  撤单 ${id}: ${r.ok ? 'ok' : r.detail}`);
    }
  }
  // Every conditional order this script created is finalized; never leave rows
  // that would trigger on their own once engine starts
  if (createdConditionals.size) {
    await db
      .update(conditionalOrders)
      .set({ status: 'canceled', error: 'smoke_cleanup' })
      .where(
        and(
          inArray(conditionalOrders.id, [...createdConditionals]),
          inArray(conditionalOrders.status, ['pending', 'active', 'triggered']),
        ),
      );
  }
  const pos = await livePosition();
  if (pos) {
    console.log(`  ⚠️ 仍有持仓 ${pos.side} ${pos.qty}，平掉`);
    const r = await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: pos.side as 'long' | 'short',
      execution: 'market',
    });
    console.log(`  平仓: ${r.ok ? 'ok' : JSON.stringify(r)}`);
  }
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });
}

// =====================================================================
// Phase 2: execution path (really opens and closes; requires --fill)
// =====================================================================

/** Open a position (market); returns the local order row */
async function openPosition(
  qty: number,
  templateId?: string,
): Promise<typeof orders.$inferSelect | undefined> {
  const placed = await placePerpOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    side: 'buy',
    type: 'market',
    quantity: String(qty),
    marginMode: 'cross',
    ...(templateId ? { templateId } : {}),
  });
  if (!placed.ok) {
    check('开仓', false, JSON.stringify(placed));
    return undefined;
  }
  createdOrders.add(placed.result.orderId);
  const row = await db.query.orders.findFirst({
    where: eq(orders.id, placed.result.orderId),
  });
  return row;
}

/** Child orders issued by this leg (looked up by conditional_order_id) */
async function childOrders(legId: string) {
  return db.query.orders.findMany({
    where: eq(orders.conditionalOrderId, legId),
  });
}

async function phase2A(): Promise<void> {
  console.log(
    '\n--- 阶段 2A：分批止盈逐档 + 保本棘轮 + 止损只平剩余 + OCO 收割 ---',
  );
  // The 40/60 tiers both have to clear the lot size and the 5 USDT notional:
  // 0.001 BTC ≈ 78 USDT, tiers 31/47
  /**
   * Staging must really split into two tiers: the 40% tier must be ≥ 1 lot,
   * so at least 3 lots (0.4×3 = 1.2 → still 1 lot after rounding). Notional
   * also covers Bitget's 5 USDT floor.
   */
  const lots = Math.max(3, Math.ceil(20 / (mark * meta.lotSize)));
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const src = await openPosition(qty, stagedTpl.id);
  if (!src) return;
  /**
   * A market open's filled qty **is persisted at order time** (fixed in the
   * 2026-09-03 audit).
   *
   * This used to pin the opposite: `placePerpOrder` only wrote the
   * exchange-accepted state, the local row stayed at filled=0, and the
   * activation criterion for platform-side protection legs (the source
   * order's first fill) could only fall on engine's activation probe
   * `probeSourceFill`. The probe did fill it in on the spot — but that's a
   * **fallback** (the last safeguard when api is down); using it as the main
   * path means protection isn't in effect for a while after opening, while
   * the panel and ack both show protection placed. Now placePerpOrder reads
   * back the terminal state for market orders (`confirmPerpIocOutcome`, the
   * same as market close), persisting filled qty and avg price on the spot.
   *
   * The criterion reads the local row, not the ack fields: engine's
   * checkActivation reads exactly this row.
   */
  check(
    '2A 市价开仓当场回写成交量（不再靠 engine 探针激活）',
    Number(src.filledQuantity) > 0 && Number(src.avgFillPrice) > 0,
    `ack filled=${src.filledQuantity} avg=${src.avgFillPrice}`,
  );
  const anchor = Number(
    (src.raw as { tpslAnchorPrice?: string }).tpslAnchorPrice,
  );

  const legs = await legsOfOrder(src.id);
  for (const l of legs) createdConditionals.add(l.id);
  const tps = legs
    .filter((l) => l.kind === 'tp')
    .sort(
      (a, b) => Number(legSpec(a).stageIndex) - Number(legSpec(b).stageIndex),
    );
  const slLeg = legs.find((l) => l.kind === 'sl');
  const tp0 = tps[0];
  const tp1 = tps[1];
  if (!tp0 || !tp1 || !slLeg) {
    check('2A 三条腿齐备', false, `legs=${legs.length}`);
    return;
  }

  // —— pending → active (in the real path poll calls checkActivation) ——
  for (const l of legs) {
    const t = await trackLeg(l.id);
    await m.checkActivation(t, account as AccountRow);
  }
  const activated = await legsOfOrder(src.id);
  const srcAfter = await db.query.orders.findFirst({
    where: eq(orders.id, src.id),
  });
  const filled = Number(srcAfter?.filledQuantity ?? 0);
  // At activation the source order row must have filled qty and avg price
  // (written back at order time; the probe is the fallback for api downtime)
  check(
    '2A 激活时源单带成交量与均价',
    filled > 0 && Number(srcAfter?.avgFillPrice) > 0,
    `filled=${filled} avg=${srcAfter?.avgFillPrice}`,
  );
  check(
    '2A 腿 pending → active（开仓成交激活）',
    activated.every((l) => l.status === 'active'),
    activated.map((l) => `${l.kind}:${l.status}`).join(','),
  );

  /**
   * Activation re-anchors on the **avg fill price** (rescaleSpecByFill): both
   * the anchor and the trigger price are rewritten, and the effective trigger
   * price lands in state.effectiveTriggerPrice. Prices must be fed by that
   * one; feeding by the copy frozen at order time is off by a hair and the
   * evaluation doesn't trigger (the first version tripped on a 0.005
   * difference).
   */
  const effTrigger = (l: typeof conditionalOrders.$inferSelect): number =>
    Number(legShownLine(l));
  const tp0Act = activated.find((l) => l.id === tp0.id);
  const slAct = activated.find((l) => l.id === slLeg.id);
  const filledAnchor = Number(
    (slAct?.spec as { anchorPremium?: string } | undefined)?.anchorPremium,
  );
  check(
    '2A 激活时按成交均价重锚',
    near(filledAnchor, Number(srcAfter?.avgFillPrice ?? mark), 1),
    `anchor=${filledAnchor} avgFill=${srcAfter?.avgFillPrice}`,
  );

  // —— First TP tier triggers: market reduceOnly closes 40% ——
  const tp0t = await trackLeg(tp0.id);
  await feed(tp0t, (tp0Act ? effTrigger(tp0Act) : 0) + meta.tickSize);
  const tp0Row = await legRow(tp0.id);
  check(
    '2A 第一档止盈执行完成',
    tp0Row?.status === 'done',
    `${tp0Row?.status}/${tp0Row?.error ?? ''}`,
  );
  const tp0Child = await childOrders(tp0.id);
  const c0 = tp0Child[0];
  check(
    '2A 代发子单：市价 IOC + reduceOnly + 平多方向',
    c0?.type === 'market' &&
      c0?.timeInForce === 'ioc' &&
      c0?.reduceOnly === true &&
      c0?.side === 'sell',
    `${c0?.type}/${c0?.timeInForce}/reduceOnly=${c0?.reduceOnly}/${c0?.side}`,
  );
  check(
    '2A 第一档数量 = 成交量 × 40%',
    near(Number(c0?.quantity), filled * 0.4, meta.lotSize / 2),
    `${c0?.quantity} vs ${filled * 0.4}`,
  );
  const posAfterTp = await livePosition();
  check(
    '2A 仓位只减不清（剩 60%）',
    posAfterTp !== undefined &&
      near(posAfterTp.qty, filled * 0.6, meta.lotSize / 2),
    `${posAfterTp?.qty ?? 0} vs ${filled * 0.6}`,
  );

  // —— Breakeven ratchet: SL trigger price raised to anchor ×(1 + round-trip
  // fees) ——
  // Since #697 fees use the actual opening fee rate + the account's taker fee
  // rate, falling back to 0.12% when unreadable: the criterion is landing in
  // [anchor, anchor ×1.0012] (above entry = real breakeven; not above the
  // fallback cap)
  await m.applyBreakeven(src.id, tp0.id);
  const slAfterBe = await legRow(slLeg.id);
  const beState = (slAfterBe?.state ?? {}) as {
    breakevenApplied?: boolean;
    effectiveTriggerPrice?: string;
  };
  const beBase = filledAnchor > 0 ? filledAnchor : anchor;
  const expBe = beBase * 1.0012;
  // #1487: same line as before, through the shared reader
  const beEff = Number(legShownLine(slAfterBe));
  check(
    '2A 保本棘轮生效（多头向上）',
    beState.breakevenApplied === true &&
      beEff > beBase &&
      beEff <= expBe + meta.tickSize,
    `effective=${beEff} ∈ (${beBase}, ${expBe.toFixed(1)}]（原触发价 ${legSpec(slAfterBe).trigger?.price}）`,
  );

  // —— SL triggers: feed a price "not reaching the original SL, but already
  // below the breakeven line" ——
  const slT = await trackLeg(slLeg.id);
  const probe = (filledAnchor > 0 ? filledAnchor : anchor) * 1.0005;
  check(
    '2A 探测价高于原止损触发价（证明是保本线在起作用）',
    slAct !== undefined && probe > effTrigger(slAct),
    `${probe.toFixed(1)} > ${slAct ? effTrigger(slAct) : '?'}`,
  );
  await feed(slT, probe);
  const slRow = await legRow(slLeg.id);
  check(
    '2A 止损执行完成',
    slRow?.status === 'done',
    `${slRow?.status}/${slRow?.error ?? ''}`,
  );
  const slChild = await childOrders(slLeg.id);
  const cs = slChild[0];
  check(
    '2A 止损只平剩余量（实时查仓钳制）',
    near(Number(cs?.quantity), filled * 0.6, meta.lotSize / 2),
    `${cs?.quantity} vs 剩余 ${filled * 0.6}`,
  );

  // —— OCO reaping: whole-leg SL executed → the untriggered tier 2 is voided
  // ——
  const tp1Row = await legRow(tp1.id);
  check(
    '2A OCO 收割第二档',
    tp1Row?.status === 'canceled' && tp1Row?.error === 'oco_sibling_done',
    `${tp1Row?.status}/${tp1Row?.error}`,
  );
  const flat = await livePosition();
  check(
    '2A 仓位已清空',
    flat === undefined,
    flat ? `${flat.side} ${flat.qty}` : '',
  );
}

/**
 * Breakeven ladder (#2232 / #2234) on a real fill: three TP tiers fill one by
 * one, engine's ratchet moves the stop to breakeven after TP1 and to TP1's
 * line less 2 ticks after TP2; a pullback to between the two closes the
 * rest at the ladder line (not breakeven, not the original stop) and TP3 is
 * reaped.
 */
async function phase2M(): Promise<void> {
  console.log('\n--- 阶段 2M：保本按档位移动（ladder）---');
  // Tiers 30/30/40 each ≥ 1 lot and the notional over Bitget's 5 USDT floor
  const lots = Math.max(10, Math.ceil(30 / (mark * meta.lotSize)));
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const src = await openPosition(qty, ladderTpl.id);
  if (!src) return;
  const legs = await legsOfOrder(src.id);
  for (const l of legs) createdConditionals.add(l.id);
  const slLeg = legs.find((l) => l.kind === 'sl');
  check(
    '2M 止损腿带 breakevenMode=ladder',
    (legSpec(slLeg) as { breakevenMode?: string }).breakevenMode === 'ladder',
    JSON.stringify((slLeg?.spec as { breakevenMode?: string })?.breakevenMode),
  );
  for (const l of legs) {
    const t = await trackLeg(l.id);
    await m.checkActivation(t, account as AccountRow);
  }
  const active = await legsOfOrder(src.id);
  check(
    '2M 腿全部 active',
    active.every((l) => l.status === 'active'),
    active.map((l) => `${l.kind}:${l.status}`).join(','),
  );
  const line = (l?: typeof conditionalOrders.$inferSelect | null) =>
    Number(legShownLine(l ?? undefined));
  const tps = active
    .filter((l) => l.kind === 'tp')
    .sort((a, b) => line(a) - line(b));
  const [tp1, tp2, tp3] = tps;
  if (!tp1 || !tp2 || !tp3 || !slLeg) {
    check('2M 三档止盈 + 止损齐备', false, `tp=${tps.length}`);
    return;
  }
  const srcAfter = await db.query.orders.findFirst({
    where: eq(orders.id, src.id),
  });
  const filled = Number(srcAfter?.filledQuantity ?? 0);
  const anchor = Number(
    (active.find((l) => l.id === slLeg.id)?.spec as { anchorPremium?: string })
      ?.anchorPremium,
  );
  const origSl = line(active.find((l) => l.id === slLeg.id));

  // —— TP1 fills → stop to breakeven (rung 1) ——
  await feed(await trackLeg(tp1.id), line(tp1) + meta.tickSize);
  check('2M 第一档止盈执行完成', (await legRow(tp1.id))?.status === 'done');
  await m.applyBreakeven(src.id, tp1.id);
  let sl = await legRow(slLeg.id);
  const be = line(sl);
  check(
    '2M 第 1 档：止损到保本价',
    be > anchor &&
      be <= anchor * 1.0012 + meta.tickSize &&
      (sl?.state as { ladderRungApplied?: number })?.ladderRungApplied === 1,
    `line=${be} anchor=${anchor} rung=${(sl?.state as { ladderRungApplied?: number })?.ladderRungApplied}`,
  );

  // —— TP2 fills → stop to TP1 less 2 ticks (rung 2) ——
  await feed(await trackLeg(tp2.id), line(tp2) + meta.tickSize);
  check('2M 第二档止盈执行完成', (await legRow(tp2.id))?.status === 'done');
  await m.applyBreakeven(src.id, tp2.id);
  sl = await legRow(slLeg.id);
  const rung2 = line(sl);
  const want = line(tp1) - 2 * meta.tickSize;
  check(
    '2M 第 2 档：止损到 TP1 − 2 tick',
    near(rung2, want, meta.tickSize / 2) &&
      (sl?.state as { ladderRungApplied?: number })?.ladderRungApplied === 2,
    `line=${rung2} want=${want} rung=${(sl?.state as { ladderRungApplied?: number })?.ladderRungApplied}`,
  );
  // Re-running the ratchet writes nothing
  const rev = sl?.revision;
  await m.applyBreakeven(src.id, tp2.id);
  check(
    '2M 重复棘轮不再写（幂等）',
    (await legRow(slLeg.id))?.revision === rev,
  );

  // —— Pullback below the ladder line but above breakeven: the stop fires ——
  const probe = rung2 - meta.tickSize;
  check(
    '2M 探测价在保本价与阶梯线之间（证明是阶梯线在起作用）',
    probe > be && probe > origSl,
    `${probe} ∈ (${be}, ${rung2})`,
  );
  await feed(await trackLeg(slLeg.id), probe);
  const slDone = await legRow(slLeg.id);
  check(
    '2M 止损执行完成',
    slDone?.status === 'done',
    `${slDone?.status}/${slDone?.error ?? ''}`,
  );
  const cs = (await childOrders(slLeg.id))[0];
  check(
    '2M 止损只平剩余 40%',
    near(Number(cs?.quantity), filled * 0.4, meta.lotSize),
    `${cs?.quantity} vs ${filled * 0.4}`,
  );
  const tp3Row = await legRow(tp3.id);
  check(
    '2M 第三档被收割',
    tp3Row?.status === 'canceled',
    `${tp3Row?.status}/${tp3Row?.error}`,
  );
  const flat = await livePosition();
  check('2M 仓位已清空', flat === undefined, flat ? `${flat.qty}` : '');
}

async function phase2B(): Promise<void> {
  console.log('\n--- 阶段 2B：独立跟踪委托（%回调 + 触发后市价） ---');
  const qty = qtyForNotional(mark, 10);
  const src = await openPosition(qty);
  if (!src) return;
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });
  const held = await livePosition();
  const placed = await placePerpTrailOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    triggerSource: 'mark',
    callback: { type: 'pct', value: '0.5' },
    execution: 'market',
  });
  if (!placed.ok) {
    check('2B 挂独立跟踪委托', false, JSON.stringify(placed));
    return;
  }
  createdConditionals.add(placed.result.conditionalId);
  check(
    '2B 挂上即激活（未传激活价）',
    placed.result.immediateActivation === true,
    `activation=${placed.result.activationPrice}`,
  );
  check(
    '2B 数量 = 整仓快照',
    near(Number(placed.result.quantity), held?.qty ?? 0, meta.lotSize / 2),
    `${placed.result.quantity} vs 在仓 ${held?.qty}`,
  );

  const t = await trackLeg(placed.result.conditionalId);
  const p0 = Number(placed.result.activationPrice);
  await feed(t, p0);
  const afterAct = await legRow(placed.result.conditionalId);
  const st = (afterAct?.state ?? {}) as {
    trailingActivated?: boolean;
    trailingExtreme?: string;
  };
  check(
    '2B 激活',
    st.trailingActivated === true,
    `extreme=${st.trailingExtreme}`,
  );

  const peak = p0 * 1.02;
  await feed(t, peak);
  // Persisting the extreme is throttled (STATE_PERSIST_MS); runtime state
  // lives in memory — assertions read memory; reading the DB would see an old
  // extreme not yet flushed (the first version false-alarmed once)
  const memExtreme = Number(
    (t.state as { trailingExtreme?: string }).trailingExtreme,
  );
  check('2B 极值随价上行', near(memExtreme, peak, 1), `extreme=${memExtreme}`);

  // Callback 0.4%: below 0.5% it shouldn't trigger
  await feed(t, peak * 0.996);
  const notYet = await legRow(placed.result.conditionalId);
  check(
    '2B 回调不足不触发（0.4% < 0.5%）',
    notYet?.status === 'active',
    String(notYet?.status),
  );

  await feed(t, peak * 0.994);
  const fired = await legRow(placed.result.conditionalId);
  check(
    '2B 回调越线触发并执行',
    fired?.status === 'done',
    `${fired?.status}/${fired?.error ?? ''}`,
  );
  const child = await childOrders(placed.result.conditionalId);
  const c = child[0];
  check(
    '2B 子单：市价 IOC reduceOnly 平多',
    c?.type === 'market' &&
      c?.timeInForce === 'ioc' &&
      c?.reduceOnly === true &&
      c?.side === 'sell',
    `${c?.type}/${c?.timeInForce}/${c?.side}`,
  );
  const flat = await livePosition();
  check(
    '2B 仓位已清空',
    flat === undefined,
    flat ? `${flat.side} ${flat.qty}` : '',
  );
}

async function phase2C(): Promise<void> {
  console.log(
    '\n--- 阶段 2C：跟踪委托（绝对回调 + 触发后限价）与 TTL 收口 ---',
  );
  const qty = qtyForNotional(mark, 10);
  const src = await openPosition(qty);
  if (!src) return;
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });
  // The sync round right after opening falls exactly in the blind spot
  // "snapshot already includes it, fills don't yet" — audit T1's reproduction
  // window, which the product's main path (sync right after a successful
  // order) goes through
  await checkLedgerClean('2C 开仓后');
  const callbackAbs = Math.round(mark * 0.005); // ≈0.5% absolute spread
  const placed = await placePerpTrailOrder(userId, {
    exchange: EXCHANGE,
    symbol: SYMBOL,
    triggerSource: 'mark',
    callback: { type: 'abs', value: String(callbackAbs) },
    execution: 'limit',
    /**
     * Offset 1% (after audit H3, limitOffsetPct is the **offset size**,
     * with direction set by the close direction: selling to close a long
     * offsets downward). We still need an order that **rests without
     * filling** to test TTL, which relies on the trigger line itself being
     * far above market: the extreme fed below is p0×1.04, the trigger line
     * ≈ p0×1.035, and after the 1% offset it lands at ≈ p0×1.025, still
     * above the real market → rests. A larger offset would cross below
     * market and fill on the spot (5% would land at p0×0.98), the child
     * order would be taken immediately, and the TTL part couldn't be
     * tested.
     */
    limitOffsetPct: '1',
  });
  if (!placed.ok) {
    check('2C 挂跟踪限价委托', false, JSON.stringify(placed));
    return;
  }
  createdConditionals.add(placed.result.conditionalId);
  check(
    '2C 回调按绝对值落库',
    placed.result.callback.type === 'abs' &&
      placed.result.callback.value === String(callbackAbs),
    JSON.stringify(placed.result.callback),
  );

  const t = await trackLeg(placed.result.conditionalId);
  const p0 = Number(placed.result.activationPrice);
  await feed(t, p0);
  // Extreme raised to +4%: trigger line ≈ p0×1.035, still safely above the
  // real market after the 1% offset
  const peak = p0 * 1.04;
  await feed(t, peak);
  const level = peak - callbackAbs;
  // Trigger line = extreme − absolute callback
  await feed(t, level - 1);
  const fired = await legRow(placed.result.conditionalId);
  check(
    '2C 绝对回调触发',
    fired?.status === 'done',
    `${fired?.status}/${fired?.error ?? ''}`,
  );
  const child = await childOrders(placed.result.conditionalId);
  const c = child[0];
  check(
    '2C 子单：限价 GTC reduceOnly',
    c?.type === 'limit' && c?.timeInForce === 'gtc' && c?.reduceOnly === true,
    `${c?.type}/${c?.timeInForce}`,
  );
  check(
    '2C 限价落点 = 触发价让价 1%（卖出平多向下让，审计 H3）',
    near(
      Number(c?.price),
      level * 0.99,
      Math.max(level * 0.99 * 0.0005, meta.tickSize),
    ),
    `${c?.price} vs ${(level * 0.99).toFixed(1)}`,
  );
  check(
    '2C 让价方向朝易成交侧（卖单低于触发价，不是高于）',
    Number(c?.price) < level,
    `${c?.price} < ${level.toFixed(1)}`,
  );
  check(
    '2C 限价子单带 TTL',
    (c?.ttlMinutes ?? 0) > 0,
    `ttl=${c?.ttlMinutes}min`,
  );
  check(
    '2C 子单在交易所侧挂住',
    c?.status === 'open' || c?.status === 'pending',
    String(c?.status),
  );

  // —— TTL expiry close-out: cancel + pull the leg back into monitoring (only
  // this row, no whole-DB scan) ——
  if (c) {
    const exec = executor as unknown as {
      cancelLocalOrder(
        a: AccountRow,
        o: typeof orders.$inferSelect,
        r: string,
      ): Promise<string>;
    };
    const result = await exec.cancelLocalOrder(
      account as AccountRow,
      c,
      'expired',
    );
    check('2C TTL 撤单', result === 'canceled', String(result));
    if (result === 'canceled') {
      await m.ttlSweeper.rearmAfterLegExpired(c);
      const revived = await legRow(placed.result.conditionalId);
      check(
        '2C 腿由 done 复活为 active（保护不静默消失）',
        revived?.status === 'active',
        `${revived?.status}`,
      );
      const stt = (revived?.state ?? {}) as { attempts?: number };
      check(
        '2C 复活换新的 clientOrderId 世代',
        (stt.attempts ?? 0) >= 1,
        `attempts=${stt.attempts}`,
      );
    }
  }
  // This phase cleans up after itself: cancel the revived leg + close the
  // position, so the next phase starts flat
  await cancelConditionalOrder(userId, placed.result.conditionalId);
  const left = await livePosition();
  if (left) {
    await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: left.side as 'long' | 'short',
      execution: 'market',
    });
  }
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });
  await checkLedgerClean('2C 平仓后');
}

// Removed in #1489: phase 2D (attach platform legs to an open position, the
// panel read path, idempotent re-attach, cancel → re-attach) exercised the
// per-lot attach (POST /perps/positions/tpsl), which is gone. Its panel
// read / cancel half would come back by placing the legs through the
// protection set (`setPerpPositionProtection`) instead.

/**
 * Phase 2F: reproduce the #438 incident. In prod, an order that had just
 * fully filled was written canceled/0 by a stale read during cancel
 * close-out, and engine then cancelled its SL as source_unfilled. The
 * exchange-side eventual-consistency window can't be produced on demand, so
 * **only the local half is constructed by hand** (order row / leg states);
 * fills, read-back and fill sync are all real:
 *   ① the order row is written canceled/0 → engine doesn't cancel legs that
 *      round; after the settle window the read-back gets the real fill and
 *      activates the legs (fix 3);
 *   ② legs already cancelled by the old engine as source_unfilled + order
 *      row canceled/0 → one fill sync round flips the order back to filled,
 *      legs are revived, and engine activates them next round (fix 2).
 */
async function phase2F(): Promise<void> {
  console.log(
    '\n--- 阶段 2F：#438 撤单撞上刚成交（订单行被旧读写成 canceled/0） ---',
  );
  const lots = Math.max(3, Math.ceil(20 / (mark * meta.lotSize)));
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const src = await openPosition(qty, stagedTpl.id);
  if (!src) return;
  const legs = await legsOfOrder(src.id);
  const legIds = legs.map((l) => l.id);
  for (const id of legIds) createdConditionals.add(id);
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });
  const fillQty = async () =>
    (
      await db.query.fills.findMany({ where: eq(fills.orderId, src.id) })
    ).reduce((a, f) => a + Number(f.quantity), 0);
  const realFilled = await fillQty();
  check('2F 成交已落 fills', realFilled > 0, `fills=${realFilled} qty=${qty}`);

  const forgeCanceledZero = () =>
    db
      .update(orders)
      .set({
        status: 'canceled',
        filledQuantity: '0',
        avgFillPrice: null,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, src.id));
  const runLegs = async () => {
    for (const id of legIds) {
      m.activationProbes.delete(id);
      const t = await trackLeg(id);
      await m.checkActivation(t, account as AccountRow);
    }
  };
  const legStates = async () =>
    (await legsOfOrder(src.id))
      .filter((l) => legIds.includes(l.id))
      .map((l) => `${l.kind}:${l.status}/${l.error ?? ''}`);

  // —— ① Fix 3: engine needs positive evidence before cancelling legs ——
  await forgeCanceledZero();
  await runLegs();
  let st = await legStates();
  check(
    '2F① 订单行 canceled/0 当轮 → engine 不撤腿',
    st.every((s) => s.includes(':pending/')),
    st.join(','),
  );
  await ageSourcePastSettle(src.id);
  await runLegs();
  st = await legStates();
  const row1 = await db.query.orders.findFirst({
    where: eq(orders.id, src.id),
  });
  check(
    '2F① 过窗口后回查拿到真实成交 → 订单改回 filled、腿激活',
    row1?.status === 'filled' &&
      Number(row1.filledQuantity) === realFilled &&
      st.every((s) => s.includes(':active/')),
    `${row1?.status}/${row1?.filledQuantity} ${st.join(',')}`,
  );

  // —— ② Fix 2: legs already cancelled by the old engine; fill sync rescues
  // them ——
  await db
    .update(conditionalOrders)
    .set({ status: 'canceled', error: 'source_unfilled' })
    .where(inArray(conditionalOrders.id, legIds));
  await forgeCanceledZero();
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });
  const row2 = await db.query.orders.findFirst({
    where: eq(orders.id, src.id),
  });
  st = await legStates();
  check(
    '2F② 成交同步：订单行以流水为准改回 filled',
    row2?.status === 'filled' && Number(row2.filledQuantity) === realFilled,
    `${row2?.status}/${row2?.filledQuantity}`,
  );
  check(
    '2F② 成交同步：source_unfilled 腿复活为 pending',
    st.every((s) => s === `${s.replace(/:.*$/, '')}:pending/`),
    st.join(','),
  );
  await runLegs();
  st = await legStates();
  check(
    '2F② engine 下一轮把复活的腿激活',
    st.every((s) => s.includes(':active/')),
    st.join(','),
  );

  // This phase cleans up after itself: cancel legs + close
  for (const id of legIds) await cancelConditionalOrder(userId, id);
  const left = await livePosition();
  if (left) {
    await closePerpPosition(userId, {
      exchange: EXCHANGE,
      symbol: SYMBOL,
      positionSide: left.side as 'long' | 'short',
      execution: 'market',
    });
  }
  await syncPerpActivity(userId, EXCHANGE, {
    force: true,
    accountId: account?.id,
  });
  check('2F 仓位已清空', !(await livePosition()), '');
}

/**
 * Phase 2G: the last staged TP tier **deducts sibling tiers' in-flight
 * unfilled remainder** (batch 5 item 2, #518; demo verification in #528).
 *
 * Regression shape: the last tier "absorbing the dust floored off by earlier
 * tiers" computes its target cumulatively (base × Σ ratio − closed by each
 * tier), and staged legs don't cancel siblings before executing (only
 * ratio-100 whole legs do). If tier 0 executes as a **limit** and its GTC
 * sell hasn't filled yet, the last tier deducts only its "filled" part, 0 —
 * it orders by Σ 60%, and once tier 0 fills afterwards the total closed is
 * 90% (with multiple lots, closing into other lots).
 *
 * How tier 0 becomes limit in production: templates always build staged
 * tiers as market (`staged_limit_unsupported`), and the user later changes
 * the execution mode on the panel (platform leg execution-mode amend,
 * `amendConditionalOrder`). This phase goes exactly that way.
 *
 * Prices are fed via the stub: tier 0's trigger price is above the real
 * market (+1%), and the limit sell's order price is likewise above market,
 * so it necessarily rests unfilled — exactly the desired state; the last
 * tier is a market IOC, filling at the real market price.
 * **If the premise doesn't hold (tier 0 didn't rest), don't assert further**:
 * otherwise the last tier deducting 0 looks identical to "the fix didn't take
 * effect", and neither green nor red means anything.
 */
async function phase2G(): Promise<void> {
  console.log('\n--- 阶段 2G：分批末档扣兄弟档在途未成交余量（#518 条 2） ---');
  // A multiple of 10 lots: 30% is exactly a whole number of lots, so the last
  // tier's order qty can be compared strictly on the grid
  const lots =
    Math.ceil(Math.max(10, Math.ceil(20 / (mark * meta.lotSize))) / 10) * 10;
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const src = await openPosition(qty, stagedPartialTpl.id);
  if (!src) return;
  const legs = await legsOfOrder(src.id);
  for (const l of legs) createdConditionals.add(l.id);
  const legIds = legs.map((l) => l.id);
  const tps = legs
    .filter((l) => l.kind === 'tp')
    .sort(
      (a, b) => Number(legSpec(a).stageIndex) - Number(legSpec(b).stageIndex),
    );
  const [tp0, tp1] = tps;
  let c0Ex: string | null | undefined;
  try {
    if (!tp0 || !tp1 || tps.length !== 2) {
      check('2G 两档止盈腿齐备', false, `tp=${tps.length}`);
      return;
    }
    for (const l of legs) {
      const t = await trackLeg(l.id);
      await m.checkActivation(t, account as AccountRow);
    }
    const effTrigger = (l?: typeof conditionalOrders.$inferSelect): number =>
      Number(legShownLine(l));

    // —— Switch tier 0 to limit execution (the same function the panel's
    // "修改执行方式" (Edit execution mode) lands on) ——
    const tp0Before = await legRow(tp0.id);
    const amended = await amendConditionalOrder(userId, tp0.id, {
      expectedRevision: tp0Before?.revision ?? 0,
      execution: { type: 'limit', limitOffsetPct: '0.05' },
    });
    check(
      '2G 第 0 档改成限价执行（受理）',
      amended.ok,
      JSON.stringify(amended).slice(0, 160),
    );
    if (!amended.ok) return;

    // —— Tier 0 triggers: places a GTC limit sell, order price above market,
    // rests unfilled ——
    const tp0Row = await legRow(tp0.id);
    await feed(await trackLeg(tp0.id), effTrigger(tp0Row) + meta.tickSize);
    const c0 = (await childOrders(tp0.id))[0];
    c0Ex = c0?.exchangeOrderId;
    const c0Rest = Number(c0?.quantity ?? 0) - Number(c0?.filledQuantity ?? 0);
    const c0Open =
      c0 !== undefined &&
      c0.type === 'limit' &&
      ['pending', 'open', 'partiallyFilled'].includes(c0.status) &&
      c0Rest > 0;
    check(
      '2G 前提：第 0 档挂出 GTC 限价单且挂着未成交',
      c0Open,
      `${c0?.type}/${c0?.timeInForce}/${c0?.status} ${c0?.filledQuantity}/${c0?.quantity}@${c0?.price} mark≈${mark}`,
    );
    if (!c0Open) return;

    // —— Last tier triggers: target = base × 60% − closed 0 − tier 0 in-flight
    // unfilled ——
    const tp1Row = await legRow(tp1.id);
    await feed(await trackLeg(tp1.id), effTrigger(tp1Row) + meta.tickSize);
    const c1 = (await childOrders(tp1.id))[0];
    const expected = qty * 0.6 - c0Rest;
    const regressed = qty * 0.6;
    check(
      '2G 末档下单量 = 基数 × Σ比例 − 兄弟档在途未成交',
      c1 !== undefined && near(Number(c1.quantity), expected, meta.lotSize / 2),
      `下单 ${c1?.quantity ?? '无子单'}，应为 ${expected}（兄弟档挂着 ${c0Rest}；修复前是 ${regressed}）`,
    );
    const pos = await livePosition();
    check(
      '2G 末档执行后剩余仓位 = 基数 − 末档成交（第 0 档还挂着，未成交）',
      pos !== undefined &&
        near(pos.qty, qty - Number(c1?.filledQuantity ?? 0), meta.lotSize / 2),
      `仓位 ${pos?.qty} 开 ${qty} 末档成交 ${c1?.filledQuantity}`,
    );
  } finally {
    // This phase cleans up after itself: cancel tier 0's resting limit order +
    // cancel legs + close, so the next phase starts flat
    if (c0Ex) {
      const r = await cancelPerpOrder(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        orderId: c0Ex,
      });
      console.log(
        `  撤第 0 档限价单 ${c0Ex}: ${r.ok ? 'ok' : JSON.stringify(r)}`,
      );
    }
    for (const id of legIds) await cancelConditionalOrder(userId, id);
    const left = await livePosition();
    if (left) {
      await closePerpPosition(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        positionSide: left.side as 'long' | 'short',
        execution: 'market',
      });
    }
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
    check('2G 仓位已清空', !(await livePosition()), '');
  }
}

/**
 * Phase 2H: **backoff and placeholder** after execution throws (batch 5 item
 * 3, #518; demo verification in #528).
 *
 * Regression shape: `onExecuteThrew` set `executing=false` before entering
 * `failOrRetry`. poll's crash-recovery branch checks
 * `triggered && !executing && rearmUntil <= now` and re-launched it every
 * 3s, making the 2s/5s/15s backoff meaningless; the scheduled retry at its
 * due time would also run concurrently with the one poll launched — one side
 * can't get `lock:close`, returns close_locked and bumps the generation, the
 * other switches clientOrderId next round and no longer reconciles the order
 * whose result may be unknown (accepted ≠ filled): the shape of a duplicate
 * order.
 *
 * Method: inject "the first executeClose throws" into this process's
 * executor, executing normally afterwards; after triggering, manually call
 * `pollRow` (the per-row step of the DB sweep) three times within the backoff
 * window and count how many times executeClose gets called. **The criteria
 * look only at "not re-launched within the backoff window" and "retries just
 * once at the due time, generation unchanged"**, not at things that vary with
 * the market such as fill price.
 */
async function phase2H(): Promise<void> {
  console.log('\n--- 阶段 2H：执行抛异常后的退避与占位（#518 条 3） ---');
  const lots =
    Math.ceil(Math.max(10, Math.ceil(20 / (mark * meta.lotSize))) / 10) * 10;
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const src = await openPosition(qty, stagedPartialTpl.id);
  if (!src) return;
  const legs = await legsOfOrder(src.id);
  for (const l of legs) createdConditionals.add(l.id);
  const legIds = legs.map((l) => l.id);
  const tp0 = legs
    .filter((l) => l.kind === 'tp')
    .sort(
      (a, b) => Number(legSpec(a).stageIndex) - Number(legSpec(b).stageIndex),
    )[0];

  const original = executor.executeClose.bind(executor);
  let calls = 0;
  executor.executeClose = async (args) => {
    calls += 1;
    if (calls === 1) throw new Error('smoke 2H injected execute failure');
    return original(args);
  };
  try {
    if (!tp0) {
      check('2H 止盈腿齐备', false, `legs=${legs.length}`);
      return;
    }
    for (const l of legs) {
      const t = await trackLeg(l.id);
      await m.checkActivation(t, account as AccountRow);
    }
    const act = await legRow(tp0.id);
    const trig = Number(legShownLine(act));
    const t = await trackLeg(tp0.id);
    const firedAt = Date.now();
    await feed(t, trig + meta.tickSize);

    const afterThrow = await legRow(tp0.id);
    check(
      '2H 注入的异常打到了执行（场景前提）',
      calls === 1 && afterThrow?.status === 'triggered',
      `calls=${calls} status=${afterThrow?.status}`,
    );
    if (calls !== 1) return;
    check(
      '2H 抛异常后退避期间仍占位（executing=true）',
      t.executing === true,
      `executing=${t.executing}`,
    );

    // —— Simulate three DB-sweep rounds within the backoff window: the
    // crash-recovery branch must not re-launch execution ——
    for (let i = 0; i < 3; i++) {
      const fresh = await legRow(tp0.id);
      if (fresh) await m.pollRow(fresh, account as AccountRow, Date.now());
      await Promise.allSettled([...m.inflight]);
      await sleep(250);
    }
    const inWindow = Date.now() - firedAt;
    check(
      '2H 退避窗内巡库没有重新拉起执行',
      calls === 1,
      `退避窗内 executeClose 调用 ${calls} 次（${inWindow}ms 内，首档退避 ≥1.6s）`,
    );

    // —— Backoff due: the scheduled retry executes once, generation unchanged
    // (reconciling the same clientOrderId) ——
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      await sleep(500);
      await Promise.allSettled([...m.inflight]);
      const row = await legRow(tp0.id);
      if (row?.status !== 'triggered') break;
    }
    const done = await legRow(tp0.id);
    const kids = await childOrders(tp0.id);
    check(
      '2H 退避到点只重试一次且执行完成',
      calls === 2 && done?.status === 'done',
      `calls=${calls} status=${done?.status}/${done?.error ?? ''} 子单 ${kids.length}`,
    );
    check(
      '2H 重试沿用同一代 clientOrderId（keepGeneration，没有被推世代号）',
      kids.length === 1 && kids[0]?.clientOrderId === done?.clientOrderId,
      `leg=${done?.clientOrderId} child=${kids.map((k) => k.clientOrderId).join(',')}`,
    );
  } finally {
    executor.executeClose = original;
    for (const id of legIds) await cancelConditionalOrder(userId, id);
    const left = await livePosition();
    if (left) {
      await closePerpPosition(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        positionSide: left.side as 'long' | 'short',
        execution: 'market',
      });
    }
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
    check('2H 仓位已清空', !(await livePosition()), '');
  }
}

/**
 * Phases 2I / 2J: **after an unknown result, a soft failure must not push
 * the generation away** (#530).
 *
 * Regression shape (Issue #530, measured on OKX demo trading): tier 0's order
 * fails on the network → ack_unknown, leaving a pending child order locally
 * with a same-generation retry scheduled; the last tier is executing while
 * holding `lock:close`, so tier 0's retry hits close_locked (soft failure) →
 * under the old basis the generation +1, and nobody ever reads back that
 * unknown-result order by its original clientOrderId again — it stays
 * pending locally forever, counted as occupied by reservedCloseQty.
 *
 * Two variants, both injected at tier 0's **first** order (the real
 * placePerpCloseOrder still persists the pending row and takes the real
 * catch branch; only the private client handed to it is swapped for a
 * failing one):
 * - 2I "never sent": placeOrder throws a network error outright, and the
 *   exchange has no such order (the shape measured in the Issue). After the
 *   fix: same-generation retry → reconcile under the lock first → exchange
 *   51603 (not_placed) → local row closed out as canceled → re-place with a
 *   new generation → done. Old basis: close_locked pushes the generation
 *   away, and the gen=0 row stays pending / ack_unknown until api's sync
 *   picks it up.
 * - 2J "sent, ack lost": throws a network error after really ordering (the
 *   market IOC really fills). After the fix: same-generation reconciliation
 *   claims this fill → done, only one child order throughout, position =
 *   open × 40%. Old basis: after switching generation the target is
 *   recomputed as "gen=0 didn't fill" and closes again → **over-close**
 *   (remaining position below 40%).
 *
 * The last tier's lock hold is stretched by an injected delay (`HOLD_MS`,
 * sleeping under the lock then executing normally), ensuring tier 0's first
 * backoff retry (1.6–2.4s) lands within the lock. **If the premise doesn't
 * hold (didn't hit close_locked), don't assert further**: then the generation
 * wouldn't be pushed by a soft failure anyway, and green proves nothing.
 */
async function phase2I(variant: 'lost' | 'ackLost'): Promise<void> {
  const tag = variant === 'lost' ? '2I' : '2J';
  console.log(
    `\n--- 阶段 ${tag}：ack_unknown（${variant === 'lost' ? '没发出去' : '已成交、回执丢了'}）→ close_locked 不推世代号（#530） ---`,
  );
  const lots =
    Math.ceil(Math.max(10, Math.ceil(20 / (mark * meta.lotSize))) / 10) * 10;
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const src = await openPosition(qty, stagedPartialTpl.id);
  if (!src) return;
  const legs = await legsOfOrder(src.id);
  for (const l of legs) createdConditionals.add(l.id);
  const legIds = legs.map((l) => l.id);
  const [tp0, tp1] = legs
    .filter((l) => l.kind === 'tp')
    .sort(
      (a, b) => Number(legSpec(a).stageIndex) - Number(legSpec(b).stageIndex),
    );

  type PlaceArgs = [
    ReturnType<typeof privateClientFor>,
    { row: { id: string }; attempt: number },
    ...unknown[],
  ];
  const ex = executor as unknown as {
    placePerpCloseOrder: (...a: PlaceArgs) => Promise<unknown>;
    // The one close skeleton for both markets (#1490; was placeClosePerp)
    placeClose: (
      args: { row: { id: string } },
      ...rest: unknown[]
    ) => Promise<unknown>;
  };
  const origPlace = ex.placePerpCloseOrder;
  const origClose = ex.placeClose;
  const origExecute = executor.executeClose.bind(executor);
  const HOLD_MS = 3_500;
  let injected = false;
  /**
   * Each round of tier 0: the generation handed to the executor + the
   * executor's verdict
   */
  const tp0Calls: { attempt: number; result: string }[] = [];

  ex.placePerpCloseOrder = function (client, args, ...rest) {
    if (injected || args.row.id !== tp0?.id) {
      return origPlace.call(this, client, args, ...rest);
    }
    injected = true;
    const faulty = new Proxy(client, {
      get(target, key, recv) {
        if (key !== 'placeOrder') return Reflect.get(target, key, recv);
        return async (req: Parameters<typeof client.placeOrder>[0]) => {
          if (variant === 'ackLost') await target.placeOrder(req);
          throw new Error(`smoke ${tag} injected network failure`);
        };
      },
    });
    return origPlace.call(this, faulty, args, ...rest);
  };
  ex.placeClose = async function (args, ...rest) {
    // The last tier lingers under the lock: tier 0's first backoff retry
    // lands right on close_locked
    if (args.row.id === tp1?.id) await sleep(HOLD_MS);
    return origClose.call(this, args, ...rest);
  };
  executor.executeClose = async (args) => {
    const out = await origExecute(args);
    if (args.row.id === tp0?.id) {
      tp0Calls.push({
        attempt: args.attempt,
        result: out.ok
          ? out.placed
            ? 'placed'
            : out.reason
          : out.error.replace(/:.*/, ''),
      });
    }
    return out;
  };
  try {
    if (!tp0 || !tp1) {
      check(`${tag} 两档止盈腿齐备`, false, `legs=${legs.length}`);
      return;
    }
    for (const l of legs) {
      const t = await trackLeg(l.id);
      await m.checkActivation(t, account as AccountRow);
    }
    const effTrigger = (l?: typeof conditionalOrders.$inferSelect): number =>
      Number(legShownLine(l));
    const t0 = await trackLeg(tp0.id);
    const t1 = await trackLeg(tp1.id);
    const trig1 = effTrigger(await legRow(tp1.id));

    // —— Tier 0 triggers: injected network failure → ack_unknown, pending
    // child order left locally ——
    await feed(t0, effTrigger(await legRow(tp0.id)) + meta.tickSize);
    const gen0 = (await childOrders(tp0.id))[0];
    check(
      `${tag} 前提：第 0 档 ack_unknown，本地留 pending 子单`,
      tp0Calls[0]?.result === 'ack_unknown' &&
        gen0?.status === 'pending' &&
        gen0.rejectReason === 'ack_unknown',
      `${JSON.stringify(tp0Calls)} child=${gen0?.clientOrderId}/${gen0?.status}/${gen0?.rejectReason}`,
    );
    if (!gen0) return;

    // —— Last tier triggers immediately, holding the lock for HOLD_MS: tier
    // 0's backoff retry lands within the lock ——
    stubPrice = trig1 + meta.tickSize;
    m.evaluate(t1, account as AccountRow);

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      await sleep(500);
      await Promise.allSettled([...m.inflight]);
      const r0 = await legRow(tp0.id);
      const r1 = await legRow(tp1.id);
      if (r0?.status !== 'triggered' && r1?.status !== 'triggered') break;
    }
    const lockedAt = tp0Calls.findIndex((c) => c.result === 'close_locked');
    check(
      `${tag} 前提：第 0 档重试撞上末档持有的 close_locked`,
      lockedAt > 0,
      JSON.stringify(tp0Calls),
    );
    if (lockedAt <= 0) return;
    check(
      `${tag} close_locked 之后仍按原世代（gen=0）重试`,
      tp0Calls[lockedAt + 1]?.attempt === 0,
      JSON.stringify(tp0Calls),
    );

    const done = await legRow(tp0.id);
    const kids = await childOrders(tp0.id);
    const gen0After = kids.find((k) => k.id === gen0.id);
    if (variant === 'lost') {
      // The exchange has no such order: closed out as canceled by **the leg's
      // own** reconciliation (no sync has run before this phase ends)
      check(
        '2I gen=0 子单被本腿按原 clientOrderId 对账收成 canceled',
        gen0After?.status === 'canceled',
        `${gen0After?.clientOrderId}/${gen0After?.status}/${gen0After?.rejectReason}`,
      );
      const gen1 = kids.find((k) => k.id !== gen0.id);
      check(
        '2I 对账确认没发出去之后才换一代，第 0 档 done',
        done?.status === 'done' &&
          (done.state as { attempts?: number } | null)?.attempts === 1 &&
          kids.length === 2 &&
          gen1?.clientOrderId === `${done.clientOrderId}r1` &&
          Number(gen1?.filledQuantity) > 0,
        `status=${done?.status}/${done?.error ?? ''} gen=${(done?.state as { attempts?: number } | null)?.attempts} kids=${kids.map((k) => `${k.clientOrderId}:${k.status}:${k.filledQuantity}`).join(',')}`,
      );
    } else {
      check(
        '2J 同世代对账认回那笔真实成交，第 0 档 done 且只有一张子单',
        done?.status === 'done' &&
          done.triggeredOrderId === gen0.id &&
          kids.length === 1 &&
          Number(gen0After?.filledQuantity) > 0,
        `status=${done?.status}/${done?.error ?? ''} kids=${kids.map((k) => `${k.clientOrderId}:${k.status}:${k.filledQuantity}`).join(',')}`,
      );
    }
    const r1 = await legRow(tp1.id);
    check(
      `${tag} 末档 done`,
      r1?.status === 'done',
      `${r1?.status}/${r1?.error ?? ''}`,
    );
    // Two tiers of 30% each: remaining = open × 40%. The old basis's 2J
    // over-closes here
    const pos = await livePosition();
    check(
      `${tag} 剩余仓位 = 开仓 × 40%（没有超平，也没有漏平）`,
      pos !== undefined && near(pos.qty, qty * 0.4, meta.lotSize / 2),
      `仓位 ${pos?.qty ?? 0}，开 ${qty}，应剩 ${qty * 0.4}`,
    );
  } finally {
    ex.placePerpCloseOrder = origPlace;
    ex.placeClose = origClose;
    executor.executeClose = origExecute;
    for (const id of legIds) await cancelConditionalOrder(userId, id);
    const left = await livePosition();
    if (left) {
      await closePerpPosition(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        positionSide: left.side as 'long' | 'short',
        execution: 'market',
      });
    }
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
    check(`${tag} 仓位已清空`, !(await livePosition()), '');
    // Child orders this phase created must not stay in flight (under the old
    // basis the gen=0 row relies on this sync to be closed out)
    const stuck = (
      await db.query.orders.findMany({
        where: inArray(orders.conditionalOrderId, legIds),
      })
    ).filter((o) => ['pending', 'open', 'partiallyFilled'].includes(o.status));
    check(
      `${tag} 本阶段子单无在途残留`,
      stuck.length === 0,
      stuck.map((o) => `${o.clientOrderId}:${o.status}`).join(','),
    );
  }
}

/**
 * Phases 2K / 2L: same-generation retry after the **last tier's** result is
 * unknown (#544).
 *
 * Regression shape (introduced by #518): last tier target = base × Σ ratio −
 * closed by each tier − sibling tiers' in-flight unfilled, and "sibling
 * in-flight" didn't exclude the leg itself. After the last tier's order goes
 * ack_unknown leaving a `pending / filled=0` child order row, the
 * same-generation retry deducts it as sibling in-flight → target outside the
 * lock 30% − 30% = 0 → `already_done` → the leg is closed out as done, and
 * the reconciliation under the lock by the original clientOrderId is never
 * reached. 2I / 2J inject at tier 0 (taking the non-last per-tier
 * algorithm), so they can't test this.
 *
 * Method: tier 0 triggers normally and really fills 30%; the last tier's
 * **first** order gets an injected network failure (the real
 * placePerpCloseOrder still persists the pending row and takes the real
 * catch branch), then it's left to monitor's own backoff retry. Two variants
 * as in 2I / 2J:
 * - 2K "never sent": after the fix the retry → reconcile under the lock →
 *   the exchange has no such order → local row closed out as canceled → new
 *   generation re-places 30% → done, 40% left. Old basis: the retry returns
 *   already_done, the leg is done, the gen=0 row stays pending, 70% of the
 *   position left — **the last tier is lost for good**.
 * - 2L "sent, ack lost": after the fix same-generation reconciliation claims
 *   this fill → done, only one child order. Old basis: likewise
 *   already_done, the position happens to be right (the order really
 *   filled), but nobody reconciles that child order row.
 */
async function phase2K(variant: 'lost' | 'ackLost'): Promise<void> {
  const tag = variant === 'lost' ? '2K' : '2L';
  console.log(
    `\n--- 阶段 ${tag}：末档 ack_unknown（${variant === 'lost' ? '没发出去' : '已成交、回执丢了'}）→ 同世代重试走对账、不被收成 done（#544） ---`,
  );
  const lots =
    Math.ceil(Math.max(10, Math.ceil(20 / (mark * meta.lotSize))) / 10) * 10;
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const src = await openPosition(qty, stagedPartialTpl.id);
  if (!src) return;
  const legs = await legsOfOrder(src.id);
  for (const l of legs) createdConditionals.add(l.id);
  const legIds = legs.map((l) => l.id);
  const tps = legs
    .filter((l) => l.kind === 'tp')
    .sort(
      (a, b) => Number(legSpec(a).stageIndex) - Number(legSpec(b).stageIndex),
    );
  const [tp0, tp1] = tps;

  type PlaceArgs = [
    ReturnType<typeof privateClientFor>,
    { row: { id: string }; attempt: number },
    ...unknown[],
  ];
  const ex = executor as unknown as {
    placePerpCloseOrder: (...a: PlaceArgs) => Promise<unknown>;
  };
  const origPlace = ex.placePerpCloseOrder;
  const origExecute = executor.executeClose.bind(executor);
  let injected = false;
  /**
   * Each round of the last tier: the generation handed to the executor + the
   * executor's verdict
   */
  const tp1Calls: { attempt: number; result: string }[] = [];

  ex.placePerpCloseOrder = function (client, args, ...rest) {
    if (injected || args.row.id !== tp1?.id) {
      return origPlace.call(this, client, args, ...rest);
    }
    injected = true;
    const faulty = new Proxy(client, {
      get(target, key, recv) {
        if (key !== 'placeOrder') return Reflect.get(target, key, recv);
        return async (req: Parameters<typeof client.placeOrder>[0]) => {
          if (variant === 'ackLost') await target.placeOrder(req);
          throw new Error(`smoke ${tag} injected network failure`);
        };
      },
    });
    return origPlace.call(this, faulty, args, ...rest);
  };
  executor.executeClose = async (args) => {
    const out = await origExecute(args);
    if (args.row.id === tp1?.id) {
      tp1Calls.push({
        attempt: args.attempt,
        result: out.ok
          ? out.placed
            ? 'placed'
            : out.reason
          : out.error.replace(/:.*/, ''),
      });
    }
    return out;
  };
  try {
    if (!tp0 || !tp1 || tps.length !== 2) {
      check(`${tag} 两档止盈腿齐备`, false, `tp=${tps.length}`);
      return;
    }
    for (const l of legs) {
      const t = await trackLeg(l.id);
      await m.checkActivation(t, account as AccountRow);
    }
    const effTrigger = (l?: typeof conditionalOrders.$inferSelect): number =>
      Number(legShownLine(l));

    // —— Tier 0 triggers normally and really fills 30% ——
    await feed(
      await trackLeg(tp0.id),
      effTrigger(await legRow(tp0.id)) + meta.tickSize,
    );
    const r0 = await legRow(tp0.id);
    const c0 = await childOrders(tp0.id);
    const closed0 = c0.reduce((n, k) => n + Number(k.filledQuantity), 0);
    check(
      `${tag} 前提：第 0 档 done 且真成交 30%`,
      r0?.status === 'done' && near(closed0, qty * 0.3, meta.lotSize / 2),
      `status=${r0?.status}/${r0?.error ?? ''} 成交 ${closed0}，应为 ${qty * 0.3}`,
    );
    if (r0?.status !== 'done') return;

    // —— Last tier triggers: injected network failure → ack_unknown, pending
    // child order left locally ——
    await feed(
      await trackLeg(tp1.id),
      effTrigger(await legRow(tp1.id)) + meta.tickSize,
    );
    const gen0 = (await childOrders(tp1.id))[0];
    check(
      `${tag} 前提：末档 ack_unknown，本地留 pending 子单`,
      tp1Calls[0]?.result === 'ack_unknown' &&
        gen0?.status === 'pending' &&
        gen0.rejectReason === 'ack_unknown',
      `${JSON.stringify(tp1Calls)} child=${gen0?.clientOrderId}/${gen0?.status}/${gen0?.rejectReason}`,
    );
    if (!gen0 || tp1Calls[0]?.result !== 'ack_unknown') return;

    // —— Hand over to monitor's own backoff retry (keepGeneration), wait for
    // the last tier to settle ——
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      await sleep(500);
      await Promise.allSettled([...m.inflight]);
      if ((await legRow(tp1.id))?.status !== 'triggered') break;
    }
    // Reconciliation itself hitting an exchange timeout (common on OKX demo:
    // 50004) returns another ack_unknown and goes again at the same generation
    // — take the first retry "with a verdict"; every round before it must
    // still be gen=0
    const retries = tp1Calls.slice(1);
    const settledAt = retries.findIndex((c) => c.result !== 'ack_unknown');
    const retry = settledAt >= 0 ? retries[settledAt] : undefined;
    check(
      `${tag} 同世代重试没有在锁外被收成 already_done（修复前的形状）`,
      retry !== undefined &&
        retries.slice(0, settledAt + 1).every((c) => c.attempt === 0) &&
        retry.result !== 'already_done',
      JSON.stringify(tp1Calls),
    );

    const done = await legRow(tp1.id);
    const kids = await childOrders(tp1.id);
    const gen0After = kids.find((k) => k.id === gen0.id);
    const kidsLine = kids
      .map((k) => `${k.clientOrderId}:${k.status}:${k.filledQuantity}`)
      .join(',');
    if (variant === 'lost') {
      check(
        '2K 重试按原 clientOrderId 对账，查无此单 → attempt_id_burnt',
        retry?.result === 'attempt_id_burnt' &&
          gen0After?.status === 'canceled',
        `${JSON.stringify(tp1Calls)} gen0=${gen0After?.status}/${gen0After?.rejectReason}`,
      );
      const gen1 = kids.find((k) => k.id !== gen0.id);
      check(
        '2K 换一代按真实余量重下，末档 done',
        done?.status === 'done' &&
          (done.state as { attempts?: number } | null)?.attempts === 1 &&
          kids.length === 2 &&
          gen1?.clientOrderId === `${done.clientOrderId}r1` &&
          near(Number(gen1?.filledQuantity), qty * 0.3, meta.lotSize / 2),
        `status=${done?.status}/${done?.error ?? ''} gen=${(done?.state as { attempts?: number } | null)?.attempts} kids=${kidsLine}`,
      );
    } else {
      check(
        '2L 同世代对账认回那笔真实成交，末档 done 且只有一张子单',
        retry?.result === 'placed' &&
          done?.status === 'done' &&
          done.triggeredOrderId === gen0.id &&
          kids.length === 1 &&
          near(Number(gen0After?.filledQuantity), qty * 0.3, meta.lotSize / 2),
        `${JSON.stringify(tp1Calls)} status=${done?.status}/${done?.error ?? ''} kids=${kidsLine}`,
      );
    }
    // Two tiers of 30% each: remaining = open × 40%. The old basis's 2K is
    // left with 70% here (the last tier is lost)
    const pos = await livePosition();
    check(
      `${tag} 剩余仓位 = 开仓 × 40%（末档没有丢，也没有超平）`,
      pos !== undefined && near(pos.qty, qty * 0.4, meta.lotSize / 2),
      `仓位 ${pos?.qty ?? 0}，开 ${qty}，应剩 ${qty * 0.4}`,
    );
    // Child orders this phase created must not stay in flight **even before
    // sync**: under the old basis the gen=0 row can only wait for api sync
    const stuckBeforeSync = kids.filter((o) =>
      ['pending', 'open', 'partiallyFilled'].includes(o.status),
    );
    check(
      `${tag} 末档子单由本腿对账收口，不靠同步兜底`,
      stuckBeforeSync.length === 0,
      stuckBeforeSync.map((o) => `${o.clientOrderId}:${o.status}`).join(','),
    );
  } finally {
    ex.placePerpCloseOrder = origPlace;
    executor.executeClose = origExecute;
    for (const id of legIds) await cancelConditionalOrder(userId, id);
    const left = await livePosition();
    if (left) {
      await closePerpPosition(userId, {
        exchange: EXCHANGE,
        symbol: SYMBOL,
        positionSide: left.side as 'long' | 'short',
        execution: 'market',
      });
    }
    await syncPerpActivity(userId, EXCHANGE, {
      force: true,
      accountId: account?.id,
    });
    check(`${tag} 仓位已清空`, !(await livePosition()), '');
    const stuck = (
      await db.query.orders.findMany({
        where: inArray(orders.conditionalOrderId, legIds),
      })
    ).filter((o) => ['pending', 'open', 'partiallyFilled'].includes(o.status));
    check(
      `${tag} 本阶段子单无在途残留`,
      stuck.length === 0,
      stuck.map((o) => `${o.clientOrderId}:${o.status}`).join(','),
    );
  }
}

/**
 * Phase 2E: the real-fill path of **staged + trailing finisher** (the four
 * engine criteria in §4 of the internal plan "Perp Tpsl Fixed + Trailing
 * Tail Plan", run here rather than reviewed):
 *   fixed tier fills (closes 50%) → breakeven ratchet raises the SL → the SL
 *   is **not** cancelled by staged reaping (the finisher leg is still in
 *   flight) → finisher leg activates → extreme tracking → callback triggers
 *   and closes the remaining 50% → the whole group's TP is fully consumed →
 *   SL reaped (oco_sibling_done) → position at zero.
 * engine has zero changes for this shape, so every step goes through
 * existing code paths.
 */
async function phase2E(): Promise<void> {
  console.log(
    '\n--- 阶段 2E：分批 + 移动收尾（固定档成交 → 保本 → 收尾激活/回撤 → 止损被收割） ---',
  );
  // Two tiers of 50% each: from 4 lots, exactly 2 lots per tier (rounding a
  // half tier won't wipe either tier to 0)
  const lots = Math.max(4, Math.ceil(20 / (mark * meta.lotSize)));
  const qty = Number((lots * meta.lotSize).toFixed(8));
  const src = await openPosition(qty, tailTpl.id);
  if (!src) return;
  const raw = src.raw as { tpslCarrier?: string; tpslAnchorPrice?: string };
  check(
    '2E 冻结载体 platform',
    raw.tpslCarrier === 'platform',
    String(raw.tpslCarrier),
  );

  const legs = await legsOfOrder(src.id);
  for (const l of legs) createdConditionals.add(l.id);
  const tps = legs
    .filter((l) => l.kind === 'tp')
    .sort(
      (a, b) => Number(legSpec(a).stageIndex) - Number(legSpec(b).stageIndex),
    );
  const slLeg = legs.find((l) => l.kind === 'sl');
  const fixedLeg = tps[0];
  const tailLeg = tps[1];
  if (!fixedLeg || !tailLeg || !slLeg) {
    check('2E 三条腿齐备（固定 + 收尾 + 止损）', false, `legs=${legs.length}`);
    return;
  }
  check(
    '2E 收尾腿：trailing + ratio 50 + stageIndex 1；固定档 ratio 50 + stageIndex 0',
    legSpec(tailLeg).trailing !== undefined &&
      legSpec(tailLeg).ratioPct === '50' &&
      legSpec(tailLeg).stageIndex === 1 &&
      legSpec(fixedLeg).trailing === undefined &&
      legSpec(fixedLeg).ratioPct === '50' &&
      legSpec(fixedLeg).stageIndex === 0,
    `${JSON.stringify(legSpec(tailLeg).trailing)} ratio=${legSpec(tailLeg).ratioPct}/${legSpec(fixedLeg).ratioPct}`,
  );

  // —— Activation (source fills → three legs active, re-anchored on the avg
  // fill price) ——
  for (const l of legs) {
    const t = await trackLeg(l.id);
    await m.checkActivation(t, account as AccountRow);
  }
  const activated = await legsOfOrder(src.id);
  const srcAfter = await db.query.orders.findFirst({
    where: eq(orders.id, src.id),
  });
  const filled = Number(srcAfter?.filledQuantity ?? 0);
  const avg = Number(srcAfter?.avgFillPrice ?? 0);
  check(
    '2E 三腿 pending → active',
    activated.every((l) => l.status === 'active') && filled > 0 && avg > 0,
    activated.map((l) => `${l.kind}:${l.status}`).join(',') +
      ` filled=${filled} avg=${avg}`,
  );
  const effTrigger = (l: typeof conditionalOrders.$inferSelect): number =>
    Number(legShownLine(l));
  const fixedAct = activated.find((l) => l.id === fixedLeg.id);
  const tailAct = activated.find((l) => l.id === tailLeg.id);
  const slAct = activated.find((l) => l.id === slLeg.id);
  const tailActivation = Number(legSpec(tailAct).trailing?.activationPrice);
  check(
    '2E 收尾腿激活价随成交均价重锚（≈ 均价 ×1.01）',
    near(tailActivation, avg * 1.01, Math.max(meta.tickSize * 2, avg * 1e-4)),
    `activation=${tailActivation} vs ${(avg * 1.01).toFixed(1)}`,
  );

  // —— Fixed tier triggers: market reduceOnly closes 50% ——
  const fixedT = await trackLeg(fixedLeg.id);
  await feed(fixedT, (fixedAct ? effTrigger(fixedAct) : 0) + meta.tickSize);
  const fixedRow = await legRow(fixedLeg.id);
  check(
    '2E 固定档执行完成',
    fixedRow?.status === 'done',
    `${fixedRow?.status}/${fixedRow?.error ?? ''}`,
  );
  const c0 = (await childOrders(fixedLeg.id))[0];
  check(
    '2E 固定档子单 = 成交量 × 50%，市价 IOC reduceOnly 平多',
    near(Number(c0?.quantity), filled * 0.5, meta.lotSize / 2) &&
      c0?.type === 'market' &&
      c0?.timeInForce === 'ioc' &&
      c0?.reduceOnly === true &&
      c0?.side === 'sell',
    `${c0?.quantity} vs ${filled * 0.5} ${c0?.type}/${c0?.timeInForce}/${c0?.side}`,
  );
  const posAfterFixed = await livePosition();
  check(
    '2E 仓位剩 50%',
    posAfterFixed !== undefined &&
      near(posAfterFixed.qty, filled * 0.5, meta.lotSize / 2),
    `${posAfterFixed?.qty ?? 0} vs ${filled * 0.5}`,
  );

  // —— Staged reaping must not come early: the finisher leg is still in
  // flight, the SL must still be alive ——
  await sleep(1500);
  const slMid = await legRow(slLeg.id);
  const tailMid = await legRow(tailLeg.id);
  check(
    '2E 固定档落定后止损未被收割（收尾腿仍 active）',
    slMid?.status === 'active' && tailMid?.status === 'active',
    `sl=${slMid?.status} tail=${tailMid?.status}`,
  );

  // —— Breakeven ratchet (first TP batch fills → SL line raised to avg price
  // ×(1 + round-trip fees); since #697 by actual fee rate; criterion same as
  // 2A: lands in (avg price, avg price ×1.0012]) ——
  await m.applyBreakeven(src.id, fixedLeg.id);
  const slAfterBe = await legRow(slLeg.id);
  const beState = (slAfterBe?.state ?? {}) as {
    breakevenApplied?: boolean;
    effectiveTriggerPrice?: string;
  };
  // #1487: same line as before, through the shared reader
  const be2E = Number(legShownLine(slAfterBe));
  check(
    '2E 保本棘轮生效于止损腿',
    beState.breakevenApplied === true &&
      be2E > avg &&
      be2E <= avg * 1.0012 + meta.tickSize,
    `effective=${be2E} ∈ (${avg}, ${(avg * 1.0012).toFixed(1)}]（原 ${slAct ? effTrigger(slAct) : '?'}）`,
  );
  const tailAfterBe = await legRow(tailLeg.id);
  check(
    '2E 保本不碰收尾腿（tp 腿无 breakevenApplied / 保本地板）',
    (tailAfterBe?.state as { breakevenApplied?: boolean } | null)
      ?.breakevenApplied !== true &&
      legFloor(tailAfterBe) === undefined &&
      (tailAfterBe?.state as { effectiveTriggerPrice?: string } | null)
        ?.effectiveTriggerPrice === undefined,
    JSON.stringify(tailAfterBe?.state ?? {}),
  );

  // —— Finisher leg: activate → extreme tracking → insufficient callback
  // doesn't trigger → callback crossing triggers ——
  const tailT = await trackLeg(tailLeg.id);
  await feed(tailT, tailActivation);
  const stAct = (tailT.state ?? {}) as {
    trailingActivated?: boolean;
    trailingExtreme?: string;
  };
  check(
    '2E 收尾腿激活',
    stAct.trailingActivated === true,
    `extreme=${stAct.trailingExtreme}`,
  );
  const peak = tailActivation * 1.02;
  await feed(tailT, peak);
  const memExtreme = Number(
    (tailT.state as { trailingExtreme?: string }).trailingExtreme,
  );
  check('2E 极值随价上行', near(memExtreme, peak, 1), `extreme=${memExtreme}`);
  await feed(tailT, peak * 0.996);
  const notYet = await legRow(tailLeg.id);
  check(
    '2E 回撤 0.4% < 0.5% 不触发',
    notYet?.status === 'active',
    String(notYet?.status),
  );
  await feed(tailT, peak * 0.994);
  const fired = await legRow(tailLeg.id);
  check(
    '2E 回撤越线触发并执行完成（一次性，不再监控）',
    fired?.status === 'done',
    `${fired?.status}/${fired?.error ?? ''}`,
  );
  const c1 = (await childOrders(tailLeg.id))[0];
  check(
    '2E 收尾子单 = 剩余 50%，市价 IOC reduceOnly 平多',
    near(Number(c1?.quantity), filled * 0.5, meta.lotSize / 2) &&
      c1?.type === 'market' &&
      c1?.timeInForce === 'ioc' &&
      c1?.reduceOnly === true &&
      c1?.side === 'sell',
    `${c1?.quantity} vs ${filled * 0.5} ${c1?.type}/${c1?.timeInForce}/${c1?.side}`,
  );

  // —— Whole group's TP fully consumed → staged reaping: SL cancelled ——
  await sleep(2000);
  const slEnd = await legRow(slLeg.id);
  check(
    '2E 止损被分批收割（oco_sibling_done）',
    slEnd?.status === 'canceled' && slEnd?.error === 'oco_sibling_done',
    `${slEnd?.status}/${slEnd?.error}`,
  );
  const flat = await livePosition();
  check(
    '2E 仓位已清空',
    flat === undefined,
    flat ? `${flat.side} ${flat.qty}` : '',
  );
}

/**
 * Startup gate: refuse to run if the contract already has a position (the
 * scope narrowing rule). The fallback close in cleanup closes this contract's
 * **whole position** — only by starting from zero can we guarantee that
 * everything closed is what the script itself opened; when the account
 * already has a BTC position (e.g. the same demo account is being tested by
 * hand), running on would market-close the user's existing position too at
 * cleanup. Same lesson as "wrongly cancelled the user's SOL order placed in
 * the OKX app".
 */
{
  const preexisting = await livePosition();
  if (preexisting) {
    console.error(
      `启动检查失败：${SYMBOL} 已有持仓 ${preexisting.side} ${preexisting.qty}。` +
        '本脚本收尾会平掉该合约整仓，拒绝在有存量仓位的账户上运行——' +
        '请先手工处理该仓位，或换一个干净的模拟盘账户（--account 指认）。',
    );
    process.exit(1);
  }
}

try {
  if (ONLY) {
    const only = {
      '2E': phase2E,
      '2F': phase2F,
      '2G': phase2G,
      '2H': phase2H,
      '2I': () => phase2I('lost'),
      '2J': () => phase2I('ackLost'),
      '2K': () => phase2K('lost'),
      '2L': () => phase2K('ackLost'),
      '2M': phase2M,
    }[ONLY];
    if (!only)
      throw new Error(
        `--only 只认 2E / 2F / 2G / 2H / 2I / 2J / 2K / 2L / 2M，收到 ${ONLY}`,
      );
    if (!FILL) throw new Error(`--only=${ONLY} 是执行链路，须带 --fill`);
    await only();
  } else {
    await phase1();
    if (FILL) {
      await phase2A();
      await phase2B();
      await phase2C();
      await phase2E();
      await phase2F();
      await phase2G();
      await phase2H();
      await phase2I('lost');
      await phase2I('ackLost');
      await phase2K('lost');
      await phase2K('ackLost');
      await phase2M();
    } else {
      console.log('\n（未带 --fill：执行链路一段跳过）');
    }
  }
} finally {
  await cleanup();
}

console.log(`\n=== ${pass} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
