import { afterEach, describe, expect, test } from 'bun:test';
import {
  tradeNoteDoc,
  tradePlaybookDoc,
  tradePlaybookDocShape,
} from '@hoko/schemas';
import { Editor, type JSONContent } from '@tiptap/core';
import { setupDom } from '../../test/dom';
import { tradeNoteExtensions } from '../trade-note/extensions';
import { normalizeTradeNoteJson } from '../trade-note/normalize';
import { tradePlaybookExtensions } from './extensions';
import { normalizeTradePlaybookJson } from './normalize';

/**
 * Whatever the playbook editor can hold must pass the server's
 * `tradePlaybookDoc` — a shape the editor produces but the server rejects
 * is a 400 on save with the user's text stuck. Headless Tiptap with the
 * real extension list, fed what users type and paste. The raw `getJSON()`
 * is checked as well as the normalized one: the server schema was written
 * from Tiptap's source (#2081), these are the measurements behind it.
 */
setupDom();

const editors: Editor[] = [];
afterEach(() => {
  for (const e of editors.splice(0)) e.destroy();
});

function make(content?: string | JSONContent): Editor {
  const e = new Editor({ extensions: tradePlaybookExtensions(), content });
  editors.push(e);
  return e;
}

function makeNote(content?: string): Editor {
  const e = new Editor({ extensions: tradeNoteExtensions(), content });
  editors.push(e);
  return e;
}

/**
 * `getJSON()` typed loosely: its precise node types make `toEqual` against
 * literals fight the compiler for no gain in a test
 */
function json(e: Editor): JSONContent {
  return e.getJSON();
}

/** What the panel would send: normalized editor output */
function out(e: Editor) {
  return normalizeTradePlaybookJson(json(e));
}

/** Raw and normalized output both pass the server's full schema */
function expectValid(e: Editor) {
  expect(tradePlaybookDoc.safeParse(json(e)).success).toBe(true);
  expect(tradePlaybookDoc.safeParse(out(e)).success).toBe(true);
}

/** Types `text` at the caret the way a keyboard does (input rules run) */
function type(e: Editor, text: string) {
  for (const ch of text) {
    const { from, to } = e.state.selection;
    const handled = e.view.someProp('handleTextInput', (f) =>
      f(e.view, from, to, ch, () => e.state.tr.insertText(ch, from, to)),
    );
    if (!handled) e.view.dispatch(e.state.tr.insertText(ch, from, to));
  }
}

function press(e: Editor, key: string, shiftKey = false): boolean {
  const ev = new KeyboardEvent('keydown', { key, shiftKey });
  return e.view.someProp('handleKeyDown', (f) => f(e.view, ev)) ?? false;
}

const p = (text: string) => ({
  type: 'paragraph',
  content: [{ type: 'text', text }],
});

