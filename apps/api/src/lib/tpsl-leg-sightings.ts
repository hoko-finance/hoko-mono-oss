import { schema } from '@hoko/db';
import type { PositionTpslLeg } from '@hoko/schemas';
import { and, eq, lt, sql } from 'drizzle-orm';
import type { db } from './db';

const { perpTpslLegSightings } = schema;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * How long sightings are kept. **Must be no shorter than the claim lookback
 * window for parent orders** (claim-orders' ATTACHED_PARENT_MAX_AGE_MS, 30
 * days): a claim only asks "what was seen after this parent order opened";
 * once the parent is outside the lookback window it's no longer a candidate,
 * so nobody asks about older sightings.
 */
export const SIGHTING_RETENTION_MS = 30 * 86_400_000;

/**
 * Record the position protection legs read this round as sightings (#422;
 * see the schema comment for why the table exists).
 *
 * The input is the output of `matchPositionTpsl`, not the exchange's raw
 * grouping: only legs **matched to a position** are recorded. Both `null`
 * (unmatched, ambiguous) and `[]` are skipped — for the former we don't know
 * which side's position the leg belongs to, so recording it under either
 * would be fabrication; the latter simply has no legs.
 *
 * Must be called only when a full sync round **read protection legs
 * successfully** (rounds where the read failed never get this map). Written
 * in the same transaction as the position snapshot: both describe the same
 * set of facts on the exchange at the same moment.
 */
export async function recordTpslLegSightings(
  tx: Tx,
  accountId: string,
  byPosition: ReadonlyMap<string, readonly PositionTpslLeg[] | null>,
  seenAt: Date,
): Promise<void> {
  const rows: (typeof perpTpslLegSightings.$inferInsert)[] = [];
  /**
   * If the same unique key appears twice in one statement, PG rejects the
   * whole upsert with "cannot affect row a second time" (same as the dedupe in
   * writePositionSnapshot).
   */
  const seen = new Set<string>();
  for (const [key, legs] of byPosition) {
    if (!legs?.length) continue;
    const cut = key.lastIndexOf('|');
    const symbol = key.slice(0, cut);
    const side = key.slice(cut + 1);
    if (side !== 'long' && side !== 'short') continue;
    for (const l of legs) {
      const uk = `${symbol}|${side}|${l.leg}|${l.orderId}|${l.triggerPrice}`;
      if (seen.has(uk)) continue;
      seen.add(uk);
      rows.push({
        exchangeAccountId: accountId,
        symbol,
        positionSide: side,
        leg: l.leg,
        exchangeOrderId: l.orderId,
        triggerPrice: l.triggerPrice,
        orderPrice: l.orderPrice ?? null,
        firstSeenAt: seenAt,
        lastSeenAt: seenAt,
      });
    }
  }
  if (rows.length) {
    await tx
      .insert(perpTpslLegSightings)
      .values(rows)
      .onConflictDoUpdate({
        target: [
          perpTpslLegSightings.exchangeAccountId,
          perpTpslLegSightings.symbol,
          perpTpslLegSightings.positionSide,
          perpTpslLegSightings.leg,
          perpTpslLegSightings.exchangeOrderId,
          perpTpslLegSightings.triggerPrice,
        ],
        set: {
          lastSeenAt: sql`excluded.last_seen_at`,
          orderPrice: sql`excluded.order_price`,
        },
      });
  }
  await tx
    .delete(perpTpslLegSightings)
    .where(
      and(
        eq(perpTpslLegSightings.exchangeAccountId, accountId),
        lt(
          perpTpslLegSightings.lastSeenAt,
          new Date(seenAt.getTime() - SIGHTING_RETENTION_MS),
        ),
      ),
    );
}
