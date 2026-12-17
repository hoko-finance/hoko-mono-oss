/**
 * Pure computation for "修改止盈止损" (Modify TP/SL) (design handoff 4c):
 * trigger price ↔ basis value conversion, sort keys, carrier decision,
 * expected PnL, limit out-of-bounds. No React; imported directly by the
 * repo-root tests/.
 *
 * Difference from the template form (template-form-v3-sheet): here rules
 * attach to **a specific position/order**, the trigger price is an absolute
 * price and close size is a coin amount, so expected PnL can be computed on
 * the spot.
 *
 * Conventions (design spec §5; copy the semantics exactly):
 * - `margin = qty × entry / lev`; `roi = (price − entry) × qty / margin × 100`
 * - `change = (price − entry) / entry × 100`; `pnl = (price − entry) × qty`
 * - Inverse: `roi → price = entry × (1 + roi / (100 × lev))`
 * - Shorts flip the direction (`dir = −1`): the same "+10% ROE" is a price
 *   drop for a short
 * - **Empty string is not 0**: `Number('')` would treat "not filled yet" as a
 *   real zero, so check for empty first
 * - Trailing rules have no trigger price; for sorting, their activation ROE is
 *   converted into a price
 */

import {
  absDistanceWithinBound,
  type ConditionalExecution,
  formatDecimal,
  isValidCallbackPct,
  limitOnFillSide,
  limitPriceFromOffsetPct,
  PERP_NEW_RULE_DEFAULTS,
} from '@hoko/schemas';
// Relative, not `@/`: root tests/ import this file and their tsconfig has
// no `@/` alias
import { t } from '../i18n';

export type RuleSide = 'tp' | 'sl';
export type RuleKind = 'fixed' | 'trailing';
export type RuleBasis = 'roi' | 'change' | 'pnl';
/**
 * Trigger price source. The first three are for perp legs (this contract's
 * last / mark / index price); the rest are for option legs (Discussion #260 /
 * #294): option mark price, option last price, underlying index price,
 * underlying last price (the corresponding perp's last price), underlying
 * mark price (the corresponding perp's mark price). The same card is shared
 * by both product types, hence one union; which ones each entry point shows
 * is decided by the caller's `sources`.
 *
 * Names live **in one place only** (`lib/trigger-source-labels`); don't write
 * another mapping in consumers.
 *
 * `premium_last` exists here before the schema: a leg judged by the option
 * last price must be **representable as is**, otherwise prefilling can only
 * fold it into `premium`, and the UI shows "judged by mark price" — the #267
 * kind of silent source switch. Whether it enters the dropdown is decided by
 * `tpslTriggerSources()` per schema (hidden before #297 merges), and whether
 * it enters the request by `isTpslTriggerSource`.
 */
export type PerpRuleSource = 'last' | 'mark' | 'index';
export type OptionRuleSource =
  | 'premium'
  | 'premium_last'
  | 'underlying'
  | 'perp'
  | 'perp_mark';
export type RuleSource = PerpRuleSource | OptionRuleSource;
/**
 * Which items a rule's source dropdown should show: the ones this entry point
 * exposes **+ the one this rule is currently using** (if it's retired and no
 * longer selectable).
 *
 * Retiring a source (`spot` / `perp_mark`; why: see the file header of
 * `lib/trigger-source-labels`) only stops it being **selectable**; existing
 * legs still trigger on it, so it must still be **displayed**: a Select
 * facing a value not in its list prints blank, the user can't tell what the
 * leg triggers on, while the summary line of the same card when collapsed
 * (via `labelOf`) still prints the name — the two contradict each other on
 * the spot.
 *
 * The old options custom form had this (`sourcesFor()` in
 * `custom-tpsl-form.tsx`), lost when #325 switched to rule cards, so it moved
 * here, called uniformly by the card: the existing `perp_mark` legs with a
 * locked `src` in the amend dialog work too (the comment there already claims
 * "卡片照常印标的标记价" (the card still prints the underlying mark price)).
 *
 * If already in the list, **return the same array as is**: the `src` of the
 * six perp entry points is always in `sources`, so for them this is an
 * identity transform.
 */
export function sourceOptions(
  sources: readonly RuleSource[],
  current: RuleSource,
): readonly RuleSource[] {
  return sources.includes(current) ? sources : [...sources, current];
}
/**
 * Narrow src for perp entry points: the four option values can't reach the
 * perp path (each entry point's `sources` only exposes its own), and if one
 * does, the caller picked the wrong form — blowing up beats falling back to
 * mark price.
 */
export function perpRuleSource(src: RuleSource): PerpRuleSource {
  if (src === 'last' || src === 'mark' || src === 'index') return src;
  throw new Error(`option trigger source on a perp leg: ${src}`);
}
export type RuleExec = 'market' | 'limit';

/**
 * Whether this form takes **absolute prices** or **relative distances**.
 *
 * - `absolute` (default; perp entry points and amending managed option legs):
 *   rules attach to a specific position/order, the trigger price is absolute
 *   and close size is a coin amount, so expected PnL and "triggers as soon as
 *   placed" can be computed.
 * - `relative` (options "自定义" (Custom)): what's submitted is **distance % +
 *   ratio %**, and the server anchors on each opening order's own average fill
 *   price only when placing (planRulesToSpecs). In the position
 *   batch-attach entry N orders each have their own average price, **there's
 *   no single anchor at all**, and the absolute-price model doesn't fit.
 *
 * It's a separate axis from `anchored`; don't merge them: `anchored=false`
 * says "this leg's trigger price has a different basis from ctx, don't
 * convert" (an **attached leg** with a different basis; the price is still
 * absolute); `relative` says "this form doesn't take absolute prices at all".
 * Option cross-contract source legs can have both at once.
 */
export type RuleScale = 'absolute' | 'relative';

