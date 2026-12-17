import { z } from 'zod';
import { type BreakevenBlocker, breakevenBlocker } from './rules-check';

/**
 * The carrier- and market-neutral half of a position's **protection set**
 * (#1492): the pieces the perp editor (`PUT /perps/positions/protection`,
 * `perp-protection-set.ts`) and the option editor that follows it share —
 * platform-leg CAS baseline, removal, receipt and 409 body.
 *
 * Why a separate file instead of the option endpoint importing the perp
 * names: the option editor is platform-carrier only, and its request /
 * receipt must not drift from the perp one in the parts both have (a
 * receipt item the web reads one way for perps and another for options is
 * the kind of split #1493 exists to remove). The perp module keeps its
 * public names as aliases of these, so the perp wire format and the web's
 * types are unchanged.
 *
 * What stays in the perp file: the native carriers' CAS baseline (it carries
 * a perp trigger source), the existing-origin union, the leg shape (perp
 * trigger sources, trailing callbacks) and the target-carrier decision.
 */

/**
 * Where a leg rests (a read-only established fact; new legs' carrier is
 * decided by the server). `exchange` / `plan` are the perp native carriers;
 * a platform-only editor simply never reports them.
 */
export const protectionCarrier = z.enum(['exchange', 'plan', 'platform']);
export type ProtectionCarrier = z.infer<typeof protectionCarrier>;

/**
 * CAS baseline of platform legs: the conditional order row's revision (the
 * same number as the amend dialog's expectedRevision)
 */
export const protectionPlatformSeen = z.strictObject({
  revision: z.number().int().nonnegative(),
});
export type ProtectionPlatformSeen = z.infer<typeof protectionPlatformSeen>;

/** Identity of an existing platform leg (engine conditional order) */
export const protectionPlatformOrigin = z.strictObject({
  type: z.literal('existing'),
  /** Platform leg (`p.platformTpsl`, engine conditional order) */
  carrier: z.literal('platform'),
  conditionalId: z.uuid(),
  seen: protectionPlatformSeen,
});
export type ProtectionPlatformOrigin = z.infer<typeof protectionPlatformOrigin>;

/**
 * Name the client gives each leg, used to match receipt rows one by one;
 * unique within a request
 */
export const protectionLegRef = z.string().min(1).max(64);

/**
 * Existing legs named for removal (with CAS baseline; side is for receipt
 * text and, on perps, canceling one leg of an OKX oco order). A factory over
 * the origin schema because the set of carriers a leg can be removed from is
 * the endpoint's: three on perps, platform only on options.
 */
export function protectionRemovalOf<O extends z.ZodType>(origin: O) {
  return z.strictObject({
    ref: protectionLegRef,
    side: z.enum(['tp', 'sl']),
    origin,
  });
}

/**
 * Result of each leg.
 * - `kept`: existing leg whose target matches current state, untouched;
 * - `placed`: newly placed;
 * - `amended`: amended via the carrier's existing amend path;
 * - `migrated`: native leg migrated to platform (place the replacement first,
 *   then cancel the original);
 * - `canceled`: canceled.
 */
export const protectionAction = z.enum([
  'kept',
  'placed',
  'amended',
  'migrated',
  'canceled',
]);
export type ProtectionAction = z.infer<typeof protectionAction>;

export const protectionReceiptItem = z.object({
  ref: z.string(),
  action: protectionAction,
  ok: z.boolean(),
  /**
   * Stable short code of the failure reason. `migrate_failed` = canceling the
   * native leg failed during migration, the replacement was withdrawn, and
   * the native leg is still there; `migrate_unknown` = that cancel's outcome
   * is unknown and the native leg couldn't be read back, so the replacement
   * was kept (with `ackUnknown`, #1553); `skipped_after_failure` = a cancel
   * step stopped after an earlier step failed, per "add before remove".
   */
  error: z.string().optional(),
  /**
   * Outcome unknown (accepted ≠ filled): the exchange may have accepted it;
   * retries converge via the idempotency key, so it must not be printed as
   * "rejected"
   */
  ackUnknown: z.boolean().optional(),
  /**
   * Carrier after landing (the carrier for placed / migrated; kept / amended
   * keep the original)
   */
  carrier: protectionCarrier.optional(),
  /**
   * Order id after landing: platform leg = conditionalId, plan order =
   * planOrderId, attached = orderId
   */
  id: z.string().optional(),
});
export type ProtectionReceiptItem = z.infer<typeof protectionReceiptItem>;

/**
 * The receipt of one protection-set request. A factory over the target
 * carrier enum because that is the one field whose domain differs per
 * endpoint (perps decide between plan orders and the platform; a
 * platform-only editor has a single value) — everything else is shared.
 */
export function protectionSetReceiptOf<T extends z.ZodEnum>(targetCarrier: T) {
  return z.object({
    /** All items ok */
    ok: z.boolean(),
    /**
     * Target carrier of new legs and migration replacements (decided by the
     * server). Meaningless for a request that only removes legs (`legs`
     * empty): nothing lands on any carrier, and the value says nothing about
     * where the removed or remaining legs are (#1596)
     */
    targetCarrier,
    /**
     * Position group id of the platform legs (omitted without platform legs)
     */
    groupId: z.uuid().optional(),
    items: z.array(protectionReceiptItem),
  });
}

/**
 * 409 error body: `protection_stale` = a named leg's current state differs
 * from `seen` (changed elsewhere); `gone` lists refs of named legs that no
 * longer exist. Both require the frontend to refresh and redo; no automatic
 * retry.
 */
export const protectionSetConflict = z.object({
  error: z.literal('protection_stale'),
  /** Legs whose current state differs from seen */
  stale: z.array(z.string()).default([]),
  /** Legs that no longer exist */
  gone: z.array(z.string()).default([]),
});
export type ProtectionSetConflict = z.infer<typeof protectionSetConflict>;

/**
 * When breakeven holds (decision D3): the criterion itself is
 * `breakevenBlocker` in `rules-check.ts` (the single definition in the
 * repo, #974); only the protection-set-side name (coin quantity / position
 * size basis) is kept here. Shared by frontend and backend: the frontend uses
 * it to decide whether the checkbox is checkable and which tooltip to show,
 * the server uses it as a backstop validation.
 */
export type ProtectionBreakevenBlocker = BreakevenBlocker;
export const protectionBreakevenBlocker = breakevenBlocker;
