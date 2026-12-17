import { schema } from '@hoko/db';
import type {
  ExchangeId,
  PerpTpslAmendment,
  PerpTpslAmendmentsResult,
} from '@hoko/schemas';
import { and, desc, eq, gte, isNull, lt, ne, or, type SQL } from 'drizzle-orm';
import { pickAccountRow } from './account-pick';
import { db } from './db';

const { perpTpslAmendments, exchangeAccounts, orders, perpPlanOrderRequests } =
  schema;

/**
 * The **read** side of TP/SL amend audits (Issue #392; writes are in
 * perp-tpsl-amendments.ts).
 *
 * ## Why query by account row id instead of userId + exchange
 * This table is cleared per **account row** when an environment flip
 * rebinds (clearExchangeOrderData in exchange-accounts); switching accounts
 * goes through cutover and starts a new row (memory
 * rebind-clear-is-the-invariant). Querying by userId + exchange would mix
 * leftover amends of the previous account row (or coexisting inactive rows)
 * into this account's answer — during reconciliation that means answering
 * "why did my stop fill at this price" with another account's stop price.
 * So always resolve **one** account row first and query only by its id; the
 * userId condition is added too, merely as a second gate.
 *
 * ## ack_unknown is returned as is, not filtered
 * It is the over-recorded "can't rule out that it took effect", which is
 * exactly what reconciliation needs most; how to read it is the caller's job
 * (the UI always labels it "待核实" (To be verified); see the perpTpslAmendment
 * comment in schemas).
 */

type Row = typeof perpTpslAmendments.$inferSelect;

const DEFAULT_LIMIT = 50;

function toView(r: Row): PerpTpslAmendment {
  return {
    id: r.id,
    exchange: r.exchange,
    simulated: r.simulated,
    symbol: r.symbol,
    ...(r.positionSide ? { positionSide: r.positionSide } : {}),
    target: r.target,
    exchangeOrderId: r.exchangeOrderId,
    ...(r.localOrderId ? { localOrderId: r.localOrderId } : {}),
    leg: r.leg,
    before: r.before ?? null,
    after: r.after ?? null,
    outcome: r.outcome,
    createdTs: r.createdAt.getTime(),
  };
}

/**
 * The user's **currently bound** account row on this exchange (not unbound).
 * Not limited to active: accounts whose Key is invalid are exactly the ones
 * that most need to look back at "what was resting then".
 *
 * Since one exchange can bind several accounts (#829), "at most one" is no
 * longer guaranteed by a unique index: with `accountId`, fetch by it
 * (ownership still checked); without it, pass only when there is exactly one
 * row, and return `account_required` for more than one — we don't pick one
 * for the user, same basis as resolveOptionAccount.
 */
export async function boundAccountId(
  userId: string,
  exchange: ExchangeId,
  accountId: string | undefined,
): Promise<{ accountId: string } | { error: string }> {
  const rows = await db.query.exchangeAccounts.findMany({
    columns: { id: true },
    where: and(
      eq(exchangeAccounts.userId, userId),
      eq(exchangeAccounts.exchange, exchange),
      ne(exchangeAccounts.status, 'unbound'),
      ...(accountId ? [eq(exchangeAccounts.id, accountId)] : []),
    ),
    limit: 2,
  });
  const row = pickAccountRow(rows, accountId);
  if (row === 'account_required') return { error: row };
  return row ? { accountId: row.id } : { error: 'no_exchange_account' };
}

/**
 * Upper bound for "up to ms (inclusive)". `created_at` is now() in
 * **microseconds** while the input is milliseconds: a plain
 * `lte(created_at, new Date(ms))` would exclude a row at X.123456 from X.123
 * — asking /latest with a row's own createdTs wouldn't find that row, and
 * when paging back by untilTs, the other leg of a pair split by limit could
 * never be paged to (release #401 review). Hence "< the next millisecond".
 */
function atOrBefore(ms: number): SQL {
  return lt(perpTpslAmendments.createdAt, new Date(ms + 1));
}

function scope(userId: string, accountId: string): SQL {
  return and(
    eq(perpTpslAmendments.exchangeAccountId, accountId),
    eq(perpTpslAmendments.userId, userId),
  ) as SQL;
}

