// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PerpPlanOrder } from '@hoko/schemas';
import type { OrderLineDraw } from './order-layer';
import { type DragLeg, type DragZone } from './tpsl-drag';
type PlanLike = Pick<PerpPlanOrder, 'planOrderId' | 'symbol' | 'side' | 'quantity' | 'triggerPrice' | 'execution' | 'price' | 'reduceOnly' | 'paused' | 'tpsl'>;
export declare function planAmendBlocked(p: Pick<PerpPlanOrder, 'tpsl'>): boolean;
export declare function planAmendBlockedText(): string;
export declare function chartPlanOrders<P extends PlanLike>(plans: readonly P[], symbol: string): P[];
export declare function planLineKey(planOrderId: string): string;
export declare function planOfLineKey(key: string): string | undefined;
export interface PlanAmendUi {
    phase: 'dragging' | 'confirming' | 'amending';
    price: number;
    from: string;
    since: number;
}
export declare function planLineDraws(plans: readonly PlanLike[], opts: {
    base: string;
    tick: string | undefined;
    canceling: ReadonlyMap<string, number>;
    amending?: ReadonlyMap<string, PlanAmendUi>;
    canAct: boolean;
    compact?: boolean;
}): OrderLineDraw[];
export declare function settlePlanAmends(prev: ReadonlyMap<string, PlanAmendUi>, plans: readonly Pick<PerpPlanOrder, 'planOrderId' | 'triggerPrice'>[], now: number): ReadonlyMap<string, PlanAmendUi>;
export declare function settlePlanCancels(prev: ReadonlyMap<string, number>, plans: readonly Pick<PerpPlanOrder, 'planOrderId'>[], now: number): ReadonlyMap<string, number>;
export type PlanDragAmend = {
    ok: true;
    trigger: string;
    price?: string;
} | {
    ok: false;
    reason: 'crossed' | 'no-ref';
};
export declare function planDragAmend(p: Pick<PerpPlanOrder, 'triggerPrice' | 'execution' | 'price' | 'triggerDirection'>, px: number, ref: number | undefined, priceDp: number): PlanDragAmend;
export declare const PLAN_TPSL_KEY_PREFIX = "plan-tpsl:";
export declare function planTpslLineKey(planOrderId: string, side: 'tp' | 'sl', stage?: number): string;
export declare function planOfTpslLineKey(key: string): string | undefined;
type PlanTpslLike = Pick<PerpPlanOrder, 'tpTriggerPrice' | 'slTriggerPrice' | 'tpsl'>;
export interface PlanTpslLeg {
    side: 'tp' | 'sl';
    price: number;
    carrier: 'native' | 'platform';
    stage?: number;
    ratioPct?: string;
}
export declare function planTpslDrawnLegs(p: PlanTpslLike): PlanTpslLeg[];
export declare function planTpslLegEditable(p: Pick<PerpPlanOrder, 'tpsl'>, exchange: string | undefined): boolean;
type AnchorLike = Pick<PerpPlanOrder, 'triggerPrice' | 'execution' | 'price' | 'side'>;
export declare function planFillAnchor(p: AnchorLike): number;
export declare function planTpslLegText(p: AnchorLike, leg: PlanTpslLeg, tick: string | undefined): string;
export declare function planTpslLong(p: Pick<PerpPlanOrder, 'side' | 'reduceOnly'>): boolean | undefined;
export declare function planTpslChartEditable(p: Pick<PerpPlanOrder, 'tpsl' | 'side' | 'reduceOnly'>, exchange: string | undefined): boolean;
export declare const PLAN_TP_BUTTON = "plan-tp";
export declare const PLAN_SL_BUTTON = "plan-sl";
export declare function planTpslSideOfButton(id: string): DragLeg | undefined;
export declare function planTpslButtons(p: Pick<PerpPlanOrder, 'tpsl' | 'side' | 'reduceOnly' | 'paused' | 'tpTriggerPrice' | 'slTriggerPrice'>, exchange: string | undefined): {
    id: string;
    text: string;
    tone: 'up' | 'down';
}[] | undefined;
type JudgeLike = AnchorLike & Pick<PerpPlanOrder, 'reduceOnly'>;
export declare function planTpslRefusal(p: JudgeLike, leg: DragLeg, price: number, tick?: string): string | undefined;
export declare function planTpslZone(p: JudgeLike, leg: DragLeg): DragZone | undefined;
export declare function planTpslPreviewLine(p: JudgeLike, leg: DragLeg, price: number, tick: string | undefined): OrderLineDraw;
export interface PlanTpslUi {
    phase: 'dragging' | 'confirming' | 'amending' | 'placing';
    price: number;
    from?: string;
    since: number;
}
export declare function parsePlanTpslLineKey(key: string): {
    planOrderId: string;
    side: DragLeg;
} | undefined;
export declare function settlePlanTpsl(prev: ReadonlyMap<string, PlanTpslUi>, plans: readonly Pick<PerpPlanOrder, 'planOrderId' | 'tpTriggerPrice' | 'slTriggerPrice'>[], now: number): ReadonlyMap<string, PlanTpslUi>;
export declare function planTpslLineDraws(plans: readonly (PlanTpslLike & Pick<PerpPlanOrder, 'planOrderId' | 'triggerPrice' | 'execution' | 'price' | 'side' | 'reduceOnly'>)[], opts: {
    tick: string | undefined;
    canceling: ReadonlyMap<string, number>;
    compact?: boolean;
    ui?: ReadonlyMap<string, PlanTpslUi>;
    editable?: (planOrderId: string) => boolean;
}): OrderLineDraw[];
export {};
