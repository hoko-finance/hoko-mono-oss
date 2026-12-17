// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ViewStorage } from '../chart-view-state';
export interface LegendFoldOptions {
    key?: string;
    storage?: ViewStorage | null;
}
export declare function foldIndicatorLegend(cell: unknown, opts?: LegendFoldOptions): boolean;
