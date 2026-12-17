import type { TradePlaybookBlock, TradePlaybookDoc } from '@hoko/schemas';
import {
  isRecord,
  normalizeInline,
  normalizeItems,
  normalizeRichTextBlocks,
  type RichTextBlockHook,
} from '../rich-text/normalize';

type Heading = Extract<TradePlaybookBlock, { type: 'heading' }>;
type TaskItem = Extract<
  TradePlaybookBlock,
  { type: 'taskList' }
>['content'][number];

/**
 * The playbook's two block types on top of the note's. Everything else goes
 * through the shared core (rich-text/normalize.ts), recursion included — so
 * a heading or task list found inside a list item (hand-made JSON only, the
 * editor schema forbids it) is lifted out after the item, not dropped.
 */
const playbookBlocks: RichTextBlockHook<TradePlaybookBlock> = (
  node,
  recurse,
) => {
  if (node.type === 'heading') {
    const level = isRecord(node.attrs) ? node.attrs.level : undefined;
    // Same mapping as the editor's paste rules: 1 → 2, 2 / 3 kept, anything
    // deeper (or missing) is body text. Tiptap's own default level is 1, so
    // a heading set without attrs lands here as 2, not as a rejected doc
    if (level !== 1 && level !== 2 && level !== 3 && level !== undefined)
      return [paragraphOf(node)];
    const content = normalizeInline(node);
    const heading: Heading = {
      type: 'heading',
      attrs: { level: level === 3 ? 3 : 2 },
      ...(content.length > 0 ? { content } : {}),
    };
    return [heading];
  }
  if (node.type === 'taskList') {
    const { items, after } = normalizeItems<TaskItem, TradePlaybookBlock>(
      node,
      recurse,
      (content, item) => ({
        type: 'taskItem',
        // Required by the server, and what Tiptap always writes; anything
        // not literally true is unchecked
        attrs: {
          checked: isRecord(item.attrs) && item.attrs.checked === true,
        },
        content,
      }),
    );
    if (items.length === 0) return after;
    return [{ type: 'taskList', content: items }, ...after];
  }
  return null;
};

function paragraphOf(node: Record<string, unknown>): TradePlaybookBlock {
  const content = normalizeInline(node);
  return content.length > 0
    ? { type: 'paragraph', content }
    : { type: 'paragraph' };
}

/**
 * Coerces whatever the playbook editor hands out (`editor.getJSON()`) into
 * the shape `tradePlaybookDocShape` accepts, so a save can only fail on the
 * length rule. Pure (no Tiptap import): panels call it outside the lazy
 * editor chunk.
 */
export function normalizeTradePlaybookJson(json: unknown): TradePlaybookDoc {
  return {
    type: 'doc',
    content: normalizeRichTextBlocks(json, playbookBlocks),
  };
}
