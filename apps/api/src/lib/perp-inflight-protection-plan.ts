import type {
  ConditionalSpec,
  PerpInflightLeg,
  PerpInflightNativeSeen,
  PerpInflightProtectionSetRequest,
  PerpProtectionLeg,
} from '@hoko/schemas';
import {
  breakevenBlocker,
  isBreakevenBackstop,
  ladderBlocker,
  limitOnFillSide,
  perpInflightExistingKey,
  perpLegUp,
} from '@hoko/schemas';
import { newLegSpec, type SpecBuildError } from './perp-protection-set-plan';
import { decStr, groupLayout, sameNum } from './protection-set-plan';

/**
 * The **pure part** of the in-flight protection set (#1666): CAS against the
 * current legs, request validation and the platform specs. IO (reading the
 * current legs, the transaction, the exchange) is in
 * `perp-inflight-protection-set.ts`; split so the parts that decide "what
 * gets written" are unit-testable without an exchange or a database.
 */

/** An attached native leg of the source order as read right now */
export interface InflightNativeLeg {
  side: 'tp' | 'sl';
  triggerPrice: string;
  orderPrice?: string;
  source?: 'last' | 'mark' | 'index';
  /**
   * Limit orders only: the frozen leg's three-state `registered`. `false` =
   * a phantom leg the exchange never registered — removing it is local only
   */
  registered?: boolean;
}

/** A platform leg bound to the source order as read right now */
export interface InflightPlatformLeg {
  id: string;
  revision: number;
  status: string;
  spec: ConditionalSpec;
}

export interface InflightCurrent {
  native: InflightNativeLeg[];
  /** User legs (breakeven backstops excluded: the server manages those) */
  platform: InflightPlatformLeg[];
  backstops: InflightPlatformLeg[];
}

/** Split a source order's live tp/sl rows into user legs and backstops */
export function splitPlatformRows(rows: readonly InflightPlatformLeg[]): {
  platform: InflightPlatformLeg[];
  backstops: InflightPlatformLeg[];
} {
  return {
    platform: rows.filter((r) => !isBreakevenBackstop(r.spec)),
    backstops: rows.filter((r) => isBreakevenBackstop(r.spec)),
  };
}

export function nativeSeenMatches(
  cur: InflightNativeLeg,
  seen: PerpInflightNativeSeen,
): boolean {
  return (
    sameNum(cur.triggerPrice, seen.triggerPrice) &&
    sameNum(cur.orderPrice, seen.orderPrice) &&
    (seen.source === undefined ||
      cur.source === undefined ||
      cur.source === seen.source)
  );
}

/**
 * CAS of the whole request against the current legs.
 *
 * - a named leg that is gone → `gone` (its ref);
 * - a named leg whose current value differs from `seen` → `stale` (its ref);
 * - a current leg the request names **nowhere** → `stale` (its key:
 *   `native:tp` / `platform:<id>`). This is the in-flight set's full-coverage
 *   rule (see the schema): a leg added elsewhere since the client read the
 *   set would otherwise be silently kept next to a set the user built
 *   without it — or, on a migration, left native beside the new platform
 *   legs (two carriers, each closing once).
 */
export function inflightCas(
  req: Pick<PerpInflightProtectionSetRequest, 'legs' | 'remove'>,
  cur: Pick<InflightCurrent, 'native' | 'platform'>,
): { stale: string[]; gone: string[] } {
  const stale: string[] = [];
  const gone: string[] = [];
  const named = new Set<string>();
  const named0 = [
    ...req.legs.map((l) => ({ ref: l.ref, side: l.side, origin: l.origin })),
    ...req.remove.map((r) => ({ ref: r.ref, side: r.side, origin: r.origin })),
  ];
  for (const n of named0) {
    if (n.origin.type === 'new') continue;
    named.add(perpInflightExistingKey(n.origin, n.side));
    if (n.origin.carrier === 'native') {
      const c = cur.native.find((l) => l.side === n.side);
      if (!c) gone.push(n.ref);
      else if (!nativeSeenMatches(c, n.origin.seen)) stale.push(n.ref);
      continue;
    }
    const id = n.origin.conditionalId;
    const c = cur.platform.find((l) => l.id === id);
    if (!c) gone.push(n.ref);
    else if (c.revision !== n.origin.seen.revision) stale.push(n.ref);
  }
  for (const c of cur.native) {
    const key = `native:${c.side}`;
    if (!named.has(key)) stale.push(key);
  }
  for (const c of cur.platform) {
    const key = `platform:${c.id}`;
    if (!named.has(key)) stale.push(key);
  }
  return { stale, gone };
}

