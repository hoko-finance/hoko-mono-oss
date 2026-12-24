// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type SavedPaneHeights, type ViewStorage } from '../chart-view-state';
interface PaneLike {
    id: string;
    kind: 'price' | 'study';
    heightWeight?: number;
    indicators: ReadonlyArray<{
        id: string;
    }>;
}
export interface PaneHeightsChart {
    indicators(): ReadonlyArray<{
        id: string;
        nativeType?: string;
    }>;
    panes: {
        list(): readonly PaneLike[];
        setHeightWeight(paneId: string, weight: number): unknown;
    };
    on(event: 'pane:changed', cb: () => void): () => void;
}
export declare function paneHeightsOf(chart: PaneHeightsChart): SavedPaneHeights | null;
export declare function heightTargets(saved: SavedPaneHeights, chart: PaneHeightsChart): {
    targets: Array<[paneId: string, weight: number]>;
    unmatched: SavedPaneHeights['studies'];
};
export type PaneActionFeed = (cb: (action: {
    type: string;
}) => void) => () => void;
export declare function paneActionsOf(chart: unknown): PaneActionFeed | undefined;
export interface PaneHeightsMemory {
    again(): void;
    dispose(): void;
}
export declare function rememberPaneHeights(chart: PaneHeightsChart, key: string, opts?: {
    actions?: PaneActionFeed | undefined;
    storage?: ViewStorage | null;
    windowMs?: number;
    now?: () => number;
}): PaneHeightsMemory;
export {};
