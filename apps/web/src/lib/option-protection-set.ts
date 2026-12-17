import type {
  ConditionalOrderView,
  OptionPanelPosition,
  OptionProtectionExistingOrigin,
  OptionProtectionLeg,
  OptionProtectionRemoval,
  OptionProtectionSetRequestInput,
  OptionProtectionTriggerSource,
} from '@hoko/schemas';
import {
  isBreakevenBackstop,
  isPremiumAxisSource,
  optionProtectionSetError,
  protectionBreakevenBlocker,
} from '@hoko/schemas';
import {
  armedLineOf,
  backstopFate,
  backstopPlanned,
} from './breakeven-backstop';
import {
  type BreakevenFloor,
  breakevenFloorOf,
  floorHeldAt,
  userPriceUnderFloor,
} from './breakeven-floor-hint';
import { decStr, parseOptionSymbol } from './option-format';
import type { PreviewItem, ProtectionPreview } from './perp-protection-set';
import {
  newRule,
  type PositionCtx,
  type PositionRuleDraft,
  pctFromTrigger,
  pnum,
  ruleComplete,
  triggerFromPct,
  triggerSideError,
} from './position-tpsl-rules';
import { optionSourceOfTrigger } from './trigger-source-labels';

/**
 * Pure computation for the option position **protection set editor**
 * (#1492 phase 5): the option position's live platform legs → card drafts
 * (with CAS baseline), drafts → the `PUT /options/positions/protection`
 * request, change classification, and the client-side copy of the server's
 * refusals. No React; tests alongside.
 *
 * Basis, same as the perp editor (`perp-protection-set.ts`): the editor
 * works on an **existing** long position, so trigger prices are absolute on
 * each leg's own axis (a premium for premium legs, a USD level for
 * underlying / perp legs), sizes are base-coin amounts, and every edit
 * rebases on the live position size (the server freezes that size as the
 * group's base; decision c of #1492: staged TP percentages keep that base
 * after a later manual partial close).
 *
 * What is option-only:
 * - **one carrier**: option TP / SL legs are always engine conditional
 *   orders, so there is no migration and no native leg;
 * - **two scopes**: a leg the opening order created (`scope: 'order'`, the
 *   legacy shape, until the position's first edit — decision b) and a
 *   position-level leg. Both are seeded; naming an order-scoped leg in the
 *   request adopts it into the position set and detaches its order from
 *   template propagation (decision a);
 * - **adoptability**: some live legs can't be adopted right now (see
 *   `notAdoptableReason`); they're shown read-only with the reason and left
 *   out of the request, i.e. untouched;
 * - **trigger sources per side**: one source per side (the server refuses
 *   `mixed_trigger_sources`), and breakeven needs every stop on the premium
 *   axis.
 */

/** Draft id prefix of an existing leg (the request's `ref` too) */
const LEG_PREFIX = 'leg:';

/**
 * An existing (adoptable) leg's identity and what it looked like when
 * opened (CAS baseline + the baseline for "changed or not")
 */
export interface OptionExistingLeg {
  side: 'tp' | 'sl';
  origin: OptionProtectionExistingOrigin;
  /**
   * Draft at seeding time, with the leg's **current** size — not the clamped
   * one the editable draft starts from: a leg larger than the position that
   * the editor clamps is a change, and the preview must list it as one
   */
  seed: PositionRuleDraft;
  /**
   * The source exactly as the server reads it back (`legSourceOf`):
   * `spot` stays `spot` although the card prints it as the underlying index
   * — sending `underlying` for it would be refused as a source switch
   * (`trigger_source_not_amendable`)
   */
  src: OptionProtectionTriggerSource;
  /** Trailing TP: the activation price, carried back as is */
  activationPrice?: string | undefined;
  /** Trigger direction on the leg's axis (the card shouldn't infer it) */
  triggerDirection?: 'risesTo' | 'fallsTo' | undefined;
  /** Trailing legs: the activation price as the card prints it */
  shownActivation?: string | undefined;
  /** Raised by the breakeven ratchet (the card notes it) */
  effectiveTriggerPrice?: string | undefined;
  /**
   * Breakeven floor under a fixed SL (#1511): same as the perp editor's
   * ExistingLeg.breakevenFloor
   */
  breakevenFloor?: BreakevenFloor | undefined;
  /** The user's own stop price while the floor is in effect (#1511) */
  floorUserPrice?: string | undefined;
  /**
   * The leg's group: a removed stop speaks for its own group's backstop
   * only (#1539 third review L3, same as the perp editor's ExistingLeg)
   */
  groupId?: string | undefined;
  /** A stop's breakeven as stored (#1580: a switch is a listed change) */
  breakevenAfterTp?: boolean | undefined;
  /**
   * Cross-contract legs: the source's price when the leg was created — the
   * anchor its % is shown against (as the per-order amend dialog does)
   */
  refPrice?: number | undefined;
  /** Opening order whose fill the leg protects (order scope) */
  sourceOrderId?: string | undefined;
  /** The seeded size was cut down to the live position size */
  clamped?: boolean | undefined;
}

