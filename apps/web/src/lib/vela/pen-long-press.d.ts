// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
interface PenWorkspace {
    cells(): readonly {
        readonly chart: unknown;
    }[];
}
export declare function penHoldsCrosshair(e: PointerEvent): boolean;
export declare function attachPenLongPress(root: HTMLElement, ws: PenWorkspace): () => void;
export {};
