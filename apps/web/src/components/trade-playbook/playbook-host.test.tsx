import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import type { TradePlaybookDoc, TradePlaybookView } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { setupDom, typeInto } from '../../test/dom';
import type { PlaybookEditorProps } from './types';

/**
 * The desktop host's dock / float switch (#2084): it saves first, and the
 * panel — editor included — survives the move (no remount, text and focus
 * kept); where the chart area can't hold a column there's no switch at
 * all. The editor is a plain input that counts its mounts; layout is
 * faked by giving every element the chart area's width.
 */

mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { PlaybookDesktopHost } = await import('./playbook-host');
const { PLAYBOOK_VIEW_KEY, useTradePlaybookStore } = await import(
  '../../stores/trade-playbook'
);
const { t } = await import('../../i18n');
const { TooltipProvider } = await import('@hoko/ui');

setupDom();

const ID = '00000000-0000-4000-8000-0000000000b1';
/** Long enough that only an explicit "save now" can send within a test */
const DELAY = 10_000;

function doc(text: string): TradePlaybookDoc {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}
const textOf = (d: TradePlaybookDoc | undefined): string =>
  d?.content[0]?.type === 'paragraph'
    ? (d.content[0].content?.[0]?.text ?? '')
    : '';

let mounts = 0;
function FakeEditor({ initial, onChange }: PlaybookEditorProps) {
  useEffect(() => {
    mounts++;
  }, []);
  return (
    <input
      aria-label='fake editor'
      defaultValue={textOf(initial ?? undefined)}
      onChange={(e) => onChange(doc(e.target.value))}
    />
  );
}

let stored: TradePlaybookView;
let puts: string[];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const realFetch = globalThis.fetch;
let realRect: () => DOMRect;
/** The chart area's width as the host measures it */
let areaWidth = 1600;

beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input.toString(),
        'http://x',
      );
      const method = (init?.method ?? 'GET').toUpperCase();
      if (!url.pathname.split('/trade-playbooks/')[1]) {
        const { id, title, updatedAt } = stored;
        return json(200, { playbooks: [{ id, title, updatedAt }] });
      }
      if (method === 'PUT') {
        const req = JSON.parse(String(init?.body)) as {
          body?: TradePlaybookDoc;
        };
        puts.push(textOf(req.body));
        stored = {
          ...stored,
          body: req.body ?? stored.body,
          updatedAt: stored.updatedAt + 1,
        };
      }
      return json(200, stored);
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
  realRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: areaWidth,
      bottom: 600,
      width: areaWidth,
      height: 600,
      toJSON: () => ({}),
    }) as DOMRect;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  // setupDom's own teardown may already have taken the DOM away
  if (typeof HTMLElement !== 'undefined') {
    HTMLElement.prototype.getBoundingClientRect = realRect;
  }
});

beforeEach(() => {
  mounts = 0;
  puts = [];
  areaWidth = 1600;
  stored = {
    id: ID,
    title: 'Breakouts',
    body: doc('start'),
    createdAt: 1,
    updatedAt: 1000,
  };
  localStorage.removeItem(PLAYBOOK_VIEW_KEY);
  useTradePlaybookStore.setState({
    open: true,
    playbookId: null,
    view: 'float',
  });
});
afterEach(() => {
  useTradePlaybookStore.setState({ open: false });
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const r = render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <PlaybookDesktopHost panel={{ editor: FakeEditor, saveDelayMs: DELAY }}>
          <div data-testid='chart' />
        </PlaybookDesktopHost>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  // The window and the panel are portaled to body
  return { ...r, page: within(document.body) };
}

const dock = () => document.querySelector('[data-playbook-dock]');
const float = () => document.querySelector('[data-playbook-float]');

describe('PlaybookDesktopHost', () => {
  test('switching saves now, and the editor moves without remounting', async () => {
    const { page } = mount();
    const input = (await waitFor(() =>
      page.getByLabelText('fake editor'),
    )) as HTMLInputElement;
    expect(float()).not.toBeNull();
    expect(dock()).toBeNull();
    expect(mounts).toBe(1);

    typeInto(input, 'start, half typ');
    input.focus();
    input.setSelectionRange(5, 5);
    expect(puts).toHaveLength(0);

    act(() => {
      page.getByRole('button', { name: t('trade-playbook-dock') }).click();
    });
    // Saved at once, not after the 10s pause
    await waitFor(() => expect(puts).toEqual(['start, half typ']));
    expect(dock()).not.toBeNull();
    expect(float()).toBeNull();
    // Same input element, same text, never remounted, now inside the column
    const moved = page.getByLabelText('fake editor') as HTMLInputElement;
    expect(moved).toBe(input);
    expect(moved.value).toBe('start, half typ');
    expect(dock()?.contains(moved)).toBe(true);
    expect(mounts).toBe(1);
    // Focus came back with it
    expect(document.activeElement).toBe(input);
    // Remembered for the next page load
    expect(localStorage.getItem(PLAYBOOK_VIEW_KEY)).toBe('dock');

    // And back
    typeInto(input, 'start, half typed');
    act(() => {
      page.getByRole('button', { name: t('trade-playbook-undock') }).click();
    });
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toBe('start, half typed');
    expect(float()?.contains(input)).toBe(true);
    expect(dock()).toBeNull();
    expect(mounts).toBe(1);
    expect(localStorage.getItem(PLAYBOOK_VIEW_KEY)).toBe('float');
  });

  test('the chart beside the column keeps its place', async () => {
    const { page, getByTestId } = mount();
    await waitFor(() => page.getByLabelText('fake editor'));
    const chart = getByTestId('chart');
    act(() => {
      page.getByRole('button', { name: t('trade-playbook-dock') }).click();
    });
    expect(dock()).not.toBeNull();
    expect(getByTestId('chart')).toBe(chart);
  });

  test('an area too narrow for a column: the window, and no switch', async () => {
    areaWidth = 600;
    useTradePlaybookStore.setState({ view: 'dock' });
    const { page } = mount();
    await waitFor(() => page.getByLabelText('fake editor'));
    expect(float()).not.toBeNull();
    expect(dock()).toBeNull();
    expect(
      page.queryByRole('button', { name: t('trade-playbook-dock') }),
    ).toBeNull();
    expect(
      page.queryByRole('button', { name: t('trade-playbook-undock') }),
    ).toBeNull();
    // The stored choice is kept for when the area is wide again
    expect(useTradePlaybookStore.getState().view).toBe('dock');
  });

  test('a remembered dock opens as the column', async () => {
    useTradePlaybookStore.setState({ view: 'dock' });
    const { page } = mount();
    const input = await waitFor(() => page.getByLabelText('fake editor'));
    expect(dock()?.contains(input)).toBe(true);
    expect(float()).toBeNull();
    expect(
      page.getByRole('button', { name: t('trade-playbook-undock') }),
    ).toBeTruthy();
  });

  test('closing from the column saves and unmounts the panel', async () => {
    useTradePlaybookStore.setState({ view: 'dock' });
    const { page } = mount();
    const input = (await waitFor(() =>
      page.getByLabelText('fake editor'),
    )) as HTMLInputElement;
    typeInto(input, 'bye');
    act(() => {
      within(dock() as HTMLElement)
        .getByRole('button', { name: t('trade-playbook-close') })
        .click();
    });
    await waitFor(() => expect(puts).toEqual(['bye']));
    expect(dock()).toBeNull();
    expect(page.queryByLabelText('fake editor')).toBeNull();
  });
});
