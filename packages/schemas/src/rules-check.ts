import type { z } from 'zod';
import {
  CALLBACK_PCT_MESSAGE,
  isValidCallbackPct,
  PERP_RULES_MAX_PER_SIDE,
  type PerpRuleSide,
  type PerpTpslRule,
} from './rules-schema';

// ---------- Derived (shared by frontend and backend; don't compute twice) ---

/**
 * Cumulative close ratio (%) on this side. The only invariant that really
 * needs guarding under the multi-rule model: ≤ 100
 */
export function perpRulesCover(
  rules: readonly PerpTpslRule[],
  side: PerpRuleSide,
): number {
  return rules.reduce(
    (sum, r) =>
      r.side === side && r.kind !== 'breakeven' ? sum + Number(r.ratio) : sum,
    0,
  );
}

/**
 * When breakeven holds (decision D3, internal plan "Perp Position Protection
 * Set Plan" §3.4): the TP side **totals < position size, or has ≥ 2 rules**
 * — i.e. some position remains to protect after the first TP fills.
 *
 * A stop is **not** required (#1645): with no user stop the breakeven
 * backstop (breakeven-backstop.ts) is the whole breakeven stop, dormant until
 * the first TP fills. "TP at +5% closing 50%, then protect the rest at
 * breakeven" is a complete strategy; requiring a stop forced users to invent
 * a far-away stop just to tick the box. The price of it — no stop at all
 * before TP1 — is a fact the forms warn about, not a shape to refuse.
 *
 * **The only definition across the repo** (Issue #974). There used to be
 * five copies with three bases: the rule list required ≥ 2 TP batches, the
 * single-leg format only required staged (even one 100% stage passed), the
 * protection set used this one, and web's order "自定义" (Custom) and the
 * template form each wrote yet another "≥ 2 rules" — the same "TP at 5%
 * closing 50% + SL + breakeven" could be checked on the positions page and
 * got a 400 in the strategy form. The old criterion "≥ 2 TP rules" rejected
 * the perfectly reasonable ask "raise the SL after a TP closing 50% fills";
 * the shape places it (one staged stage + breakeven), and
 * engine already executes "raise SL after the first TP stage fills". The
 * rule list, single-leg format, protection set and every web entry call it
 * through the wrappers below; don't write another copy in place.
 *
 * `qty` and `total` share a unit: coin quantity / position size for the
 * protection set, ratio / '100' for the rule list and single-leg format.
 * Decimal strings are converted to Number before comparing: this only
 * decides "less than", no money arithmetic; significant digits are well
 * within double precision.
 */
export type BreakevenBlocker = 'no_take_profit' | 'tp_closes_all';

export function breakevenBlocker(
  legs: readonly { side: PerpRuleSide; qty: string }[],
  total: string,
  opts: {
    /**
     * A TP of this position already filled (#1539 re-review B; the
     * protection set only, from api's `positionTpAlreadyFilled` — web gets
     * the same answer off the views' `breakevenTpFilled`, never a guess).
     * Breakeven has then already happened: the two TP rules guard a first
     * fill that is in the past, so nothing is left to refuse. Without
     * this, a position down to one TP covering the rest (the usual shape
     * after TP1) refused breakeven, the editor submitted it off, and the
     * server cancelled the armed backstop.
     */
    tpFilled?: boolean;
  } = {},
): BreakevenBlocker | null {
  if (opts.tpFilled) return null;
  const tps = legs.filter((l) => l.side === 'tp');
  // Without a TP there's no "first stage fills" trigger point; breakeven
  // would never move even if checked
  if (tps.length === 0) return 'no_take_profit';
  if (tps.length >= 2) return null;
  const tpTotal = tps.reduce((s, l) => s + Number(l.qty), 0);
  return tpTotal < Number(total) ? null : 'tp_closes_all';
}

/**
 * Breakeven criterion in rule-list shape (ratio basis, position = 100). Reads
 * only kind / side / ratio, so unfinished drafts from the form can be fed
 * directly (empty ratio counts as 0: the total is then necessarily < 100,
 * and missing ratios are caught by other validations).
 */
export function perpRulesBreakevenBlocker(
  rules: readonly {
    kind: PerpTpslRule['kind'];
    side: PerpRuleSide;
    ratio?: string;
  }[],
): BreakevenBlocker | null {
  return breakevenBlocker(
    rules.flatMap((r) =>
      r.kind === 'breakeven'
        ? []
        : [
            {
              side: r.side,
              qty: r.ratio === undefined || r.ratio === '' ? '0' : r.ratio,
            },
          ],
    ),
    '100',
  );
}

