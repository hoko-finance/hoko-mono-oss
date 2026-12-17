import { z } from 'zod';
import { decimal } from './common';
import {
  BREAKEVEN_BLOCKER_MESSAGE,
  checkPerpRules,
  perpRulesBreakevenBlocker,
  perpRulesLadder,
} from './rules-check';
import {
  CALLBACK_PCT_MESSAGE,
  isValidCallbackPct,
  PERP_RULES_MAX_PER_SIDE,
  type PerpTpslRule,
  perpBreakevenRule,
  perpFixedRule,
  perpTpslRules,
  perpTrailingRule,
  perpTriggerPriceType,
} from './rules-schema';
import {
  type OptionRulesLowerReason,
  type OptionTpslRule,
  optionRuleListVerdict,
  type PerpRulesLowerReason,
  perpRulesSaveRejection,
  perpRulesShape,
} from './rules-shape';

/**
 * TP/SL strategies (PRD P0: managed on the settings/risk page, selectable in
 * the order panel).
 *
 * Naming: the product side always says "策略" (strategy), while code and DB
 * identifiers remain template / tpsl_templates / templateId — renaming isn't
 * worth a pure-rename DB migration plus a breaking API change. When reading
 * code, read template as "strategy".
 */

/**
 * Applicable product: a template belongs to exactly one product type; there
 * is no "all". Trigger values are all relative percentages, but the two
 * products anchor differently — options anchor on premium by default (the
 * premium trigger source), perps anchor on the underlying price with leverage
 * on top: the same "-30%" is a common drawdown for options and long since
 * liquidated on a 10x perp. Sharing one set of values across products would
 * systematically mislead on risk magnitude, so they're managed separately.
 */
export const templateScope = z.enum(['option', 'perp']);
// Shared by or exclusive to pro/simple mode
export const templateMode = z.enum(['novice', 'pro', 'all']);

/**
 * Trigger type: market trigger / order trigger / risk-reward ratio (TP only,
 * relative to the SL distance)
 */
export const triggerType = z.enum([
  'market_trigger',
  'order_trigger',
  'rr_ratio',
]);

/**
 * Trigger price source (for options): premium price / underlying price / the
 * coin's spot price / the coin's perp price. Where exchange-native
 * conditional orders don't support it, engine's platform-side market
 * monitoring places the order.
 */
export const templateTriggerPriceSource = z.enum([
  'premium',
  /**
   * The option's own **last trade price** (Discussion #294 section 2). **Same
   * axis, different track** as `premium` (= option mark price, mark price
   * preferred since H9): the anchor is likewise premium; engine reads only
   * `Ticker.lastTradePrice` and doesn't fall back to mark price.
   *
   * Why not change `premium` into the true last price and add an
   * `option_mark`: that would quietly switch every existing premium leg in
   * production from "judged by mark price" to "judged by a possibly stale
   * trade price" — exactly the incident audit H9 fixed. "Axis" checks always
   * go through `isPremiumAxisSource`; don't write `=== 'premium'` again.
   */
  'premium_last',
  'underlying',
  'spot',
  'perp',
  /**
   * Underlying mark price = the corresponding perp's mark price (Discussion
   * #260). engine adds no new source: the planner maps it to
   * `trigger.source='perp' + basis='mark'` (monitor's perp branch has long
   * taken markPrice by basis). `underlying` and `spot` are the same number
   * (the underlying's USD index, measured), and new entries only expose
   * underlying.
   */
  'perp_mark',
]);

/**
 * Order execution mode: market / limit / staged (laddered) / trailing
 * (trailing TP/SL)
 */
export const templateExecutionType = z.enum([
  'market',
  'limit',
  'staged',
  'trailing',
]);

/**
 * Trigger values in templates are all relative (percentage / risk-reward),
 * always positive; direction is decided by TP/SL semantics
 */
const positiveDecimal = decimal.refine((v) => Number(v) > 0, {
  message: 'must be > 0',
});

/**
 * Per-rule close ratio %: (0, 100] (Issue #746, same basis as ratioDecimal in
 * the perp rule list rules-schema). The same-side **total** has no cap
 * (first come first served, #695 / #729), but a single "close 250%" is
 * meaningless: engine caps at the group's remainder (capToGroupRemaining) so
 * it won't over-close, but summaries and previews would print it as is.
 * Single stages used to be guarded incidentally by "stage total ≤ 100";
 * once #729 opened up the total, single stages lost that guard; the trailing
 * tail's (#736) ratio is a new field and needs the guard too.
 *
 * Tightening doesn't hurt existing data: read paths don't go through the
 * schema (see the L18 section below), and the total relaxation and the tail
 * both shipped in the same release, so in prod totals were ≤ 100 before and a
 * single stage couldn't be > 100.
 */
const ratioPctDecimal = decimal.refine(
  (v) => Number(v) > 0 && Number(v) <= 100,
  { message: '平仓比例需在 0–100% 之间' },
);

