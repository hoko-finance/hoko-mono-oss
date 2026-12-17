import { describe, expect, test } from 'bun:test';
import {
  TRADE_PLAYBOOK_MAX_CHARS,
  type TradePlaybookDoc,
  tradePlaybookCreateRequest,
  tradePlaybookDoc,
  tradePlaybookLength,
  tradePlaybookPlainText,
  tradePlaybookTitle,
  tradePlaybookUpdateRequest,
} from './trade-playbook';

const p = (...texts: { text: string; marks?: string[] }[]) => ({
  type: 'paragraph',
  content: texts.map((t) => ({
    type: 'text',
    text: t.text,
    ...(t.marks ? { marks: t.marks.map((m) => ({ type: m })) } : {}),
  })),
});
const item = (text: string) => ({ type: 'listItem', content: [p({ text })] });

/**
 * Every node / mark / attr the allowlist knows, in the exact shape Tiptap
 * v3 (3.35) writes in `editor.getJSON()`: Heading always carries
 * `attrs.level`, TaskItem always `attrs.checked` (false included), an empty
 * heading / paragraph has no `content`, OrderedList writes `type: null`.
 * The taskList part was captured from a headless editor with
 * @tiptap/extension-list's TaskList + TaskItem.
 */
const full = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 2 },
      content: [{ type: 'text', text: '入场' }],
    },
    p({ text: '只做 ' }, { text: '日线', marks: ['bold'] }, { text: '方向' }),
    { type: 'heading', attrs: { level: 3 } },
    {
      type: 'taskList',
      content: [
        {
          type: 'taskItem',
          attrs: { checked: true },
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: '看资金费' }],
            },
          ],
        },
        {
          type: 'taskItem',
          attrs: { checked: false },
          content: [{ type: 'paragraph' }, p({ text: '续行' })],
        },
      ],
    },
    { type: 'bulletList', content: [item('量能放大')] },
    {
      type: 'orderedList',
      attrs: { start: 1, type: null },
      content: [item('止损'), item('目标')],
    },
    { type: 'paragraph' },
  ],
};

describe('tradePlaybookDoc allowlist', () => {
  test('every allowed node, mark and attr passes (Tiptap getJSON shape)', () => {
    const r = tradePlaybookDoc.safeParse(full);
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
  });

  test('a node outside the allowlist is rejected, not stripped', () => {
    for (const node of [
      { type: 'codeBlock', content: [{ type: 'text', text: 'x' }] },
      { type: 'blockquote', content: [p({ text: 'x' })] },
      { type: 'image', attrs: { src: 'https://x' } },
      { type: 'horizontalRule' },
    ]) {
      const r = tradePlaybookDoc.safeParse({ type: 'doc', content: [node] });
      expect(r.success).toBe(false);
    }
    // An unknown mark, and a link smuggled as an attr on bold
    const strike = {
      type: 'doc',
      content: [p({ text: 'x', marks: ['strike'] })],
    };
    expect(tradePlaybookDoc.safeParse(strike).success).toBe(false);
    const sneaky = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'x',
              marks: [{ type: 'bold', attrs: { href: 'javascript:alert(1)' } }],
            },
          ],
        },
      ],
    };
    expect(tradePlaybookDoc.safeParse(sneaky).success).toBe(false);
  });

  test('heading levels other than 2 / 3 are rejected, as are missing / extra attrs', () => {
    for (const attrs of [{ level: 1 }, { level: 4 }, { level: '2' }, {}]) {
      const doc = {
        type: 'doc',
        content: [
          { type: 'heading', attrs, content: [{ type: 'text', text: 'x' }] },
        ],
      };
      expect(tradePlaybookDoc.safeParse(doc).success).toBe(false);
    }
    const noAttrs = {
      type: 'doc',
      content: [{ type: 'heading', content: [{ type: 'text', text: 'x' }] }],
    };
    expect(tradePlaybookDoc.safeParse(noAttrs).success).toBe(false);
    const extra = {
      type: 'doc',
      content: [{ type: 'heading', attrs: { level: 2, textAlign: 'left' } }],
    };
    expect(tradePlaybookDoc.safeParse(extra).success).toBe(false);
  });

  test('task items need a boolean checked and paragraph content', () => {
    const task = (attrs: unknown, content: unknown[] = [p({ text: 'x' })]) => ({
      type: 'doc',
      content: [
        { type: 'taskList', content: [{ type: 'taskItem', attrs, content }] },
      ],
    });
    expect(tradePlaybookDoc.safeParse(task({ checked: false })).success).toBe(
      true,
    );
    expect(tradePlaybookDoc.safeParse(task({ checked: 'true' })).success).toBe(
      false,
    );
    expect(tradePlaybookDoc.safeParse(task({})).success).toBe(false);
    expect(
      tradePlaybookDoc.safeParse(task({ checked: true }, [])).success,
    ).toBe(false);
    // A heading inside a task item is not a paragraph
    const heading = { type: 'heading', attrs: { level: 2 } };
    expect(
      tradePlaybookDoc.safeParse(task({ checked: true }, [heading])).success,
    ).toBe(false);
  });

  test('nested lists are rejected, task lists included', () => {
    const nestedTask = {
      type: 'doc',
      content: [
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [
                p({ text: 'a' }),
                {
                  type: 'taskList',
                  content: [
                    {
                      type: 'taskItem',
                      attrs: { checked: false },
                      content: [p({ text: 'b' })],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(tradePlaybookDoc.safeParse(nestedTask).success).toBe(false);
    const bulletInTask = structuredClone(nestedTask);
    (bulletInTask.content[0]!.content[0]!.content as unknown[])[1] = {
      type: 'bulletList',
      content: [item('b')],
    };
    expect(tradePlaybookDoc.safeParse(bulletInTask).success).toBe(false);
    const taskInBullet = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                p({ text: 'a' }),
                {
                  type: 'taskList',
                  content: [
                    {
                      type: 'taskItem',
                      attrs: { checked: false },
                      content: [p({ text: 'b' })],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(tradePlaybookDoc.safeParse(taskInBullet).success).toBe(false);
  });

  test(`plain text over ${TRADE_PLAYBOOK_MAX_CHARS} characters is rejected; at the cap it passes`, () => {
    const at = {
      type: 'doc',
      content: [p({ text: '字'.repeat(TRADE_PLAYBOOK_MAX_CHARS) })],
    };
    expect(tradePlaybookDoc.safeParse(at).success).toBe(true);
    const over = {
      type: 'doc',
      content: [p({ text: '字'.repeat(TRADE_PLAYBOOK_MAX_CHARS + 1) })],
    };
    const r = tradePlaybookDoc.safeParse(over);
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe('playbook_too_long');
    // Counted by code point
    const emoji = {
      type: 'doc',
      content: [p({ text: '📈'.repeat(TRADE_PLAYBOOK_MAX_CHARS) })],
    };
    expect(tradePlaybookDoc.safeParse(emoji).success).toBe(true);
    // Task prefixes count: 2 characters each, as the counter shows them
    const tasks = {
      type: 'doc',
      content: [
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: false },
              content: [p({ text: 'x'.repeat(TRADE_PLAYBOOK_MAX_CHARS - 1) })],
            },
          ],
        },
      ],
    };
    expect(tradePlaybookDoc.safeParse(tasks).success).toBe(false);
  });

  test('the caps are wider than a note: a 300-item list passes', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: Array.from({ length: 300 }, (_, i) => item(`${i}`)),
        },
      ],
    };
    expect(tradePlaybookDoc.safeParse(doc).success).toBe(true);
  });
});

