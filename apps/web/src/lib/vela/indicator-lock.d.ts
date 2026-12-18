// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const INDICATOR_LOCK_ATTR = "data-hoko-ind-locked";
export declare const LEGEND_CLOSE_CLASS = "vela-ind-close";
export declare function legendRowOf(target: EventTarget | null, root: Element): HTMLElement | null;
export interface IndicatorLockOptions {
    isLocked(): boolean;
    subscribe(cb: () => void): () => void;
    onBlocked(): void;
}
export declare function attachIndicatorLock(root: HTMLElement, opts: IndicatorLockOptions): () => void;
