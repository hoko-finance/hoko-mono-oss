import { z } from 'zod';
import { positiveDecimal } from './common';
import { exchangeId, tradeAccountId } from './exchange';
import {
  perpPlanTriggerSource,
  perpSymbol,
  perpTpslCarrier,
  perpTrailCallback,
} from './perp';
import {
  perpProtectionExec,
  protectionIdempotencyKey,
  refinePerpProtectionLegShape,
} from './perp-protection-set';
import {
  protectionLegRef,
  protectionPlatformOrigin,
  protectionRemovalOf,
  protectionSetConflict,
  protectionSetReceiptOf,
} from './protection-set';

/**
 * The **in-flight protection set** (#1666, Discussion #1659): the TP/SL a
 * resting limit order or a not-yet-triggered plan order carries, edited as a
 * whole by `PUT /perps/orders/protection` — add legs, change them, remove
 * them, split a TP into tiers or merge tiers back, in one submission.
 *
 * ## How it differs from the position protection set
 * - **Size is a ratio of the source order** (`ratioPct`), not coins: before
 *   the fill the size to protect is unknown (a limit order may fill partly),
 *   and the platform legs this lands on are the order-attached kind whose
 *   base is the source order's filled quantity (`spec.baseQty` absent).
 * - **The request names every current leg**: each one is in `legs` (kept /
 *   changed) or in `remove`. A current leg named nowhere is `protection_stale`
 *   (the client didn't see it — e.g. a tier added elsewhere since). A resting
 *   order's set has exactly one editor (this, `/orders/tpsl` and the per-leg
 *   PATCH, all CAS / lock-guarded), so "full coverage" costs the client
 *   nothing and makes a blind retry after success fail as stale instead of
 *   placing the new legs twice.
 * - **Idempotency key (#1674)**: that stale guard alone made the retry of a
 *   submission that timed out but *did* go through read "changed elsewhere"
 *   — it was the user's own change, and the client couldn't tell the two
 *   apart. With `idempotencyKey` (same format as the position set's) a
 *   retry with the same key and content gets the first answer's receipt
 *   back (partial results such as `migrate_unknown` included; nothing
 *   re-runs, nothing new is placed); same key, other content → 409
 *   `idempotency_conflict`. Full coverage and the revision CAS stay: they
 *   guard against edits made elsewhere, the key against replays.
 *   **Optional for the transition only**: api ships before web, and the web
 *   in users' hands (PWA caches old bundles) doesn't send one — a missing
 *   key runs as before (no receipt; a blind retry fails stale). To be made
 *   required once the web that sends it is deployed and has had a release
 *   cycle to replace cached bundles.
 * - Existing native legs are identified by side (an order carries at most one
 *   attached TP and one SL), platform legs by conditional id + revision.
 */

export const perpInflightProtectionSource = z.discriminatedUnion('type', [
  z.strictObject({
    /** A resting limit order (`orders` row, `orderId` = exchange order id) */
    type: z.literal('order'),
    orderId: z.string().min(1).max(64),
  }),
  z.strictObject({
    /** A plan order that hasn't triggered (exchange plan order id) */
    type: z.literal('plan'),
    planOrderId: z.string().min(1).max(64),
  }),
]);
export type PerpInflightProtectionSource = z.infer<
  typeof perpInflightProtectionSource
>;

/**
 * CAS baseline of an attached native leg: what the client saw. Native legs
 * have no revision, so values are compared (same idea as the position set's
 * `perpProtectionNativeSeen`, minus quantity — attached legs always cover the
 * whole order)
 */
export const perpInflightNativeSeen = z.strictObject({
  triggerPrice: positiveDecimal,
  orderPrice: positiveDecimal.optional(),
  source: perpPlanTriggerSource.optional(),
});
export type PerpInflightNativeSeen = z.infer<typeof perpInflightNativeSeen>;

export const perpInflightExistingOrigin = z.discriminatedUnion('carrier', [
  z.strictObject({
    type: z.literal('existing'),
    /**
     * The exchange-native attached leg of the source order (OKX
     * attachAlgoOrds / Bitget preset); the leg is told by `side`
     */
    carrier: z.literal('native'),
    seen: perpInflightNativeSeen,
  }),
  protectionPlatformOrigin,
]);
export type PerpInflightExistingOrigin = z.infer<
  typeof perpInflightExistingOrigin
>;

export const perpInflightOrigin = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('new') }),
  perpInflightExistingOrigin,
]);
export type PerpInflightOrigin = z.infer<typeof perpInflightOrigin>;

export const perpInflightLeg = z
  .strictObject({
    ref: protectionLegRef,
    side: z.enum(['tp', 'sl']),
    kind: z.enum(['fixed', 'trailing']),
    /** Same meaning as the position set's `trigger` */
    trigger: positiveDecimal.optional(),
    callback: perpTrailCallback.optional(),
    /**
     * Share of the source order's filled size this leg closes, in percent
     * (0, 100]. A side's legs sum to at most 100
     */
    ratioPct: positiveDecimal.refine((v) => Number(v) <= 100, {
      message: '比例不能超过 100%',
    }),
    exec: perpProtectionExec,
    src: perpPlanTriggerSource,
    origin: perpInflightOrigin,
  })
  .superRefine(refinePerpProtectionLegShape);
export type PerpInflightLeg = z.infer<typeof perpInflightLeg>;

export const perpInflightRemoval = protectionRemovalOf(
  perpInflightExistingOrigin,
);
export type PerpInflightRemoval = z.infer<typeof perpInflightRemoval>;

