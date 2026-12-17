import { z } from 'zod';
import { positiveDecimal } from './common';
import { exchangeId, tradeAccountId } from './exchange';
import {
  perpMarginMode,
  perpPlanTriggerSource,
  perpSymbol,
  perpTpslCarrier,
  perpTrailCallback,
} from './perp';
import {
  protectionAction,
  protectionBreakevenBlocker,
  protectionCarrier,
  protectionLegRef,
  protectionPlatformOrigin,
  protectionPlatformSeen,
  protectionReceiptItem,
  protectionRemovalOf,
  protectionSetConflict,
  protectionSetReceiptOf,
} from './protection-set';
import {
  type BreakevenBlocker,
  type LadderBlocker,
  ladderBlocker,
} from './rules-check';

/**
 * The **protection set** of a perp position (#954, "Perp Position
 * Protection Set Plan" §3.1 / §3.3): all protection legs currently in effect
 * on one position (account + contract + side + margin mode), edited as a
 * whole via "修改止盈止损 › 清单" (Edit TP/SL › List) and applied in one
 * orchestration by `PUT /perps/positions/protection`.
 *
 * ## Why not reuse existing shapes
 * - `positionTpslLeg` / `platformTpslLeg` are **read-side snapshots** (what
 *   rests on the exchange right now), carry no CAS baseline, and can't
 *   express "add a new one".
 * - Rules in `rules-schema` use the **strategy basis**: relative sizes,
 *   ratios, anchored per lot — designed for "positions that don't exist yet"
 *   (the fill price isn't known before placing). For an existing position,
 *   users want absolute trigger prices, coin quantities and absolute order
 *   prices (plan §0 item 2: the user enters 68 000, and a multi-lot position
 *   places 67 980 / 68 020 — exactly what borrowing the strategy basis led
 *   to).
 *
 * ## Request semantics: target + explicit removal, not "full replacement"
 * `legs` are the **target legs** the user wants (new ones + kept / modified
 * existing legs), and `remove` are existing legs the user explicitly names
 * for removal. **Existing legs appearing in neither are left untouched** —
 * not read as "absent from the request = remove": legs placed elsewhere
 * after the client opened the dialog were never seen by the client, and full
 * replacement would silently remove them.
 *
 * ## CAS (plan §3.3 step 1, risk table "CAS too strict")
 * Each existing leg carries `seen`: the value seen when opening. The server
 * compares only legs **named to change / remove / migrate**; a mismatch
 * 409s the whole request with `protection_stale`; a named leg that's gone →
 * 409 with `gone`.
 *
 * The carrier-neutral pieces (platform CAS baseline, removal, receipt, 409
 * body) live in `protection-set.ts` since #1492, shared with the option
 * editor; the perp names below are aliases, so this wire format is unchanged.
 */

/**
 * The leg's carrier (a read-only established fact; new legs' carrier is
 * decided by the server per D2)
 */
export const perpProtectionCarrier = protectionCarrier;
export type PerpProtectionCarrier = z.infer<typeof perpProtectionCarrier>;

/**
 * CAS baseline of native legs (attached / plan orders): the values seen when
 * opening the dialog.
 *
 * Native legs have no revision on the exchange, so only values can be
 * compared. Only fields "the user can change, and which, if changed
 * elsewhere, would make this submission mean something else" are included;
 * `quantity` omitted = the exchange expresses it as "whole position"
 * (Bitget's attached preset legs), and it matches only when both sides omit
 * it.
 */
export const perpProtectionNativeSeen = z.strictObject({
  triggerPrice: positiveDecimal,
  quantity: positiveDecimal.optional(),
  orderPrice: positiveDecimal.optional(),
  source: perpPlanTriggerSource.optional(),
});
export type PerpProtectionNativeSeen = z.infer<typeof perpProtectionNativeSeen>;

/** CAS baseline of platform legs (the row's revision; protection-set.ts) */
export const perpProtectionPlatformSeen = protectionPlatformSeen;

const orderIdString = z.string().min(1).max(64);

