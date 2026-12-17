/**
 * Perp order panel "自定义…" (Custom…) (Issue #444): **absolute-price
 * drafts** laid out in the dialog → the **rule list** stored by a one-off
 * strategy (price change % + close ratio %). Pure computation; the repo-root
 * tests/ imports it directly.
 *
 * ## Why store ratios, not absolute prices
 *
 * The order path only accepts strategies (`templateId`), whose rules are
 * offsets relative to the entry price; at order time the server re-anchors
 * on min(order price, mark price) (max for sells) and only then converts to
 * the real trigger price. So the trigger prices in the dialog are just
 * numbers converted **from the preview anchor**. The preview anchor uses the
 * same function as the server (`tpslAnchorPrice`; see
 * `perpTpslPreviewAnchor` in lib/perp-preview-anchor, #977):
 *
 * - a limit order resting outside the book anchors on the order price, so
 *   storing and converting back gives the same price;
 * - a limit order that would fill immediately (buy above mark / sell below
 *   mark) anchors on the mark price, and the dialog header's source label
 *   says "标记价" (Mark price) accordingly — this used to hard-code "a limit
 *   order's anchor is the order price", so a marketable order converted at
 *   the order price while the server anchored on mark, and the SL landed
 *   off by a margin;
 * - a market order anchors on the mark price at order time, slightly
 *   different from what's seen when the dialog opens — the dialog says so.
 *
 * ## Why everything is converted to "price change"
 *
 * Of the card's three bases (ROE / price change / PnL), PnL amounts can't be
 * placed without a notional and ROE without leverage (`sizing_required` in
 * `perpRulesShape`; since #924 saved strategies are converted by leverage at
 * order time; a one-off strategy's creation input carries no order params,
 * so ROE there is `sizing_required`). ROE = price change × leverage, PnL =
 * price change × notional — both definite conversions given **this
 * order's** leverage and size, so there's no need to make users switch
 * basis: conversion happens once here, and what's stored is always price
 * change.
 *
 * ## Direction
 *
 * The panel shows both open long / open short buttons, so when picking a
 * strategy we don't yet know which will be clicked. Rules store offsets as
 * "positive in the favorable direction", independent of direction: the
 * dialog computes with the preview direction the user chose, and what's
 * stored holds for both directions.
 *
 * ## On reopen, the stored rules are the source of truth (Issue #464)
 *
 * Drafts are **absolute prices**, rules are **offsets**. We used to refill
 * the previous drafts as is and convert back to offsets with the current
 * anchor on confirm — once the anchor moved, untouched rules got rewritten:
 * a market order's price moved 0.3% and "+2%" became "+0.33%"; switching
 * symbol, BTC's 61,200 against ETH's anchor became +2100%; switching
 * direction, the whole set landed on the wrong side and couldn't be
 * confirmed.
 *
 * So refill takes another path: `adhocRulesToDrafts` converts rules into
 * drafts using the **current** anchor and direction, while recording a
 * "seed" (the converted draft + the original rule); on confirm, untouched
 * drafts (semantically equal to the seed, see `sameAdhocDraft`) hand back
 * the original rule as is, skipping the "price → offset" round-trip
 * rounding. Only the rules the user changed are recomputed with the current
 * anchor.
 */
import type {
  BreakevenBlocker,
  LadderBlocker,
  PerpFixedRule,
  PerpRulesLowerReason,
  PerpRuleTriggerSources,
  PerpTpslRule,
  PerpTrailingRule,
  PerpTriggerPriceType,
} from '@hoko/schemas';
import {
  formatDecimal,
  PERP_RULES_DEFAULT_TRIGGER_SOURCE,
  perpRulesBreakevenBlocker,
  perpRulesLadderBlocker,
  perpRulesShape,
} from '@hoko/schemas';
import { backstopPlanned } from './breakeven-backstop';
import {
  basisQty,
  callbackValid,
  newRule,
  type PositionCtx,
  type PositionRuleDraft,
  pctFromTrigger,
  perpRuleSource,
  pnum,
  type RuleKind,
  type RuleSide,
  type RuleSource,
  roundTo,
  ruleComplete,
  ruleQty,
  triggerFromPct,
} from './position-tpsl-rules';

