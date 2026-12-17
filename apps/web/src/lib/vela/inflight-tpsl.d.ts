// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ActivityOrder, type ConditionalOrderView, type PerpInflightExistingOrigin, type PerpInflightLeg, type PerpInflightProtectionSetRequestInput, type PerpPlanOrder, type PerpProtectionExec } from '@hoko/schemas';
import type { AccountScoped } from '@/lib/trade-account';
import { type SplitGrid } from './tpsl-split';
export declare const INFLIGHT_SPLIT_BUTTON = "inflight-split";
export declare const INFLIGHT_TP_BUTTON = "inflight-tp";
export declare const INFLIGHT_SL_BUTTON = "inflight-sl";
export declare function inflightButtonSide(id: string): 'tp' | 'sl' | undefined;
export declare function isInflightButton(id: string): boolean;
export declare function inflightOwnerOfKey(key: string): {
    kind: 'order' | 'plan';
    id: string;
} | undefined;
export type InflightSide = 'tp' | 'sl';
export interface InflightLeg {
    key?: string;
    side: InflightSide;
    carrier: 'native' | 'platform';
    trigger: string;
    ratioPct: string;
    exec: PerpProtectionExec;
    src: 'last' | 'mark' | 'index';
    origin: PerpInflightExistingOrigin;
    conditionalId?: string;
}
export interface InflightSet {
    kind: 'order' | 'plan';
    id: string;
    accountId: string;
    symbol: string;
    long: boolean;
    anchor: number;
    quantity: number;
    nativeAvailable: boolean;
    breakeven: boolean;
    ladder: boolean;
    legs: InflightLeg[];
}
export type InflightBlock = 'loading' | 'partially_filled' | 'trailing' | 'missing_leg' | 'paused' | 'no_side' | 'not_eligible';
export type InflightSeed = {
    ok: true;
    set: InflightSet;
} | {
    ok: false;
    reason: InflightBlock;
};
type Views = readonly Pick<ConditionalOrderView, 'id' | 'revision' | 'execution' | 'trigger' | 'trailing' | 'breakevenAfterTp' | 'breakevenMode' | 'status' | 'quantity'>[];
export declare function orderPartlyFilled(o: Pick<ActivityOrder, 'status' | 'filledQuantity'>): boolean;
export declare function seedOrderInflight(o: Pick<ActivityOrder, 'orderId' | 'accountId' | 'ref' | 'side' | 'price' | 'quantity' | 'filledQuantity' | 'status' | 'reduceOnly' | 'perpTpsl'>, views: Views | undefined): InflightSeed;
type PlanLike = Pick<PerpPlanOrder, 'planOrderId' | 'symbol' | 'side' | 'reduceOnly' | 'paused' | 'quantity' | 'triggerPrice' | 'triggerSource' | 'execution' | 'price' | 'tpTriggerPrice' | 'slTriggerPrice' | 'tpsl'> & {
    accountId: string;
};
export declare function seedPlanInflight(p: PlanLike, views: Views | undefined, exchange: string): InflightSeed;
export declare function totalSteps(quantity: number, grid: SplitGrid): number;
export declare function tierSteps(ratioPct: string, total: number): number;
export declare function ratioOfSteps(steps: number, total: number): string;
export type InflightTarget = Omit<InflightLeg, 'origin' | 'key'> & {
    ref: string;
    origin: PerpInflightLeg['origin'];
};
export type InflightPlan = {
    kind: 'ok';
    req: AccountScoped<PerpInflightProtectionSetRequestInput>;
    migrates: boolean;
} | {
    kind: 'blocked';
    reason: InflightPlanBlock;
};
export type InflightPlanBlock = 'not_found' | 'not_take_profit' | 'below_min_size' | 'too_many_tiers' | 'same_leg' | 'breakeven_lost' | 'side_taken';
export declare function refOf(leg: Pick<InflightLeg, 'side' | 'origin'>): string;
export declare function inflightSplitSizes(set: InflightSet, key: string, ratio: number, grid: SplitGrid): {
    ok: true;
    forked: number;
    rest: number;
    total: number;
} | {
    ok: false;
    reason: InflightPlanBlock;
};
export declare function planInflightSplit(args: {
    exchange: string;
    set: InflightSet;
    from: string;
    ratio: number;
    grid: SplitGrid;
    to: {
        price: string;
    } | {
        into: string;
    };
}): InflightPlan;
export declare function planInflightMerge(args: {
    exchange: string;
    set: InflightSet;
    from: string;
    into: string;
    grid: SplitGrid;
}): InflightPlan;
export declare function planInflightMove(args: {
    exchange: string;
    set: InflightSet;
    key: string;
    price: string;
}): InflightPlan;
export declare function planInflightRemove(args: {
    exchange: string;
    set: InflightSet;
    key: string;
}): InflightPlan;
export declare function planInflightAdd(args: {
    exchange: string;
    set: InflightSet;
    side: InflightSide;
    price: string;
}): InflightPlan;
export declare function inflightSignature(set: InflightSet | undefined): string;
export {};