export interface PositionRuleDraft {
  id: string;
  side: RuleSide;
  kind: RuleKind;
  /**
   * fixed: basis (ROE / price change / PnL); trailing's activation value is
   * always ROE
   */
  basis: RuleBasis;
  src: RuleSource;
  /** fixed: absolute trigger price */
  trigger: string;
  /**
   * In the **relative tier** (`RuleScale`'s `relative`) this fixed rule is
   * filled by **price** instead (Issue #492): that field takes `trigger` (an
   * absolute price on this rule's trigger-source axis — premium for premium
   * legs, USD for underlying-index legs), submitted as
   * `tpslRule.triggerPrice` straight to the server, not converted into a
   * distance. With an anchor, `pct` is only a **display value** converted from
   * the anchor (for summary / sorting / expected PnL); without one it's empty.
   *
   * A separate bit rather than a new `basis` value: all three `basis` bases
   * mean "convert a percentage from the anchor", and the conversion functions
   * branch on it; squeezing "don't convert" in would change every branch. The
   * absolute tier doesn't need it (that tier takes prices anyway).
   */
  byPrice?: boolean;
  /** fixed: basis value; trailing: activation ROE % */
  pct: string;
  /**
   * Close size. By default it's a **base coin amount**; when `qtyPct` is true
   * it's **a percentage of the position size** (conversion base `ctx.qty`,
   * see below).
   */
  qty: string;
  /**
   * Close size uses the **percentage track** (filled as a share of position
   * size).
   *
   * Same approach as `cbAbs` / `limitAbs`, for the same reason: the two tracks
   * differ in unit and upper bound (the coin amount's bound is the position
   * size, the percentage's is always 100), and mixing them up means wrongly
   * blocking or missing blocks.
   *
   * **Only in the absolute tier**: in the relative tier (`RuleScale`'s
   * `relative`) that field is a ratio already; another layer would stack two
   * percentages.
   *
   * What reaches the exchange is **still a coin amount** — converted once on
   * submit from the current position snapshot (`ruleQty`), not "computed by
   * position ratio at the moment of triggering": a plan order carries a fixed
   * size. The card's "≈ x BTC" line prints the result of that one conversion;
   * don't treat it as a dynamic ratio.
   */
  qtyPct?: boolean;
  /**
   * trailing: the hard stop ROE % (#225, optional, usually negative; empty
   * string = not set). Same basis as the activation value (ROE), converted to
   * an absolute price from the entry price on submit (`hardStopPriceOf`).
   *
   * It's a fixed stop-loss guarding **both before and after activation**: a
   * trailing stop guards nothing before activation (audit P-L4), yet users
   * often take it as "a fixed stop-loss first, raised along as price rises".
   * Only shown on entry points that pass `allowHardStop` — the server only
   * writes it from standalone trailing orders.
   */
  hardStopPct?: string;
  /**
   * trailing: callback (% by default; when `cbAbs` is true, an absolute price
   * difference in quote currency)
   */
  cb: string;
  /**
   * The callback uses the **absolute price-difference track** (the platform
   * conditional order's `callbackAbs`).
   *
   * The two tracks can't be checked the same way: `cb < 100` is right for a
   * percentage but wrongly blocks "回撤 300 USDT" (callback 300 USDT) — and
   * this leg's track is an established fact (switching tracks means a
   * different leg; the amend dialog always locks it), so it follows the draft
   * rather than being guessed from the value (4c review #5).
   */
  cbAbs?: boolean;
  exec: RuleExec;
  /**
   * exec=limit: the order price. **Platform monitoring legs are the
   * exception** — there it stores the offset (%), because the base price only
   * exists at the moment of triggering (see `limitOffsetValid`). Which one is
   * decided by the card's `limitMode`; the draft only stores the number.
   */
  limit: string;
  /**
   * The offset uses the **absolute offset track** (the platform conditional
   * order's `limitOffsetAbs`, in quote currency, "最大滑点 300 USDT" (offset 300
   * USDT)), which is what standalone trailing orders choose when placed.
   *
   * Same approach as `cbAbs`, for the same reason: the two tracks' upper
   * bounds can't be checked the same way — `< 100` is right for a percentage
   * but wrongly blocks "最大滑点 300 USDT"; on a long the abs track's bound is
   * **less than the leg's reference price** (offsetting past it makes the
   * order price negative, and the whole leg fails the moment it triggers;
   * see `limitAbsBound`). The track is an established fact (fixed when placed),
   * seeded with the draft and used to pick the field on submit; **users can't
   * switch it in the form**: a silent track switch would make the panel
   * column and the actual parameters tell different stories.
   */
  limitAbs?: boolean;
  /**
   * Distance from the trigger to the absolute order price, captured the first
   * time the trigger moves after the limit cell was set (#2041). Kept across
   * keystrokes so typing a new trigger digit by digit (`3`, `37`, `37.6` —
   * or clearing the cell first) still lands the limit at the same distance
   * from the final value; cleared when the user edits the limit cell itself
   * or switches execution (`patchRuleDraft`). See `limitFollowingTrigger`.
   */
  limitLink?: number | undefined;
  open: boolean;
}

/** Position context: average entry price / leverage / position size / side */
export interface PositionCtx {
  entry: number;
  lev: number;
  qty: number;
  long: boolean;
}

/** Positive inputs (price / size / callback); ROE-type allows a minus sign */
export const PRICE_RE = /^\d*(\.\d{0,8})?$/;
export const SIGNED_RE = /^-?\d*(\.\d{0,8})?$/;

/**
 * Price input regex tightened to the tick's decimals (priceDp=0 counts as
 * "unknown", with the same 8-digit fallback as `gridStr`). Without it, the
 * input accepts up to 8 decimals, finer than the tick allows — the extra
 * digits raise no error, they're just quietly aligned away by `snapPx` on
 * submit, and the user can't tell their number was changed.
 */
export function priceRe(dp: number): RegExp {
  return new RegExp(`^\\d*(\\.\\d{0,${dp > 0 ? dp : 8}})?$`);
}

/** "Not filled yet" → NaN, not 0 */
export function pnum(v: string | undefined): number {
  if (v === undefined || v.trim() === '') return Number.NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : Number.NaN;
}

const dirOf = (ctx: PositionCtx): 1 | -1 => (ctx.long ? 1 : -1);

/**
 * Round to dp decimals (for display/backfill).
 *
 * **Rounds, doesn't truncate**, intentionally unlike the display layer's
 * `lib/truncate`: the output here is backfilled into the input and then
 * submitted by the user as their own value; truncating would leave the price
 * back-computed from "ROE 30%" forever half a tier off (order inputs and
 * input backfill aren't truncated; see the repo's display truncation rule).
 */