/**
 * Decimals for persisted offsets and ratios: roi → change divided by
 * leverage produces long tails; 4 places is enough, with no visible loss
 */
const PCT_DP = 4;

export type AdhocRulesError =
  /**
   * Preview anchor or quantity unavailable: offsets can't be computed without
   * it
   */
  | 'no_anchor'
  /** Some rule isn't filled in */
  | 'incomplete'
  /**
   * Trigger price on the wrong side (e.g. a long's TP below the anchor);
   * stored as an offset it would be ≤ 0
   */
  | 'wrong_side'
  /**
   * A rule list stores one trigger source per group (fixed TP, fixed SL,
   * trailing; #1629), so rules of one group picking different sources can't
   * be stored
   */
  | 'mixed_sources'
  /** Computed ratio > 100 or ≤ 0 */
  | 'bad_ratio'
  /** SL offset ≥ 100% (only possible for shorts) */
  | 'sl_too_far'
  /** Limit offset not in [0, 100) */
  | 'bad_offset'
  /**
   * Breakeven ticked but no TP: breakeven is triggered by "the first TP batch
   * filling"
   */
  | 'breakeven_no_take_profit'
  /**
   * Breakeven ticked but the TP closes everything at once: no position left
   * to protect after the first fill (D3, #974)
   */
  | 'breakeven_tp_closes_all'
  /** The breakeven ladder (#2232) on rules it can't climb */
  | 'breakeven_ladder_tp_not_fixed'
  | 'breakeven_ladder_too_few_rungs'
  | PerpRulesLowerReason;

export type AdhocRulesResult =
  | {
      ok: true;
      rules: PerpTpslRule[];
      /** Strategy-level type: what the trailing rules trigger on */
      triggerPriceType: PerpTriggerPriceType;
      /** The fixed TP / SL rules' type (#1629); absent when that side has none */
      tpTriggerPriceType?: PerpTriggerPriceType;
      slTriggerPriceType?: PerpTriggerPriceType;
    }
  | { ok: false; reason: AdhocRulesError };

const pctStr = (n: number) => formatDecimal(roundTo(n, PCT_DP), PCT_DP);

/**
 * What percent of "this order" the rule closes. The percent track is taken
 * as is; the coin-amount track is converted with the preview quantity.
 * Stored as a ratio rather than coins: the user may still change the size
 * before ordering, and a ratio that follows it is what "set for this order"
 * means.
 */
function ratioOf(ctx: PositionCtx, r: PositionRuleDraft): number {
  if (r.qtyPct === true) return pnum(r.qty);
  const coins = ruleQty(ctx, r);
  return ctx.qty > 0 ? (coins / ctx.qty) * 100 : Number.NaN;
}

/**
 * Which stored trigger type a card's source goes to (#1629): fixed TP rules
 * share `tpTriggerPriceType`, fixed SL rules `slTriggerPriceType`, trailing
 * rules (either side) the strategy-level `triggerPriceType` — the rule list
 * has one type per group, not one per rule.
 */
export type AdhocSourceGroup = 'tp' | 'sl' | 'trailing';
export const adhocSourceGroup = (
  r: Pick<PositionRuleDraft, 'side' | 'kind'>,
): AdhocSourceGroup => (r.kind === 'trailing' ? 'trailing' : r.side);

/**
 * Initial fields of a rule added with "+" in the order-time "自定义…"
 * (Custom…) dialog: the percentage track at 100%, and its group's source
 * (`adhocSourceGroup`).
 *
 * The first rule of a group gets no source here, so `newRule` picks the
 * side × kind default (`PERP_NEW_RULE_DEFAULTS`, #1628: fixed TP last +
 * limit, fixed SL mark + market, trailing last) — the same as the position
 * editor. Later rules of the group join its source. Before #1629 the whole
 * dialog was one group: a TP on last dragged every SL onto last too.
 */
export function adhocNewRuleInit(
  drafts: readonly PositionRuleDraft[],
): (side: RuleSide, kind: RuleKind) => Partial<PositionRuleDraft> {
  return (side, kind) => {
    const group = adhocSourceGroup({ side, kind });
    const src = drafts.find((d) => adhocSourceGroup(d) === group)?.src;
    return { ...(src ? { src } : {}), qtyPct: true, qty: '100' };
  };
}

