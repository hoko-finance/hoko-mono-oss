// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type TradFiSession } from '@hoko/market-hours';
export type VelaMarketStatus = 'open' | 'pre' | 'post' | 'extended' | 'overnight' | 'closed' | 'holiday';
export declare function marketStatusAt(spec: TradFiSession, now: number): VelaMarketStatus;
export interface MarketBadgeCell {
    readonly chart: {
        readonly market: {
            readonly symbol?: string;
        };
        on(event: 'market:changed', fn: () => void): () => void;
    };
}
export interface MarketBadgeOptions {
    clockOf(symbol: string): TradFiSession | null;
    now?: () => number;
}
export declare function attachMarketBadge(cell: MarketBadgeCell, opts: MarketBadgeOptions): () => void;
