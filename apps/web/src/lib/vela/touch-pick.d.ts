// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface TouchPickSource {
    onCrosshairMove(cb: (e: {
        time: number | null;
        price: number | null;
        paneKind?: 'price' | 'study' | null;
    }) => void): () => void;
    onAxisLongPress(cb: (e: {
        axis: 'price' | 'time';
        x: number;
        y: number;
    }) => void): () => void;
    setExternalCrosshair(time: number | null, price?: number | null): unknown;
}
export interface TouchPick {
    price: number;
    time?: number;
}
export declare const LONG_PRESS_MS = 350;
export declare const LONG_PRESS_SLOP_PX = 8;
export interface TouchPickTracker {
    down(id: number, x: number, y: number, t: number, hovers?: boolean): void;
    move(id: number, x: number, y: number, t: number): void;
    crosshair(price: number | null, paneKind: 'price' | 'study' | null | undefined, t: number, time?: number | null): void;
    up(id: number, t: number): TouchPick | undefined;
    cancel(): void;
}
export declare function createTouchPickTracker(): TouchPickTracker;
export interface ExternalCrosshairTarget {
    setExternalCrosshair(time: number | null, price?: number | null): unknown;
}
export interface PinCrosshair {
    set(time: number | null): void;
    dispose(): void;
}
export declare function pinCrosshair(target: ExternalCrosshairTarget): PinCrosshair;
