import { z } from 'zod';

/**
 * "交易理由" (trade reason) notes (#1981, Discussion #1980): one rich-text
 * field per opening order / position, stored as Tiptap JSON.
 *
 * ## Why Tiptap JSON behind an allowlist, not HTML or Markdown
 * The page renders this JSON straight into React elements, never through
 * HTML, so there is no injection surface — **as long as the shape is closed**.
 * Every node / mark / attr not listed here is rejected rather than stripped:
 * a stripped `link` mark would silently lose the user's text formatting
 * on save, a rejected one is a visible error the editor can't produce in
 * the first place (#1982 configures StarterKit down to exactly this set).
 * Markdown would need a parser on the server to get the same guarantee.
 *
 * ## The shape (fixed depth, so no recursive schema)
 * `doc` → `paragraph` | `bulletList` | `orderedList`;
 * lists → `listItem` → `paragraph` → `text`. Nested lists are **not**
 * allowed: listItem holds paragraphs only (the editor must turn off
 * sink/lift, i.e. Tab indentation). Marks are only `bold` / `italic`.
 */

/** Plain-text cap (characters, as `tradeNotePlainText` counts them) */
export const TRADE_NOTE_MAX_CHARS = 1000;

/**
 * Node-count caps: bound the JSON before the plain-text refine even runs.
 * Generous next to the 1000-character cap (an empty paragraph still costs a
 * newline there), they only stop a hand-crafted body of 10k empty nodes.
 */
const MAX_BLOCKS = 200;
const MAX_ITEMS = 200;
const MAX_TEXT_NODES = 200;

export const tradeNoteMark = z.strictObject({
  type: z.enum(['bold', 'italic']),
});

export const tradeNoteText = z.strictObject({
  type: z.literal('text'),
  // ProseMirror never emits an empty text node; one here is hand-made
  text: z.string().min(1),
  marks: z.array(tradeNoteMark).max(2).optional(),
});

/**
 * Paragraph and list blocks, with their array caps as parameters. One
 * definition for every rich-text document that shares these rules (the trade
 * playbook, `trade-playbook.ts`, builds its own with larger caps): two copies
 * would drift, and the editor would then write what one server path rejects.
 */
export function richTextBlocks(caps: { items: number; textNodes: number }) {
  const paragraph = z.strictObject({
    type: z.literal('paragraph'),
    // An empty paragraph (blank line) has no `content` at all in Tiptap JSON
    content: z.array(tradeNoteText).max(caps.textNodes).optional(),
  });

  const listItem = z.strictObject({
    type: z.literal('listItem'),
    content: z.array(paragraph).min(1).max(caps.items),
  });

  const bulletList = z.strictObject({
    type: z.literal('bulletList'),
    content: z.array(listItem).min(1).max(caps.items),
  });

  const orderedList = z.strictObject({
    type: z.literal('orderedList'),
    attrs: z
      .strictObject({
        start: z.number().int().positive().optional(),
        /**
         * Tiptap v3's OrderedList always serializes a `type` attr (the HTML
         * list-style type), `null` unless the source HTML set one. Accepting
         * exactly null keeps `editor.getJSON()` valid as is; any value would
         * be a list style the renderer doesn't draw.
         */
        type: z.null().optional(),
      })
      .optional(),
    content: z.array(listItem).min(1).max(caps.items),
  });

  return { paragraph, listItem, bulletList, orderedList };
}

const noteBlocks = richTextBlocks({
  items: MAX_ITEMS,
  textNodes: MAX_TEXT_NODES,
});
export const tradeNoteParagraph = noteBlocks.paragraph;
export const tradeNoteListItem = noteBlocks.listItem;
export const tradeNoteBulletList = noteBlocks.bulletList;
export const tradeNoteOrderedList = noteBlocks.orderedList;

export const tradeNoteBlock = z.discriminatedUnion('type', [
  tradeNoteParagraph,
  tradeNoteBulletList,
  tradeNoteOrderedList,
]);

/** The stored / submitted document, without the length rule */
const tradeNoteDocShape = z.strictObject({
  type: z.literal('doc'),
  content: z.array(tradeNoteBlock).min(1).max(MAX_BLOCKS),
});
export type TradeNoteDoc = z.infer<typeof tradeNoteDocShape>;
export type TradeNoteBlock = z.infer<typeof tradeNoteBlock>;
export type TradeNoteParagraph = z.infer<typeof tradeNoteParagraph>;

/** A paragraph's (or heading's) text, marks dropped */
export function tradeNoteParagraphText(p: {
  content?: readonly { text: string }[];
}): string {
  return (p.content ?? []).map((t) => t.text).join('');
}

/**
 * Plain-text lines of one block: one line per paragraph / list item, bullets
 * as `• `, ordered items numbered from the list's `start`. Exported for the
 * playbook's projection, which adds block types of its own and must count
 * these exactly as notes do.
 */
