// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { MessageKey } from '@/i18n';
import { type ProductBrand } from '@/lib/product-brand';
export declare const SYMBOL_WATERMARK_ATTR = "data-symbol-watermark";
export declare const DEMO_WATERMARK_ATTR = "data-demo-watermark";
export declare const WATERMARK_BRAND: string;
export declare const REPLAY_WATERMARK_SETTING = "watermark.replay";
export declare function watermarkText(vela: string, exchange?: string): string;
export declare function mountWatermarkBrand(box: HTMLElement, refit?: () => void, exchange?: string, demoText?: string, format?: (text: string) => string): boolean;
export declare function chartMarkLine(demoWatermark: boolean, brand?: ProductBrand, paperWatermark?: boolean): {
    text: MessageKey;
    on: boolean;
};
export declare function setDemoWatermark(box: HTMLElement, on: boolean): void;
export declare function setSymbolWatermark(box: HTMLElement, on: boolean): void;
interface WatermarkCell {
    setWatermarkVisible(visible: boolean): void;
}
export declare function bindSymbolWatermark(cell: WatermarkCell, box: HTMLElement, onToggle: (on: boolean) => void): (on: boolean) => void;
export {};