/**
 * Audit L18: the limit offset must fall in (-100%, 100%), **exclusive at both
 * ends**. Unbounded, -100 would push the order price to ≤0 (only 422'd on
 * the order side, after the template is already stored), and +9999 would
 * place a sky-high order outright; tightened in the schema, it applies to
 * create/edit/place paths at once.
 *
 * Why the upper bound is exclusive (audit 2026-09-03): H3 changed
 * limitOffset's semantics from "signed addition" to an **absolute-value
 * concession size**, so `100` went from meaning "double" to "concede the
 * full 100% = order price zero" — the bound wasn't changed from `≤` to `<`
 * then, so 100 passed all the way until the moment of trigger, when the
 * executor computed 0 → `invalid_limit_price`, non-retryable → leg terminal
 * failed, protection silently evaporating exactly when it was most needed
 * (the panel had been showing "监控中" (Monitoring) all along). The lower
 * bound -100 was already exclusive; the two ends should be symmetric: the
 * criterion is `|v| < 100`.
 *
 * Existing out-of-range templates aren't caught here — read paths don't go
 * through the schema. What really catches them is the same rule at both
 * execution ends, "out of range degrades to placing at the trigger/base
 * price" (api side perp-tpsl.planLeg, engine side the executor's limit
 * branch): protection still lands, just without the concession.
 */
export const LIMIT_OFFSET_MIN_EXCLUSIVE = -100;
export const LIMIT_OFFSET_MAX_EXCLUSIVE = 100;
export function isValidLimitOffset(v: string): boolean {
  const n = Number(v);
  return Number.isFinite(n) && Math.abs(n) < LIMIT_OFFSET_MAX_EXCLUSIVE;
}
const limitOffsetDecimal = decimal.refine(isValidLimitOffset, {
  message: '限价偏移需大于 -100% 且小于 100%',
});

/**
 * Audit A1: trailing TP/SL callback size must fall in (0, 100%).
 * Retracement trigger = extreme × (1 ∓ callback%): at ≥100%, a leg whose
 * favorable direction is up computes a trigger line ≤0, and engine's
 * trailingHit never holds — the conditional order is persisted, the panel
 * shows "监控中" (Monitoring), but it's a dead order that never triggers, and
 * protection silently fails. Legs with a downward direction don't go
 * negative, but "retrace 150%" doesn't hold either.
 */
export function isValidTrailingOffset(v: string): boolean {
  return isValidCallbackPct(Number(v));
}
const trailingOffsetDecimal = decimal.refine(isValidTrailingOffset, {
  message: CALLBACK_PCT_MESSAGE,
});

/**
 * Audit A1: an SL's trigger size must fall in (0, 100%).
 * SL trigger = reference × (1 − size%); at ≥100% the trigger is ≤0: for the
 * premium source that means "falls to zero" (the buyer's max loss, needing no
 * order anyway), while cross-contract sources (underlying/spot/perp) compute
 * a negative price outright, and planRulesToSpecs can only skip the whole
 * leg — the user's ack says "无法随单挂到交易所" (Couldn't be placed with the
 * order on the exchange), while this SL actually doesn't exist at all.
 *
 * Doesn't apply to trailing SL: its value is the activation size in the
 * **favorable direction**, not an SL distance.
 */
export function isValidSlPct(v: string): boolean {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < 100;
}

/**
 * Staged stage: `value` = trigger size (%) **or** `triggerPrice` = absolute
 * trigger price (one of the two, see `tpslRule.triggerPrice`); ratio = the
 * stage's close ratio (%, (0, 100] per stage, no bounds on the stage total;
 * see ratioPctDecimal and checkRule). Both kinds may be mixed in one staged
 * leg: the planner first converts every stage to an absolute price and then
 * orders stageIndex by distance from the anchor, so here each stage only has
 * to state clearly which kind it is.
 *
 * `execution: 'limit'` (Issue #730, following perp #696): after trigger the
 * stage places a platform-side GTC limit close order instead of a market IOC,
 * and `limitOffset` is the concession size % relative to the trigger price
 * (same semantics as single-stage legs; omitted = place at the trigger
 * price). **TP side only** (checkRule blocks the SL side): an SL exits in the
 * unfavorable direction, and a limit that can't keep up means protection
 * failure.
 *
 * Both fields must be **declared in the schema**: this object isn't strict,
 * and undeclared keys get silently stripped — the option lowering output is
 * the API input, so a "limit" stage would turn back into market after zod,
 * with the user thinking it's a limit while it actually sweeps the book.
 */
export const tpslStage = z
  .object({
    value: positiveDecimal.optional(),
    triggerPrice: positiveDecimal.optional(),
    ratio: ratioPctDecimal,
    execution: z.literal('limit').optional(),
    limitOffset: limitOffsetDecimal.optional(),
  })
  .refine((s) => (s.value === undefined) !== (s.triggerPrice === undefined), {
    message: '每档要么填触发幅度、要么填触发价，且只能填一个',
  })
  // Same as W-L1: fields irrelevant to the execution mode are rejected, not
  // silently storing a value that takes no part in conversion
  .refine((s) => s.limitOffset === undefined || s.execution === 'limit', {
    message: '限价偏移只在限价执行下生效',
    path: ['limitOffset'],
  });
