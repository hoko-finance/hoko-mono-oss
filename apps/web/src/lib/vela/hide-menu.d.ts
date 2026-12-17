// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { KeyBindingDescriptor } from '@luxalgo/vela/ui';
import { type PerpHideOption } from '@/stores/ui';
import type { ChartVisibility, KindState, VisibilityKind } from './chart-visibility';
export interface HideState {
    readonly drawings: KindState;
    readonly indicators: KindState;
    readonly tradingHidden: boolean | null;
}
export interface HideTargets {
    set(kind: VisibilityKind, visible: boolean): void;
    setTradingHidden?(hidden: boolean): void;
}
export declare function hideChecked(option: PerpHideOption, s: HideState): boolean;
export declare function hideActive(option: PerpHideOption, s: HideState): boolean;
export declare function hideDisabled(option: PerpHideOption, s: HideState): boolean;
export declare function applyHide(option: PerpHideOption, hide: boolean, to: HideTargets): void;
export declare function toggleHideItem(option: PerpHideOption, s: HideState, to: HideTargets): void;
export declare function toggleHideIcon(option: PerpHideOption, s: HideState, to: HideTargets): void;
export declare function hideOptionsFor(trading: boolean): readonly PerpHideOption[];
export declare function hideStateOf(visibility: ChartVisibility, trading?: boolean): HideState;
export declare function hideTargetsOf(visibility: ChartVisibility, trading?: boolean): HideTargets;
export declare const lastHideOption: (trading?: boolean) => PerpHideOption;
export declare function runLastHide(visibility: ChartVisibility, trading?: boolean): void;
export declare function runHideItem(visibility: ChartVisibility, option: PerpHideOption, trading?: boolean): void;
export declare const HIDE_KEY_ID = "hoko.hide-toggle";
export declare const HIDE_KEY = "mod+alt+h";
export interface HideKeymap {
    register(desc: KeyBindingDescriptor): () => void;
}
export declare function registerHideKey(keymap: HideKeymap, run: () => void): () => void;
export declare const HIDE_OPTION_LABEL: Record<PerpHideOption, () => string>;
