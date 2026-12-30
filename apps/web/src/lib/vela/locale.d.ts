// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type VelaFormatters } from '@luxalgo/vela/plugin';
import { type Lang } from '@/i18n';
export declare function loadVelaLocale(lang?: Lang): Promise<void>;
export declare function velaLocale(): string;
export declare function velaMessages(): {
    readonly 'workspace.settings.symbolWatermark': string;
    readonly 'chart.axisButtons.percent': string;
    readonly 'widget.contextMenu.removeDrawings': string;
    readonly 'widget.contextMenu.removeIndicators': string;
    readonly 'widget.contextMenu.settings': string;
    readonly 'workspace.keys.fullscreen': string;
    readonly 'workspace.keys.resetView': string;
    readonly 'workspace.fullscreen.hint': string;
};
export declare function velaFormatters(locale?: string): Partial<VelaFormatters>;
