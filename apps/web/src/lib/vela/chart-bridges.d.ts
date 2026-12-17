// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ChartShortcuts } from './chart-shortcuts';
import type { ChartVisibility } from './chart-visibility';
export interface ChartBridges {
    visibility: ChartVisibility;
    shortcuts: ChartShortcuts;
}
export declare function publishChartBridges(bridges: ChartBridges): () => void;
export declare function useMountedChartBridges(): ChartBridges | null;
