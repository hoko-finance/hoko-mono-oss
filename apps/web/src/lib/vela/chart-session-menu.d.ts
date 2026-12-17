// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { SessionMode } from './chart-session';
export declare const DESKTOP_TIME_AXIS_PX = 26;
export declare const DEFAULT_SCALE_GUTTER_PX = 64;
export declare const SCALE_GUTTER_VAR = "--vela-scale-gutter";
export interface CornerBox {
    right: number;
    bottom: number;
    width: number;
    hidden: boolean;
}
export declare function ChartSessionMenu({ value, futures, onChange, variant, locked, cellHost, }: {
    value: SessionMode;
    futures: boolean;
    onChange: (v: SessionMode) => void;
    variant: 'corner' | 'toolbar';
    locked?: boolean;
    cellHost?: () => HTMLElement | null;
}): import("react").JSX.Element;
