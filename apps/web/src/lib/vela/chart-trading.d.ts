// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ChartCell } from '@luxalgo/vela/workspace';
import type { ThemeColors } from '@/lib/chart-theme';
import { attachOrderDrag, type OrderDragCallbacks } from './order-interaction';
import { type OrderLineDraw } from './order-layer';
import { type OverlayInput } from './overlay';
import { type PickOrder, type PickSizeText, type PriceBand } from './pick-orders';
import type { HokoVelaProvider } from './provider';
import { type ReplayHistoryInput } from './replay-history';
export interface LineActionCallbacks {
    close: (key: string) => void;
    button: (key: string, id: string, ref?: number) => void;
    hover: (key: string | undefined, anchor?: LabelAnchor) => void;
    labelHover?: (key: string | undefined, anchor?: LabelAnchor, ref?: number) => void;
    tap?: (key: string, anchor: LabelAnchor) => void;
    buttonDrag?: OrderDragCallbacks['buttonDrag'];
    buttonTitle?: (key: string, id: string) => string | undefined;
    buttonHover?: (key: string | undefined, id: string | undefined) => void;
    drag?: {
        start: (key: string) => void;
        move: (key: string, price: number, pricePerPx?: number) => void;
        end: (key: string, price: number, ref: number | undefined, pricePerPx?: number) => void;
    };
    lineTitle?: (key: string) => string | undefined;
    openEditor?: {
        can: (key: string) => boolean;
        open: (key: string) => void;
    };
}
export interface LabelAnchor {
    left: number;
    right: number;
    top: number;
    bottom: number;
}
export interface ChartTradingHost {
    tick: string | undefined;
    orderLines?: readonly OrderLineDraw[] | undefined;
    orderDrag?: OrderDragCallbacks | undefined;
    lineActions?: LineActionCallbacks | undefined;
    onPickPrice?: ((order: PickOrder, price: number, touch: boolean, ref: number | undefined) => void) | undefined;
    pickSizeText?: PickSizeText | undefined;
    pickPriceBand?: PriceBand | undefined;
}
export interface AlertTagCallbacks {
    owns(key: string): boolean;
    canDrag(key: string): boolean;
    move(key: string, price: number): void;
    end(key: string, price: number): void;
    title(key: string): string;
    canClick(key: string): boolean;
    click(key: string): void;
}
type VelaChart = ChartCell['chart'];
export declare const OVERLAY_TYPE = "hoko-overlay";
export declare const TRADING_NATIVES: readonly string[];
export declare function chartRefPrice(key: string): number | undefined;
export declare function chartLastTime(key: string): number | undefined;
export declare function setChartOverlay(key: string, input: OverlayInput, replay?: ReplayHistoryInput): void;
export declare function registerChartTradingLayers(): void;
export declare function mountChartTradingLayers(chart: VelaChart, key: string, latestTick: () => ReturnType<HokoVelaProvider['latestTick']>, quietly?: (fn: () => void) => void): void;
export declare function withoutUndo(cell: object, fn: () => void): void;
export declare function dropChartTrading(key: string): void;
export declare function pushOrderLines(key: string, p: {
    orderLines?: readonly OrderLineDraw[] | undefined;
    colors: ThemeColors;
    compactTags?: boolean | undefined;
}, alerts?: readonly OrderLineDraw[]): void;
export declare function attachAlertTags(box: HTMLElement, chartKey: string, alerts: AlertTagCallbacks, tooltip: Parameters<typeof attachOrderDrag>[2]['tooltip']): () => void;
export declare function attachChartTrading(box: HTMLElement, chart: VelaChart, chartKey: string, opts: {
    host: () => ChartTradingHost;
    locked: () => boolean;
    tooltip: Parameters<typeof attachOrderDrag>[2]['tooltip'];
    alerts?: AlertTagCallbacks;
}): () => void;
export {};