/** History: by creation time, newest first */
export async function listPerpTpslAmendments(
  userId: string,
  q: {
    exchange: ExchangeId;
    accountId?: string | undefined;
    symbol?: string;
    leg?: PerpTpslAmendment['leg'];
    sinceTs?: number;
    untilTs?: number;
    limit?: number;
  },
): Promise<PerpTpslAmendmentsResult> {
  const bound = await boundAccountId(userId, q.exchange, q.accountId);
  if ('error' in bound) return { amendments: [], error: bound.error };
  const { accountId } = bound;
  const rows = await db
    .select()
    .from(perpTpslAmendments)
    .where(
      and(
        scope(userId, accountId),
        ...(q.symbol ? [eq(perpTpslAmendments.symbol, q.symbol)] : []),
        ...(q.leg ? [eq(perpTpslAmendments.leg, q.leg)] : []),
        ...(q.sinceTs !== undefined
          ? [gte(perpTpslAmendments.createdAt, new Date(q.sinceTs))]
          : []),
        ...(q.untilTs !== undefined ? [atOrBefore(q.untilTs)] : []),
      ),
    )
    // id as tiebreaker: both legs of one amend are written at the same instant;
    // without it the order across two pages is nondeterministic
    .orderBy(desc(perpTpslAmendments.createdAt), desc(perpTpslAmendments.id))
    .limit(q.limit ?? DEFAULT_LIMIT);
  return { amendments: rows.map(toView) };
}

/**
 * Each leg's last amend at or before `atTs` (inclusive).
 *
 * One query per leg instead of a single DISTINCT ON: each leg walks the
 * (exchange_account_id, symbol, created_at desc) index once and takes one
 * row, cheaper than grouping and sorting by leg, with no extra index needed
 * for a "leg" column.
 *
 * **Only two kinds of rows are taken**: position-level protection orders
 * (position_leg), and attached legs (order_attached) of **the one** main
 * order named by `attachedParentId`. Attached legs always have an empty
 * positionSide, so the side gate does nothing for them; without narrowing by
 * main order, an amended attached stop of an unrelated resting order on the
 * same contract would be printed on the child order as "the stop resting
 * before the trigger" (release #401 review). Same approach as amendLegsOf in
 * the claim side's claim-orders.
 *
 * With `positionSide` set, the position-level kind takes only rows whose side
 * matches plus rows whose side can't be determined (local inference may fail)
 * — undetermined is not unrelated, and dropping it would make a real amend
 * untraceable.
 */
async function latestPerLeg(
  userId: string,
  accountId: string,
  symbol: string,
  atTs: number,
  opts: {
    leg?: PerpTpslAmendment['leg'];
    positionSide?: 'long' | 'short';
    attachedParentId?: string;
    /**
     * Exchange algo id of the plan order: only take attached-leg amends of
     * **this** plan order
     */
    planOrderId?: string;
  } = {},
): Promise<PerpTpslAmendment[]> {
  const legs: PerpTpslAmendment['leg'][] = opts.leg
    ? [opts.leg]
    : ['takeProfit', 'stopLoss'];
  const out: PerpTpslAmendment[] = [];
  for (const leg of legs) {
    const [row] = await db
      .select()
      .from(perpTpslAmendments)
      .where(
        and(
          scope(userId, accountId),
          eq(perpTpslAmendments.symbol, symbol),
          eq(perpTpslAmendments.leg, leg),
          atOrBefore(atTs),
          or(
            and(
              eq(perpTpslAmendments.target, 'position_leg'),
              ...(opts.positionSide
                ? [
                    or(
                      isNull(perpTpslAmendments.positionSide),
                      eq(perpTpslAmendments.positionSide, opts.positionSide),
                    ),
                  ]
                : []),
            ),
            ...(opts.attachedParentId
              ? [
                  and(
                    eq(perpTpslAmendments.target, 'order_attached'),
                    eq(perpTpslAmendments.localOrderId, opts.attachedParentId),
                  ),
                ]
              : []),
            ...(opts.planOrderId
              ? [
                  and(
                    eq(perpTpslAmendments.target, 'plan_attached'),
                    eq(perpTpslAmendments.exchangeOrderId, opts.planOrderId),
                  ),
                ]
              : []),
          ),
        ),
      )
      .orderBy(desc(perpTpslAmendments.createdAt), desc(perpTpslAmendments.id))
      .limit(1);
    if (row) out.push(toView(row));
  }
  return out;
}

