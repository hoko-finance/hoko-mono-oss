// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
export type ShortcutOverrides = Readonly<Record<string, readonly string[]>>;
export declare const MODIFIERS: readonly ['mod', 'ctrl', 'meta', 'alt', 'shift'];
export type Modifier = (typeof MODIFIERS)[number];
export declare const NAMED_KEYS: Set<string>;
export declare function isChordSpec(spec: unknown): spec is string;
export declare function resolveShortcutOverrides(stored: unknown): ShortcutOverrides;
export declare function sameShortcutOverrides(a: ShortcutOverrides, b: ShortcutOverrides): boolean;
