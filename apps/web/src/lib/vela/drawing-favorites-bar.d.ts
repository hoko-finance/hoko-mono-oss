// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { type Point } from './drawing-favorites';
type Chart = VelaWorkspace['chart'];
type DrawingTypeKey = NonNullable<ReturnType<Chart['drawings']['getTool']>>;
export declare function knownDrawingTypes(types: readonly string[]): DrawingTypeKey[];
export declare function DrawingFavoritesBar({ chart, favorites, pos, onMove, onReorder, vertical, collapsed, onCollapsedChange, }: {
    chart: Chart;
    favorites: readonly string[];
    pos: unknown;
    onMove: (pos: Point) => void;
    onReorder?: (types: string[]) => void;
    vertical?: boolean;
    collapsed?: boolean;
    onCollapsedChange?: (collapsed: boolean) => void;
}): import("react").JSX.Element;
export {};
