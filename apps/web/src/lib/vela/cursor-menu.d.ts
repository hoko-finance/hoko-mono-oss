// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type CursorMode } from '@/stores/ui';
import type { CursorSlot } from './cursor-mode';
export declare function CursorGlyph({ mode, size, }: {
    mode: CursorMode;
    size?: number;
}): import("react").JSX.Element;
export declare function CursorButton({ slot, refocus, }: {
    slot: CursorSlot;
    refocus: () => void;
}): import("react").JSX.Element;
export declare function ValuesTooltipSettingsDialog({ onClose, }: {
    onClose: () => void;
}): import("react").JSX.Element;
