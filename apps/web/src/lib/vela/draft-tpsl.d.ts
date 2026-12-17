// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PerpAdhocTemplateCreate } from '@hoko/schemas';
import type { OrderLineDraw } from './order-layer';
import { type PickOrder } from './pick-orders';
import { type DragLeg, type DragZone } from './tpsl-drag';
import { type SplitGrid } from './tpsl-split';
export interface DraftTpTier {
    id: number;
    price: string;
    ratio: string;
}
export interface DraftTpsl {
    tp?: DraftTpTier[];
    sl?: string;
}
export declare const DRAFT_TP_BUTTON = "draft-drag-tp";
export declare const DRAFT_SL_BUTTON = "draft-drag-sl";
export declare const DRAFT_SPLIT_BUTTON = "draft-split";
export declare function draftLegOfButton(id: string): DragLeg | undefined;
export type DraftLegRef = {
    leg: 'tp';
    id: number;
} | {
    leg: 'sl';
};
export declare const DRAFT_SPLIT_PREVIEW_KEY = "draft:drag-split";
export declare function draftLegKey(ref: DraftLegRef): string;
export declare function draftLegOfKey(key: string): DraftLegRef | undefined;
export declare function draftTpslButtons(tpsl: DraftTpsl | undefined): NonNullable<OrderLineDraw['buttons']>;
export declare function draftLegRefusal(order: PickOrder, leg: DragLeg, price: number, anchor: number): string | undefined;
export declare function draftLegDroppedText(order: PickOrder, leg: DragLeg): string;
export declare function draftLegZone(order: PickOrder, leg: DragLeg, anchor: number): DragZone | undefined;
export declare function draftRatioText(ratio: string | undefined): string | undefined;
export declare function draftLegText(order: PickOrder, leg: DragLeg, price: number, anchor: number, tick: string | undefined, opts?: {
    ratio?: string | undefined;
    compact?: boolean;
}): string;
export declare function draftLegLine(args: {
    order: PickOrder;
    ref?: DraftLegRef;
    leg: DragLeg;
    price: number;
    anchor: number;
    tick: string | undefined;
    phase: 'idle' | 'dragging' | 'placing';
    ratio?: string | undefined;
    compact?: boolean;
    zone?: DragZone | undefined;
    label?: string;
    key?: string;
    highlighted?: boolean;
    buttons?: OrderLineDraw['buttons'];
}): OrderLineDraw;
export declare function pruneDraftTpsl(order: PickOrder, tpsl: DraftTpsl | undefined, anchor: number): {
    tpsl: DraftTpsl | undefined;
    dropped: DragLeg[];
};
export declare function hasDraftTpsl(tpsl: DraftTpsl | undefined): tpsl is DraftTpsl;
export declare function draftTpslSignature(tpsl: DraftTpsl | undefined): string;
export declare function draftTotalSteps(qty: number | undefined, grid: SplitGrid): number;
export declare function ratioOfSteps(steps: number, total: number): string;
export declare function draftTierSplit(tiers: readonly DraftTpTier[], id: number, ratio: number, total: number, grid: SplitGrid): {
    forked: number;
    rest: number;
} | undefined;
export declare function tierPlusSteps(into: Pick<DraftTpTier, 'ratio'>, add: number, total: number): string;
export declare function splitDraftTier(args: {
    tiers: readonly DraftTpTier[];
    id: number;
    ratio: number;
    total: number;
    grid: SplitGrid;
    to: {
        price: string;
    } | {
        into: number;
    };
}): DraftTpTier[] | undefined;
export declare function mergeDraftTiers(tiers: readonly DraftTpTier[], from: number, into: number): DraftTpTier[] | undefined;
export declare function mergedRatio(into: Pick<DraftTpTier, 'ratio'>, add: string): string;
export declare function withDraftLeg(tpsl: DraftTpsl | undefined, ref: DraftLegRef | {
    leg: 'tp';
    id?: undefined;
}, price: string | null): DraftTpsl | undefined;
export declare function draftLegPct(order: PickOrder, leg: DragLeg, price: number, anchor: number, tick: number): string;
export declare function serverLegPrice(order: PickOrder, leg: DragLeg, pct: string, anchor: number, tick: number): number | undefined;
export declare function draftTpslTemplate(order: PickOrder, tpsl: DraftTpsl, anchor: number, tick: number): PerpAdhocTemplateCreate;
