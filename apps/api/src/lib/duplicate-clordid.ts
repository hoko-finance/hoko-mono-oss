import { schema } from '@hoko/db';
import {
  InvalidOrderError,
  OrderGoneError,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import type { InstrumentRef, Order } from '@hoko/schemas';
import { eq, sql } from 'drizzle-orm';
import { db } from './db';

const { orders } = schema;

/**
 * "Duplicate clientOrderId" isn't a rejection; it's the exchange saying
 * **this order already exists** (Issue #568).
 *
 * OKX 51016 / 51784 / 51065 / 51068 and Bitget 25212 only check duplicates
 * against **in-flight orders**: the first submission was accepted, and the
 * second (network-level replay, proxy retry, user double-click) collides on
 * the key. The adapter classifies it as
 * `InvalidOrderError(DUPLICATE_CLIENT_ORDER_ID)` — shaped like "insufficient
 * balance" — so the three api order paths all used to record terminal
 * `rejected` as "exchange explicitly rejected": the local row left
 * OPEN_STATUSES, reconciliation never looked back, a 422 made the user think
 * it didn't go through, while on the exchange it was a real order / real
 * position; the plan order path even cancelled the platform legs along the
 * way, leaving the really-resting plan order unprotected from then on.
 *
 * engine had it right all along (three same-named branches in executor): on
 * DUPLICATE it looks the order up on the exchange by clientOrderId to
 * reconcile, and if found treats it as placed. This brings the same
 * definition to api:
 * - found → the row gets the exchange order id and terminal state; the ack
 *   goes through idempotent replay (read back from the row, nothing made up);
 * - lookup says gone → judged `not_placed` like engine: the row is closed out
 *   as canceled (not rejected; reject reason keeps DUPLICATE for audit);
 * - unclear (timeout/network) → honestly left pending + ack_unknown for the
 *   sync path to close out by clientOrderId. A "duplicate clientOrderId" is
 *   itself confirmation that "this order exists"; a failed lookup only means
 *   the order id can't be filled in, and must never fall back to rejected.
 */
export function isDuplicateClientOrderId(
  err: unknown,
): err is InvalidOrderError {
  return (
    err instanceof InvalidOrderError &&
    err.reason === 'DUPLICATE_CLIENT_ORDER_ID'
  );
}

export type DuplicateLookup =
  | { state: 'placed'; found: Order }
  | { state: 'gone' }
  | { state: 'unknown'; error: unknown };

/**
 * Look up once by clientOrderId. `getOrder` comes time-limited from the
 * caller (each path's withTimeout lives in option-order; not imported here to
 * avoid a cycle). All three outcomes must be returned separately: placed and
 * gone are the exchange's answers, unknown is "couldn't find out", and the
 * caller stores the three differently.
 */
export async function lookupDuplicate(
  getOrder: () => Promise<Order>,
): Promise<DuplicateLookup> {
  try {
    return { state: 'placed', found: await getOrder() };
  } catch (error) {
    if (error instanceof OrderGoneError) return { state: 'gone' };
    return { state: 'unknown', error };
  }
}

/**
 * Literal kept in the reject reason column: same name as the adapter's
 * normalized reason; the frontend already has matching copy
 */
export const DUPLICATE_REASON = 'DUPLICATE_CLIENT_ORDER_ID';

/**
 * Close out the local order row (`orders` table, shared by perp and option)
 * per the lookup result.
 *
 * - placed: write order id / status / fill progress, same definition as
 *   engine's reconcile and the per-order terminal-state lookup of the two
 *   sync paths. rejectReason **still writes ack_unknown**, not cleared: the
 *   option ack_unknown protection-rebuild hook
 *   (tpsl-amend.rebuildProtectionAfterAckUnknown) picks rows by this column +
 *   "reconciliation closed out" — this order's protection legs weren't built
 *   on the success path (that code never ran) and depend on it to be rebuilt;
 *   engine's reconcile also keeps this column.
 * - gone: canceled + DUPLICATE reject reason.
 * - unknown: **status unchanged** (stays pending), rejectReason=ack_unknown
 *   so the reconciliation machinery (option-activity.reconcileOrders /
 *   perp-activity's per-order terminal-state lookup) keeps tracking it as a
 *   row of unknown outcome.
 *
 * raw is always **merged**, never overwritten: the row holds frozen data
 * needed for replay (option lots/priceOption, close clearance traces), and
 * overwriting the whole block would erase them (same definition as
 * perp-order.finalizeFailedOrder).
 */
export async function settleDuplicateRow(
  localOrderId: string,
  lookup: DuplicateLookup,
  errMessage: string,
): Promise<void> {
  const rawMerge = sql`coalesce(${orders.raw}, '{}'::jsonb) || ${JSON.stringify(
    { error: errMessage, duplicate: lookup.state },
  )}::jsonb`;
  const patch =
    lookup.state === 'placed'
      ? {
          exchangeOrderId: lookup.found.orderId,
          status: lookup.found.status,
          filledQuantity: lookup.found.filledQuantity,
          avgFillPrice: lookup.found.avgFillPrice ?? null,
          ...(lookup.found.createdTs
            ? { exchangeCreatedAt: new Date(lookup.found.createdTs) }
            : {}),
          rejectReason: 'ack_unknown',
        }
      : lookup.state === 'gone'
        ? { status: 'canceled' as const, rejectReason: DUPLICATE_REASON }
        : { rejectReason: 'ack_unknown' };
  await db
    .update(orders)
    .set({ ...patch, raw: rawMerge, updatedAt: new Date() })
    .where(eq(orders.id, localOrderId))
    .catch(() => {});
}

/**
 * All in one: lookup + store + audit log. `withTimeout` is passed in by the
 * caller (see lookupDuplicate).
 */
export async function reconcileDuplicateOrder(opts: {
  client: PrivateTradingClient;
  ref: InstrumentRef;
  localOrderId: string;
  clientOrderId: string;
  err: InvalidOrderError;
  withTimeout: <T>(p: Promise<T>) => Promise<T>;
  tag: string;
}): Promise<DuplicateLookup> {
  const lookup = await lookupDuplicate(() =>
    opts.withTimeout(
      opts.client.getOrder(opts.ref, { clientOrderId: opts.clientOrderId }),
    ),
  );
  await settleDuplicateRow(opts.localOrderId, lookup, opts.err.message);
  const detail =
    lookup.state === 'placed'
      ? `exOrdId=${lookup.found.orderId} status=${lookup.found.status}`
      : lookup.state === 'gone'
        ? 'gone'
        : `unknown: ${lookup.error instanceof Error ? lookup.error.message : lookup.error}`;
  console.warn(
    `[${opts.tag}] duplicate clientOrderId reconciled order=${opts.localOrderId} clOrdId=${opts.clientOrderId} → ${detail}`,
  );
  return lookup;
}
