// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PriceLevel } from '@/lib/chart-overlays';
import type { OrderLineDraw } from './order-layer';
import { type DragTrackPrices } from './tpsl-drag';
import type { SplitBlockReason } from './tpsl-split';
export declare const DRAG_SPLIT_BUTTON = "drag-split";
export declare const SPLIT_SNAP_PX = 6;
export declare function decorateSplitButtons(lines: readonly OrderLineDraw[], opts: {
    hovered: string | undefined;
    always: boolean;
    can: (key: string) => boolean;
}): OrderLineDraw[];
export declare function splitSnapTolerance(tick: string | undefined, pricePerPx: number | undefined): number;
export type SplitDrop<L = PriceLevel> = {
    kind: 'self';
} | {
    kind: 'merge';
    into: L;
} | {
    kind: 'new';
};
export type SplitDropLevel = Pick<PriceLevel, 'key' | 'kind' | 'who' | 'price'>;
export declare function splitDropTarget<L extends SplitDropLevel = PriceLevel>(levels: readonly L[], from: Pick<PriceLevel, 'key' | 'who'>, price: number, tol: number): SplitDrop<L>;
export declare function mergeIntoText(into: PriceLevel, add: number | undefined, tick: string | undefined): string;
export declare function splitLineKey(fromKey: string): string;
export declare function splitSource(from: Pick<PriceLevel, 'source'>): "index" | "last" | "mark";
export declare function splitPreview(args: {
    from: PriceLevel;
    price: number;
    forked: number;
    rest: number;
    drop: SplitDrop;
    position: {
        side: 'long' | 'short';
        markPrice?: string | undefined;
        entryPrice?: string | undefined;
    } & DragTrackPrices;
    tick: string | undefined;
}): {
    preview: OrderLineDraw;
    fromLabel: string;
};
export declare function splitBlockedText(reason: SplitBlockReason): string;
export declare function splitNeedsEditor(plan: {
    forceEditor: boolean;
}, confirm: boolean): boolean;
export interface SplitInFlight {
    who: string;
    from: {
        key: string;
        qty: number | undefined;
        price: number;
    };
    into?: {
        key: string;
        qty: number | undefined;
        price: number;
    };
    price?: number;
    before: readonly string[];
    since: number;
}
export declare function settleSplits(prev: readonly SplitInFlight[], protection: readonly Pick<PriceLevel, 'key' | 'kind' | 'who' | 'price' | 'estBasis'>[], positionsWho: ReadonlySet<string>, tick: string | undefined, now: number): readonly SplitInFlight[];
export declare function decorateSplitsInFlight(lines: readonly OrderLineDraw[], inFlight: readonly SplitInFlight[], tick: string | undefined): OrderLineDraw[];
