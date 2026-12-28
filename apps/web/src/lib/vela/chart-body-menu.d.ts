// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export interface MenuItem {
    id: string;
    label?: string;
    icon?: string;
    hint?: string;
    disabled?: boolean;
    separatorBefore?: boolean;
    [k: string]: unknown;
}
export declare const RESET_VIEW_ID = "reset-view";
export declare const REMOVE_DRAWINGS_ID = "remove-drawings";
export declare const REMOVE_INDICATORS_ID = "remove-indicators";
export declare const FVG_ACTION = "hoko-fvg-";
export declare const TOGGLE_PREFIX = "hoko-toggle:";
export interface BodyMenuToggle {
    id: string;
    label: string;
    icon: 'eye' | 'eye-off';
    run(): void;
}
export interface BodyMenuLayout {
    drawings: number;
    indicators: number;
    toggles: readonly BodyMenuToggle[];
    resetKey?: string | undefined;
    alertKey?: string | undefined;
}
export declare function arrangeBodyMenu(items: readonly MenuItem[], layout: BodyMenuLayout): MenuItem[];
export interface BodyMenuHost {
    owns(chart: unknown): boolean;
    layout(chart: unknown): BodyMenuLayout;
    removeDrawings(chart: unknown): void;
    askRemoveIndicators(chart: unknown): void;
}
export declare function retainBodyMenu(host: BodyMenuHost): () => void;