export type TpslStage = z.infer<typeof tpslStage>;

export const tpslRule = z.object({
  triggerType,
  triggerPriceSource: templateTriggerPriceSource.optional(),
  /**
   * Single-stage trigger value: size % for market/order_trigger; risk-reward
   * ratio for rr_ratio (2 = 1:2); activation size % for trailing. Empty for
   * staged, which uses stages.
   */
  value: positiveDecimal.optional(),
  /**
   * **Absolute trigger price** (Issue #492, option in-place customization "按价格"
   * (By price)): mutually exclusive with `value`, in units of the axis of this
   * rule's trigger source — premium for the premium axis (option mark price /
   * option last price), USD for the underlying index price / perp price.
   *
   * Why the frontend doesn't convert the price to a size before submitting:
   * sizes keep only two decimals (0.01% on a 110k BTC is a quantization step of
   * over ten dollars), and the server's `planRulesToSpecs` multiplies back
   * by a reference price it fetches itself **at submission** — the user enters
   * 82000 and it lands at 82013. If a price was entered, carry the price all
   * the way: the planner writes it as is into `trigger.price` and marks
   * `trigger.absolute` (fill-progress re-anchor leaves it alone, and the panel
   * displays it back by price, not by size). The planner still checks "already
   * crossed" against the anchor: a price on the wrong side skips the whole leg
   * (`trigger_price_crossed`) rather than placing a leg that triggers
   * immediately.
   *
   * Only valid for market / limit single stages (and staged stages):
   * trailing's value is an activation size and rr_ratio's value a risk-reward
   * ratio, neither a price level. **Strategy templates reject it** (templates
   * are reused across contracts, and a hardcoded price level means nothing for
   * another contract; see `tpslTemplateUpsert`) — it only appears in the three
   * "filled in for one specific order" entries: attach / rebind / one-off
   * strategy.
   */
  triggerPrice: positiveDecimal.optional(),
  execution: templateExecutionType,
  /**
   * Offset % relative to the trigger price for limit execution (empty = place
   * at the trigger price), bounded to (-100%, 100%] (audit L18)
   */
  limitOffset: limitOffsetDecimal.optional(),
  /**
   * Staged execution stages (required when execution = staged, increasing by
   * value). Minimum 1 stage (Discussion #255): a single fixed "close 50%" in
   * the rule list lowers to one-stage staged — the market / limit single-stage
   * shape has no ratio field to hold it; the maximum is the same number as
   * PERP_RULES_MAX_STAGES.
   */
  stages: z.array(tpslStage).min(1).max(6).optional(),
  /**
   * Trailing TP/SL callback size % (required when execution = trailing),
   * bounded to (0, 100%) (audit A1)
   */
  trailingOffset: trailingOffsetDecimal.optional(),
  /**
   * **Trailing tail** after staged (Issue #736): TP-side "bank part with fixed
   * stages first, exit the rest by trailing". `value` = activation size %
   * (favorable direction), `trailingOffset` = ratio retracement %, `ratio` =
   * the ratio % this tail leg closes. Only allowed on **TP** legs with
   * `execution = 'staged'` (checkRule blocks other combinations).
   *
   * Previously (internal plan "Perp Tpsl Fixed + Trailing Tail Plan" §2) this
   * field was deliberately **not added**: it existed only in the perp
   * lowering's in-memory result, and the option planner didn't recognize
   * it. #736 made options support the tail too — the option lowering output
   * is the API input, and this object **isn't strict**, so undeclared it gets
   * silently stripped: "staged + tail" becomes just staged on the server,
   * leaving the remaining position without TP while the user thinks it has
   * one. So it must be declared here, and the planner fails closed on the
   * tail leg (see planRulesToSpecs).
   *
   * Knock-on: perp single-leg-format templates can carry it now too. The perp
   * planner planRulesToSpecs already recognized it; the native
   * attached carrier can't hold a tail, so perp-tpsl's carrier decision always
   * goes platform-side when it sees one (guarded by an assertion).
   */
  trailingTail: z
    .object({
      value: positiveDecimal,
      trailingOffset: trailingOffsetDecimal,
      ratio: ratioPctDecimal,
    })
    .optional(),
});
export type TpslRule = z.infer<typeof tpslRule>;

/**
 * **Option rule list** (#1491 phase ②): the perp rule shapes plus a trigger
 * price source per rule (`OptionTpslRule` in rules-shape.ts explains why per
 * rule; one source per side is enforced by `checkOptionRules`). This is the
 * write format for option strategies everywhere they are stored; the
 * single-leg `takeProfit` / `stopLoss` stays readable (dual read) until the
 * phase ③ backfill and phase ④ removal.
 */
