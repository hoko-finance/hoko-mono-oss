import { schema } from '@hoko/db';
import type {
  ConditionalSpec,
  PerpPlanOrder,
  PerpTpslLeg,
} from '@hoko/schemas';
import { isBreakevenBackstop, tpslAnchorPrice } from '@hoko/schemas';
import { LIVE_LEG_STATUSES } from '@hoko/tpsl-domain';
import { and, eq, inArray, or } from 'drizzle-orm';
import { db } from './db';
import { platformTpslViewLegs } from './perp-tpsl';

const { conditionalOrders, orders, perpPlanOrderRequests } = schema;

/**
 * Platform legs bound to an order that hasn't filled yet (#1666): where their
 * lines are judged from, and what the order / plan rows show of them.
 */

/** The intent fields the plan anchor reads (`PerpPlanIntent` subset) */
interface PlanIntentLike {
  side: 'buy' | 'sell';
  triggerPrice: string;
  execution: 'market' | 'limit';
  price?: string;
}

/**
 * Best estimate of a plan order's fill price: the trigger price for market
 * execution, the more conservative of trigger / order price for limit (same
 * `tpslAnchorPrice` basis as placing and the attached amend)
 */
export function planAnchor(intent: PlanIntentLike): number {
  return tpslAnchorPrice(
    intent.side,
    intent.execution === 'limit' && intent.price
      ? Number(intent.price)
      : undefined,
    Number(intent.triggerPrice),
  );
}

/**
 * The price a **pending** perp tp/sl leg's line is judged against when the
 * user moves it (`PATCH /positions/trigger-orders/{id}`): the anchor of its
 * source order — not the current price.
 *
 * A pending leg only goes on duty once the source order fills, and the fill
 * happens near the anchor (limit order: its price; plan order: the trigger /
 * order price). Measured on Bitget demo trading (#1665 → #1666): an ETH buy
 * stop at 1,900 with the current price at 1,720 — moving its SL from 1,805 to
 * 1,850 (below the fill, valid) was refused `trigger_price_crossed` by the
 * current price, while moving its TP to 1,800 (below the fill: closes the
 * moment it fills) was accepted.
 *
 * `undefined` = not this case (active leg, option leg, a source that has
 * already filled or triggered: the position exists, the current price is the
 * right ruler again) — the caller keeps its current-price check.
 */
export async function pendingLegAnchor(row: {
  status: string;
  marketType: string;
  kind: string;
  sourceOrderId: string | null;
  planRequestId: string | null;
  spec: ConditionalSpec;
}): Promise<number | undefined> {
  if (row.marketType !== 'perp' || row.status !== 'pending') return undefined;
  if (row.kind !== 'tp' && row.kind !== 'sl') return undefined;
  if (row.sourceOrderId) {
    const o = await db.query.orders.findFirst({
      where: eq(orders.id, row.sourceOrderId),
      columns: { status: true, filledQuantity: true, price: true },
    });
    if (o?.status !== 'open' || Number(o.filledQuantity) > 0) {
      // A claimed plan child (source_order_id backfilled at trigger) or a
      // filled order: the position is there
      return undefined;
    }
    const px = Number(o.price);
    return px > 0 ? px : anchorOfSpec(row.spec);
  }
  if (row.planRequestId) {
    const l = await db.query.perpPlanOrderRequests.findFirst({
      where: eq(perpPlanOrderRequests.id, row.planRequestId),
      columns: { status: true, request: true },
    });
    if (!l || l.status === 'triggered') return undefined;
    const intent = l.request as PlanIntentLike | null;
    const a = intent ? planAnchor(intent) : 0;
    return a > 0 ? a : anchorOfSpec(row.spec);
  }
  return undefined;
}

function anchorOfSpec(spec: ConditionalSpec): number | undefined {
  const a = Number((spec as { anchorPremium?: string }).anchorPremium);
  return a > 0 ? a : undefined;
}

/**
 * Live rows → display legs (`conditionalId` lets a chart line address its
 * leg; breakeven backstops are left out, as on positions).
 *
 * **Sorted here, not left to the query**: every caller reads the rows without
 * an ORDER BY, and Postgres returns them in whatever order the plan / heap
 * gives — it changed between runs of the same test (#1846). The order is not
 * cosmetic: the list is polled, the order-TP/SL dialog seeds its tiers from
 * it in list order, and `writeBackPlatform` freezes it into `raw.tpsl`. So:
 * take-profits before the stop-loss (the order legs are declared in), tiers
 * by `stageIndex`, row id as the last tie-break so equal keys never swap.
 */
export function liveViewLegs(
  rows: readonly { id: string; spec: ConditionalSpec }[],
): PerpTpslLeg[] {
  return rows
    .filter((r) => !isBreakevenBackstop(r.spec))
    .flatMap((r) => {
      const [view] = platformTpslViewLegs([r.spec]);
      return view ? [{ ...view, registered: true, conditionalId: r.id }] : [];
    })
    .sort(
      (a, b) =>
        legRank(a.leg) - legRank(b.leg) ||
        (a.stageIndex ?? -1) - (b.stageIndex ?? -1) ||
        (a.conditionalId < b.conditionalId
          ? -1
          : a.conditionalId > b.conditionalId
            ? 1
            : 0),
    );
}

