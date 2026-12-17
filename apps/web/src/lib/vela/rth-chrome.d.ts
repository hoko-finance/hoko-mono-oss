// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type TradFiSession } from '@hoko/market-hours';
import { type LatestTick, type OffSessionPhase } from './rth-overlays';
interface Bar {
    time: number;
    close: number;
}
interface Scene {
    bars: Bar[];
    showCountdown: boolean;
    showPriceLabel: boolean;
    candlesHidden?: boolean;
    variableDuration?: boolean;
}
interface Coords {
    barInterval: number;
    priceToY(price: number, scale: unknown, bounds: PaneBounds): number;
}
interface PaneBounds {
    top: number;
    height: number;
}
interface Pane {
    scale: unknown;
    bounds: PaneBounds;
    collapsed?: boolean;
}
interface Slot {
    top: number;
    height: number;
}
type DrawFn = (ctx: CanvasRenderingContext2D, scene: Scene, coords: Coords, theme: unknown, dataW: number, pane: Pane | undefined) => void;
type SlotFn = (scene: Scene, coords: Coords, pane: Pane) => Slot | null;
export interface RendererPortInternals {
    chrome?: {
        drawPriceLineAndCountdown?: DrawFn;
        priceChipSlot?: SlotFn;
    };
    scheduler?: {
        invalidate(level: number): void;
    } | null;
}
export interface RthChromeCell {
    readonly chart: {
        readonly market: {
            readonly symbol?: string;
            readonly timeframe?: string;
            readonly session?: string;
        };
    };
}
export interface RthChromeOptions {
    specOf(symbol: string): TradFiSession | null;
    clockOf?(symbol: string): TradFiSession | null;
    latestOf(ticker: string): LatestTick | undefined;
    onLatest(fn: (ticker: string) => void): () => void;
    tick(): string | undefined;
    suspended?(): boolean;
    now?: () => number;
}
export declare const OFF_SESSION_COLORS: Record<OffSessionPhase, string>;
export declare function attachRthChrome(cell: RthChromeCell, opts: RthChromeOptions): () => void;
export {};
