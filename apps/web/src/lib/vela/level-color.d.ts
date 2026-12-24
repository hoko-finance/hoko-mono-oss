// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export declare const LEVEL_COLOR_ACTION_ID = "hoko-level-color";
export interface LevelledDoc {
    id: string;
    style: object;
    props?: Record<string, unknown>;
}
export declare function isLevelled(d: {
    props?: Record<string, unknown>;
}): boolean;
export declare function wantsLevelColor(d: {
    type: string;
    props?: Record<string, unknown>;
}): boolean;
export declare function levelColors(d: {
    props?: Record<string, unknown>;
}): string[];
export declare function levelColorPatch(d: LevelledDoc, color: string): Partial<{
    style: Record<string, unknown>;
    props: Record<string, unknown>;
}>;
export declare function underlineFill(colors: readonly string[]): string;
export declare function placeFirst(btn: HTMLElement): void;
export declare function ensureLevelColorAction(): void;
