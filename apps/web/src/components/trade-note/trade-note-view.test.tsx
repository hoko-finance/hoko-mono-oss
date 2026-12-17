import { describe, expect, test } from 'bun:test';
import type { TradeNoteView as Note, TradeNoteDoc } from '@hoko/schemas';
import { render } from '@testing-library/react';
import { t } from '@/i18n';
import { setupDom } from '../../test/dom';
import { TradeNoteIcon } from './trade-note-icon';
import { fmtNoteTime, TradeNoteBody, TradeNoteView } from './trade-note-view';

setupDom();

const DOC: TradeNoteDoc = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Plain ' },
        { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' ' },
        {
          type: 'text',
          text: 'both',
          marks: [{ type: 'bold' }, { type: 'italic' }],
        },
      ],
    },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'b1' }] },
            { type: 'paragraph', content: [{ type: 'text', text: 'b1 more' }] },
          ],
        },
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'b2', marks: [{ type: 'italic' }] },
              ],
            },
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
            { type: 'paragraph', content: [{ type: 'text', text: 'o3' }] },
          ],
        },
      ],
    },
    { type: 'paragraph' },
  ],
};

/** Tags only, children in order: the structure without class noise */
function shape(el: Element): unknown {
  const kids = [...el.childNodes].map((n) =>
    n.nodeType === 3 ? n.textContent : shape(n as Element),
  );
  return { [el.tagName.toLowerCase()]: kids };
}

const note = (over: Partial<Note>): Note => ({
  id: crypto.randomUUID(),
  kind: 'open',
  doc: DOC,
  at: Date.UTC(2026, 11, 1, 6, 32),
  updatedAt: Date.UTC(2026, 11, 1, 6, 32),
  ...over,
});

describe('TradeNoteBody', () => {
  test('maps paragraphs, lists (with start), multi-paragraph items and marks', () => {
    const { container } = render(<TradeNoteBody doc={DOC} />);
    const root = container.firstElementChild;
    if (!root) throw new Error('no root');
    expect(shape(root)).toEqual({
      div: [
        {
          p: [
            'Plain ',
            { strong: ['bold'] },
            ' ',
            { strong: [{ em: ['both'] }] },
          ],
        },
        {
          ul: [
            { li: [{ p: ['b1'] }, { p: ['b1 more'] }] },
            { li: [{ p: [{ em: ['b2'] }] }] },
          ],
        },
        { ol: [{ li: [{ p: ['o3'] }] }] },
        // A blank line keeps its height
        { p: [{ br: [] }] },
      ],
    });
    expect(root.querySelector('ol')?.getAttribute('start')).toBe('3');
  });

  test('anything outside the allowlist is not rendered — nested lists, headings, links, images, raw HTML in text', () => {
    const evil = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 1 },
          content: [{ type: 'text', text: 'H1' }],
        },
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: '<img src=x onerror=alert(1)>',
              marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
            },
            { type: 'image', attrs: { src: 'x' } },
            { type: 'hardBreak' },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'top' }] },
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      content: [
                        {
                          type: 'paragraph',
                          content: [{ type: 'text', text: 'nested' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            { type: 'blockquote', content: [] },
          ],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: 'code' }] },
      ],
    } as unknown as TradeNoteDoc;
    const { container } = render(<TradeNoteBody doc={evil} />);
    const root = container.firstElementChild;
    if (!root) throw new Error('no root');
    expect(shape(root)).toEqual({
      div: [
        { p: ['<img src=x onerror=alert(1)>'] },
        { ul: [{ li: [{ p: ['top'] }] }] },
      ],
    });
    expect(root.querySelector('img, a, h1, pre, blockquote')).toBeNull();
    expect(root.textContent).not.toContain('nested');
    expect(root.textContent).not.toContain('H1');
  });

  test('not a doc at all → renders an empty container, no throw', () => {
    for (const bad of [null, 'x', { type: 'paragraph' }, { type: 'doc' }]) {
      const { container, unmount } = render(
        <TradeNoteBody doc={bad as unknown as TradeNoteDoc} />,
      );
      expect(container.firstElementChild?.childNodes.length).toBe(0);
      unmount();
    }
  });
});

describe('TradeNoteView', () => {
  test('one note: no label', () => {
    const { container } = render(<TradeNoteView notes={[note({})]} />);
    expect(container.textContent).not.toContain(t('trade-note-kind-open'));
    expect(container.querySelectorAll('section').length).toBe(1);
  });

  test('several notes: each labelled kind + time, in the given order', () => {
    const a = note({ kind: 'open', at: Date.UTC(2026, 11, 1, 6, 32) });
    const b = note({ kind: 'add', at: Date.UTC(2026, 11, 2, 1, 5) });
    const c = note({ kind: 'position', at: Date.UTC(2026, 11, 3, 9, 0) });
    const { container } = render(<TradeNoteView notes={[a, b, c]} />);
    const labels = [...container.querySelectorAll('section')].map(
      (s) => s.firstElementChild?.textContent,
    );
    expect(labels).toEqual([
      `${t('trade-note-kind-open')}${fmtNoteTime(a.at)}`,
      `${t('trade-note-kind-add')}${fmtNoteTime(b.at)}`,
      `${t('trade-note-kind-position')}${fmtNoteTime(c.at)}`,
    ]);
  });

  test('labels="always" / "never" override the count rule', () => {
    const one = render(<TradeNoteView notes={[note({})]} labels='always' />);
    expect(one.container.textContent).toContain(t('trade-note-kind-open'));
    one.unmount();
    const two = render(
      <TradeNoteView
        notes={[note({}), note({ kind: 'add' })]}
        labels='never'
      />,
    );
    expect(two.container.textContent).not.toContain(t('trade-note-kind-add'));
  });

  test('compact: smaller text and a scrolling max height', () => {
    const { container } = render(<TradeNoteView notes={[note({})]} compact />);
    const root = container.firstElementChild;
    expect(root?.className).toContain('max-h-64');
    expect(root?.className).toContain('overflow-y-auto');
    expect(root?.querySelector('section > div')?.className).toContain(
      'text-xs',
    );
  });

  test('no notes → nothing', () => {
    const { container } = render(<TradeNoteView notes={[]} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('TradeNoteIcon', () => {
  test('labelled by whether a note exists; click does not reach the row', () => {
    let row = 0;
    let icon = 0;
    const { container } = render(
      // biome-ignore lint/a11y/noStaticElementInteractions: test harness for click bubbling
      // biome-ignore lint/a11y/useKeyWithClickEvents: test harness for click bubbling
      <div onClick={() => row++}>
        <TradeNoteIcon onClick={() => icon++} />
        <TradeNoteIcon hasNote={false} />
      </div>,
    );
    const [view, add] = [...container.querySelectorAll('button')];
    expect(view?.getAttribute('aria-label')).toBe(t('trade-note-view-note'));
    expect(add?.getAttribute('aria-label')).toBe(t('trade-note-add-note'));
    expect(view?.getAttribute('type')).toBe('button');
    view?.click();
    expect(icon).toBe(1);
    expect(row).toBe(0);
  });
});
