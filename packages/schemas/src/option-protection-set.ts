import { z } from 'zod';
import { decimal, positiveDecimal } from './common';
import { exchangeId, tradeAccountId } from './exchange';
import { isPremiumAxisSource } from './option-source';
import {
  protectionBreakevenBlocker,
  protectionLegRef,
  protectionPlatformOrigin,
  protectionRemovalOf,
  protectionSetConflict,
  protectionSetReceiptOf,
} from './protection-set';
import { CALLBACK_PCT_MESSAGE, isValidCallbackPct } from './rules-schema';
import { PERP_RULES_MAX_STAGES } from './rules-shape';
import { templateTriggerPriceSource } from './tpsl-template';

/**
 * The **protection set** of an option position (#1492): every TP / SL leg
 * protecting one (account, contract) long position, edited as a whole and
 * applied in one orchestration by `PUT /options/positions/protection`.
 *
 * The wire shape follows the perp editor (`perp-protection-set.ts`) on
 * purpose — the web edits both through one list — with three differences
 * that come from what an option leg is:
 *
 * - **Platform carrier only.** Option TP / SL legs have only ever been
 *   engine conditional orders (no exchange-side plan order we could amend),
 *   so an existing leg can only be named as a platform leg; a native origin
 *   is rejected here, at the schema layer, rather than reaching the server
 *   as "not found".
 * - **Trigger source is the option one** (premium axis or a cross-contract
 *   price: underlying / spot / perp / perp_mark), per leg. The trigger price
 *   is on that source's axis: a premium for `premium` / `premium_last`, a USD
 *   level for the others.
 * - **Execution is what option legs support today**: market, or limit with a
 *   concession **percentage** off the trigger price (`limitOffsetPct`, the
 *   planner's only option limit form); trailing legs execute at market and
 *   trail by a ratio only (the option planner rejects an absolute-distance
 *   callback, `spread_callback_unsupported`).
 *
 * Semantics are the perp editor's: `legs` are the target legs (new + kept /
 * changed existing), `remove` names existing legs to cancel, and an existing
 * leg in neither is left untouched. Each existing leg carries `seen.revision`
 * (CAS); a mismatch 409s the whole request.
 */

/** Same enum as the template layer (`OptionTriggerPriceSource`) */
export const optionProtectionTriggerSource = templateTriggerPriceSource;
export type OptionProtectionTriggerSource = z.infer<
  typeof optionProtectionTriggerSource
>;

/**
 * Identity of an existing option leg: a platform leg only (see file header)
 */
export const optionProtectionExistingOrigin = protectionPlatformOrigin;
export type OptionProtectionExistingOrigin = z.infer<
  typeof optionProtectionExistingOrigin
>;

export const optionProtectionOrigin = z.discriminatedUnion('type', [
  // strictObject: a `new` leg carrying seen must be rejected (same reason as
  // the perp origin)
  z.strictObject({ type: z.literal('new') }),
  optionProtectionExistingOrigin,
]);
export type OptionProtectionOrigin = z.infer<typeof optionProtectionOrigin>;

/**
 * Limit concession % off the trigger price: [0, 100), the rule list's own
 * bound (=100 would push the order price to 0)
 */
const offsetPct = decimal.refine((v) => Number(v) >= 0 && Number(v) < 100, {
  message: '限价偏移需在 0% 与 100% 之间（不含 100）',
});

/**
 * Execution after trigger. strictObject: `market` carrying an offset must be
 * rejected, otherwise the offset the user typed is silently dropped.
 * `limit` without `offsetPct` places at the trigger price.
 */
export const optionProtectionExec = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('market') }),
  z.strictObject({ type: z.literal('limit'), offsetPct: offsetPct.optional() }),
]);
export type OptionProtectionExec = z.infer<typeof optionProtectionExec>;

/**
 * Trailing callback: ratio only (same shape as the perp `pct` member, so the
 * web sends one form; the `abs` member is deliberately absent)
 */
export const optionProtectionCallback = z.strictObject({
  type: z.literal('pct'),
  value: positiveDecimal.refine((v) => isValidCallbackPct(Number(v)), {
    message: CALLBACK_PCT_MESSAGE,
  }),
});

