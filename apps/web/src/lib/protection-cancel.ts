import { canCancelAttachedPositionTpsl } from '@hoko/schemas';
import { t } from '@/i18n';
import { fmtLegShare, type ProtectionLegRef } from '@/lib/chart-overlays';
import {
  attachedPartnerOf,
  breakevenCarried,
  type ExistingLeg,
  type QtyGrid,
} from '@/lib/perp-protection-set';
import {
  type PositionCtx,
  type PositionRuleDraft,
  ruleQty,
} from '@/lib/position-tpsl-rules';

/**
 * The × on a chart TP/SL line (#1045, epic #1041): cancel **one** attached
 * leg. No new cancel path — it builds the same request as "delete on the card,
 * then submit" in the protection set editor (#954, perp-protection-set-pane):
 * seed the full current set, put this one in `removed`, leave the rest as is,
 * submit via `protectionRequest` + `useSetPerpProtection`, and the server
 * dispatches the cancel by carrier.
 *
 * The editor's three rules for deleting one apply here too:
 * - Bitget attached TP and SL are one order: cancelling one makes the exchange
 *   cancel the other too, so both go into the cancel list and the confirm
 *   dialog says so (#970);
 * - Exchange-attached legs on exchanges that can't cancel them individually
 *   (`canCancelAttachedPositionTpsl`) can't be canceled: the editor locks
 *   delete there;
 * - Breakeven is switched off too when its condition no longer holds after
 *   the cancel (the editor auto-unchecks it), and when the cancel takes the
 *   last stop away (see planLegCancel).
 */

export type LegCancelPlan =
  | {
      kind: 'ok';
      /**
       * Draft ids going into `removed` (this one, plus the other one for Bitget
       * attached)
       */
      removed: string[];
      /** Submitted target drafts: current set minus removed */
      drafts: PositionRuleDraft[];
      breakeven: boolean;
      /** Also canceled the other leg of the same attached order (Bitget) */
      pair: boolean;
      /**
       * This cancel removes the stop-loss and none is left afterwards: the
       * confirm dialog says "撤销后此仓位无止损" (no stop-loss after cancel)
       */
      leavesNoStopLoss: boolean;
      /**
       * Breakeven was on, and is switched off because its condition no longer
       * holds after the cancel
       */
      breakevenDropped: boolean;
    }
  /** Not found in the protection set (already gone / read source lagging) */
  | { kind: 'not_found' }
  /** This exchange's exchange-attached legs can't be canceled individually */
  | { kind: 'blocked' };

/**
 * The attached leg (draft id) in the protection set matching the line on the
 * chart
 */
export function existingIdOf(
  existing: Readonly<Record<string, ExistingLeg>>,
  leg: ProtectionLegRef,
): string | undefined {
  return Object.entries(existing).find(([, e]) => {
    if (e.side !== leg.side) return false;
    const o = e.origin;
    return o.carrier === 'exchange'
      ? leg.carrier === 'exchange' && o.orderId === leg.id
      : o.carrier === 'plan'
        ? leg.carrier === 'plan' && o.planOrderId === leg.id
        : leg.carrier === 'platform' && o.conditionalId === leg.id;
  })?.[0];
}

/**
 * Whether this line can be canceled on the chart (the part decidable without
 * reading protection set details: exchange-attached legs get no × on
 * exchanges that can't cancel them individually)
 */
export function legCancellable(
  leg: ProtectionLegRef,
  exchange: string,
): boolean {
  return leg.carrier !== 'exchange' || canCancelAttachedPositionTpsl(exchange);
}

export function planLegCancel(args: {
  seed: {
    drafts: readonly PositionRuleDraft[];
    existing: Readonly<Record<string, ExistingLeg>>;
  };
  leg: ProtectionLegRef;
  exchange: string;
  /** Breakeven is currently on */
  breakevenOn: boolean;
  /** `tpFilledOf` (#1539) */
  tpFilled: boolean;
  ctx: PositionCtx;
  grid: QtyGrid;
}): LegCancelPlan {
  if (!legCancellable(args.leg, args.exchange)) return { kind: 'blocked' };
  const id = existingIdOf(args.seed.existing, args.leg);
  if (id === undefined) return { kind: 'not_found' };
  const partner = attachedPartnerOf(args.seed.existing, id, args.exchange);
  const removed = partner ? [id, partner] : [id];
  const drafts = args.seed.drafts.filter((d) => !removed.includes(d.id));
  // As the set carries it (#1539: a breakeven that only lives on in the
  // backstop isn't carried, and can't be "dropped" by this cancel)
  const was = breakevenCarried(
    args.breakevenOn,
    args.seed.drafts,
    args.ctx,
    args.grid,
    args.tpFilled,
  );
  // Only when this cancel really removes a stop-loss: cancelling a TP on a
  // position that never had a stop-loss isn't "撤销后无止损" (no stop-loss
  // after cancel)
  const leavesNoStopLoss =
    args.seed.drafts.some((d) => removed.includes(d.id) && d.side === 'sl') &&
    !drafts.some((d) => d.side === 'sl');
  // Cancelling the last stop takes breakeven with it, as the order tab's
  // per-leg cancel does (#1548). Breakeven with no stop at all (#1645) is
  // the editor's call, where the switch and its warning are in view — kept
  // here, the stop the user just cancelled would come back after TP1 as
  // the backstop's breakeven stop
  const breakeven =
    !leavesNoStopLoss &&
    breakevenCarried(
      args.breakevenOn,
      drafts,
      args.ctx,
      args.grid,
      args.tpFilled,
    );
  return {
    kind: 'ok',
    removed,
    drafts,
    breakeven,
    pair: partner !== undefined,
    leavesNoStopLoss,
    breakevenDropped: was && !breakeven,
  };
}

