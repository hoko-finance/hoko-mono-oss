// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type TradFiSession } from '@hoko/market-hours';
import { type CandlePriceType, type ExchangeId, type Fill } from '@hoko/schemas';
import { type ReactNode } from 'react';
import type { PriceLevel } from '@/lib/chart-overlays';
import { type ThemeColors } from '@/lib/chart-theme';
import { type BidAskShown } from './bid-ask';
import { type LayoutDoc, type LayoutSync } from './chart-layout-sync';
import type { ChartShortcuts } from './chart-shortcuts';
import type { ChartVisibility } from './chart-visibility';
import { type OrderDragCallbacks } from './order-interaction';
import { type OrderLineDraw } from './order-layer';
import { type PositionDefaultProps } from './position-defaults';
import { type PositionOneClickRisk } from './position-one-click';
import { type PositionOrderEntry } from './position-order-menu';
export interface LineActionCallbacks {
    close: (key: string) => void;
    button: (key: string, id: string, ref?: number) => void;
    hover: (key: string | undefined, anchor?: LabelAnchor) => void;
    labelHover?: (key: string | undefined, anchor?: LabelAnchor, ref?: number) => void;
    tap?: (key: string, anchor: LabelAnchor) => void;
    buttonDrag?: OrderDragCallbacks['buttonDrag'];
    buttonTitle?: (key: string, id: string) => string | undefined;
    buttonHover?: (key: string | undefined, id: string | undefined) => void;
    drag?: {
        start: (key: string) => void;
        move: (key: string, price: number, pricePerPx?: number) => void;
        end: (key: string, price: number, ref: number | undefined, pricePerPx?: number) => void;
    };
    lineTitle?: (key: string) => string | undefined;
    openEditor?: {
        can: (key: string) => boolean;
        open: (key: string) => void;
    };
}
export interface LabelAnchor {
    left: number;
    right: number;
    top: number;
    bottom: number;
}
import { type SessionMode } from './chart-session';
import { type PickOrder, type PickSizeText, type PriceBand } from './pick-orders';
import { type ChartReplay } from './replay';
import { type ReplayHistoryInput } from './replay-history';
import { type ChartGrid } from './split-layout';
import { type ChartTimeframe } from './timeframes';
export interface PerpVelaChartProps {
    exchange: ExchangeId;
    simulated: boolean;
    priceType: CandlePriceType;
    symbol: string;
    tick: string | undefined;
    tradFiSession: TradFiSession | null;
    session?: SessionMode;
    onSessionChange?: (v: SessionMode) => void;
    timeframe: ChartTimeframe;
    onTimeframeChange: (v: ChartTimeframe) => void;
    priceStyle: string;
    onPriceStyleChange: (style: string) => void;
    fills: readonly Fill[];
    hasFills?: boolean | undefined;
    levels: readonly PriceLevel[];
    highLow: boolean;
    symbolWatermark: boolean;
    onSymbolWatermarkChange: (on: boolean) => void;
    bidAskLabels?: boolean;
    bidAskLines?: boolean;
    onBidAskChange?: (shown: BidAskShown) => void;
    demoWatermark?: boolean;
    paperWatermark?: boolean;
    colors: ThemeColors;
    onStatus: (s: 'loading' | 'ready' | 'error') => void;
    onNeedsReload?: () => void;
    onHistoryEdge?: (oldest: number | null) => void;
    topbarStart?: (timeframe: ChartTimeframe, onChange: (tf: ChartTimeframe) => void) => ReactNode;
    visibility?: ChartVisibility;
    shortcuts?: ChartShortcuts;
    orderLines?: readonly OrderLineDraw[];
    orderDrag?: OrderDragCallbacks;
    lineActions?: LineActionCallbacks;
    onPickPrice?: (order: PickOrder, price: number, touch: boolean, ref: number | undefined) => void;
    pickSizeText?: PickSizeText;
    pickPriceBand?: PriceBand;
    positionOrder?: PositionOrderEntry;
    positionDefaults?: PositionDefaultProps | undefined;
    positionOneClick?: PositionOneClickRisk | undefined;
    touchLayout?: boolean;
    compactTags?: boolean;
    onMainNarrowChange?: (narrow: boolean) => void;
    rotatedFrame?: boolean;
    touchBarHidden?: boolean;
    axisCorner?: {
        tall: boolean;
        onToggle: () => void;
    };
    replay?: ChartReplay;
    replayHistory?: ReplayHistoryData;
    layout?: ChartGrid;
    layoutDoc?: LayoutDoc;
    onLayoutDocChange?: (doc: LayoutDoc) => void;
    layoutSync?: LayoutSync;
}
export type ReplayHistoryData = Omit<ReplayHistoryInput, 'timeframe' | 'tick' | 'colors'>;
export declare function PerpVelaChart(props: PerpVelaChartProps): import("react").JSX.Element;