export type InflightValidationError =
  | 'breakeven_without_tp'
  | 'breakeven_tp_closes_all'
  | 'tp_trigger_side_invalid'
  | 'sl_trigger_side_invalid'
  | 'limit_price_beyond_trigger'
  | 'qty_below_min_size'
  /** Breakeven ladder (#2232) on a set it can't climb: `ladderBlocker` */
  | 'breakeven_ladder_tp_not_fixed'
  | 'breakeven_ladder_too_few_rungs';

/**
 * Request checks that don't depend on the carrier.
 *
 * Direction is judged against the **anchor** — the best estimate of the fill
 * price (limit order: its price; plan order: `tpslAnchorPrice` of the
 * trigger / order price) — never the current price: the legs only exist once
 * the order fills, and they fill near the anchor. A TP below a buy order's
 * price closes the moment it fills; a SL above it likewise. Same basis as
 * `/orders/tpsl` (`planAttachedLeg`) and the plan order's attached amend.
 * Trailing stops tracking from entry have no line to judge.
 */
export function validateInflight(args: {
  req: Pick<
    PerpInflightProtectionSetRequest,
    'legs' | 'breakeven' | 'breakevenMode'
  >;
  /** Opening side of the source order (buy = long) */
  side: 'buy' | 'sell';
  anchor: number;
  /** Source order size (base) and the contract minimum (base, ≤0 unknown) */
  orderQty: number;
  minTradeSize: number;
}): InflightValidationError | undefined {
  const { req } = args;
  if (req.legs.length && req.breakeven) {
    const b = breakevenBlocker(
      req.legs.map((l) => ({ side: l.side, qty: l.ratioPct })),
      '100',
    );
    if (b === 'no_take_profit') return 'breakeven_without_tp';
    if (b === 'tp_closes_all') return 'breakeven_tp_closes_all';
    // An order not filled yet has no filled rung: the shape alone decides
    if (req.breakevenMode === 'ladder') {
      const l = ladderBlocker(
        req.legs.map((leg) => ({
          side: leg.side,
          qty: leg.ratioPct,
          fixed: leg.kind === 'fixed',
        })),
        '100',
      );
      if (l === 'ladder_tp_not_fixed') return 'breakeven_ladder_tp_not_fixed';
      if (l === 'ladder_too_few_rungs') return 'breakeven_ladder_too_few_rungs';
    }
  }
  for (const l of req.legs) {
    if (l.trigger === undefined) continue;
    const up = perpLegUp(
      l.side === 'tp' ? 'takeProfit' : 'stopLoss',
      args.side,
    );
    const px = Number(l.trigger);
    if (up ? px <= args.anchor : px >= args.anchor) {
      return l.side === 'tp'
        ? 'tp_trigger_side_invalid'
        : 'sl_trigger_side_invalid';
    }
    // The pair's own side, kept legs included (same reasoning as the
    // position set's validateRequest, #2041)
    if (
      l.exec.type === 'limit' &&
      !limitOnFillSide(
        args.side === 'buy' ? 'long' : 'short',
        px,
        Number(l.exec.price),
      )
    ) {
      return 'limit_price_beyond_trigger';
    }
  }
  if (args.minTradeSize > 0) {
    for (const l of req.legs) {
      const qty = (args.orderQty * Number(l.ratioPct)) / 100;
      if (qty < args.minTradeSize * (1 - 1e-9)) return 'qty_below_min_size';
    }
  }
  return undefined;
}

/** What one target leg does on the platform carrier */
export type InflightPlatformOp =
  | { op: 'place'; leg: PerpInflightLeg; spec: ConditionalSpec }
  /** A native leg's platform stand-in (inserted before the native comes off) */
  | { op: 'migrate'; leg: PerpInflightLeg; spec: ConditionalSpec }
  | { op: 'keep'; leg: PerpInflightLeg; row: InflightPlatformLeg }
  | {
      op: 'amend';
      leg: PerpInflightLeg;
      row: InflightPlatformLeg;
      spec: ConditionalSpec;
      fields: string[];
    };

