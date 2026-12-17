// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ShowOnBand } from './drawing-menu-target';
export declare const BAND_FROM_MS: Readonly<Record<ShowOnBand, number>>;
export declare function defaultShowOn(barMs: number): ShowOnBand[] | undefined;
export declare function velaTimeframeMs(vtf: string | undefined): number;
export interface ShowOnCellChart {
    market: {
        timeframe?: string | undefined;
    };
    drawings: object;
    on(event: 'drawing:created', fn: (e: {
        id: string;
    }) => void): () => void;
}
export interface DefaultShowOnOptions {
    syncBusy(): boolean;
    peers(drawingId: string): [object, string][];
}
export declare function attachDefaultShowOn(chart: ShowOnCellChart, opts: DefaultShowOnOptions): () => void;
