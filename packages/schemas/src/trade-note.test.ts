import { describe, expect, test } from 'bun:test';
import {
  TRADE_NOTE_MAX_CHARS,
  type TradeNoteDoc,
  tradeNoteDoc,
  tradeNoteIsEmpty,
  tradeNotePlainText,
} from './trade-note';

const p = (...texts: { text: string; marks?: string[] }[]) => ({
  type: 'paragraph',
  content: texts.map((t) => ({
    type: 'text',
    text: t.text,
    ...(t.marks ? { marks: t.marks.map((m) => ({ type: m })) } : {}),
  })),
});
const item = (text: string) => ({ type: 'listItem', content: [p({ text })] });

/** Every node / mark the allowlist knows, as Tiptap v3's getJSON emits it */
const full = {
  type: 'doc',
  content: [
    p({ text: '突破 ' }, { text: '日线', marks: ['bold'] }, { text: '前高' }),
    { type: 'paragraph' },
    { type: 'bulletList', content: [item('量能放大'), item('资金费为负')] },
    {
      type: 'orderedList',
      attrs: { start: 3, type: null },
      content: [item('止损 61000'), item('目标 68000')],
    },
    p({ text: '仓位 1R', marks: ['bold', 'italic'] }),
  ],
};

describe('tradeNoteDoc allowlist', () => {
  test('every allowed node, mark and attr passes', () => {
    expect(tradeNoteDoc.safeParse(full).success).toBe(true);
  });

  test('a script / unknown node is rejected, not stripped', () => {
    const doc = {
      type: 'doc',
      content: [{ type: 'codeBlock', content: [{ type: 'text', text: 'x' }] }],
    };
    expect(tradeNoteDoc.safeParse(doc).success).toBe(false);
    const html = {
      type: 'doc',
      content: [{ type: 'script', text: 'alert(1)' }],
    };
    expect(tradeNoteDoc.safeParse(html).success).toBe(false);
  });

  test('an unknown mark is rejected', () => {
    const doc = { type: 'doc', content: [p({ text: 'x', marks: ['strike'] })] };
    expect(tradeNoteDoc.safeParse(doc).success).toBe(false);
  });

  test('a link (href attr) is rejected, as mark or as attr on an allowed mark', () => {
    const link = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'x',
              marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
            },
          ],
        },
      ],
    };
    expect(tradeNoteDoc.safeParse(link).success).toBe(false);
    const sneaky = structuredClone(link);
    sneaky.content[0]!.content[0]!.marks[0]!.type = 'bold';
    expect(tradeNoteDoc.safeParse(sneaky).success).toBe(false);
  });

  test('extra keys and non-null list-style types are rejected', () => {
    const extraOnText = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'x', style: 'color:red' }],
        },
      ],
    };
    expect(tradeNoteDoc.safeParse(extraOnText).success).toBe(false);
    const styled = structuredClone(full);
    (styled.content[3] as { attrs: unknown }).attrs = { start: 1, type: 'a' };
    expect(tradeNoteDoc.safeParse(styled).success).toBe(false);
    const zeroStart = structuredClone(full);
    (zeroStart.content[3] as { attrs: unknown }).attrs = { start: 0 };
    expect(tradeNoteDoc.safeParse(zeroStart).success).toBe(false);
  });

  test('nested lists are rejected (listItem holds paragraphs only)', () => {
    const nested = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                p({ text: 'a' }),
                { type: 'bulletList', content: [item('b')] },
              ],
            },
          ],
        },
      ],
    };
    expect(tradeNoteDoc.safeParse(nested).success).toBe(false);
  });

  test(`plain text over ${TRADE_NOTE_MAX_CHARS} characters is rejected; at the cap it passes`, () => {
    const at = { type: 'doc', content: [p({ text: '字'.repeat(1000) })] };
    expect(tradeNoteDoc.safeParse(at).success).toBe(true);
    const over = { type: 'doc', content: [p({ text: '字'.repeat(1001) })] };
    const r = tradeNoteDoc.safeParse(over);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe('note_too_long');
    // Counted by code point: 1000 emoji are 2000 UTF-16 units but pass
    const emoji = { type: 'doc', content: [p({ text: '📈'.repeat(1000) })] };
    expect(tradeNoteDoc.safeParse(emoji).success).toBe(true);
  });

  test('an empty document is valid, and counts as empty (= delete)', () => {
    const blank = { type: 'doc', content: [{ type: 'paragraph' }] };
    expect(tradeNoteDoc.safeParse(blank).success).toBe(true);
    expect(tradeNoteIsEmpty(blank as TradeNoteDoc)).toBe(true);
    const spaces = { type: 'doc', content: [p({ text: '   ' })] };
    expect(tradeNoteIsEmpty(spaces as TradeNoteDoc)).toBe(true);
    expect(tradeNoteIsEmpty(full as TradeNoteDoc)).toBe(false);
    // A doc with no blocks at all is not a Tiptap shape
    expect(tradeNoteDoc.safeParse({ type: 'doc', content: [] }).success).toBe(
      false,
    );
  });
});

describe('tradeNotePlainText', () => {
  test('lines per paragraph / item, bullets and numbering from start', () => {
    expect(tradeNotePlainText(full as TradeNoteDoc)).toBe(
      [
        '突破 日线前高',
        '',
        '• 量能放大',
        '• 资金费为负',
        '3. 止损 61000',
        '4. 目标 68000',
        '仓位 1R',
      ].join('\n'),
    );
  });
});
