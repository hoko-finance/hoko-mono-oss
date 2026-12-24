import { schema } from '@hoko/db';
import type { PrivateTradingClient } from '@hoko/exchange-adapters';
import type { ExchangeId, Order } from '@hoko/schemas';
import { decimalString } from '@hoko/schemas';
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from 'drizzle-orm';
import { db } from './db';
import { withLock } from './lock';
import { notifyPlanOrderTtlExpired } from './notify-events';
import { runPool } from './option-activity';
import { resolveOptionAccount, withTimeout } from './option-order';
import {
  cancelPerpOrder,
  isPerpTradeExchange,
  type PerpTradeExchange,
} from './perp-order';
import {
  cancelPerpPlanOrder,
  type PerpPlanIntent,
  perpRef,
  privateClient,
  sameDecimal,
  settlePlanTtl,
} from './perp-plan';
import { inAccountContext } from './user-identity';

const { exchangeAccounts, orders, perpPlanOrderRequests } = schema;

/**
 * TTL of plan orders ("计划订单有效期", trade settings › presets): what is still
 * unfilled when it runs out is canceled.
 *
 * Neither exchange takes an expiry on plan orders, so it's a timer here. In
 * the api and not in engine's TTL scan (order-ttl-sweeper.ts), because that
 * one works on rows of `orders` and a plan order has none; canceling one means
 * dropping the snapshot row, dissolving its OCO group and canceling its
 * platform legs, all of which live in the api (cancelPlanOrderWithClient).
 *
 * ## Two things can be resting
 * - untriggered: the plan order itself;
 * - triggered with limit execution (a stop limit): the limit order the
 *   exchange placed. The user's promise is "unfilled after N minutes is
 *   canceled", so that child goes too. It usually has no local row while it
 *   rests (claiming reads order history, i.e. terminal orders), hence
 *   `locateChild`.
 *
 * A market-execution plan order that has triggered has nothing left to cancel.
 */

const SCAN_INTERVAL_MS = 5_000;
const SCAN_LIMIT = 200;
const SCAN_CONCURRENCY = 4;
const READ_TIMEOUT_MS = 8_000;
/** Between two attempts at a row whose cancel / lookup failed */
const RETRY_MS = 30_000;
/**
 * How long "gone, but where did its child go" is retried before giving up:
 * covers the exchange's own delay between triggering and listing the child
 */
const UNKNOWN_GIVE_UP_MS = 10 * 60_000;

const LOCK_KEY = 'lock:perp-plan-ttl:scheduler';
const LOCK_TTL_MS = 120_000;

const RESTING: readonly string[] = ['pending', 'open', 'partiallyFilled'];

export interface ExpiredPlan {
  id: string;
  userId: string;
  exchangeAccountId: string;
  exchange: ExchangeId;
  simulated: boolean;
  symbol: string;
  planOrderId: string;
  status: string;
  ttlMinutes: number;
  createdAt: Date;
  intent: PerpPlanIntent | null;
}

export type PlanChild =
  | { state: 'resting'; orderId: string }
  /** Filled or canceled already: nothing to cancel */
  | { state: 'done' }
  /** Can't tell (read failed, not listed yet, more than one match) */
  | { state: 'unknown' };

type CancelResult = { ok: true } | { ok: false; error: string };

/** The exchange-facing steps, injected so the flow is testable on its own */
export interface PlanTtlOps {
  cancelPlan(plan: ExpiredPlan): Promise<CancelResult>;
  locateChild(plan: ExpiredPlan): Promise<PlanChild>;
  cancelChild(
    plan: ExpiredPlan,
    orderId: string,
  ): Promise<CancelResult & { filled?: string }>;
  settle(plan: ExpiredPlan): Promise<void>;
  notify(plan: ExpiredPlan, filled?: string): Promise<void>;
}

/**
 * One expired plan order.
 *
 * - `canceled` we canceled something: the user is notified;
 * - `done`     it had filled or been canceled by then: silent;
 * - `failed`   the exchange didn't take the cancel: try again;
 * - `unknown`  triggered, but its limit child can't be identified: try again,
 *              and the caller gives up after a while.
 */
