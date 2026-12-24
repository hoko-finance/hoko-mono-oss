// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const WEBGL_RESTORE_WAIT_MS = 2000;
interface WorkspaceLike {
    root: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
    cells(): readonly {
        chart: unknown;
    }[];
}
type Deps = {
    setTimeout?: (fn: () => void, ms: number) => unknown;
    clearTimeout?: (id: unknown) => void;
};
export declare function installWebglFallback(ws: WorkspaceLike, deps?: Deps): () => void;
export {};
