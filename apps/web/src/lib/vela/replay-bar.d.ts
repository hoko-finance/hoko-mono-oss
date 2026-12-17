// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ChartReplay } from './replay';
export declare function ReplayBar({ replay, formatTime, }: {
    replay: ChartReplay;
    formatTime: (ms: number) => string;
}): import("react").JSX.Element;
export declare function ReplayPickShade({ replay, box, cell, }: {
    replay: ChartReplay;
    box: HTMLElement;
    cell?: HTMLElement | null;
}): import("react").JSX.Element | null;
export declare function ReplayLoadCover({ replay, box, strip, cell, }: {
    replay: ChartReplay;
    box: HTMLElement;
    strip: HTMLElement | null;
    cell?: HTMLElement | null;
}): import("react").JSX.Element | null;
