/**
 * Trade notes ("交易笔记", #1982): the pieces pages wire up (#1983 order
 * forms, #1984 order / position tables, #1985 review).
 *
 * Everything exported here is light. The Tiptap editor is **not**: it's
 * reached only through `TradeNoteDialog`'s lazy import (and warmed by
 * `preloadTradeNoteEditor`). Don't re-export `./trade-note-editor` or
 * `./extensions` from here, or every page importing this file pulls
 * Tiptap / ProseMirror into its first load.
 */
export { normalizeTradeNoteJson } from './normalize';
export {
  preloadTradeNoteEditor,
  TradeNoteDialog,
  type TradeNoteDialogProps,
  type TradeNoteFact,
} from './trade-note-dialog';
export {
  TradeNoteEditDialog,
  type TradeNoteEditDialogProps,
  TradeNoteEntry,
  type TradeNoteEntryProps,
  tradeNoteEditLabel,
  useTradeNoteAddAction,
} from './trade-note-entry';
export { TradeNoteIcon, type TradeNoteIconProps } from './trade-note-icon';
export {
  fmtNoteTime,
  TradeNoteBody,
  type TradeNoteBodyProps,
  type TradeNoteLabels,
  TradeNoteView,
  type TradeNoteViewProps,
} from './trade-note-view';
