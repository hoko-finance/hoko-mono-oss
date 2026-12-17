/**
 * Trade playbooks ("交易手册", #2079): the pieces pages wire up.
 *
 * Everything exported here is light. The Tiptap editor is **not**: it's
 * reached only through `PlaybookEditor`'s lazy import (and warmed by
 * `preloadPlaybookEditor`). Don't re-export `./playbook-editor-impl` or
 * `./extensions` from here, or every page importing this file pulls
 * Tiptap / ProseMirror into its first load.
 */
export { normalizeTradePlaybookJson } from './normalize';
export { PlaybookEditor, preloadPlaybookEditor } from './playbook-editor';
export { PlaybookFloat } from './playbook-float';
export { PLAYBOOK_FLOAT_MIN } from './playbook-float-rect';
export {
  PlaybookButton,
  PlaybookDesktopHost,
  PlaybookSheetHost,
} from './playbook-host';
export {
  PlaybookPanel,
  type PlaybookPanelHandle,
  type PlaybookPanelProps,
} from './playbook-panel';
export { TRADE_PLAYBOOK_PROSE } from './prose';
export type { PlaybookEditorHandle, PlaybookEditorProps } from './types';
