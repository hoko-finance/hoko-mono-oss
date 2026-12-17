// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type LocalizationOptions } from '@luxalgo/vela/plugin';
export declare const INTERNAL_INDICATOR_NAMES: ReadonlySet<string>;
export declare const HIDDEN_LIBRARY_TITLES: readonly [import("@luxalgo/vela").MessageDescriptor, import("@luxalgo/vela").MessageDescriptor];
export declare function hiddenLibraryTitles(options: LocalizationOptions): ReadonlySet<string>;
export declare function withCount(text: string, count: number): string;
export declare function foldIndicatorPicker(root: HTMLElement, hiddenLibrary?: ReadonlySet<string>): () => void;