/** Why a live leg is shown read-only instead of being editable */
export type OptionReadOnlyReason =
  /** Its opening order hasn't filled: nothing to protect yet */
  | 'pending'
  /** It fired and its close is running */
  | 'triggered'
  /** Hangs on a plan order that hasn't triggered yet */
  | 'plan_pending'
  /** Its opening order is still filling: the base would move under it */
  | 'source_open'
  /** Whether its opening order is still filling can't be read right now */
  | 'source_unknown'
  /** Its size can't be read (no base on the row) */
  | 'qty_unknown'
  /** A shape the option editor can't express (absolute callback / offset) */
  | 'shape_unsupported'
  /** No readable trigger / source */
  | 'unreadable';

export interface OptionReadOnlyLeg {
  id: string;
  side: 'tp' | 'sl';
  view: ConditionalOrderView;
  reason: OptionReadOnlyReason;
}

export interface OptionProtectionSeed {
  drafts: PositionRuleDraft[];
  existing: Record<string, OptionExistingLeg>;
  readOnly: OptionReadOnlyLeg[];
  /** Breakeven backstops (#1488): server-managed, shown, never edited */
  backstops: ConditionalOrderView[];
  /** "保本" (Breakeven) is on for the editable set */
  breakeven: boolean;
  /**
   * A TP of this position already filled (#1539 re-review B; the views'
   * `breakevenTpFilled`): the breakeven blocker's TP rules no longer apply
   */
  tpFilled: boolean;
}

/**
 * The position the editor works on: premium anchor and live size, and the
 * contract's call / put (the favorable direction on cross-contract axes)
 */
export interface OptionSetCtx {
  /** Live average premium (the position's entry price) */
  entry: number;
  /** Live position size (base) */
  qty: number;
  isPut: boolean;
}

/** Premium-axis ctx: the buyer is always long premium, no leverage */
export function premiumCtx(c: OptionSetCtx): PositionCtx {
  return { entry: c.entry, lev: 1, qty: c.qty, long: true };
}

/**
 * Cross-contract ctx: anchored on that source's price, favorable direction
 * follows the contract (call up, put down)
 */
export function crossCtx(
  c: OptionSetCtx,
  ref: number | undefined,
): PositionCtx {
  return { entry: ref ?? 0, lev: 1, qty: c.qty, long: !c.isPut };
}

/**
 * This position's live TP / SL rows: same account and contract, still able
 * to act (pending / active / triggered — triggered is read so it can be
 * shown, the server reads it too)
 */
export function optionPositionLegs(
  views: readonly ConditionalOrderView[],
  p: Pick<OptionPanelPosition, 'accountId' | 'ref'>,
): ConditionalOrderView[] {
  return views.filter(
    (v) =>
      v.marketType === 'option' &&
      v.accountId === p.accountId &&
      v.exchange === p.ref.exchange &&
      v.symbol === p.ref.symbol &&
      (v.kind === 'tp' || v.kind === 'sl') &&
      (v.status === 'pending' ||
        v.status === 'active' ||
        v.status === 'triggered'),
  );
}

/**
 * The source as the server reads it back from the stored spec
 * (`legSourceOf` in apps/api option-protection-set): `perp` + mark basis is
 * `perp_mark`; anything else unknown
 */