export async function expirePlanOrder(
  plan: ExpiredPlan,
  ops: PlanTtlOps,
): Promise<'canceled' | 'done' | 'failed' | 'unknown'> {
  if (plan.status !== 'triggered') {
    const r = await ops.cancelPlan(plan);
    if (r.ok) {
      await ops.settle(plan);
      await ops.notify(plan);
      return 'canceled';
    }
    // `order_gone` = triggered or canceled elsewhere; only the child lookup
    // below can tell. Everything else means it may still be resting
    if (r.error !== 'order_gone') return 'failed';
  }
  if (plan.intent?.execution !== 'limit') {
    await ops.settle(plan);
    return 'done';
  }
  const child = await ops.locateChild(plan);
  if (child.state === 'unknown') return 'unknown';
  if (child.state === 'done') {
    await ops.settle(plan);
    return 'done';
  }
  const r = await ops.cancelChild(plan, child.orderId);
  if (!r.ok && r.error !== 'order_gone') return 'failed';
  await ops.settle(plan);
  // Gone between the lookup and the cancel: filled, most likely — "canceled
  // unfilled" would be wrong
  if (!r.ok) return 'done';
  await ops.notify(plan, r.filled);
  return 'canceled';
}

/**
 * Which resting order is this plan's child, on an exchange that doesn't link
 * the two (Bitget: no algo id on the child, no child id on the plan).
 *
 * Same discipline as claiming's intent key (claim-orders.ts): everything we
 * know about the child has to match, and the count has to work out. `siblings`
 * = our own unsettled plan orders with this very intent, this one included —
 * more matches than that means some are the user's own orders placed in the
 * exchange app, and canceling one of those is worse than leaving ours resting.
 *
 * `finished` (from order history) are children already filled / canceled; when
 * they account for every sibling, a lookalike still resting isn't ours.
 */
export function pickIntentChild(args: {
  open: readonly Order[];
  finished: readonly Order[];
  siblings: number;
}): PlanChild {
  const { open, finished, siblings } = args;
  if (finished.length >= siblings) return { state: 'done' };
  if (open.length === 0) return { state: 'unknown' };
  if (open.length + finished.length > siblings) return { state: 'unknown' };
  const oldest = open.reduce((a, b) => (b.createdTs < a.createdTs ? b : a));
  return { state: 'resting', orderId: oldest.orderId };
}

/** Could `o` be the limit order this plan left behind when it triggered */
export function matchesPlanChild(plan: ExpiredPlan, o: Order): boolean {
  const i = plan.intent;
  return (
    i !== null &&
    o.type === 'limit' &&
    !o.reduceOnly &&
    o.ref.symbol === plan.symbol &&
    o.side === i.side &&
    sameDecimal(o.price, i.price) &&
    sameDecimal(o.quantity, i.quantity) &&
    o.createdTs >= plan.createdAt.getTime()
  );
}

async function clientFor(
  plan: ExpiredPlan,
): Promise<PrivateTradingClient | undefined> {
  if (!isPerpTradeExchange(plan.exchange)) return undefined;
  const resolved = await resolveOptionAccount(
    plan.userId,
    plan.exchange,
    plan.exchangeAccountId,
  );
  if ('ok' in resolved) return undefined;
  return privateClient(plan.exchange, resolved.credentials);
}

async function locateChild(plan: ExpiredPlan): Promise<PlanChild> {
  // Claimed already: the local row says which order it is
  const local = await db.query.orders.findFirst({
    where: eq(orders.planRequestId, plan.id),
    columns: { exchangeOrderId: true, status: true },
  });
  if (local) {
    return local.exchangeOrderId && RESTING.includes(local.status)
      ? { state: 'resting', orderId: local.exchangeOrderId }
      : { state: 'done' };
  }
  const client = await clientFor(plan);
  if (!client) return { state: 'unknown' };
  try {
    const ref = perpRef(plan.exchange as PerpTradeExchange, plan.symbol);
    if (client.getConditionalOrderChildren) {
      const found = await withTimeout(
        client.getConditionalOrderChildren(ref, plan.planOrderId),
        READ_TIMEOUT_MS,
      );
      const orderId = found.childOrderIds[0];
      if (!orderId) {
        return { state: found.state === 'canceled' ? 'done' : 'unknown' };
      }
      const child = await withTimeout(
        client.getOrder(ref, { orderId }),
        READ_TIMEOUT_MS,
      );
      return RESTING.includes(child.status)
        ? { state: 'resting', orderId }
        : { state: 'done' };
    }
    const state = await withTimeout(
      client.getConditionalOrderState?.(ref, plan.planOrderId) ??
        Promise.resolve('unknown' as const),
      READ_TIMEOUT_MS,
    );
    if (state === 'canceled') return { state: 'done' };
    // Only a confirmed trigger may go looking for a lookalike to cancel
    if (state !== 'triggered' || !client.getOrderHistory) {
      return { state: 'unknown' };
    }
    return await locateByIntent(plan, client);
  } catch (e) {
    console.warn(
      `[perp-plan-ttl] child lookup failed planRequest=${plan.id}: ${e instanceof Error ? e.message : e}`,
    );
    return { state: 'unknown' };
  } finally {
    await client.close().catch(() => {});
  }
}

