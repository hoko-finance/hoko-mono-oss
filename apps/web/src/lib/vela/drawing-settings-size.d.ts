// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
type Axis = 'x' | 'y' | 'xy';
export declare function clampTop(top: number, height: number, room: number): number;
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
