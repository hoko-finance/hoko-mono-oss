import { z } from 'zod';
import {
  richTextBlocks,
  tradeNoteBlockLines,
  tradeNoteParagraphText,
  tradeNoteText,
} from './trade-note';

/**
 * Trade playbooks (#2081, Discussion #2079): the user's own trading rules,
 * checklists and setups, stored per user so they read the same on every
 * device. Tiptap JSON behind a closed allowlist, for the same reasons as
 * trade notes (see the header of `trade-note.ts`): rendered straight into
 * React elements, so the shape must be closed, and anything outside it is
 * **rejected**, never stripped.
 *
 * ## The shape
 * The note's blocks (paragraph, bullet / ordered list, text, bold / italic —
 * the very same schemas, built by `richTextBlocks` with larger caps) plus:
 * - `heading`: `attrs.level` 2 or 3 only (level 1 would compete with the
 *   playbook's own title), content is text;
 * - `taskList` → `taskItem`: `attrs.checked` boolean, content `paragraph+`.
 * Still no nested lists — a task item holds paragraphs only, like listItem —
 * and no headings inside lists.
 *
 * The attrs are what Tiptap v3 writes in `editor.getJSON()`: Heading always
 * serializes `level` (default 1, not rendered as an HTML attr), TaskItem
 * always serializes `checked` (default false) — so both are required here.
 */

/** Plain-text cap (characters, as `tradePlaybookPlainText` counts them) */
export const TRADE_PLAYBOOK_MAX_CHARS = 20_000;
/** Title cap, in characters after trimming; an all-blank title is refused */
export const TRADE_PLAYBOOK_TITLE_MAX_CHARS = 60;
/** Playbooks per user (409 `playbook_limit` past it) */
export const TRADE_PLAYBOOK_MAX_PER_USER = 50;

/**
 * Node-count caps: 20× the note's (its body is 20× longer). They only bound
 * the JSON before the plain-text refine runs — every block, item and empty
 * paragraph costs at least a newline in the plain text, so a real document
 * hits the character cap long before any of these.
 */
const MAX_BLOCKS = 4000;
const MAX_ITEMS = 4000;
const MAX_TEXT_NODES = 4000;

const blocks = richTextBlocks({ items: MAX_ITEMS, textNodes: MAX_TEXT_NODES });
export const tradePlaybookParagraph = blocks.paragraph;
export const tradePlaybookBulletList = blocks.bulletList;
export const tradePlaybookOrderedList = blocks.orderedList;

export const tradePlaybookHeading = z.strictObject({
  type: z.literal('heading'),
  attrs: z.strictObject({ level: z.union([z.literal(2), z.literal(3)]) }),
  // An empty heading has no `content`, like an empty paragraph
  content: z.array(tradeNoteText).max(MAX_TEXT_NODES).optional(),
});

export const tradePlaybookTaskItem = z.strictObject({
  type: z.literal('taskItem'),
  attrs: z.strictObject({ checked: z.boolean() }),
  content: z.array(tradePlaybookParagraph).min(1).max(MAX_ITEMS),
});

export const tradePlaybookTaskList = z.strictObject({
  type: z.literal('taskList'),
  content: z.array(tradePlaybookTaskItem).min(1).max(MAX_ITEMS),
});

export const tradePlaybookBlock = z.discriminatedUnion('type', [
  tradePlaybookParagraph,
  tradePlaybookHeading,
  tradePlaybookBulletList,
  tradePlaybookOrderedList,
  tradePlaybookTaskList,
]);

/** The stored / returned document, without the length rule */
export const tradePlaybookDocShape = z.strictObject({
  type: z.literal('doc'),
  content: z.array(tradePlaybookBlock).min(1).max(MAX_BLOCKS),
});
export type TradePlaybookDoc = z.infer<typeof tradePlaybookDocShape>;
export type TradePlaybookBlock = z.infer<typeof tradePlaybookBlock>;

/** What a new playbook's body is when the client sends none */
export const TRADE_PLAYBOOK_EMPTY_DOC: TradePlaybookDoc = {
  type: 'doc',
  content: [{ type: 'paragraph' }],
};

/**
 * Plain-text projection: the note's rules for paragraphs and lists
 * (`tradeNoteBlockLines`), a heading as a line of its own, task items
 * prefixed `☐ ` / `☑ ` (later paragraphs of an item unprefixed). Shared by
 * web (counter, previews) and api (the stored `plain` column and the length
 * rule), for the same reason as `tradeNotePlainText`.
 */
