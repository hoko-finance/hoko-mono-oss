/**
 * #1643: the perp strategy form picks trigger price types in each rule's
 * sentence instead of three pickers on top. One value per group (fixed TP /
 * fixed SL / trailing, `perpTriggerGroup`): every rule of a group shows it and
 * picking in one row changes the group. Locked through the rendered form and
 * the request it sends.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type {
  PerpTpslRule,
  TpslTemplate,
  TpslTemplateUpsert,
} from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor, within } from '@testing-library/react';
import { setupDom } from '../../test/dom';

mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { perpTriggerGroup, TemplateFormV3Sheet } = await import(
  './template-form-v3-sheet'
);
const { t } = await import('../../i18n');

setupDom();

const sent: TpslTemplateUpsert[] = [];
const realFetch = globalThis.fetch;
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
beforeAll(() => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.includes('/inflight'))
        return json({
          count: 0,
          orders: [],
          excluded: {
            triggered: 0,
            tpslCanceled: 0,
            noLegs: 0,
            exchangeAttached: 0,
            perpUnsupported: 0,
          },
        });
      if (method === 'POST' || method === 'PUT') {
        sent.push(JSON.parse(String(init?.body)) as TpslTemplateUpsert);
        return json({});
      }
      return json([]);
    },
    { preconnect: realFetch.preconnect },
  ) as unknown as typeof globalThis.fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

function renderForm(editing: TpslTemplate | null) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  render(
    <QueryClientProvider client={client}>
      <TemplateFormV3Sheet editing={editing} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return within(document.body);
}
type Q = ReturnType<typeof renderForm>;

async function save(q: Q): Promise<TpslTemplateUpsert> {
  const before = sent.length;
  const button = q.getByRole('button', { name: t('tpsl-save-strategy') });
  await waitFor(() => {
    act(() => button.click());
    expect(sent.length).toBe(before + 1);
  });
  await act(() => new Promise((r) => setTimeout(r, 10)));
  const body = sent[before];
  if (!body) throw new Error('nothing sent');
  return body;
}

const TP = () => t('tpsl-tp-trigger-price-type');
const SL = () => t('tpsl-sl-trigger-price-type');
const TRAIL = () => t('tpsl-trailing-trigger-price-type');
const pickers = (q: Q, name: string) =>
  q.queryAllByRole('combobox', { name }) as HTMLElement[];
/** The value each picker of a group holds */
const shown = (q: Q, name: string) =>
  pickers(q, name).map((p) => p.getAttribute('data-value'));

const addButtons = (q: Q, name: string) =>
  q.getAllByRole('button', { name }) as HTMLElement[];

const fixed = (
  side: 'tp' | 'sl',
  value: string,
  ratio = '100',
): Extract<PerpTpslRule, { kind: 'fixed' }> => ({
  kind: 'fixed',
  side,
  basis: 'change',
  value,
  ratio,
  exec: 'market',
});
const trailing = (side: 'tp' | 'sl'): PerpTpslRule =>
  side === 'tp'
    ? {
        kind: 'trailing',
        side,
        actBasis: 'change',
        act: '30',
        cbMode: 'ratio',
        cb: '5',
        ratio: '50',
      }
    : ({
        kind: 'trailing',
        side,
        cbMode: 'ratio',
        cb: '5',
        ratio: '50',
      } as PerpTpslRule);
const tpl = (rules: PerpTpslRule[], extra: Record<string, unknown>) =>
  ({
    id: '00000000-0000-4000-8000-000000001643',
    name: 'types',
    mode: 'all',
    breakevenAfterTp: false,
    trailingStop: false,
    laddered: false,
    isDefault: false,
    version: 1,
    scope: 'perp',
    rules,
    ...extra,
  }) as unknown as TpslTemplate;

describe('perpTriggerGroup', () => {
  test('fixed rules group by side, trailing rules together, breakeven none', () => {
    expect(perpTriggerGroup({ kind: 'fixed', side: 'tp' })).toBe('tp');
    expect(perpTriggerGroup({ kind: 'fixed', side: 'sl' })).toBe('sl');
    expect(perpTriggerGroup({ kind: 'trailing', side: 'tp' })).toBe('trailing');
    expect(perpTriggerGroup({ kind: 'trailing', side: 'sl' })).toBe('trailing');
    expect(perpTriggerGroup({ kind: 'breakeven', side: 'sl' })).toBeUndefined();
  });
});

