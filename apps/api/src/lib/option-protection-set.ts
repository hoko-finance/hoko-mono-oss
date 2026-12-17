import { createHash } from 'node:crypto';
import { type Db, schema, type Tx } from '@hoko/db';
import { getAdapter } from '@hoko/exchange-adapters';
import type {
  ConditionalAmendRequest,
  ConditionalExecution,
  ConditionalSpec,
  ConditionalState,
  OptionProtectionLeg,
  OptionProtectionSetReceipt,
  OptionProtectionSetRequest,
  OptionProtectionTriggerSource,
  OptionRefSource,
  OrderTpslAmendment,
  PerpTpslRule,
  Position,
  Ticker,
} from '@hoko/schemas';
import {
  isBreakevenBackstop,
  isPremiumAxisSource,
  legActivationPrice,
  legEffectiveTriggerPrice,
  optionProtectionSetError,
  planRulesToSpecs,
} from '@hoko/schemas';
import {
  childOrdersForLegs,
  optionExpiryTsFromSymbol,
  optionPositionProtectionGroupId,
  planLegAmend,
} from '@hoko/tpsl-domain';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  cancelConditionalOrder,
  dropCrossedAbsoluteLegs,
  fetchRefPrices,
  insertTpslLegs,
  optionTypeOf,
  refPriceOfSource,
  underlyingOf,
} from './conditional-orders';
import { db } from './db';
import {
  closeLockKey,
  LockUnavailableError,
  lockRenewer,
  lockRenewFailureStatus,
  withRequiredLock,
} from './lock';
import { cached, getPublicClient, marketEnvTag } from './market';
import {
  isOptionTradeExchange,
  OPEN_STATUSES,
  type OptionTradeExchange,
  optionAdapterConfig,
  optionInstrumentMeta,
  resolveOptionAccount,
  withTimeout,
} from './option-order';
import {
  cancelOrphanedBackstops,
  orphanedBackstops,
  type PositionScope,
  positionBackstops,
} from './perp-backstop';
import { legQtyGridError } from './perp-protection-set-plan';
import {
  type CasCurrent,
  casCheck,
  decStr,
  duplicateLegPrice,
  groupLayout,
  type LegOp,
  type PlatformWriteResult,
  type ProtectionOps,
  platformRemovalsWithoutWrite,
  runProtectionPlan,
  type StepResult,
  sameNum,
} from './protection-set-plan';
import {
  canonical,
  ProtectionWriteConflict,
  positionTpAlreadyFilled,
  positionTpFilledFor,
  reconcileBackstopsAfterRemovals,
  reconcileProtectionBackstop,
  specHistoryFields,
} from './protection-set-write';
import { redis } from './redis';
import { attributionPatchSql } from './tpsl-amend';

const { conditionalOrders, orders } = schema;

/**
 * `PUT /options/positions/protection` — the **protection set editor** for
 * option positions (#1492). The option twin of the perp editor
 * (`perp-protection-set.ts`): one request turns "what protects this long
 * position right now" into what the user arranged — add, change, remove —
 * as one position-level group, all under `lock:close:{accountId}:{symbol}`.
 *
 * What it shares with the perp editor, and why it isn't a copy:
 * - the orchestration (`runProtectionPlan`: add before remove, stop canceling
 *   after a failure), CAS, group layout and duplicate-price rule live in
 *   `protection-set-plan.ts`;
 * - the "TP already filled" evidence and the breakeven backstop reconcile
 *   live in `protection-set-write.ts`.
 *
 * What is option-only:
 * - **platform carrier only**: option TP / SL legs have only ever been
 *   engine conditional orders, so there's no carrier decision, no migration
 *   and no native amend — the native IO refuses (`carrier_unsupported`);
 * - **adoption** (decision a / b of #1492): a leg the opening order created
 *   (order-scoped, `source_order_id` set) becomes position-level the first
 *   time the user edits the position's protection — its source order is
 *   cleared, its base becomes the live position, and the order is detached
 *   from template propagation (`template_rebound` → custom, template columns
 *   cleared), so a later template edit can't rebuild a layer of stops on top
 *   of the position set. Until that first edit, attach-at-entry legs stay
 *   order-scoped;
 * - specs are built by the option planner (`planRulesToSpecs` on the option
 *   axis), so direction comes from call / put and the source's axis, never
 *   from a position side. **No `spec.positionSide`** is written: on the
 *   underlying axis a put's favorable direction is down, and a `long`
 *   position side would turn `legFavorableUp` the wrong way for its trailing
 *   stop (found in #1492 phase 3). No `baseLotId` either: the base is the
 *   whole position, frozen at the write (decision c: after a manual partial
 *   close, staged TP percentages keep that base).
 *
 * Row contract with engine (#1492 phase 3, pinned by
 * tests/option-position-protection-engine.test.ts): no source order, no plan
 * request, no lot id; one group per submission shared by every leg incl. the
 * backstop; `baseQty` = live position size; `anchorPremium` = live average
 * premium; status `active`; `expires_at` = contract expiry.
 */

type Fail = {
  ok: false;
  status: 409 | 422 | 500 | 501 | 503;
  error: string;
  stale?: string[];
  gone?: string[];
};
export type OptionProtectionSetResult =
  | { ok: true; receipt: OptionProtectionSetReceipt }
  | Fail;

const fail = (
  status: Fail['status'],
  error: string,
  extra: Partial<Pick<Fail, 'stale' | 'gone'>> = {},
): Fail => ({ ok: false, status, error, ...extra });

/**
 * Same TTL as the perp editor and attach: the lock covers the whole
 * orchestration, renewed after each slow step
 */
const LOCK_TTL_MS = 30_000;
const READ_TIMEOUT_MS = 8_000;
/** Ack retention (same as the perp editor) */
const RECEIPT_TTL_S = 24 * 3600;

type ConditionalRow = typeof conditionalOrders.$inferSelect;
type Leg = OptionProtectionLeg;
type Op = LegOp<Leg>;

// ---------- Idempotent acks ----------

/**
 * Own namespace, not the perp one: the two endpoints' keys are chosen by the
 * client independently, and a shared namespace would let one endpoint replay
 * the other's receipt (or 409 it as a digest conflict)
 */
export function optionReceiptKey(
  userId: string,
  idempotencyKey: string,
): string {
  return `option:protection:receipt:${userId}:${idempotencyKey}`;
}

/**
 * Request digest: the same key with different content must 409, never
 * silently get the old ack
 */
