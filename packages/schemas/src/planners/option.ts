import type { ConditionalSpec } from '../conditional-order';

// The option single-leg planner (`planDeferredLegSpecs`) was deleted in
// #1491 phase ④: `planRulesToSpecs` (planners/rules.ts) plans every stored
// option strategy, through `planStoredOptionStrategy`. The two shared types
// below stay here, where the rest of the code imports them from.

/**
 * Cross-contract trigger sources (reference price keys): the four
 * template-level sources **not on the premium axis**. `premium` /
 * `premium_last` are deliberately excluded — their anchor is anchorPremium,
 * and the places that fetch reference prices exclude them via
 * `isPremiumAxisSource` (types block it too).
 */
export type OptionRefSource = 'underlying' | 'spot' | 'perp' | 'perp_mark';

/** What planning a stored option strategy yields (`planStoredOptionStrategy`) */
export interface DeferredPlanOutcome {
  specs: ConditionalSpec[];
  skipped: { leg: 'takeProfit' | 'stopLoss'; reason: string }[];
}