/**
 * Identity of an existing leg. The id field name is fixed per carrier rather
 * than one `id: string`: the three carriers' ids come from three different
 * tables / APIs; merged into one field, when the frontend sends a
 * planOrderId as a conditionalId the server can only report "not found",
 * instead of saying at the schema layer what's wrong.
 */
export const perpProtectionExistingOrigin = z.discriminatedUnion('carrier', [
  z.strictObject({
    type: z.literal('existing'),
    /**
     * Exchange attached (`p.tpsl`, OKX oco / Bitget preset); both legs share
     * one orderId, told apart by leg.side
     */
    carrier: z.literal('exchange'),
    orderId: orderIdString,
    seen: perpProtectionNativeSeen,
  }),
  z.strictObject({
    type: z.literal('existing'),
    /** Plan order (`p.planTpsl`) */
    carrier: z.literal('plan'),
    planOrderId: orderIdString,
    seen: perpProtectionNativeSeen,
  }),
  protectionPlatformOrigin,
]);
export type PerpProtectionExistingOrigin = z.infer<
  typeof perpProtectionExistingOrigin
>;

export const perpProtectionOrigin = z.discriminatedUnion('type', [
  // strictObject: a `new` leg carrying seen must be rejected — the combined
  // form would be silently treated as a new leg, and the user who thinks
  // they're changing an existing leg ends up with one more placed
  z.strictObject({ type: z.literal('new') }),
  perpProtectionExistingOrigin,
]);
export type PerpProtectionOrigin = z.infer<typeof perpProtectionOrigin>;

/**
 * Execution after trigger.
 *
 * - `limit` carries an **absolute order price**: the fixed-leg basis (4c
 *   handoff: rules on a position are absolute price levels). For platform
 *   legs the server converts it to `limitOffsetAbs` (order price minus
 *   trigger price) stored in spec.
 * - `limit_offset` carries an absolute concession: **trailing legs only** —
 *   a trailing leg's trigger price moves with the market, so an absolute
 *   order price is meaningless; one can only say "how much to concede from
 *   the trigger price after triggering".
 * strictObject: `market` with a price must be rejected, otherwise the price
 * the user entered is silently dropped.
 */
export const perpProtectionExec = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('market') }),
  z.strictObject({ type: z.literal('limit'), price: positiveDecimal }),
  z.strictObject({
    type: z.literal('limit_offset'),
    offsetAbs: positiveDecimal,
  }),
]);
export type PerpProtectionExec = z.infer<typeof perpProtectionExec>;

/**
 * Name the client gives each leg, used to match receipt rows one by one;
 * unique within a request
 */
const legRef = protectionLegRef;

/**
 * The shape rules of one protection leg (fixed vs trailing: which of trigger /
 * callback / exec it carries). Shared with the in-flight protection set
 * (`perp-inflight-protection-set.ts`, #1666), whose legs differ only in size
 * (ratio of the source order instead of coins) and in the existing-leg
 * identity — the rules about what a fixed or a trailing leg may carry are the
 * same, and two copies would drift.
 */
