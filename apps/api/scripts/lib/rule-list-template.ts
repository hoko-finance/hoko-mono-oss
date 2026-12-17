import {
  deriveTemplateFlags,
  type OptionTpslRule,
  PERP_SINGLE_LEG_TRIGGER_SOURCE,
  type PerpTpslRule,
  type TpslRule,
} from '@hoko/schemas';
// The single-leg notation / view these checks are written in: test and
// script kit, not runtime (#1619)
import {
  type RaisableLeg,
  raiseLegsToRules,
} from '../../../../packages/schemas/src/planners/legs-testkit';

/**
 * Template columns for scripts that seed `tpsl_templates` rows directly.
 *
 * Since #1491 phase ④ the rule list is the only stored strategy format: a row
 * with single legs and no rule list is refused at placement
 * (`template_invalid` / `template_rules_unsupported`). Scripts still describe
 * their scenario in the compact single-leg shape; these helpers raise it with
 * the live `raiseLegsToRules` into exactly what the write routes store, so
 * the scenario is unchanged. A shape the rule list can't express throws here
 * rather than seeding something else.
 */
interface Legs {
  takeProfit?: TpslRule | undefined;
  stopLoss?: TpslRule | undefined;
  breakevenAfterTp?: boolean | undefined;
}

function raise(legs: Legs) {
  const raised = raiseLegsToRules({
    takeProfit: legs.takeProfit as RaisableLeg | undefined,
    stopLoss: legs.stopLoss as RaisableLeg | undefined,
    breakevenAfterTp: legs.breakevenAfterTp ?? false,
  });
  if (!raised.ok)
    throw new Error(`legs not expressible as a rule list: ${raised.reason}`);
  return raised.rules;
}

/**
 * Perp: `rules` + `triggerPriceType`. Single-leg perp legs always triggered
 * on mark (`PERP_SINGLE_LEG_TRIGGER_SOURCE`), so the list carries mark to
 * keep the scenario's trigger prices identical.
 */
export function perpRuleListColumns(legs: Legs): {
  rules: PerpTpslRule[];
  triggerPriceType: typeof PERP_SINGLE_LEG_TRIGGER_SOURCE;
  breakevenAfterTp: false;
  trailingStop: boolean;
  laddered: boolean;
} {
  const rules = raise(legs);
  return {
    rules,
    triggerPriceType: PERP_SINGLE_LEG_TRIGGER_SOURCE,
    breakevenAfterTp: false,
    ...deriveTemplateFlags({ rules }),
  };
}

/**
 * Option: the option rule list in the `rules` column (a source per rule,
 * `trigger_price_type` stays NULL), raised per side so each side keeps its
 * own source; breakeven travels with the stop side.
 */
export function optionRuleListColumns(legs: Legs): {
  rules: OptionTpslRule[];
  breakevenAfterTp: false;
  trailingStop: boolean;
  laddered: boolean;
} {
  const rules: OptionTpslRule[] = [];
  for (const side of ['takeProfit', 'stopLoss'] as const) {
    const leg = legs[side];
    if (!leg) continue;
    const source = leg.triggerPriceSource ?? 'premium';
    for (const r of raise({
      [side]: leg,
      breakevenAfterTp: side === 'stopLoss' && legs.breakevenAfterTp,
    }))
      rules.push(r.kind === 'breakeven' ? r : { ...r, source });
  }
  return {
    rules,
    breakevenAfterTp: false,
    ...deriveTemplateFlags({ optionRules: rules }),
  };
}
