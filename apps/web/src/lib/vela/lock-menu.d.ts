// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type PerpLockOption } from '@/stores/ui';
import type { ChartVisibility, KindState, LockState } from './chart-visibility';
export interface LockMenuState {
    readonly drawings: LockState;
    readonly indicators: KindState;
    readonly indicatorsLocked: boolean;
}
export interface LockTargets {
    lockDrawings(locked: boolean): void;
    lockIndicators(locked: boolean): void;
}
export declare function lockChecked(option: PerpLockOption, s: LockMenuState): boolean;
export declare function lockActive(option: PerpLockOption, s: LockMenuState): boolean;
export declare function lockDisabled(option: PerpLockOption, s: LockMenuState): boolean;
export declare function applyLock(option: PerpLockOption, locked: boolean, to: LockTargets): void;
export declare function toggleLockItem(option: PerpLockOption, s: LockMenuState, to: LockTargets): void;
export declare function toggleLockIcon(option: PerpLockOption, s: LockMenuState, to: LockTargets): void;
export declare function lockStateOf(visibility: ChartVisibility): LockMenuState;
export declare function lockTargetsOf(visibility: ChartVisibility): LockTargets;
export declare const lastLockOption: () => PerpLockOption;
export declare function runLastLock(visibility: ChartVisibility): void;
export declare function runLockItem(visibility: ChartVisibility, option: PerpLockOption): void;
export declare const LOCK_OPTION_LABEL: Record<PerpLockOption, () => string>;
export declare function lockIconLabel(option: PerpLockOption, active: boolean): string;
