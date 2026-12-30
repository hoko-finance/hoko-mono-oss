// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { OrderGroupLabel } from '@/lib/chart-overlays';
import type { LinePhase } from './order-lines';
export interface GroupInput {
    orderId: string;
    side: 'buy' | 'sell';
    price: number;
    quantity: string;
    reduceOnly: boolean;
    createdTs: number;
    interactive: boolean;
    phase: LinePhase | 'idle';
    triggerLeg?: 'tp' | 'sl';
}
export interface OrderGroup {
    key: string;
    side: 'buy' | 'sell';
    price: number;
    phase: LinePhase | 'idle';
    orders: GroupInput[];
    interactive: boolean;
}
export declare function groupOrders(inputs: readonly GroupInput[], tick: string | undefined): OrderGroup[];
export declare function reduceOnlyMark(g: OrderGroup): {
    kind: 'none';
} | {
    kind: 'all';
} | {
    kind: 'some';
    count: number;
};
export declare function groupQuantity(g: OrderGroup): string;
export declare function groupLabelInput(g: OrderGroup): OrderGroupLabel;
export interface LabelSlot {
    key: string;
    y: number;
}
export declare function layoutLabels(slots: readonly LabelSlot[], opts: {
    labelH: number;
    gap: number;
    top: number;
    bottom: number;
}): Map<string, number>;
export interface GroupHit {
    key: string;
    y: number;
    labelY: number;
    labelX0: number;
    labelX1: number;
    closeX0?: number;
    closeX1?: number;
    interactive?: boolean;
    labelOnly?: boolean;
    buttons?: readonly {
        id: string;
        x0: number;
        x1: number;
    }[];
}
export declare function pickGroupHit(hits: readonly GroupHit[], x: number, y: number, opts: {
    labelH: number;
    grabPx: number;
}): {
    key: string;
    part: 'line' | 'close';
} | {
    key: string;
    part: 'button';
    button: string;
} | undefined;
export declare function pickLabelHit(hits: readonly GroupHit[], x: number, y: number, opts: {
    labelH: number;
    padPx: number;
}): string | undefined;
export declare function pickButtonHit(hits: readonly GroupHit[], x: number, y: number, opts: {
    labelH: number;
    padPx: number;
}): {
    key: string;
    button: string;
} | undefined;
export declare const TAP_SLOP_PX = 8;
export declare const TAP_MAX_MS = 500;
export declare function isTap(down: {
    x: number;
    y: number;
    at: number;
}, up: {
    x: number;
    y: number;
    at: number;
}): boolean;
export declare function pickLabelBody(hits: readonly GroupHit[], x: number, y: number, opts: {
    labelH: number;
}): string | undefined;
export declare const DOUBLE_CLICK_MS = 400;
export declare const CLICK_SLOP_PX = 4;
export declare function isClick(down: {
    x: number;
    y: number;
}, up: {
    x: number;
    y: number;
}): boolean;
export declare function isDoubleClick(prev: {
    key: string;
    x: number;
    y: number;
    at: number;
} | undefined, cur: {
    key: string;
    x: number;
    y: number;
    at: number;
}): boolean;
export declare function labelClickTracker(): {
    down(key: string | undefined, p: {
        pointerId: number;
        x: number;
        y: number;
    }): void;
    up(p: {
        pointerId: number;
        x: number;
        y: number;
        at: number;
    }): string | undefined;
    cancel(pointerId: number): void;
};
