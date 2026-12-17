import type { Tx } from '@hoko/db';
import { schema } from '@hoko/db';
import type { ConditionalSpec, ExchangeId } from '@hoko/schemas';
import { and, eq, inArray } from 'drizzle-orm';

const { conditionalOrders } = schema;

/**
 * Transaction body for "cancel old legs + create new legs" — **the single
 * implementation**, now used by template propagation (the reshape branch);
 * api's per-order rebind shared it until #1492 stage 7 retired that route.
 *
 * The two chains each used to have their own copy: api's `rebindOrderTpsl`
 * (user switches strategy) and the propagation worker's
 * `applyPropagationItem` (template edited into a different shape, so the
 * whole group must be rebuilt). For correctness they must be identical —
 * **all or nothing**: each old leg is canceled with a revision + live-status
 * CAS, and any single miss rolls back the whole transaction. A miss means
 * "engine just advanced this leg"; half-canceled, half-created (old ones
 * canceled, new ones half-built on old anchors) is worse than not switching:
 * the user sees "rebound" while the protection is actually missing a leg.
 *
 * Drift between two copies has asymmetric cost: whichever omits the
 * `inArray(status, ['pending','active'])` condition will "cancel" legs that
 * already triggered on its chain, while the orders they placed are still
 * resting on the exchange.
 *
 * The transaction handle is passed in by the caller (the two sides have
 * different lock and transaction boundaries: api inside `withTpslLocks`, the
 * worker inside the injected `withLocks`); this function **is only the
 * transaction body** and touches neither locks nor attribution columns.
 */
export class LegCasConflict extends Error {
  constructor() {
    super('leg_cas_conflict');
    this.name = 'LegCasConflict';
  }
}

/**
 * Minimal shape of a live leg (each caller queries its own: api via
 * loadLegs, worker via FOR UPDATE)
 */
export interface RebindLegRow {
  id: string;
  revision: number;
}

export async function rebindLegsInTx(
  tx: Tx,
  args: {
    /**
     * Source opening order (new legs take ownership and contract info
     * entirely from it)
     */
    order: {
      id: string;
      userId: string;
      exchangeAccountId: string;
      exchange: ExchangeId;
      symbol: string;
    };
    /** Live legs to cancel (already queried by the caller under lock/tx) */
    legs: RebindLegRow[];
    /**
     * New leg specs (planning hits market data, so always computed outside
     * the transaction)
     */
    specs: ConditionalSpec[];
    /**
     * groupId of the new generation of legs: in-group linkage such as the
     * breakeven ratchet should only hold among legs of the same generation
     */
    groupId: string;
    /**
     * `error` attribution for old legs: rebind `template_rebound` /
     * propagation `template_edited_sync`
     */
    cancelReason: string;
    /**
     * Initial status of new legs: active if the source order already has
     * fills (otherwise it waits an extra checkActivation round)
     */
    legStatus: 'pending' | 'active';
    /**
     * Expiry cleanup (monitor reads expires_at to close untriggered legs as
     * expired)
     */
    expiresAt?: Date;
    /**
     * Generator for placement idempotency keys (api and engine each have
     * their own implementation)
     */
    newClientOrderId: () => string;
  },
): Promise<void> {
  // ① Cancel old legs: per-leg CAS (revision + live status). Any miss
  //    throws and the caller's transaction rolls back as a whole — skipping
  //    this leg and going on to create new legs is **not allowed**
  for (const leg of args.legs) {
    const [updated] = await tx
      .update(conditionalOrders)
      .set({
        status: 'canceled',
        error: args.cancelReason,
        revision: leg.revision + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(conditionalOrders.id, leg.id),
          eq(conditionalOrders.revision, leg.revision),
          inArray(conditionalOrders.status, ['pending', 'active']),
        ),
      )
      .returning({ id: conditionalOrders.id });
    if (!updated) throw new LegCasConflict();
  }
  // ② Create new legs. **state.manualOverrideFields starts empty by
  // construction** — rules changed, so old manual adjustments are void
  await tx.insert(conditionalOrders).values(
    args.specs.map((spec) => ({
      userId: args.order.userId,
      exchangeAccountId: args.order.exchangeAccountId,
      exchange: args.order.exchange,
      marketType: 'option' as const,
      symbol: args.order.symbol,
      kind: spec.kind,
      status: args.legStatus,
      sourceOrderId: args.order.id,
      groupId: args.groupId,
      clientOrderId: args.newClientOrderId(),
      spec,
      ...(args.expiresAt ? { expiresAt: args.expiresAt } : {}),
    })),
  );
}
