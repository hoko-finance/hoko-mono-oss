// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const COMPACT_ENTER_PX = 640;
export declare const COMPACT_EXIT_PX = 680;
export declare function nextNarrow(prev: boolean, width: number): boolean;
export declare function watchNarrowCell(host: HTMLElement, onChange: (narrow: boolean) => void, Observer?: typeof ResizeObserver | undefined): () => void;
export interface TouchEnv {
    maxTouchPoints: number;
    matchMedia(query: string): {
        matches: boolean;
    };
    screen: {
        width: number;
        height: number;
    };
}
export declare const COARSE_POINTER_QUERY = "(any-pointer: coarse)";
export declare const TABLET_MAX_SCREEN_PX = 1400;
export declare function isTouchCapable(env?: TouchEnv | undefined): boolean;
export declare function isTouchTablet(env?: TouchEnv | undefined): boolean;
export declare function useTouchTablet(): boolean;
export declare function compactTagsOf(s: {
    sheet: boolean;
    touchTablet: boolean;
    mainNarrow: boolean;
}): boolean;
