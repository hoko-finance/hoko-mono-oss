/**
 * Default perp TP/SL trigger price sources — **the only place they are
 * written** (#1480). They used to be bare `'last'` / `'mark'` literals in
 * seven-odd places across schemas, api and web; two dialogs disagreed on
 * the source of a brand-new rule (the position editor gave a fixed rule
 * mark, the order panel's "自定义" (Custom) dialog gave it last), and nobody
 * could tell which literal was a deliberate choice and which a copy.
 * `tests/tpsl-trigger-defaults.test.ts` keeps the literals from reappearing
 * elsewhere.
 *
 * There is one constant per **format / leg kind** rather than one global
 * default, because the formats really do differ, and each answer is already
 * baked into stored data:
 *
 * - these are fallbacks for rows / requests that carry no source; changing
 *   one silently moves every such stored leg onto another price track, so a
 *   change here is a behavior change for existing strategies, not a refactor;
 * - a value a user picked (a rule's `src`, a strategy's `triggerPriceType`,
 *   an exchange leg's `source`) always wins over these.
 *
 * Plain literals with `as const` (not annotated with `PerpTriggerPriceType`):
 * that type lives in `rules-schema.ts`, which imports from here; the
 * literals are assignable to it at every use site.
 */

/**
 * Single-leg format (`takeProfit` / `stopLoss` legs, every perp strategy
 * saved before the rule list, and the planners that execute it): always
 * **mark price**. That format has no trigger-type field at all, so this is
 * not a default but the format's fixed meaning.
 *
 * Why mark rather than last: mark price is what the exchange liquidates on,
 * and a single large taker order can't move it instantly. Triggering stops on
 * last trade price, a wick wipes out a batch of positions that shouldn't have
 * triggered — exactly the kind of loss perp users complain about most.
 */
export const PERP_SINGLE_LEG_TRIGGER_SOURCE = 'mark' as const;

/**
 * Rule-list format (`rules` + strategy-level `triggerPriceType`) when the
 * type is absent: **last price**.
 *
 * `tpslTemplateUpsert` requires `triggerPriceType` on a stored rule list, so
 * this only covers callers shaping rules that don't carry one (unsaved
 * drafts, rows written before the field was required) and the preselected
 * value of a new strategy in the form. It stays `last` because that is what
 * a rule list without the field has always executed on (the planner,
 * api's resolver and the conditional-order price gate all read it as last);
 * switching it to mark would move those legs onto another track unannounced.
 */
export const PERP_RULES_DEFAULT_TRIGGER_SOURCE = 'last' as const;

/**
 * A **newly added** perp rule card (position / order protection editor,
 * order-attached TP/SL dialog, order panel "自定义" (Custom) dialog,
 * chart-dragged legs), by **side × kind**, before the user picks anything
 * (#1628, Discussion #1625): trigger source and execution.
 *
 * - fixed TP → **last + limit**. Mark is smoothed: a wick on last can touch
 *   the target (the candle shows it got there) while mark never does, and
 *   the TP silently doesn't fire — the hardest miss for users to understand.
 *   A TP touched by a wick is the favorable side, so there's no "stopped out
 *   by a wick" downside. Limit with an empty max slippage = place at the
 *   trigger price: it fills there or better, or rests (GTC) if the market
 *   runs past — the stop is still in place, so a missed TP is acceptable.
 * - fixed SL → **mark + market**: a stop on last is the one a wick takes
 *   out (same reason as the single-leg format above); market so it closes.
 * - trailing (either side) → last + market, unchanged: a trailing leg
 *   follows the extreme of the price the user watches move on the chart (the
 *   last-trade candles), and its callback is read against that same series.
 *
 * **Only new rules read this.** Stored strategies and placed legs carry
 * their own source / execution and are never re-defaulted; the fallbacks
 * above (`PERP_SINGLE_LEG_TRIGGER_SOURCE`, `PERP_RULES_DEFAULT_TRIGGER_SOURCE`)
 * are what rows without a source plan on, and stay as they are.
 */
export const PERP_NEW_RULE_DEFAULTS = {
  tp: {
    fixed: { src: 'last', exec: 'limit' },
    trailing: { src: 'last', exec: 'market' },
  },
  sl: {
    fixed: { src: 'mark', exec: 'market' },
    trailing: { src: 'last', exec: 'market' },
  },
} as const;

/**
 * A **newly added** option rule card's execution, by side × kind (#1631,
 * Discussion #1625), in the three option entry points (order panel "自定义"
 * (Custom), the position protection-set editor, option strategies). The
 * trigger source is not here: it stays `premium` (the option mark price),
 * **not** `premium_last` — option trades are sparse, so a last-trade track
 * can sit stale or jump on one odd print (audit H9; see `premium_last` in
 * tpsl-template.ts).
 *
 * - fixed TP → **limit with a 2% max slippage**: every option leg is a Hoko
 *   platform leg (no exchange-side option conditional orders); a limit at
 *   the trigger price rests GTC and can miss on a wide book, and a market
 *   order sweeps it — 2% toward the easier fill is the middle;
 * - fixed SL → **market**: a limit stop in a fast drop can rest unfilled,
 *   which is a stop that doesn't stop (staged stops already refuse limit;
 *   a single stop didn't);
 * - trailing → market (a trailing leg can only fill at market once it fires).
 *
 * Before this the three entry points disagreed (Custom started on limit with
 * no slippage, the editor and strategies on market). Only new rules read
 * this; stored strategies and placed legs keep what they have.
 */
export const OPTION_NEW_RULE_DEFAULTS = {
  tp: {
    fixed: { exec: 'limit', offsetPct: '2' },
    trailing: { exec: 'market', offsetPct: '' },
  },
  sl: {
    fixed: { exec: 'market', offsetPct: '' },
    trailing: { exec: 'market', offsetPct: '' },
  },
} as const;

/**
 * Max slippage prefilled when the user switches an option rule to limit
 * with the cell empty (#1631): most of all a stop switched to limit, which
 * at 0% (= at the trigger price) is the likeliest to rest unfilled.
 */
export const OPTION_LIMIT_OFFSET_PREFILL = '2';
