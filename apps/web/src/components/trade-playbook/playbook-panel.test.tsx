import {
  afterAll,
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
import { setupDom, typeInto } from '../../test/dom';
import type { PlaybookEditorProps } from './types';

/**
 * The playbook panel (#2083) against a fake server: the empty-list guide,
 * autosave (the typing pause, and the immediate saves on close / tab
 * hidden), and both answers to a 409 conflict. The editor is swapped for a
 * plain input (its own behaviour is playbook-editor.test.tsx's).
 */

// Same stubs as the other api-calling component tests (one module registry
// per run: whoever evaluates first pins them)
mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));
Object.assign(globalThis, {
  __POSTHOG_TOKEN__: '',
  __POSTHOG_HOST__: '',
  __TELEMETRY_DISABLED__: '1',
});

const { PlaybookPanel } = await import('./playbook-panel');
const { useTradePlaybookStore } = await import('../../stores/trade-playbook');
const { t } = await import('../../i18n');
const { TooltipProvider } = await import('@hoko/ui');

setupDom();

const ID = '00000000-0000-4000-8000-0000000000a1';
const DELAY = 40;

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

/** A plain input in the editor's place */
function FakeEditor({ initial, onChange }: PlaybookEditorProps) {
  return (
    <input
      aria-label='fake editor'
      defaultValue={textOf(initial ?? undefined)}
      onChange={(e) => onChange(doc(e.target.value))}
    />
  );
}

// —— The fake server ——

let stored: Map<string, TradePlaybookView>;
let puts: { baseUpdatedAt: number; text: string; at: number }[];
let clock: number;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** Another device saves `text` (what the 409 will then carry) */
function otherDeviceSaves(text: string) {
  const p = stored.get(ID);
  if (p) stored.set(ID, { ...p, body: doc(text), updatedAt: ++clock });
}

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input.toString(),
        'http://x',
      );
      const method = (init?.method ?? 'GET').toUpperCase();
      const id = url.pathname.split('/trade-playbooks/')[1];
      if (!id) {
        return json(200, {
          playbooks: [...stored.values()]
            .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
            .sort((a, b) => b.updatedAt - a.updatedAt),
        });
      }
      const p = stored.get(id);
      if (!p) return json(404, { error: 'not_found' });
      if (method === 'GET') return json(200, p);
      if (method === 'PUT') {
        const req = JSON.parse(String(init?.body)) as {
          baseUpdatedAt: number;
          body?: TradePlaybookDoc;
        };
        puts.push({
          baseUpdatedAt: req.baseUpdatedAt,
          text: textOf(req.body),
          at: Date.now(),
        });
        if (req.baseUpdatedAt !== p.updatedAt) {
          return json(409, { error: 'playbook_conflict', playbook: p });
        }
        const next = { ...p, body: req.body ?? p.body, updatedAt: ++clock };
        stored.set(id, next);
        return json(200, next);
      }
      return json(405, {});
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  clock = 1000;
  puts = [];
  stored = new Map([
    [
      ID,
      {
        id: ID,
        title: 'Breakouts',
        body: doc('start'),
        createdAt: 1,
        updatedAt: clock,
      },
    ],
  ]);
  useTradePlaybookStore.setState({ open: true, playbookId: null });
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const r = render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <PlaybookPanel editor={FakeEditor} saveDelayMs={DELAY} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { ...r, view: within(r.container) };
}

async function editor(view: ReturnType<typeof within>) {
  return (await waitFor(() =>
    view.getByLabelText('fake editor'),
  )) as HTMLInputElement;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('PlaybookPanel', () => {
  test('no playbooks: the guide and a way to make the first one', async () => {
    stored.clear();
    const { view } = mount();
    await waitFor(() => view.getByText(t('trade-playbook-empty')));
    expect(
      view.getByRole('button', { name: t('trade-playbook-new') }),
    ).toBeTruthy();
    expect(view.queryByLabelText('fake editor')).toBeNull();
  });

  test('opens the most recent playbook and saves after the typing pause', async () => {
    const { view } = mount();
    const input = await editor(view);
    expect(input.value).toBe('start');
    const typed = Date.now();
    typeInto(input, 'start a');
    typeInto(input, 'start ab');
    await wait(DELAY / 2);
    expect(puts).toHaveLength(0);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.text).toBe('start ab');
    expect(puts[0]?.baseUpdatedAt).toBe(1000);
    expect((puts[0]?.at ?? 0) - typed).toBeGreaterThanOrEqual(DELAY - 5);
    await waitFor(() => view.getByText(t('trade-playbook-saved')));
    // the next save is based on the version that reply returned
    typeInto(input, 'start abc');
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]?.baseUpdatedAt).toBe(1001);
  });

  test('closing the panel saves at once, without waiting for the pause', async () => {
    const { view, unmount } = mount();
    const input = await editor(view);
    typeInto(input, 'closing');
    expect(puts).toHaveLength(0);
    unmount();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.text).toBe('closing');
  });

  test('the tab going hidden saves at once', async () => {
    const { view } = mount();
    const input = await editor(view);
    typeInto(input, 'hidden');
    const was = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => expect(puts).toHaveLength(1));
      expect(puts[0]?.text).toBe('hidden');
    } finally {
      if (was) Object.defineProperty(document, 'visibilityState', was);
      else Reflect.deleteProperty(document, 'visibilityState');
    }
  });

  test('409, "Load latest": the other device’s text replaces this one', async () => {
    const { view } = mount();
    const input = await editor(view);
    otherDeviceSaves('theirs');
    typeInto(input, 'mine');
    await waitFor(() => view.getByText(t('trade-playbook-conflict')));
    // nothing more goes out while the user hasn't chosen
    typeInto(input, 'mine more');
    await wait(DELAY * 2);
    expect(puts).toHaveLength(1);
    act(() => {
      view
        .getByRole('button', { name: t('trade-playbook-conflict-load') })
        .click();
    });
    await waitFor(() =>
      expect(
        (view.getByLabelText('fake editor') as HTMLInputElement).value,
      ).toBe('theirs'),
    );
    expect(view.queryByText(t('trade-playbook-conflict'))).toBeNull();
    expect(textOf(stored.get(ID)?.body)).toBe('theirs');
  });

  test('409, "Keep mine": written over the other device’s version', async () => {
    const { view } = mount();
    const input = await editor(view);
    otherDeviceSaves('theirs');
    typeInto(input, 'mine');
    await waitFor(() => view.getByText(t('trade-playbook-conflict')));
    act(() => {
      view
        .getByRole('button', {
          name: t('trade-playbook-conflict-overwrite'),
        })
        .click();
    });
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toMatchObject({ text: 'mine', baseUpdatedAt: 1001 });
    await waitFor(() => view.getByText(t('trade-playbook-saved')));
    expect(textOf(stored.get(ID)?.body)).toBe('mine');
  });
});