export function tradeNoteBlockLines(block: TradeNoteBlock): string[] {
  if (block.type === 'paragraph') return [tradeNoteParagraphText(block)];
  const lines: string[] = [];
  let n = block.type === 'orderedList' ? (block.attrs?.start ?? 1) : 0;
  for (const item of block.content) {
    const prefix = block.type === 'orderedList' ? `${n++}. ` : '• ';
    item.content.forEach((p, i) => {
      // A list item's later paragraphs continue the item, unprefixed
      const text = tradeNoteParagraphText(p);
      lines.push(i === 0 ? `${prefix}${text}` : text);
    });
  }
  return lines;
}

/**
 * Plain-text projection of a note, `tradeNoteBlockLines` per block. Shared by
 * web (character counter, one-line preview) and api (the stored `plain`
 * column and the length rule) — two copies would count differently and the
 * counter would let through what the server rejects.
 */
export function tradeNotePlainText(doc: TradeNoteDoc): string {
  return doc.content.flatMap(tradeNoteBlockLines).join('\n');
}

/**
 * Character count by code point (an emoji is one character to the user, two
 * UTF-16 units to `.length`)
 */
export function tradeNoteLength(doc: TradeNoteDoc): number {
  return Array.from(tradeNotePlainText(doc)).length;
}

/**
 * Whether a note says nothing (only blank lines / whitespace). **Empty means
 * delete** everywhere: a PUT of an empty doc removes the note, and an empty
 * note sent with an order is ignored.
 */
export function tradeNoteIsEmpty(doc: TradeNoteDoc): boolean {
  return tradeNotePlainText(doc).trim() === '';
}

/**
 * The note document as accepted from clients and stored in
 * `trade_notes.body`. The length rule counts the plain-text projection
 * (`TRADE_NOTE_MAX_CHARS`), bullets and numbering included — the same number
 * the editor's counter shows.
 */
export const tradeNoteDoc = tradeNoteDocShape.refine(
  (d) => tradeNoteLength(d) <= TRADE_NOTE_MAX_CHARS,
  { message: 'note_too_long' },
);

/**
 * A note as read back.
 *
 * - `kind`: `position` = written on the position (anchored to its first
 *   lot); `open` / `add` = written on an order. Open vs add is only known
 *   where the position's lot sequence is (review rows, open positions): the
 *   order whose first lot is the position's first lot is `open`, later ones
 *   `add`. In order lists (open orders, plan orders) an order note is
 *   always `open` — there is no position to place it in yet.
 * - `at`: what the note is about, in ms — the order's placement time for
 *   order notes (a plan order: when the plan order was placed, not when it
 *   triggered), the note's creation time for position notes. Notes are
 *   listed by it, ascending.
 * - Exactly one of `orderId` / `planRequestId` / `anchorLotId` is set: the
 *   anchor the note is stored on, i.e. the id to PUT / DELETE it by.
 */
export const tradeNoteView = z.object({
  id: z.uuid(),
  kind: z.enum(['position', 'open', 'add']),
  doc: tradeNoteDocShape,
  at: z.number(),
  updatedAt: z.number(),
  /** hoko.orders.id — `PUT /trade-notes/orders/{orderId}` */
  orderId: z.uuid().optional(),
  /**
   * perp_plan_order_requests.id — `PUT /trade-notes/plan-orders/{planRequestId}`
   */
  planRequestId: z.uuid().optional(),
  /** position_lots.id — `PUT /trade-notes/positions/{anchorLotId}` */
  anchorLotId: z.uuid().optional(),
});
export type TradeNoteView = z.infer<typeof tradeNoteView>;

/** Body of the three `PUT /trade-notes/*` endpoints */
export const tradeNotePutRequest = z.object({ doc: tradeNoteDoc });
export type TradeNotePutRequest = z.infer<typeof tradeNotePutRequest>;

/**
 * `note` absent = the doc was empty, so the note was deleted (or there was
 * none)
 */
export const tradeNotePutResult = z.object({ note: tradeNoteView.optional() });
export type TradeNotePutResult = z.infer<typeof tradeNotePutResult>;

/**
 * Field spread for order placement requests: the reason written with the
 * order. Never part of the order itself — the api takes it off the body
 * before placing (it doesn't enter the idempotency digest), and stores it
 * only after the order is accepted.
 */
export const tradeNoteOrderField = { note: tradeNoteDoc.optional() };

/**
 * Field spread for placement acks. Present only when the request carried a
 * non-empty note: `true` = stored; `false` = the order went through but the
 * note didn't (storage failed, or the order kind has no anchor yet — an
 * options pro order with an entry trigger is only scheduled). The panel then
 * says "理由未保存，可在委托表里补".
 */
export const tradeNoteAckField = { noteSaved: z.boolean().optional() };

/**
 * Field spread for open-position rows (`/perps/positions`,
 * `/options/positions`): the anchor of the position's current round (its
 * first lot, the same id the review row will carry once it's closed) and
 * the notes listed as on the review row. Both absent when the position has
 * no local lot (an external position the ledger hasn't projected yet) —
 * the panel offers no editor then, there's nothing to anchor to.
 */
export const positionNoteFields = {
  noteAnchorLotId: z.uuid().optional(),
  notes: z.array(tradeNoteView).optional(),
};
