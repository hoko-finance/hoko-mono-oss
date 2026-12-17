import {
  type BreakevenBlocker,
  OPTION_NEW_RULE_DEFAULTS,
  type OptionTpslRule,
  type OptionTriggerPriceSource,
  type PerpTpslRule,
  perpRulesBreakevenBlocker,
  type TpslRulesUpsert,
} from '@hoko/schemas';
import {
  type OptionRulesSubmit,
  optionRulesGate,
} from '@/lib/option-rule-gate';
import {
  newRule,
  type OptionRuleSource,
  type PositionRuleDraft,
  pnum,
  type RuleKind,
  type RuleSide,
} from '@/lib/position-tpsl-rules';
import {
  foldLegacyOptionSource,
  isTpslTriggerSource,
} from '@/lib/trigger-source-labels';

/**
 * **Rule-list** model for option "自定义" (custom) TP/SL:
 * `TpslRulesUpsert ↔ PositionRuleDraft[]` conversion, new rules' source,
 * and trigger price conversion for cross-contract legs. **Pure functions,
 * no React**; the repo-root `tests/` imports it directly.
 *
 * ## Why a rule list rather than two legs (Issue #325)
 *
 * This used to be two sentence rows in `custom-tpsl-form.tsx` (one TP row,
 * one SL row), entirely different from the 4c rule cards
 * (`PositionTpslEditor`) the perp side uses for the same action — while the
 * top of the option's own "修改止盈止损" (Amend TP/SL) **already** used those
 * cards, so one dialog had two looks top and bottom. With cards, both
 * products and all three entry points (single-order attach / batch position
 * attach / rebinding to custom) share the same controls.
 *
 * The units are still **offset % + ratio %** (the card's
 * `scale='relative'`): what's submitted is percentages, and the server's
 * `planRulesToSpecs` anchors them on each opening order's own average
 * fill price only at placement. The batch position attach entry has N
 * orders each with its own average price, so there's no single anchor at
 * all.
 *
 * ## How the #267 / #270 checks land here
 *
 * **The source lives on each rule**, not at strategy level. In the old
 * model both legs shared one source, prefilled from "the SL leg's, else the
 * TP leg's", so an existing order with legs on different sources going
 * through "更换策略 → 自定义…" (Change strategy → Custom…) silently moved
 * the TP leg onto the SL leg's price track (observed: a premium TP at 0.25
 * became judged on an index price of 105,470 — orders of magnitude off,
 * without a word on screen). In the rule-list model every rule carries its
 * own `src`, and changing one can't touch another — the check went from
 * "relying on the implementation's discipline" to a structural guarantee,
 * with tests locking the original #267 scenario.
 *
 * "New rules inherit an existing rule's source" (#270 item 3) stays: both
 * legs on one source is the norm, and a new rule falling back to the
 * default premium axis would make the user click again. The old model's
 * `sourcePinned` bit went away with "uncheck and recheck" — deleting a rule
 * from the list deletes it, and adding again creates a **new** rule, so
 * inheriting once isn't a silent source swap.
 */

/**
 * Default source: same as the server's `planRulesToSpecs` (no source
 * means the premium axis)
 */
export const DEFAULT_OPTION_SOURCE: OptionRuleSource = 'premium';

/**
 * One stored rule → card draft (the source is the rule's own, given by the
 * caller)
 */
