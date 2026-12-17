import type { TradeNoteBlock } from '@hoko/schemas';

/**
 * The shared core of the rich-text normalizers (trade notes, playbooks):
 * coerces whatever the editor hands out (`editor.getJSON()`) into the
 * allowlisted block shapes the server accepts, so a save never comes back
 * 400 for a shape reason.
 *
 * The core knows the note's blocks (paragraph, bullet / ordered list, text
 * with bold / italic) — the playbook's allowlist is a superset of them, built
 * from the very same schemas (`richTextBlocks` in `@hoko/schemas`). A caller
 * with more block types passes a `hook` that claims its own nodes first;
 * everything unclaimed falls through to the note rules, and recursion (a
 * list nested in an item, an unknown wrapper's children) goes back through
 * the hook, so the hook's blocks are recognised at any depth.
 *
 * The editor's schema already can't hold anything outside its allowlist, so
 * in practice this mostly fixes **attributes** the schema lets through with
 * values the server rejects (ordered-list `start` / `type`, see below).
 * Anything else outside the allowlist is dropped rather than trusted — a
 * cheap second line behind the schema, not the primary guard.
 *
 * Pure (no Tiptap import): it runs in dialogs / panels, which must stay out
 * of the lazy editor chunk's way.
 */

export type RichParagraph = Extract<TradeNoteBlock, { type: 'paragraph' }>;
type Mark = NonNullable<
  NonNullable<RichParagraph['content']>[number]['marks']
>[number];

/**
 * Claims a node the core doesn't know. Returns the blocks it becomes, or
 * `null` to let the core handle it. `recurse` normalizes a child through the
 * whole pipeline (hook included)
 */
export type RichTextBlockHook<B> = (
  node: Record<string, unknown>,
  recurse: (child: unknown) => (TradeNoteBlock | B)[],
) => (TradeNoteBlock | B)[] | null;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export function childrenOf(node: unknown): unknown[] {
  if (!isRecord(node) || !Array.isArray(node.content)) return [];
  return node.content;
}

/**
 * The doc's blocks, normalized. Always at least one: the schemas want a
 * non-empty doc, and an empty editor is one empty paragraph — which is also
 * what Tiptap itself emits
 */
export function normalizeRichTextBlocks<B = never>(
  json: unknown,
  hook?: RichTextBlockHook<B>,
): (TradeNoteBlock | B)[] {
  const recurse = (child: unknown): (TradeNoteBlock | B)[] =>
    normalizeBlock(child, hook, recurse);
  const blocks = childrenOf(json).flatMap(recurse);
  return blocks.length > 0 ? blocks : [{ type: 'paragraph' }];
}

/**
 * One editor block → zero or more blocks. A list nested inside a list item
 * (only possible in hand-made JSON, the editor schemas forbid it) is
 * flattened into sibling blocks after the item rather than dropped: the
 * user's text survives
 */
function normalizeBlock<B>(
  node: unknown,
  hook: RichTextBlockHook<B> | undefined,
  recurse: (child: unknown) => (TradeNoteBlock | B)[],
): (TradeNoteBlock | B)[] {
  if (!isRecord(node)) return [];
  const claimed = hook?.(node, recurse);
  if (claimed) return claimed;
  if (node.type === 'paragraph') return [normalizeParagraph(node)];
  if (node.type !== 'bulletList' && node.type !== 'orderedList') {
    // Unknown block (heading, blockquote, code block…): keep its text as
    // paragraphs
    const inner = childrenOf(node);
    if (inner.some((c) => isRecord(c) && c.type === 'text'))
      return [normalizeParagraph(node)];
    return inner.flatMap(recurse);
  }
  const { items, after } = normalizeItems(node, recurse, (p) => ({
    type: 'listItem' as const,
    content: p,
  }));
  if (items.length === 0) return after;
  if (node.type === 'bulletList')
    return [{ type: 'bulletList', content: items }, ...after];
  const start = isRecord(node.attrs) ? node.attrs.start : undefined;
  const list: TradeNoteBlock = {
    type: 'orderedList',
    attrs: {
      // Same shape Tiptap writes for a fresh list, so a round trip through
      // the editor doesn't read as a change. `start`: the `1. ` input rule
      // takes the typed number (`0. ` gives 0) and a pasted
      // `<ol start="x">` can parse to NaN — the server wants a positive
      // integer. `type`: a pasted `<ol type="a">` keeps 'a'; the server
      // accepts only null (the renderer draws decimals only)
      start:
        typeof start === 'number' && Number.isInteger(start) && start > 0
          ? start
          : 1,
      type: null,
    },
    content: items,
  };
  return [list, ...after];
}

/**
 * A list's items: each item keeps its paragraphs (an empty item gets one
 * empty paragraph, as the schemas want `paragraph+`), anything else found
 * inside an item is lifted out to `after`. Shared with the playbook's task
 * list, whose items follow the same rule
 */
export function normalizeItems<I, B>(
  list: Record<string, unknown>,
  recurse: (child: unknown) => (TradeNoteBlock | B)[],
  makeItem: (
    paragraphs: [RichParagraph, ...RichParagraph[]],
    item: Record<string, unknown>,
  ) => I,
): { items: I[]; after: (TradeNoteBlock | B)[] } {
  const items: I[] = [];
  const after: (TradeNoteBlock | B)[] = [];
  for (const item of childrenOf(list)) {
    if (!isRecord(item)) continue;
    const paragraphs: RichParagraph[] = [];
    for (const child of childrenOf(item)) {
      if (!isRecord(child)) continue;
      if (child.type === 'paragraph')
        paragraphs.push(normalizeParagraph(child));
      else after.push(...recurse(child));
    }
    const [first = { type: 'paragraph' }, ...rest] = paragraphs;
    items.push(makeItem([first, ...rest], item));
  }
  return { items, after };
}

/**
 * A text block's inline content: text nodes only (hard breaks, images,
 * mentions… dropped), empty strings dropped, marks cut down to bold /
 * italic, each at most once
 */
export function normalizeInline(
  node: Record<string, unknown>,
): NonNullable<RichParagraph['content']> {
  const content: NonNullable<RichParagraph['content']> = [];
  for (const child of childrenOf(node)) {
    if (!isRecord(child)) continue;
    if (child.type !== 'text') continue;
    if (typeof child.text !== 'string' || child.text === '') continue;
    const marks = normalizeMarks(child.marks);
    content.push(
      marks.length > 0
        ? { type: 'text', text: child.text, marks }
        : { type: 'text', text: child.text },
    );
  }
  return content;
}

export function normalizeParagraph(
  node: Record<string, unknown>,
): RichParagraph {
  const content = normalizeInline(node);
  return content.length > 0
    ? { type: 'paragraph', content }
    : { type: 'paragraph' };
}

function normalizeMarks(marks: unknown): Mark[] {
  if (!Array.isArray(marks)) return [];
  const out: Mark[] = [];
  for (const m of marks) {
    if (!isRecord(m)) continue;
    if (m.type !== 'bold' && m.type !== 'italic') continue;
    if (out.some((x) => x.type === m.type)) continue;
    out.push({ type: m.type });
  }
  return out;
}
