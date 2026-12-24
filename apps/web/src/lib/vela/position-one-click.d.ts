// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type StopPct } from '@/lib/perp-loss-sizing';
import { type PositionSide } from './position-rr-levels';
export declare const POSITION_DEFAULT_WIDTH_PX = 150;
export declare const ONE_CLICK_FALLBACK_BARS = 20;
export interface OneClickRisk {
    stopPct: StopPct;
    leverage: number;
    rewardRisk: number;
}
export declare function oneClickLevels(entry: number, side: PositionSide, risk: OneClickRisk): {
    stop: number;
    target: number;
} | undefined;
export declare function oneClickEndTime(time: number, barMs: number, pxPerBar: number | undefined): number;
interface ClickEvent {
    time: number | null;
    price: number | null;
    paneKind: string | null;
}
export interface OneClickChart {
    readonly market: {
        readonly timeframe?: string | null;
    };
    readonly renderer: {
        onClick(cb: (e: ClickEvent) => void): () => void;
        get(feature: string): unknown;
        set(feature: string, value: unknown): void;
    };
    on(event: 'drawing:tool', cb: (e: unknown) => void): () => void;
}
export interface ClickCoords {
    readonly barCount: number;
    xToLogical(x: number): number;
    logicalToTime(logical: number): number;
}
export declare function futureTimeAt(coords: ClickCoords | undefined, x: number | undefined): number | undefined;
export declare function oneClickArmed(): boolean;
export declare function cancelOneClick(): void;
export declare function armOneClick(chart: OneClickChart, place: (p: {
    price: number;
    time: number;
    endTime: number;
}) => void, onEnd?: () => void): () => void;
export interface PositionOneClickRisk {
    stopPct: StopPct;
    rewardRisk: number;
    leverage: {
        long: number;
        short: number;
    };
}
export interface PlaceChart extends OneClickChart {
    readonly drawings: {
        add(type: string, init: object): unknown;
    };
}
export declare function placePositionTemplate(chart: PlaceChart, type: string, settings: {
    props?: Record<string, unknown>;
}, risk: PositionOneClickRisk | undefined): boolean;
export {};
