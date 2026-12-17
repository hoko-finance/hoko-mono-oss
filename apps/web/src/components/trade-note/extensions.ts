import type { Extensions } from '@tiptap/core';
import { richTextBaseExtensions } from '../rich-text/extensions';

/**
 * The note editor's whole schema: exactly the server's allowlist
 * (`tradeNoteDoc` in `@hoko/schemas`), which is the shared base set with
 * nothing added — no headings, no task lists (those are the playbook's), so
 * pasted ones arrive as plain paragraphs.
 *
 * Imported only by the lazy editor (and its tests): it pulls Tiptap in.
 */
export function tradeNoteExtensions(placeholder?: string): Extensions {
  return richTextBaseExtensions(placeholder);
}
