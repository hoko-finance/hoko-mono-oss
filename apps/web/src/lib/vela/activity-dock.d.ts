// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const STAGE_CLASS = "vela-ws-grid";
export declare const ATTRIBUTION_CLASS = "vela-attribution";
export declare const CELL_CLASS = "vela-cell";
export declare const SPLITTER_CLASS = "vela-ws-splitter";
export declare const COVERED_ATTR = "data-hoko-covered";
export interface ChartActivity {
    button: {
        open: boolean;
        onToggle: () => void;
    } | undefined;
    onStage: (stage: HTMLElement | null) => void;
}
export declare const DOCK_GAP = 8;
export declare const DOCK_GAP_BOTTOM: number;
export declare const DOCK_MIN_HEIGHT = 160;
export declare function findChartStage(box: ParentNode): HTMLElement | null;
export declare function dockMaxHeight(stageHeight: number): number;
export declare function dockHeight(stageHeight: number, wanted: number | null): number;
export interface DockBox {
    left: number;
    top: number;
    width: number;
    height: number;
}
export interface Dock extends DockBox {
    maxHeight: number;
}
type Rect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;
export declare function dockBox(stage: Rect, frame: Rect, wanted: number | null): DockBox | null;
export declare function liftAttribution(stage: HTMLElement, coverTop: number | null): void;
export declare function useActivityDock(stage: HTMLElement | null, frame: HTMLElement | null, wanted: number | null): Dock | null;
export {};