function draftFromPerpRule(
  r: PerpTpslRule,
  src: OptionRuleSource,
  id: string,
): PositionRuleDraft {
  if (r.kind === 'trailing') {
    return newRule(r.side, 'trailing', {
      id,
      src,
      basis: 'change',
      pct: r.act,
      cb: r.cb,
      qty: r.ratio,
      // A trailing leg can only fill at market once triggered (the option
      // planner gives it no order price)
      exec: 'market',
      open: true,
    });
  }
  /**
   * Breakeven isn't a card (it's the toggle, read off the list by
   * `draftsFromUpsert`), so this is **unreachable**: that caller skips
   * breakeven rules.
   *
   * Throw rather than make a card: a breakeven rule has no offset and no
   * ratio, and falling back to fixed would leave an empty card in the list —
   * `ruleComplete` deems it "not filled in yet", the whole form can never be
   * submitted, and the user looking at that card has no idea what to fill
   * in. If a breakeven rule ever arrives here, the convention above has
   * changed and the toggle must change with it; a silent fallback mustn't
   * swallow it.
   */
  if (r.kind === 'breakeven') {
    throw new Error('breakeven rule reached draftFromPerpRule');
  }
  // A rule filled by price (basis='price'): value is that price and goes into
  // `trigger`; the displayed offset is converted live by the form from the
  // anchor (there's no anchor here)
  const byPrice = r.basis === 'price';
  return newRule(r.side, 'fixed', {
    id,
    src,
    basis: 'change',
    ...(byPrice ? { byPrice: true, trigger: r.value } : { pct: r.value }),
    qty: r.ratio,
    exec: r.exec,
    limit: r.offsetPct ?? '',
    open: true,
  });
}

/**
 * Prefill from a submitted rule list (what this form submits since #1491
 * phase ②, e.g. reopening the order panel's custom dialog): one card per
 * rule with its own source; breakeven is the toggle, not a card. Anything
 * else (nothing yet, or a body in the retired single-leg format — no web
 * code produces one since #1619) opens empty: the single-leg refill that
 * raised legs back into rules went with the format.
 */
export function draftsFromUpsert(initial: TpslRulesUpsert | undefined): {
  rules: PositionRuleDraft[];
  breakevenAfterTp: boolean;
} {
  if (!initial?.optionRules) return { rules: [], breakevenAfterTp: false };
  return {
    rules: initial.optionRules.flatMap((r, i) =>
      r.kind === 'breakeven'
        ? []
        : [
            draftFromPerpRule(
              r,
              foldLegacyOptionSource(r.source ?? DEFAULT_OPTION_SOURCE),
              `seed:${r.side}:${i}`,
            ),
          ],
    ),
    breakevenAfterTp: initial.optionRules.some((r) => r.kind === 'breakeven'),
  };
}

/**
 * One draft → its rule in the rule list. The source isn't here
 * (`PerpTpslRule` has no source field); `optionRulesGate` takes it per
 * rule, see the comment there.
 */
export function draftToPerpRule(r: PositionRuleDraft): PerpTpslRule {
  if (r.kind === 'trailing') {
    return {
      kind: 'trailing',
      side: r.side,
      actBasis: 'change',
      // The SL side tracks from entry (#734): no activation offset, so don't
      // carry over a leftover value from the card
      ...(r.side === 'sl' ? {} : { act: r.pct }),
      cbMode: 'ratio',
      cb: r.cb,
      ratio: r.qty,
    };
  }
  return {
    kind: 'fixed',
    side: r.side,
    /**
     * Rules filled by price go in as `basis='price'` +
     * `value=<trigger price>` (Issue #492): the planner writes that price
     * into the conditional order as is, skipping the two lossy conversions
     * "offset to two decimals → multiplied back by the reference price at
     * submit time".
     */
    ...(r.byPrice
      ? { basis: 'price' as const, value: r.trigger }
      : { basis: 'change' as const, value: r.pct }),
    ratio: r.qty,
    exec: r.exec,
    // Empty limit offset = no offset (placed at the base price at trigger
    // time); don't send an empty string
    ...(r.exec === 'limit' && r.limit.trim() !== ''
      ? { offsetPct: r.limit }
      : {}),
  };
}

/**
 * The current frontend bundle can't express this rule's source (the caller
 * rejects the whole submit on this)
 */
export function unnameableSource(r: PositionRuleDraft): boolean {
  return !isTpslTriggerSource(r.src);
}

