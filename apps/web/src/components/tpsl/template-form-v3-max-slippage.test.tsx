/**
 * #1640: the strategy form's fixed limit rule has a max slippage cell (same
 * label and ⓘ as the other TP/SL entries, #1626). What it shows and what it
 * saves are locked through the rendered form and the request it sends; the
 * defaults and the prefill (`newFormRule` / `patchFormRule`) stay where
 * option-new-rule-defaults.test.ts pins them.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type {
  OptionTpslRule,
  PerpTpslRule,
  TpslTemplate,
  TpslTemplateUpsert,
} from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor, within } from '@testing-library/react';
import { setupDom, typeInto } from '../../test/dom';

// With AUTH_ENABLED apiFetch first gets a Privy token, and without a Privy
// bridge it waits forever (same as perp-price-band-reject.test.tsx)
mock.module('../../lib/privy-token', () => ({
  getAccessToken: async () => 'tok',
  providePrivyTokenSource: () => {},
}));

const { initialRules, limitExampleLine, TemplateFormV3Sheet } = await import(
  './template-form-v3-sheet'
);
const { t } = await import('../../i18n');

setupDom();

/** Bodies of the template POST / PUT the form sent, in order */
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
      // Relative URLs: `new Request` refuses them on about:blank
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

const SLIP = () => t('tpsl-max-slippage');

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
  // ModalSheet uses a portal: query on body
  return within(document.body);
}
type Q = ReturnType<typeof renderForm>;

const input = (q: Q, name: string) =>
  q.getByRole('textbox', { name }) as HTMLInputElement;
const slipCells = (q: Q) =>
  q.queryAllByRole('textbox', { name: SLIP() }) as HTMLInputElement[];

/** Clicks save and returns the body the form sent */
async function save(q: Q): Promise<TpslTemplateUpsert> {
  const before = sent.length;
  const button = q.getByRole('button', { name: t('tpsl-save-strategy') });
  // Edit mode waits for the in-flight count before it PUTs
  await waitFor(() => {
    act(() => button.click());
    expect(sent.length).toBe(before + 1);
  });
  // Let the mutation settle (success, invalidation) while the DOM is still
  // installed: React would otherwise run it after setupDom tears it down
  await act(() => new Promise((r) => setTimeout(r, 10)));
  const body = sent[before];
  if (!body) throw new Error('nothing sent');
  return body;
}

const BASE = {
  id: '00000000-0000-4000-8000-000000001640',
  name: 'slip',
  mode: 'all',
  breakevenAfterTp: false,
  trailingStop: false,
  laddered: false,
  isDefault: false,
  version: 1,
} as const;
const perpTpl = (rules: PerpTpslRule[]) =>
  ({
    ...BASE,
    scope: 'perp',
    triggerPriceType: 'last',
    rules,
  }) as unknown as TpslTemplate;
const optionTpl = (optionRules: OptionTpslRule[]) =>
  ({ ...BASE, scope: 'option', optionRules }) as unknown as TpslTemplate;
const fixed = (
  side: 'tp' | 'sl',
  value: string,
  ratio: string,
  extra: Partial<Extract<PerpTpslRule, { kind: 'fixed' }>> = {},
): Extract<PerpTpslRule, { kind: 'fixed' }> => ({
  kind: 'fixed',
  side,
  basis: 'change',
  value,
  ratio,
  exec: 'market',
  ...extra,
});

/** First fixed rule of the saved option list */
const savedOptionFixed = (body: TpslTemplateUpsert) => {
  const r = body.optionRules?.[0];
  if (r?.kind !== 'fixed') throw new Error('no fixed rule saved');
  return r;
};

describe('option strategy: a new TP shows its 2% max slippage, and it can be changed', () => {
  async function newOptionTp(): Promise<Q> {
    const q = renderForm(null);
    typeInto(input(q, t('tpsl-strategy-name')), 'slip');
    // TP group's "+ Fixed" comes first
    act(() =>
      (
        q.getAllByRole('button', { name: t('tpsl-fixed') })[0] as HTMLElement
      ).click(),
    );
    typeInto(input(q, t('tpsl-take-profit-distance')), '30');
    typeInto(input(q, t('positions-share-close')), '100');
    return q;
  }

  test('shown as 2 (OPTION_NEW_RULE_DEFAULTS) and saved as 2', async () => {
    const q = await newOptionTp();
    expect(slipCells(q).map((c) => c.value)).toEqual(['2']);
    const r = savedOptionFixed(await save(q));
    expect([r.exec, r.offsetPct]).toEqual(['limit', '2']);
  });

  test('changed to 0: saved as 0 (at the trigger price, still a choice)', async () => {
    const q = await newOptionTp();
    typeInto(slipCells(q)[0] as HTMLInputElement, '0');
    expect(savedOptionFixed(await save(q)).offsetPct).toBe('0');
  });

  test('cleared: saved without one (= at the trigger price)', async () => {
    const q = await newOptionTp();
    typeInto(slipCells(q)[0] as HTMLInputElement, '');
    const r = savedOptionFixed(await save(q));
    expect(r.exec).toBe('limit');
    expect(r).not.toHaveProperty('offsetPct');
  });

  test('100 is refused before saving ([0, 100), the schema bound)', async () => {
    const q = await newOptionTp();
    typeInto(slipCells(q)[0] as HTMLInputElement, '100');
    const before = sent.length;
    act(() => q.getByRole('button', { name: t('tpsl-save-strategy') }).click());
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.length).toBe(before);
  });
});

