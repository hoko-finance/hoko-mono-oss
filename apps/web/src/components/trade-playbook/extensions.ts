import type { Extensions } from '@tiptap/core';
import { Heading } from '@tiptap/extension-heading';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import type { Node as PmNode } from '@tiptap/pm/model';
import { richTextBaseExtensions } from '../rich-text/extensions';

/**
 * The playbook editor's whole schema: exactly the server's allowlist
 * (`tradePlaybookDoc` in `@hoko/schemas`) — the note's base set plus
 * level-2 / level-3 headings and a flat task list. As with the note, a shape
 * the save would be rejected for has no node to parse into.
 *
 * Imported only by the lazy editor (and its tests): it pulls Tiptap in.
 */

/**
 * Levels 2 and 3 only: level 1 would compete with the playbook's own title.
 * Pasted headings are mapped rather than lost: `<h1>` becomes a level-2
 * heading (it was the source's top heading; demoting it keeps the outline),
 * `<h2>` / `<h3>` keep their level, and `<h4>`–`<h6>` have no rule at all, so
 * ProseMirror's parser keeps their text as a plain paragraph — a third
 * heading level would be visual noise in a checklist-sized document.
 */
const PlaybookHeading = Heading.extend({
  parseHTML() {
    return [
      { tag: 'h1', attrs: { level: 2 } },
      { tag: 'h2', attrs: { level: 2 } },
      { tag: 'h3', attrs: { level: 3 } },
    ];
  },
}).configure({ levels: [2, 3] });

/**
 * Task items hold paragraphs only (`nested: false` gives `paragraph+`), like
 * the note's list items, and for the same reasons: the server rejects nested
 * lists. The stock item still binds Shift-Tab (lift) even when not nested;
 * unbound here so Tab / Shift-Tab move focus out of the field in every list,
 * as they do in the note's.
 */
const FlatTaskItem = TaskItem.extend({
  addKeyboardShortcuts() {
    return {
      Enter: () => this.editor.commands.splitListItem(this.name),
    };
  },
});

export interface PlaybookExtensionOptions {
  placeholder?: string;
  /**
   * The checkbox's accessible name (aria-label + visually hidden label
   * text). Tiptap's default is an English sentence; the editor passes a
   * localized one
   */
  checkboxLabel?: (node: PmNode, checked: boolean) => string;
}

export function tradePlaybookExtensions(
  options: PlaybookExtensionOptions = {},
): Extensions {
  return [
    ...richTextBaseExtensions(options.placeholder),
    PlaybookHeading,
    TaskList,
    FlatTaskItem.configure({
      nested: false,
      ...(options.checkboxLabel
        ? { a11y: { checkboxLabel: options.checkboxLabel } }
        : {}),
    }),
  ];
}
