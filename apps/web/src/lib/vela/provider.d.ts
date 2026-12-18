// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type TradFiSession } from '@hoko/market-hours';
import { type Candle, type CandleInterval, type CandlePriceType, type ChartInterval, type RthDailyCandles } from '@hoko/schemas';
import type { DataProvider, OHLCV } from '@luxalgo/vela';
import type { LatestTick } from './rth-overlays';
import { type ChartTimeframe } from './timeframes';
export declare const VELA_TIMEFRAMES: readonly string[];
export declare const DAILY_ZONE = "Asia/Shanghai";
export declare const DAILY_ZONE_OFFSET_MS: number;
export declare function chartZone(tf: ChartTimeframe): string;
export declare function velaProviderName(exchange: string, simulated: boolean, priceType?: CandlePriceType): string;
export declare function toVelaTimeframe(tf: ChartTimeframe): string;
export declare function fromVelaTimeframe(tf: string): ChartTimeframe | undefined;
export declare function toOhlcv(c: Candle): OHLCV;
export interface FetchCandlesArgs {
    symbol: string;
    interval: ChartInterval;
    limit: number;
    before?: number;
}
export interface HokoVelaProviderOptions {
    name?: string;
    displayName?: string;
    fetchCandles: (args: FetchCandlesArgs) => Promise<Candle[]>;
    historyConcurrency?: () => number;
    historyPageRows?: number;
    pollMs: (symbol: string, interval: ChartInterval) => number;
    subscribeLive?: (symbol: string, interval: CandleInterval, onCandle: (c: Candle) => void) => () => void;
    onError?: (e: unknown, ctx: {
        symbol: string;
        interval: ChartTimeframe;
        initial: boolean;
        gap: boolean;
    }) => void;
    onLoaded?: (ctx: {
        symbol: string;
        interval: ChartTimeframe;
        initial: boolean;
    }) => void;
    symbolIcon?: (ticker: string) => string | undefined;
    directIntervals?: ReadonlySet<string>;
    schedule?: (fn: () => void, ms: number) => () => void;
    retryDelayMs?: (attempt: number) => number;
    now?: () => number;
    pollTimeoutMs?: number;
    fetchRthDaily?: (args: {
        symbol: string;
        limit: number;
        before?: number;
    }) => Promise<RthDailyCandles>;
}
export declare class RthBackfillPendingError extends Error {
    constructor();
}
export declare const DEFAULT_HISTORY_CONCURRENCY = 2;
export declare class HistoryGapError extends Error {
    readonly from: number;
    constructor(from: number);
}
export interface HokoVelaProvider extends DataProvider {
    setTick(symbol: string, tick: string): void;
    setSession(symbol: string, spec: TradFiSession | null): void;
    sessionOf(symbol: string): TradFiSession | null;
    latestTick(symbol: string): LatestTick | undefined;
    onLatestTick(fn: (symbol: string) => void): () => void;
}
export interface HistoryEdge {
    ts: number;
    bar?: Candle;
}
export interface PageFanOut {
    concurrency: () => number;
    yields: Map<string, number>;
    hint?: number;
}
export declare function createHokoVelaProvider(opts: HokoVelaProviderOptions): HokoVelaProvider;
