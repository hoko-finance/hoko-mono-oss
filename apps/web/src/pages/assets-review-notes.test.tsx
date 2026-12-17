import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import type {
  PositionCloseRow,
  PositionHistoryRow,
  TradeNoteView,
} from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import { setupDom } from '../test/dom';

// Same stubs as trade-note-entry.test.tsx: apiFetch asks Privy for a token
// first, and the editor's error boundary reports through lib/telemetry
mock.module('../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { ReviewRow } = await import('./assets');

/**
 * #1985: trade notes on the review page's position rows. Both layouts are
 * in the DOM (the desktop grid is `hidden md:grid`, the card `md:hidden` —
 * CSS only), so each row renders two entries; queries are scoped to the
 * layout they're about.
 *
 * What happy-dom can't show: Radix portals (the icon's Popover, the
 * HoverCard's content) never mount here (trade-note-entry.test.tsx), so the
 * HoverCard is read off its trigger's `data-state` (the desktop row) and
 * the notes panel is exercised through the phone branch's ModalSheet (our
 * own portal). Layout / the real hover is checked in a browser.
 */
setupDom();

let isPhone = false;
let canHover = true;
let realMatchMedia: typeof window.matchMedia;
beforeAll(() => {
  realMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches:
      (query === '(max-width: 767px)' && isPhone) ||
      (query === '(hover: hover) and (pointer: fine)' && canHover),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
});
afterAll(() => {
  if (typeof window !== 'undefined') window.matchMedia = realMatchMedia;
});
beforeEach(() => {
  isPhone = false;
  canHover = true;
});

const LOT = '22222222-2222-4222-8222-222222222222';
const note: TradeNoteView = {
  id: '44444444-4444-4444-8444-444444444444',
  kind: 'position',
  anchorLotId: LOT,
  doc: {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Range low' }] },
    ],
  },
  at: 1_764_000_000_000,
  updatedAt: 1_764_000_000_000,
};
const close = (id: string): PositionCloseRow => ({
  id,
  exchange: 'okx',
  marketType: 'perp',
  symbol: 'BTC-USDT-SWAP',
  side: 'long',
  simulated: true,
  qty: '0.01',
  parts: 1,
  entryPrice: '90000',
  closePrice: '91000',
  openedAt: 1_764_000_000_000,
  closedAt: 1_764_000_600_000,
  holdingMs: 600_000,
  realizedPnlUsd: '5',
  pnlBasis: 'attributed',
  source: 'hoko',
  closeKind: 'fill',
});
const row = (notes: TradeNoteView[]): PositionHistoryRow => ({
  id: LOT,
  exchange: 'okx',
  marketType: 'perp',
  symbol: 'BTC-USDT-SWAP',
  side: 'long',
  marginMode: 'cross',
  simulated: true,
  qty: '0.02',
  entryPrice: '90000',
  closePrice: '91000',
  openedAt: 1_764_000_000_000,
  closedAt: 1_764_000_600_000,
  holdingMs: 600_000,
  pnlBasis: 'attributed',
  realizedPnlUsd: '10',
  fundingIncluded: true,
  source: 'hoko',
  // Two closes: the row expands, so a stray click would show
  closes: [
    close('55555555-5555-4555-8555-555555555551'),
    close('55555555-5555-4555-8555-555555555552'),
  ],
  notes,
});

function setup(notes: TradeNoteView[]) {
  const client = new QueryClient();
  const r = render(
    <QueryClientProvider client={client}>
      <ReviewRow r={row(notes)} />
    </QueryClientProvider>,
  );
  // The desktop grid is the HoverCard trigger (it carries data-state);
  // the mobile card is the other row-level div
  const desktop = r.container.querySelector<HTMLElement>('[data-state]');
  const mobile = r.container.querySelector<HTMLElement>('.md\\:hidden');
  if (!desktop || !mobile) throw new Error('row layouts not found');
  return { ...r, desktop, mobile, body: within(document.body) };
}

const viewName = () => ({ name: t('trade-note-view-note') });
const addName = () => ({ name: t('trade-note-add-note') });
/** The closes toggle reports whether the close rows are shown */
const expanded = (scope: HTMLElement) =>
  scope
    .querySelector('button[aria-controls]:not([aria-haspopup])')
    ?.getAttribute('aria-expanded');

const wait = (ms: number) =>
  act(() => new Promise<void>((res) => setTimeout(res, ms)));