/**
 * After an accepted × cancel (#1429, epic #1435): what the success toast adds
 * about the side(s) just touched — "现有 20% 未设止盈" (20% of the position
 * has no TP) when the remaining legs on that side no longer cover the whole
 * position, "此仓位已无止损" (no SL left) when the side is empty. Without it
 * canceling one tier of a staged TP silently drops coverage below 100%.
 *
 * One sentence per side the cancel removed a leg from, TP first: a Bitget
 * attached pair (both legs go together) reports each side on its own.
 *
 * Size basis is the seeded drafts' (`seedProtection`): exchange legs without
 * a size were seeded as the whole position, platform legs via
 * `platformLegQty`, plan legs with their own quantity — the same basis as the
 * `· 50%` share on the chart labels (#1428). The seed is complete by the time
 * a plan exists (planLegCancel only runs once `missing` is empty), but any
 * remaining leg whose size still doesn't read as a positive number, or an
 * unreadable position size, means **no share sentence for that side** — never
 * a guess. "Side is empty" needs no sizes and is always said.
 */
export function cancelCoverageNotes(args: {
  /** The seeded drafts before the cancel */
  before: readonly PositionRuleDraft[];
  /** The accepted plan's removed ids and remaining drafts */
  plan: Pick<Extract<LegCancelPlan, { kind: 'ok' }>, 'removed' | 'drafts'>;
  ctx: PositionCtx;
}): string[] {
  const { before, plan, ctx } = args;
  const touched = new Set(
    before.filter((d) => plan.removed.includes(d.id)).map((d) => d.side),
  );
  const notes: string[] = [];
  for (const side of ['tp', 'sl'] as const) {
    if (!touched.has(side)) continue;
    const rest = plan.drafts.filter((d) => d.side === side);
    if (rest.length === 0) {
      notes.push(
        t(
          side === 'tp'
            ? 'perp-chart-tpsl-left-no-tp'
            : 'perp-chart-tpsl-left-no-sl',
        ),
      );
      continue;
    }
    const share = uncoveredShare(rest, ctx);
    if (share === undefined) continue;
    notes.push(
      t(
        side === 'tp'
          ? 'perp-chart-tpsl-left-unprotected-tp'
          : 'perp-chart-tpsl-left-unprotected-sl',
        { pct: fmtLegShare(share) },
      ),
    );
  }
  return notes;
}

/**
 * Share of the position the remaining legs leave uncovered; undefined when
 * unknown or nothing (as printed: below 0.01% truncates to 0 and isn't worth
 * a sentence)
 */
function uncoveredShare(
  rest: readonly PositionRuleDraft[],
  ctx: PositionCtx,
): number | undefined {
  if (!(ctx.qty > 0)) return undefined;
  let covered = 0;
  for (const d of rest) {
    const q = ruleQty(ctx, d);
    if (!(q > 0)) return undefined;
    covered += q;
  }
  // Snap away float noise before truncating: 0.3 − 0.1 legs would otherwise
  // read 0.19999…, truncated to "19.99%" instead of "20%"
  const share = Math.round((1 - covered / ctx.qty) * 1e9) / 1e9;
  return fmtLegShare(share) === fmtLegShare(0) || share <= 0
    ? undefined
    : share;
}

/**
 * The success toast of an accepted × cancel: the editor's own
 * "止盈止损已更新" (Protection updated) plus the coverage sentences
 */
export function cancelToastText(notes: readonly string[]): string {
  return [t('perp-protection-updated'), ...notes].join(
    t('perp-chart-tpsl-note-sep'),
  );
}