describe('editor output passes tradePlaybookDoc', () => {
  test('headings, a checked / unchecked task list and an empty heading: raw getJSON() is already the server shape', () => {
    const e = make(
      '<h2>Entry <strong>rules</strong></h2><h3></h3><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Trend agrees</p></li><li data-type="taskItem" data-checked="false"><p></p></li></ul><p>body</p>',
    );
    const raw = json(e);
    expect(tradePlaybookDoc.safeParse(raw).success).toBe(true);
    expect(raw).toEqual({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [
            { type: 'text', text: 'Entry ' },
            { type: 'text', text: 'rules', marks: [{ type: 'bold' }] },
          ],
        },
        // Empty heading: no `content` key at all, like an empty paragraph
        { type: 'heading', attrs: { level: 3 } },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: true },
              content: [p('Trend agrees')],
            },
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [{ type: 'paragraph' }],
            },
          ],
        },
        p('body'),
      ],
    });
    // Normalizing a valid doc is the identity: a round trip doesn't read as
    // an edit
    expect(out(e)).toEqual(raw as never);
  });

  test('an empty editor is a valid (empty) doc', () => {
    const e = make();
    expectValid(e);
    expect(out(e)).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
  });

  test('pasted <h1> becomes a level-2 heading, <h2>/<h3> keep their level, <h4>–<h6> become paragraphs', () => {
    const e = make();
    e.view.pasteHTML(
      '<h1>One</h1><h2>Two</h2><h3>Three</h3><h4>Four</h4><h5>Five</h5><h6>Six</h6>',
    );
    expectValid(e);
    expect(out(e).content).toEqual([
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'One' }],
      },
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'Two' }],
      },
      {
        type: 'heading',
        attrs: { level: 3 },
        content: [{ type: 'text', text: 'Three' }],
      },
      p('Four'),
      p('Five'),
      p('Six'),
    ] as never);
  });

  test('pasted links, code, quotes, images, tables arrive as plain text', () => {
    const e = make();
    e.view.pasteHTML(
      '<h2>see <a href="https://x.test">link</a></h2><p><code>code</code> <u>u</u> <s>s</s></p><blockquote><p>quote</p></blockquote><pre><code>block</code></pre><img src="x.png"><table><tr><td>cell</td></tr></table>',
    );
    expectValid(e);
    const text = JSON.stringify(out(e));
    for (const word of ['see', 'link', 'code', 'quote', 'block', 'cell'])
      expect(text).toContain(word);
    expect(text).not.toContain('href');
    expect(text).not.toContain('"code"');
    expect(text).not.toContain('"link"');
  });

  test('pasted nested lists are flattened — bullet and task lists alike', () => {
    const e = make();
    e.view.pasteHTML(
      '<ul><li>outer<ul><li>inner<ol><li>deep</li></ol></li></ul></li><li>next</li></ul>' +
        '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>task</p><ul data-type="taskList"><li data-type="taskItem"><p>subtask</p></li></ul><ul><li>bullet in task</li></ul></li></ul>',
    );
    expectValid(e);
    const text = JSON.stringify(json(e));
    for (const word of [
      'outer',
      'inner',
      'deep',
      'next',
      'task',
      'subtask',
      'bullet in task',
    ])
      expect(text).toContain(word);
  });

  test('a heading pasted inside a list item does not end up inside the list', () => {
    const e = make();
    e.view.pasteHTML(
      '<ul><li><h2>in bullet</h2></li></ul><ul data-type="taskList"><li data-type="taskItem"><h3>in task</h3></li></ul>',
    );
    expectValid(e);
    expect(JSON.stringify(json(e))).toContain('in task');
  });
});

describe('typing and toolbar commands', () => {
  test('"## " / "### " make headings; "# " stays text (no level 1)', () => {
    const e = make();
    e.commands.focus('end');
    type(e, '## a');
    expect(json(e).content?.[0]).toMatchObject({
      type: 'heading',
      attrs: { level: 2 },
    });
    expectValid(e);

    const e3 = make();
    e3.commands.focus('end');
    type(e3, '### b');
    expect(json(e3).content?.[0]?.attrs).toEqual({ level: 3 });

    const e1 = make();
    e1.commands.focus('end');
    type(e1, '# c');
    expect(json(e1).content?.[0]).toEqual(p('# c'));
  });

  test('"[ ] " and "[x] " make task items', () => {
    const e = make();
    e.commands.focus('end');
    type(e, '[x] done');
    expect(json(e).content?.[0]).toMatchObject({
      type: 'taskList',
      content: [{ type: 'taskItem', attrs: { checked: true } }],
    });
    expectValid(e);
  });

  test('toolbar commands toggle headings and the task list into valid docs', () => {
    const e = make('<p>abc</p>');
    e.commands.selectAll();
    expect(e.commands.toggleHeading({ level: 2 })).toBe(true);
    expect(json(e).content?.[0]?.attrs).toEqual({ level: 2 });
    expect(e.commands.toggleHeading({ level: 3 })).toBe(true);
    expect(json(e).content?.[0]?.attrs).toEqual({ level: 3 });
    expectValid(e);
    // Level 1 isn't in the schema's levels: refused, nothing changes
    expect(e.commands.toggleHeading({ level: 1 })).toBe(false);
    expect(e.commands.toggleHeading({ level: 3 })).toBe(true);
    expect(json(e).content?.[0]?.type).toBe('paragraph');

    e.commands.selectAll();
    e.chain().toggleBold().toggleItalic().toggleTaskList().run();
    expect(json(e).content?.[0]?.type).toBe('taskList');
    expectValid(e);
    // Task list ↔ bullet list switch in place
    e.commands.toggleBulletList();
    expect(json(e).content?.[0]?.type).toBe('bulletList');
    expectValid(e);
  });

  test('the heading button inside a task item lifts the line out of the list (items hold paragraphs only)', () => {
    const e = make(
      '<ul data-type="taskList"><li data-type="taskItem"><p>a</p></li></ul>',
    );
    e.commands.setTextSelection(3);
    e.commands.toggleHeading({ level: 2 });
    expectValid(e);
    expect(json(e).content).toEqual([
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'a' }],
      },
    ]);
  });

  test('Tab / Shift-Tab are not handled inside a task list (no sink / lift)', () => {
    const e = make(
      '<ul data-type="taskList"><li data-type="taskItem"><p>a</p></li><li data-type="taskItem"><p>b</p></li></ul>',
    );
    e.commands.focus('end');
    const before = json(e);
    // Unhandled = the browser moves focus as for any other field
    expect(press(e, 'Tab')).toBe(false);
    expect(press(e, 'Tab', true)).toBe(false);
    expect(json(e)).toEqual(before);
  });

  test('Enter splits a task item into a new unchecked one', () => {
    const e = make(
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>a</p></li></ul>',
    );
    e.commands.focus('end');
    expect(press(e, 'Enter')).toBe(true);
    const list = json(e).content?.[0];
    expect(list?.content?.map((i) => i.attrs?.checked)).toEqual([true, false]);
    expectValid(e);
  });

  test('Backspace at the start of the first task item lifts it out, still valid', () => {
    const e = make(
      '<ul data-type="taskList"><li data-type="taskItem"><p>a</p></li><li data-type="taskItem"><p>b</p></li></ul>',
    );
    e.commands.setTextSelection(3);
    expect(press(e, 'Backspace')).toBe(true);
    expect(json(e).content?.[0]?.type).toBe('paragraph');
    expectValid(e);
  });
});

