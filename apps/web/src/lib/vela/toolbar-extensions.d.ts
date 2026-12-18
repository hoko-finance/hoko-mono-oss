// Hoko — generated declarations; the source is not public. Elastic License 2.0, see LICENSE at the repository root.
import { type CursorSlot } from './cursor-mode';
interface ExtWorkspace {
    cells(): readonly {
        readonly chart: unknown;
        readonly host: HTMLElement;
    }[];
    cell(id: string): {
        readonly chart: unknown;
        readonly host: HTMLElement;
    } | null | undefined;
    on(event: 'cell:created' | 'cell:destroyed', cb: (e: {
        id: string;
    }) => void): () => void;
}
export interface ToolbarExtensions {
    readonly magnetRow: HTMLElement;
    readonly cursorSlot: CursorSlot | null;
    dispose(): void;
}
export declare function attachToolbarExtensions(ws: ExtWorkspace, box: HTMLElement, internal: ReadonlySet<string>): ToolbarExtensions;
export {};