const optionRuleSource = { source: templateTriggerPriceSource.optional() };
export const optionTpslRule = z.discriminatedUnion('kind', [
  perpFixedRule.extend(optionRuleSource),
  perpTrailingRule.extend(optionRuleSource),
  perpBreakevenRule,
]);
export const optionTpslRules = z
  .array(optionTpslRule)
  .min(1, '至少添加一条止盈或止损规则')
  .max(PERP_RULES_MAX_PER_SIDE * 2, '规则条数超过上限');

/**
 * An option strategy as stored on every carrier (template row columns,
 * `orders.tpsl.rules` / `currentRules`, entry snapshots, propagation runs):
 * the rule list (`optionRules`; legs absent, `breakevenAfterTp` false —
 * breakeven is a rule there). The single-leg fields remain in the shape only
 * so a row written before the phase ③ backfill still parses: since phase ④
 * the read helpers (`planStoredOptionStrategy`, `optionStrategyLegSources`, …)
 * treat such a body as an empty strategy and never plan it. A reader takes
 * the object whole and hands it to those helpers instead of picking fields.
 */
export const storedOptionStrategy = z.object({
  takeProfit: tpslRule.optional(),
  stopLoss: tpslRule.optional(),
  breakevenAfterTp: z.boolean(),
  optionRules: optionTpslRules.optional(),
});
export type StoredOptionStrategy = z.infer<typeof storedOptionStrategy>;

export const tpslTemplate = z.object({
  id: z.uuid(),
  // Audit A4: validation failure text goes straight back to the user, so the
  // built-in English messages are replaced with Chinese here
  name: z.string().min(1, '请输入模板名称').max(64, '名称最长 64 个字符'),
  scope: templateScope,
  mode: templateMode,
  trailingStop: z.boolean(), // trailing on (derived from execution)
  laddered: z.boolean(), // staged on (derived from execution)
  /**
   * Default strategy: at most one per user (backstopped by a DB partial unique
   * index), auto-selected when the order panel opens.
   *
   * Audit A5: there used to be a parallel selectedByDefault ("selected by
   * default when ordering"); the two switches overlapped heavily in meaning
   * yet didn't constrain each other — selectedByDefault could be checked on
   * several, the order panel took the first in list order (sorted including
   * updatedAt), so editing any strategy silently changed the preselection;
   * the management page only showed the "默认" (Default) badge for isDefault,
   * and when the two pointed at different strategies users couldn't tell at
   * all. Now merged into this one field (the DB column remains but is no
   * longer read or written; see db/schema/tpsl-templates.ts).
   */
  isDefault: z.boolean(),
  version: z.number().int(), // strategy version on orders (attribution)
  /**
   * **Rule list** format (rules-schema.ts), scope='perp'; breakeven is a
   * rule there. The trigger price type is strategy-level and comes with
   * rules. Since #1491 phase ④ this (or `optionRules`) is the only accepted
   * write format: a body with `takeProfit` / `stopLoss` is rejected with
   * `TPSL_LEGACY_FORMAT_RETIRED` (see `tpslTemplateUpsert`).
   */
  triggerPriceType: perpTriggerPriceType.optional(),
  /**
   * Per-side trigger price type of the fixed rules (#1627): TP on one track,
   * SL on another. Optional and only with `rules`; absent = that side uses
   * `triggerPriceType` (`perpRuleTriggerSources` is the one reader).
   * Trailing rules always use `triggerPriceType`.
   */
  tpTriggerPriceType: perpTriggerPriceType.optional(),
  slTriggerPriceType: perpTriggerPriceType.optional(),
  rules: perpTpslRules.optional(),
  /**
   * **Option rule list** (#1491 phase ②), scope='option' only, each rule
   * with its trigger source. Responses carry the list alone: the lowered
   * single legs that used to ride along for web predating `optionRules`
   * were dropped in #1619, once no web code read them.
   */
  optionRules: optionTpslRules.optional(),
  /**
   * One-off strategy (Issue #444, the order panel's "自定义…" (Custom…)):
   * only the `POST /templates/adhoc` ack carries true; such rows never appear
   * in the strategy list. Omitted = a regular strategy.
   */
  adhoc: z.literal(true).optional(),
});
export type TpslTemplate = z.infer<typeof tpslTemplate>;

/**
 * Stable reject code for a TP/SL strategy body in the retired single-leg
 * format (#1491 phase ④). The rule list is the only stored format since the
 * phase ③ backfill; a single-leg body is refused, never converted or stored.
 * One code for every write route (the api's validation hook surfaces it as
 * `error` in place of `validation_failed`), so a stale client shows up as one
 * code in the logs rather than a spread of per-field messages.
 */
export const TPSL_LEGACY_FORMAT_RETIRED = 'tpsl_legacy_format_retired';

