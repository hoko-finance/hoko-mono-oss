import type { TradeNoteDoc } from '@hoko/schemas';
import { normalizeRichTextBlocks } from '../rich-text/normalize';

/**
 * Coerces whatever the editor hands out (`editor.getJSON()`) into the
 * allowlisted note shape the server accepts (`tradeNoteDoc` in
 * `@hoko/schemas`), so a save never comes back 400 for a shape reason.
 *
 * The note's allowlist is exactly the shared core's (rich-text/normalize.ts,
 * where the rules and their reasons live): no hook, so headings, task lists
 * and every other unknown block come out as plain paragraphs.
 *
 * Pure (no Tiptap import): it runs in the dialog, which must stay out of
 * the lazy editor chunk's way.
 */
export function normalizeTradeNoteJson(json: unknown): TradeNoteDoc {
  return { type: 'doc', content: normalizeRichTextBlocks(json) };
}