function legRank(leg: PerpTpslLeg['leg']): number {
  return leg === 'takeProfit' ? 0 : 1;
}

/**
 * Open limit orders → their live platform legs. The order row's `raw.tpsl`
 * is frozen at placement (and rewritten by the protection set); a per-leg
 * PATCH moves only the conditional row, so the row's legs stopped following
 * the chart line the moment it was dragged. Read from the rows themselves.
 *
 * Only orders whose `raw.tpslCarrier` is `platform` are looked up: a native
 * order's legs live on the exchange and its frozen copy is the right source.
 */
export async function livePlatformLegsByOrder(
  rows: readonly { id: string; marketType: string; raw: unknown }[],
): Promise<Map<string, PerpTpslLeg[]>> {
  const ids = rows
    .filter(
      (r) =>
        r.marketType === 'perp' &&
        (r.raw as { tpslCarrier?: string } | null)?.tpslCarrier === 'platform',
    )
    .map((r) => r.id);
  const out = new Map<string, PerpTpslLeg[]>();
  if (!ids.length) return out;
  const legs = await db.query.conditionalOrders.findMany({
    where: and(
      inArray(conditionalOrders.sourceOrderId, ids),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
      inArray(conditionalOrders.status, LIVE_LEG_STATUSES),
    ),
    columns: { id: true, sourceOrderId: true, spec: true },
  });
  for (const id of ids) {
    out.set(id, liveViewLegs(legs.filter((l) => l.sourceOrderId === id)));
  }
  return out;
}

/**
 * Plan order snapshot rows → their live platform legs, overlaid on
 * `tpsl` (#1666). The snapshot's `tpsl` is the ledger ack's declaration,
 * frozen at placement: a leg dragged on the chart (per-leg PATCH) or added
 * by the protection set never showed on the row, so the chart line snapped
 * back. Each leg carries its `conditionalId`.
 *
 * Rows of the native carrier are left alone (the exchange's read-back is
 * authoritative there). A platform row whose legs are all gone loses `tpsl`.
 */
export async function overlayPlanPlatformLegs<
  R extends {
    exchangeAccountId: string;
    planOrderId: string;
    clientOrderId: string | null;
    data: PerpPlanOrder;
  },
>(rows: readonly R[]): Promise<R[]> {
  const candidates = rows.filter(
    (r) => (r.data.tpsl?.carrier ?? 'platform') === 'platform',
  );
  if (!candidates.length) return [...rows];
  const ledgers = await db.query.perpPlanOrderRequests.findMany({
    where: and(
      inArray(perpPlanOrderRequests.exchangeAccountId, [
        ...new Set(candidates.map((r) => r.exchangeAccountId)),
      ]),
      or(
        inArray(
          perpPlanOrderRequests.planOrderId,
          candidates.map((r) => r.planOrderId),
        ),
        inArray(
          perpPlanOrderRequests.clientOrderId,
          candidates.flatMap((r) => (r.clientOrderId ? [r.clientOrderId] : [])),
        ),
      ),
    ),
    columns: {
      id: true,
      exchangeAccountId: true,
      planOrderId: true,
      clientOrderId: true,
    },
  });
  if (!ledgers.length) return [...rows];
  const legs = await db.query.conditionalOrders.findMany({
    where: and(
      inArray(
        conditionalOrders.planRequestId,
        ledgers.map((l) => l.id),
      ),
      inArray(conditionalOrders.kind, ['tp', 'sl']),
      inArray(conditionalOrders.status, LIVE_LEG_STATUSES),
    ),
    columns: { id: true, planRequestId: true, spec: true },
  });
  return rows.map((r) => {
    if ((r.data.tpsl?.carrier ?? 'platform') !== 'platform') return r;
    const ledger = ledgers.find(
      (l) =>
        l.exchangeAccountId === r.exchangeAccountId &&
        (l.planOrderId === r.planOrderId ||
          l.clientOrderId === r.clientOrderId),
    );
    if (!ledger) return r;
    const live = liveViewLegs(
      legs.filter((l) => l.planRequestId === ledger.id),
    );
    // No platform leg was ever declared and none lives: nothing to overlay
    if (!live.length && !r.data.tpsl) return r;
    const { tpsl: prior, ...data } = r.data;
    return {
      ...r,
      data: live.length
        ? {
            ...data,
            tpsl: {
              ...(prior?.templateId ? { templateId: prior.templateId } : {}),
              ...(prior?.templateVersion !== undefined
                ? { templateVersion: prior.templateVersion }
                : {}),
              carrier: 'platform' as const,
              attached: live,
            },
          }
        : data,
    };
  });
}
