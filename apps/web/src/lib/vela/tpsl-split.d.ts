// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { PriceLevel } from '@/lib/chart-overlays';
import { type ExistingLeg, type QtyGrid } from '@/lib/perp-protection-set';
import { type PositionCtx, type PositionRuleDraft } from '@/lib/position-tpsl-rules';
export type SplitBlockReason = 'not_found' | 'not_take_profit' | 'trailing' | 'paused' | 'exchange_locked' | 'below_min_size' | 'same_leg';
export type SplitEditorReason = 'exchange_replaced' | 'attached_pair' | 'breakeven_lost';
export interface SplitGrid extends QtyGrid {
    minSize: number;
}
interface Seed {
    drafts: readonly PositionRuleDraft[];
    existing: Readonly<Record<string, ExistingLeg>>;
}
export type SplitLevel = Pick<PriceLevel, 'leg' | 'dragLock'>;
export type SplitPlan = {
    kind: 'ok';
    drafts: PositionRuleDraft[];
    removed: string[];
    forceEditor: boolean;
    reasons: SplitEditorReason[];
} | {
    kind: 'blocked';
    reason: SplitBlockReason;
};
export declare const DEFAULT_SPLIT_RATIO = 0.5;
export declare function tpSplitRatioOf(pct: number): number;
export declare const stepOf: (grid: QtyGrid) => number;
export declare function splitSteps(steps: number, ratio: number, grid: SplitGrid): {
    forked: number;
    rest: number;
} | undefined;
export declare function canSplit(args: {
    level: SplitLevel;
    seed: Seed;
    ctx: PositionCtx;
    grid: SplitGrid;
    exchange: string;
    ratio?: number;
}): {
    ok: true;
    id: string;
    qty: string;
    rest: string;
    forked: string;
} | {
    ok: false;
    reason: SplitBlockReason;
};
export declare function planSplit(args: {
    level: SplitLevel;
    seed: Seed;
    price: string;
    ratio?: number;
    ctx: PositionCtx;
    grid: SplitGrid;
    exchange: string;
    breakevenOn: boolean;
    tpFilled?: boolean;
}): SplitPlan;
export declare function planMerge(args: {
    from: SplitLevel;
    into: SplitLevel;
    seed: Seed;
    ctx: PositionCtx;
    grid: SplitGrid;
    exchange: string;
    breakevenOn: boolean;
    tpFilled?: boolean;
}): SplitPlan;
export declare function planSplitInto(args: {
    from: SplitLevel;
    into: SplitLevel;
    seed: Seed;
    ratio?: number;
    ctx: PositionCtx;
    grid: SplitGrid;
    exchange: string;
    breakevenOn: boolean;
    tpFilled?: boolean;
}): SplitPlan;
export {};