export async function latestPerpTpslAmendments(
  userId: string,
  q: {
    exchange: ExchangeId;
    accountId?: string | undefined;
    symbol: string;
    atTs: number;
    leg?: PerpTpslAmendment['leg'];
  },
): Promise<PerpTpslAmendmentsResult> {
  const bound = await boundAccountId(userId, q.exchange, q.accountId);
  if ('error' in bound) return { amendments: [], error: bound.error };
  const { accountId } = bound;
  return {
    amendments: await latestPerLeg(userId, accountId, q.symbol, q.atTs, {
      ...(q.leg ? { leg: q.leg } : {}),
    }),
    atTs: q.atTs,
  };
}

/**
 * The last amend of each leg before a claimed **exchange-issued child order**
 * triggered.
 *
 * - Account comes from the child order row's own `exchange_account_id` (not
 *   "the current active account"): whichever account row the child order is
 *   recorded on is where its protection orders rested when it triggered;
 *   account-row ownership is checked against the caller again;
 * - Time is `exchange_created_at` (the exchange-side creation time written at
 *   claim = trigger time). Without it we don't answer: the local
 *   `created_at` is when the claim was stored, possibly days later, and using
 *   it as the cutoff would include amends made after the trigger;
 * - Attached legs of resting orders are taken only from the main order the
 *   child claimed (`parent_order_id`); when the claim went through the plan
 *   order ledger, or no main order was claimed at all, only position-level
 *   protection orders are considered;
 * - Which leg it was is unknown (legs aren't stored, and outside Bitget the
 *   exchange mostly can't tell), so both legs are returned and the UI prints
 *   them per leg; reduce-only child orders are narrowed by side (sell = close
 *   long).
 *
 * With no amend rows, returns empty: **no back-inference from the fill
 * price** — that was the only method before #390, and precisely the
 * unreliable one.
 */
export async function perpTpslAmendmentsAtOrder(
  userId: string,
  localOrderId: string,
): Promise<PerpTpslAmendmentsResult | undefined> {
  const [row] = await db
    .select({
      exchangeAccountId: orders.exchangeAccountId,
      symbol: orders.symbol,
      marketType: orders.marketType,
      origin: orders.origin,
      side: orders.side,
      reduceOnly: orders.reduceOnly,
      exchangeCreatedAt: orders.exchangeCreatedAt,
      parentOrderId: orders.parentOrderId,
      planRequestId: orders.planRequestId,
    })
    .from(orders)
    .innerJoin(
      exchangeAccounts,
      eq(exchangeAccounts.id, orders.exchangeAccountId),
    )
    .where(
      and(
        eq(orders.id, localOrderId),
        eq(orders.userId, userId),
        eq(exchangeAccounts.userId, userId),
      ),
    )
    .limit(1);
  if (!row) return undefined;
  if (row.marketType !== 'perp' || row.origin !== 'exchange') {
    return { amendments: [], error: 'not_exchange_child_order' };
  }
  if (!row.exchangeCreatedAt) {
    return { amendments: [], error: 'trigger_time_unknown' };
  }
  const atTs = row.exchangeCreatedAt.getTime();
  const positionSide = row.reduceOnly
    ? row.side === 'sell'
      ? 'long'
      : 'short'
    : undefined;
  // Child orders fired by a plan order (claimed via the ledger): attached-leg
  // amends are recorded as plan_attached and looked up by the ledger row's
  // exchange algo id (review item 21)
  const planOrderId = row.planRequestId
    ? (
        await db.query.perpPlanOrderRequests.findFirst({
          where: eq(perpPlanOrderRequests.id, row.planRequestId),
          columns: { planOrderId: true },
        })
      )?.planOrderId
    : undefined;
  return {
    amendments: await latestPerLeg(
      userId,
      row.exchangeAccountId,
      row.symbol,
      atTs,
      {
        ...(positionSide ? { positionSide } : {}),
        ...(row.parentOrderId ? { attachedParentId: row.parentOrderId } : {}),
        ...(planOrderId ? { planOrderId } : {}),
      },
    ),
    atTs,
  };
}