/** Identity of one existing leg (duplicate checks and CAS matching) */
export function perpInflightExistingKey(
  origin: PerpInflightExistingOrigin,
  side: 'tp' | 'sl',
): string {
  return origin.carrier === 'native'
    ? `native:${side}`
    : `platform:${origin.conditionalId}`;
}

/** Ratios within this of 100 count as full (12-decimal splits of thirds) */
const RATIO_EPS = 1e-6;

export const perpInflightProtectionSetRequest = z
  .strictObject({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    source: perpInflightProtectionSource,
    legs: z.array(perpInflightLeg).max(32),
    remove: z.array(perpInflightRemoval).max(32).default([]),
    /**
     * Breakeven: after the first TP tier fills, raise the stops to entry ±
     * fees. Forces the platform carrier (native attachments can't rewrite
     * the SL). Required so every caller says it
     */
    breakeven: z.boolean(),
    /**
     * With `breakeven`: `'ladder'` (#2232) — each further TP fill moves the
     * stops to the previous TP's price (`ladderTarget`). Omitted = plain
     * breakeven, so builds that predate it keep their meaning.
     */
    breakevenMode: z.literal('ladder').optional(),
    /**
     * Idempotency key (#1674): same key + same content replays the stored
     * receipt; new platform legs' `client_ref` is derived from (key, leg
     * ref). Optional during the api → web rollout only (file header)
     */
    idempotencyKey: protectionIdempotencyKey.optional(),
  })
  .superRefine((req, ctx) => {
    const refs = new Set<string>();
    const existing = new Set<string>();
    const check = (
      ref: string,
      side: 'tp' | 'sl',
      origin: PerpInflightOrigin,
      path: (string | number)[],
    ) => {
      if (refs.has(ref)) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'ref'],
          message: `ref 重复：${ref}`,
        });
      }
      refs.add(ref);
      if (origin.type === 'new') return;
      const key = perpInflightExistingKey(origin, side);
      if (existing.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'origin'],
          message: '同一条已挂腿在请求里出现了两次',
        });
      }
      existing.add(key);
    };
    req.legs.forEach((l, i) => {
      check(l.ref, l.side, l.origin, ['legs', i]);
    });
    req.remove.forEach((r, i) => {
      check(r.ref, r.side, r.origin, ['remove', i]);
    });
    for (const side of ['tp', 'sl'] as const) {
      const sum = req.legs
        .filter((l) => l.side === side)
        .reduce((s, l) => s + Number(l.ratioPct), 0);
      if (sum > 100 + RATIO_EPS) {
        ctx.addIssue({
          code: 'custom',
          path: ['legs'],
          message: `${side === 'tp' ? '止盈' : '止损'}各档比例之和超过 100%`,
        });
      }
    }
  });
export type PerpInflightProtectionSetRequest = z.infer<
  typeof perpInflightProtectionSetRequest
>;
export type PerpInflightProtectionSetRequestInput = z.input<
  typeof perpInflightProtectionSetRequest
>;

/**
 * `targetCarrier`: `native` = the source order's attached legs, `platform` =
 * Hoko platform legs bound to the source order (activated by engine after
 * the fill). Receipt item `carrier` uses `exchange` for a native attached leg
 */
export const perpInflightProtectionSetReceipt = protectionSetReceiptOf(
  z.enum(['native', 'platform']),
);
export type PerpInflightProtectionSetReceipt = z.infer<
  typeof perpInflightProtectionSetReceipt
>;

export const perpInflightProtectionSetConflict = protectionSetConflict;

/**
 * Which carrier the in-flight set lands on — shared by the server and the
 * chart (#1667 previews "迁到 Hoko 承接" from it). The answer is for the whole
 * set (carrier exclusivity):
 *
 * - a current platform leg anywhere on the order keeps the set platform
 *   (**only native → platform**: going back has only risk);
 * - more than one leg on a side, or a leg closing less than the whole order
 *   (a tier), is staged → platform (attachments are whole-order, one per
 *   side);
 * - everything else goes through `perpTpslCarrier` — the repo's one carrier
 *   decision (breakeven / trailing / context can't carry native → platform).
 *
 * `nativeAvailable`: can this source carry native attachments at all (limit
 * order: `caps.orders.amendAttachedTpSl`; plan order:
 * `caps.conditional.amendAttachedTpSl`, false on Bitget).
 */
export function perpInflightTargetCarrier(args: {
  legs: readonly Pick<
    PerpInflightLeg,
    'side' | 'kind' | 'ratioPct' | 'origin'
  >[];
  breakeven: boolean;
  nativeAvailable: boolean;
  /** The source order has a live platform leg right now */
  currentPlatform: boolean;
}): 'native' | 'platform' {
  if (args.currentPlatform) return 'platform';
  for (const side of ['tp', 'sl'] as const) {
    const same = args.legs.filter((l) => l.side === side);
    if (same.length > 1) return 'platform';
    if (same.some((l) => Number(l.ratioPct) < 100 - RATIO_EPS)) {
      return 'platform';
    }
  }
  return perpTpslCarrier({
    nativeAvailable: args.nativeAvailable,
    breakeven: args.breakeven,
    legs: args.legs.map((l) => ({
      kind: l.kind,
      origin:
        l.origin.type === 'new'
          ? { type: 'new' as const }
          : {
              type: 'existing' as const,
              carrier:
                l.origin.carrier === 'native'
                  ? ('exchange' as const)
                  : ('platform' as const),
            },
    })),
  });
}