/**
 * Read side of the same retirement: a **stored** strategy body that still
 * carries single legs (or the strategy-level breakeven switch) and no rule
 * list. Production holds none after the phase ③ backfill except soft-deleted
 * rows nothing plans; dev databases still have some. Readers treat such a
 * body as an empty strategy — never thrown on, so a scan or a list over old
 * rows keeps going — and say so once via `warnRetiredStrategy` when they can
 * name the row.
 */
export function isRetiredSingleLegStrategy(s: {
  takeProfit?: unknown;
  stopLoss?: unknown;
  breakevenAfterTp?: boolean | null | undefined;
  rules?: unknown;
  optionRules?: unknown;
}): boolean {
  if (s.rules || s.optionRules) return false;
  return Boolean(s.takeProfit || s.stopLoss || s.breakevenAfterTp);
}

/** The one warn line for a retired body (see `isRetiredSingleLegStrategy`) */
export function warnRetiredStrategy(ref: string): void {
  console.warn(
    `[tpsl] ${ref}: stored strategy is in the retired single-leg format (#1491); treated as empty, nothing planned`,
  );
}

/**
 * Flags a body in the retired single-leg format: either leg present, or the
 * strategy-level breakeven switch without a rule list (a rule list carries
 * breakeven as a rule). Adds the one issue carrying the stable code and
 * returns true so the caller stops there: per-field checks of a format that
 * is no longer accepted would only bury the code under noise.
 *
 * The two leg fields stay in the input shapes on purpose: zod strips an
 * undeclared key, and a stripped single-leg body would read as "no rules"
 * instead of naming the retired format.
 */
function retiredSingleLegBody(
  tpl: {
    takeProfit?: unknown;
    stopLoss?: unknown;
    breakevenAfterTp?: boolean;
    rules?: unknown;
    optionRules?: unknown;
  },
  ctx: z.core.$RefinementCtx,
): boolean {
  const field =
    tpl.takeProfit !== undefined
      ? 'takeProfit'
      : tpl.stopLoss !== undefined
        ? 'stopLoss'
        : tpl.breakevenAfterTp === true &&
            tpl.rules === undefined &&
            tpl.optionRules === undefined
          ? 'breakevenAfterTp'
          : undefined;
  if (!field) return false;
  ctx.addIssue({
    code: 'custom',
    path: [field],
    message: '单腿止盈止损格式已停用，请刷新页面后用规则清单重新提交',
    params: { code: TPSL_LEGACY_FORMAT_RETIRED },
  });
  return true;
}

/**
 * Create/edit input: trailingStop / laddered are derived from rules by the
 * server, not submitted by the client
 */
export const tpslTemplateUpsert = tpslTemplate
  .omit({
    id: true,
    version: true,
    trailingStop: true,
    laddered: true,
    adhoc: true,
  })
  .extend({
    /**
     * The retired single-leg fields stay **declared** on input (#1491 phase
     * ④): zod strips an undeclared key, and a stripped single-leg body would
     * read as "no rules" instead of being refused with
     * `TPSL_LEGACY_FORMAT_RETIRED` (`retiredSingleLegBody`). Responses no
     * longer carry them (#1619).
     */
    takeProfit: tpslRule.optional(),
    stopLoss: tpslRule.optional(),
    /**
     * Strategy-level breakeven switch of the retired format: rule lists
     * carry breakeven as a rule, so this is always false on a valid body
     */
    breakevenAfterTp: z.boolean(),
  })
  .superRefine((tpl, ctx) => {
    if (retiredSingleLegBody(tpl, ctx)) return;
    if (tpl.optionRules !== undefined) {
      const fail = (path: string, message: string) =>
        ctx.addIssue({ code: 'custom', path: [path], message });
      if (tpl.scope !== 'option')
        fail('optionRules', '期权规则清单只用于期权策略');
      if (
        tpl.rules !== undefined ||
        tpl.triggerPriceType !== undefined ||
        tpl.tpTriggerPriceType !== undefined ||
        tpl.slTriggerPriceType !== undefined
      )
        fail('rules', '期权规则清单与永续规则清单不能同时提供');
      if (tpl.breakevenAfterTp)
        fail('breakevenAfterTp', '规则清单里的保本是一条规则，不用策略级开关');
      checkOptionRules(tpl.optionRules, ctx, { absolutePrices: false });
      return;
    }
    /**
     * Rule list format: validated by its own set (checkPerpRules). The
     * trigger price type is strategy-level and comes with the list.
     */
    if (
      tpl.rules === undefined &&
      (tpl.tpTriggerPriceType !== undefined ||
        tpl.slTriggerPriceType !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['rules'],
        message: '按侧触发价类型只随永续规则清单提供',
      });
    }
    if (tpl.rules !== undefined) {
      if (tpl.scope !== 'perp') {
        ctx.addIssue({
          code: 'custom',
          path: ['rules'],
          message: '规则清单只用于永续合约策略',
        });
      }
      if (tpl.breakevenAfterTp) {
        ctx.addIssue({
          code: 'custom',
          path: ['breakevenAfterTp'],
          message: '规则清单里的保本是一条规则，不用策略级开关',
        });
      }
      if (tpl.triggerPriceType === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['triggerPriceType'],
          message: '请选择触发价类型',
        });
      }
      /**
       * Passing per-rule validation isn't enough (#926): the whole set must
       * have a placeable shape (`perpRulesShape`); otherwise what gets stored is
       * a strategy that "can't be placed for now" — which the user said must
       * not happen. When per-rule validation already reported errors, no
       * shape reason is stacked on top (most likely the same problem; two
       * messages would only confuse).
       */
      let issues = 0;
      checkPerpRules(tpl.rules, {
        ...ctx,
        addIssue: (issue) => {
          issues++;
          ctx.addIssue(issue);
        },
      } as typeof ctx);
      if (issues === 0) {
        const reason = perpRulesSaveRejection(tpl.rules);
        if (reason)
          ctx.addIssue({
            code: 'custom',
            path: ['rules'],
            message: PERP_RULES_LOWER_REASON_MESSAGE[reason],
          });
      }
      return;
    }
    ctx.addIssue({
      code: 'custom',
      path: ['rules'],
      message: '至少添加一条止盈或止损规则',
    });
  });