export interface InflightFrame {
  /** Position side the source opens (buy → long) */
  side: 'long' | 'short';
  anchor: number;
  marginMode?: 'cross' | 'isolated' | undefined;
  tickSize: number;
}

/**
 * The fields of a tp/sl spec the user can see and change through this
 * endpoint; equal on all of them = the leg is kept as is
 */
function visibleOf(spec: ConditionalSpec) {
  if (spec.kind !== 'tp' && spec.kind !== 'sl') return undefined;
  return {
    price: spec.trailing ? undefined : spec.trigger?.price,
    source: spec.trigger?.source,
    execution: spec.execution.type,
    limitOffsetAbs: spec.execution.limitOffsetAbs,
    limitOffsetPct: spec.execution.limitOffsetPct,
    ratioPct: spec.ratioPct,
    stageIndex: spec.stageIndex,
    activation: spec.trailing?.activationPrice,
    callbackPct: spec.trailing?.callbackPct,
    callbackAbs: spec.trailing?.callbackAbs,
    breakeven: spec.kind === 'sl' ? Boolean(spec.breakevenAfterTp) : false,
    ladder: spec.kind === 'sl' && spec.breakevenMode === 'ladder',
  };
}

/** Changed visible fields, as spec paths (for the history entry) */
export function changedFields(
  cur: ConditionalSpec,
  next: ConditionalSpec,
): string[] {
  const a = visibleOf(cur);
  const b = visibleOf(next);
  if (!a || !b) return ['spec'];
  const out: string[] = [];
  const num = (x: string | undefined, y: string | undefined) => sameNum(x, y);
  if (!num(a.price, b.price)) out.push('trigger.price');
  if (a.source !== b.source) out.push('trigger.source');
  if (
    a.execution !== b.execution ||
    !num(a.limitOffsetAbs, b.limitOffsetAbs) ||
    !num(a.limitOffsetPct, b.limitOffsetPct)
  ) {
    out.push('execution');
  }
  if (!num(a.ratioPct, b.ratioPct)) out.push('ratioPct');
  if (a.stageIndex !== b.stageIndex) out.push('stageIndex');
  if (!num(a.activation, b.activation)) out.push('trailing.activationPrice');
  if (
    !num(a.callbackPct, b.callbackPct) ||
    !num(a.callbackAbs, b.callbackAbs)
  ) {
    out.push('trailing.callback');
  }
  if (a.breakeven !== b.breakeven) out.push('breakevenAfterTp');
  if (a.ladder !== b.ladder) out.push('breakevenMode');
  return out;
}

/**
 * The spec an existing platform leg is rewritten to: the freshly built one
 * for the fields the user changed, the **current** one for the rest.
 *
 * Not a wholesale replace: a template leg's trigger was derived from the
 * anchor (no `absolute`), and engine re-anchors it to the real average fill
 * (`rescaleSpecByFill`). Rewriting a leg whose price the user didn't touch —
 * e.g. only its ratio changed because a tier was split off — with the
 * builder's `absolute: true` would quietly stop that. So the trigger is
 * replaced only when its price changed (the user typed a price: absolute,
 * #492), and only the source / direction follow otherwise.
 */
export function patchedSpec(
  cur: ConditionalSpec,
  built: ConditionalSpec,
  fields: readonly string[],
): ConditionalSpec {
  if (
    (cur.kind !== 'tp' && cur.kind !== 'sl') ||
    (built.kind !== 'tp' && built.kind !== 'sl')
  ) {
    return built;
  }
  const priceChanged =
    fields.includes('trigger.price') ||
    fields.includes('trailing.activationPrice');
  // Fields only the builder decides drop out of the current spec first, so
  // turning breakeven off, a tier becoming whole or a trailing leg becoming
  // fixed doesn't leave the old value behind
  const {
    stageIndex: _s,
    trailing: _t,
    breakevenAfterTp: _b,
    breakevenMode: _m,
    ...curRest
  } = cur as Extract<ConditionalSpec, { kind: 'tp' | 'sl' }> & {
    stageIndex?: number;
    trailing?: unknown;
    breakevenAfterTp?: boolean;
    breakevenMode?: 'ladder';
  };
  const next = {
    ...curRest,
    ...built,
    trigger:
      priceChanged || !cur.trigger
        ? built.trigger
        : built.trigger
          ? {
              ...cur.trigger,
              source: built.trigger.source,
              direction: built.trigger.direction,
            }
          : cur.trigger,
    // The anchor the leg was converted from stays (troubleshooting reads it)
    anchorPremium: cur.anchorPremium,
  } as ConditionalSpec;
  return next;
}