export function refinePerpProtectionLegShape(
  leg: {
    side: 'tp' | 'sl';
    kind: 'fixed' | 'trailing';
    trigger?: string | undefined;
    callback?: unknown;
    exec: PerpProtectionExec;
    origin: { type: 'new' | 'existing' };
  },
  ctx: z.RefinementCtx,
): void {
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
    if (leg.exec.type === 'limit_offset') {
      ctx.addIssue({
        code: 'custom',
        path: ['exec'],
        message: '固定腿的限价执行填绝对委托价',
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
  if (leg.exec.type === 'limit') {
    ctx.addIssue({
      code: 'custom',
      path: ['exec'],
      message: '移动腿的触发价随行情走，限价执行填最大滑点而不是绝对委托价',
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
}

export const perpProtectionLeg = z
  .strictObject({
    ref: legRef,
    side: z.enum(['tp', 'sl']),
    kind: z.enum(['fixed', 'trailing']),
    /**
     * Absolute trigger price. Required for fixed; for trailing TP = the
     * **activation price** (required); new trailing SL legs **must not carry
     * it** — they track from entry (#698), with activation price and hard
     * stop derived by the server from the entry price. Existing trailing SL
     * legs may carry it (legacy standalone trailing orders may have an
     * activation price), expressing it as is.
     */
    trigger: positiveDecimal.optional(),
    /** Retracement size (trailing only) */
    callback: perpTrailCallback.optional(),
    /** Close quantity (base coin quantity) */
    qty: positiveDecimal,
    exec: perpProtectionExec,
    /**
     * Trigger price source, **per leg** (not via a template, not bound by the
     * "one source per strategy" constraint)
     */
    src: perpPlanTriggerSource,
    origin: perpProtectionOrigin,
  })
  .superRefine(refinePerpProtectionLegShape);
export type PerpProtectionLeg = z.infer<typeof perpProtectionLeg>;

/**
 * Existing legs named for removal (with CAS baseline; side is for receipt
 * text and canceling one leg of an OKX oco order)
 */
export const perpProtectionRemoval = protectionRemovalOf(
  perpProtectionExistingOrigin,
);
export type PerpProtectionRemoval = z.infer<typeof perpProtectionRemoval>;

/**
 * Identity key of one existing leg (carrier + id + leg side); for duplicate
 * checks and CAS matching
 */
export function perpProtectionExistingKey(
  origin: PerpProtectionExistingOrigin,
  side: 'tp' | 'sl',
): string {
  switch (origin.carrier) {
    case 'exchange':
      // OKX oco: one order's two legs share an orderId, so the leg side is
      // needed to identify a single leg
      return `exchange:${origin.orderId}:${side}`;
    case 'plan':
      return `plan:${origin.planOrderId}`;
    case 'platform':
      return `platform:${origin.conditionalId}`;
  }
}

/**
 * Idempotency key of a protection-set submission (the position set here, the
 * in-flight set in `perp-inflight-protection-set.ts`): one format for both,
 * in the body. Each confirmation is a new key; a retry of the same
 * submission (timeout, outcome unknown) reuses it and gets the first
 * answer's receipt back
 */
export const protectionIdempotencyKey = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export const perpProtectionSetRequest = z
  .strictObject({
    exchange: exchangeId,
    accountId: tradeAccountId,
    symbol: perpSymbol,
    /** Identifies which side in hedge mode; may be omitted in net mode */
    positionSide: z.enum(['long', 'short']).optional(),
    /**
     * The same contract and side can hold both cross and isolated positions;
     * required when both exist
     */
    marginMode: perpMarginMode.optional(),
    legs: z.array(perpProtectionLeg).max(32),
    remove: z.array(perpProtectionRemoval).max(32).default([]),
    /**
     * Breakeven (set-level): after the first TP stage fills, raise the
     * same-group SL to entry price ± fee rate. Written onto the stops this
     * request sends; with `legs` empty (removals only) it is ignored — the
     * backstop is recomputed from each remaining stop's own flag (#1548),
     * never switched off by this value (#1596). Still required, so every
     * caller says it
     */
    breakeven: z.boolean(),
    /**
     * With `breakeven`: `'ladder'` (#2232) — each further TP fill moves the
     * stops to the previous TP's price (`ladderTarget`). Omitted = plain
     * breakeven, so builds that predate it keep their meaning.
     */
    breakevenMode: z.literal('ladder').optional(),
    /**
     * Idempotency key: replaying the same key returns the previous receipt;
     * each new leg's exchange idempotency key is derived from
     * (idempotencyKey, leg index). In the body rather than an Idempotency-Key
     * header: this endpoint **must** carry a key (one submission may place
     * several orders, and non-converging retries mean duplicate protection).
     */
    idempotencyKey: protectionIdempotencyKey,
  })
  .superRefine((req, ctx) => {
    const refs = new Set<string>();
    const existing = new Set<string>();
    const check = (
      ref: string,
      side: 'tp' | 'sl',
      origin: PerpProtectionOrigin,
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
      const key = perpProtectionExistingKey(origin, side);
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
  });
export type PerpProtectionSetRequest = z.infer<typeof perpProtectionSetRequest>;
export type PerpProtectionSetRequestInput = z.input<
  typeof perpProtectionSetRequest
>;

/** Result of each leg (`protectionAction` in protection-set.ts) */
export const perpProtectionAction = protectionAction;
export type PerpProtectionAction = z.infer<typeof perpProtectionAction>;

export const perpProtectionReceiptItem = protectionReceiptItem;
export type PerpProtectionReceiptItem = z.infer<
  typeof perpProtectionReceiptItem
>;

/**
 * `targetCarrier` is plan or platform: new legs and migration replacements
 * land on one of them (decided by the server per D2)
 */
export const perpProtectionSetReceipt = protectionSetReceiptOf(
  z.enum(['plan', 'platform']),
);
export type PerpProtectionSetReceipt = z.infer<typeof perpProtectionSetReceipt>;

export const perpProtectionSetConflict = protectionSetConflict;
export type PerpProtectionSetConflict = z.infer<
  typeof perpProtectionSetConflict
>;

/**
 * When breakeven holds (decision D3): an alias of
 * `protectionBreakevenBlocker`, which names the single criterion
 * `breakevenBlocker` in `rules-check.ts` (#974)
 */
export type PerpProtectionBreakevenBlocker = BreakevenBlocker;
export const perpProtectionBreakevenBlocker = protectionBreakevenBlocker;

/**
 * When the breakeven ladder (#2232) holds for a protection set: the one
 * criterion `ladderBlocker` (rules-check.ts) on the set's legs, coin
 * quantities against the position size. `filledRungs` = rungs that already
 * filled (api `positionLadderRungsFor`; web counts the views' carried
 * rungs). Run after the breakeven blocker passed.
 */
export function perpProtectionLadderBlocker(
  legs: readonly Pick<PerpProtectionLeg, 'side' | 'kind' | 'qty'>[],
  total: string,
  opts: { filledRungs?: number } = {},
): LadderBlocker | null {
  return ladderBlocker(
    legs.map((l) => ({ side: l.side, qty: l.qty, fixed: l.kind === 'fixed' })),
    total,
    opts,
  );
}

/**
 * Which carrier new legs and migration replacements land on (decision D2).
 * Platform needed ⇔ breakeven, a live backstop with a job, any trailing leg,
 * the account can't place reduce-only plan orders (#718) while new legs are
 * placed, or a platform leg among kept existing legs; otherwise native plan
 * orders.
 *
 * A thin wrapper (#1477): the decision itself is `perpTpslCarrier` in
 * `perp.ts`, the one place in the repo that answers "does this set need the
 * platform" — this only renames its `native` to this editor's `plan` carrier
 * and turns `nativeUnavailable` around. Don't add criteria here; add them
 * there, so the order / plan order / attach paths can't drift from the editor
 * again.
 *
 * Shared by frontend and backend: the frontend's "预览变更" (Preview
 * changes) needs it to say "迁移 n" (Migrate n), and the server lands legs by
 * it; with a copy on each side, the preview would tell users one thing while
 * the server does another.
 */
export function perpProtectionTargetCarrier<
  L extends Pick<PerpProtectionLeg, 'kind' | 'origin'>,
>(args: {
  legs: readonly L[];
  breakeven: boolean;
  /**
   * The account can't place reduce-only plan orders
   * (`planReduceOnlySupported() === false`)
   */
  nativeUnavailable: boolean;
  /**
   * The position has a live breakeven backstop that still has a job
   * (#1539 re-review A; api `usefulBackstopLive`, web reads the same answer
   * off the conditional-order views' `backstopRetired`). Required, like
   * `breakeven`, so neither side can leave it out
   */
  backstopLive: boolean;
}): 'plan' | 'platform' {
  return perpTpslCarrier({
    legs: args.legs,
    breakeven: args.breakeven,
    backstopLive: args.backstopLive,
    nativeAvailable: !args.nativeUnavailable,
  }) === 'platform'
    ? 'platform'
    : 'plan';
}
