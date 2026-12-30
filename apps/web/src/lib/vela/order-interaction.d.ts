// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type Vela } from '@luxalgo/vela';
import { pickGroupHit } from './order-groups';
import { type PickOrder, type PickSizeText, type PriceBand } from './pick-orders';
export interface PickHandler {
    refPrice: () => number | undefined;
    tick: () => string | undefined;
    sizeText: () => PickSizeText | undefined;
    band?: () => PriceBand | undefined;
    pick: (order: PickOrder, price: number) => void;
    locked?: () => boolean;
}
export declare function setPickHandler(chart: Vela, fn: PickHandler | null): void;
export interface HlineHandler {
    tick: () => string | undefined;
    draw: (price: number, time: number | null) => void;
}
export declare function setHlineHandler(chart: Vela, fn: HlineHandler | null): void;
export declare function offeredStill(pointer: object | null | undefined, id: string, now: number): boolean;
export declare function markOffered(pointer: object | null | undefined, id: string, now: number): void;
export declare function sameContract(pointer: object | null | undefined, chart: unknown): boolean;
export declare function ensureChartTradeActions(): void;
export interface OrderDragCallbacks {
    canGrab: (groupKey: string) => boolean;
    start: (groupKey: string) => void;
    move: (groupKey: string, price: number, pricePerPx?: number) => void;
    end: (groupKey: string, price: number, pricePerPx?: number) => void;
    close: (groupKey: string) => void;
    hover?: (groupKey: string | undefined) => void;
    labelHover?: (key: string | undefined, anchor?: TipAnchor, ref?: number) => void;
    tap?: (groupKey: string, ref?: number) => void;
    amend?: {
        can: (groupKey: string) => boolean;
        open: (groupKey: string) => void;
    };
    canPress?: (key: string) => boolean;
    button?: (key: string, id: string) => void;
    buttonDrag?: {
        can: (key: string, id: string) => boolean;
        move: (key: string, id: string, price: number, pricePerPx?: number) => void;
        end: (key: string, id: string, price: number, pricePerPx?: number) => void;
        cancel?: (key: string, id: string) => void;
        tapPresses?: (key: string, id: string) => boolean;
    };
    buttonTitle?: (key: string, id: string) => string | undefined;
    buttonHover?: (key: string | undefined, id: string | undefined) => void;
    tooltip?: (tip: {
        text: string;
        anchor: TipAnchor;
    } | undefined) => void;
    lineTitle?: (key: string) => string | undefined;
    labelOpen?: {
        can: (key: string) => boolean;
        open: (key: string) => void;
    };
    labelClick?: {
        can: (key: string) => boolean;
        click: (key: string) => void;
    };
}
export declare const BUTTON_DRAG_MIN_PX = 6;
type Hit = ReturnType<typeof pickGroupHit>;
export interface TipAnchor {
    left: number;
    right: number;
    top: number;
    bottom: number;
}
export declare function onChrome(canvas: HTMLCanvasElement, e?: Event): boolean;
export interface TouchPress {
    key: string;
    press: {
        part: 'close';
    } | {
        part: 'button';
        button: string;
    };
}
export declare function touchPressOf(hit: Hit, cb: Pick<OrderDragCallbacks, 'canGrab' | 'canPress' | 'buttonDrag'>): TouchPress | undefined;
export declare function touchDragOutOf(hit: Hit, padded: {
    key: string;
    button: string;
} | undefined, cb: Pick<OrderDragCallbacks, 'canGrab' | 'canPress' | 'buttonDrag'>): {
    key: string;
    button: string;
} | undefined;
export declare function isOrderLayerTouch(e: Event): boolean;
export declare function attachOrderDrag(box: HTMLElement, key: string, cb: OrderDragCallbacks): () => void;
export {};
