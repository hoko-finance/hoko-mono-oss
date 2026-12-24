// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { type BodyMenuToggle } from './chart-body-menu';
import type { ChartVisibility } from './chart-visibility';
export declare function hasFillHistory(q: {
    isSuccess: boolean;
    data?: {
        fills: readonly unknown[];
        everFilled?: boolean;
    } | undefined;
}): boolean | undefined;
export declare function bodyMenuToggles(state: {
    chart?: boolean | undefined;
    quickTrade: {
        available: boolean;
        enabled: boolean;
        minimized: boolean;
    };
    fills: {
        shown: boolean;
        tradingHidden: boolean;
        any?: boolean | undefined;
    };
    drawings: 'empty' | 'shown' | 'hidden';
}): Omit<BodyMenuToggle, 'run'>[];
export declare function chartShownOf(chart: unknown): boolean | undefined;
export declare function setChartShown(cell: unknown, chart: unknown, shown: boolean): void;
export declare function ChartBodyMenu({ ws, visibility, refocus, quickTrade, hasFills, }: {
    ws: VelaWorkspace;
    visibility: ChartVisibility | ((chart: unknown) => ChartVisibility | undefined);
    refocus: () => void;
    quickTrade: () => boolean;
    hasFills: (chart: unknown) => boolean | undefined;
}): import("react").JSX.Element;
