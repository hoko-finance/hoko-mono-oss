import type { Db } from '@hoko/db';
import { schema } from '@hoko/db';
import type { MarketType, Position } from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';

const { optionPositions, perpPositions } = schema;

/**
 * **Position average price** (exchange basis) and leverage from the local
 * position snapshot, used by the notification chain to compute close PnL.
 * Leverage only feeds the ROE number; if unavailable, the average price is
 * still returned.
 *
 * ## Why read the snapshot instead of querying the exchange
 * All call sites are on the notification path (claiming child orders, fill
 * reports), where an extra exchange call is undesirable (rate limits +
 * slower sync) and also **impossible** — the close has already happened, so
 * querying the position now returns its post-close state, with the average
 * price either changed or the whole row gone. The snapshot is from the
 * previous sync round — exactly the "before the close" copy.
 *
 * ## Timing (this function's only fragile point)
 * Within one api sync round the order is: reconcile orders → claim child
 * orders → pull fills → **rebuild the whole position snapshot**. The first
 * three steps still see the previous round's snapshot; after the rebuild
 * that row is gone.
 *
 * But "the previous round's snapshot" **is not** "the snapshot before the
 * close" — two different things, don't conflate them. A fill happens at T;
 * if it isn't discovered until T + a round or two (the terminal-status
 * re-check path, a late claim, engine down for a while), the previous
 * round's snapshot was rebuilt **after** T and reflects the post-close
 * position. Of the three outcomes only one goes wrong, and it is the most
 * costly:
 * - Position fully closed → row gone → absent ✅
 * - Partial close → average price unchanged ✅
 * - **Closed then added / closed then reopened** → a different average
 *   price, computed anyway, reporting a **confidently wrong number** ❌
 *
 * So callers pass `notAfter` (the exchange-side time of this fill): a
 * snapshot newer than that may already include this close, so it is always
 * treated as absent. Better to omit the line than write a wrong one.
 *
 * Anything unavailable is undefined: the PnL line in a notification is a
 * nice-to-have; the notification must never be withheld for lack of it, let
 * alone padded with a guessed average price.
 */
export interface PositionCloseBasis {
  entryPrice: number;
  /**
   * Leverage from the snapshot; absent = exchange didn't provide it
   * (options, Deribit, etc.), so the notification omits ROE
   */
  leverage?: number;
}

export async function positionCloseBasis(
  db: Db,
  params: {
    exchangeAccountId: string;
    marketType: MarketType;
    symbol: string;
    /**
     * Position side (not order side). Absent = match by contract only,
     * taking whichever side is found
     */
    side?: 'long' | 'short' | undefined;
    /**
    /**
     * The **exchange-side** time of this close (ms). Absent if the
     * snapshot's `synced_at` is later than it — that snapshot may already
     * include this close, see the timing section above.
     *
     * Exchange time rather than local persist time: the latter always equals
     * "just now", so using it as the check is no check at all (same reasoning
     * as `NOTIFY_MAX_AGE_MS` in claim-orders). A few seconds of clock skew
     * between the two doesn't change the conclusion — the failure direction
     * is "one PnL line missing", the safe side.
     */
    notAfter?: number | undefined;
  },
): Promise<PositionCloseBasis | undefined> {
  try {
    if (params.marketType === 'option') {
      const row = await db.query.optionPositions.findFirst({
        columns: { data: true, syncedAt: true },
        where: and(
          eq(optionPositions.exchangeAccountId, params.exchangeAccountId),
          eq(optionPositions.symbol, params.symbol),
          ...(params.side ? [eq(optionPositions.side, params.side)] : []),
        ),
      });
      if (staleForClose(row?.syncedAt, params.notAfter)) return undefined;
      return basisOf(row?.data);
    }
    if (params.marketType !== 'perp') return undefined;
    /**
     * A perp on the same contract and side may have both cross and isolated
     * rows (see perp_positions' unique key). Their average prices differ,
     * and the notification layer can't tell which margin mode this close was
     * — with both rows present we **don't guess**; better the notification
     * carries no PnL.
     */
    const rows = await db.query.perpPositions.findMany({
      columns: { data: true, syncedAt: true },
      where: and(
        eq(perpPositions.exchangeAccountId, params.exchangeAccountId),
        eq(perpPositions.symbol, params.symbol),
        ...(params.side ? [eq(perpPositions.side, params.side)] : []),
      ),
    });
    if (rows.length !== 1) return undefined;
    if (staleForClose(rows[0]?.syncedAt, params.notAfter)) return undefined;
    return basisOf(rows[0]?.data);
  } catch {
    // Read failure is handled like "no such row": the notification still
    // goes out, just without the PnL line
    return undefined;
  }
}

/**
 * Was this snapshot rebuilt **after this close** — if so its average price
 * says nothing about the pre-close cost.
 *
 * No check without `notAfter` (the caller lacks the fill time and must
 * accept that risk; all current callers pass it). No check without
 * `synced_at` either: that shape shouldn't exist in theory, and an extra
 * guard would only make PnL disappear wholesale for no reason.
 */
function staleForClose(
  syncedAt: Date | null | undefined,
  notAfter: number | undefined,
): boolean {
  if (notAfter === undefined || !syncedAt) return false;
  return syncedAt.getTime() > notAfter;
}

function basisOf(data: Position | undefined): PositionCloseBasis | undefined {
  const raw = data?.entryPrice;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!(Number.isFinite(n) && n > 0)) return undefined;
  // Leverage and average price are two fields of the same snapshot: once
  // the average price passes the freshness check, leverage is from the same
  // moment
  const lev = data?.leverage;
  return typeof lev === 'number' && Number.isFinite(lev) && lev > 0
    ? { entryPrice: n, leverage: lev }
    : { entryPrice: n };
}
