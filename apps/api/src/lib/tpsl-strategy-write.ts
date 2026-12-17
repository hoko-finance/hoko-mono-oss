import {
  deriveTemplateFlags,
  normalizeRuleOffsets,
  type OptionTpslRule,
  optionStrategyOfRules,
  type PerpTpslRule,
  type PerpTriggerPriceType,
  type StoredOptionStrategy,
  TPSL_LEGACY_FORMAT_RETIRED,
  type TpslRule,
  type TpslRulesUpsert,
  type TpslTemplateUpsert,
} from '@hoko/schemas';
import { HTTPException } from 'hono/http-exception';

/**
 * The strategy columns of a `tpsl_templates` row. One shape for the three
 * template writers (POST, PUT, the propagate-with-edit CAS update) so the
 * format decision is made once.
 */
export interface TemplateStrategyColumns {
  takeProfit: TpslRule | null;
  stopLoss: TpslRule | null;
  breakevenAfterTp: boolean;
  /** Perp rule list, or the option rule list (scope tells which) */
  rules: PerpTpslRule[] | OptionTpslRule[] | null;
  triggerPriceType: PerpTriggerPriceType | null;
  /** Per-side types of the fixed perp rules (#1627); NULL = triggerPriceType */
  tpTriggerPriceType: PerpTriggerPriceType | null;
  slTriggerPriceType: PerpTriggerPriceType | null;
  trailingStop: boolean;
  laddered: boolean;
}

/**
 * A body without a rule list reached a writer. Every write route validates
 * with `tpslTemplateUpsert` / `tpslRulesUpsert`, which already reject the
 * retired single-leg format with this code, so this is the backstop for a
 * caller that skipped the schema: still the same 4xx and code, and nothing
 * stored — never a conversion (#1491 phase ④).
 */
function retired(): never {
  throw new HTTPException(400, {
    res: Response.json({ error: TPSL_LEGACY_FORMAT_RETIRED }, { status: 400 }),
  });
}

/**
 * Template body → stored columns: the **rule list** is the only write format
 * for both products (#1491). Option rule lists land in the `rules` column
 * (per-rule sources inside; `trigger_price_type` stays NULL — its CHECK only
 * admits perp types and options don't need it); the single-leg columns are
 * always written NULL.
 */
export function templateStrategyColumns(
  input: TpslTemplateUpsert,
): TemplateStrategyColumns {
  if (input.scope === 'option') {
    if (!input.optionRules) retired();
    const optionRules = optionStrategyOfRules(input.optionRules).optionRules;
    return {
      takeProfit: null,
      stopLoss: null,
      breakevenAfterTp: false,
      rules: optionRules ?? null,
      triggerPriceType: null,
      tpTriggerPriceType: null,
      slTriggerPriceType: null,
      ...deriveTemplateFlags({ optionRules }),
    };
  }
  if (!input.rules || !input.triggerPriceType) retired();
  const rules = normalizeRuleOffsets(input.rules);
  return {
    takeProfit: null,
    stopLoss: null,
    breakevenAfterTp: false,
    rules,
    triggerPriceType: input.triggerPriceType,
    // Always written (NULL when absent): an edit that drops the per-side
    // types must clear them, not leave the old ones behind (#1627)
    tpTriggerPriceType: input.tpTriggerPriceType ?? null,
    slTriggerPriceType: input.slTriggerPriceType ?? null,
    ...deriveTemplateFlags({ rules }),
  };
}

/**
 * Custom rules (attach / rebind `custom`, option adhoc rows) → the stored
 * option strategy, same rule as templates.
 */
export function customStrategyOf(input: TpslRulesUpsert): StoredOptionStrategy {
  if (!input.optionRules) retired();
  return optionStrategyOfRules(input.optionRules);
}