/**
 * Rule list → rules for submission. **What's submitted is the rule list
 * itself** (`optionRules`, each rule carrying its source — #1491 phase ②);
 * the schema's verdict runs per side through `optionRulesGate` (that side's
 * source) as the gate whose reason the form shows, and all placement
 * constraints come from the schema's version, not rewritten here:
 * several fixed rules on one side → staged (tier offsets increasing, must be
 * market), at most one trailing rule per side, fixed and trailing can't be
 * mixed, a lone trailing rule must close 100%.
 *
 * Rules whose source can't be expressed (values outside the dropdown, e.g.
 * a frontend bundle older than the server) **throw** rather than fall back
 * to the default: falling back would silently change a leg's source, and
 * two sources on the same axis (option mark price / option last price)
 * share an anchor and back out identical percentages, so nothing looks off
 * in the UI (same as `perpRuleSource`). Callers block with
 * `unnameableSource` before submitting.
 */
export function draftsToRuleList(
  rules: PositionRuleDraft[],
  breakevenAfterTp: boolean,
): OptionRulesSubmit | undefined {
  if (!rules.length) return undefined;
  const perpRules: PerpTpslRule[] = rules.map(draftToPerpRule);
  const srcOf = new Map<PerpTpslRule, OptionTriggerPriceSource>();
  rules.forEach((r, i) => {
    const rule = perpRules[i];
    if (!rule) return;
    if (!isTpslTriggerSource(r.src)) {
      throw new Error(`unnameable option trigger source: ${r.src}`);
    }
    srcOf.set(rule, r.src);
  });
  if (breakevenAfterTp) perpRules.push({ kind: 'breakeven', side: 'sl' });
  const sourceOf = (r: PerpTpslRule) => srcOf.get(r) ?? DEFAULT_OPTION_SOURCE;
  const gate = optionRulesGate({ rules: perpRules, sourceOf });
  if (!gate.ok) return gate;
  return {
    ok: true,
    rules: {
      breakevenAfterTp: false,
      optionRules: perpRules.map(
        (r): OptionTpslRule =>
          r.kind === 'breakeven' ? r : { ...r, source: sourceOf(r) },
      ),
    },
  };
}

/**
 * Why breakeven can't hold on this rule list (null = it can), by the repo's
 * single breakeven definition (`perpRulesBreakevenBlocker`, D3, #974): an SL
 * exists, and the TPs total < 100% or there are ≥ 2 of them.
 *
 * The option forms used to judge it as "TP lowers to `execution: 'staged'`"
 * (#1480). Wherever the shape verdict passes the two agree (several fixed →
 * staged with N tiers, one fixed < 100% → one staged tier, one fixed 100% or
 * a lone trailing → closes all), but it was a second definition with its own
 * copy, which the single-definition guard couldn't see. Call it after the
 * gate passed: shapes the gate rejects get its reason, not this one.
 *
 * The option-only precondition — the SL must sit on the premium axis — is
 * not part of the shared definition (perp legs are always on the contract
 * price axis); it stays with the gate (`breakeven_requires_premium`).
 *
 * `ratioOf` gives a rule's close ratio in % (the custom form stores a ratio
 * in `qty`; the modify dialog stores coins and converts). Empty counts as 0,
 * same as the shared function.
 */
export function draftsBreakevenBlocker(
  rules: readonly PositionRuleDraft[],
  ratioOf: (r: PositionRuleDraft) => string = (r) => r.qty,
): BreakevenBlocker | null {
  return perpRulesBreakevenBlocker(
    rules.map((r) => ({ kind: r.kind, side: r.side, ratio: ratioOf(r) })),
  );
}

/**
 * Which source a new rule gets (#270 item 3): **inherits the source of an
 * existing rule in the list**, using the default only when there are none.
 * Adding a TP while the SL is on "标的指数价" (Underlying index price) and
 * landing back on the premium axis would make the user click again, while
 * two rules on one source is the norm.
 */
export function inheritedSource(rules: PositionRuleDraft[]): OptionRuleSource {
  const src = rules[0]?.src;
  // The three perp sources can't reach this form (`sources` exposes only the
  // four option ones); if one does, the caller used the wrong form — fall
  // back to the default rather than stuffing a perp source into an option leg
  return src !== undefined &&
    src !== 'last' &&
    src !== 'mark' &&
    src !== 'index'
    ? src
    : DEFAULT_OPTION_SOURCE;
}

