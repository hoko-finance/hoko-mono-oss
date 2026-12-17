// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { ChartKeymap } from './chart-keys';
export declare function ShortcutsDialog({ keymap, i18n, onClose, }: {
    keymap: Pick<ChartKeymap, 'bindings' | 'rebind'>;
    i18n: unknown;
    onClose: () => void;
}): import("react").JSX.Element;