export type TpslTemplateUpsert = z.infer<typeof tpslTemplateUpsert>;

/**
 * Validation entry for **rules only** (used when rebinding to "自定义"
 * (Custom)): the same rule sub-validations as tpslTemplateUpsert, just
 * without template identity fields like name/scope/mode — custom rules don't
 * insert a template row (saving a migration; quotas/GET filtering/PUT
 * rejection/derived GC simply don't exist).
 */
const tpslRulesShape = z.object({
  takeProfit: tpslRule.optional(),
  stopLoss: tpslRule.optional(),
  breakevenAfterTp: z.boolean(),
  /**
   * Option rule list (#1491): the only accepted format; the single legs
   * above are rejected with `TPSL_LEGACY_FORMAT_RETIRED` (see
   * `retiredSingleLegBody`). Absolute prices are allowed here: these rules
   * are filled in for one specific order.
   */
  optionRules: optionTpslRules.optional(),
});

function checkRulesUpsert(
  tpl: z.infer<typeof tpslRulesShape>,
  ctx: z.core.$RefinementCtx,
) {
  if (retiredSingleLegBody(tpl, ctx)) return;
  if (tpl.optionRules === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['optionRules'],
      message: '至少添加一条止盈或止损规则',
    });
    return;
  }
  if (tpl.breakevenAfterTp) {
    ctx.addIssue({
      code: 'custom',
      path: ['breakevenAfterTp'],
      message: '规则清单里的保本是一条规则，不用策略级开关',
    });
  }
  checkOptionRules(tpl.optionRules, ctx, { absolutePrices: true });
}

/**
 * **Not** strict here: it's also embedded in option-panel's attach / rebind
 * inputs (the `custom` field), whose outer objects are all non-strict;
 * tightening only the inner one would produce the inconsistency "same
 * request body, an extra key passes on the outer level but 400s on the
 * inner". The one-off entry is tightened separately, see
 * `optionAdhocTemplateCreate`.
 */
export const tpslRulesUpsert = tpslRulesShape.superRefine(checkRulesUpsert);
export type TpslRulesUpsert = z.infer<typeof tpslRulesUpsert>;

/**
 * Validation of a stored-format option rule list (#1491 phase ②).
 *
 * Per-rule checks the shape verdict doesn't make (an offset on a market
 * rule, a TP trailing rule without activation, the callback range, counts),
 * then the shape verdict (`optionRuleListVerdict`, the same verdict as the
 * planner's), then the two checks that need the shape: a stop's trigger
 * size must stay under 100% (at ≥ 100% the trigger is ≤ 0: a fall to zero on
 * the premium axis, a negative price on the others — the planner could only
 * skip the leg), and breakeven needs something left after the first TP
 * (`perpRulesBreakevenBlocker`, the repo's one breakeven definition). Every
 * issue lands on `optionRules`.
 *
 * Until #1619 those last two came from running the single-leg checks on the
 * list's lowered twin; the messages are the same.
 */
