import type { TradePlaybookDoc } from '@hoko/schemas';
import type { Ref } from 'react';

/**
 * The playbook editor's public shape, in a file of its own so the light
 * lazy wrapper (playbook-editor.tsx) and the Tiptap implementation
 * (playbook-editor-impl.tsx) share it without importing each other.
 */

/** What a parent can read off the mounted editor (through `ref`) */
export interface PlaybookEditorHandle {
  /**
   * The document as it is right now, normalized exactly like `onChange`'s —
   * for a "save now" that mustn't wait for a debounce. The ref stays null
   * until the editor chunk has loaded and mounted
   */
  getDoc: () => TradePlaybookDoc | null;
  /** Puts the caret at the end */
  focus: () => void;
  /**
   * Focuses it with the caret where it was — after the panel's DOM moved
   * between the floating window and the docked column (#2084), which drops
   * the browser's selection but not the editor's
   */
  restoreFocus: () => void;
}

export interface PlaybookEditorProps {
  /**
   * Seed document; read once on mount (later changes are ignored — to show
   * another playbook, or the newer version from a save conflict, remount
   * with a `key`)
   */
  initial?: TradePlaybookDoc | null;
  /**
   * Every edit (typing, toolbar, ticking a checkbox), already normalized:
   * passes `tradePlaybookDocShape`, so `tradePlaybookDoc` only has the
   * length rule left to fail on
   */
  onChange: (doc: TradePlaybookDoc) => void;
  /** Read-only: no typing, no toolbar, checkboxes can't be ticked */
  disabled?: boolean;
  autoFocus?: boolean;
  /**
   * The outer box. The editor is a flex column whose text area scrolls, so
   * a height given here (`h-full`, `flex-1 min-h-0`…) bounds it
   */
  className?: string;
  ref?: Ref<PlaybookEditorHandle>;
}