/** Why breakeven can't be ticked, in the dialog's rejection codes */
export type AdhocBreakevenBlocker =
  | 'breakeven_no_take_profit'
  | 'breakeven_tp_closes_all';
const ADHOC_BREAKEVEN_REASON = {
  no_take_profit: 'breakeven_no_take_profit',
  tp_closes_all: 'breakeven_tp_closes_all',
} as const satisfies Record<BreakevenBlocker, AdhocBreakevenBlocker>;

/**
 * Why "保本" (Breakeven) can't be ticked (Issue #449); undefined when it
 * can.
 *
 * Breakeven isn't a price level and doesn't close anything, so 4c cards
 * can't express it; in the dialog it's a checkbox outside the cards rather
 * than a kind of rule card. The criterion is schemas'
 * `perpRulesBreakevenBlocker` (D3, the single definition repo-wide, #974):
 * TPs total < 100% or there are ≥ 2 of them; no stop is needed (#1645, the
 * backstop is then the whole breakeven stop). This just says so up front, rather than letting users
 * tick it and only then see the rejection on the confirm button. Ratios are
 * converted with `ctx` (the coin-amount track needs the panel quantity);
 * ones that can't be converted count as empty ratios.
 */
export function adhocBreakevenBlocker(
  drafts: readonly PositionRuleDraft[],
  ctx: PositionCtx,
): AdhocBreakevenBlocker | undefined {
  const blocker = perpRulesBreakevenBlocker(ruleRatios(drafts, ctx));
  return blocker ? ADHOC_BREAKEVEN_REASON[blocker] : undefined;
}

/** The drafts as kind / side / ratio rows for the shared criteria */
function ruleRatios(drafts: readonly PositionRuleDraft[], ctx: PositionCtx) {
  return drafts.map((d) => {
    const ratio = ratioOf(ctx, d);
    return {
      kind: d.kind,
      side: d.side,
      ratio: Number.isFinite(ratio) ? String(ratio) : '',
    };
  });
}

/** Why the breakeven ladder (#2232) can't be switched on, in dialog codes */
export type AdhocLadderBlocker =
  | 'breakeven_ladder_tp_not_fixed'
  | 'breakeven_ladder_too_few_rungs';
const ADHOC_LADDER_REASON = {
  ladder_tp_not_fixed: 'breakeven_ladder_tp_not_fixed',
  ladder_too_few_rungs: 'breakeven_ladder_too_few_rungs',
} as const satisfies Record<LadderBlocker, AdhocLadderBlocker>;

/**
 * Why the ladder can't be switched on (#2232); undefined when it can. The
 * shared `perpRulesLadderBlocker`, on the same converted ratios as the
 * breakeven blocker.
 */
export function adhocLadderBlocker(
  drafts: readonly PositionRuleDraft[],
  ctx: PositionCtx,
): AdhocLadderBlocker | undefined {
  const blocker = perpRulesLadderBlocker(ruleRatios(drafts, ctx));
  return blocker ? ADHOC_LADDER_REASON[blocker] : undefined;
}

/**
 * Will this rule group get a breakeven backstop (#1488) — breakeven ticked,
 * a TP, and stops adding up to less than this order. Ratios converted like
 * the blocker above; the decision itself is the shared schemas one. The
 * dialog says so under the breakeven checkbox, since this form has no
 * "stop covers only X%" line that could carry it.
 */
export function adhocBackstopPlanned(
  drafts: readonly PositionRuleDraft[],
  ctx: PositionCtx,
  breakeven: boolean,
): boolean {
  const ratio = (d: PositionRuleDraft) => {
    const r = ratioOf(ctx, d);
    return Number.isFinite(r) ? r : 0;
  };
  return backstopPlanned({
    breakeven,
    hasTakeProfit: drafts.some((d) => d.side === 'tp' && ratio(d) > 0),
    stopCoverPct: drafts
      .filter((d) => d.side === 'sl')
      .reduce((n, d) => n + ratio(d), 0),
  });
}