export const optionProtectionLeg = z
  .strictObject({
    ref: protectionLegRef,
    side: z.enum(['tp', 'sl']),
    kind: z.enum(['fixed', 'trailing']),
    /**
     * Absolute trigger price on the source's axis. Required for fixed; for a
     * trailing TP = the activation price (required); a **new** trailing SL
     * must not carry it — it tracks from the anchor (#734), activation and
     * hard stop derived by the server. An existing trailing SL may carry its
     * activation price as is.
     */
    trigger: positiveDecimal.optional(),
    /** Retracement (trailing only) */
    callback: optionProtectionCallback.optional(),
    /** Close quantity (base, the position's unit) */
    qty: positiveDecimal,
    exec: optionProtectionExec,
    /** Trigger price source, per leg */
    src: optionProtectionTriggerSource,
    origin: optionProtectionOrigin,
  })
  .superRefine((leg, ctx) => {
    const isNew = leg.origin.type === 'new';
    if (leg.kind === 'fixed') {
      if (leg.trigger === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['trigger'],
          message: '固定腿必须给触发价',
        });
      }
      if (leg.callback !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['callback'],
          message: '回撤幅度只给移动腿',
        });
      }
      return;
    }
    if (leg.callback === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['callback'],
        message: '移动腿必须给回撤幅度',
      });
    }
    // The option planner executes trailing legs at market only (IOC sweep
    // once the retracement hits)
    if (leg.exec.type !== 'market') {
      ctx.addIssue({
        code: 'custom',
        path: ['exec'],
        message: '期权移动腿触发后按市价执行',
      });
    }
    if (leg.side === 'tp' && leg.trigger === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['trigger'],
        message: '移动止盈必须给激活价',
      });
    }
    if (leg.side === 'sl' && isNew && leg.trigger !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['trigger'],
        message: '移动止损开仓即跟踪，不填激活价',
      });
    }
  });
export type OptionProtectionLeg = z.infer<typeof optionProtectionLeg>;

/** Existing platform legs named for removal (with CAS baseline) */
export const optionProtectionRemoval = protectionRemovalOf(
  optionProtectionExistingOrigin,
);
export type OptionProtectionRemoval = z.infer<typeof optionProtectionRemoval>;

/** Identity key of an existing option leg (CAS matching, duplicate checks) */
export function optionProtectionExistingKey(
  origin: OptionProtectionExistingOrigin,
): string {
  return `platform:${origin.conditionalId}`;
}