export function roundTo(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

/**
 * Which size the "盈亏" (PnL) basis converts with: **this rule's own close
 * size**, falling back to the whole position only when empty (4c review #11).
 *
 * For a half-position rule filled as "+500 USDT", back-computing the trigger
 * price from the whole position size would make the card's expected PnL
 * (`rulePnl`, computed from the rule's size) show 250 — two numbers on one
 * card that disagree, and the user doesn't know which to trust. When falling
 * back to the whole position the UI must say so (see the hint line in
 * PositionTpslRuleCard).
 */
export function basisQty(
  ctx: PositionCtx,
  rule: { qty?: string | undefined; qtyPct?: boolean | undefined },
): number {
  const q = ruleQty(ctx, rule);
  return q > 0 ? q : ctx.qty;
}

/**
 * How many **coins** this rule closes — the only way to read `rule.qty`. The
 * percentage track converts by position size (see `PositionRuleDraft.qtyPct`),
 * the coin track returns as is; empty is NaN, not 0.
 *
 * ⚠️ Any further reader of this field must read from here; don't write another
 * `pnum(rule.qty)`: missing the conversion shows up as "50%" being taken as 50
 * coins — the "exceeds position" gate blocks submission, but before it the
 * allocation progress bar and expected PnL print a number dozens of times too
 * large, and the user adjusts parameters based on it.
 */
export function ruleQty(
  ctx: PositionCtx,
  rule: { qty?: string | undefined; qtyPct?: boolean | undefined },
): number {
  const q = pnum(rule.qty);
  if (!Number.isFinite(q)) return Number.NaN;
  return rule.qtyPct === true ? (ctx.qty * q) / 100 : q;
}

/**
 * Switch the close-size track (coin ↔ percentage): keep the fact "how many
 * coins to close" and only change how it's expressed (same as `reBasis` does
 * for bases). When empty, or there's no position size to use as base, only
 * switch the track and leave the value — conjuring a 0 would make users think
 * their number was cleared.
 */
export function switchQtyMode(
  ctx: PositionCtx,
  rule: Pick<PositionRuleDraft, 'qty'> & { qtyPct?: boolean | undefined },
  qtyPct: boolean,
): { qtyPct: boolean; qty: string } {
  const held = ruleQty(ctx, rule);
  if (!Number.isFinite(held) || !(ctx.qty > 0)) {
    return { qtyPct, qty: rule.qty };
  }
  return {
    qtyPct,
    qty: qtyPct
      ? formatDecimal(roundTo((held / ctx.qty) * 100, 2), 2)
      : formatDecimal(roundTo(held, 8), 8),
  };
}

/**
 * Trigger price → basis value (empty → empty); `qty` only matters for the
 * "盈亏" (PnL) basis, defaulting to the whole position
 */
export function pctFromTrigger(
  ctx: PositionCtx,
  basis: RuleBasis,
  trigger: string,
  qty: number = ctx.qty,
): string {
  const n = pnum(trigger);
  if (!Number.isFinite(n) || !(ctx.entry > 0)) return '';
  const dir = dirOf(ctx);
  const d = (dir * (n - ctx.entry)) / ctx.entry;
  const val =
    basis === 'roi'
      ? d * ctx.lev * 100
      : basis === 'change'
        ? d * 100
        : dir * (n - ctx.entry) * qty;
  // formatDecimal rather than String(): strings going into request bodies all
  // use the same formatter (review item 10)
  return formatDecimal(roundTo(val, 2), 2);
}

/**
 * Basis value → trigger price (empty → empty; priceDp is the contract tick's
 * decimal places)
 */
export function triggerFromPct(
  ctx: PositionCtx,
  basis: RuleBasis,
  pct: string,
  priceDp: number,
  qty: number = ctx.qty,
): string {
  const n = pnum(pct);
  if (!Number.isFinite(n) || !(ctx.entry > 0)) return '';
  const dir = dirOf(ctx);
  const price =
    basis === 'roi'
      ? ctx.entry * (1 + (dir * n) / (100 * ctx.lev))
      : basis === 'change'
        ? ctx.entry * (1 + (dir * n) / 100)
        : qty > 0
          ? ctx.entry + (dir * n) / qty
          : Number.NaN;
  if (!Number.isFinite(price) || price <= 0) return '';
  // formatDecimal rather than String(): String prints prices of low-priced
  // coins < 1e-6 in exponent form ('3.2796e-7'), which the decimal schema
  // rejects (#399)
  return formatDecimal(roundTo(price, priceDp), priceDp || 8);
}

/**
 * Hard stop ROE → absolute price (#225; empty / not computable → empty). The
 * same conversion as the activation price (ROE basis); whether to snap to the
 * grid is up to the caller.
 */
export function hardStopPriceOf(
  ctx: PositionCtx,
  rule: Pick<PositionRuleDraft, 'kind' | 'hardStopPct'>,
  priceDp: number,
): string {
  if (rule.kind !== 'trailing' || !rule.hardStopPct) return '';
  return triggerFromPct(ctx, 'roi', rule.hardStopPct, priceDp);
}

/**
 * The hard stop price lies on the wrong side of the current price (#225):
 * long ≥ current, short ≤ current = closes the whole position as soon as
 * placed. Same source as the server's `resolveTrailHardStop`; no current
 * price / empty / not computable → no check (left to the server), the same
 * failure direction as `triggerSideError`.
 */
export function hardStopCrossed(
  ctx: PositionCtx,
  rule: Pick<PositionRuleDraft, 'kind' | 'hardStopPct'>,
  refPrice: number | undefined,
): boolean {
  if (refPrice === undefined || !(refPrice > 0)) return false;
  const px = pnum(hardStopPriceOf(ctx, rule, 8));
  if (!Number.isFinite(px)) return false;
  return ctx.long ? px >= refPrice : px <= refPrice;
}

/**
 * Which "current price" a rule in the custom rules form uses for the crossing
 * check (#225, release #670 re-review #2). Only the position row's mark price
 * is at hand: fixed rules' TP / SL direction is still checked against it (the
 * two sides differ by the whole distance, and the basis can't change the
 * conclusion); a trailing rule's hard stop line is an absolute price hugging
 * the current price, and last / index price source legs differ from the mark
 * price by the basis, so checking against mark would wrongly block (the
 * server would accept) or miss (the server returns hard_stop_crossed) — those
 * two sources get no current price (= no check), left to the server to judge
 * by the leg's own source, the same rule as the amend dialog (hardStopBad in
 * perp-row-tpsl-amend-dialog).
 */
export function ruleRefPrice(
  rule: Pick<PositionRuleDraft, 'kind' | 'src'>,
  mark: number | undefined,
): number | undefined {
  if (mark === undefined || !(mark > 0)) return undefined;
  if (rule.kind === 'trailing' && rule.src !== 'mark') return undefined;
  return mark;
}

/**
 * Basis changed: keep the trigger price as the "fact", only recompute the
 * display value
 */
export function reBasis(
  ctx: PositionCtx,
  rule: Pick<PositionRuleDraft, 'trigger'> & { qty?: string | undefined },
  basis: RuleBasis,
): { basis: RuleBasis; pct: string } {
  return {
    basis,
    pct: pctFromTrigger(ctx, basis, rule.trigger, basisQty(ctx, rule)),
  };
}

/**
 * Sort keys are all converted into **prices**: trailing rules have no trigger
 * price, only an activation ROE; comparing a percentage directly against a
 * price like 88,551 always puts it first — while it's actually the last to
 * come up. Incomplete rules shouldn't take a place in the execution order;
 * return NaN so sorting sinks them.
 */
export function priceKey(ctx: PositionCtx, rule: PositionRuleDraft): number {
  if (rule.kind === 'fixed') {
    const p = pnum(rule.trigger);
    if (Number.isFinite(p)) return p;
    return pnum(triggerFromPct(ctx, rule.basis, rule.pct, 8));
  }
  return pnum(triggerFromPct(ctx, 'roi', rule.pct, 8));
}

/**
 * Sort by **trigger order**: closer to the entry price triggers first. Using
 * "distance from entry" rather than ascending/descending price lets long and
 * short share one rule (long TP ascending = short TP descending). Incomplete
 * ones sink, keeping their relative order (stable).
 */
export function sortByTriggerOrder(
  ctx: PositionCtx,
  rules: PositionRuleDraft[],
  scale: RuleScale = 'absolute',
): PositionRuleDraft[] {
  /**
   * The relative tier sorts directly by distance (fixed by trigger distance,
   * trailing by activation distance, both in `pct`): that tier has no trigger
   * price, so `priceKey`'s price conversion either can't compute without an
   * anchor (all NaN, sorting degrades to input order), or with an anchor
   * computes a price and subtracts entry, going around in a circle to the same
   * order.
   */
  const dist = (r: PositionRuleDraft) => {
    if (scale === 'relative') {
      // Rules filled by price: with an anchor, sort by distance from the
      // anchor (the same axis as the distance tier); without an anchor it
      // can't be converted (NaN) → sinks
      const p =
        r.byPrice && r.kind === 'fixed'
          ? ctx.entry > 0
            ? (Math.abs(pnum(r.trigger) - ctx.entry) / ctx.entry) * 100
            : Number.NaN
          : pnum(r.pct);
      return Number.isFinite(p) ? Math.abs(p) : Number.POSITIVE_INFINITY;
    }
    const k = priceKey(ctx, r);
    return Number.isFinite(k)
      ? Math.abs(k - ctx.entry)
      : Number.POSITIVE_INFINITY;
  };
  return rules
    .map((r, i) => ({ r, i, d: dist(r) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map((x) => x.r);
}

/**
 * The one held by the exchange = the **first fixed rule with a price** on the
 * same side, regardless of its sort position; trailing rules can never go on
 * the exchange (platform monitoring).
 */
export function nativeRuleId(
  ctx: PositionCtx,
  rules: PositionRuleDraft[],
): string | undefined {
  return sortByTriggerOrder(ctx, rules).find(
    (r) => r.kind === 'fixed' && Number.isFinite(priceKey(ctx, r)),
  )?.id;
}

/**
 * Close size already allocated on the same side (empty counts as 0).
 *
 * `ctx` is needed because percentage-track rules must first be converted to
 * coin amounts before summing (`ruleQty`): a "50%" plus a "0.3 BTC" without
 * conversion makes 50.3.
 */
export function usedQty(rules: PositionRuleDraft[], ctx: PositionCtx): number {
  return roundTo(
    rules.reduce((a, r) => {
      const q = ruleQty(ctx, r);
      return a + (Number.isFinite(q) ? q : 0);
    }, 0),
    8,
  );
}

/** Whether the allocation exceeds the position (float tolerance) */
export function overAllocated(used: number, held: number): boolean {
  return used > held + 1e-9;
}

/**
 * Expected PnL: computed from the **exit price** (order price for limit,
 * trigger price for market) × size, with ROE over this rule's own share of
 * margin (qty × entry / lev) — same source as the "收益率" (ROE) basis.
 * Incomplete (no trigger price / no size) returns undefined, and the caller
 * shows faint copy instead of computing NaN.
 */
export function rulePnl(
  ctx: PositionCtx,
  rule: PositionRuleDraft,
  limitMode: LimitMode = 'price',
): { pnl: number; roi: number } | undefined {
  if (rule.kind !== 'fixed') return undefined;
  const trig = pnum(rule.trigger);
  const q = ruleQty(ctx, rule);
  const exit =
    rule.exec === 'limit' ? exitPriceOf(ctx, rule, limitMode, trig) : trig;
  if (!Number.isFinite(trig) || !Number.isFinite(q) || !(q > 0)) {
    return undefined;
  }
  if (!Number.isFinite(exit)) return undefined;
  const pnl = dirOf(ctx) * (exit - ctx.entry) * q;
  const margin = (q * ctx.entry) / (ctx.lev > 0 ? ctx.lev : 1);
  return { pnl, roi: margin > 0 ? (pnl / margin) * 100 : 0 };
}

/**
 * What the limit field holds: an absolute order price (exchange legs / plan
 * order legs), or an offset — and offsets come in two tracks (platform
 * monitoring legs, whose base price only exists at the moment of
 * triggering):
 * - `offsetPct`: offset %, bound |v| < 100;
 * - `offsetAbs`: absolute price difference in quote currency (standalone
 *   trailing orders), bounded by the leg's reference price.
 *
 * The three differ in exit-price computation, unit and validation; don't mix
 * them — mixing means wrongly blocking or missing blocks.
 */
export type LimitMode = 'price' | 'offsetPct' | 'offsetAbs';

/**
 * Exit price of a limit leg. ⚠️ When adding an offset track (e.g. the absolute
 * difference `limitOffsetAbs`), **add a branch here too**, otherwise that
 * track is computed as an absolute order price — the card's expected PnL
 * would take "最大滑点 300" (offset 300) as "exit price 300", orders of magnitude
 * off. The check is deliberately `!== 'offsetPct'` rather than
 * `=== 'price'`: a missed change degrades into "offset taken as order price",
 * at least absurd enough to spot at a glance, rather than quietly computing a
 * plausible-looking value with the wrong formula.
 *
 * Offset tracks convert using the **trigger price** as the base — the
 * executor's real base is the best bid/ask at the moment of triggering; the
 * trigger price approximates it here (same as the executor's fallback when
 * premiumBasePx is missing), the offset always points toward the easier-fill
 * side, the same function as `limitPriceFromOffsetPct`, not a separate copy.
 * Empty offset = no offset = rest at the base price, so it degrades to the
 * trigger price rather than NaN — otherwise as soon as the user switches to
 * limit, the expected PnL on the card disappears entirely.
 */
function exitPriceOf(
  ctx: PositionCtx,
  rule: Pick<PositionRuleDraft, 'limit'>,
  limitMode: LimitMode,
  trigger: number,
): number {
  if (limitMode === 'price')
    return rule.limit.trim() === '' ? trigger : pnum(rule.limit);
  if (!Number.isFinite(trigger)) return Number.NaN;
  const off = pnum(rule.limit);
  /**
   * Absolute offset track: order price = base price ∓ offset, **the same
   * direction semantics as the percentage track** (selling to close long
   * offsets down, buying to close short offsets up). These two lines are the
   * twin of the executor's
   * `price += closeSide === 'sell' ? -offsetAbs : offsetAbs` — the expected
   * PnL printed on the card and the price actually placed on trigger must be
   * the same algorithm.
   */
  if (limitMode === 'offsetAbs') {
    const mag = Number.isFinite(off) ? Math.abs(off) : 0;
    return ctx.long ? trigger - mag : trigger + mag;
  }
  return limitPriceFromOffsetPct({
    triggerPrice: trigger,
    offsetPct: Number.isFinite(off) ? off : 0,
    // Closing long sells, closing short buys (this decides the offset
    // direction)
    closeSide: ctx.long ? 'sell' : 'buy',
  });
}

/**
 * Tolerance band (5%) beyond which a limit too far from the trigger price
 * can't fill
 */
export const LIMIT_BAND = 0.05;

/**
 * Limit out of bounds, both ways. Closing long sells, so the order price can't
 * be more than 5% below the trigger price (`bad`, too far to fill), and can't
 * be above it at all (`wrongSide`: the order rests on the side the price just
 * turned away from — a take-profit that never takes, #2041); closing short
 * mirrors it. `bound` is the 5% edge. No check without a trigger price /
 * order price. The wrong-side half is the server's `limitOnFillSide`
 * (`@hoko/schemas`), the same function every write path judges with.
 */
export function limitBound(
  ctx: PositionCtx,
  rule: Pick<PositionRuleDraft, 'trigger' | 'limit' | 'exec'>,
): { bound: number; bad: boolean; wrongSide: boolean } | undefined {
  const trig = pnum(rule.trigger);
  if (!Number.isFinite(trig) || rule.exec !== 'limit') return undefined;
  const bound = ctx.long ? trig * (1 - LIMIT_BAND) : trig * (1 + LIMIT_BAND);
  const lim = pnum(rule.limit);
  const bad = Number.isFinite(lim) && (ctx.long ? lim < bound : lim > bound);
  const wrongSide =
    Number.isFinite(lim) &&
    !limitOnFillSide(ctx.long ? 'long' : 'short', trig, lim);
  return { bound, bad: bad || wrongSide, wrongSide };
}

/**
 * Wording of a wrong-side limit for submit gates and toasts, naming the leg
 * and both prices (`止盈 37.65：限价 39.33 高于触发价，触发后可能一直不成交`),
 * or undefined when the leg is fine. Shared by the position editor, the
 * order TP/SL dialog and the chart's direct submits (#2041).
 */
export function limitSideProblem(
  ctx: PositionCtx,
  rule: Pick<
    PositionRuleDraft,
    'side' | 'kind' | 'trigger' | 'limit' | 'exec' | 'limitAbs'
  >,
): string | undefined {
  // `limitAbs`: the cell holds an offset, not an order price — always on the
  // easy side by construction
  if (rule.kind !== 'fixed' || rule.limitAbs) return undefined;
  const b = limitBound(ctx, rule);
  if (!b?.wrongSide) return undefined;
  return t(
    ctx.long
      ? 'tpsl-limit-above-trigger-wont-fill'
      : 'tpsl-limit-below-trigger-wont-fill',
    {
      leg: rule.side === 'tp' ? t('perp-take-profit') : t('perp-stop-loss'),
      trigger: rule.trigger,
      limit: rule.limit,
    },
  );
}

/**
 * The limit order price that goes with a new trigger price: same distance
 * from the trigger as before (#2041). Moving the trigger used to leave the
 * limit cell where it was, so a TP dragged from 39.33 to 37.65 kept a 39.33
 * sell limit — on the side the price had to come back to. The chart's direct
 * submits already moved it (`shiftedLimit`); the cards now do the same.
 *
 * Returns the fields to merge into the draft, or undefined when nothing
 * follows (market, trailing, an empty limit cell = rest at the trigger, or
 * no distance could be read yet). The distance is remembered in `limitLink`
 * so an intermediate trigger the user is still typing doesn't lose it.
 * Absolute order prices only: the card doesn't call it on the offset tracks.
 */
export function limitFollowingTrigger(
  rule: Pick<
    PositionRuleDraft,
    'kind' | 'exec' | 'limit' | 'trigger' | 'limitLink' | 'limitAbs'
  >,
  trigger: string,
  priceDp: number,
): Partial<Pick<PositionRuleDraft, 'limit' | 'limitLink'>> | undefined {
  if (rule.kind !== 'fixed' || rule.exec !== 'limit' || rule.limitAbs) {
    return undefined;
  }
  const from = pnum(rule.trigger);
  const lim = pnum(rule.limit);
  const link = rule.limitLink ?? (from > 0 && lim > 0 ? lim - from : undefined);
  if (link === undefined) return undefined;
  const to = pnum(trigger);
  if (!(to > 0) || !(to + link > 0)) return { limitLink: link };
  return { limit: gridStr(to + link, priceDp), limitLink: link };
}

/**
 * Whether the offset is filled correctly — limit execution of **platform
 * monitoring legs** uses an offset, not an absolute order price: the base
 * price only exists at the moment of triggering (the executor takes the best
 * bid/ask then, see the comment on `conditionalExecution`), so that field on
 * the card becomes an offset for platform legs.
 *
 * Empty = no offset, rest at the base price — a valid and common choice (not
 * "not filled yet").
 *
 * **The two tracks' bounds differ; split by `limitAbs`** (mixing them means
 * wrongly blocking or missing blocks):
 * - Percentage track: |v| < 100, same as the schema's `isValidLimitOffset` —
 *   a full 100% offset zeroes the order price, and at the moment of
 *   triggering the executor returns the non-retryable `invalid_limit_price`;
 *   protection evaporates exactly when it's needed;
 * - Absolute offset track: v > 0, and for a long also v < reference price —
 *   the shared `absDistanceWithinBound` (@hoko/schemas, #1476), the same
 *   function the server's create and amend paths call. Closing a long sells
 *   at `reference − offset`; exceeding the bound doesn't raise an error but
 *   **fails silently**, so it must be blocked here too; don't let users
 *   submit a value doomed to fail. Closing a short buys at `reference +
 *   offset`, always positive: no upper bound (blocking it here while the
 *   server accepts would be the very drift #1476 removed). Without a
 *   reference price, no block — the same fail-open basis as the server.
 */
export function limitOffsetValid(
  rule: { limit: string; limitAbs?: boolean | undefined },
  bound?: LimitAbsBound | undefined,
): boolean {
  if (rule.limit.trim() === '') return true;
  const n = pnum(rule.limit);
  if (!Number.isFinite(n)) return false;
  if (rule.limitAbs !== true) return Math.abs(n) < 100;
  if (!(n > 0)) return false;
  return (
    bound === undefined || absDistanceWithinBound({ distance: n, ...bound })
  );
}

/**
 * Bound inputs of the absolute offset track: the reference price and which
 * way the concession points. Display copy turns it into a number with
 * `absDistanceCeiling` (undefined = no upper bound).
 */
export interface LimitAbsBound {
  reference: number;
  /** Closing sells (long position): the limit is `reference − offset` */
  lineBelow: boolean;
}

/**
 * Reference price for the absolute offset track's bound, **same source word
 * for word as the server's amend check** (`absDistanceOk` in tpsl-domain):
 * trailing legs measure from the activation price, fixed legs from the
 * trigger price.
 *
 * Fixed legs deliberately read the trigger price **in the draft** rather than
 * the leg's original value: if the trigger price changes in the same submit,
 * the server checks the bound against the changed value (`planLegAmend`
 * deliberately puts the execution block last for exactly this). The frontend
 * follows the draft so the two sides don't end up with one allowing and the
 * other rejecting.
 *
 * The trailing leg's activation price is given by the caller (it can't be
 * changed on the form; reading the fact on the leg suffices). `long` is the
 * position side (an option exit always sells, so option callers pass true).
 */
export function limitAbsBound(
  rule: Pick<PositionRuleDraft, 'kind' | 'trigger'>,
  long: boolean,
  activationPrice?: string | undefined,
): LimitAbsBound {
  let reference = 0;
  if (rule.kind === 'trailing') {
    const a = Number(activationPrice);
    if (activationPrice !== undefined && Number.isFinite(a)) reference = a;
  } else {
    const trig = pnum(rule.trigger);
    if (Number.isFinite(trig)) reference = trig;
  }
  return { reference, lineBelow: long };
}

/**
 * "Not filled yet" counts as 0 (empty offset = no offset); only for numeric
 * comparison
 */
const num0 = (v: string | undefined): number => {
  const n = pnum(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Execution patch for platform monitoring legs: `undefined` = not changed this
 * time, don't send.
 *
 * Why "don't send unless changed" is a hard requirement: when planLegAmend
 * receives execution it replaces it wholesale and records it in
 * `state.manualOverrideFields`, **from then on blocking the system's
 * fill-progress re-anchoring**. Echoing back a value with a different string
 * form but the same number ('5' vs '5.0') records it for nothing, and the
 * user, without changing anything, permanently turns off an automatic
 * correction.
 *
 * Shape decisions are also centralized here: `market` never carries an offset
 * (the backend replaces wholesale; carrying one is dirty data); `limit` picks
 * the track by `limitAbs` — **the track is an established fact; this only
 * writes the field accordingly and never switches tracks**. Sending the wrong
 * field costs a wholesale replace, not a merge: writing an abs leg's offset
 * into `limitOffsetPct` quietly turns "最大滑点 300 USDT" (offset 300 USDT) into
 * "最大滑点 300%" (offset 300%) (which the schema also rejects), and conversely
 * omitting it wipes the offset to "no offset".
 */
export function executionOfDraft(rule: {
  exec: RuleExec;
  limit: string;
  limitAbs?: boolean | undefined;
}): ConditionalExecution {
  if (rule.exec !== 'limit') return { type: 'market' };
  // Empty offset = no offset, rest at the base price at trigger time (not
  // "not filled yet")
  if (rule.limit.trim() === '') return { type: 'limit' };
  return {
    type: 'limit',
    ...(rule.limitAbs === true
      ? { limitOffsetAbs: rule.limit }
      : { limitOffsetPct: rule.limit }),
  };
}

/**
 * `cur` is the execution **at the moment the user opened the form**, not the
 * one the poll just brought back. This isn't a matter of style: the panel
 * keeps polling every 10s while open, and using the refreshed value as the
 * baseline, if somewhere else (mobile, another tab) just changed this leg to
 * limit, it would be judged as "the user changed it back to market", so a
 * submit meant only to change the trigger price **silently reverts someone
 * else's change**. The caller freezes a snapshot; this only compares.
 */
export function conditionalExecutionPatch(
  cur: ConditionalExecution | undefined,
  rule: { exec: RuleExec; limit: string; limitAbs?: boolean | undefined },
): ConditionalExecution | undefined {
  const next = executionOfDraft(rule);
  /**
   * **If the tracks don't match, send no field at all** (a second gate, not
   * redundancy).
   *
   * The draft saying percentage while the leg is absolute offset (or the
   * reverse) can only mean the caller didn't seed `limitAbs`. Then "writing
   * per the draft" fails silently: the leg's "最大滑点 5 USDT" (offset 5 USDT)
   * would become "最大滑点 5%" (offset 5%) — three orders of magnitude off on BTC,
   * and `5` on the pct track is **perfectly valid** (`isValidLimitOffset` only
   * requires < 100), so neither the schema nor the server says a word.
   *
   * Before the abs track was opened up this blocked "abs legs are never
   * changed"; once the tracks were split that no longer holds, but **the
   * reason "missing one of the two places silently corrupts the user's order
   * price" hasn't changed one word**, so the gate stays, with the criterion
   * changed from "is it abs" to "do the tracks match".
   */
  if (
    cur?.type === 'limit' &&
    next.type === 'limit' &&
    (cur.limitOffsetAbs !== undefined) !== (rule.limitAbs === true)
  ) {
    return undefined;
  }
  /**
   * Both offset tracks **compare numbers, not strings**: '300' and '300.0' are
   * the same offset, and echoing it back records execution into
   * `manualOverrideFields` for nothing, at a permanent cost.
   * Both dimensions are compared together rather than only one per
   * `limitAbs` — tracks can't switch, but "market → limit" turns the other
   * dimension from valued to absent, and skipping it would judge a real
   * change as unchanged.
   */
  const same =
    (cur?.type ?? 'market') === next.type &&
    num0(cur?.limitOffsetPct) === num0(next.limitOffsetPct) &&
    num0(cur?.limitOffsetAbs) === num0(next.limitOffsetAbs);
  return same ? undefined : next;
}

/**
 * Whether this leg's execution **can be changed on the form**: it only has to
 * be readable — legacy rows (before that column went live) can't be read,
 * and the `market` in the draft is a placeholder, not a fact; letting users
 * edit on top of a guessed value decides for them (same basis as the panel
 * column printing "—" rather than "市价" (market)).
 *
 * The absolute offset track used to be blocked here too, on the grounds that
 * "the form field is labeled %, it can't express it". That field now displays
 * and validates per `limitAbs` track (unit printed in quote currency, bound by
 * the reference price), so the reason no longer holds — the amend dialog of
 * standalone trailing orders used to have the whole field greyed out because
 * of it, an entry users could see but not use.
 */
export function execAmendable(cur: ConditionalExecution | undefined): boolean {
  return cur !== undefined;
}

/**
 * Whether the callback is filled correctly: a percentage must be < 100, an
 * absolute difference only needs to be positive (4c review #5)
 */
export function callbackValid(rule: {
  cb: string;
  cbAbs?: boolean | undefined;
}): boolean {
  const cb = pnum(rule.cb);
  return rule.cbAbs === true ? cb > 0 : isValidCallbackPct(cb);
}

/**
 * Whether this rule is complete (shared criterion for submit and summary).
 *
 * `limitMode` must be **the same basis as that field on the card**; diverging
 * means wrong blocks:
 * - `price` (exchange legs / plan order legs): the field is an absolute order
 *   price, without which no order can be placed; must be > 0;
 * - `offsetPct` / `offsetAbs` (platform monitoring legs): the field is an
 *   offset. **Empty = no offset, rest at the base price at trigger time — a
 *   valid choice** (same as `executionOfDraft`), and the percentage track
 *   also allows negatives (the offset always points to the easier-fill side;
 *   the sign isn't the user's to choose). Checking it with `> 0` would judge a
 *   limit leg the user never touched as "not filled yet" — the option amend
 *   dialog once couldn't add any leg because of this.
 */
export function ruleComplete(
  rule: PositionRuleDraft,
  limitMode: LimitMode = 'price',
  scale: RuleScale = 'absolute',
): boolean {
  // Both tracks only require "a positive number filled in", so no conversion
  // here (`ruleQty` needs ctx, and this criterion is shared by six entry
  // points). The upper bound is a separate matter, checked per track by the
  // "exceeds position" gate.
  const q = pnum(rule.qty);
  if (!(q > 0)) return false;
  if (rule.kind === 'trailing') {
    return Number.isFinite(pnum(rule.pct)) && callbackValid(rule);
  }
  /**
   * The relative tier has no trigger price field (see RuleScale); what's
   * checked is "is the distance filled". Checking `trigger > 0` would judge
   * the whole form "not filled yet" while there's nowhere on screen to enter
   * a trigger price; the offset part is shared by both tiers — the limit
   * execution offset check doesn't depend on the tier.
   */
  const filled =
    scale === 'relative' && !rule.byPrice
      ? pnum(rule.pct) > 0
      : pnum(rule.trigger) > 0;
  if (!filled) return false;
  if (rule.exec === 'limit') {
    const ok =
      limitMode === 'price'
        ? // Empty = at the trigger price (`limitOrderPrice`, #1628)
          rule.limit.trim() === '' || pnum(rule.limit) > 0
        : // Offset modes are only used by option forms and adhoc (new) rules:
          // option exits sell (bounded like a long), and new rules are on the
          // percentage track where the bound is unused
          limitOffsetValid(rule, limitAbsBound(rule, true));
    if (!ok) return false;
  }
  return true;
}

/**
 * Whether a fixed rule's trigger price lies on the side that **triggers
 * immediately** (relative to the current price). Long TP must be above the
 * current price and SL below; the reverse for shorts. No check without a
 * current price or trigger price.
 */
export function triggerSideError(
  ctx: PositionCtx,
  rule: Pick<PositionRuleDraft, 'side' | 'kind' | 'trigger'>,
  refPrice: number | undefined,
): 'tp' | 'sl' | undefined {
  if (rule.kind !== 'fixed' || !(refPrice !== undefined && refPrice > 0)) {
    return undefined;
  }
  const n = pnum(rule.trigger);
  if (!(n > 0)) return undefined;
  const above = n > refPrice;
  if (rule.side === 'tp' && above !== ctx.long) return 'tp';
  if (rule.side === 'sl' && above === ctx.long) return 'sl';
  return undefined;
}

/**
 * Price grid: the snap function and decimal places (the two things
 * usePerpPriceGrid provides)
 */
export interface PriceGrid {
  snapPx: (v: string) => number;
  priceDp: number;
}

/**
 * The fields of an in-flight order's frozen legs relevant to this dialog (a
 * subset of PerpTpslLeg)
 */
export interface AttachedLegSeed {
  triggerPrice: string;
  source: PerpRuleSource;
  orderPrice?: string | undefined;
}

/**
 * Number to string at the grid's decimals (priceDp=0 counts as "unknown",
 * keeping 8 places)
 */
function gridStr(n: number, dp: number): string {
  const s = n.toFixed(dp > 0 ? dp : 8);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/**
 * Whether a rule in the in-flight order dialog is identical to the seed
 * snapshot (numeric comparison after tick alignment). Without a snapshot
 * (newly added) always false; a deleted rule (`rule` empty) is handled by the
 * caller.
 */
export function sameAsSeed(
  rule: PositionRuleDraft,
  seed: AttachedLegSeed | undefined,
  grid: PriceGrid,
): boolean {
  if (!seed) return false;
  if (!ruleComplete(rule)) return false;
  const trig = grid.snapPx(rule.trigger);
  const exec = seed.orderPrice ? 'limit' : 'market';
  return (
    Number(seed.triggerPrice) === trig &&
    seed.source === rule.src &&
    exec === rule.exec &&
    (rule.exec !== 'limit' ||
      Number(seed.orderPrice) === grid.snapPx(limitOrderPrice(rule)))
  );
}

/**
 * Submit patch for one side of an in-flight order (the leg tri-state of
 * `amendPerpOrderTpslRequest`)
 */
export type AttachedLegPatchDraft =
  | { remove: true }
  | {
      triggerPrice: string;
      source: PerpRuleSource;
      execution: RuleExec;
      price?: string;
    };

/**
 * Submit patch for one side of the in-flight order dialog: spec /
 * `{remove:true}` / untouched (undefined).
 *
 * - Rule deleted while the snapshot has it → remove; the snapshot never had
 *   it → untouched;
 * - Incomplete → untouched (the completeness check shows the red text);
 * - Same as the snapshot → untouched. **`registered:false` legs aren't in the
 *   snapshot** (filtered by the caller), so resubmitting as is produces a
 *   spec as usual — exactly the most natural remedy for "missing protection"
 *   (#4).
 */
export function attachedLegPatch(
  rule: PositionRuleDraft | undefined,
  seed: AttachedLegSeed | undefined,
  grid: PriceGrid,
): AttachedLegPatchDraft | undefined {
  if (!rule) return seed ? { remove: true } : undefined;
  if (!ruleComplete(rule)) return undefined;
  if (sameAsSeed(rule, seed, grid)) return undefined;
  const price =
    rule.exec === 'limit'
      ? gridStr(grid.snapPx(limitOrderPrice(rule)), grid.priceDp)
      : undefined;
  return {
    triggerPrice: gridStr(grid.snapPx(rule.trigger), grid.priceDp),
    source: perpRuleSource(rule.src),
    execution: rule.exec,
    ...(price ? { price } : {}),
  };
}

let seq = 0;
/**
 * One card edit. `limitPrefill` (#1631, options: a 2% max slippage) fills the
 * limit cell when the rule is switched to limit with it empty — a stop
 * switched to limit at 0% (= at the trigger price) is the one most likely to
 * rest unfilled in a fast drop.
 *
 * Switching execution also forgets `limitLink` (#2041). The link is the
 * trigger → limit distance captured while the leg was limit; on market the
 * trigger moves without the limit cell following, so by the time the leg is
 * switched back the cells show a different distance than the one remembered.
 * Keeping it made the next trigger edit jump the limit to the stale distance
 * (100 / 99 → market → trigger 120 → limit: the cell reads 109, and one more
 * trigger edit snapped it to 1 below instead of 11). Dropped, the distance is
 * read again from what the cells show.
 */
export function patchRuleDraft(
  r: PositionRuleDraft,
  patch: Partial<PositionRuleDraft>,
  limitPrefill?: string | undefined,
): PositionRuleDraft {
  const next = { ...r, ...patch };
  if (patch.exec !== undefined && patch.exec !== r.exec) {
    next.limitLink = undefined;
  }
  return limitPrefill &&
    patch.exec === 'limit' &&
    r.exec !== 'limit' &&
    next.limit.trim() === ''
    ? { ...next, limit: limitPrefill }
    : next;
}

/**
 * Order price of a limit leg on the absolute-price track (`limitMode`
 * 'price'): an **empty cell = place at the trigger price** (#1628). It is
 * the absolute-price twin of an empty max slippage on the offset tracks, and
 * what a new TP starts with now that it defaults to limit
 * (`PERP_NEW_RULE_DEFAULTS`): without it a "+ 止盈" (+ TP) card would start
 * incomplete, waiting for an order price nobody asked the user for.
 */
export function limitOrderPrice(
  rule: Pick<PositionRuleDraft, 'limit' | 'trigger'>,
): string {
  return rule.limit.trim() === '' ? rule.trigger : rule.limit;
}

/**
 * A new rule card. Source and execution start at the side × kind default
 * (`PERP_NEW_RULE_DEFAULTS`, #1628: fixed TP last + limit with an empty
 * limit cell, fixed SL mark + market, trailing last + market); `init` wins,
 * so callers seeding a card from an existing leg pass that leg's facts.
 */
export function newRule(
  side: RuleSide,
  kind: RuleKind,
  init: Partial<PositionRuleDraft> = {},
): PositionRuleDraft {
  seq += 1;
  const preset = PERP_NEW_RULE_DEFAULTS[side][kind];
  return {
    id: `r${Date.now().toString(36)}${seq}`,
    side,
    kind,
    basis: 'roi',
    src: preset.src,
    trigger: '',
    pct: '',
    qty: '',
    cb: '',
    exec: preset.exec,
    limit: '',
    open: true,
    ...init,
  };
}
