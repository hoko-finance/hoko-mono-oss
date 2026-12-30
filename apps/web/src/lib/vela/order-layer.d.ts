// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type RendererLayerArgs } from '@luxalgo/vela/plugin';
import { type GroupHit } from './order-groups';
import type { LinePhase } from './order-lines';
export declare const ORDER_LAYER = "hoko-orders";
export type LayerLineKind = 'order' | 'entry' | 'tp' | 'sl' | 'plan' | 'breakeven' | 'backstop' | 'ladderNext' | 'draft' | 'alert';
export interface OrderLineDraw {
    key: string;
    kind: LayerLineKind;
    price: number;
    tone: 'up' | 'down';
    labelTone?: 'up' | 'down';
    phase: LayerLinePhase;
    label: string;
    menuLabel?: string;
    interactive: boolean;
    highlighted: boolean;
    dim?: boolean;
    tagOnly?: boolean;
    labelSide?: 'left';
    buttons?: readonly {
        id: string;
        text: string;
        tone?: 'up' | 'down';
        active?: boolean;
        muted?: boolean;
    }[];
    draggable?: boolean;
    ref?: string;
    zone?: {
        from: number;
        to: number;
        tone: 'up' | 'down';
        loss?: {
            from: number;
            to: number;
        };
        over?: {
            from: number;
            to: number;
        };
    };
}
export declare function zoneStrips(z: NonNullable<OrderLineDraw['zone']>): [from: number, to: number, alpha: number][];
export type LayerLinePhase = LinePhase | 'idle' | 'closing' | 'reversing' | 'placing';
export interface OrderLayerData {
    key: string;
    lines: OrderLineDraw[];
    compact?: boolean;
    colors: {
        up: string;
        down: string;
        card: string;
        border: string;
        warning?: string;
        danger?: string;
        alert?: string;
        muted?: string;
    };
}
export type OrderLineHit = GroupHit;
export interface OrderLayerGeometry {
    canvas: HTMLCanvasElement;
    hits: OrderLineHit[];
    yToPrice: (y: number) => number;
    priceToY: (price: number) => number;
    width: number;
    paneTop: number;
    paneBottom: number;
    labelH: number;
}
export declare function orderLayerGeometry(key: string): OrderLayerGeometry | undefined;
export declare function setOrderLayerGeometry(key: string, geo: OrderLayerGeometry): void;
export declare function orderLayerInputs(key: string): {
    chart: string;
};
export declare function setOrderLines(data: OrderLayerData): void;
export declare function dropOrderLines(key: string): void;
export declare const LINE_GRAB_PX = 5;
export declare const LABEL_H = 18;
export declare const COMPACT_LABEL_H = 15;
export declare function idleFrame(canvas: HTMLCanvasElement, args: RendererLayerArgs, prevKey: string | undefined): string | undefined;
export declare function orderLayerHasContent(args: RendererLayerArgs): boolean;
export declare function ensureOrderLayer(): void;