describe('tradePlaybookPlainText', () => {
  test('headings on their own line, task items with ☐ / ☑, lists as notes', () => {
    expect(tradePlaybookPlainText(full as TradePlaybookDoc)).toBe(
      [
        '入场',
        '只做 日线方向',
        '',
        '☑ 看资金费',
        '☐ ',
        '续行',
        '• 量能放大',
        '1. 止损',
        '2. 目标',
        '',
      ].join('\n'),
    );
    expect(tradePlaybookLength(full as TradePlaybookDoc)).toBe(
      Array.from(tradePlaybookPlainText(full as TradePlaybookDoc)).length,
    );
  });
});

describe('title and requests', () => {
  test('title is trimmed, 1–60 characters by code point', () => {
    expect(tradePlaybookTitle.parse('  突破策略  ')).toBe('突破策略');
    expect(tradePlaybookTitle.safeParse('   ').success).toBe(false);
    expect(tradePlaybookTitle.safeParse('').success).toBe(false);
    expect(tradePlaybookTitle.safeParse('字'.repeat(60)).success).toBe(true);
    expect(tradePlaybookTitle.safeParse(` ${'字'.repeat(60)} `).success).toBe(
      true,
    );
    expect(tradePlaybookTitle.safeParse('字'.repeat(61)).success).toBe(false);
    expect(tradePlaybookTitle.safeParse('📈'.repeat(60)).success).toBe(true);
  });

  test('create: body optional; unknown fields rejected', () => {
    expect(tradePlaybookCreateRequest.safeParse({ title: 'a' }).success).toBe(
      true,
    );
    expect(
      tradePlaybookCreateRequest.safeParse({ title: 'a', body: full }).success,
    ).toBe(true);
    expect(tradePlaybookCreateRequest.safeParse({ body: full }).success).toBe(
      false,
    );
    expect(
      tradePlaybookCreateRequest.safeParse({ title: 'a', doc: full }).success,
    ).toBe(false);
  });

  test('update: baseUpdatedAt required, and at least one of title / body', () => {
    expect(
      tradePlaybookUpdateRequest.safeParse({ title: 'a', baseUpdatedAt: 1 })
        .success,
    ).toBe(true);
    expect(tradePlaybookUpdateRequest.safeParse({ title: 'a' }).success).toBe(
      false,
    );
    expect(
      tradePlaybookUpdateRequest.safeParse({ baseUpdatedAt: 1 }).success,
    ).toBe(false);
    expect(
      tradePlaybookUpdateRequest.safeParse({
        body: full,
        baseUpdatedAt: 1,
        titel: 'typo',
      }).success,
    ).toBe(false);
  });
});
