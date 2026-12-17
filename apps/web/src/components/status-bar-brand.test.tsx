import { afterEach, describe, expect, test } from 'bun:test';
import { TooltipProvider } from '@hoko/ui';
import { act, fireEvent, render } from '@testing-library/react';
import { setupDom } from '../test/dom';

/**
 * Status bar product mark (#2351): icon per trading mode, "Powered by Hoko
 * Terminal" tooltip, click opens the public site in a new window with
 * noopener / noreferrer. `BRAND` is fixed at module evaluation (live in
 * this process), so both modes are built through `productBrand`.
 */

// lib/legal → lib/api → lib/telemetry reads Vite-defined constants at
// evaluation (same stubs as paper-branding.test.tsx); hence the dynamic
// imports below
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { StatusBarBrand, STATUS_BAR_BRAND_TIP } = await import(
  './status-bar-brand'
);
const { productBrand, PAPER_ICON } = await import('../lib/product-brand');
const { HOKO_SITE_URL } = await import('../lib/legal');
const { t } = await import('../i18n');
const { shell } = await import('../i18n/messages/shell');

setupDom();

// Captured on first stub: the DOM only exists once setupDom's beforeAll ran
let realMatches: Element['matches'] | null = null;
let realOpen: typeof window.open | null = null;
afterEach(() => {
  if (realMatches) Element.prototype.matches = realMatches;
  if (realOpen) window.open = realOpen;
});

function renderBrand(paper: boolean, paperHost = paper) {
  const view = render(
    <TooltipProvider delayDuration={0}>
      <StatusBarBrand brand={productBrand(paper, t, paperHost)} />
    </TooltipProvider>,
  );
  const button = view.getByRole('button');
  return { ...view, button };
}

function iconOf(button: HTMLElement): string | null {
  return button.querySelector('img')?.getAttribute('src') ?? null;
}

describe('status bar product mark (#2351)', () => {
  test('live: the Hoko Terminal icon', () => {
    const { button } = renderBrand(false);
    expect(iconOf(button)).toBe('/logo.svg');
    expect(button.getAttribute('data-statusbar-brand')).toBe('live');
  });

  test('live host switched to paper: the paper icon', () => {
    const { button } = renderBrand(true, false);
    expect(iconOf(button)).toBe(PAPER_ICON.svg);
    expect(button.getAttribute('data-statusbar-brand')).toBe('paper');
  });

  test('paper host / paper-only build: the paper icon, still shown', () => {
    const { button } = renderBrand(true, true);
    expect(iconOf(button)).toBe(PAPER_ICON.svg);
  });

  test('same icons as the paper product switcher', async () => {
    const { productSwitcherItems } = await import('./paper-product-switcher');
    const icons = productSwitcherItems(productBrand(true, t), {}).map(
      (i) => i.logo,
    );
    expect(icons).toEqual([
      productBrand(false, t).logo,
      productBrand(true, t).logo,
    ]);
  });

  test('a real, labelled button (keyboard reachable)', () => {
    const { button } = renderBrand(false);
    expect(button.tagName).toBe('BUTTON');
    expect(button.getAttribute('type')).toBe('button');
    expect(button.getAttribute('aria-label')).toBe(
      t('shell-open-hoko-website'),
    );
    // Decorative image: the button's label is the name
    expect(button.querySelector('img')?.getAttribute('alt')).toBe('');
  });

  test('click opens the public site in a new window, noopener + noreferrer', () => {
    const calls: unknown[][] = [];
    realOpen = window.open;
    window.open = ((...args: unknown[]) => {
      calls.push(args);
      return null;
    }) as typeof window.open;
    const { button } = renderBrand(true, false);
    fireEvent.click(button);
    expect(calls).toEqual([[HOKO_SITE_URL, '_blank', 'noopener,noreferrer']]);
    // The www. origin (Safari dock app, lib/legal.ts), never the apex
    expect(HOKO_SITE_URL.startsWith('https://www.hoko.finance/')).toBe(true);
  });

  test('tooltip reads "Powered by Hoko Terminal", the same in both languages', () => {
    // Radix's portal doesn't mount under happy-dom, so the open tooltip's
    // text can't be queried: check the trigger opens (keyboard focus;
    // happy-dom doesn't track :focus-visible, so it's stubbed) and the line
    // it is given
    realMatches = Element.prototype.matches;
    const real = realMatches;
    Element.prototype.matches = function (this: Element, sel: string) {
      if (sel === ':focus-visible') return true;
      return real.call(this, sel);
    } as Element['matches'];
    const { button } = renderBrand(false);
    expect(button.getAttribute('data-slot')).toBe('tooltip-trigger');
    act(() => {
      button.focus();
    });
    expect(button.getAttribute('data-state')).not.toBe('closed');
    expect(STATUS_BAR_BRAND_TIP).toBe('shell-powered-by-hoko-terminal');
    expect(shell['shell-powered-by-hoko-terminal']).toEqual({
      zh: 'Powered by Hoko Terminal',
      en: 'Powered by Hoko Terminal',
    });
  });
});
