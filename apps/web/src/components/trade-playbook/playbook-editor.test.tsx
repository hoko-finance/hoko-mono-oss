import { describe, expect, mock, test } from 'bun:test';
import { type TradePlaybookDoc, tradePlaybookDoc } from '@hoko/schemas';
import { act, render, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { t } from '@/i18n';
import { setupDom } from '../../test/dom';
import type { PlaybookEditorHandle } from './types';

// The lazy wrapper's error boundary reports through lib/telemetry, which
// reads constants Vite injects at build time; under bun they're provided
// here. Same values as trade-note-dialog.test.tsx (one module registry per
// run: whoever evaluates first pins them), reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const { PlaybookEditor } = await import('./playbook-editor');

setupDom();

const SEED: TradePlaybookDoc = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 2 },
      content: [{ type: 'text', text: 'Before entry' }],
    },
    {
      type: 'taskList',
      content: [
        {
          type: 'taskItem',
          attrs: { checked: false },
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'Trend' }] },
          ],
        },
      ],
    },
  ],
};

/** Renders through the lazy wrapper and waits until the chunk has landed */
async function mount(disabled = false) {
  const onChange = mock((_: TradePlaybookDoc) => {});
  const ref = createRef<PlaybookEditorHandle>();
  const { container } = render(
    <PlaybookEditor
      ref={ref}
      initial={SEED}
      onChange={onChange}
      disabled={disabled}
    />,
  );
  const view = within(container);
  await waitFor(() => view.getByRole('textbox'));
  const checkbox = view.getByRole('checkbox', {
    name: t('trade-playbook-task-checkbox', { text: 'Trend' }),
  }) as HTMLInputElement;
  return { onChange, ref, view, checkbox };
}

describe('PlaybookEditor', () => {
  test('lazy wrapper lands the editor; the toolbar is Toggles with labels, playbook tools included', async () => {
    const { view } = await mount();
    const bar = within(
      view.getByRole('toolbar', { name: t('trade-playbook-formatting') }),
    );
    const names = [
      t('trade-playbook-heading-2'),
      t('trade-playbook-heading-3'),
      t('trade-note-bullet-list'),
      t('trade-note-ordered-list'),
      t('trade-playbook-task-list'),
      t('trade-note-bold'),
      t('trade-note-italic'),
    ];
    expect(
      bar.getAllByRole('button').map((b) => b.getAttribute('aria-label')),
    ).toEqual(names);
    for (const name of names) {
      const button = bar.getByRole('button', { name });
      expect(button.dataset.slot).toBe('toggle');
      // No native tooltip: the kit Tooltip carries the hint
      expect(button.getAttribute('title')).toBeNull();
    }
    // The selection starts in the heading: its Toggle shows pressed. Pins
    // the span-wrapped trigger: with the Toggle itself as the tooltip
    // trigger, the tooltip's data-state="closed" overwrote on / off
    const state = (name: string) =>
      bar.getByRole('button', { name }).dataset.state;
    expect(state(t('trade-playbook-heading-2'))).toBe('on');
    expect(state(t('trade-playbook-heading-3'))).toBe('off');
  });

  test('ticking a checkbox is an edit: onChange gets a valid doc with checked: true', async () => {
    const { onChange, checkbox, ref } = await mount();
    expect(checkbox.checked).toBe(false);
    await act(async () => checkbox.click());
    expect(onChange).toHaveBeenCalled();
    const doc = onChange.mock.calls.at(-1)?.[0];
    expect(tradePlaybookDoc.safeParse(doc).success).toBe(true);
    expect(doc?.content[1]).toMatchObject({
      type: 'taskList',
      content: [{ type: 'taskItem', attrs: { checked: true } }],
    });
    // The handle reads the same document without waiting for onChange
    expect(ref.current?.getDoc()).toEqual(doc as TradePlaybookDoc);
  });

  test('read-only: the checkbox can’t be ticked, toolbar disabled', async () => {
    const { onChange, checkbox, ref, view } = await mount(true);
    expect(view.getByRole('textbox').getAttribute('contenteditable')).toBe(
      'false',
    );
    await act(async () => checkbox.click());
    expect(checkbox.checked).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(ref.current?.getDoc()).toEqual(SEED);
    for (const b of within(
      view.getByRole('toolbar', { name: t('trade-playbook-formatting') }),
    ).getAllByRole('button'))
      expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  test('the handle returns the seed, normalized, before any edit', async () => {
    const { ref } = await mount();
    expect(ref.current?.getDoc()).toEqual(SEED);
  });
});
