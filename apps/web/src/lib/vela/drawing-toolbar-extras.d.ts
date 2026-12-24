// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type ReactNode } from 'react';
import type { ChartVisibility } from './chart-visibility';
export declare function DrawingToolbarExtras({ visibility, refocus, hideShortcut, trading, activity, }: {
    visibility: ChartVisibility;
    activity?: {
        open: boolean;
        onToggle: () => void;
    } | undefined;
    trading?: boolean;
    hideShortcut?: string | undefined;
    refocus: () => void;
}): import("react").JSX.Element;
export declare function MagnetSnapRow(): import("react").JSX.Element;
export declare function useCellTooltip(tip: string | (() => Node)): import("react").RefObject<HTMLDivElement | null>;
export declare function ToolbarCell({ icon, label, tip, active, disabled, onIcon, }: {
    icon: string | ReactNode;
    label: string;
    tip?: string;
    active?: boolean;
    disabled?: boolean;
    onIcon: () => void;
}): import("react").JSX.Element;
export declare function ToolbarMenuCell({ icon, label, tip, active, disabled, menuLabel, onIcon, children, onCloseMenu, }: {
    icon: string | ReactNode;
    label: string;
    tip?: string;
    active?: boolean;
    disabled?: boolean;
    menuLabel: string;
    onIcon: () => void;
    children: ReactNode;
    onCloseMenu?: () => void;
}): import("react").JSX.Element;