/**
 * The two rule kinds that convert back to cards (breakeven isn't a card but
 * a checkbox in the dialog)
 */
export type AdhocCardRule = PerpFixedRule | PerpTrailingRule;

/**
 * Seed: a snapshot of the draft converted from a stored rule, together with
 * that rule. Keyed by draft id. Draft semantically equal to the snapshot =
 * untouched by the user, so `rule` is handed back as is on confirm.
 */
export interface AdhocSeed {
  draft: PositionRuleDraft;
  rule: AdhocCardRule;
}
export type AdhocSeeds = Readonly<Record<string, AdhocSeed>>;

/**
 * Whether two drafts' **trigger parts** are the same rule: compares only the
 * cells deciding "where it sits and how it executes".
 *
 * Fixed rules **don't compare basis and basis value** (basis / pct):
 * switching basis (`reBasis`) preserves the trigger price and just views it
 * differently; counting it as "changed" would make a mere display-basis
 * switch trigger a recompute, another round-trip rounding. Trailing rules
 * have no trigger price; their activation value is pct, so it must be
 * compared.
 *
 * **The trigger source isn't compared** (Issue #480): the source is a
 * per-group field (`triggerPriceType` and the per-side types, #1629), spread
 * to the group's rules when the dialog switches source; counting it as "changed" would make one source
 * switch recompute every rule with the current anchor, defeating #464's
 * protection for the whole set. Rules carry no source themselves, so
 * handing back the seed still holds.
 *
 * **Close quantity isn't compared either**: that's the extra cell in
 * `sameAdhocDraft`. Switching the close-quantity track (percent ↔ coins) or
 * changing only the ratio leaves the trigger offset untouched, so the
 * seed's value is still used and only ratio is recomputed (see
 * `draftsToAdhocRules`) — ratios don't depend on the anchor, so
 * recomputing can't drift.
 */
export function sameAdhocTrigger(
  a: PositionRuleDraft,
  b: PositionRuleDraft,
): boolean {
  if (a.side !== b.side || a.kind !== b.kind) return false;
  if (a.kind === 'trailing')
    return (
      a.pct === b.pct &&
      a.cb === b.cb &&
      (a.cbAbs === true) === (b.cbAbs === true)
    );
  return (
    a.trigger === b.trigger &&
    a.exec === b.exec &&
    (a.exec !== 'limit' || a.limit === b.limit)
  );
}

/**
 * Whether two drafts are fully "the same rule": same trigger part and same
 * close quantity (track included)
 */
export function sameAdhocDraft(
  a: PositionRuleDraft,
  b: PositionRuleDraft,
): boolean {
  return (
    sameAdhocTrigger(a, b) &&
    a.qty === b.qty &&
    (a.qtyPct === true) === (b.qtyPct === true)
  );
}

/**
 * A rule's offset (any basis) → price change % positive in the favorable
 * direction; NaN when it can't be converted
 */
function changePctOf(
  basis: PerpFixedRule['basis'],
  value: number,
  ctx: PositionCtx,
  qty: number,
): number {
  if (basis === 'change') return value;
  if (basis === 'roi') return value / ctx.lev;
  return qty > 0 && ctx.entry > 0
    ? (value / (ctx.entry * qty)) * 100
    : Number.NaN;
}

/**
 * One stored rule → card draft, with prices converted by `ctx` (current
 * anchor / leverage / quantity / direction). `meta` is the draft from the
 * last confirm: its id, display basis and close-quantity track are reused
 * so the user still sees the representation they chose; all numbers are
 * recomputed from the rule.
 */