/**
 * Build the platform specs and classify each target leg.
 *
 * Encoding (isomorphic to legs placed with a template on the order, so
 * engine's activation / tier / reap / breakeven logic stays untouched): no
 * `baseQty` — the base is the source order's filled quantity, read by the
 * executor at trigger; `ratioPct` = the leg's share; legs not closing the
 * whole order are tiers (`stageIndex`, nearest the anchor first, from the
 * shared `groupLayout` with the order as a base of 100).
 */
export function planInflightPlatform(args: {
  req: Pick<
    PerpInflightProtectionSetRequest,
    'legs' | 'breakeven' | 'breakevenMode'
  >;
  frame: InflightFrame;
  platform: readonly InflightPlatformLeg[];
}):
  | { ok: true; ops: InflightPlatformOp[] }
  | { ok: false; error: SpecBuildError } {
  const { req, frame } = args;
  const layout = groupLayout(
    req.legs.map((l) => ({
      ref: l.ref,
      side: l.side,
      qty: l.ratioPct,
      ...(l.trigger !== undefined ? { trigger: l.trigger } : {}),
    })),
    { qty: 100, avgPrice: frame.anchor },
  );
  const ops: InflightPlatformOp[] = [];
  for (const leg of req.legs) {
    const at = layout.get(leg.ref) ?? { ratioPct: '100' };
    const asPositionLeg: PerpProtectionLeg = {
      ref: leg.ref,
      side: leg.side,
      kind: leg.kind,
      ...(leg.trigger !== undefined ? { trigger: leg.trigger } : {}),
      ...(leg.callback !== undefined ? { callback: leg.callback } : {}),
      qty: leg.ratioPct,
      exec: leg.exec,
      src: leg.src,
      origin: { type: 'new' },
    };
    const built = newLegSpec({
      leg: asPositionLeg,
      pos: {
        side: frame.side,
        avgPrice: frame.anchor,
        qty: 100,
        marginMode: frame.marginMode,
        tickSize: frame.tickSize,
      },
      ratioPct: at.ratioPct,
      stageIndex: at.stageIndex,
      breakeven: req.breakeven,
      ladder: req.breakevenMode === 'ladder',
    });
    if (!built.ok) return built;
    const spec = withoutBase(built.spec);
    const o = leg.origin;
    if (o.type === 'new') {
      ops.push({ op: 'place', leg, spec });
      continue;
    }
    if (o.carrier === 'native') {
      ops.push({ op: 'migrate', leg, spec });
      continue;
    }
    const row = args.platform.find((r) => r.id === o.conditionalId);
    // CAS ran first: a named platform leg is always there
    if (!row) continue;
    const fields = changedFields(row.spec, spec);
    if (!fields.length) {
      ops.push({ op: 'keep', leg, row });
      continue;
    }
    ops.push({
      op: 'amend',
      leg,
      row,
      spec: patchedSpec(row.spec, spec, fields),
      fields,
    });
  }
  return { ok: true, ops };
}

/**
 * Order-attached legs carry no `baseQty`: the executor's base is then the
 * source order's filled quantity (the builder writes the position set's
 * base, here a nominal 100)
 */
function withoutBase(spec: ConditionalSpec): ConditionalSpec {
  if (spec.kind !== 'tp' && spec.kind !== 'sl') return spec;
  const { baseQty: _b, baseManualClosed: _m, ...rest } = spec;
  return rest as ConditionalSpec;
}

/**
 * Field-level provenance for a rewritten pending leg: engine's fill
 * re-anchoring leaves fields the user set alone (`manualOverrideFields`).
 * The trigger already says so through `absolute`; an activation price the
 * user typed needs the mark, or the first fill would move it.
 */
export function manualFieldsAfter(
  prior: readonly string[] | undefined,
  fields: readonly string[],
): string[] {
  const out = new Set(prior ?? []);
  for (const f of fields) {
    if (f === 'trigger.price' || f === 'trailing.activationPrice') out.add(f);
  }
  return [...out];
}

export { decStr };
