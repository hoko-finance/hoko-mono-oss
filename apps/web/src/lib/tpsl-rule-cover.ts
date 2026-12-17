/**
 * The "累计平仓比例" (cumulative close percentage) checks for the rule-list form
 * (pure functions, no i18n / form types, imported directly by root tests/).
 * Same basis as the server's checkPerpRules / rule-list verdict:
 *
 * · Either side totals > 100%  → not blocked; both product types execute
 *   first-come-first-served (whichever triggers first closes its own share
 *   until nothing is left; perps Issue #695, options #729); the form's group
 *   header explains the execution.

 * · Either side totals < 100%  → not blocked, only a hint: TP side "剩余 X% 不设
 *   止盈（仍受止损保护）" (remaining X% has no TP, still SL-protected); SL side
 *   "剩余 X% 没有止损线（只受止盈规则约束）" (remaining X% has no stop line, only
 *   bound by TP rules) — the latter is a risk disclosure in warning color
 *   (Discussion #255, 2026-09-19; previously SL side ≠ 100 was blocked). Same
 *   for perps and options (the option verdict was relaxed in step).
 *
 * Breakeven rules don't close, so they don't count. Unfilled percentages count
 * as 0 (the form's "required" check is a separate gate).
 */

export interface CoverRule {
  side: 'tp' | 'sl';
  kind: 'fixed' | 'trailing' | 'breakeven';
  ratio: string;
}

const EPS = 1e-9;
const num = (s: string): number => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Cumulative close percentage (%) on this side; breakeven doesn't count */
export function sideCover(
  rules: readonly CoverRule[],
  side: 'tp' | 'sl',
): number {
  return round2(
    rules.reduce(
      (a, r) =>
        a + (r.side === side && r.kind !== 'breakeven' ? num(r.ratio) : 0),
      0,
    ),
  );
}

/**
 * Unprotected remainder (%) on this side: 100 − total when 0 < total < 100,
 * otherwise 0.
 */
export function sideUncovered(
  rules: readonly CoverRule[],
  side: 'tp' | 'sl',
): number {
  const cover = sideCover(rules, side);
  if (!(cover > 0) || cover >= 100 - EPS) return 0;
  return round2(100 - cover);
}