export function serverSourceOf(
  trigger: ConditionalOrderView['trigger'],
): OptionProtectionTriggerSource | undefined {
  const s = trigger?.source;
  if (s === 'perp' && trigger?.basis === 'mark') return 'perp_mark';
  if (
    s === 'premium' ||
    s === 'premium_last' ||
    s === 'underlying' ||
    s === 'spot' ||
    s === 'perp'
  ) {
    return s;
  }
  return undefined;
}

/**
 * Why the server would refuse to adopt this leg (`leg_not_adoptable` in
 * `setOptionPositionProtection`), from what the view carries:
 *
 * - status must be `active` (pending = opening order unfilled, triggered =
 *   closing);
 * - a plan order's leg without its order yet belongs to the plan;
 * - its opening order must not still be filling (the base would move under
 *   the frozen size). The view carries no source-order status, so this reads
 *   the open-order list: `openOrderIds` undefined = that list isn't
 *   available, and an order-scoped leg is then held read-only rather than
 *   assumed done.
 *
 * Not readable from the view: whether the leg has a **child order in
 * flight** while still `active` (the server's `childOrdersForLegs`). That
 * window is short (the engine moves the row to triggered as it places); if
 * the user hits it, the server's `leg_not_adoptable` is shown with its text.
 */
export function notAdoptableReason(
  v: ConditionalOrderView,
  openOrderIds: ReadonlySet<string> | undefined,
): OptionReadOnlyReason | undefined {
  if (v.status === 'pending') return 'pending';
  if (v.status !== 'active') return 'triggered';
  if (v.sourceOrderId === undefined && v.planRequestId !== undefined) {
    return 'plan_pending';
  }
  if (v.sourceOrderId !== undefined) {
    if (openOrderIds === undefined) return 'source_unknown';
    if (openOrderIds.has(v.sourceOrderId)) return 'source_open';
  }
  return undefined;
}

/** The leg's current close size (base), as the server computes it */
export function legQtyOf(v: ConditionalOrderView): number | undefined {
  const ratio = Number(v.quantity);
  const base =
    v.baseQty !== undefined ? Number(v.baseQty) : Number(v.sourceFilledQty);
  const q = (base * ratio) / 100;
  return base > 0 && ratio > 0 && Number.isFinite(q) ? q : undefined;
}

/**
 * Strip float noise before seeding a price into an input (`56751.449999…`
 * would show the user a number they never typed); unparseable → as is
 */
function cleanPx(v: string | undefined): string {
  if (v === undefined || v.trim() === '') return '';
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? decStr(n, 8) : v;
}

/**
 * The option position's live legs → card drafts, read-only rows and
 * backstops. Every adoptable leg (order- or position-scoped) becomes a card;
 * its size is clamped to the live position (the server refuses a leg larger
 * than the position, `qty_exceeds_position`, and every edit rebases on the
 * live size anyway).
 */
