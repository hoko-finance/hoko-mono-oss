// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ResolvedBinding } from '@luxalgo/vela/ui';
import { type ChartKeymap, type ShortcutOverrides } from './chart-keys';
export type ChordProblem = {
    kind: 'chart' | 'browser' | 'system' | 'swallowed';
    spec: string;
} | {
    kind: 'locked' | 'conflict';
    spec: string;
    with: ResolvedBinding[];
};
export declare function checkChord(bindings: readonly ResolvedBinding[], id: string, spec: string, mac: boolean): ChordProblem | null;
export declare function problemText(p: ChordProblem, mac: boolean): string;
export declare function withChord(overrides: ShortcutOverrides, keymap: Pick<ChartKeymap, 'rebind' | 'bindings'>, id: string, keys: readonly string[], mac: boolean, take?: readonly ResolvedBinding[], spec?: string): ShortcutOverrides;
export declare function useChordRecorder(opts: {
    active: boolean;
    mac: boolean;
    onChord: (spec: string) => void;
    onCancel: () => void;
    onSwallowed?: (spec: string) => void;
    onHeld?: (spec: string | null) => void;
}): void;
