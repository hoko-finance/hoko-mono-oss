import type { Db } from '@hoko/db';
import { sql } from 'drizzle-orm';

/**
 * The **single implementation** of the "placed child order in flight" check
 * (shared by six consumers; writing your own is forbidden): cancel settings /
 * attach eligibility / rebind / protection rate's "live legs" / template
 * propagation inflight / excluding placed protection orders from order STP.
 *
 * ## Why the check is `orders.conditional_order_id`, not the leg's status
 *
 * `triggered` **is not a resting state**: the monitor wraps up the moment
 * the placed order goes out — if the source order is still open it
 * reactivates back to `active`, if terminal it goes straight to `done`; and
 * for limit-execution legs the executor places a **GTC resting sell order**
 * that can rest until contract expiry. So the most common real-world shape
 * is "**leg `done`, sell order still on the exchange**". Judging by leg
 * status, cancel settings would return "已取消" (Canceled) while the sell
 * order can still fill, attach would judge "not set" and place a second set
 * (double close), and protection rate would compute `none`.
 *
 * ## Why not `conditional_orders.triggered_order_id`
 *
 * It is a **single-value column**, **overwritten** on reactivate, while one
 * leg places **multiple generations** of child orders (attemptClientOrderId
 * gives each generation a clientOrderId; closedByConditional enumerates all
 * generations via `base OR LIKE base||'r%'` to compute closed quantity —
 * itself hard proof that multiple generations are the norm). Judging by it
 * inevitably misses a previous generation's GTC sell order still resting on
 * the exchange.
 *
 * **Mechanical code-review check**: full-text search for
 * `triggered_order_id` / `triggeredOrderId`; it may appear only in comments
 * like "latest-generation jump pointer, not to be used as a check"; any
 * appearance in a WHERE/JOIN condition gets the change sent back.
 *
 * ## Legacy fallback
 *
 * Old rows from before the migration have `conditional_order_id IS NULL`,
 * and the helper **internally** degrades to a clientOrderId lineage query
 * (`= c.client_order_id OR LIKE c.client_order_id||'r%'`). The lineage rule
 * appears only once, in this file; neither callers nor the frontend may rely
 * on it. Remove the fallback branch once "in-flight placed sell orders with
 * NULL" stays at 0 for several consecutive rounds.
 */

/**
 * "In flight" statuses in the local orders table (same definition as
 * option-order.OPEN_STATUSES)
 */
export const OPEN_ORDER_STATUSES = [
  'pending',
  'open',
  'partiallyFilled',
] as const;

/**
 * Predicate linking placed child orders ↔ legs (new column first, old rows
 * degrade to lineage). **This is the only copy**.
 *
 * Leading `exchange_account_id` / `symbol` equality (2026-09-25 review item
 * 2): child order and leg are always on the same account and contract, so
 * these don't change semantics, but they let the planner use
 * `orders_account_market_status_idx` to narrow orders to the contract first,
 * then do the `OR` + non-constant `LIKE` on a small set (those two aren't
 * indexable; previously it was a nested loop over the whole orders table).
 * `LINEAGE_RULE_SQL` is exported separately for migration-smoke's guard
 * script to compare against (it can't import this package and keeps a copy
 * of the SQL; child-orders.test.ts watches parity).
 */
export const LINEAGE_RULE_SQL =
  "o.client_order_id = c.client_order_id or o.client_order_id like c.client_order_id || 'r%'";
const CHILD_OF_LEG = sql`(
  o.exchange_account_id = c.exchange_account_id
  and o.symbol = c.symbol
  and (o.conditional_order_id = c.id
       or (o.conditional_order_id is null
           and (o.client_order_id = c.client_order_id
                or o.client_order_id like c.client_order_id || 'r%')))
)`;

const OPEN_PREDICATE = sql`o.status in ('pending','open','partiallyFilled')`;

export interface ChildOrderRef {
  /** hoko.orders.id */
  localOrderId: string;
  /** The conditional-order leg this child order belongs to */
  conditionalOrderId: string;
  /**
   * Exchange order id. **May be null**: the executor "writes the local
   * pending row first → sends REST → backfills this column on return", and
   * during that round trip (or after a failed backfill / process restart)
   * the order is already in the exchange's open orders while the local row
   * has no id yet. Any check that "exempts by exchangeOrderId" must also
   * accept clientOrderId, or protection orders in this window get canceled
   * as ordinary sell orders.
   */
  exchangeOrderId: string | null;
  /**
   * Idempotency key pre-generated at placement (also carried in exchange
   * reports)
   */
  clientOrderId: string;
  symbol: string;
  price: string | null;
  /** Order quantity (base) */
  quantity: string;
  filledQuantity: string;
  status: string;
}

function toRef(r: Record<string, unknown>): ChildOrderRef {
  return {
    localOrderId: String(r.local_order_id),
    conditionalOrderId: String(r.conditional_order_id),
    exchangeOrderId: r.exchange_order_id ? String(r.exchange_order_id) : null,
    clientOrderId: String(r.client_order_id),
    symbol: String(r.symbol),
    price: r.price === null || r.price === undefined ? null : String(r.price),
    quantity: String(r.quantity),
    filledQuantity: String(r.filled_quantity),
    status: String(r.status),
  };
}

/**
 * Per-order list of placed child orders of **any generation** still in
 * flight under the given legs. Reused for STP exclusion of protection
 * orders, cancelInFlight canceling child orders, and panel display.
 */