export function tradePlaybookPlainText(doc: TradePlaybookDoc): string {
  const lines: string[] = [];
  for (const block of doc.content) {
    if (block.type === 'heading') {
      lines.push(tradeNoteParagraphText(block));
    } else if (block.type === 'taskList') {
      for (const item of block.content) {
        const prefix = item.attrs.checked ? '☑ ' : '☐ ';
        item.content.forEach((p, i) => {
          const text = tradeNoteParagraphText(p);
          lines.push(i === 0 ? `${prefix}${text}` : text);
        });
      }
    } else {
      lines.push(...tradeNoteBlockLines(block));
    }
  }
  return lines.join('\n');
}

/** Character count by code point, as the editor's counter shows it */
export function tradePlaybookLength(doc: TradePlaybookDoc): number {
  return Array.from(tradePlaybookPlainText(doc)).length;
}

/**
 * The document as accepted from clients and stored in
 * `trade_playbooks.body`: the allowlist plus the length rule on the
 * plain-text projection.
 */
export const tradePlaybookDoc = tradePlaybookDocShape.refine(
  (d) => tradePlaybookLength(d) <= TRADE_PLAYBOOK_MAX_CHARS,
  { message: 'playbook_too_long' },
);

/**
 * The title as accepted: trimmed, 1–60 characters by code point. Stored
 * trimmed, so the list shows exactly what the length rule counted.
 */
export const tradePlaybookTitle = z
  .string()
  .trim()
  .min(1, { message: 'playbook_title_empty' })
  .refine((s) => Array.from(s).length <= TRADE_PLAYBOOK_TITLE_MAX_CHARS, {
    message: 'playbook_title_too_long',
  });

/** A row of `GET /trade-playbooks` (no body: the list stays small) */
export const tradePlaybookSummary = z.object({
  id: z.uuid(),
  title: z.string(),
  /** ms since epoch; the list is ordered by it, newest first */
  updatedAt: z.number(),
});
export type TradePlaybookSummary = z.infer<typeof tradePlaybookSummary>;

export const tradePlaybookList = z.object({
  playbooks: z.array(tradePlaybookSummary),
});
export type TradePlaybookList = z.infer<typeof tradePlaybookList>;

/** One playbook in full */
export const tradePlaybookView = z.object({
  id: z.uuid(),
  title: z.string(),
  body: tradePlaybookDocShape,
  createdAt: z.number(),
  /**
   * ms since epoch, exactly as stored (millisecond column). Send it back as
   * `baseUpdatedAt` on the next PUT: it's the version the edit is based on.
   */
  updatedAt: z.number(),
});
export type TradePlaybookView = z.infer<typeof tradePlaybookView>;

/** `POST /trade-playbooks`: title required, body optional (= empty) */
export const tradePlaybookCreateRequest = z.strictObject({
  title: tradePlaybookTitle,
  body: tradePlaybookDoc.optional(),
});
export type TradePlaybookCreateRequest = z.infer<
  typeof tradePlaybookCreateRequest
>;

/**
 * `PUT /trade-playbooks/{id}`. `baseUpdatedAt` is the `updatedAt` the client
 * last read; when the stored one differs (edited on another device since),
 * the write is refused with 409 `playbook_conflict` and the latest version —
 * a playbook is a long document, and last-write-wins would silently drop
 * one device's edits. Strict: a misspelled field must be a 400, not a PUT
 * that "succeeds" having saved nothing.
 */
export const tradePlaybookUpdateRequest = z
  .strictObject({
    title: tradePlaybookTitle.optional(),
    body: tradePlaybookDoc.optional(),
    baseUpdatedAt: z.number().int().nonnegative(),
  })
  .refine((r) => r.title !== undefined || r.body !== undefined, {
    message: 'playbook_nothing_to_update',
  });
export type TradePlaybookUpdateRequest = z.infer<
  typeof tradePlaybookUpdateRequest
>;

/** 409 of `PUT`: someone saved a newer version; here it is */
export const tradePlaybookConflict = z.object({
  error: z.literal('playbook_conflict'),
  playbook: tradePlaybookView,
});
export type TradePlaybookConflict = z.infer<typeof tradePlaybookConflict>;

/** 409 of `POST`: the per-user cap is reached */
export const tradePlaybookLimit = z.object({
  error: z.literal('playbook_limit'),
  limit: z.number(),
});
