import type { Extensions } from '@tiptap/core';
import { Bold } from '@tiptap/extension-bold';
import { Document } from '@tiptap/extension-document';
import { Italic } from '@tiptap/extension-italic';
import {
  BulletList,
  ListItem,
  ListKeymap,
  OrderedList,
} from '@tiptap/extension-list';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { Placeholder, UndoRedo } from '@tiptap/extensions';

/**
 * The base schema shared by the rich-text editors (trade notes, playbooks):
 * paragraphs, one level of bullet / numbered lists, bold, italic. On its
 * own it is exactly the trade note's server allowlist (`tradeNoteDoc` in
 * `@hoko/schemas`); the playbook adds headings and task lists on top
 * (trade-playbook/extensions.ts). Either way the editor **can't hold** a
 * shape the save would be rejected for — pasted links, code, quotes have no
 * node / mark to parse into and arrive as plain paragraphs / text.
 *
 * Individual extensions rather than StarterKit: StarterKit's dependency list
 * pulls in heading, code block, link, underline… — all to be switched off
 * again, and still bundled into the lazy chunk.
 *
 * Imported only by the lazy editors (and their tests): this file is what
 * puts Tiptap / ProseMirror into a separate chunk.
 */

/**
 * listItem holds paragraphs only — the server rejects nested lists. The
 * stock `paragraph block*` would let Tab (sink) or a pasted nested `<ul>`
 * build one; with `paragraph+` the schema has no place for it (a pasted
 * nested list is lifted out to a sibling list by ProseMirror's parser).
 * Tab / Shift-Tab are unbound for the same reason — and because the stock
 * sink command doesn't fail quietly against `paragraph+`, it throws
 * (`Invalid content for node listItem`, caught in the trade note's
 * extensions.test.ts). Unhandled, Tab moves focus out as in any other field.
 */
const FlatListItem = ListItem.extend({
  content: 'paragraph+',
  addKeyboardShortcuts() {
    return {
      Enter: () => this.editor.commands.splitListItem(this.name),
    };
  },
});

/**
 * `type` (the HTML list-style: a / i / …) is never read from pasted HTML:
 * the server accepts only `type: null` and the renderer draws decimals only.
 * `start` from paste is kept only when it's a positive integer (the shared
 * normalizer repeats both on the way out, for the input rule's `0. ` case).
 */
const PlainOrderedList = OrderedList.extend({
  addAttributes() {
    return {
      start: {
        default: 1,
        parseHTML: (el: HTMLElement) => {
          const n = Number.parseInt(el.getAttribute('start') ?? '', 10);
          return Number.isInteger(n) && n > 0 ? n : 1;
        },
      },
      type: { default: null, parseHTML: () => null },
    };
  },
});

/**
 * ListKeymap minus its Tab: that one moves a paragraph following a list
 * into the list's last item — indentation by another name, and a surprise
 * in a field where Tab otherwise leaves. Backspace / Delete at item edges
 * (lift out / join) stay: they only ever flatten. Its stock item table
 * already covers task items, so the playbook's task list gets the same
 * edges without configuring anything.
 */
const FlatListKeymap = ListKeymap.extend({
  addKeyboardShortcuts() {
    const { Tab: _tab, ...rest } = this.parent?.() ?? {};
    return rest;
  },
});

/**
 * The base set. `placeholder` is only marked on an empty doc's first
 * paragraph; drawing it is the editor's classes' job
 */
export function richTextBaseExtensions(placeholder?: string): Extensions {
  return [
    Document,
    Paragraph,
    Text,
    Bold,
    Italic,
    BulletList,
    PlainOrderedList,
    FlatListItem,
    FlatListKeymap,
    UndoRedo,
    ...(placeholder ? [Placeholder.configure({ placeholder })] : []),
  ];
}