/**
 * Server rejection text (Chinese; web has its own zh/en strings, mapped by
 * BreakevenBlocker)
 */
export const BREAKEVEN_BLOCKER_MESSAGE: Record<BreakevenBlocker, string> = {
  no_take_profit: '保本止损依赖首次止盈成交，需先启用止盈',
  tp_closes_all: '止盈会一次平完，没有剩余仓位可保',
};

/**
 * When the breakeven **ladder** (#2232) is offered — on top of
 * `breakevenBlocker`, which it doesn't repeat (callers run that first):
 *
 * - `ladder_tp_not_fixed`: every TP is a fixed price. A trailing TP has no
 *   price until it triggers, so it can't be the line the next rung moves
 *   the stop to (Discussion #2231 point 5).
 * - `ladder_too_few_rungs`: the ladder must differ from plain breakeven —
 *   ≥ 3 TPs, or 2 that together leave part of the position (point 1). With
 *   2 TPs closing everything the second fill ends the position, so the only
 *   move is TP1 → breakeven, which `entry` already does.
 *
 * `filledRungs` (the protection set only): TPs of this position that
 * already filled in earlier groups (`state.ladderFilledRungs`). They are
 * rungs too, and once one has filled the shape question is settled — the
 * ladder is under way, so only "is a TP left to climb to" matters.
 *
 * `qty` / `total` share a unit as in `breakevenBlocker`.
 */
export type LadderBlocker = 'ladder_tp_not_fixed' | 'ladder_too_few_rungs';

export function ladderBlocker(
  legs: readonly { side: PerpRuleSide; qty: string; fixed: boolean }[],
  total: string,
  opts: { filledRungs?: number } = {},
): LadderBlocker | null {
  const rungs = legs.filter((l) => l.side === 'tp');
  if (rungs.some((l) => !l.fixed)) return 'ladder_tp_not_fixed';
  const filled = opts.filledRungs ?? 0;
  if (filled > 0) return rungs.length > 0 ? null : 'ladder_too_few_rungs';
  if (rungs.length >= 3) return null;
  if (rungs.length === 2) {
    const tpTotal = rungs.reduce((s, l) => s + Number(l.qty), 0);
    // "Leaves part of the position" needs a tolerance: this is a float sum
    // of two sizes, and 0.7 + 0.1 = 0.7999999999999999 read as a runner
    // left of a 0.8 position — the ladder was offered on a set whose second
    // TP closes everything. Same relative tolerance as the size checks in
    // api's `validateRequest` (1e-9 of the total), far below any size grid.
    const all = Number(total);
    const tol = Math.max(1e-12, Math.abs(all) * 1e-9);
    if (tpTotal < all - tol) return null;
  }
  return 'ladder_too_few_rungs';
}

/** `ladderBlocker` in rule-list shape (ratio basis, position = 100) */
export function perpRulesLadderBlocker(
  rules: readonly {
    kind: PerpTpslRule['kind'];
    side: PerpRuleSide;
    ratio?: string;
  }[],
): LadderBlocker | null {
  return ladderBlocker(
    rules.flatMap((r) =>
      r.kind === 'breakeven'
        ? []
        : [
            {
              side: r.side,
              qty: r.ratio === undefined || r.ratio === '' ? '0' : r.ratio,
              fixed: r.kind === 'fixed',
            },
          ],
    ),
    '100',
  );
}

/** Is the list's breakeven rule the ladder (#2232)? */
export function perpRulesLadder(
  rules: readonly { kind: string; mode?: string }[],
): boolean {
  return rules.some((r) => r.kind === 'breakeven' && r.mode === 'ladder');
}

/** Server rejection text (Chinese; web maps `LadderBlocker` to its own) */
export const LADDER_BLOCKER_MESSAGE: Record<LadderBlocker, string> = {
  ladder_tp_not_fixed: '按档位移动止损要求各档止盈都是固定价（不含移动止盈）',
  ladder_too_few_rungs:
    '按档位移动止损需要至少 3 档止盈，或 2 档且止盈合计不到 100%',
};

/**
 * Server-side validation of the rule list (same basis as the form, and the
 * same copy — the form blocks first, and direct API calls don't get through
 * either).
 *
 * Structural required fields/value ranges are guarded by the zod objects
 * themselves; this guards cross-rule invariants: SL size upper bound, ratio
 * retracement range, same-side cumulative close ≤ 100, breakeven
 * preconditions, count limits, and rejecting fields irrelevant to the
 * execution mode (same as W-L1).
 */
