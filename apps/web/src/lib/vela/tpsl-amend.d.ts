// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { PerpProtectionSetRequest } from '@hoko/schemas';
import { type PriceLevel, type ProtectionLegRef } from '@/lib/chart-overlays';
import type { ExistingLeg } from '@/lib/perp-protection-set';
import { type PositionCtx, type PositionRuleDraft } from '@/lib/position-tpsl-rules';
import type { OrderLineDraw } from './order-layer';
import { type SplitInFlight } from './tpsl-split-drag';
export declare function tpslDraggable(lv: Pick<PriceLevel, 'leg' | 'dragLock'>): boolean;
export declare function dragLockReason(lv: Pick<PriceLevel, 'dragLock'>): string | undefined;
export type LegAmendPlan = {
    kind: 'ok';
    id: string;
    drafts: PositionRuleDraft[];
} | {
    kind: 'not_found';
} | {
    kind: 'unchanged';
};
export declare function shiftedLimit(d: Pick<PositionRuleDraft, 'kind' | 'exec' | 'limit' | 'limitAbs'>, from: string, to: string): string;
export declare function planLegAmend(args: {
    seed: {
        drafts: readonly PositionRuleDraft[];
        existing: Readonly<Record<string, ExistingLeg>>;
    };
    leg: ProtectionLegRef;
    trigger: string;
    ctx: PositionCtx;
}): LegAmendPlan;
export declare function sentTriggerOf(req: Pick<PerpProtectionSetRequest, 'legs'>, leg: ProtectionLegRef): string | undefined;
export type TpslLineUi = {
    phase: 'dragging';
    price: number;
    perPx?: number | undefined;
} | {
    phase: 'amending';
    price: number;
    since: number;
};
export declare function draggingTpslText(lv: PriceLevel, price: number, tick: string | undefined): string;
export declare function amendedLinePrice(lv: Pick<PriceLevel, 'breakevenFloor'>, price: number): number;
export declare function floorHeldDropText(lv: Pick<PriceLevel, 'breakevenFloor'>, price: number, tick: string | undefined): string | undefined;
export declare function decorateTpslDrag(lines: readonly OrderLineDraw[], opts: {
    levels: readonly PriceLevel[];
    ui: ReadonlyMap<string, TpslLineUi>;
    canAct: boolean;
    tick: string | undefined;
}): OrderLineDraw[];
export declare function settleTpslAmends(prev: ReadonlyMap<string, TpslLineUi>, protection: readonly Pick<PriceLevel, 'key'>[], now: number): ReadonlyMap<string, TpslLineUi>;
export declare function amendMergeTarget(levels: readonly PriceLevel[], from: PriceLevel, price: number, tick: string | undefined, perPx: number | undefined): PriceLevel | undefined;
export declare function decorateMergesInFlight(lines: readonly OrderLineDraw[], inFlight: readonly Pick<SplitInFlight, 'from' | 'into'>[], tick: string | undefined): OrderLineDraw[];
