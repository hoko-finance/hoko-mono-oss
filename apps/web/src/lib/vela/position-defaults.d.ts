// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ResolvedLossFill } from '@/lib/trade-prefs';
export interface PositionDefaultProps {
    accountBalance: number;
    riskPercent: number;
}
export declare function positionDefaultProps(fill: ResolvedLossFill, lossAmount: number, equity: number | undefined): PositionDefaultProps | undefined;
export interface DefaultsChart {
    on(event: 'drawing:defaults', cb: (e: {
        type: string;
    }) => void): () => void;
    readonly drawings: {
        toolDefaults(): Record<string, unknown>;
        setToolDefaults(map: Record<string, unknown>): unknown;
    };
}
export declare function applyPositionDefaults(chart: DefaultsChart, props: PositionDefaultProps): void;
export declare function bindPositionDefaults(ws: {
    cells(): readonly {
        readonly id: string;
        readonly chart: DefaultsChart;
    }[];
    on(event: 'cell:created', cb: () => void): () => void;
}, current: () => PositionDefaultProps | undefined): {
    refresh(): void;
    dispose(): void;
};