export function checkPerpRules(
  rules: readonly PerpTpslRule[],
  ctx: z.core.$RefinementCtx,
  path: PropertyKey[] = ['rules'],
): void {
  const issue = (message: string, sub: PropertyKey[] = []) =>
    ctx.addIssue({ code: 'custom', path: [...path, ...sub], message });
  const sideLabel = (side: PerpRuleSide) => (side === 'tp' ? '止盈' : '止损');

  rules.forEach((r, i) => {
    if (r.kind === 'fixed') {
      // Price-based triggers belong only to option in-place customization (see
      // perpRuleBasis): perp rule lists are stored as templates
      if (r.basis === 'price')
        issue('永续规则清单不支持按价格触发，请改用涨跌幅', [i, 'basis']);
      // An SL distance ≥100% gives a trigger price ≤0 that can never trigger
      // (pnl basis is an amount and price is a price level, not subject to
      // this)
      if (
        r.side === 'sl' &&
        r.basis !== 'pnl' &&
        r.basis !== 'price' &&
        Number(r.value) >= 100
      )
        issue('止损幅度需小于 100%（触发价会 ≤ 0）', [i, 'value']);
      if (r.offsetPct !== undefined && r.exec !== 'limit')
        issue('限价偏移只在限价执行下生效', [i, 'offsetPct']);
    } else if (r.kind === 'trailing') {
      // The SL side takes no activation condition (see perpTrailingRule.act);
      // without it the TP side wouldn't know when to start tracking
      if (r.side === 'tp' && r.act === undefined)
        issue('移动止盈需填写激活条件', [i, 'act']);
      const cb = Number(r.cb);
      if (r.cbMode === 'ratio' && !isValidCallbackPct(cb))
        issue(CALLBACK_PCT_MESSAGE, [i, 'cb']);
    }
  });

  for (const side of ['tp', 'sl'] as const) {
    const n = rules.filter((r) => r.side === side).length;
    if (n > PERP_RULES_MAX_PER_SIDE)
      issue(`${sideLabel(side)}规则最多 ${PERP_RULES_MAX_PER_SIDE} 条`);
    /**
     * **No bounds** on the same-side total (perps).
     *
     * Totals < 100 pass on both sides (Discussion #255, 2026-09-19): an
     * under-full TP side means "that part has no TP, still protected by the
     * SL"; an under-full SL side means "that part has no SL line, only bound
     * by TP rules" — the latter is a fact to **inform** about (the form's
     * group header, the ⓘ details and the attach dialog each carry a
     * warning), not a shape to forbid. The SL side used to require exactly
     * 100, so users had to build two strategies or give up breakeven.
     *
     * Totals > 100 pass too (Issue #695, Discussion #693): the semantics are
     * **first come, first served** — whichever triggers first closes its own
     * ratio, capped at the group's remainder, until fully closed (engine
     * executor capToGroupRemaining). A user writing "fixed 90% + trailing tail
     * 100%" means "close 90% first, exit the rest by trailing"; if trailing
     * triggers first it's "first to arrive closes all". The form still warns
     * when the total exceeds 100% (most likely a typo) but doesn't block.
     * Options do the same (Issue #729; the single-leg zod and the option
     * verdict were relaxed together).
     */
  }

  const breakevens = rules.filter((r) => r.kind === 'breakeven');
  if (breakevens.length > 1) issue('保本规则一份策略最多一条');
  if (breakevens.length > 0) {
    const blocker = perpRulesBreakevenBlocker(rules);
    if (blocker) issue(BREAKEVEN_BLOCKER_MESSAGE[blocker]);
    else if (perpRulesLadder(rules)) {
      const ladder = perpRulesLadderBlocker(rules);
      if (ladder) issue(LADDER_BLOCKER_MESSAGE[ladder]);
    }
  }
}

/**
 * Execution order = trigger distance from near to far. Lists sort by it, so
 * the order users read is the order things happen as the market actually
 * moves; breakeven always sinks to the bottom (it's not a price level but a
 * follow-up action). Rules without a value (empty strings in the form) sort
 * first as 0, so NaN doesn't scramble the sort.
 */
export function perpRuleDistance(r: PerpTpslRule): number {
  if (r.kind === 'breakeven') return Number.POSITIVE_INFINITY;
  // SL-side trailing has no activation size (tracks from entry), and
  // same-side mixing with fixed is not allowed either, so position doesn't
  // matter
  const n = Number(r.kind === 'trailing' ? (r.act ?? '') : r.value);
  if (!Number.isFinite(n) || n <= 0) return r.kind === 'trailing' ? 1e8 : 0;
  return n;
}
export function sortPerpRulesByDistance<T extends PerpTpslRule>(
  rules: readonly T[],
): T[] {
  return rules
    .slice()
    .sort((a, b) => perpRuleDistance(a) - perpRuleDistance(b));
}