describe('review row: note entry', () => {
  test('with notes: the icon beside the name, in both layouts', () => {
    const { desktop, mobile } = setup([note]);
    within(desktop).getByRole('button', viewName());
    within(mobile).getByRole('button', viewName());
  });

  test('without notes: no icon; a mouse gets the add pen on the desktop grid only', () => {
    const a = setup([]);
    expect(within(a.desktop).queryByRole('button', viewName())).toBeNull();
    // Hover-capable mouse: the pen is there (shown on row hover by CSS)
    within(a.desktop).getByRole('button', addName());
    // Phone cards never offer adding (kept at two lines)
    expect(within(a.mobile).queryByRole('button', addName())).toBeNull();
    a.unmount();

    // Touch (iPad's desktop grid): no pen at all, not even an invisible one
    canHover = false;
    const b = setup([]);
    expect(within(b.desktop).queryByRole('button', addName())).toBeNull();
    expect(within(b.mobile).queryByRole('button', addName())).toBeNull();
  });

  test('clicking the icon does not expand the closes (desktop)', async () => {
    const { desktop } = setup([note]);
    expect(expanded(desktop)).toBe('false');
    await act(async () =>
      within(desktop).getByRole('button', viewName()).click(),
    );
    expect(expanded(desktop)).toBe('false');
    // Sanity: the row itself still expands
    await act(async () => desktop.click());
    expect(expanded(desktop)).toBe('true');
  });

  test('phone: the icon opens the sheet; clicks in it do not expand the card', async () => {
    isPhone = true;
    const { mobile, body } = setup([note]);
    await act(async () =>
      within(mobile).getByRole('button', viewName()).click(),
    );
    expect(expanded(mobile)).toBe('false');
    // The sheet is portaled but still a React child of the card
    const text = body.getByText('Range low');
    await act(async () => text.click());
    expect(expanded(mobile)).toBe('false');
    const edit = body.getByRole('button', {
      name: t('trade-note-table-edit-position'),
    });
    await act(async () => edit.click());
    expect(expanded(mobile)).toBe('false');
  });
});

describe('review row: hover card', () => {
  test('opens after the delay for a mouse', async () => {
    const { desktop } = setup([note]);
    expect(desktop.getAttribute('data-state')).toBe('closed');
    fireEvent.pointerEnter(desktop, { pointerType: 'mouse' });
    await wait(100);
    expect(desktop.getAttribute('data-state')).toBe('closed');
    await wait(400);
    expect(desktop.getAttribute('data-state')).toBe('open');
    fireEvent.pointerLeave(desktop, { pointerType: 'mouse' });
    await wait(250);
    expect(desktop.getAttribute('data-state')).toBe('closed');
  });

  test('never for touch: not on pointerenter, not on focusing a button', async () => {
    const { desktop } = setup([note]);
    fireEvent.pointerEnter(desktop, { pointerType: 'touch' });
    await wait(500);
    expect(desktop.getAttribute('data-state')).toBe('closed');
    // A tap on an Android tablet focuses the button it lands on; Radix
    // opens on (bubbling) focus — gated to a mouse over the row
    fireEvent.focus(within(desktop).getByRole('button', viewName()));
    await wait(500);
    expect(desktop.getAttribute('data-state')).toBe('closed');
  });

  test('not on rows without notes', async () => {
    const { desktop } = setup([]);
    fireEvent.pointerEnter(desktop, { pointerType: 'mouse' });
    await wait(500);
    expect(desktop.getAttribute('data-state')).toBe('closed');
  });

  test('shut while the icon’s Popover is open, and not straight back after', async () => {
    const { desktop } = setup([note]);
    fireEvent.pointerEnter(desktop, { pointerType: 'mouse' });
    await wait(500);
    expect(desktop.getAttribute('data-state')).toBe('open');
    const icon = within(desktop).getByRole('button', viewName());
    await act(async () => icon.click());
    expect(icon.getAttribute('aria-expanded')).toBe('true');
    expect(desktop.getAttribute('data-state')).toBe('closed');
    // Popover closed again (focus is back on the icon, mouse still on the
    // row): the same notes don't pop up as a hover card
    await act(async () => icon.click());
    expect(icon.getAttribute('aria-expanded')).toBe('false');
    fireEvent.focus(icon);
    await wait(500);
    expect(desktop.getAttribute('data-state')).toBe('closed');
    // Leaving and coming back does
    fireEvent.pointerLeave(desktop, { pointerType: 'mouse' });
    fireEvent.pointerEnter(desktop, { pointerType: 'mouse' });
    await wait(500);
    expect(desktop.getAttribute('data-state')).toBe('open');
  });
});