function requestDigest(req: OptionProtectionSetRequest): string {
  const { idempotencyKey: _k, ...rest } = req;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

type StoredReceipt = { digest: string; receipt: OptionProtectionSetReceipt };

/** Same digest → the stored ack; different content → 409 (pure) */
export function replayOptionReceipt(
  raw: string | null,
  req: OptionProtectionSetRequest,
): OptionProtectionSetResult | undefined {
  if (!raw) return undefined;
  const stored = JSON.parse(raw) as StoredReceipt;
  if (stored.digest !== requestDigest(req)) {
    return fail(409, 'idempotency_conflict');
  }
  return { ok: true, receipt: stored.receipt };
}

async function readReceipt(
  userId: string,
  req: OptionProtectionSetRequest,
): Promise<OptionProtectionSetResult | undefined> {
  return replayOptionReceipt(
    await redis.get(optionReceiptKey(userId, req.idempotencyKey)),
    req,
  );
}

async function storeReceipt(
  userId: string,
  req: OptionProtectionSetRequest,
  receipt: OptionProtectionSetReceipt,
): Promise<void> {
  const value: StoredReceipt = { digest: requestDigest(req), receipt };
  await redis
    .set(
      optionReceiptKey(userId, req.idempotencyKey),
      JSON.stringify(value),
      'EX',
      RECEIPT_TTL_S,
    )
    .catch((e) => {
      // Failing to store doesn't change the outcome: new legs' client_ref
      // still stops a replay from writing duplicates; the replay just
      // re-orchestrates to rebuild the ack
      console.warn(
        `[option-protection] receipt store failed user=${userId}: ${e instanceof Error ? e.message : e}`,
      );
    });
}

/**
 * Idempotent identity of a leg this editor writes (`client_ref` is unique
 * across the table, and a replay finds already-written legs by it). The
 * `option-protection:` input and the `op` prefix keep it disjoint from the
 * perp editor's (`protection:` / `ps`): with the same user, key and ref the
 * two would otherwise derive one value, and a replay on one endpoint would
 * "find" the other's leg.
 */
export function optionClientRef(
  userId: string,
  idempotencyKey: string,
  ref: string,
): string {
  const digest = createHash('sha256')
    .update(`option-protection:${userId}:${idempotencyKey}:${ref}`)
    .digest('hex')
    .slice(0, 24);
  return `op${digest}`;
}

// ---------- Current state ----------

/** A named existing leg as read right now (CAS + change detection) */
export interface OptionCurrentLeg extends CasCurrent {
  key: string;
  id: string;
  side: 'tp' | 'sl';
  triggerPrice: string;
  /** Close quantity (base); absent when no base can be read */
  quantity?: string;
  revision: number;
  trailing: boolean;
  source: OptionProtectionTriggerSource | undefined;
  execution: 'market' | 'limit';
  limitOffsetPct?: string | undefined;
  callbackPct?: string | undefined;
  status: ConditionalRow['status'];
  row: ConditionalRow;
}

/**
 * The template-level source of a stored leg: engine stores `perp_mark` as
 * `perp` + `basis: 'mark'` (planner), so read it back the same way
 */
function legSourceOf(
  spec: ConditionalSpec,
): OptionProtectionTriggerSource | undefined {
  if (spec.kind !== 'tp' && spec.kind !== 'sl') return undefined;
  const s = spec.trigger?.source;
  if (s === 'perp' && spec.trigger?.basis === 'mark') return 'perp_mark';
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
 * Row → current leg. `baseQty` is read when the row has one (position-level
 * legs, ledger-frozen order legs); an order leg without it closes a share of
 * its source order's fill, so that fill is the base (`sourceFilled`).
 */
export function optionCurrentOf(
  row: ConditionalRow,
  sourceFilled?: string,
): OptionCurrentLeg | undefined {
  const spec = row.spec;
  if (spec.kind !== 'tp' && spec.kind !== 'sl') return undefined;
  // The breakeven backstop isn't a leg the user edits: the submit
  // reconciles it (reconcileProtectionBackstop); naming it reads as gone
  if (isBreakevenBackstop(spec)) return undefined;
  const trailing = Boolean(spec.trailing);
  // Fixed legs compare by the effective line (after a breakeven lift), the
  // one the panel shows and the editor seeds from (same as the perp editor)
  const trigger = trailing
    ? legActivationPrice(spec)
    : legEffectiveTriggerPrice(spec, row.state);
  if (trigger === undefined) return undefined;
  const base =
    spec.baseQty !== undefined ? Number(spec.baseQty) : Number(sourceFilled);
  const qty = base > 0 ? (base * Number(spec.ratioPct)) / 100 : undefined;
  return {
    key: `platform:${row.id}`,
    id: row.id,
    side: spec.kind,
    triggerPrice: trigger,
    ...(qty !== undefined && Number.isFinite(qty)
      ? { quantity: decStr(qty) }
      : {}),
    revision: row.revision,
    trailing,
    source: legSourceOf(spec),
    execution: spec.execution.type,
    limitOffsetPct: spec.execution.limitOffsetPct,
    callbackPct: spec.trailing?.callbackPct,
    status: row.status,
    row,
  };
}

/** Is a leg position-level already (no opening order / plan behind it) */
const positionScoped = (row: ConditionalRow) =>
  row.sourceOrderId === null && row.planRequestId === null;

/**
 * Did the user change the leg's visible fields (or does writing it change
 * what it is)? Changed legs must pass the revision CAS.
 *
 * Adopting an order-scoped leg always counts as changed: it moves to a new
 * base (the position) and out of its order, so it has to be the leg the user
 * saw — if propagation or an amend moved it after the editor opened, the
 * size the client sent was computed against something else.
 */
export function optionTargetChanged(leg: Leg, cur: OptionCurrentLeg): boolean {
  return !positionScoped(cur.row) || optionLegEdited(leg, cur);
}

/**
 * Did the user change a field they can see on the leg (size, trigger,
 * callback, execution)? The api's half of the shape rules' `touched`
 * (#1543): the web judges the same fields draft vs seed
 * (`optionDraftChanged`). Adoption alone isn't an edit here — it changes the
 * leg's base and group, not its shape, so a leg sent back as seen keeps
 * whatever shape the per-order path gave it.
 */
export function optionLegEdited(leg: Leg, cur: OptionCurrentLeg): boolean {
  if (cur.quantity !== undefined && !sameNum(leg.qty, cur.quantity)) {
    return true;
  }
  if (leg.kind === 'trailing') {
    if (leg.callback && !sameNum(leg.callback.value, cur.callbackPct)) {
      return true;
    }
    return leg.trigger !== undefined && !sameNum(leg.trigger, cur.triggerPrice);
  }
  if (!sameNum(leg.trigger, cur.triggerPrice)) return true;
  if (leg.exec.type !== cur.execution) return true;
  return (
    leg.exec.type === 'limit' &&
    !sameNum(leg.exec.offsetPct ?? '0', cur.limitOffsetPct ?? '0')
  );
}

export function classifyOptionLegs(
  legs: readonly Leg[],
  current: ReadonlyMap<string, OptionCurrentLeg>,
): Op[] {
  return legs.map((leg): Op => {
    const o = leg.origin;
    if (o.type === 'new') return { op: 'place', leg };
    const cur = current.get(`platform:${o.conditionalId}`);
    return {
      op: 'regroup',
      leg,
      origin: o,
      // Unreadable legs are reported gone by the CAS step
      changed: cur ? optionTargetChanged(leg, cur) : true,
    };
  });
}

/**
 * Does this request only take legs away (#1547)? Every leg it sends is an
 * existing one, read now, sent back as seen (`optionLegEdited`), and a stop
 * keeps the breakeven flag it has — so the write would leave them exactly as
 * they are and only the removals do anything. A set that sends no stop
 * (#1645) carries breakeven on no leg: its switch is whether a backstop
 * guards the position (`backstopLive`), and a request flipping that isn't
 * a removal.
 *
 * Why it matters: such a request needs nothing from the live position. The
 * position read serves the new / changed legs (their base, the shape rules,
 * the grid). While the exchange's private read is down, a removal answered
 * 503 and the per-leg cancel answers 409 (a position-level leg belongs to
 * the set), so a stop the user wants gone kept running until the exchange
 * came back. A removal can't add risk, so it goes through on its own.
 */
export function optionRemovalsOnly(
  req: Pick<OptionProtectionSetRequest, 'legs' | 'breakeven'>,
  current: ReadonlyMap<string, OptionCurrentLeg>,
  /** A breakeven backstop of the position is live */
  backstopLive: boolean,
): boolean {
  if (
    req.legs.length &&
    !req.legs.some((l) => l.side === 'sl') &&
    req.breakeven !== backstopLive
  ) {
    return false;
  }
  return req.legs.every((leg) => {
    if (leg.origin.type !== 'existing') return false;
    const cur = current.get(`platform:${leg.origin.conditionalId}`);
    if (!cur || optionLegEdited(leg, cur)) return false;
    if (leg.side !== 'sl') return true;
    const spec = cur.row.spec as { breakevenAfterTp?: boolean };
    return (spec.breakevenAfterTp === true) === req.breakeven;
  });
}

// ---------- Request-level validation (pure) ----------

/**
 * Shape rules of an option protection set, judged against the live position.
 * The rules themselves live in `@hoko/schemas` (`optionProtectionSetError`)
 * so the web editor judges its drafts with the same function; the reason for
 * each rule is written there.
 */
export function validateOptionSet(args: {
  req: OptionProtectionSetRequest;
  positionQty: number;
  /**
   * The named existing legs as read now. Given: an existing leg sent back
   * unedited (`optionLegEdited`) is untouched and passes the side rules as
   * it is (#1543). Absent: every leg is judged (a set of new legs).
   */
  current?: ReadonlyMap<string, OptionCurrentLeg>;
  /** A TP of this position already filled (`positionTpFilledFor`, #1539) */
  tpFilled: boolean;
}): string | undefined {
  const { current } = args;
  return optionProtectionSetError(
    {
      breakeven: args.req.breakeven,
      legs: args.req.legs.map((l) => {
        const cur =
          current && l.origin.type === 'existing'
            ? current.get(`platform:${l.origin.conditionalId}`)
            : undefined;
        return { ...l, touched: !cur || optionLegEdited(l, cur) };
      }),
    },
    args.positionQty,
    { tpFilled: args.tpFilled },
  );
}

// ---------- Specs ----------

/** Live prices of the position's trigger axes, read once per submit */
export interface OptionPriceFrame {
  optionType: 'call' | 'put';
  /** Live average premium of the position: anchor of every leg */
  avgPremium: number;
  /** Live position size (base): the group's base */
  qty: number;
  /** Cross-contract sources' current prices */
  refPrices: Partial<Record<OptionRefSource, string>>;
  /** The option's own live premium per premium-axis track */
  currentPremium: Partial<Record<'premium' | 'premium_last', string>>;
}

/** Current price of a leg's source, on its own axis (undefined = unknown) */
export function currentOfSource(
  src: OptionProtectionTriggerSource,
  frame: Pick<OptionPriceFrame, 'refPrices' | 'currentPremium'>,
): number | undefined {
  const raw = isPremiumAxisSource(src)
    ? frame.currentPremium[src]
    : frame.refPrices[src];
  const n = Number(raw);
  return n > 0 ? n : undefined;
}

/**
 * The rule list the option planner plans one new leg from, at full size:
 * the editor's leg is an absolute level, i.e. a `price`-basis fixed rule, or
 * a trailing rule whose activation is the leg's activation price expressed
 * as a change off the reference. Ratio and stage come from the group layout
 * afterwards (`newOptionLegSpec`), so every leg plans as one whole-side rule.
 */
export function optionLegRules(
  leg: Leg,
  ref: number,
  favorableUp: boolean,
): PerpTpslRule[] | { error: string } {
  if (leg.kind === 'fixed') {
    return [
      {
        kind: 'fixed',
        side: leg.side,
        basis: 'price',
        value: leg.trigger as string,
        ratio: '100',
        exec: leg.exec.type,
        // A zero offset is "limit at the trigger price", stored without
        // the field (same as optionPatch)
        ...(leg.exec.type === 'limit' && Number(leg.exec.offsetPct ?? 0) > 0
          ? { offsetPct: leg.exec.offsetPct as string }
          : {}),
      },
    ];
  }
  const cb = leg.callback?.value as string;
  if (leg.side === 'sl') {
    return [
      {
        kind: 'trailing',
        side: 'sl',
        actBasis: 'change',
        cbMode: 'ratio',
        cb,
        ratio: '100',
      },
    ];
  }
  // A trailing TP activates on a favorable move first: the activation must
  // lie on the favorable side of the reference, else it is "activated" from
  // the start and the leg is a plain trailing stop in TP clothing
  const act = (Number(leg.trigger) / ref - 1) * 100 * (favorableUp ? 1 : -1);
  if (!(act > 0)) return { error: 'activation_not_favorable' };
  return [
    {
      kind: 'trailing',
      side: 'tp',
      actBasis: 'change',
      act: decStr(act),
      cbMode: 'ratio',
      cb,
      ratio: '100',
    },
  ];
}

/**
 * The spec of one new leg: the option planner's output for the leg's rule
 * (direction from call / put and the source axis, crossing checked against
 * the live premium / the source's current price), then the position-level
 * fields the editor owns: ratio and stage from the layout, the frozen base,
 * the breakeven flag of the set.
 */
export function newOptionLegSpec(args: {
  leg: Leg;
  frame: OptionPriceFrame;
  ratioPct: string;
  stageIndex?: number | undefined;
  breakeven: boolean;
}):
  | { ok: true; spec: ConditionalSpec }
  | { ok: false; status: 422 | 503; error: string } {
  const { leg, frame } = args;
  const premiumAxis = isPremiumAxisSource(leg.src);
  const anchorPremium = decStr(frame.avgPremium);
  const ref = premiumAxis
    ? frame.avgPremium
    : Number(frame.refPrices[leg.src as OptionRefSource]);
  if (!(ref > 0)) {
    return { ok: false, status: 503, error: 'trigger_reference_unavailable' };
  }
  // Favorable direction is an axis criterion: premium up; a cross-contract
  // source up for a call, down for a put
  const favorableUp = premiumAxis || frame.optionType === 'call';
  const rules = optionLegRules(leg, ref, favorableUp);
  if ('error' in rules) return { ok: false, status: 422, error: rules.error };
  const planned = planRulesToSpecs(rules, {
    market: 'option',
    optionType: frame.optionType,
    source: leg.src,
    anchorPremium,
    refPrices: frame.refPrices,
    currentPremium: frame.currentPremium,
  });
  if (!planned.ok) return { ok: false, status: 422, error: planned.reason };
  const skip = planned.skipped[0];
  if (skip) {
    return skip.reason.startsWith('no_ref_price')
      ? { ok: false, status: 503, error: 'trigger_reference_unavailable' }
      : { ok: false, status: 422, error: skip.reason };
  }
  const spec = planned.specs[0];
  if (!spec || (spec.kind !== 'tp' && spec.kind !== 'sl')) {
    return { ok: false, status: 422, error: 'leg_unplannable' };
  }
  const { stageIndex: _planned, ...rest } = spec;
  const base = {
    ...rest,
    ratioPct: args.ratioPct,
    ...(args.stageIndex !== undefined ? { stageIndex: args.stageIndex } : {}),
    baseQty: decStr(frame.qty),
  };
  // The activation price the user typed, not its round trip through a change
  // percentage (a few ulps off is still "not the number I entered")
  if (base.trailing && leg.side === 'tp' && leg.trigger !== undefined) {
    base.trailing = { ...base.trailing, activationPrice: leg.trigger };
  }
  if (base.kind === 'sl') {
    return {
      ok: true,
      spec: {
        ...base,
        kind: 'sl',
        ...(args.breakeven ? { breakevenAfterTp: true } : {}),
      },
    };
  }
  return { ok: true, spec: { ...base, kind: 'tp' } };
}

/**
 * Regroup an existing leg at position level: only the grouping fields
 * change — base, ratio, stage, anchor, breakeven flag — and every
 * order / lot basis is dropped (`baseLotId`, `baseManualClosed`), along with
 * `positionSide` / `marginMode` (never right on an option leg, see file
 * header). User-visible changes were applied by `planLegAmend` first.
 */
export function optionRegroupSpec(args: {
  spec: ConditionalSpec;
  ratioPct: string;
  stageIndex?: number | undefined;
  baseQty: number;
  avgPremium: number;
  breakeven: boolean;
}): ConditionalSpec {
  const s = args.spec;
  if (s.kind !== 'tp' && s.kind !== 'sl') return s;
  const {
    baseLotId: _lot,
    baseManualClosed: _manual,
    stageIndex: _stage,
    positionSide: _side,
    marginMode: _mode,
    ...rest
  } = s;
  const next = {
    ...rest,
    ratioPct: args.ratioPct,
    ...(args.stageIndex !== undefined ? { stageIndex: args.stageIndex } : {}),
    anchorPremium: decStr(args.avgPremium),
    baseQty: decStr(args.baseQty),
  };
  if (next.kind === 'sl') return { ...next, breakevenAfterTp: args.breakeven };
  return next;
}

/** The visible fields the user changed → the tpsl-domain amend patch */
export function optionPatch(
  leg: Leg,
  spec: ConditionalSpec,
  revision: number,
  /** The effective line shown on the panel (see optionCurrentOf) */
  shownTrigger: string | undefined,
): ConditionalAmendRequest {
  const patch: ConditionalAmendRequest = { expectedRevision: revision };
  if (spec.kind !== 'tp' && spec.kind !== 'sl') return patch;
  if (leg.kind === 'trailing' && spec.trailing) {
    const t: NonNullable<ConditionalAmendRequest['trailing']> = {};
    if (
      leg.trigger !== undefined &&
      !sameNum(leg.trigger, legActivationPrice(spec))
    ) {
      t.activationPrice = leg.trigger;
    }
    if (
      leg.callback &&
      !sameNum(leg.callback.value, spec.trailing.callbackPct)
    ) {
      t.callbackPct = leg.callback.value;
    }
    if (Object.keys(t).length) patch.trailing = t;
    return patch;
  }
  if (
    leg.trigger !== undefined &&
    !sameNum(leg.trigger, shownTrigger ?? spec.trigger?.price)
  ) {
    patch.triggerPrice = leg.trigger;
  }
  const exec: ConditionalExecution =
    leg.exec.type === 'limit'
      ? {
          type: 'limit',
          ...(leg.exec.offsetPct !== undefined && Number(leg.exec.offsetPct) > 0
            ? { limitOffsetPct: leg.exec.offsetPct }
            : {}),
        }
      : { type: 'market' };
  if (
    exec.type !== spec.execution.type ||
    !sameNum(exec.limitOffsetPct ?? '0', spec.execution.limitOffsetPct ?? '0')
  ) {
    patch.execution = exec;
  }
  return patch;
}

/**
 * Stage layout of the set: per side, because a side's distance is measured
 * on that side's own axis (one source per side, `validateOptionSet`) from
 * the source's current price — every stage of a side lies on the same side
 * of it, so nearer = triggers first. Trailing legs carry no line here and
 * go last (a TP tail after its stages, as the planner numbers it).
 *
 * Untouched legs from several opening orders may still mix sources on a
 * side (#1543: the side rules only bind touched legs); their order is then
 * not "nearest first". Harmless for engine: stage order only picks which
 * stage absorbs dust, and only once every other stage of the side is done
 * (`lastStageTarget`), so no stage closes more than its share either way.
 */
export function optionGroupLayout(
  legs: readonly Leg[],
  qty: number,
  sideRef: (side: 'tp' | 'sl') => number,
): Map<string, { ratioPct: string; stageIndex?: number }> {
  const out = new Map<string, { ratioPct: string; stageIndex?: number }>();
  for (const side of ['tp', 'sl'] as const) {
    const layout = groupLayout(
      legs
        .filter((l) => l.side === side)
        .map((l) => ({
          ref: l.ref,
          side: l.side,
          qty: l.qty,
          ...(l.kind === 'fixed' && l.trigger !== undefined
            ? { trigger: l.trigger }
            : {}),
        })),
      { qty, avgPrice: sideRef(side) },
    );
    for (const [k, v] of layout) out.set(k, v);
  }
  return out;
}

// ---------- Order detachment (decision a) ----------

/**
 * Detach opening orders from template propagation: `template_rebound` to
 * custom with the template columns cleared — the same shape a rebind to
 * custom leaves, so propagation's in-flight set (`orders.template_id =
 * template`) no longer lists them and no template edit rebuilds their legs
 * next to the position set. No new amendment kind: the panel and the
 * propagation reader already understand this one; `reason` says why.
 */
async function detachSourceOrders(
  handle: Db | Tx,
  bySource: ReadonlyMap<string, readonly string[]>,
): Promise<void> {
  for (const [orderId, legIds] of bySource) {
    const amendment: OrderTpslAmendment = {
      at: Date.now(),
      kind: 'template_rebound',
      actor: 'user',
      to: 'custom',
      legIds: [...legIds],
      reason: 'position_protection',
    };
    await handle
      .update(orders)
      .set({
        templateId: null,
        templateVersion: null,
        tpsl: attributionPatchSql(
          // The legs are the position's now: no order-level rules text to
          // show as "current"
          { currentTemplate: 'custom', currentRules: undefined },
          amendment,
        ),
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId));
  }
}

// ---------- Main flow ----------

type PrivateClient = ReturnType<
  ReturnType<typeof getAdapter>['createPrivateClient']
>;

async function liveTicker(
  exchange: OptionTradeExchange,
  symbol: string,
  simulated: boolean,
): Promise<Ticker | undefined> {
  try {
    const tag = marketEnvTag(exchange, simulated);
    return await withTimeout(
      cached(`tkr:${exchange}${tag}:${symbol}`, 3_000, () =>
        getPublicClient(exchange, { simulated }).getTicker({
          exchange,
          marketType: 'option',
          symbol,
        }),
      ),
      READ_TIMEOUT_MS,
    );
  } catch (e) {
    console.warn(
      `[option-protection] ticker unavailable ${exchange}/${symbol}: ${e instanceof Error ? e.message : e}`,
    );
    return undefined;
  }
}

export async function setOptionPositionProtection(
  userId: string,
  req: OptionProtectionSetRequest,
): Promise<OptionProtectionSetResult> {
  if (!isOptionTradeExchange(req.exchange)) {
    return fail(501, 'exchange_not_supported');
  }
  const exchange = req.exchange;
  // Idempotent replay first: before any check that can fail for external
  // reasons (same iron rule as the order path and the perp editor)
  try {
    const replay = await readReceipt(userId, req);
    if (replay) return replay;
  } catch {
    return fail(503, 'lock_unavailable');
  }

  const resolved = await resolveOptionAccount(userId, exchange, req.accountId);
  if ('ok' in resolved) {
    // An undecryptable ciphertext is a server-side problem: kept 500 so it
    // stays visible to 5xx monitoring (4c audit #3)
    return fail(resolved.status === 500 ? 500 : 422, resolved.error);
  }
  const account = resolved.row;

  // Legs close out with the contract: without an expiry they'd stay in the
  // active set forever
  const expiryTs = optionExpiryTsFromSymbol(req.symbol);
  if (expiryTs === undefined) return fail(422, 'contract_expiry_unknown');
  if (expiryTs <= Date.now()) return fail(422, 'contract_expired');

  // Unreadable → refused below (422 instrument_meta_unavailable) unless the
  // request only removes legs: removals set no size (#1547)
  let meta: { lotSize: number; minTradeSize: number } | undefined;
  try {
    meta = await optionInstrumentMeta(exchange, req.symbol, account.simulated);
  } catch {
    meta = undefined;
  }

  const groupId = optionPositionProtectionGroupId({
    accountId: account.id,
    symbol: req.symbol,
    idempotencyKey: req.idempotencyKey,
  });
  const scope: PositionScope = {
    userId,
    accountId: account.id,
    symbol: req.symbol,
    side: 'long',
    marketType: 'option',
  };

  try {
    const outcome = await withRequiredLock(
      closeLockKey(account.id, req.symbol),
      LOCK_TTL_MS,
      async (token): Promise<OptionProtectionSetResult> => {
        // Renewer created as soon as the lock is taken (#522)
        const renew = lockRenewer(
          [[closeLockKey(account.id, req.symbol), token]],
          LOCK_TTL_MS,
        );
        const lockLost = () =>
          fail(lockRenewFailureStatus(renew.failure), renew.failure);
        // Concurrent requests with the same key: the later one gets the ack
        // after waiting for the lock
        const replay = await readReceipt(userId, req);
        if (replay) return replay;

        const client: PrivateClient = getAdapter(exchange).createPrivateClient(
          resolved.credentials,
          optionAdapterConfig(exchange),
        );
        try {
          // — Live position: base of the group, anchor of every leg. A
          // request with no legs only removes, so it isn't read at all; one
          // whose read fails can still go through as removals only, decided
          // once its legs are read (optionRemovalsOnly, #1547) —
          let position: { qty: number; avgPremium: number } | undefined;
          if (req.legs.length > 0) {
            let mine: Position[] | undefined;
            try {
              mine = (
                await withTimeout(
                  client.getPositions('option'),
                  READ_TIMEOUT_MS,
                )
              ).filter((p) => p.ref.symbol === req.symbol);
            } catch (e) {
              console.warn(
                `[option-protection] live position read failed account=${account.id}: ${e instanceof Error ? e.message : e}`,
              );
            }
            if (mine) {
              const longs = mine.filter(
                (p) => p.side === 'long' && Number(p.quantity) > 0,
              );
              const qty = longs.reduce((n, p) => n + Number(p.quantity), 0);
              if (!(qty > 0)) {
                // Option protection is a buyer's: a short has no TP / SL here
                return fail(
                  422,
                  mine.some((p) => p.side === 'short' && Number(p.quantity) > 0)
                    ? 'short_position_unsupported'
                    : 'position_gone',
                );
              }
              const avgPremium =
                longs.reduce(
                  (n, p) =>
                    n + Number(p.quantity) * (Number(p.entryPrice) || 0),
                  0,
                ) / qty;
              if (!(avgPremium > 0)) return fail(422, 'anchor_unavailable');
              position = { qty, avgPremium };
            }
          }

          if (!(await renew())) return lockLost();

          // — Read the named legs + CAS —
          const named = [
            ...req.legs.flatMap((l) =>
              l.origin.type === 'existing' ? [l.origin.conditionalId] : [],
            ),
            ...req.remove.map((r) => r.origin.conditionalId),
          ];
          const rows = named.length
            ? await db.query.conditionalOrders.findMany({
                where: and(
                  inArray(conditionalOrders.id, named),
                  eq(conditionalOrders.userId, userId),
                  eq(conditionalOrders.exchangeAccountId, account.id),
                  eq(conditionalOrders.symbol, req.symbol),
                  eq(conditionalOrders.marketType, 'option'),
                  inArray(conditionalOrders.kind, ['tp', 'sl']),
                  // triggered is read too: for a leg the user wants to keep
                  // it is "not adoptable" (422), for a removal "gone" (409)
                  inArray(conditionalOrders.status, [
                    'pending',
                    'active',
                    'triggered',
                  ]),
                ),
              })
            : [];
          const sourceIds = [
            ...new Set(
              rows.flatMap((r) => (r.sourceOrderId ? [r.sourceOrderId] : [])),
            ),
          ];
          const sources = sourceIds.length
            ? await db.query.orders.findMany({
                where: inArray(orders.id, sourceIds),
                columns: { id: true, status: true, filledQuantity: true },
              })
            : [];
          const sourceById = new Map(sources.map((o) => [o.id, o]));
          const current = new Map<string, OptionCurrentLeg>();
          for (const r of rows) {
            const cur = optionCurrentOf(
              r,
              r.sourceOrderId
                ? sourceById.get(r.sourceOrderId)?.filledQuantity
                : undefined,
            );
            if (cur) current.set(cur.key, cur);
          }
          const ops = classifyOptionLegs(req.legs, current);
          const cas = casCheck(ops, req.remove, current);
          // A triggered leg's child order is in flight: it can't be canceled
          // any more, so a removal naming it no longer edits the set the
          // user saw (same as the perp editor's "gone")
          for (const r of req.remove) {
            if (
              current.get(`platform:${r.origin.conditionalId}`)?.status ===
                'triggered' &&
              !cas.gone.includes(r.ref)
            ) {
              cas.gone.push(r.ref);
            }
          }
          if (cas.stale.length || cas.gone.length) {
            return fail(409, 'protection_stale', cas);
          }

          // — Execution's tail, shared by the removals-only path —
          const cancelPlatform = async (id: string): Promise<StepResult> => {
            if (!(await renew())) return { ok: false, error: renew.failure };
            try {
              const row = current.get(`platform:${id}`)?.row;
              // Removing an order's leg is an edit of the position's
              // protection too: detach the order first (decision a), so a
              // template edit can't bring the leg back
              if (row?.sourceOrderId) {
                await detachSourceOrders(
                  db,
                  new Map([[row.sourceOrderId, [id]]]),
                );
              }
              const r = await cancelConditionalOrder(userId, id);
              return r.ok ? { ok: true } : { ok: false, error: r.error };
            } catch (e) {
              console.error(
                `[ALERT][option-protection] cancel threw account=${account.id} leg=${id}: ${e instanceof Error ? e.message : e}`,
              );
              return { ok: false, error: 'internal_error' };
            }
          };
          const refuse = async (): Promise<StepResult> => ({
            ok: false,
            error: 'carrier_unsupported',
          });
          const settle = async (
            planOps: readonly Op[],
            writePlatform: ProtectionOps<Leg>['writePlatform'],
          ): Promise<OptionProtectionSetResult> => {
            const items = await runProtectionPlan({
              target: 'platform',
              ops: planOps,
              removals: req.remove,
              io: {
                placeNative: refuse,
                cancelNative: refuse,
                amendNative: refuse,
                writePlatform,
                cancelPlatform,
              },
            });
            // Backstops left without a user leg in their group (#1488):
            // removal-only submits, removals after a regroup. Still under the
            // close lock. Only those with no job left go (#1539 re-review A)
            await cancelOrphanedBackstops(scope, {
              removedIds: req.remove.map((r) => r.origin.conditionalId),
            });
            // Only took legs away: the coverage the group's backstop follows
            // changed with no platform write to reconcile it (#1548)
            await reconcileBackstopsAfterRemovals({
              userId,
              accountId: account.id,
              ref: {
                exchange,
                marketType: 'option',
                symbol: req.symbol,
              },
              scope,
              removedIds: platformRemovalsWithoutWrite({
                target: 'platform',
                ops: planOps,
                removals: req.remove,
                items,
              }),
              clientRef: (g) =>
                optionClientRef(
                  userId,
                  req.idempotencyKey,
                  `breakevenBackstop:${g}`,
                ),
              expiryTs,
            });
            const receipt: OptionProtectionSetReceipt = {
              ok: items.every((i) => i.ok),
              targetCarrier: 'platform',
              ...(planOps.some((o) => o.op !== 'keep') ? { groupId } : {}),
              items,
            };
            console.log(
              `[audit] option protection set user=${userId} account=${account.id} symbol=${req.symbol} breakeven=${req.breakeven} ok=${receipt.ok} items=${items.map((i) => `${i.ref}:${i.action}:${i.ok ? 'ok' : (i.error ?? 'fail')}`).join(',')}`,
            );
            await storeReceipt(userId, req, receipt);
            return { ok: true, receipt };
          };

          if (!position) {
            // No live position (not read, or the read failed): only a
            // request that takes legs away goes on (#1547). The legs it sends
            // back stay exactly as they are — kept, not regrouped: regrouping
            // re-bases them on the position, which is what couldn't be read
            if (
              !optionRemovalsOnly(
                req,
                current,
                (await positionBackstops(db, scope)).length > 0,
              )
            ) {
              return fail(503, 'position_check_unavailable');
            }
            console.log(
              `[option-protection] removals only without a live position account=${account.id} symbol=${req.symbol} remove=${req.remove.length}`,
            );
            return settle(
              ops.map(
                (o): Op =>
                  o.op === 'regroup'
                    ? { op: 'keep', leg: o.leg, origin: o.origin }
                    : o,
              ),
              async () => new Map(),
            );
          }
          const { qty, avgPremium } = position;
          if (!meta) return fail(422, 'instrument_meta_unavailable');
          const grid = meta;

          // Shape of the set, after the named legs are read: a leg sent back
          // unedited is judged as it is stored, not as a new leg (#1543)
          // Read only when breakeven is asked for (#1539 re-review B)
          const tpFilled = req.breakeven
            ? await positionTpFilledFor(
                userId,
                scope,
                rows.map((r) => r.id),
              )
            : false;
          const invalid = validateOptionSet({
            req,
            positionQty: qty,
            current,
            tpFilled,
          });
          if (invalid) return fail(422, invalid);

          // — Adoptability of every kept / changed existing leg —
          const regroups = ops.filter(
            (o): o is Extract<Op, { op: 'regroup' }> => o.op === 'regroup',
          );
          const children = await childOrdersForLegs(
            db,
            regroups.map((g) => g.origin.conditionalId),
          );
          const inFlight = new Set(children.map((c) => c.conditionalOrderId));
          for (const g of regroups) {
            const cur = current.get(`platform:${g.origin.conditionalId}`);
            if (!cur)
              return fail(409, 'protection_stale', { gone: [g.leg.ref] });
            const source = cur.row.sourceOrderId
              ? sourceById.get(cur.row.sourceOrderId)
              : undefined;
            const adoptable =
              // pending = its opening order hasn't filled: nothing to protect
              // yet; triggered = its close is running
              cur.status === 'active' &&
              !inFlight.has(cur.id) &&
              // A plan order's leg without its order yet belongs to the plan
              !(
                cur.row.sourceOrderId === null && cur.row.planRequestId !== null
              ) &&
              // An opening order still filling would move the base under the
              // leg after we froze it
              !(
                source &&
                (OPEN_STATUSES as readonly string[]).includes(source.status)
              );
            if (!adoptable) {
              console.log(
                `[option-protection] leg_not_adoptable account=${account.id} leg=${cur.id} status=${cur.status} inFlight=${inFlight.has(cur.id)} source=${source?.status ?? '-'}`,
              );
              return fail(422, 'leg_not_adoptable');
            }
            if (g.leg.kind !== (cur.trailing ? 'trailing' : 'fixed')) {
              return fail(422, 'leg_kind_not_amendable');
            }
            // Option sources aren't prices of one instrument (premium 0.05 vs
            // BTC 90k): switching source is a different leg — remove + add
            if (g.leg.src !== cur.source) {
              return fail(422, 'trigger_source_not_amendable');
            }
          }

          // — Sizes on the contract grid (#1427 rule): only sizes this
          // request sets; a resting leg left at its size never blocks —
          for (const op of ops) {
            const cur =
              op.op === 'regroup'
                ? current.get(`platform:${op.origin.conditionalId}`)
                : undefined;
            const setByRequest =
              op.op === 'place' ||
              cur?.quantity === undefined ||
              !sameNum(op.leg.qty, cur.quantity);
            if (!setByRequest) continue;
            const err = legQtyGridError(Number(op.leg.qty), grid);
            if (err) return fail(422, err);
          }

          // — Two legs on one side at one price (why: duplicateLegPrice).
          // Unnamed live legs on the contract are read too — except this
          // request's own legs from an earlier attempt whose ack was lost:
          // the write recognizes them by client_ref and keeps them, so they
          // are the same legs, not a second copy at the same price —
          const ownRefs = new Set(
            ops.flatMap((o) =>
              o.op === 'place'
                ? [optionClientRef(userId, req.idempotencyKey, o.leg.ref)]
                : [],
            ),
          );
          const others = (
            await db.query.conditionalOrders.findMany({
              where: and(
                eq(conditionalOrders.userId, userId),
                eq(conditionalOrders.exchangeAccountId, account.id),
                eq(conditionalOrders.symbol, req.symbol),
                eq(conditionalOrders.marketType, 'option'),
                inArray(conditionalOrders.kind, ['tp', 'sl']),
                eq(conditionalOrders.status, 'active'),
              ),
            })
          ).flatMap((r) => {
            if (r.clientRef && ownRefs.has(r.clientRef)) return [];
            const cur = optionCurrentOf(r);
            return cur ? [cur] : [];
          });
          const dup = duplicateLegPrice({
            ops,
            removals: req.remove,
            current,
            others,
          });
          if (dup) {
            console.log(
              `[option-protection] duplicate_leg_price account=${account.id} symbol=${req.symbol} leg=${dup.side} price=${dup.price}`,
            );
            return fail(422, 'duplicate_leg_price');
          }
          if (!(await renew())) return lockLost();

          // — Prices of the axes, read once for the whole batch —
          const needs = new Set<OptionRefSource>(
            req.legs.flatMap((l) =>
              isPremiumAxisSource(l.src) ? [] : [l.src as OptionRefSource],
            ),
          );
          const premiumLegs = req.legs.some((l) => isPremiumAxisSource(l.src));
          const [refPrices, ticker] = await Promise.all([
            needs.size
              ? fetchRefPrices(
                  exchange,
                  account.simulated,
                  underlyingOf(req.symbol),
                  needs,
                )
              : Promise.resolve({}),
            premiumLegs
              ? liveTicker(exchange, req.symbol, account.simulated)
              : Promise.resolve(undefined),
          ]);
          const currentPremium: OptionPriceFrame['currentPremium'] = {};
          if (ticker) {
            for (const src of ['premium', 'premium_last'] as const) {
              const v = refPriceOfSource(src, ticker);
              if (v !== undefined) currentPremium[src] = String(v);
            }
          }
          const frame: OptionPriceFrame = {
            optionType: optionTypeOf(req.symbol),
            avgPremium,
            qty,
            refPrices,
            currentPremium,
          };
          /**
           * A leg this request places or moves must be judged against the
           * live price of its own source: a premium stop above the entry is
           * a legitimate profit lock on a running position, and the only way
           * to tell it from one that fires at once is the current premium.
           * Unknown → refuse (503) rather than fall back to the entry: this
           * write goes active immediately, so a crossed leg closes the
           * position on engine's next tick.
           */
          const judged = ops.filter(
            (o) => o.op === 'place' || (o.op === 'regroup' && o.changed),
          );
          if (
            judged.some((o) => currentOfSource(o.leg.src, frame) === undefined)
          ) {
            return fail(503, 'trigger_reference_unavailable');
          }
          if (!(await renew())) return lockLost();

          // — Layout + new specs —
          const sideRef = (side: 'tp' | 'sl') => {
            const src = req.legs.find((l) => l.side === side)?.src;
            const now = src ? currentOfSource(src, frame) : undefined;
            if (now !== undefined) return now;
            if (!src || isPremiumAxisSource(src)) return avgPremium;
            // Only kept legs on this side and no current price: their own
            // reference at creation orders them the same way (all on one side)
            const kept = req.legs.find(
              (l) => l.side === side && l.origin.type === 'existing',
            );
            const row =
              kept && kept.origin.type === 'existing'
                ? current.get(`platform:${kept.origin.conditionalId}`)?.row
                : undefined;
            const spec = row?.spec;
            return spec && (spec.kind === 'tp' || spec.kind === 'sl')
              ? Number(spec.trigger?.refPrice ?? avgPremium)
              : avgPremium;
          };
          const layout = optionGroupLayout(req.legs, qty, sideRef);
          const builtSpecs = new Map<string, ConditionalSpec>();
          for (const o of ops) {
            if (o.op !== 'place') continue;
            const l = layout.get(o.leg.ref);
            if (!l) continue;
            const built = newOptionLegSpec({
              leg: o.leg,
              frame,
              ratioPct: l.ratioPct,
              stageIndex: l.stageIndex,
              breakeven: req.breakeven,
            });
            if (!built.ok) return fail(built.status, built.error);
            builtSpecs.set(o.leg.ref, built.spec);
          }
          // A new trailing stop's hard line (anchor − callback) may already
          // be under the live premium on a position deep in loss
          if (ticker) {
            const t = ticker;
            const crossed = dropCrossedAbsoluteLegs(
              [...builtSpecs.values()],
              (src) => refPriceOfSource(src, t),
            );
            const reason = crossed.skipped[0]?.reason;
            if (reason) {
              return fail(
                422,
                reason.startsWith('hard_stop')
                  ? 'hard_stop_crossed'
                  : 'trigger_price_crossed',
              );
            }
          }
          if (!(await renew())) return lockLost();

          // — Execute: platform only —
          return settle(ops, (w) =>
            writeOptionPlatformLegs({
              userId,
              req,
              accountId: account.id,
              groupId,
              frame,
              expiryTs,
              layout,
              builtSpecs,
              renew,
              priorIds: rows.map((r) => r.id),
              scope,
              current,
              ...w,
            }),
          );
        } finally {
          await client.close?.().catch(() => {});
        }
      },
    );
    if (!outcome.acquired) return fail(409, 'close_in_progress');
    return outcome.value;
  } catch (e) {
    if (e instanceof LockUnavailableError) return fail(503, 'lock_unavailable');
    throw e;
  }
}

// ------- One transaction: new legs + regroup / adoption + backstop -------

/** Exported for the real-DB tests (root tests/) only */
export async function writeOptionPlatformLegs(args: {
  userId: string;
  req: OptionProtectionSetRequest;
  accountId: string;
  groupId: string;
  frame: OptionPriceFrame;
  expiryTs: number;
  layout: Map<string, { ratioPct: string; stageIndex?: number }>;
  builtSpecs: Map<string, ConditionalSpec>;
  renew: () => Promise<boolean>;
  /** Every named leg (kept / changed / removed): the #1474 evidence */
  priorIds: readonly string[];
  scope: PositionScope;
  current: ReadonlyMap<string, OptionCurrentLeg>;
  places: readonly Leg[];
  replacements: readonly Leg[];
  regroups: readonly Extract<Op, { op: 'regroup' }>[];
}): Promise<PlatformWriteResult> {
  const out: PlatformWriteResult = new Map();
  const failAll = (error: string) => {
    for (const l of [...args.places, ...args.replacements]) {
      out.set(l.ref, { ok: false, error });
    }
    for (const g of args.regroups) out.set(g.leg.ref, { ok: false, error });
    return out;
  };
  // Legs take effect on write and nothing compensates: confirm the lock one
  // last time (#555)
  if (!(await args.renew())) return failAll('lock_lost');
  // Options never migrate: a replacement here would be a bug upstream
  if (args.replacements.length) return failAll('carrier_unsupported');
  const refs = args.places.map((l) =>
    optionClientRef(args.userId, args.req.idempotencyKey, l.ref),
  );
  try {
    const leaving = new Set([
      ...args.regroups.map((g) => g.origin.conditionalId),
      ...args.req.remove.map((r) => r.origin.conditionalId),
    ]);
    // A backstop this write takes over is evidence too: an armed one only
    // exists because a TP filled (#1488)
    const takenBackstops = await orphanedBackstops(
      db,
      await positionBackstops(db, args.scope),
      leaving,
    );
    const tpFilled = await positionTpAlreadyFilled(args.userId, [
      ...args.priorIds,
      ...takenBackstops.map((b) => b.id),
    ]);
    await db.transaction(async (tx) => {
      // Idempotent: a replay whose ack was lost recognizes stored legs by
      // client_ref
      const existing = refs.length
        ? await tx.query.conditionalOrders.findMany({
            where: inArray(conditionalOrders.clientRef, refs),
            columns: { id: true, clientRef: true },
          })
        : [];
      const byRef = new Map(existing.map((r) => [r.clientRef, r.id]));
      const fresh: { clientRef: string; spec: ConditionalSpec }[] = [];
      for (const [i, leg] of args.places.entries()) {
        const clientRef = refs[i] as string;
        if (byRef.has(clientRef)) continue;
        const spec = args.builtSpecs.get(leg.ref);
        if (!spec) throw new Error(`spec missing for ${leg.ref}`);
        fresh.push({ clientRef, spec });
      }
      const stored = await insertTpslLegs(
        tx,
        {
          userId: args.userId,
          account: { id: args.accountId },
          ref: {
            exchange: args.req.exchange,
            marketType: 'option',
            symbol: args.req.symbol,
          },
          // Protecting an existing position: active right away, no source
          // order (position-level)
          legStatus: 'active',
          groupId: args.groupId,
          expiryTs: args.expiryTs,
          audit: false,
        },
        fresh.map(({ clientRef, spec }) => ({
          spec,
          clientRef,
          ...(tpFilled ? { state: { breakevenTpFilled: true } } : {}),
        })),
      );
      for (const r of stored) {
        if (r.clientRef) byRef.set(r.clientRef, r.id);
      }
      for (const [i, leg] of args.places.entries()) {
        const id = byRef.get(refs[i] as string);
        if (!id) throw new Error('insert returned nothing');
        out.set(leg.ref, { ok: true, id });
      }

      const adoptedBySource = new Map<string, string[]>();
      for (const g of args.regroups) {
        const row = await tx.query.conditionalOrders.findFirst({
          where: and(
            eq(conditionalOrders.id, g.origin.conditionalId),
            eq(conditionalOrders.userId, args.userId),
            // Adoptable = active (checked before the write; rechecked here
            // because engine may have triggered it since)
            eq(conditionalOrders.status, 'active'),
          ),
        });
        if (!row) throw new ProtectionWriteConflict(g.leg.ref, 'order_gone');
        let spec: ConditionalSpec = row.spec;
        let state: ConditionalState = {
          ...(row.state ?? {}),
          ...(tpFilled ? { breakevenTpFilled: true } : {}),
        };
        const changes: string[] = [];
        if (g.changed) {
          const cur = args.current.get(`platform:${row.id}`);
          const refPrice = cur?.source
            ? currentOfSource(cur.source, args.frame)
            : undefined;
          const planned = planLegAmend({
            spec,
            state,
            patch: optionPatch(
              g.leg,
              spec,
              row.revision,
              legEffectiveTriggerPrice(spec, state),
            ),
            laddered: false,
            grouped: true,
            actor: 'user',
            marketType: 'option',
            ...(refPrice !== undefined ? { refPrice } : {}),
          });
          if (!planned.ok && planned.error !== 'no_changes') {
            throw new ProtectionWriteConflict(g.leg.ref, planned.error);
          }
          if (planned.ok) {
            spec = planned.planned.nextSpec;
            state = planned.planned.nextState;
            changes.push(...planned.planned.fields);
          }
        }
        const l = args.layout.get(g.leg.ref);
        if (!l) throw new ProtectionWriteConflict(g.leg.ref, 'layout_missing');
        const nextSpec = optionRegroupSpec({
          spec,
          ratioPct: l.ratioPct,
          stageIndex: l.stageIndex,
          baseQty: args.frame.qty,
          avgPremium: args.frame.avgPremium,
          breakeven: args.req.breakeven,
        });
        const adopting = !positionScoped(row);
        // Legs already in this group with unchanged encoding aren't rewritten:
        // a needless revision bump would 409 an amend dialog open elsewhere
        if (
          !adopting &&
          row.groupId === args.groupId &&
          changes.length === 0 &&
          canonical(nextSpec) === canonical(row.spec)
        ) {
          out.set(g.leg.ref, { ok: true, id: row.id });
          continue;
        }
        const fields = specHistoryFields({
          columns: [
            ...(row.groupId === args.groupId ? [] : ['groupId']),
            ...(adopting ? ['scope'] : []),
          ],
          planned: changes,
          prevSpec: row.spec,
          nextSpec,
          prevState: row.state ?? {},
          nextState: state,
        });
        // CAS on the revision read here: any concurrent change rolls the
        // whole write back. Adoption clears the source order / plan request
        // (the leg is the position's now) and sets the contract expiry
        const updated = await tx.execute(sql`
          update hoko.conditional_orders
             set spec = ${JSON.stringify(nextSpec)}::jsonb,
                 state = ${JSON.stringify(state)}::jsonb,
                 group_id = ${args.groupId}::uuid,
                 source_order_id = null,
                 plan_request_id = null,
                 expires_at = ${new Date(args.expiryTs).toISOString()}::timestamptz,
                 revision = revision + 1,
                 amended_at = now(),
                 spec_history = coalesce(spec_history, '[]'::jsonb) || ${JSON.stringify(
                   [
                     {
                       at: Date.now(),
                       actor: 'user',
                       reason: 'manual_amend',
                       fromRevision: row.revision,
                       fields,
                       prevSpec: row.spec,
                     },
                   ],
                 )}::jsonb,
                 updated_at = now()
           where id = ${row.id}::uuid
             and revision = ${row.revision}
             and status = 'active'
          returning id`);
        if ([...updated].length === 0) {
          throw new ProtectionWriteConflict(g.leg.ref, 'revision_conflict');
        }
        if (row.sourceOrderId) {
          const ids = adoptedBySource.get(row.sourceOrderId) ?? [];
          ids.push(row.id);
          adoptedBySource.set(row.sourceOrderId, ids);
        }
        out.set(g.leg.ref, { ok: true, id: row.id });
      }
      // Same transaction as the adoption: a leg can't be the position's
      // while its order still propagates
      await detachSourceOrders(tx, adoptedBySource);
      await reconcileProtectionBackstop(tx, {
        userId: args.userId,
        accountId: args.accountId,
        ref: {
          exchange: args.req.exchange,
          marketType: 'option',
          symbol: args.req.symbol,
        },
        groupId: args.groupId,
        scope: args.scope,
        tpFilled,
        leaving,
        take: 'emptied',
        // A stop-less set carries breakeven only here (#1645)
        breakeven: args.req.legs.length ? args.req.breakeven : undefined,
        removed: new Set(args.req.remove.map((r) => r.origin.conditionalId)),
        clientRef: optionClientRef(
          args.userId,
          args.req.idempotencyKey,
          'breakevenBackstop',
        ),
        expiryTs: args.expiryTs,
      });
    });
  } catch (e) {
    // Single transaction: any row failing rolls back the whole batch; the
    // ref named in the error carries the specific reason
    const error =
      e instanceof ProtectionWriteConflict
        ? e.reason
        : 'platform_create_failed';
    if (!(e instanceof ProtectionWriteConflict)) {
      console.error(
        `[ALERT][option-protection] platform write FAILED account=${args.accountId} symbol=${args.req.symbol}: ${e instanceof Error ? e.message : e}`,
      );
    }
    failAll('platform_write_rolled_back');
    if (e instanceof ProtectionWriteConflict) {
      out.set(e.ref, { ok: false, error });
    } else for (const k of out.keys()) out.set(k, { ok: false, error });
  }
  return out;
}
