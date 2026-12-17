// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ReactNode } from 'react';
import { type ChartKeymap } from './chart-keys';
export declare function ShortcutsPanel({ keymap, i18n, header, headClassName, onBusyChange, }: {
    keymap: Pick<ChartKeymap, 'bindings' | 'rebind'>;
    i18n: unknown;
    header?: ReactNode;
    headClassName?: string;
    onBusyChange?: (busy: boolean) => void;
}): import("react").JSX.Element;
