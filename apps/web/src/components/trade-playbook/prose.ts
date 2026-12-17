import { TRADE_NOTE_PROSE } from '../trade-note/prose';

/**
 * Typography of a playbook: the note's (paragraphs, lists, bold, italic)
 * plus what only a playbook can hold — two heading levels and a checklist.
 * Selectors key on the DOM Tiptap renders for a task list
 * (`ul[data-type=taskList] > li[data-checked] > label > input` + `div`),
 * which a read-only renderer can reproduce. Not `li[data-type=taskItem]`:
 * that attribute exists only in Tiptap's `renderHTML` (copy / paste); the
 * live node view leaves it off.
 *
 * The task list overrides the note's `ul` rules (disc marker, indent): the
 * attribute selector is more specific, so no ordering games.
 */
export const TRADE_PLAYBOOK_PROSE = [
  TRADE_NOTE_PROSE,
  '[&_h2]:font-semibold [&_h2]:text-[15px] [&_h3]:font-semibold [&_h3]:text-sm',
  // Air above a heading reads as a section break; the first block keeps
  // the editor's own padding
  '[&>h2:not(:first-child)]:mt-4 [&>h3:not(:first-child)]:mt-3',
  '[&_ul[data-type=taskList]]:list-none [&_ul[data-type=taskList]]:pl-0.5',
  '[&_ul[data-type=taskList]>li]:flex [&_ul[data-type=taskList]>li]:items-start [&_ul[data-type=taskList]>li]:gap-2',
  '[&_ul[data-type=taskList]>li>label]:mt-[0.3em] [&_ul[data-type=taskList]>li>label]:flex [&_ul[data-type=taskList]>li>label]:shrink-0 [&_ul[data-type=taskList]>li>label]:select-none',
  '[&_ul[data-type=taskList]>li>div]:min-w-0 [&_ul[data-type=taskList]>li>div]:flex-1',
  '[&_input[type=checkbox]]:size-3.5 [&_input[type=checkbox]]:cursor-pointer [&_input[type=checkbox]]:accent-primary',
  // A ticked rule fades but stays readable: it's still part of the playbook
  '[&_li[data-checked=true]>div]:text-muted-foreground [&_li[data-checked=true]>div]:line-through',
].join(' ');