describe('perp strategy: a limit TP takes a max slippage', () => {
  test('0.1% typed into an empty cell is saved and reads back', async () => {
    const q = renderForm(
      perpTpl([
        fixed('tp', '3', '100', { exec: 'limit' }),
        fixed('sl', '2', '100'),
      ]),
    );
    const [cell] = slipCells(q);
    // Perps start empty: no prefill (#1629)
    expect(cell?.value).toBe('');
    typeInto(cell as HTMLInputElement, '0.1');
    const body = await save(q);
    const tp = body.rules?.find((r) => r.side === 'tp');
    expect(tp).toEqual(
      fixed('tp', '3', '100', { exec: 'limit', offsetPct: '0.1' }),
    );
    // Read back: the saved row refills the cell with the same number
    const back = initialRules(perpTpl(body.rules ?? [])).rules.find(
      (r) => r.side === 'tp',
    );
    expect(back?.offsetPct).toBe('0.1');
  });
});

describe('an existing strategy with a max slippage', () => {
  test('option: the cell shows the stored value; saving untouched keeps the rule as is', async () => {
    // In the form's save order (nearest trigger first), so "unchanged" is
    // a plain equality
    const stored: OptionTpslRule[] = [
      { ...fixed('sl', '20', '100'), source: 'premium' },
      {
        ...fixed('tp', '30', '100', { exec: 'limit', offsetPct: '1.5' }),
        source: 'premium',
      },
    ];
    const q = renderForm(optionTpl(stored));
    expect(slipCells(q).map((c) => c.value)).toEqual(['1.5']);
    const body = await save(q);
    expect(body.optionRules).toEqual(stored);
  });

  test('perp: same', async () => {
    const stored = [
      fixed('sl', '2', '100', { exec: 'limit', offsetPct: '1' }),
      fixed('tp', '3', '100', { exec: 'limit', offsetPct: '0.5' }),
    ];
    const q = renderForm(perpTpl(stored));
    expect(slipCells(q).map((c) => c.value)).toEqual(['0.5', '1']);
    expect((await save(q)).rules).toEqual(stored);
  });
});

describe('no cell where there is no limit order to rest', () => {
  test('a market rule', () => {
    const q = renderForm(
      perpTpl([fixed('tp', '3', '100'), fixed('sl', '2', '100')]),
    );
    expect(slipCells(q)).toHaveLength(0);
  });

  test('a staged stop (forced market), even with a leftover limit + slippage', () => {
    const q = renderForm(
      perpTpl([
        fixed('sl', '2', '50', { exec: 'limit', offsetPct: '1' }),
        fixed('sl', '4', '50'),
      ]),
    );
    expect(slipCells(q)).toHaveLength(0);
  });

  test('a trailing rule (always market once triggered)', () => {
    const q = renderForm(
      perpTpl([
        {
          kind: 'trailing',
          side: 'tp',
          actBasis: 'change',
          act: '5',
          cbMode: 'ratio',
          cb: '1',
          ratio: '100',
        },
      ]),
    );
    expect(slipCells(q)).toHaveLength(0);
  });
});

describe('worked example: the limit line under a max slippage', () => {
  test('empty (or a lone ".") = placed near the trigger price', () => {
    const near = t('tpsl-limit-order-placed-near-price-extreme', {
      price: '1,000',
    });
    expect(limitExampleLine('', 1000)).toBe(near);
    expect(limitExampleLine('.', 1000)).toBe(near);
  });

  test('the demo is a long: the close sells, so the price concedes downward', () => {
    expect(limitExampleLine('2', 1000)).toBe(
      t('tpsl-limit-order-max-slippage-near-price', { v: 2, price: '980' }),
    );
    expect(limitExampleLine('0.1', 60000)).toBe(
      t('tpsl-limit-order-max-slippage-near-price', {
        v: 0.1,
        price: '59,940',
      }),
    );
  });

  test('a small slippage is not rounded back onto the trigger price', () => {
    // 1000 × (1 − 0.04%) = 999.6, which whole-number rounding showed as
    // "1,000" — the trigger price itself
    expect(limitExampleLine('0.04', 1000)).toBe(
      t('tpsl-limit-order-max-slippage-near-price', {
        v: 0.04,
        price: '999.6',
      }),
    );
    // Truncated, not rounded: 999.999 stays below the trigger
    expect(limitExampleLine('0.0001', 1000)).toBe(
      t('tpsl-limit-order-max-slippage-near-price', {
        v: 0.0001,
        price: '999.99',
      }),
    );
  });

  test('0 is a choice (at the trigger price), written as 0%', () => {
    expect(limitExampleLine('0', 1000)).toBe(
      t('tpsl-limit-order-max-slippage-near-price', { v: 0, price: '1,000' }),
    );
  });
});
