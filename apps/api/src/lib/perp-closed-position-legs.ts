import { schema } from '@hoko/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from './db';
import { forgetPositionless, positionlessConfirmed } from './perp-plan';

const { conditionalOrders } = schema;

/**
 * Platform tp/sl legs of a perp position side that is gone (#1583) — closed
 * in the exchange app, or by anything that isn't Hoko's own close (that one
 * cancels them on the spot, `cancelPerpLegsAfterPositionClosed`).
 *
 * Left `active`, they kept showing as the protection of the next position on
 * that side and closed it at their old price, up to their old base (a
 * position-level leg has no ledger basis to shrink by; an exchange-app close
 * doesn't shrink an order leg's on perps). Same consequence the exchange-side
 * plan legs had, reaped by `reapPositionlessProtectionLegs`; same rule here:
 * the side must be seen empty for `POSITIONLESS_CONFIRM_MS` across rounds
 * (`positionlessConfirmed`), so one transient empty read never cancels a
 * live stop.
 *
 * Candidates: `active` perp tp/sl legs of the account whose opening order
 * isn't still open (its later fills are a new position the leg protects);
 * `pending` and `triggered` legs are never touched. The cancel is a
 * status + revision CAS: a leg engine moved this instant is skipped and
 * looked at again next round.
 *
 * `positionQty`: this round's snapshot as the other reapers take it
 * (`${symbol}:${side}` → size summed across margin modes) — read failures
 * throw the whole sync before getting here, so absent = no position.
 */
export async function reapClosedPositionPlatformLegs(args: {
  accountId: string;
  positionQty: ReadonlyMap<string, number>;
  /** Injectable clock (tests); default now */
  now?: number;
}): Promise<string[]> {
  const rows = await db.query.conditionalOrders.findMany({
    where: and(
      eq(conditionalOrders.exchangeAccountId, args.accountId),
      eq(conditionalOrders.marketType, 'perp'),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
      eq(conditionalOrders.status, 'active'),
      sql`not exists (
        select 1 from hoko.orders o
         where o.id = ${conditionalOrders.sourceOrderId}
           and o.status in ('pending', 'open', 'partiallyFilled'))`,
    ),
    columns: { id: true, symbol: true, spec: true, revision: true },
  });
  if (!rows.length) return [];
  const candidates = rows.map((r) => ({
    id: r.id,
    symbol: r.symbol,
    revision: r.revision,
    positionSide:
      (r.spec as { positionSide?: 'long' | 'short' }).positionSide ?? 'long',
  }));
  const doomed = await positionlessConfirmed(
    candidates,
    args.positionQty,
    args.now ?? Date.now(),
  );
  const out: string[] = [];
  for (const c of doomed) {
    const [gone] = await db
      .update(conditionalOrders)
      .set({
        status: 'canceled',
        error: 'position_closed',
        revision: c.revision + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.id, c.id),
          eq(conditionalOrders.revision, c.revision),
          eq(conditionalOrders.status, 'active'),
        ),
      )
      .returning({ id: conditionalOrders.id });
    if (gone) {
      out.push(gone.id);
      await forgetPositionless(c.id);
    }
  }
  if (out.length) {
    console.log(
      `[audit] perp tpsl legs canceled: position side gone account=${args.accountId} legs=${out.join(',')}`,
    );
  }
  return out;
}
