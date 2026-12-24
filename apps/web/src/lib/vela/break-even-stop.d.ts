// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { PriceLevel } from '@/lib/chart-overlays';
import type { OrderLineDraw } from './order-layer';
import { type ChartPosition } from './tpsl-drag';
export type BreakEvenStopBlock = 'not-past' | 'no-price' | 'unread' | 'already' | 'staged' | 'trailing' | 'paused' | 'backstop' | 'liquidation' | 'busy';
export type BreakEvenStopPlan = {
    kind: 'none';
} | {
    kind: 'blocked';
    reason: BreakEvenStopBlock;
} | {
    kind: 'place';
    price: number;
} | {
    kind: 'move';
    price: number;
    level: PriceLevel;
} | {
    kind: 'editor';
    price: number;
    level: PriceLevel;
};
export declare function planBreakEvenStop(args: {
    position: ChartPosition;
    who: string;
    price: number | undefined;
    levels: readonly PriceLevel[];
    busy: boolean;
}): BreakEvenStopPlan;
export declare const BREAK_EVEN_STOP_BUTTON = "break-even-stop";
export declare function hasEntryButtons(l: OrderLineDraw): l is OrderLineDraw & {
    ref: string;
};
export declare function decorateBreakEvenStop(lines: readonly OrderLineDraw[], states: ReadonlyMap<string, 'on' | 'muted'>): OrderLineDraw[];