export function seedOptionProtection(args: {
  views: readonly ConditionalOrderView[];
  position: Pick<OptionPanelPosition, 'accountId' | 'ref'>;
  ctx: OptionSetCtx;
  /** Ids of this account's opening orders still open (undefined = unknown) */
  openOrderIds: ReadonlySet<string> | undefined;
}): OptionProtectionSeed {
  const { ctx } = args;
  const drafts: PositionRuleDraft[] = [];
  const existing: Record<string, OptionExistingLeg> = {};
  const readOnly: OptionReadOnlyLeg[] = [];
  const backstops: ConditionalOrderView[] = [];
  let breakeven = false;
  for (const v of optionPositionLegs(args.views, args.position)) {
    const side = v.kind as 'tp' | 'sl';
    // The breakeven backstop is part of the breakeven rule, reconciled by
    // the server on every submit: never a card (naming it reads as gone)
    if (isBreakevenBackstop(v)) {
      backstops.push(v);
      continue;
    }
    const ro = (reason: OptionReadOnlyReason) =>
      readOnly.push({ id: v.id, side, view: v, reason });
    const blocked = notAdoptableReason(v, args.openOrderIds);
    if (blocked) {
      ro(blocked);
      continue;
    }
    const src = serverSourceOf(v.trigger);
    const display = optionSourceOfTrigger(v.trigger);
    if (
      src === undefined ||
      display === undefined ||
      v.revision === undefined
    ) {
      ro('unreadable');
      continue;
    }
    // The option schema has a ratio callback and a % concession only: a leg
    // in another shape can't be named without changing what it is
    if (
      v.trailing?.callbackAbs !== undefined ||
      v.execution?.limitOffsetAbs !== undefined ||
      v.execution === undefined
    ) {
      ro('shape_unsupported');
      continue;
    }
    const qty = legQtyOf(v);
    if (qty === undefined) {
      ro('qty_unknown');
      continue;
    }
    const clamped = qty > ctx.qty;
    const current = decStr(qty, 8);
    const sized = decStr(Math.min(qty, ctx.qty), 8);
    const refPrice = isPremiumAxisSource(src)
      ? undefined
      : pnum(v.trigger?.refPrice) > 0
        ? pnum(v.trigger?.refPrice)
        : undefined;
    const legCtx = isPremiumAxisSource(src)
      ? premiumCtx(ctx)
      : crossCtx(ctx, refPrice);
    const id = `${LEG_PREFIX}${v.id}`;
    let seed: PositionRuleDraft;
    if (v.trailing) {
      const act = cleanPx(v.trailing.activationPrice);
      seed = newRule(side, 'trailing', {
        id,
        src: display,
        basis: 'change',
        pct: legCtx.entry > 0 ? pctFromTrigger(legCtx, 'roi', act) : '',
        cb: v.trailing.callbackPct ?? '',
        qty: current,
        exec: 'market',
        open: false,
      });
    } else {
      const trigger = cleanPx(v.trigger?.price);
      seed = newRule(side, 'fixed', {
        id,
        src: display,
        basis: 'change',
        trigger,
        pct: legCtx.entry > 0 ? pctFromTrigger(legCtx, 'change', trigger) : '',
        qty: current,
        exec: v.execution.type,
        limit: v.execution.limitOffsetPct ?? '',
        open: false,
      });
    }
    drafts.push({ ...seed, qty: sized });
    const floor = breakevenFloorOf(v);
    const floorUser = userPriceUnderFloor(v);
    existing[id] = {
      side,
      origin: {
        type: 'existing',
        carrier: 'platform',
        conditionalId: v.id,
        seen: { revision: v.revision },
      },
      seed,
      src,
      ...(v.trailing && side === 'tp'
        ? { activationPrice: v.trailing.activationPrice }
        : {}),
      ...(v.trigger?.direction
        ? { triggerDirection: v.trigger.direction }
        : {}),
      ...(v.trailing
        ? { shownActivation: cleanPx(v.trailing.activationPrice) }
        : {}),
      ...(v.effectiveTriggerPrice
        ? { effectiveTriggerPrice: v.effectiveTriggerPrice }
        : {}),
      ...(floor ? { breakevenFloor: floor } : {}),
      ...(floor && floorUser ? { floorUserPrice: floorUser } : {}),
      ...(refPrice !== undefined ? { refPrice } : {}),
      ...(v.sourceOrderId ? { sourceOrderId: v.sourceOrderId } : {}),
      ...(clamped ? { clamped: true } : {}),
      ...(v.breakevenAfterTp ? { breakevenAfterTp: true } : {}),
      ...(v.groupId ? { groupId: v.groupId } : {}),
    };
    if (side === 'sl' && v.breakevenAfterTp === true) breakeven = true;
  }
  // #1539 re-review B: the user's own stop filled and the backstop is now
  // the stop of the rest (or waits for TP1 to become it) — breakeven is still
  // on. Read as off, the next submit with a new stop said "breakeven
  // switched off" and the server cancelled the backstop. `backstopRetired`
  // is the server's answer from the one rule; a user stop left (editable or
  // read-only) speaks for itself
  if (
    !breakeven &&
    !drafts.some((d) => d.side === 'sl') &&
    !readOnly.some((r) => r.side === 'sl') &&
    backstops.some((b) => b.backstopRetired !== true)
  ) {
    breakeven = true;
  }
  // A TP of this position already filled (#1539 re-review B): the server's
  // answer on the position's legs (cards, read-only legs and backstops),
  // OR-ed as the server ORs the legs a submit names
  const tpFilled = [
    ...Object.keys(existing).flatMap((k) => {
      const id = existing[k]?.origin.conditionalId;
      return id ? [id] : [];
    }),
    ...readOnly.map((r) => r.id),
    ...backstops.map((b) => b.id),
  ].some(
    (id) => args.views.find((v) => v.id === id)?.breakevenTpFilled === true,
  );
  return { drafts, existing, readOnly, backstops, breakeven, tpFilled };
}