export const optionProtectionSetRequest = z
  .strictObject({
    exchange: exchangeId,
    accountId: tradeAccountId,
    /** Option contract (unified symbol) */
    symbol: z.string().min(1).max(64),
    legs: z.array(optionProtectionLeg).max(32),
    remove: z.array(optionProtectionRemoval).max(32).default([]),
    /**
     * Breakeven (set-level): after the first TP fills, raise the group's
     * stops to the entry premium ± fees. Needs every stop on the premium axis
     * (the ratchet moves a premium line). Written onto the stops this request
     * sends; with `legs` empty (removals only) it is ignored — the backstop
     * is recomputed from each remaining stop's own flag (#1548), never
     * switched off by this value (#1596). Still required, as on perps
     */
    breakeven: z.boolean(),
    /**
     * Idempotency key (required in the body, same reason as the perp editor:
     * one submission writes several legs, and retries must converge)
     */
    idempotencyKey: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .superRefine((req, ctx) => {
    const refs = new Set<string>();
    const existing = new Set<string>();
    const check = (
      ref: string,
      origin: OptionProtectionOrigin,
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
      const key = optionProtectionExistingKey(origin);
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
      check(l.ref, l.origin, ['legs', i]);
    });
    req.remove.forEach((r, i) => {
      check(r.ref, r.origin, ['remove', i]);
    });
  });
export type OptionProtectionSetRequest = z.infer<
  typeof optionProtectionSetRequest
>;
export type OptionProtectionSetRequestInput = z.input<
  typeof optionProtectionSetRequest
>;

/** New legs always land on the platform: the target carrier has one value */
export const optionProtectionSetReceipt = protectionSetReceiptOf(
  z.enum(['platform']),
);
export type OptionProtectionSetReceipt = z.infer<
  typeof optionProtectionSetReceipt
>;

export const optionProtectionSetConflict = protectionSetConflict;

const FULL_TOL = 1e-9;

/** The leg fields the set's shape rules read (drafts can be fed directly) */
export type OptionProtectionShapeLeg = Pick<
  OptionProtectionLeg,
  'side' | 'kind' | 'qty' | 'src'
> & {
  exec: { type: OptionProtectionExec['type'] };
  /**
   * Does this submission place the leg or change what it is (#1543)? Only
   * such legs are held to the shape rules; a live leg sent back as it is
   * passes whatever shape it has. Absent = touched (judged), so callers that
   * judge a set of new legs needn't say anything.
   *
   * Why: the shapes are the editor's (and the option planner's) policy for
   * what it **builds**, not what engine can run. A long built by several
   * opening orders, each with its own TP / SL, reaches the editor as one
   * position whose stops are several partial limit stops
   * (`staged_limit_unsupported`) or several trailing stops
   * (`multiple_trailing`) — legal on the per-order path, and engine sizes
   * them leg by leg (a stage closes `ratioPct` of the base whatever its
   * kind or execution). Judging them as a whole refused every submit on such
   * a position, even "cancel one TP row", which on the per-order dialog was
   * one click (a regression once #1530 / #1540 routed those rows here).
   * Who decides "touched": the web from draft vs seed
   * (`optionDraftChanged`), the api from leg vs stored row
   * (`optionLegEdited`) — the same visible fields on both sides.
   */
  touched?: boolean;
};

/**
 * Shape rules of an option protection set, judged on the set as submitted
 * against the live position size. Returns the refusal code the endpoint
 * answers with (422), or undefined.
 *
 * One definition for both sides of the wire (#1492 phase 5): the server
 * judges the request with it (`validateOptionSet`), and the web editor runs
 * the same function on its drafts so a set the server would refuse is
 * explained in place instead of after a round trip. A second copy in the web
 * would drift the first time a rule changes.
 *
 * They are the option planner's side rules (`sideShape` in
 * planners/rules.ts) restated for coin quantities, because the editor plans
 * each leg on its own and the planner never sees the set:
 *
 * - one trigger source per side (`mixed_trigger_sources`): stage order
 *   ("which TP fills first", read by the breakeven ratchet and staged
 *   reaping) is distance on one axis; a premium stage and an underlying
 *   stage have no common distance;
 * - at most one trailing leg per side (`multiple_trailing`);
 * - the stop side is single-kind (`mixed_kinds`, as the option planner);
 * - a trailing stop closes the whole position, and a trailing TP closes
 *   part of it only as the tail after fixed stages (`partial_ratio`);
 * - a stop closing part of the position is a stage, and stop stages are
 *   market (`staged_limit_unsupported`): a limit that can't keep up with an
 *   adverse move is a protection failure;
 * - at most `PERP_RULES_MAX_STAGES` fixed legs per side (`too_many_stages`);
 * - breakeven: the shared blocker (D3), and every stop on the premium axis
 *   (`breakeven_requires_premium`): the ratchet raises a premium line (with
 *   no stop, #1645, the backstop watches the premium itself);
 * - no leg larger than the position (`qty_exceeds_position`).
 *
 * The side rules (source through stages) bind a breach only when a touched
 * leg takes part in it (#1543, see `OptionProtectionShapeLeg.touched`); the
 * size and breakeven rules judge the whole set, since breakeven is a switch
 * this submission sets for every leg.
 */
export function optionProtectionSetError(
  set: { legs: readonly OptionProtectionShapeLeg[]; breakeven: boolean },
  positionQty: number,
  /**
   * A TP of this position already filled (#1539 re-review B; api
   * `positionTpAlreadyFilled`, web the views' `breakevenTpFilled`): the
   * breakeven blocker's TP rules no longer apply (`breakevenBlocker`)
   */
  facts: { tpFilled: boolean },
): string | undefined {
  const tol = Math.max(1e-12, positionQty * FULL_TOL);
  if (set.legs.some((l) => Number(l.qty) > positionQty + tol)) {
    return 'qty_exceeds_position';
  }
  if (set.breakeven) {
    const blocker = protectionBreakevenBlocker(set.legs, String(positionQty), {
      tpFilled: facts.tpFilled,
    });
    if (blocker === 'no_take_profit') return 'breakeven_without_tp';
    if (blocker === 'tp_closes_all') return 'breakeven_tp_closes_all';
    if (set.legs.some((l) => l.side === 'sl' && !isPremiumAxisSource(l.src))) {
      return 'breakeven_requires_premium';
    }
  }
  const full = (l: OptionProtectionShapeLeg) =>
    Number(l.qty) >= positionQty - tol;
  // #1543: a rule refuses the set only when a leg this submission places or
  // changes takes part in the breach (see `touched`): a breach made of
  // untouched live legs alone passes as it is
  const touched = (l: OptionProtectionShapeLeg) => l.touched !== false;
  for (const side of ['tp', 'sl'] as const) {
    const legs = set.legs.filter((l) => l.side === side);
    if (
      legs.some((l) => touched(l) && legs.some((other) => other.src !== l.src))
    ) {
      return 'mixed_trigger_sources';
    }
    const trailing = legs.filter((l) => l.kind === 'trailing');
    const fixed = legs.filter((l) => l.kind === 'fixed');
    if (trailing.length > 1 && trailing.some(touched)) {
      return 'multiple_trailing';
    }
    if (
      side === 'sl' &&
      trailing.length &&
      fixed.length &&
      legs.some(touched)
    ) {
      return 'mixed_kinds';
    }
    if (
      trailing.some(
        (t) => touched(t) && !full(t) && (side === 'sl' || !fixed.length),
      )
    ) {
      return 'partial_ratio';
    }
    if (fixed.length > PERP_RULES_MAX_STAGES && fixed.some(touched)) {
      return 'too_many_stages';
    }
    if (
      side === 'sl' &&
      fixed.some((l) => touched(l) && !full(l) && l.exec.type !== 'market')
    ) {
      return 'staged_limit_unsupported';
    }
  }
  return undefined;
}
