import {
  TRADE_NOTE_MAX_CHARS,
  type TradeNoteDoc,
  tradeNoteLength,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { useState } from 'react';
import { t } from '@/i18n';
import {
  RichTextEditor,
  type RichTextEditorConfig,
} from '../rich-text/rich-text-editor';
import { tradeNoteExtensions } from './extensions';
import { normalizeTradeNoteJson } from './normalize';
import { TRADE_NOTE_PROSE } from './prose';

export interface TradeNoteEditorProps {
  /** Seed document; read once on mount (later changes are ignored) */
  initial?: TradeNoteDoc | null;
  /**
   * Every edit, already normalized to the allowlisted shape (so
   * `tradeNoteDoc.safeParse` only has the length / node-count rules left to
   * fail on)
   */
  onChange: (doc: TradeNoteDoc) => void;
  /** Read-only while a save is in flight */
  disabled?: boolean;
  autoFocus?: boolean;
  className?: string;
}

/**
 * Built per mount (not at module level): `t()` reads the language, and the
 * labels belong to the editor instance like its extensions do
 */
function noteConfig(): RichTextEditorConfig<TradeNoteDoc> {
  return {
    extensions: () => tradeNoteExtensions(t('trade-note-placeholder')),
    normalize: normalizeTradeNoteJson,
    length: tradeNoteLength,
    maxChars: TRADE_NOTE_MAX_CHARS,
    tools: ['bullet', 'ordered', 'bold', 'italic'],
    label: t('trade-note-title'),
    toolbarLabel: t('trade-note-formatting'),
    charsLabel: (n, max) => t('trade-note-chars', { n, max }),
    contentClassName: cn(
      TRADE_NOTE_PROSE,
      'min-h-32 px-3 py-2 text-sm leading-relaxed',
    ),
    scrollClassName: 'scrollbar-styled max-h-[45svh] overflow-y-auto',
  };
}

/**
 * The note editor: the shared rich-text editor with exactly the note's
 * allowlisted schema (`extensions.ts`).
 *
 * **Loaded lazily** (`React.lazy` in trade-note-dialog.tsx): this file pulls
 * Tiptap in (through the shared editor). Import it statically nowhere else.
 */
export function TradeNoteEditor(props: TradeNoteEditorProps) {
  const [config] = useState(noteConfig);
  return <RichTextEditor config={config} {...props} />;
}
