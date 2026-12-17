import { beforeEach, describe, expect, test } from 'bun:test';
import { act, fireEvent, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import { EMPTY_CONFIRM_PREFS, updateConfirmPrefs } from '@/lib/confirm-prefs';
import { setupDom } from '../test/dom';
import {
  CONFIRM_GROUPS,
  ConfirmSettingsHeader,
  ConfirmSettingsList,
} from './confirm-settings';

setupDom();

/** Trade settings › Orders › confirmations (#1039, #1817) */

/*
 * The risk notice layer (AlertDialog) can't be tested here: radix-ui picks
 * useLayoutEffect at module evaluation based on whether document exists,
 * and the import precedes setupDom(), so the Portal never mounts. Toggle
 * criteria live in lib's toggleConfirm / turnOffAcked
 * (confirm-prefs.test.ts); the overlay was verified in the built-in browser
 */

const switchOf = (root: HTMLElement, label: string) =>
  within(root).getByRole('switch', { name: label });

describe('ConfirmSettingsList', () => {
  beforeEach(() => updateConfirmPrefs(() => EMPTY_CONFIRM_PREFS));

  test('title: no count when nothing was turned off, otherwise how many were turned off (the contract-order default off does not count)', () => {
    const { container } = render(<ConfirmSettingsHeader />);
    expect(container.textContent).not.toContain(
      t('confirm-entry-off-count', { count: 1 }),
    );
    act(() =>
      updateConfirmPrefs(() => ({
        confirm: { 'cancel-order': false, 'close-all': false },
        acked: [],
      })),
    );
    expect(
      within(container).getByText(t('confirm-entry-off-count', { count: 2 })),
    ).toBeTruthy();
  });

  test('the three non-optional items: switch greyed out, always on, with the reason', () => {
    const { container } = render(<ConfirmSettingsList />);
    for (const [label, reason] of [
      ['confirm-cancel-all', 'confirm-cancel-all-locked'],
      ['confirm-reverse', 'confirm-reverse-locked'],
      ['confirm-cancel-stop-loss', 'confirm-cancel-stop-loss-locked'],
    ] as const) {
      const sw = switchOf(container, t(label));
      expect(sw.hasAttribute('disabled')).toBe(true);
      expect(sw.getAttribute('aria-checked')).toBe('true');
      expect(within(container).getByText(t(reason))).toBeTruthy();
    }
  });

  test('defaults: contract order off, cancel on', () => {
    const { container } = render(<ConfirmSettingsList />);
    expect(
      switchOf(container, t('confirm-perp-order-panel')).getAttribute(
        'aria-checked',
      ),
    ).toBe('false');
    expect(
      switchOf(container, t('confirm-cancel-order')).getAttribute(
        'aria-checked',
      ),
    ).toBe('true');
  });

  test('items whose entry point has not shipped are not listed (enabled when #1040 / #1041 land)', () => {
    const { container } = render(<ConfirmSettingsList />);
    for (const g of CONFIRM_GROUPS) {
      for (const i of g.items) {
        const shown = within(container).queryByRole('switch', {
          name: t(i.label),
        });
        expect(Boolean(shown)).toBe(!i.pending);
      }
    }
  });
});

/**
 * Each row's description sits behind a ? next to its label (2026-11-06)
 * instead of being printed under it; the ? is outside the <label>, so
 * tapping it can't flip the switch.
 */
describe('ConfirmSettingsList row descriptions behind a ?', () => {
  test('one ? per switch, descriptions not printed, ? outside the label', () => {
    const { container } = render(<ConfirmSettingsList />);
    const switches = container.querySelectorAll('[role="switch"]');
    const tips = container.querySelectorAll(
      `button[aria-label="${t('order-about-field')}"]`,
    );
    expect(switches.length).toBeGreaterThan(0);
    expect(tips.length).toBe(switches.length);
    for (const tip of tips) expect(tip.closest('label')).toBeNull();
    expect(container.textContent).not.toContain(
      t('confirm-perp-order-panel-desc'),
    );
  });

  test('clicking the ? leaves the switch as it was', () => {
    const { container } = render(<ConfirmSettingsList />);
    const sw = container.querySelector('[role="switch"]') as HTMLElement;
    const before = sw.getAttribute('aria-checked');
    fireEvent.click(
      container.querySelector(
        `button[aria-label="${t('order-about-field')}"]`,
      ) as HTMLElement,
    );
    expect(sw.getAttribute('aria-checked')).toBe(before);
  });
});