export function adhocRuleToDraft(
  rule: AdhocCardRule,
  src: RuleSource,
  ctx: PositionCtx,
  priceDp: number,
  meta?: PositionRuleDraft,
): PositionRuleDraft {
  const ratio = Number(rule.ratio);
  // The coin-amount track converts back with this order's quantity; with no
  // quantity yet only the percent track works, or it would convert to 0
  const qtyPct = !(meta?.qtyPct === false && ctx.qty > 0);
  const qty = qtyPct
    ? formatDecimal(ratio, PCT_DP)
    : formatDecimal(roundTo((ratio * ctx.qty) / 100, 8), 8);
  const base = newRule(rule.side, rule.kind, {
    ...(meta ? { id: meta.id } : {}),
    src,
    qty,
    qtyPct,
    open: false,
  });
  const ruleCoins = (ctx.qty * ratio) / 100;
  if (rule.kind === 'trailing') {
    // SL-side tracking from entry (#698) has no activation value:
    // `Number(undefined)` is NaN, which still falls through to an empty
    // string below
    const act = changePctOf(rule.actBasis, Number(rule.act), ctx, ruleCoins);
    return {
      ...base,
      basis: 'roi',
      // A trailing rule's activation value on the card is always ROE:
      // convert back with the **current** leverage
      pct: Number.isFinite(act) ? String(roundTo(act * ctx.lev, 2)) : '',
      cb: rule.cb,
      cbAbs: rule.cbMode === 'spread',
    };
  }
  const change = changePctOf(rule.basis, Number(rule.value), ctx, ruleCoins);
  const signed = rule.side === 'tp' ? change : -change;
  const trigger = Number.isFinite(signed)
    ? triggerFromPct(ctx, 'change', String(signed), priceDp)
    : '';
  const basis = meta?.basis ?? 'change';
  const draft: PositionRuleDraft = {
    ...base,
    basis,
    trigger,
    exec: rule.exec,
    limit: rule.offsetPct ?? '',
  };
  return {
    ...draft,
    pct: pctFromTrigger(ctx, basis, trigger, basisQty(ctx, draft)),
  };
}

/**
 * Stored one-off strategy → dialog drafts + seeds. `metas` are the drafts
 * from the last confirm, **matched by index** with the card rules in `rules`
 * minus breakeven (`draftsToAdhocRules` pushes them one by one); if they
 * don't line up (different counts) they aren't reused and everything is
 * converted from the rules.
 */
export function adhocRulesToDrafts(
  rules: readonly PerpTpslRule[],
  sources: PerpRuleTriggerSources,
  ctx: PositionCtx,
  priceDp: number,
  metas?: readonly PositionRuleDraft[],
): { drafts: PositionRuleDraft[]; seeds: AdhocSeeds } {
  const cards = rules.filter((r): r is AdhocCardRule => r.kind !== 'breakeven');
  const aligned = metas?.length === cards.length ? metas : undefined;
  const drafts: PositionRuleDraft[] = [];
  const seeds: Record<string, AdhocSeed> = {};
  cards.forEach((rule, i) => {
    const src =
      rule.kind === 'trailing' ? sources.strategy : sources[rule.side];
    const draft = adhocRuleToDraft(rule, src, ctx, priceDp, aligned?.[i]);
    drafts.push(draft);
    seeds[draft.id] = { draft, rule };
  });
  return { drafts, seeds };
}

/**
 * The preview direction was switched while the dialog is open (leverage may
 * change too: isolated + hedge mode has one multiplier each for long and
 * short): move the whole set of drafts to the new direction.
 *
 * - untouched: reconverted from the seed's rule with the new ctx, and the
 *   seed is replaced — on confirm the rule is still handed back as is;
 * - changed / newly added: preserve the fact "price change positive in the
 *   favorable direction", mirrored to the new direction. The user sees
 *   "+2%", and switching to short should mean "TP at -2%", not staying at
 *   the old price on the wrong side;
 * - a trailing rule's activation ROE is converted between old and new
 *   leverage, preserving the price change (which is what's stored).
 *
 * `from`'s entry uses the **current** anchor (the card's basis values are
 * printed from it), not the one at the time the seed was converted.
 */