/**
 * Opening orders whose editable legs are still bound to a reusable
 * template: submitting detaches them from that template's propagation
 * (decision a), which the editor says in one line. One-off strategies
 * (`templateAdhoc`) and custom rules never propagate, so they don't count.
 */
export function templateBoundOrders(
  p: Pick<OptionPanelPosition, 'coverage'>,
  existing: Readonly<Record<string, OptionExistingLeg>>,
): string[] {
  const sources = new Set(
    Object.values(existing).flatMap((e) =>
      e.sourceOrderId ? [e.sourceOrderId] : [],
    ),
  );
  return (p.coverage?.orders ?? [])
    .filter(
      (o) =>
        sources.has(o.localOrderId) &&
        o.tpsl?.templateId !== undefined &&
        o.tpsl.templateAdhoc !== true &&
        o.tpsl.custom !== true,
    )
    .map((o) => o.localOrderId);
}

/**
 * The editor's first seeding when it was opened by a row's "撤销" (Cancel)
 * (#1492 phase 6): the named legs (conditional order ids) are taken out of
 * the list and marked removed, exactly as if the user had deleted their
 * cards — the preview lists them as cancelled and nothing is sent until the
 * user confirms. A leg that isn't an editable card (read-only: firing,
 * opening order still filling…; or the breakeven backstop, which the
 * server manages) isn't touched: naming it would be refused, and the
 * read-only list says why it stays.
 */
export function withLegsRemoved(
  s: {
    drafts: readonly PositionRuleDraft[];
    existing: Readonly<Record<string, OptionExistingLeg>>;
  },
  conditionalIds: readonly string[],
): { drafts: PositionRuleDraft[]; removed: string[] } {
  const gone = new Set(
    conditionalIds
      .map((id) => `${LEG_PREFIX}${id}`)
      .filter((ref) => s.existing[ref] !== undefined),
  );
  return {
    drafts: s.drafts.filter((d) => !gone.has(d.id)),
    removed: [...gone],
  };
}

/**
 * The source a draft is sent with. Existing legs keep the server's own
 * value (see `OptionExistingLeg.src`). A new leg on the underlying index
 * joins a side whose existing legs say `spot` as `spot`: the two are the
 * same number under the same name on the card, and sending `underlying`
 * would make the side "mixed" (`mixed_trigger_sources`) over a spelling.
 */
export function requestSourceOf(
  rule: PositionRuleDraft,
  existing: Readonly<Record<string, OptionExistingLeg>>,
  drafts: readonly PositionRuleDraft[],
): OptionProtectionTriggerSource {
  const ex = existing[rule.id];
  if (ex) return ex.src;
  const src = rule.src as OptionProtectionTriggerSource;
  if (src === 'underlying') {
    const spotSide = drafts.some(
      (d) => d.side === rule.side && existing[d.id]?.src === 'spot',
    );
    if (spotSide) return 'spot';
  }
  return src;
}

/** Close size of a draft (base), formatted for the request; '' = unset */
function qtyOf(rule: PositionRuleDraft): string {
  const q = pnum(rule.qty);
  return q > 0 ? decStr(q, 8) : '';
}

/**
 * The limit cell holds a **concession %** on platform legs (limitMode
 * `offsetPct`); its sign isn't the user's choice (the concession always
 * points to the easier fill), so the magnitude is sent. Empty / 0 = at the
 * trigger price (no field)
 */
function offsetOf(rule: PositionRuleDraft): string | undefined {
  const n = Math.abs(pnum(rule.limit));
  return n > 0 ? decStr(n, 8) : undefined;
}

