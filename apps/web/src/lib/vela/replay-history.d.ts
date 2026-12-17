// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { Fill, PerpReplayLot } from '@hoko/schemas';
import type { NativeIndicatorOutput, OHLCV } from '@luxalgo/vela';
import { type OverlayInput } from './overlay';
export declare const REPLAY_LEDGER_ENABLED = false;
export interface LedgerPosition {
    side: 'long' | 'short';
    marginMode: 'cross' | 'isolated';
    qty: number;
    knownQty: number;
    avgPrice: number | undefined;
}
export interface LedgerSegment extends LedgerPosition {
    from: number;
    to: number;
    open: boolean;
}
export declare function ledgerSegments(lots: readonly PerpReplayLot[], at: number): LedgerSegment[];
export declare function ledgerPositionsAt(lots: readonly PerpReplayLot[], at: number): LedgerPosition[];
export interface ReplayHistoryInput extends Pick<OverlayInput, 'timeframe' | 'tick' | 'rth'> {
    colors: OverlayInput['colors'] & {
        card: string;
    };
    fills: readonly Fill[] | undefined;
    fillsTruncated: boolean;
    lots: readonly PerpReplayLot[] | undefined;
    lotsTruncated: boolean;
    ledgerStartTs: number | undefined;
    errors?: readonly string[];
}
export declare function buildReplayHistory(bars: readonly OHLCV[], input: ReplayHistoryInput, viewport?: {
    from: number;
    to: number;
}): Pick<NativeIndicatorOutput, 'lines' | 'labels'>;