export function rebaseAdhocDrafts(
  drafts: readonly PositionRuleDraft[],
  seeds: AdhocSeeds,
  from: PositionCtx,
  to: PositionCtx,
  priceDp: number,
): { drafts: PositionRuleDraft[]; seeds: AdhocSeeds } {
  const nextSeeds: Record<string, AdhocSeed> = {};
  const next = drafts.map((r) => {
    const seed = seeds[r.id];
    if (seed && sameAdhocTrigger(r, seed.draft)) {
      const draft = adhocRuleToDraft(seed.rule, r.src, to, priceDp, r);
      nextSeeds[r.id] = { draft, rule: seed.rule };
      // Only the close quantity changed: the trigger is reconverted from the
      // seed and the user's quantity carried along as is (the seed still
      // holds the rule's ratio; on confirm, "trigger unchanged, quantity
      // changed" recomputes only ratio)
      return sameAdhocDraft(r, seed.draft)
        ? { ...draft, open: r.open }
        : { ...draft, open: r.open, qty: r.qty, qtyPct: r.qtyPct };
    }
    // A changed draft: its seed is also reconverted with `to` (#976). The
    // comparison baseline must match the current ctx — keeping a seed
    // converted with the old direction / leverage, a user who switches
    // direction and types the number back to the old seed's price would make
    // `draftsToAdhocRules` hit the seed, skip all validation and hand back
    // the old rule as is (a short stores "+2%" while the card prints a price
    // on the long side). Reconvert rather than drop the seed: switching back
    // to the original direction and typing the original value still hits
    // the seed, saving a round-trip rounding. Display basis and
    // close-quantity track come from the seed's own draft.
    if (seed)
      nextSeeds[r.id] = {
        draft: adhocRuleToDraft(seed.rule, r.src, to, priceDp, seed.draft),
        rule: seed.rule,
      };
    if (r.kind === 'trailing') {
      const act = pnum(r.pct);
      return Number.isFinite(act) && from.lev > 0
        ? { ...r, pct: String(roundTo((act / from.lev) * to.lev, 2)) }
        : r;
    }
    const trig = pnum(r.trigger);
    if (!(trig > 0) || !(from.entry > 0) || !(to.entry > 0)) return r;
    const favorable = ((from.long ? 1 : -1) * (trig - from.entry)) / from.entry;
    const trigger = triggerFromPct(
      to,
      'change',
      String(favorable * 100),
      priceDp,
    );
    return {
      ...r,
      trigger,
      pct: pctFromTrigger(to, r.basis, trigger, basisQty(to, r)),
    };
  });
  return { drafts: next, seeds: nextSeeds };
}

/**
 * Drafts → rule list. `ctx` is the hypothetical position for preview: entry
 * = preview anchor, lev = order leverage, qty = form quantity, long =
 * preview direction. `breakeven` = the dialog's "保本" (Breakeven) checkbox.
 * `seeds`: see `adhocRulesToDrafts`; untouched drafts hand back the
 * original rules as is.
 */
