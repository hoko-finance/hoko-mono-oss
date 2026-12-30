// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface AxisRect {
    left: number;
    right: number;
    top: number;
    dataWidth: number;
    paneTop: number;
    paneBottom: number;
}
export declare const AXIS_PLUS_HALF_PX = 8;
export declare const PLUS_TOUCH_PAD_PX = 6;
export declare const AXIS_PLUS_GAP_PX = 2;
export interface PlusAvoidRow {
    labelY: number;
    labelX0: number;
    labelX1: number;
    closeX0?: number;
    closeX1?: number;
    buttons?: readonly {
        x0: number;
        x1: number;
    }[];
}
export declare function crosshairPlusAt(r: AxisRect, clientX: number, clientY: number, avoid: {
    rows: readonly PlusAvoidRow[];
    labelH: number;
    pad?: number;
}): {
    x: number;
    y: number;
    onAxis: boolean;
} | undefined;