/** Draft → one leg of the request */
export function optionLegOfDraft(
  rule: PositionRuleDraft,
  args: {
    existing: Readonly<Record<string, OptionExistingLeg>>;
    drafts: readonly PositionRuleDraft[];
    /** ctx of this rule's axis (premium / that source's live price) */
    ctxOf: (r: PositionRuleDraft) => PositionCtx;
    priceDp: number;
  },
): OptionProtectionLeg {
  const ex = args.existing[rule.id];
  const src = requestSourceOf(rule, args.existing, args.drafts);
  let trigger: string | undefined;
  if (rule.kind === 'fixed') trigger = rule.trigger;
  else if (rule.side === 'tp') {
    // An existing trailing TP's activation is an established fact (locked on
    // the card), carried back as is; a new one is derived from the card's
    // activation % on its own axis — the same conversion the server inverts
    trigger =
      ex?.activationPrice ??
      triggerFromPct(args.ctxOf(rule), 'roi', rule.pct, args.priceDp);
  }
  // A trailing stop tracks from the anchor (#734): no activation price
  const offset = rule.kind === 'fixed' ? offsetOf(rule) : undefined;
  return {
    ref: rule.id,
    side: rule.side,
    kind: rule.kind,
    ...(trigger ? { trigger } : {}),
    ...(rule.kind === 'trailing'
      ? { callback: { type: 'pct' as const, value: rule.cb } }
      : {}),
    qty: qtyOf(rule),
    exec:
      rule.kind === 'fixed' && rule.exec === 'limit'
        ? { type: 'limit', ...(offset ? { offsetPct: offset } : {}) }
        : { type: 'market' },
    src,
    origin: ex?.origin ?? { type: 'new' },
  };
}

/**
 * Drafts → the request. Always the **whole editable set**: the server judges
 * the set's shape and breakeven on the legs it names, so a partial request
 * would be judged on a set the user isn't looking at. Read-only legs are
 * left out (untouched by the endpoint's contract).
 */
export function optionProtectionRequest(args: {
  p: Pick<OptionPanelPosition, 'accountId' | 'ref'>;
  drafts: readonly PositionRuleDraft[];
  existing: Readonly<Record<string, OptionExistingLeg>>;
  removed: readonly string[];
  breakeven: boolean;
  idempotencyKey: string;
  ctxOf: (r: PositionRuleDraft) => PositionCtx;
  priceDp: number;
}): OptionProtectionSetRequestInput & { accountId: string } {
  const { p } = args;
  return {
    exchange: p.ref.exchange,
    accountId: p.accountId,
    symbol: p.ref.symbol,
    legs: args.drafts.map((d) => optionLegOfDraft(d, args)),
    remove: args.removed.flatMap((id): OptionProtectionRemoval[] => {
      const ex = args.existing[id];
      if (!ex) return [];
      return [{ ref: id, side: ex.side, origin: ex.origin }];
    }),
    breakeven: args.breakeven,
    idempotencyKey: args.idempotencyKey,
  };
}

const sameNum = (a: string | undefined, b: string | undefined) => {
  const x = pnum(a);
  const y = pnum(b);
  if (Number.isNaN(x) || Number.isNaN(y))
    return Number.isNaN(x) === Number.isNaN(y);
  return Math.abs(x - y) <= Math.max(1e-12, Math.abs(y) * 1e-9);
};

/** Did the user change an existing leg's draft (compares numbers) */
export function optionDraftChanged(
  seed: PositionRuleDraft,
  rule: PositionRuleDraft,
): boolean {
  if (rule.src !== seed.src) return true;
  if (!sameNum(rule.qty, seed.qty)) return true;
  if (rule.kind === 'trailing') return !sameNum(rule.cb, seed.cb);
  if (rule.exec !== seed.exec) return true;
  if (rule.exec === 'limit' && !sameNum(rule.limit || '0', seed.limit || '0')) {
    return true;
  }
  return !sameNum(rule.trigger, seed.trigger);
}

/**
 * "预览变更" (Preview changes): kept / amended / canceled / placed. One
 * carrier, so nothing migrates.
 */