export function draftsToAdhocRules(
  drafts: readonly PositionRuleDraft[],
  ctx: PositionCtx,
  breakeven = false,
  seeds?: AdhocSeeds,
  /** With `breakeven`: the ladder mode (#2232) */
  ladder = false,
): AdhocRulesResult {
  if (!(ctx.entry > 0) || !(ctx.lev > 0))
    return { ok: false, reason: 'no_anchor' };
  if (drafts.length === 0) return { ok: false, reason: 'incomplete' };
  // One source per group (fixed TP / fixed SL / trailing, #1629)
  const groups = new Map<AdhocSourceGroup, Set<PerpTriggerPriceType>>();
  for (const r of drafts) {
    const g = adhocSourceGroup(r);
    const set = groups.get(g) ?? new Set();
    set.add(perpRuleSource(r.src));
    groups.set(g, set);
  }
  if ([...groups.values()].some((set) => set.size > 1))
    return { ok: false, reason: 'mixed_sources' };
  const groupSrc = (g: AdhocSourceGroup) => [...(groups.get(g) ?? [])][0];
  const dir = ctx.long ? 1 : -1;
  const rules: PerpTpslRule[] = [];
  for (const r of drafts) {
    const seed = seeds?.[r.id];
    if (seed && sameAdhocDraft(r, seed.draft)) {
      // Untouched: don't recompute via "price → offset" (it drifts when the
      // anchor moves; see the file header)
      rules.push(seed.rule);
      continue;
    }
    // SL-side trailing tracks from entry (#698): the card has no activation
    // cell, so don't treat an empty activation value as "not filled in"
    const fromEntry = r.kind === 'trailing' && r.side === 'sl';
    // The limit cell holds the limit offset (the dialog passes
    // limitMode='offsetPct'), the same unit as the strategy's offsetPct, so
    // it's carried over as is
    if (
      fromEntry
        ? !(pnum(r.qty) > 0) || !callbackValid(r)
        : !ruleComplete(r, 'offsetPct')
    )
      return { ok: false, reason: 'incomplete' };
    const ratio = ratioOf(ctx, r);
    if (!(ratio > 0) || ratio > 100 + 1e-6)
      return { ok: false, reason: 'bad_ratio' };
    // The coin-amount track may convert to 100.000001: clamp to 100, or
    // checkPerpRules rejects it as > 100
    const ratioS = pctStr(Math.min(100, ratio));
    if (seed && sameAdhocTrigger(r, seed.draft)) {
      // Only the close quantity changed: the trigger offset still comes from
      // the seed (Issue #480); only the ratio changes
      rules.push({ ...seed.rule, ratio: ratioS });
      continue;
    }
    if (r.kind === 'trailing') {
      // A trailing rule's activation value on the card is always ROE (see
      // PositionRuleDraft.pct)
      const act = pnum(r.pct) / ctx.lev;
      if (!fromEntry && !(act > 0)) return { ok: false, reason: 'wrong_side' };
      if (r.cbAbs === true)
        return { ok: false, reason: 'spread_callback_unsupported' };
      rules.push({
        kind: 'trailing',
        side: r.side,
        actBasis: 'change',
        ...(fromEntry ? {} : { act: pctStr(act) }),
        cbMode: 'ratio',
        cb: r.cb,
        ratio: ratioS,
      });
      continue;
    }
    // Price change positive in the favorable direction: TP needs > 0, and the
    // SL takes its negation (the loss offset), which needs > 0
    const favorable = (dir * (pnum(r.trigger) - ctx.entry)) / ctx.entry;
    const value = (r.side === 'tp' ? favorable : -favorable) * 100;
    if (!(value > 0)) return { ok: false, reason: 'wrong_side' };
    // A short's SL at more than twice the anchor: fine as a price, but the
    // strategy schema only accepts "SL offset < 100%" (that rule guards longs
    // against trigger prices ≤ 0), so it can't be stored
    if (r.side === 'sl' && value >= 100)
      return { ok: false, reason: 'sl_too_far' };
    const offset = pnum(r.limit);
    // The limit offset has the same bounds as the strategy's offsetPct:
    // [0, 100). The card's percent track allows negatives; the strategy
    // doesn't accept them
    if (
      r.exec === 'limit' &&
      Number.isFinite(offset) &&
      !(offset >= 0 && offset < 100)
    )
      return { ok: false, reason: 'bad_offset' };
    rules.push({
      kind: 'fixed',
      side: r.side,
      basis: 'change',
      value: pctStr(value),
      ratio: ratioS,
      exec: r.exec,
      ...(r.exec === 'limit' && Number.isFinite(offset)
        ? { offsetPct: pctStr(offset) }
        : {}),
    });
  }
  if (breakeven) {
    const blocker = adhocBreakevenBlocker(drafts, ctx);
    if (blocker) return { ok: false, reason: blocker };
    if (ladder) {
      const l = adhocLadderBlocker(drafts, ctx);
      if (l) return { ok: false, reason: l };
      rules.push({ kind: 'breakeven', side: 'sl', mode: 'ladder' });
    } else rules.push({ kind: 'breakeven', side: 'sl' });
  }
  // Trailing rules plan on the strategy-level type; with none it's only a
  // fallback, so the rule-list default
  const triggerPriceType =
    groupSrc('trailing') ?? PERP_RULES_DEFAULT_TRIGGER_SOURCE;
  const tp = groupSrc('tp');
  const sl = groupSrc('sl');
  // The server's create gate (`perpAdhocTemplateCreate`): the same verdict,
  // with no order parameters at hand
  const shaped = perpRulesShape(rules);
  if (!shaped.ok) return shaped;
  return {
    ok: true,
    rules,
    triggerPriceType,
    ...(tp ? { tpTriggerPriceType: tp } : {}),
    ...(sl ? { slTriggerPriceType: sl } : {}),
  };
}
