// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
type Axis = 'x' | 'y' | 'xy';
export declare function clampTop(top: number, height: number, room: number): number;
type Side = 'above' | 'below';
type Box = {
    x: number;
    y: number;
    w: number;
    h: number;
};
export type Placement = {
    left: number;
    top?: number;
    bottom?: number;
    maxHeight?: number;
};
export declare function roomsBeside(bar: Box, hostH: number): Record<Side, number>;
export declare function firstSideOf(style: {
    bottom: string;
    maxHeight: string;
}, rooms: Record<Side, number>): Side;
export declare function placeBesideBar(o: {
    hostW: number;
    hostH: number;
    w: number;
    h: number;
    bar: Box;
    first: Side;
}): Placement;
export declare function resizedSize(start: {
    w: number;
    h: number;
}, dx: number, dy: number, axis: Axis, max: {
    w: number;
    h: number;
}): {
    w: number;
    h: number;
};
export declare function enhanceDrawingSettings(root: HTMLElement): () => void;
export {};
