// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ChartInterval, ExchangeId, OptionCandlePriceType } from '@hoko/schemas';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { type ReactNode } from 'react';
import { type ThemeColors } from '@/lib/chart-theme';
export interface OptionVelaChartProps {
    exchange: ExchangeId;
    simulated: boolean;
    priceType: OptionCandlePriceType;
    symbol: string;
    tick: string | undefined;
    timeframe: ChartInterval;
    intervals: readonly ChartInterval[];
    colors: ThemeColors;
    onTimeframeChange: (tf: ChartInterval) => void;
    onStatus: (s: OptionChartStatus) => void;
    topbarStart?: ReactNode;
    topbarEnd?: ReactNode;
    onWorkspace?: (ws: VelaWorkspace | null) => void;
    compactTopbar?: boolean;
}
export type OptionChartStatus = 'loading' | 'ready' | 'empty' | 'error';
export declare function OptionVelaChart(props: OptionVelaChartProps): import("react").JSX.Element;
