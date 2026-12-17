// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type CandleColors } from '@/lib/chart-up-down';
export interface VelaConfigPort {
    getConfig(): unknown;
    applyConfig(config: unknown): unknown;
    onConfigChanged(cb: () => void): () => void;
}
export interface VelaCandleColorSync {
    apply(colors: CandleColors, before?: () => void): void;
    dispose(): void;
}
export declare function velaCandleConfig(c: CandleColors): {
    candles: {
        upColor: string;
        downColor: string;
        borderUpColor: string;
        borderDownColor: string;
        wickUpColor: string;
        wickDownColor: string;
    };
    bars: {
        upColor: string;
        downColor: string;
    };
};
export declare const CROSSHAIR_CHIP = "#595959";
export declare const CROSSHAIR_CONFIG: {
    readonly opacity: 1;
    readonly labelBackground: "#595959";
};
export declare function readVelaCandles(config: unknown): {
    up: unknown;
    down: unknown;
    borderUp: unknown;
    borderDown: unknown;
    wickUp: unknown;
    wickDown: unknown;
    barsUp: unknown;
    barsDown: unknown;
};
export declare function bindVelaCandleColors(port: VelaConfigPort, onEdit: (colors: CandleColors) => void): VelaCandleColorSync;
export declare function applyCandleColorsAll(syncs: readonly VelaCandleColorSync[], colors: CandleColors, before?: () => void): void;