function checkOptionRules(
  rules: readonly OptionTpslRule[],
  ctx: z.core.$RefinementCtx,
  opts: { absolutePrices: boolean },
) {
  const path = ['optionRules'];
  let issues = 0;
  const issue = (message: string) => {
    issues++;
    ctx.addIssue({ code: 'custom', path, message });
  };
  for (const r of rules) {
    if (r.kind === 'fixed') {
      if (r.basis === 'price' && !opts.absolutePrices)
        issue('策略模板不支持按价格触发（价位只对具体一笔有意义），请改用幅度');
      if (r.offsetPct !== undefined && r.exec !== 'limit')
        issue('限价偏移只在限价执行下生效');
    } else if (r.kind === 'trailing') {
      if (r.side === 'tp' && r.act === undefined)
        issue('移动止盈需填写激活条件');
      if (r.cbMode === 'ratio' && !isValidCallbackPct(Number(r.cb)))
        issue(CALLBACK_PCT_MESSAGE);
    }
  }
  for (const side of ['tp', 'sl'] as const) {
    if (rules.filter((r) => r.side === side).length > PERP_RULES_MAX_PER_SIDE)
      issue(
        `${side === 'tp' ? '止盈' : '止损'}规则最多 ${PERP_RULES_MAX_PER_SIDE} 条`,
      );
  }
  if (rules.filter((r) => r.kind === 'breakeven').length > 1)
    issue('保本规则一份策略最多一条');
  // #2232: the ladder is perps-only for now (Discussion #2231). The option
  // rule reuses the perp breakeven shape, so the mode parses; the option
  // planner would quietly run it as plain breakeven — refuse it instead.
  if (perpRulesLadder(rules)) issue('按档位移动止损目前只支持永续合约');
  if (issues) return;
  const verdict = optionRuleListVerdict(rules);
  if (!verdict.ok) {
    issue(OPTION_RULES_LOWER_REASON_MESSAGE[verdict.reason]);
    return;
  }
  // A stop stage by price has no size; a trailing stop's size is an
  // activation in the favorable direction, not a stop distance
  const sl = verdict.sl;
  if (sl.mode === 'single' && sl.rule.basis !== 'price') {
    if (!isValidSlPct(sl.rule.value))
      issue('止损幅度需小于 100%（≥100% 的触发价 ≤0，永远不可能触发）');
  } else if (
    sl.mode === 'staged' &&
    sl.stages.some((st) => st.basis !== 'price' && !isValidSlPct(st.value))
  ) {
    issue('止损各档触发幅度需小于 100%');
  }
  if (verdict.breakeven) {
    const blocker = perpRulesBreakevenBlocker(rules);
    if (blocker) issue(BREAKEVEN_BLOCKER_MESSAGE[blocker]);
  }
}

/**
 * Rules → the two **derived flags** on the list page (the `trailing_stop` /
 * `laddered` columns).
 *
 * There are two write paths (PUT edit, and the template CAS update when
 * "编辑并同步" (Edit and sync) creates a run), and only the former used to
 * compute these columns — after changing a staged TP to single-stage via
 * "编辑并同步", the list still showed the "阶梯" (Staged) badge, while the
 * rules were no longer staged. The derivation lives only here, shared by both
 * write paths.
 */
export function deriveTemplateFlags(input: {
  rules?: readonly PerpTpslRule[] | null;
  /** Option rule list (#1491 phase ②), derived the same way */
  optionRules?: readonly PerpTpslRule[] | null;
}): { trailingStop: boolean; laddered: boolean } {
  // Trailing = any trailing rule; staged = ≥2 fixed rules on either side
  // (staged is just several fixed rules on one side), or a rule flagged as a
  // stage (the one-100%-stage shape). A body without a list derives nothing:
  // the write routes refuse one (the single-leg format is retired)
  const list = input.rules ?? input.optionRules ?? [];
  const fixedOn = (side: 'tp' | 'sl') =>
    list.filter((r) => r.side === side && r.kind === 'fixed').length;
  return {
    trailingStop: list.some((r) => r.kind === 'trailing'),
    laddered:
      fixedOn('tp') >= 2 ||
      fixedOn('sl') >= 2 ||
      list.some((r) => r.kind === 'fixed' && r.staged === true),
  };
}

/**
 * Lowering reason code → server validation text (Issue #467).
 *
 * The reason code used to be spliced into Chinese as is ("这组规则挂不出去
 * （mixed_kinds）" (This set of rules can't be placed (mixed_kinds))), which
 * went through validationDefaultHook straight into a toast — users read an
 * underscored English word and didn't know which rule to fix. Wording aligns
 * with the frontend `PERP_RULES_LOWER_REASON_TEXT` (apps/web's
 * lib/perp-orders.ts): that one wraps i18n's `t()`, unusable in the schemas
 * package, hence one copy each; `Record<PerpRulesLowerReason, …>` makes both
 * fail to compile when a reason code is added, so they can't drift.
 */
export const PERP_RULES_LOWER_REASON_MESSAGE: Record<
  PerpRulesLowerReason,
  string
> = {
  // ROE / PnL amount can both be converted at placement now (#924 / #927);
  // only unrecognized bases still hit this
  basis_unsupported: '这种触发口径暂不能下单，请改用涨跌幅',
  spread_callback_unsupported: '价差回撤暂不能下单，请改用比例回撤',
  multiple_trailing: '同一侧多条移动规则暂不能下单',
  // Perp same-side totals > 100 are allowed (first come first served, #695);
  // the only thing left hitting this is a single trailing rule not closing
  // fully
  partial_ratio: '单独一条移动规则须平掉 100%',
  staged_limit_unsupported: '分批的止损规则须为市价执行',
  too_many_stages: '分批最多 6 条固定规则',
  duplicate_trigger: '分批各条的触发幅度不能相同',
  // Only entries without order parameters hit this: the one-off strategy
  // create input (the frontend always stores change %, see apps/web's
  // perp-adhoc-rules); ROE / PnL amount can only be converted at placement
  // through a saved strategy
  sizing_required:
    '收益率 / 盈亏额口径要按下单的杠杆与数量折算，这里请改用涨跌幅',
};