export function optionPreviewChanges(args: {
  drafts: readonly PositionRuleDraft[];
  existing: Readonly<Record<string, OptionExistingLeg>>;
  removed: readonly string[];
  /** Breakeven as the set carries it (the pane's masked value) */
  breakeven: boolean;
  /** The position's backstop views, as seeded (retired ones included) */
  backstops: readonly ConditionalOrderView[];
  positionQty: number;
  /** A TP of the position already filled (`seedOptionProtection().tpFilled`) */
  tpFilled?: boolean;
}): ProtectionPreview {
  // #1539 re-review: say what the submit does to the backstop
  const live = args.backstops.filter((b) => b.backstopRetired !== true);
  const pct = (d: PositionRuleDraft) =>
    args.positionQty > 0
      ? ((Number(qtyOf(d)) || 0) / args.positionQty) * 100
      : 0;
  const backstop = backstopFate({
    backstops: live,
    armedAt: armedLineOf(live),
    breakeven: args.breakeven,
    tpFilled: args.tpFilled ?? false,
    hasTakeProfit: args.drafts.some((d) => d.side === 'tp' && pct(d) > 0),
    stopPcts: args.drafts.filter((d) => d.side === 'sl').map(pct),
    writesLegs: args.drafts.length > 0,
    // A removed stop of a backstop's own group, as the server reads it
    // (#1539 third review L3)
    stopRemoved: args.removed.some((id) => {
      const ex = args.existing[id];
      return (
        ex?.side === 'sl' &&
        ex.groupId !== undefined &&
        live.some((b) => b.groupId === ex.groupId)
      );
    }),
  });
  const out: ProtectionPreview = {
    target: 'platform',
    kept: [],
    amended: [],
    canceled: [],
    placed: [],
    migrated: [],
    ...(backstop ? { backstop } : {}),
  };
  const itemOf = (d: PositionRuleDraft): PreviewItem => ({
    id: d.id,
    side: d.side,
    kind: d.kind,
    price: d.kind === 'fixed' ? d.trigger : d.cb,
  });
  for (const d of args.drafts) {
    const ex = args.existing[d.id];
    // Every regrouped stop is written with the set's breakeven
    // (optionRegroupSpec): switching it is a change (#1580)
    const breakevenFlip =
      ex !== undefined &&
      ex.side === 'sl' &&
      (ex.breakevenAfterTp === true) !== args.breakeven;
    if (!ex) out.placed.push({ ...itemOf(d), to: 'platform' });
    else if (optionDraftChanged(ex.seed, d) || breakevenFlip) {
      // #1511: a stop moved past the breakeven floor stays at the floor
      const held =
        d.kind === 'fixed'
          ? floorHeldAt(ex.breakevenFloor, d.trigger)
          : undefined;
      out.amended.push({
        ...itemOf(d),
        from: 'platform',
        ...(held ? { effective: held } : {}),
        ...(breakevenFlip ? { breakevenTo: args.breakeven } : {}),
      });
    } else out.kept.push({ ...itemOf(d), from: 'platform' });
  }
  for (const id of args.removed) {
    const ex = args.existing[id];
    if (ex) out.canceled.push({ ...itemOf(ex.seed), from: 'platform' });
  }
  return out;
}

/**
 * Why the set can't be submitted yet, as a code:
 * - `incomplete` / `wrong_side`: judged on new and changed legs only
 *   (untouched legs are the engine's current facts — same as the perp
 *   editor);
 * - otherwise the server's own shape refusal for the whole set
 *   (`optionProtectionSetError`, the one definition in @hoko/schemas), so a
 *   set it would answer 422 is explained before the round trip. Its side
 *   rules bind touched legs only (#1543): a position built by several
 *   orders, each with its own partial stop, can still cancel one row.
 */
