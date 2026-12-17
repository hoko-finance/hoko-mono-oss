// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ChartTimeframe } from './timeframes';
export interface ActiveCellSnapshot {
    readonly cell: string;
    readonly timeframe: ChartTimeframe | null;
}
export interface TimeframeRoute {
    main(tf: ChartTimeframe): void;
    cell(id: string, tf: ChartTimeframe): void;
}
export declare class ActiveCellTimeframes {
    private active;
    private readonly tfs;
    private snap;
    private readonly listeners;
    setActive(id: string): void;
    cellChanged(id: string, tf: ChartTimeframe): void;
    cellGone(id: string): void;
    reset(): void;
    select(tf: ChartTimeframe, route: TimeframeRoute): void;
    readonly subscribe: (cb: () => void) => (() => void);
    readonly snapshot: () => ActiveCellSnapshot;
    private refresh;
}
export declare function pickerTimeframe(snap: ActiveCellSnapshot, pageTimeframe: ChartTimeframe): ChartTimeframe;