/**
 * Option verdict reason → server validation text (#1491 phase ②): the perp
 * ones plus the option-only codes (web keeps its own zh/en copy in
 * `OPTION_RULES_LOWER_REASON_TEXT`)
 */
export const OPTION_RULES_LOWER_REASON_MESSAGE: Record<
  OptionRulesLowerReason | 'mixed_sources',
  string
> = {
  ...PERP_RULES_LOWER_REASON_MESSAGE,
  mixed_kinds: '止损侧的固定规则与移动规则暂不能混排',
  breakeven_requires_premium:
    '保本止损要求止损腿用权利金触发源：标的/现货/永续源的触发价与保本价没有可比性',
  mixed_sources: '同一侧的规则须使用同一个触发价格源',
};

/**
 * One-off strategy create input (Issue #444): rules the order panel's
 * "自定义…" (Custom…) fills in for this one order.
 *
 * Only accepts the perp rule-list format; name / product / default slot are
 * fixed by the server — these rows don't appear in the strategy list, so
 * users have nowhere to see or change them.
 *
 * **Shapes that can't be placed are rejected right here** (`perpRulesShape`),
 * not left to placement: clicking "确定" (OK) in the dialog would store rules
 * certain to 422 at placement; the user sees "自定义" (Custom) selected, gets
 * the error only on pressing the button, and the cause ("分批不支持限价"
 * (Staged doesn't support limit)) is one step removed from what they just did
 * in the dialog.
 */
export const perpAdhocTemplateCreate = z
  .object({
    rules: perpTpslRules,
    triggerPriceType: perpTriggerPriceType,
    /** Per-side types of the fixed rules (#1627), same as the template's */
    tpTriggerPriceType: perpTriggerPriceType.optional(),
    slTriggerPriceType: perpTriggerPriceType.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    checkPerpRules(v.rules, ctx);
    // No order parameters here: an ROE / PnL basis is refused as
    // sizing_required (this dialog only offers change %)
    const shaped = perpRulesShape(v.rules);
    if (!shaped.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['rules'],
        message: PERP_RULES_LOWER_REASON_MESSAGE[shaped.reason],
      });
    }
  });
export type PerpAdhocTemplateCreate = z.infer<typeof perpAdhocTemplateCreate>;

/**
 * Option one-off strategy create input (Issue #455): rules the option order
 * panel's "自定义…" (Custom…) fills in for this one order.
 *
 * **The same** validation as attach / rebind "自定义" (`tpslRulesUpsert`) —
 * all three fill in the same form (`OptionCustomRulesForm`) and store the same
 * shape (the option rule list, a trigger source per rule); they
 * differ only in where it lands: attach / rebind hang it directly on the
 * order, while this first stores a strategy row and carries `templateId` at
 * placement as usual. Don't write another copy: once two validations drift,
 * rules that pass in the dialog get rejected at another entry (or vice versa).
 */
export const optionAdhocTemplateCreate = tpslRulesShape
  /**
   * strict (same as `perpAdhocTemplateCreate`): this one is **persisted** as a
   * strategy row, and silently dropping unknown keys means things users think
   * they submitted (misspelled field names, fields from other entries)
   * quietly vanish while they still get a 200. For why the attach / rebind one
   * isn't tightened, see `tpslRulesUpsert`.
   */
  .strict()
  .superRefine(checkRulesUpsert);
export type OptionAdhocTemplateCreate = TpslRulesUpsert;

/**
 * Response body of `POST /internal/jobs/adhoc-template-reap` (#471). Carries
 * only counts and ids — reaped row ids go into the scheduler's logs (in the
 * hosted edition a scheduled-task platform, in the open-source edition the api
 * process itself), so "which row was reaped" can be traced afterwards. Lives
 * on the open-source side rather than cloud/jobs.ts: reaping is an
 * open-source feature, and api's adhoc-template-reaper imports its type
 * (#897).
 */
export const adhocTemplateReapResult = z.object({
  /** One-off strategy rows soft-deleted this round */
  reaped: z.number().int().nonnegative(),
  /**
   * Row ids soft-deleted this round (capped at batches per round × batch
   * size; small)
   */
  ids: z.array(z.string()),
  /**
   * Hit the per-round batch cap without finishing: the rest is reaped next
   * round. True on the first run over existing data or on a day orphans
   * spike; persistently true means the batch count is set too low.
   */
  more: z.boolean(),
});
export type AdhocTemplateReapResult = z.infer<typeof adhocTemplateReapResult>;
