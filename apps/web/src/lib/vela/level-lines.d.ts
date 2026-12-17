// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type CompactOpts, type PriceLevel } from '@/lib/chart-overlays';
import type { OrderLineDraw } from './order-layer';
export declare function isLayerLevel(lv: PriceLevel): boolean;
export declare function levelLineDraws(levels: readonly PriceLevel[], tick: string | undefined, base: string | undefined, opts?: CompactOpts): OrderLineDraw[];
export declare function labelTone(lv: PriceLevel): {
    labelTone?: 'up' | 'down';
};
