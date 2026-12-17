// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { PriceAlert, PriceAlertTarget } from '@hoko/schemas';
import { type AlertChartScope, type AlertDrawing } from '@/lib/price-alerts/chart';
import { type DrawingScope } from '@/lib/price-alerts/store';
import type { OrderLineDraw } from './order-layer';
type ChartDrawing = AlertDrawing;
export interface AlertEntryHost {
    owns(chart: unknown): boolean;
    openForDrawing(chart: unknown, drawingId: string): void;
    openAtPrice(price: number, chart: unknown): void;
    tick(chart: unknown): string | undefined;
    canAlert?(chart: unknown): boolean;
}
export declare const ALERT_ACTION_ID = "hoko-price-alert";
export declare function alertActionShows(d: {
    type: string;
}): boolean;
export declare function retainAlertEntry(host: AlertEntryHost): () => void;
export declare function retainAlertMenuHost(host: AlertEntryHost): () => void;
export declare function ensureAlertMenuAction(): void;
export declare const ALERT_MENU_ID = "hoko-add-alert";
export declare function scaleOf(chart: {
    renderer?: {
        get(key: 'logScale'): unknown;
    };
}): 'linear' | 'log';
export interface AlertSyncChart {
    drawings: {
        all(): readonly ChartDrawing[];
    };
    renderer?: {
        get(key: 'logScale'): unknown;
    };
}
export declare class AlertDrawingSync {
    private readonly chart;
    private readonly scope;
    private readonly notify;
    private kept;
    private keptScope;
    private pending;
    private flushing;
    constructor(chart: AlertSyncChart, scope: () => DrawingScope | null, notify: (removed: number, restored: number) => void);
    private current;
    private follow;
    private report;
    edited(id: string): void;
    removed(id: string): void;
    history(): void;
    replaced(): void;
}
export declare function alertIdOfKey(key: string): string | undefined;
export interface AlertTagDrag {
    id: string;
    price: number;
    bound?: AlertBound;
}
export type AlertBound = 'lower' | 'upper';
export declare function alertBoundOfKey(key: string): AlertBound | undefined;
export declare function alertMarkerLines(alerts: readonly PriceAlert[], scope: AlertChartScope, now: number, tick: string | undefined, drag?: AlertTagDrag | null): OrderLineDraw[];
export declare function alertDropPrice(alert: PriceAlert | undefined, raw: number, tick: string | undefined): string | undefined;
export declare function alertDropTarget(alert: PriceAlert | undefined, raw: number, tick: string | undefined, bound: AlertBound | undefined): {
    target: PriceAlertTarget;
    price: string;
} | {
    refused: 'order';
} | undefined;
export {};