/**
 * Initial fields of an option rule added with "+" (#1631), for every option
 * entry point (order panel Custom, position protection set): the list's
 * source (`inheritedSource`), the change-% basis, and the side × kind
 * execution default (`OPTION_NEW_RULE_DEFAULTS`: fixed TP limit with 2% max
 * slippage, the rest market).
 */
export function optionNewRuleInit(
  rules: PositionRuleDraft[],
): (side: RuleSide, kind: RuleKind) => Partial<PositionRuleDraft> {
  return (side, kind) => {
    const d =
      kind === 'trailing'
        ? OPTION_NEW_RULE_DEFAULTS[side].trailing
        : OPTION_NEW_RULE_DEFAULTS[side].fixed;
    return {
      src: inheritedSource(rules),
      basis: 'change',
      exec: d.exec,
      limit: d.offsetPct,
    };
  };
}

/**
 * Absolute trigger price for cross-contract legs (Issue #270 item 2).
 *
 * The formula is **structurally identical** to the server's
 * `planRulesToSpecs` (@hoko/schemas):
 * `trigger price = reference price × (1 + legSign × offset / 100)`, with the
 * favorable direction from the contract type (call up, put down); TP on the
 * favorable side, SL on the unfavorable side. Change this only while looking
 * at that one.
 *
 * Why compute it in the form: the form submits **percentages**, and the
 * server's `planTpslLegs → fetchRefPrices` anchors them on the live
 * reference price **at submit time**. So a user who only wants to change
 * the SL, opens "自定义…" (Custom…) and confirms, would see the untouched
 * cross-contract TP leg shift wholesale by however much the underlying
 * moved meanwhile — the same shape as #267 (a leg the user didn't touch
 * changed), only it's the anchor rather than the source that changes.
 * Printing the converted price lets users see where this submit will place
 * the line. Premium legs don't have this problem: their anchor is
 * `anchorPremium` (average entry fill price), which doesn't change over
 * time.
 *
 * When it can't be converted (no reference price / no offset) it returns
 * `undefined` — the caller truthfully says "参照价暂不可用" (reference price
 * unavailable); **don't make up a number**. A result ≤ 0 (a call's SL at
 * ≥100%) returns 0: the server skips that leg as `trigger_beyond_zero`, so
 * the protection can't be placed at all, and the user must see that on the
 * spot.
 */
export function crossTriggerPrice(args: {
  /** Reference price for this source (USD) */
  ref: number | undefined;
  /** Offset % entered by the user (unsigned) */
  pct: string;
  kind: 'tp' | 'sl';
  isPut: boolean;
}): number | undefined {
  const { ref, pct, kind, isPut } = args;
  const v = pnum(pct);
  if (ref === undefined || !(ref > 0) || !(v > 0)) return undefined;
  const favorSign = isPut ? -1 : 1;
  const legSign = kind === 'tp' ? favorSign : -favorSign;
  const price = ref * (1 + (legSign * v) / 100);
  return price > 0 ? price : 0;
}

/**
 * Reference for "is this absolute premium trigger on the right side" —
 * mirrors the server (planTpslLegs → `currentPremium`):
 *
 * - Unfilled order (legs wait for the fill): the entry / order price.
 * - Filled (legs go active on storing): the **live** premium. A position up
 *   40% can then take a stop at +30% — above the entry, below the price now.
 *   Mark-price rules use the live mark; while it's loading / unavailable the
 *   entry stands in (stricter, like the server's fallback).
 * - Filled, last-price rules: no live last trade on the client, so not
 *   judged here (`undefined`); the server checks against its own ticker.
 */
export function premiumSideRef(
  src: 'premium' | 'premium_last' | string,
  entry: number,
  filled: boolean,
  liveMark: number | undefined,
): number | undefined {
  const anchor = entry > 0 ? entry : undefined;
  if (!filled) return anchor;
  if (src === 'premium') return liveMark ?? anchor;
  return undefined;
}