async function locateByIntent(
  plan: ExpiredPlan,
  client: PrivateTradingClient,
): Promise<PlanChild> {
  const [openList, history] = await Promise.all([
    withTimeout(client.getOpenOrders('perp'), READ_TIMEOUT_MS),
    withTimeout(
      client.getOrderHistory?.({
        since: plan.createdAt.getTime(),
        type: 'perp',
      }) ?? Promise.resolve([]),
      READ_TIMEOUT_MS,
    ),
  ]);
  // The open list usually labels the child `trigger` (Bitget demo,
  // 2026-12-24); labeled anything else it's an order the user placed
  const open = openList.filter(
    (o) =>
      matchesPlanChild(plan, o) &&
      (o.kind === undefined || o.kind === 'trigger'),
  );
  const finished = history.filter(
    (o) =>
      matchesPlanChild(plan, o) &&
      o.kind === 'trigger' &&
      !RESTING.includes(o.status),
  );
  // Orders with a local row are accounted for: placed by Hoko directly, or
  // another plan's claimed child (this plan's own would have been found above)
  const ids = [...open, ...finished].map((o) => o.orderId);
  const known = new Set(
    ids.length
      ? (
          await db
            .select({ id: orders.exchangeOrderId })
            .from(orders)
            .where(
              and(
                eq(orders.exchangeAccountId, plan.exchangeAccountId),
                inArray(orders.exchangeOrderId, ids),
              ),
            )
        ).map((r) => r.id)
      : [],
  );
  const pending = await db.query.perpPlanOrderRequests.findMany({
    where: and(
      eq(perpPlanOrderRequests.exchangeAccountId, plan.exchangeAccountId),
      eq(perpPlanOrderRequests.symbol, plan.symbol),
      eq(perpPlanOrderRequests.status, 'placed'),
      isNotNull(perpPlanOrderRequests.ttlMinutes),
      isNull(perpPlanOrderRequests.ttlSettledAt),
    ),
    columns: { request: true },
  });
  const siblings = pending.filter((r) => {
    const i = r.request as PerpPlanIntent | null;
    return (
      i?.execution === 'limit' &&
      i.side === plan.intent?.side &&
      sameDecimal(i.price, plan.intent.price) &&
      sameDecimal(i.quantity, plan.intent.quantity)
    );
  }).length;
  const fresh = (list: Order[]) => list.filter((o) => !known.has(o.orderId));
  return pickIntentChild({
    open: fresh(open),
    finished: fresh(finished),
    siblings,
  });
}

const liveOps: PlanTtlOps = {
  async cancelPlan(plan) {
    return cancelPerpPlanOrder(plan.userId, {
      exchange: plan.exchange,
      accountId: plan.exchangeAccountId,
      symbol: plan.symbol,
      planOrderId: plan.planOrderId,
    });
  },
  locateChild,
  async cancelChild(plan, orderId) {
    const r = await cancelPerpOrder(plan.userId, {
      exchange: plan.exchange,
      accountId: plan.exchangeAccountId,
      symbol: plan.symbol,
      orderId,
    });
    if (!r.ok) return r;
    // Only for the notification's wording; unreadable = say nothing about it
    const client = await clientFor(plan);
    try {
      if (!client) return { ok: true };
      const ref = perpRef(plan.exchange as PerpTradeExchange, plan.symbol);
      const o = await withTimeout(
        client.getOrder(ref, { orderId }),
        READ_TIMEOUT_MS,
      );
      return { ok: true, filled: o.filledQuantity };
    } catch {
      return { ok: true };
    } finally {
      await client?.close().catch(() => {});
    }
  },
  settle: (plan) => settlePlanTtl({ id: plan.id }),
  async notify(plan, filled) {
    const done = Number(filled ?? 0);
    await notifyPlanOrderTtlExpired({
      userId: plan.userId,
      exchangeAccountId: plan.exchangeAccountId,
      exchange: plan.exchange,
      simulated: plan.simulated,
      symbol: plan.symbol,
      planRequestId: plan.id,
      ttlMinutes: plan.ttlMinutes,
      ...(done > 0
        ? {
            partial: {
              filled: decimalString(done),
              rest: decimalString(Number(plan.intent?.quantity ?? 0) - done),
            },
          }
        : {}),
    });
  },
};

/**
 * Plan orders whose TTL has run out and still need a look. Rows without an
 * exchange id (`pending` / `ack_unknown`) can't be canceled yet; sync confirms
 * them once it sees them resting, and they enter this set then.
 */