describe('perp strategy form: trigger price types in the sentences', () => {
  const ALL = [
    fixed('tp', '10', '30'),
    fixed('tp', '20', '20'),
    trailing('tp'),
    fixed('sl', '5', '50'),
    trailing('sl'),
  ];
  const FIELDS = {
    triggerPriceType: 'mark',
    tpTriggerPriceType: 'last',
    slTriggerPriceType: 'index',
  } as const;

  test('each rule shows its group value: both fixed TPs, the fixed SL, both trailing rules', () => {
    const q = renderForm(tpl(ALL, FIELDS));
    expect(shown(q, TP())).toEqual(['last', 'last']);
    expect(shown(q, SL())).toEqual(['index']);
    expect(shown(q, TRAIL())).toEqual(['mark', 'mark']);
  });

  test('no top pickers: every picker sits in a rule row', () => {
    const q = renderForm(tpl(ALL, FIELDS));
    // 2 fixed TP + 1 fixed SL + 2 trailing
    expect(
      [TP(), SL(), TRAIL()].reduce((n, name) => n + pickers(q, name).length, 0),
    ).toBe(5);
  });

  test('a breakeven row has no picker', () => {
    const q = renderForm(
      tpl(
        [
          fixed('tp', '10', '50'),
          fixed('tp', '20', '50'),
          fixed('sl', '5'),
          { kind: 'breakeven', side: 'sl' } as PerpTpslRule,
        ],
        FIELDS,
      ),
    );
    expect(shown(q, TP())).toEqual(['last', 'last']);
    expect(shown(q, SL())).toEqual(['index']);
  });

  test('a new rule joins its group value', () => {
    const q = renderForm(
      tpl([fixed('tp', '10', '50'), fixed('sl', '5')], FIELDS),
    );
    act(() => (addButtons(q, t('tpsl-fixed'))[0] as HTMLElement).click());
    act(() =>
      (addButtons(q, t('tpsl-add-trailing'))[1] as HTMLElement).click(),
    );
    expect(shown(q, TP())).toEqual(['last', 'last']);
    expect(shown(q, TRAIL())).toEqual(['mark']);
  });

  test('saved untouched: the three fields come back as they were', async () => {
    const body = await save(renderForm(tpl(ALL, FIELDS)));
    expect([
      body.triggerPriceType,
      body.tpTriggerPriceType,
      body.slTriggerPriceType,
    ]).toEqual(['mark', 'last', 'index']);
  });
});

describe('perp strategy form: existing strategies', () => {
  test('an old row (one triggerPriceType) shows it on both sides and saves it back on every field', async () => {
    const q = renderForm(
      tpl([fixed('tp', '10'), fixed('sl', '5')], { triggerPriceType: 'index' }),
    );
    expect(shown(q, TP())).toEqual(['index']);
    expect(shown(q, SL())).toEqual(['index']);
    const body = await save(q);
    expect([
      body.triggerPriceType,
      body.tpTriggerPriceType,
      body.slTriggerPriceType,
    ]).toEqual(['index', 'index', 'index']);
  });

  test('no trailing rule: the strategy-level value is still saved as it opened', async () => {
    const q = renderForm(
      tpl([fixed('tp', '10'), fixed('sl', '5')], {
        triggerPriceType: 'mark',
        tpTriggerPriceType: 'last',
        slTriggerPriceType: 'index',
      }),
    );
    expect(pickers(q, TRAIL()).length).toBe(0);
    const body = await save(q);
    expect(body.triggerPriceType).toBe('mark');
  });
});

describe('option strategy form', () => {
  test('rules carry no trigger price type picker (one source on top)', () => {
    const q = renderForm(null);
    act(() => (addButtons(q, t('tpsl-fixed'))[0] as HTMLElement).click());
    act(() =>
      (addButtons(q, t('tpsl-add-trailing'))[1] as HTMLElement).click(),
    );
    expect(pickers(q, TP()).length).toBe(0);
    expect(pickers(q, TRAIL()).length).toBe(0);
    expect(
      q.getAllByRole('combobox', { name: t('tpsl-trigger-price-source') })
        .length,
    ).toBe(1);
  });
});
