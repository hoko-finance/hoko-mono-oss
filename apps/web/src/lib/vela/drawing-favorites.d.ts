// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface Point {
    x: number;
    y: number;
}
export interface Size {
    width: number;
    height: number;
}
export declare const BAR_MARGIN_PX = 8;
export declare function defaultBarPos(box: Size, bar: Size, below: number, toolbar?: LeftToolbar, vertical?: boolean): Point;
export interface LeftToolbar {
    top: number;
    right: number;
}
export declare function clampBarPos(pos: Point, box: Size, bar: Size, toolbar?: LeftToolbar): Point;
export declare const BAR_MIN_LENGTH_PX = 96;
export declare function barMaxLength(start: number | null, from: number, to: number): number;
export declare function shrinkableBar(bar: Size, vertical: boolean): Size;
export declare function storedBarPos(stored: unknown): Point | null;
export declare function favoritesBarShown(stored: unknown): boolean;
export declare function favoritesBarCollapsed(stored: unknown): boolean;
export declare function mergeFavoriteOrder(prev: readonly string[], next: readonly string[]): string[];
export declare function moveFavorite<T>(list: readonly T[], from: number, to: number): T[];
export declare function reorderTarget(centers: readonly number[], from: number, pointer: number): number;
