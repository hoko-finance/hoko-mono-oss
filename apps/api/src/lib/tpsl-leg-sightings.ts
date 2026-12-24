import { schema } from '@hoko/db';
import type { Order, PositionTpslLeg } from '@hoko/schemas';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { db } from './db';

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

/** The columns `algoTriggerLegs` reads from a sighting */
export interface LegSighting {
  symbol: string;
  positionSide: 'long' | 'short';
  leg: 'takeProfit' | 'stopLoss';
  exchangeOrderId: string;
  orderPrice: string | null;
  lastSeenAt: Date;
}

/**
 * Child orders an exchange placed for a **position-level TP / SL leg**,
 * named by the leg they came from, for exchanges whose child orders don't
 * say TP or SL themselves (OKX: Bitget labels the leg in `delegateType`).
 *
 * The key is `algoOrderId` — the exchange's own fact that this order was
 * placed by algo X — matched against the legs **seen resting on the same
 * position** under that id before it triggered (this table). No price
 * guessing decides *whether* it's a protection child: an ordinary close the
 * user rests in the app has no algo id and never matches.
 *
 * Price enters only to tell the two legs of **one** OKX TP/SL order apart
 * (`oco`: both legs share an algoId): the child rests at exactly the order
 * price that leg declared, so the leg whose last-seen order price equals the
 * child's price is the one. Both or neither equal (two market legs, equal
 * prices, the price changed between the last sighting and the trigger) →
 * no answer: an unmarked order beats a stop-loss called a take-profit.
 *
 * Only resting children not already carrying a leg are considered
 * (`triggeredTpslByPosition` reads the result). **Not filtered on
 * `reduceOnly`**: OKX ignores that parameter in long/short (hedge) mode
 * (algo-trading.md: "开平模式忽略此参数"), where a close is a side against
 * the `posSide`, so a stop's child there can read back `reduceOnly: false`
 * and was dropped (#2432 review). The match itself is the proof: the algo id
 * was seen as a TP / SL leg on the very position this order's side closes;
 * an opening order or a plan's child has no such sighting. Pure, so the
 * cases are pinned without a database.
 */
export function legsFromSightings(
  open: readonly Order[],
  sightings: readonly LegSighting[],
): Map<string, 'tp' | 'sl'> {
  const out = new Map<string, 'tp' | 'sl'>();
  for (const o of open) {
    if (!o.algoOrderId || o.triggerLeg) continue;
    if (o.status !== 'open' && o.status !== 'partiallyFilled') continue;
    // A sell closes a long, a buy a short
    const positionSide = o.side === 'sell' ? 'long' : 'short';
    const latest = new Map<LegSighting['leg'], LegSighting>();
    for (const s of sightings) {
      if (
        s.exchangeOrderId !== o.algoOrderId ||
        s.symbol !== o.ref.symbol ||
        s.positionSide !== positionSide
      ) {
        continue;
      }
      const prev = latest.get(s.leg);
      if (!prev || s.lastSeenAt > prev.lastSeenAt) latest.set(s.leg, s);
    }
    const legs = [...latest.values()];
    let leg: LegSighting['leg'] | undefined;
    if (legs.length === 1) {
      leg = legs[0]?.leg;
    } else if (legs.length === 2 && o.price !== undefined) {
      const px = Number(o.price);
      const hit = legs.filter(
        (s) => s.orderPrice !== null && Number(s.orderPrice) === px,
      );
      if (hit.length === 1) leg = hit[0]?.leg;
    }
    if (leg) out.set(o.orderId, leg === 'takeProfit' ? 'tp' : 'sl');
  }
  return out;
}

/**
 * `legsFromSightings` over this account's sightings for the algo ids among
 * `open` (one indexed query, none when no candidate). A read failure only
 * costs the marking: callers fall back to "no leg known"
 */
export async function algoTriggerLegs(
  accountId: string,
  open: readonly Order[],
): Promise<Map<string, 'tp' | 'sl'>> {
  const ids = [
    ...new Set(
      open
        .filter((o) => o.algoOrderId && !o.triggerLeg)
        .map((o) => o.algoOrderId as string),
    ),
  ];
  if (ids.length === 0) return new Map();
  try {
    const rows = await db
      .select({
        symbol: perpTpslLegSightings.symbol,
        positionSide: perpTpslLegSightings.positionSide,
        leg: perpTpslLegSightings.leg,
        exchangeOrderId: perpTpslLegSightings.exchangeOrderId,
        orderPrice: perpTpslLegSightings.orderPrice,
        lastSeenAt: perpTpslLegSightings.lastSeenAt,
      })
      .from(perpTpslLegSightings)
      .where(
        and(
          eq(perpTpslLegSightings.exchangeAccountId, accountId),
          inArray(perpTpslLegSightings.exchangeOrderId, ids),
        ),
      );
    return legsFromSightings(open, rows);
  } catch (e) {
    console.warn(
      `[tpsl-sightings] algo trigger legs unavailable account=${accountId}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return new Map();
  }
}

/**
 * `open` with the legs `algoTriggerLegs` named written on: such an order is
 * then exactly what Bitget reports natively (`kind: 'trigger'` + leg +
 * reduce-only), so `triggeredTpslByPosition` treats both exchanges alike.
 * Reduce-only is written too: the leg match proved it closes the position,
 * while OKX's own flag is meaningless in hedge mode (see legsFromSightings)
 */
export function withAlgoTriggerLegs(
  open: readonly Order[],
  legs: ReadonlyMap<string, 'tp' | 'sl'>,
): Order[] {
  if (legs.size === 0) return [...open];
  return open.map((o) => {
    const leg = legs.get(o.orderId);
    return leg
      ? { ...o, kind: 'trigger', triggerLeg: leg, reduceOnly: true }
      : o;
  });
}
