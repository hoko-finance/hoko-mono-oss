import { afterEach, describe, expect, test } from 'bun:test';
import { tradeNoteDoc } from '@hoko/schemas';
import { Editor } from '@tiptap/core';
import { setupDom } from '../../test/dom';
import { tradeNoteExtensions } from './extensions';
import { normalizeTradeNoteJson } from './normalize';

/**
 * Whatever the editor can hold must pass the server's `tradeNoteDoc` — a
 * shape the editor produces but the server rejects is a 400 on save with
 * the user's text stuck in the dialog. Headless Tiptap with the real
 * extension list, fed what users type and paste.
 */
setupDom();

let editor: Editor | undefined;
afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

function make(content?: string): Editor {
  editor = new Editor({ extensions: tradeNoteExtensions(), content });
  return editor;
}

/** What the dialog would send: normalized editor output */
function out(e: Editor) {
  return normalizeTradeNoteJson(e.getJSON());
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

describe('editor output passes tradeNoteDoc', () => {
  test('raw getJSON() of a typical note is already valid (Tiptap writes orderedList type: null)', () => {
    const e = make(
      '<p>Breakout <strong>retest</strong> <em>held</em></p><ul><li><p>a</p></li></ul><ol start="3"><li><p>b</p></li></ol>',
    );
    expect(tradeNoteDoc.safeParse(e.getJSON()).success).toBe(true);
    expect(out(e)).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Breakout ' },
            { type: 'text', text: 'retest', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' ' },
            { type: 'text', text: 'held', marks: [{ type: 'italic' }] },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'a' }] },
              ],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: 3, type: null },
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'b' }] },
              ],
            },
          ],
        },
      ],
    });
  });

  test('an empty editor is a valid (empty) doc', () => {
    const e = make();
    expect(tradeNoteDoc.safeParse(e.getJSON()).success).toBe(true);
    expect(out(e)).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] });
  });

  test('pasted headings, links, code, quotes, images arrive as plain paragraphs / text', () => {
    const e = make();
    e.view.pasteHTML(
      '<h1>Title</h1><p>see <a href="https://x.test">link</a> and <code>code</code> <u>u</u> <s>s</s></p><blockquote><p>quote</p></blockquote><pre><code>block</code></pre><img src="x.png"><table><tr><td>cell</td></tr></table>',
    );
    const doc = out(e);
    expect(tradeNoteDoc.safeParse(e.getJSON()).success).toBe(true);
    expect(tradeNoteDoc.safeParse(doc).success).toBe(true);
    const text = JSON.stringify(doc);
    for (const word of ['Title', 'link', 'code', 'quote', 'block', 'cell'])
      expect(text).toContain(word);
    expect(text).not.toContain('href');
  });

  test('a pasted nested list is flattened (listItem holds paragraphs only)', () => {
    const e = make();
    e.view.pasteHTML(
      '<ul><li>outer<ul><li>inner<ol><li>deep</li></ol></li></ul></li><li>next</li></ul>',
    );
    const raw = e.getJSON();
    expect(tradeNoteDoc.safeParse(raw).success).toBe(true);
    const text = JSON.stringify(raw);
    for (const word of ['outer', 'inner', 'deep', 'next'])
      expect(text).toContain(word);
  });

  test('pasted <ol type="a" start="0"> loses the style and gets a positive start', () => {
    const e = make();
    e.view.pasteHTML('<ol type="a" start="0"><li>x</li></ol>');
    const raw = e.getJSON();
    expect(tradeNoteDoc.safeParse(raw).success).toBe(true);
    expect(raw.content?.[0]?.attrs).toEqual({ start: 1, type: null });
  });

  test('pasted hard breaks / br do not produce a hardBreak node', () => {
    const e = make();
    e.view.pasteHTML('<p>line one<br>line two</p>');
    expect(tradeNoteDoc.safeParse(e.getJSON()).success).toBe(true);
  });
});