describe('the trade note editor still has neither', () => {
  test('its schema has no heading / task nodes', () => {
    const e = makeNote();
    const nodes = Object.keys(e.schema.nodes);
    expect(nodes).not.toContain('heading');
    expect(nodes).not.toContain('taskList');
    expect(nodes).not.toContain('taskItem');
  });

  test('pasted headings and task lists become plain paragraphs in a note', () => {
    const e = makeNote();
    e.view.pasteHTML(
      '<h2>Head</h2><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>task</p></li></ul>',
    );
    const raw = json(e);
    expect(tradeNoteDoc.safeParse(raw).success).toBe(true);
    const text = JSON.stringify(raw);
    expect(text).not.toContain('heading');
    expect(text).not.toContain('taskList');
    expect(text).toContain('Head');
    expect(text).toContain('task');
  });

  test('a playbook doc normalized as a note keeps its text, drops the playbook nodes', () => {
    const doc = normalizeTradeNoteJson(
      make(
        '<h2>H</h2><ul data-type="taskList"><li data-type="taskItem"><p>t</p></li></ul>',
      ).getJSON(),
    );
    expect(tradeNoteDoc.safeParse(doc).success).toBe(true);
    expect(doc.content).toEqual([p('H'), p('t')] as never);
  });
});

describe('normalizeTradePlaybookJson (hand-made input)', () => {
  test('heading levels mapped, extra attrs dropped, checked coerced, nested blocks lifted out', () => {
    const doc = normalizeTradePlaybookJson({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1, id: 'x' },
          content: [{ type: 'text', text: 'one' }],
        },
        { type: 'heading', content: [{ type: 'text', text: 'no attrs' }] },
        {
          type: 'heading',
          attrs: { level: 4 },
          content: [{ type: 'text', text: 'four' }],
        },
        {
          type: 'heading',
          attrs: { level: 3 },
          content: [{ type: 'hardBreak' }],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: 'yes' },
              content: [
                p('a'),
                {
                  type: 'heading',
                  attrs: { level: 2 },
                  content: [{ type: 'text', text: 'lifted' }],
                },
                {
                  type: 'taskList',
                  content: [
                    {
                      type: 'taskItem',
                      attrs: { checked: true },
                      content: [p('b')],
                    },
                  ],
                },
              ],
            },
            { type: 'taskItem', attrs: { checked: true } },
          ],
        },
        { type: 'taskList', content: [] },
      ],
    });
    expect(tradePlaybookDocShape.safeParse(doc).success).toBe(true);
    expect(doc.content).toEqual([
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'one' }],
      },
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'no attrs' }],
      },
      p('four'),
      { type: 'heading', attrs: { level: 3 } },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: false }, content: [p('a')] },
          {
            type: 'taskItem',
            attrs: { checked: true },
            content: [{ type: 'paragraph' }],
          },
        ],
      },
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'lifted' }],
      },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: true }, content: [p('b')] },
        ],
      },
    ] as never);
  });

  test('garbage in → one empty paragraph', () => {
    for (const v of [null, undefined, 1, 'x', {}, { type: 'doc' }])
      expect(normalizeTradePlaybookJson(v)).toEqual({
        type: 'doc',
        content: [{ type: 'paragraph' }],
      });
  });
});
