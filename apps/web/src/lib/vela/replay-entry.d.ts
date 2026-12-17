// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import type { Vela } from '@luxalgo/vela';
import type { ChartReplay } from './replay';
export declare const REPLAY_ACTION_ID = "hoko-replay";
export declare const REPLAY_BUTTON_ATTR = "data-hoko-replay";
export declare function setReplaySession(chart: Vela, s: ChartReplay | null): void;
export declare function ensureReplayAction(): void;
export declare function findReplayButton(root: ParentNode): HTMLElement | null;
