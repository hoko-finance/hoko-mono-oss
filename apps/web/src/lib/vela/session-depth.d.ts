// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type TradFiSession } from '@hoko/market-hours';
import { type TimeframeSpec } from './timeframes';
export declare const RTH_PAGE_ROWS = 100;
export declare const RTH_MAX_REQUESTS = 40;
export declare const RTH_FETCH_CONCURRENCY = 2;
export declare const RTH_MAX_PAGES = 40;
export declare const RTH_DEFAULT_WANT = 200;
export declare function rthAffordableBars(tf: TimeframeSpec, spec: TradFiSession): number;
export declare function rthLoadDepth(tf: TimeframeSpec, spec: TradFiSession, nativeDepth?: number, want?: number): number;
export declare function sessionLoadDepth(tf: TimeframeSpec, tradFi: TradFiSession | null | undefined, session: string | undefined, nativeDepth?: number, want?: number): number;
