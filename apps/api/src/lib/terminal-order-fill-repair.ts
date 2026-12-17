import { schema } from '@hoko/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from './db';
import { notifyOrderFill } from './notify-events';

const { conditionalOrders, fills, orders } = schema;

type OrderStatus = (typeof orders.$inferSelect)['status'];

/**
 * Fill records correcting order rows **already in a final state** (#438).
 *
 * Reconciliation only scans in-flight rows: once a row is written
 * `canceled` / `expired`, nobody ever looks at its filled qty again. Prod
 * incident: a Bitget order fully filled at 12:48:23, the user clicked cancel
 * at 12:48:26, the exchange accepted, read-back saw the stale state → the
 * row was written canceled/0 → engine cancelled its two stop-losses by
 * `source_unfilled`. Fill sync did later record that 2193.6 into fills and
 * the lot ledger built a batch from it — **the evidence was in the DB all
 * along**; there was just no path using it to fix the order row.
 *
 * This is that path: after each round's fills are persisted, for the local
 * orders this batch touches, if the row is final but the cumulative recorded
 * qty is larger, write back filled qty/avg price from the records (change to
 * `filled` when full), send the fill notification late, and revive the legs
 * closed out by `source_unfilled` to `pending` — engine's next DB sweep
 * activates them via the normal path (re-anchor to the fill avg price,
 * freeze the base).
 *
 * Only touches `canceled` / `expired`: `rejected` was never accepted and
 * can't have fills, in-flight rows belong to reconciliation, `filled` is
 * already full.
 */
const REPAIRABLE_STATUSES = ['canceled', 'expired'] as const;

export interface TerminalFillRepair {
  filledQuantity: string;
  avgFillPrice: string | null;
  status: OrderStatus;
}

/**
 * Whether this row needs fixing and to what (pure function, exported for
 * unit tests).
 *
 * `fillQty` / `fillAvgPx` are the cumulative qty and weighted average price
 * the fills table aggregates for this order (strings from SQL numeric,
 * written back as is, no floating point). Number is used for comparison only.
 */
export function planTerminalFillRepair(
  row: { status: OrderStatus; quantity: string; filledQuantity: string },
  agg: { fillQty: string; fillAvgPx: string | null },
): TerminalFillRepair | null {
  if (!(REPAIRABLE_STATUSES as readonly string[]).includes(row.status)) {
    return null;
  }
  const fillQty = Number(agg.fillQty);
  if (!(fillQty > Number(row.filledQuantity))) return null;
  return {
    filledQuantity: agg.fillQty,
    avgFillPrice: agg.fillAvgPx,
    // The final state of a cancel after partial fill is canceled anyway
    // (order-eligibility's definition); only a full fill changes it to filled
    // — that means the "canceled" conclusion itself was wrong
    status: fillQty >= Number(row.quantity) ? 'filled' : row.status,
  };
}

/**
 * Correct the given local order ids. Callers just pass "the orders this
 * batch's fills point to"; no full-table scan. Never throws: this is a side
 * action of fill sync; failures only warn, and the same batch of fills comes
 * again next round (the fill cursor has an overlap window).
 */
export async function repairTerminalOrdersFromFills(
  orderIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(orderIds)];
  if (ids.length === 0) return;
  try {
    const rows = await db.query.orders.findMany({
      where: and(
        inArray(orders.id, ids),
        inArray(orders.status, [...REPAIRABLE_STATUSES]),
      ),
    });
    if (rows.length === 0) return;
    const aggs = await db
      .select({
        orderId: fills.orderId,
        fillQty: sql<string>`sum(${fills.quantity})::text`,
        fillAvgPx: sql<
          string | null
        >`(sum(${fills.price} * ${fills.quantity}) / nullif(sum(${fills.quantity}), 0))::text`,
      })
      .from(fills)
      .where(
        inArray(
          fills.orderId,
          rows.map((r) => r.id),
        ),
      )
      .groupBy(fills.orderId);
    const byId = new Map(aggs.map((a) => [a.orderId, a]));

    for (const row of rows) {
      const agg = byId.get(row.id);
      if (!agg) continue;
      const fix = planTerminalFillRepair(row, agg);
      if (!fix) continue;
      // CAS: between read and update, reconciliation/cancel close-out may have
      // written another conclusion; only change the version we saw
      const updated = await db
        .update(orders)
        .set({ ...fix, updatedAt: new Date() })
        .where(
          and(
            eq(orders.id, row.id),
            eq(orders.status, row.status),
            eq(orders.filledQuantity, row.filledQuantity),
          ),
        )
        .returning({ id: orders.id });
      if (updated.length === 0) continue;
      console.warn(
        `[fill-repair] terminal order corrected from fills order=${row.id} exOrdId=${row.exchangeOrderId ?? '-'} ${row.status}/${row.filledQuantity} → ${fix.status}/${fix.filledQuantity}`,
      );
      await notifyOrderFill(row, fix).catch(() => {});

      /**
       * Revive protection legs that were wrongly cancelled. Only matches
       * `error = 'source_unfilled'`: that's engine closing them out on the
       * **now overturned** conclusion "source order had zero fills"; legs
       * cancelled manually by the user, expired or executed each have their
       * own final state/reason and are never touched. revision is incremented
       * so concurrent amend CAS misses.
       */
      const revived = await db
        .update(conditionalOrders)
        .set({
          status: 'pending',
          error: null,
          revision: sql`${conditionalOrders.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(conditionalOrders.sourceOrderId, row.id),
            eq(conditionalOrders.status, 'canceled'),
            eq(conditionalOrders.error, 'source_unfilled'),
          ),
        )
        .returning({ id: conditionalOrders.id });
      if (revived.length > 0) {
        console.warn(
          `[fill-repair] revived ${revived.length} protective leg(s) of order=${row.id}: ${revived.map((r) => r.id).join(',')}`,
        );
      }
    }
  } catch (e) {
    console.warn(
      `[fill-repair] failed orders=${ids.length}: ${e instanceof Error ? e.message : e}`,
    );
  }
}