export async function childOrdersForLegs(
  db: Db,
  legIds: string[],
): Promise<ChildOrderRef[]> {
  if (!legIds.length) return [];
  const ids = sql.join(
    legIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await db.execute(sql`
    select o.id as local_order_id, c.id as conditional_order_id,
           o.exchange_order_id, o.client_order_id, o.symbol, o.price,
           o.quantity, o.filled_quantity, o.status
      from hoko.conditional_orders c
      join hoko.orders o on ${CHILD_OF_LEG}
     where c.id in (${ids})
       and ${OPEN_PREDICATE}`);
  return [...rows].map((r) => toRef(r as Record<string, unknown>));
}

/**
 * Placed child orders still in flight under an (account, symbol) — **the
 * exclusion basis for order STP**. Canceling these wipes out TP/SL
 * protection that has already triggered, and the current implementation
 * only sets the orders row to canceled; the conditional-order leg (most
 * likely already done) is neither restored nor traced, so protection
 * silently disappears.
 */
export async function childOrdersForSymbol(
  db: Db,
  args: { exchangeAccountId: string; symbol: string },
): Promise<ChildOrderRef[]> {
  const rows = await db.execute(sql`
    select o.id as local_order_id, c.id as conditional_order_id,
           o.exchange_order_id, o.client_order_id, o.symbol, o.price,
           o.quantity, o.filled_quantity, o.status
      from hoko.orders o
      join hoko.conditional_orders c on ${CHILD_OF_LEG}
     where o.exchange_account_id = ${args.exchangeAccountId}::uuid
       and o.market_type = 'option'
       and o.symbol = ${args.symbol}
       and ${OPEN_PREDICATE}`);
  return [...rows].map((r) => toRef(r as Record<string, unknown>));
}

/**
 * Whether **any generation** of child orders placed by **any leg** of this
 * opening order (regardless of the leg's status) is still in flight. On a
 * hit: cancel settings defaults to 409, attach treats it as
 * tpsl_already_active, rebind is refused, protection rate counts it as
 * covered, and template propagation leaves it off the list.
 */
export async function hasInFlightChildOrders(
  db: Db,
  localOrderId: string,
): Promise<boolean> {
  const rows = await db.execute(sql`
    select 1
      from hoko.conditional_orders c
      join hoko.orders o on ${CHILD_OF_LEG}
     where c.source_order_id = ${localOrderId}::uuid
       -- **tp/sl legs only**: timed_close's proxy sell orders are unrelated
       -- to TP/SL; counting them would flag an order with no protection leg
       -- at all as tpsl_already_active, and diverge from inflight's domain
       -- (child orders taken by tp/sl leg)
       and c.kind in ('tp','sl')
       and ${OPEN_PREDICATE}
     limit 1`);
  return [...rows].length > 0;
}

/**
 * **Cumulative closed quantity** (base) per leg: the sum of fills of child
 * orders across **all generations** the leg has placed. Same definition as
 * the executor's `closedByConditional` (which enumerates all generations
 * via `clOrdId = base OR LIKE base||'r%'`); the protection rate's numerator
 * must subtract it, otherwise a leg that "already closed half" still counts
 * as full coverage.
 */
export async function closedSoFarForLegs(
  db: Db,
  legIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!legIds.length) return out;
  const ids = sql.join(
    legIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await db.execute(sql`
    select c.id as leg_id, coalesce(sum(o.filled_quantity), 0) as closed
      from hoko.conditional_orders c
      left join hoko.orders o on ${CHILD_OF_LEG}
     where c.id in (${ids})
     group by c.id`);
  for (const r of [...rows] as Record<string, unknown>[]) {
    out.set(String(r.leg_id), Number(r.closed ?? 0));
  }
  return out;
}

/**
 * Whether this opening order has a leg in **`triggered` (executing)**.
 *
 * This is a window `hasInFlightChildOrders` can't cover, and it is not a
 * theoretical race — precisely because the executor and the orchestration
 * layer contend for **the same** `lock:close`, the hit rate is actually high:
 *
 * ```
 * monitor  CAS active→triggered ─┐ (child order not yet created)
 *                                └→ executeClose blocks on lock:close
 * api      acquires lock:close → DB now: no pending/active legs, no
 *          in-flight child orders
 *          → cancel returns "Canceled" / attach judges "not set" and places
 *            a second set / rebind cancels only live legs
 * api      releases lock
 * monitor  acquires lock → re-checks status/revision under lock:
 *          **unchanged** → places the sell order as usual
 * ```
 *
 * The outcomes respectively: the user sees "cancel succeeded" and then a
 * sell order still appears; the same position is closed once by each of two
 * protection sets. So **the under-lock check must treat `triggered` as a
 * conflict state**: orchestration always returns 409 for the user to retry
 * later (within seconds the executor settles it to done/active, and only
 * then is the check meaningful).
 *
 * tp/sl only, for the same reason as `hasInFlightChildOrders`: timed_close
 * is unrelated to TP/SL.
 */
export async function hasTriggeringLegs(
  db: Db,
  localOrderId: string,
): Promise<boolean> {
  const rows = await db.execute(sql`
    select 1
      from hoko.conditional_orders c
     where c.source_order_id = ${localOrderId}::uuid
       and c.kind in ('tp','sl')
       and c.status = 'triggered'
     limit 1`);
  return [...rows].length > 0;
}
