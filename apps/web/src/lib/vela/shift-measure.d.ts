// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
type MeasureMode = 'measure' | 'eraser' | null;
export interface ShiftMeasureDrawings {
    readonly supported: boolean;
    getTool(): string | null;
    getMode(): MeasureMode;
    setMode(mode: MeasureMode): void;
}
export interface ShiftMeasureRenderer {
    get(feature: string): unknown;
    set(feature: string, value?: unknown): unknown;
}
type OnModeChange = (cb: (mode: MeasureMode) => void) => () => void;
export declare function attachShiftMeasure(box: HTMLElement, drawings: ShiftMeasureDrawings, renderer: ShiftMeasureRenderer, onModeChange: OnModeChange): () => void;
export {};