export function optionSetProblem(args: {
  drafts: readonly PositionRuleDraft[];
  existing: Readonly<Record<string, OptionExistingLeg>>;
  breakeven: boolean;
  positionQty: number;
  /** `seedOptionProtection().tpFilled` (#1539); absent = false */
  tpFilled?: boolean;
  ctxOf: (r: PositionRuleDraft) => PositionCtx;
  refPriceOf: (r: PositionRuleDraft) => number | undefined;
}): string | undefined {
  const isTouched = (d: PositionRuleDraft) => {
    const ex = args.existing[d.id];
    return !ex || optionDraftChanged(ex.seed, d);
  };
  const touched = args.drafts.filter(isTouched);
  const complete = (d: PositionRuleDraft) =>
    ruleComplete(
      // Trailing stops track from the anchor (#734): no activation cell;
      // an existing trailing leg's activation is carried back as is (locked
      // on the card), so an anchor-less % can't make it "incomplete"
      d.kind === 'trailing' && (d.side === 'sl' || args.existing[d.id])
        ? { ...d, pct: '0' }
        : d,
      'offsetPct',
    );
  if (!touched.every(complete)) return 'incomplete';
  if (
    touched.some((d) =>
      Boolean(triggerSideError(args.ctxOf(d), d, args.refPriceOf(d))),
    )
  ) {
    return 'wrong_side';
  }
  // A new trailing TP's activation price is derived from its % on its own
  // axis; without that axis' price there is no price to send (the schema
  // requires one), so say so here rather than as a 400
  if (
    touched.some(
      (d) =>
        d.kind === 'trailing' &&
        d.side === 'tp' &&
        !args.existing[d.id] &&
        !(args.ctxOf(d).entry > 0),
    )
  ) {
    return 'reference_unavailable';
  }
  return optionProtectionSetError(
    {
      legs: args.drafts.map((d) => ({
        side: d.side,
        kind: d.kind,
        qty: qtyOf(d) || '0',
        src: requestSourceOf(d, args.existing, args.drafts),
        exec: { type: d.kind === 'fixed' ? d.exec : 'market' },
        // #1543: legs left as seeded pass the side rules as they are (the
        // api judges the same fields, `optionLegEdited`)
        touched: isTouched(d),
      })),
      breakeven: args.breakeven,
    },
    args.positionQty,
    { tpFilled: args.tpFilled ?? false },
  );
}

/**
 * Why breakeven can't be ticked: the shared blocker (D3) on the drafts'
 * sizes, then the option-only "every stop on the premium axis" (the ratchet
 * raises a premium line)
 */
export function optionBreakevenBlocker(
  drafts: readonly PositionRuleDraft[],
  positionQty: number,
  /** A TP of the position already filled (#1539); absent = false */
  tpFilled = false,
):
  | 'no_take_profit'
  | 'tp_closes_all'
  | 'breakeven_requires_premium'
  | undefined {
  const blocker = protectionBreakevenBlocker(
    drafts.map((d) => ({ side: d.side, qty: qtyOf(d) || '0' })),
    String(positionQty),
    { tpFilled },
  );
  if (blocker) return blocker;
  if (drafts.some((d) => d.side === 'sl' && !isPremiumAxisSource(d.src))) {
    return 'breakeven_requires_premium';
  }
  return undefined;
}

/** Will the set get a breakeven backstop (#1488) */
export function optionBackstopPlanned(
  drafts: readonly PositionRuleDraft[],
  positionQty: number,
  breakeven: boolean,
): boolean {
  if (!(positionQty > 0)) return false;
  const qty = (d: PositionRuleDraft) => Number(qtyOf(d)) || 0;
  return backstopPlanned({
    breakeven,
    hasTakeProfit: drafts.some((d) => d.side === 'tp' && qty(d) > 0),
    stopCoverPct:
      (drafts.filter((d) => d.side === 'sl').reduce((n, d) => n + qty(d), 0) /
        positionQty) *
      100,
  });
}

/** The ctx inputs of a position row (entry, size, call / put) */
export function optionSetCtxOf(
  p: Pick<OptionPanelPosition, 'entryPrice' | 'quantity' | 'ref'>,
): OptionSetCtx {
  return {
    entry: Number(p.entryPrice) || 0,
    qty: Number(p.quantity) || 0,
    isPut: parseOptionSymbol(p.ref.symbol).isPut,
  };
}

/**
 * Does this submit take order-scoped legs over into the position (#1580):
 * an existing leg it sends back that still belongs to an opening order
 * (`sourceOrderId`). Removed ones aren't taken over, they're cancelled.
 */
export function optionTakesOverOrderLegs(st: {
  drafts: readonly PositionRuleDraft[];
  existing: Readonly<Record<string, OptionExistingLeg>>;
}): boolean {
  return st.drafts.some((d) => st.existing[d.id]?.sourceOrderId !== undefined);
}
