import {
  type OptionRulesLowerReason,
  type OptionTriggerPriceSource,
  optionRuleListVerdict,
  type PerpRuleSide,
  type PerpTpslRule,
  type TpslRulesUpsert,
} from '@hoko/schemas';
import { t } from '@/i18n';
import { PERP_RULES_LOWER_REASON_TEXT } from '@/lib/perp-orders';

/**
 * Option rule list → the **save / submit gate**: shapes the planner can't
 * place are blocked, with the reason as the message. The server stores the
 * rule list itself (`optionRules`, #1491 phase ②) and judges it with the
 * same verdict (`optionRuleListVerdict` in @hoko/schemas), so what passes
 * here is what the server accepts.
 *
 * Two consumers share this: the **strategy template form**
 * (`template-form-v3-sheet`, source is strategy-level) and **in-place custom
 * rules** (`option-custom-rules-form`, source per rule). The reason copy
 * lives only here — with one copy per side, adding a reason code would miss
 * one, and users would see a reason code instead of a sentence.
 */

/**
 * Copy for option verdict failures: single-side ones are shared with perps
 * (`PERP_RULES_LOWER_REASON_TEXT`), plus three more: "breakeven needs
 * a premium source", "mixed sources on one side" and `mixed_kinds`.
 *
 * Only options still produce `mixed_kinds` (mixing on the perp SL side has
 * been allowed since #993, and the reason code left the perp enum with it).
 * Only the SL side hits it, and the option form caller adds a per-side
 * prefix, so the copy carries no side — previously reusing the perp text
 * with a hard-coded "止损侧" (SL side) produced "止损：止损侧固定与移动规则混排…"
 * (SL: SL side mixes fixed and trailing rules…).
 */
export const OPTION_RULES_LOWER_REASON_TEXT: Record<OptionLowerReason, string> =
  {
    ...PERP_RULES_LOWER_REASON_TEXT,
    mixed_kinds: t('tpsl-fixed-trailing-rules-cannot-mixed-trailing'),
    breakeven_requires_premium: t('tpsl-break-even-requires-option-mark-price'),
    mixed_sources: t('tpsl-all-rules-same-side-must-use'),
  };

/**
 * One more than `OptionRulesLowerReason`: `mixed_sources`. In-place custom
 * rules have per-rule sources (Issue #267), so "two rules on one side each
 * using their own source" really can be entered and must be blocked here.
 */
export type OptionLowerReason = OptionRulesLowerReason | 'mixed_sources';

/** The custom form's submit: the rule list, or the side and reason it fails on */
export type OptionRulesSubmit =
  | { ok: true; rules: TpslRulesUpsert }
  | { ok: false; side: PerpRuleSide; reason: OptionLowerReason };

/**
 * **Per-side** verdict: each side judged with its own rules' source.
 * Breakeven rules go with the **SL side**: whether a stop exists and whether
 * it sits on the premium axis are both stop-side facts.
 *
 * Note "some position must remain after the first TP" isn't checked here —
 * it's in the schema's option-list check (422 on submit). Callers judge it
 * with `draftsBreakevenBlocker` (lib/option-custom-rules), i.e. the repo's
 * single breakeven definition `perpRulesBreakevenBlocker` (#974, #1480) —
 * not by counting TP rules (a single fixed rule closing less than 100% still
 * leaves a remainder).
 */
export function optionRulesGate(input: {
  rules: readonly PerpTpslRule[];
  /** Per-rule source: returns a rule's own trigger price source */
  sourceOf: (rule: PerpTpslRule) => OptionTriggerPriceSource;
}):
  | { ok: true }
  | { ok: false; side: PerpRuleSide; reason: OptionLowerReason } {
  const verdict = optionRuleListVerdict(input.rules, input.sourceOf);
  return verdict.ok
    ? { ok: true }
    : { ok: false, side: verdict.side, reason: verdict.reason };
}
