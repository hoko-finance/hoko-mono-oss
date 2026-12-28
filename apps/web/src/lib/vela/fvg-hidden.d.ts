// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type Fvg, type FvgTimeframe } from './fvg';
type Gap = Pick<Fvg, 'side' | 'from'> & {
    tf: FvgTimeframe;
};
export declare function isFvgHidden(symbol: string, gap: Gap): boolean;
export declare function hideFvg(symbol: string, gap: Gap): void;
export declare function restoreFvgs(symbol: string): void;
export declare function onFvgHiddenChange(fn: () => void): () => void;
export declare function resetFvgHidden(): void;
export {};
