import {
  breakevenBackstopKeptBy,
  breakevenBackstopNeeded,
} from '@hoko/schemas';
// Relative path rather than `@/i18n`: lib/tpsl-templates and the chart
// overlays import this, and both are loaded by repo-root tests/
import { t } from '../i18n';

/**
 * Web side of the breakeven backstop (#1488; what the leg is and when it
 * exists: `@hoko/schemas` breakeven-backstop.ts).
 *
 * Two jobs, both kept here so every surface says the same thing:
 * - **live legs**: once `isBreakevenBackstop` (schemas) has told one from a
 *   user stop, describe its state — dormant (no line until the first TP fills) or armed
 *   (a 100% stop at the breakeven price);
 * - **drafts / templates**: whether the rules being edited will get one, which
 *   is only ever answered by the schemas predicate `breakevenBackstopNeeded`
 *   (the same one the planners and the protection-set writer use), never
 *   re-derived from "stop < 100" here.
 */

/**
 * The backstop's line, or `undefined` while dormant. Views only carry a price
 * once the ratchet wrote the floor (dormant rows come without `trigger` /
 * `triggerPrice`), so "has a positive price" = armed.
 */
export function backstopArmedPrice(
  price: string | undefined,
): string | undefined {
  return price !== undefined && Number(price) > 0 ? price : undefined;
}

/**
 * The armed line among these backstop views (the view's `trigger.price` is
 * the line in effect; dormant rows have none), `undefined` while all are
 * dormant
 */
export function armedLineOf(
  views: readonly { trigger?: { price?: string | undefined } | undefined }[],
): string | undefined {
  for (const v of views) {
    const at = backstopArmedPrice(v.trigger?.price);
    if (at) return at;
  }
  return undefined;
}

/**
 * Will the rules being edited get a backstop. Inputs are the facts each form
 * already has; the decision is the shared one.
 */
export function backstopPlanned(p: {
  breakeven: boolean;
  hasTakeProfit: boolean;
  /** Sum of the stop-loss ratios, % of the position / order */
  stopCoverPct: number;
}): boolean {
  return breakevenBackstopNeeded({
    breakevenAfterTp: p.breakeven,
    hasTakeProfit: p.hasTakeProfit,
    stopCoverPct: p.stopCoverPct,
  });
}

/**
 * The same, for the rule-list shape (perp templates and the strategy form):
 * breakeven is a rule of its own there and doesn't close anything
 */
export function ruleListBackstopPlanned(
  rules: readonly {
    side: 'tp' | 'sl';
    kind: string;
    /** Absent on the breakeven rule, which closes nothing */
    ratio?: string;
  }[],
): boolean {
  const closing = rules.filter((r) => r.kind !== 'breakeven');
  return backstopPlanned({
    breakeven: rules.some((r) => r.kind === 'breakeven'),
    hasTakeProfit: closing.some((r) => r.side === 'tp'),
    stopCoverPct: closing
      .filter((r) => r.side === 'sl')
      .reduce((n, r) => {
        const v = Number(r.ratio);
        return n + (Number.isFinite(v) ? v : 0);
      }, 0),
  });
}

/**
 * The #255 warning ("the stop covers only X%"). With a backstop coming the
 * uncovered part is naked only until the first TP fills, so the sentence says
 * that instead of "bound only by the TP rules" — which would no longer be
 * true and would push users to add a stop they don't need. No stop at all
 * with a backstop coming (`cover` 0, #1645) has its own sentence: "the
 * remaining 100%" reads as if some stop existed.
 */
export function stopUncoveredText(p: {
  cover: number;
  left: number;
  backstop: boolean;
}): string {
  if (p.backstop && !(p.cover > 0)) {
    return t('tpsl-breakeven-no-stop-until-first-tp');
  }
  return p.backstop
    ? t('tpsl-stop-loss-uncovered-until-first-tp', { left: p.left })
    : t('tpsl-stop-loss-covers-only-cover-remaining', {
        cover: p.cover,
        left: p.left,
      });
}

/**
 * One-line state of a live backstop: "首档止盈后生效" (Active after the first
 * take-profit) while dormant, else its price (formatted by the caller, whose
 * tick / premium rules differ per surface)
 */
export function backstopStateText(armedPriceText: string | undefined): string {
  return armedPriceText ?? t('tpsl-breakeven-backstop-dormant');
}

/**
 * What a protection-set submit will do to the position's breakeven backstop
 * (#1539 re-review condition 1, #1580): the change preview must say it —
 * quietly dropping it was the root of A / B / C, and quietly creating one is
 * a write the preview didn't show either.
 *
 * The decision is the server's reconcile, asked through the shared schemas
 * rules on the facts the editor has:
 * - the set will build one (`breakevenBackstopNeeded` on the breakeven the
 *   set carries; a TP that already filled counts as "has a TP", #1579) →
 *   the live one moves into the new group, line and all, or with none live
 *   a new one is placed;
 * - otherwise `breakevenBackstopKeptBy` — stops without breakeven / covering
 *   the whole position / the only stop removed cancel it, else it stays.
 *
 * `undefined` = nothing happens to a backstop.
 */
export function backstopFate(p: {
  /**
   * The position's live backstops the server didn't mark `backstopRetired`
   * (perp `liveBackstopsOf`; a retired one is engine's to reap)
   */
  backstops: readonly unknown[];
  /** The armed line (`armedLineOf`), absent while dormant */
  armedAt: string | undefined;
  /** Breakeven as the set carries it (`breakevenCarried`) */
  breakeven: boolean;
  hasTakeProfit: boolean;
  /** A TP of the position already filled (the views' `breakevenTpFilled`) */
  tpFilled: boolean;
  /** Each user stop's size, % of the position */
  stopPcts: readonly number[];
  /** This submit removes an existing user stop */
  stopRemoved: boolean;
  /**
   * The submit names legs (so the server reads its `breakeven`, #1596):
   * with no stop left, breakeven off then cancels the backstop (#1645)
   */
  writesLegs: boolean;
}):
  | { action: 'kept'; armedAt?: string }
  | { action: 'canceled' }
  | {
      action: 'placed';
      /** Armed on placing: a TP already filled (#1574 carries the line) */
      armsNow: boolean;
    }
  | undefined {
  const needed = backstopPlanned({
    breakeven: p.breakeven,
    hasTakeProfit: p.hasTakeProfit || p.tpFilled,
    stopCoverPct: p.stopPcts.reduce((n, x) => n + x, 0),
  });
  if (!p.backstops.length) {
    return needed ? { action: 'placed', armsNow: p.tpFilled } : undefined;
  }
  const kept =
    needed ||
    breakevenBackstopKeptBy({
      stops: p.stopPcts.map((x) => ({
        breakevenAfterTp: p.breakeven,
        ratioPct: String(x),
      })),
      stopRemoved: p.stopRemoved,
      breakevenOff: p.writesLegs && !p.breakeven,
      // `breakevenBackstopRetired` after the submit (#1539 third review L3).
      // Only backstops with a job are passed in, so the one way this submit
      // retires one is taking away the TPs a dormant backstop waits for:
      // not armed, no TP filled, no TP left. Read as "never retired", the
      // preview said "kept" while the server (or engine's reaper right
      // after) cancelled it
      retired: () => !p.armedAt && !p.tpFilled && !p.hasTakeProfit,
    });
  return kept
    ? { action: 'kept', ...(p.armedAt ? { armedAt: p.armedAt } : {}) }
    : { action: 'canceled' };
}