describe('typing', () => {
  test('"- " and "1. " input rules make lists', () => {
    const e = make();
    e.commands.focus('end');
    type(e, '- a');
    expect(e.getJSON().content?.[0]?.type).toBe('bulletList');

    const e2 = make();
    e2.commands.focus('end');
    type(e2, '1. b');
    expect(e2.getJSON().content?.[0]?.type).toBe('orderedList');
    expect(tradeNoteDoc.safeParse(e2.getJSON()).success).toBe(true);
  });

  test('"0. " makes start 0 in the editor; the normalized output is start 1', () => {
    const e = make();
    e.commands.focus('end');
    type(e, '0. x');
    const doc = out(e);
    expect(doc.content[0]).toMatchObject({
      type: 'orderedList',
      attrs: { start: 1, type: null },
    });
    expect(tradeNoteDoc.safeParse(doc).success).toBe(true);
  });

  test('"- " inside a list item does not nest a list', () => {
    const e = make('<ul><li><p></p></li></ul>');
    e.commands.focus('end');
    type(e, '- y');
    expect(tradeNoteDoc.safeParse(e.getJSON()).success).toBe(true);
  });

  test('Tab / Shift-Tab are not handled inside a list (no sink / lift)', () => {
    const html = '<ul><li><p>a</p></li><li><p>b</p></li></ul>';
    const e = make(html);
    e.commands.focus('end');
    const before = e.getJSON();
    for (const shiftKey of [false, true]) {
      const ev = new KeyboardEvent('keydown', { key: 'Tab', shiftKey });
      const handled = e.view.someProp('handleKeyDown', (f) => f(e.view, ev));
      // Unhandled = the browser moves focus as for any other field
      expect(handled ?? false).toBe(false);
    }
    expect(e.getJSON()).toEqual(before);
    // And why it must stay unbound: with listItem = paragraph+, the stock
    // sink command doesn't fail quietly, it throws
    expect(() => e.commands.sinkListItem('listItem')).toThrow();
  });

  test('Tab at the start of a paragraph after a list does not pull it into the list', () => {
    const e = make('<ul><li><p>a</p></li></ul><p>b</p>');
    e.commands.focus('end');
    e.commands.setTextSelection(e.state.doc.content.size - 2);
    const before = e.getJSON();
    const ev = new KeyboardEvent('keydown', { key: 'Tab' });
    e.view.someProp('handleKeyDown', (f) => f(e.view, ev));
    expect(e.getJSON()).toEqual(before);
  });

  test('Backspace at the start of the first item lifts it out, still valid', () => {
    const e = make('<ul><li><p>a</p></li><li><p>b</p></li></ul>');
    e.commands.setTextSelection(3);
    const ev = new KeyboardEvent('keydown', { key: 'Backspace' });
    const handled = e.view.someProp('handleKeyDown', (f) => f(e.view, ev));
    expect(handled).toBe(true);
    expect(e.getJSON().content?.[0]?.type).toBe('paragraph');
    expect(tradeNoteDoc.safeParse(e.getJSON()).success).toBe(true);
  });

  test('toolbar commands toggle lists and marks into valid docs', () => {
    const e = make('<p>abc</p>');
    e.commands.selectAll();
    e.chain().toggleBold().toggleItalic().run();
    e.commands.toggleBulletList();
    expect(tradeNoteDoc.safeParse(e.getJSON()).success).toBe(true);
    e.commands.toggleOrderedList();
    expect(tradeNoteDoc.safeParse(e.getJSON()).success).toBe(true);
    expect(e.getJSON().content?.[0]?.type).toBe('orderedList');
  });
});

describe('normalizeTradeNoteJson (hand-made input)', () => {
  test('drops unknown nodes / marks / attrs, flattens nested lists, keeps text', () => {
    const doc = normalizeTradeNoteJson({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1 },
          content: [{ type: 'text', text: 'H' }],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: 'a',
                      marks: [
                        { type: 'link', attrs: { href: 'x' } },
                        { type: 'bold' },
                        { type: 'bold' },
                      ],
                    },
                  ],
                },
                {
                  type: 'orderedList',
                  attrs: { start: -2, type: 'i' },
                  content: [
                    {
                      type: 'listItem',
                      content: [
                        {
                          type: 'paragraph',
                          content: [{ type: 'text', text: 'b' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        { type: 'image', attrs: { src: 'x' } },
        { type: 'paragraph', content: [{ type: 'hardBreak' }] },
      ],
    });
    expect(tradeNoteDoc.safeParse(doc).success).toBe(true);
    expect(doc).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'H' }] },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'a', marks: [{ type: 'bold' }] },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'orderedList',
          attrs: { start: 1, type: null },
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'b' }] },
              ],
            },
          ],
        },
        { type: 'paragraph' },
      ],
    });
  });

  test('garbage in → one empty paragraph', () => {
    for (const v of [null, undefined, 1, 'x', {}, { type: 'doc' }])
      expect(normalizeTradeNoteJson(v)).toEqual({
        type: 'doc',
        content: [{ type: 'paragraph' }],
      });
  });
});
