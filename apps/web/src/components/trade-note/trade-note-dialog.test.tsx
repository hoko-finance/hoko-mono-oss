import { describe, expect, mock, test } from 'bun:test';
import { TRADE_NOTE_MAX_CHARS, type TradeNoteDoc } from '@hoko/schemas';
import { act, render, waitFor, within } from '@testing-library/react';
import { t } from '@/i18n';
import { setupDom } from '../../test/dom';
import type { TradeNoteDialogProps } from './trade-note-dialog';

// The editor's error boundary reports through lib/telemetry, which reads
// constants Vite injects at build time; under bun they're provided here.
// Same values as tests/web-exception-scrub.test.ts and
// perp-account-mode-gate.test.tsx (one module registry per run: whoever
// evaluates first pins them), reporting off
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});
const { TradeNoteDialog } = await import('./trade-note-dialog');

setupDom();

const para = (text: string): TradeNoteDoc => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

/** The dialog portals to body; wait until the lazy editor has landed */
async function open(props: Partial<TradeNoteDialogProps>) {
  const onSave = mock((_: TradeNoteDoc | null) => {});
  const onClose = mock(() => {});
  render(<TradeNoteDialog onSave={onSave} onClose={onClose} {...props} />);
  const body = within(document.body);
  await waitFor(() => body.getByRole('textbox'));
  const button = (name: string) => body.getByRole('button', { name });
  return { onSave, onClose, body, button };
}

describe('TradeNoteDialog', () => {
  test('new note, saved empty → onSave(null)', async () => {
    const { onSave, button } = await open({});
    await act(async () => button(t('trade-note-save')).click());
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).toBeNull();
  });

  test('existing note saved unchanged → the same doc back', async () => {
    const doc = para('Breakout retest');
    const { onSave, button, body } = await open({ initial: doc });
    expect(body.getByRole('textbox').textContent).toBe('Breakout retest');
    await act(async () => button(t('trade-note-save')).click());
    expect(onSave.mock.calls[0]?.[0]).toEqual(doc);
  });

  test('a new note has no delete button', async () => {
    const fresh = await open({});
    expect(
      fresh.body.queryByRole('button', { name: t('trade-note-delete') }),
    ).toBeNull();
  });

  test('delete takes a second tap, then onSave(null)', async () => {
    const { onSave, button } = await open({ initial: para('x') });
    await act(async () => button(t('trade-note-delete')).click());
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => button(t('trade-note-confirm-delete')).click());
    expect(onSave.mock.calls[0]?.[0]).toBeNull();
  });

  test('over the length limit: counter shown, save disabled', async () => {
    const { onSave, button, body } = await open({
      initial: para('a'.repeat(TRADE_NOTE_MAX_CHARS + 1)),
    });
    const save = button(t('trade-note-save')) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    // The counter's "/max" is its own span (hidden when the editor is
    // narrow), so match the counter by its whole text
    body.getByText(
      (_, el) =>
        el?.getAttribute('aria-live') === 'polite' &&
        el.textContent ===
          `${TRADE_NOTE_MAX_CHARS + 1}/${TRADE_NOTE_MAX_CHARS}`,
    );
    body.getByText(t('trade-note-too-long', { max: TRADE_NOTE_MAX_CHARS }));
    save.click();
    expect(onSave).not.toHaveBeenCalled();
  });

  test('saving: buttons disabled, label switches, editor read-only', async () => {
    const { button, body, onSave } = await open({
      initial: para('x'),
      saving: true,
    });
    const save = button(t('trade-note-saving')) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect((button(t('order-cancel')) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((button(t('trade-note-delete')) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await waitFor(() =>
      expect(body.getByRole('textbox').getAttribute('contenteditable')).toBe(
        'false',
      ),
    );
    save.click();
    expect(onSave).not.toHaveBeenCalled();
  });

  test('cancel → onClose, nothing saved', async () => {
    const { button, onClose, onSave } = await open({ initial: para('x') });
    button(t('order-cancel')).click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  test('toolbar is Toggles with labels', async () => {
    const { body } = await open({});
    const bar = within(
      body.getByRole('toolbar', { name: t('trade-note-formatting') }),
    );
    const names = [
      t('trade-note-bullet-list'),
      t('trade-note-ordered-list'),
      t('trade-note-bold'),
      t('trade-note-italic'),
    ];
    for (const name of names)
      expect(bar.getByRole('button', { name }).dataset.slot).toBe('toggle');
    // Exactly these: the playbook's heading / checklist buttons share the
    // editor component but must not leak into the note's toolbar
    expect(
      bar.getAllByRole('button').map((b) => b.getAttribute('aria-label')),
    ).toEqual(names);
  });
});