export async function expiredPlanOrders(): Promise<ExpiredPlan[]> {
  const p = perpPlanOrderRequests;
  const rows = await db
    .select({
      id: p.id,
      userId: p.userId,
      exchangeAccountId: p.exchangeAccountId,
      exchange: p.exchange,
      simulated: exchangeAccounts.simulated,
      symbol: p.symbol,
      planOrderId: p.planOrderId,
      status: p.status,
      ttlMinutes: p.ttlMinutes,
      createdAt: p.createdAt,
      request: p.request,
    })
    .from(p)
    .innerJoin(exchangeAccounts, eq(exchangeAccounts.id, p.exchangeAccountId))
    .where(
      and(
        isNotNull(p.ttlMinutes),
        isNull(p.ttlSettledAt),
        isNotNull(p.planOrderId),
        inArray(p.status, ['placed', 'triggered']),
        lte(p.createdAt, sql`now() - (${p.ttlMinutes} * interval '1 minute')`),
        eq(exchangeAccounts.status, 'active'),
      ),
    )
    .orderBy(asc(p.createdAt))
    .limit(SCAN_LIMIT);
  return rows.flatMap(({ request, planOrderId, ttlMinutes, ...r }) =>
    planOrderId && ttlMinutes
      ? [
          {
            ...r,
            planOrderId,
            ttlMinutes,
            intent: (request ?? null) as PerpPlanIntent | null,
          },
        ]
      : [],
  );
}

/** Rows whose last attempt didn't settle them, by ledger id */
const attempts = new Map<string, { firstAt: number; lastAt: number }>();

/** One scan (exported for the real-DB test) */
export async function scanExpiredPlans(
  ops: PlanTtlOps = liveOps,
): Promise<void> {
  const rows = await expiredPlanOrders();
  if (rows.length < SCAN_LIMIT) {
    const live = new Set(rows.map((r) => r.id));
    for (const id of attempts.keys()) if (!live.has(id)) attempts.delete(id);
  }
  const now = Date.now();
  const due = rows.filter((r) => {
    const a = attempts.get(r.id);
    return !a || now - a.lastAt >= RETRY_MS;
  });
  await runPool(due, SCAN_CONCURRENCY, async (plan) => {
    const result = await inAccountContext(
      { id: plan.exchangeAccountId, userId: plan.userId },
      () => expirePlanOrder(plan, ops),
    ).catch((e) => {
      console.warn(
        `[perp-plan-ttl] expire failed planRequest=${plan.id}: ${e instanceof Error ? e.message : e}`,
      );
      return 'failed' as const;
    });
    console.log(
      `[audit] plan ttl expired planRequest=${plan.id} planOrdId=${plan.planOrderId} symbol=${plan.symbol} ttl=${plan.ttlMinutes}min result=${result}`,
    );
    if (result === 'canceled' || result === 'done') {
      attempts.delete(plan.id);
      return;
    }
    const prev = attempts.get(plan.id);
    const firstAt = prev?.firstAt ?? now;
    attempts.set(plan.id, { firstAt, lastAt: now });
    if (result === 'unknown' && now - firstAt >= UNKNOWN_GIVE_UP_MS) {
      console.error(
        `[ALERT][perp-plan-ttl] plan triggered but its limit order can't be identified planRequest=${plan.id} symbol=${plan.symbol} account=${plan.exchangeAccountId} —— 有效期承诺无法兑现，触发后的限价单可能仍挂在交易所`,
      );
      await ops.settle(plan);
      attempts.delete(plan.id);
      return;
    }
    // Second failure in a row (one is a blip); once per row
    if (result === 'failed' && prev && prev.lastAt === prev.firstAt) {
      console.error(
        `[ALERT][perp-plan-ttl] ttl expired but not canceled planRequest=${plan.id} symbol=${plan.symbol} account=${plan.exchangeAccountId} —— 有效期承诺无法兑现，该单仍挂在交易所，继续重试`,
      );
    }
  });
}

let timer: ReturnType<typeof setInterval> | undefined;
let running: Promise<unknown> | undefined;

export function startPlanTtlScheduler(): void {
  timer = setInterval(() => {
    if (running) return;
    running = withLock(LOCK_KEY, LOCK_TTL_MS, () => scanExpiredPlans())
      .catch((e) => {
        console.warn(
          `[perp-plan-ttl] scan failed: ${e instanceof Error ? e.message : e}`,
        );
      })
      .finally(() => {
        running = undefined;
      });
  }, SCAN_INTERVAL_MS);
  timer.unref?.();
  console.log(
    `[perp-plan-ttl] scheduler started interval=${SCAN_INTERVAL_MS}ms`,
  );
}

/** Stop the timer and let the round in flight finish its write-backs */
export async function stopPlanTtlScheduler(deadlineMs = 5_000): Promise<void> {
  if (timer) clearInterval(timer);
  timer = undefined;
  if (!running) return;
  await Promise.race([
    running,
    new Promise((resolve) => setTimeout(resolve, deadlineMs)),
  ]);
}
