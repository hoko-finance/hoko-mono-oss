import { describe, expect, test } from 'bun:test';
import type { OptionPanelPosition } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { t } from '../../i18n';
import { setupDom } from '../../test/dom';
import { OptionPositionPriceSummary } from './option-position-price-summary';

/**
 * The protection set editor header prints the position size in the same unit as the
 * close-size cells below it (2026-11-13 demo test: a Deribit position read
 * "0.1 张" in the header and "0.1 BTC" in the body). 张 only where a lot is
 * a whole number of contracts (`lotsAreWholeContracts`), coin otherwise;
 * until the instrument rules arrive the old rule stands.
 */

setupDom();

const SYMBOL = 'BTC-20NOV26-73000-C';

function sizeCell(opts: {
  exchange: 'okx' | 'deribit';
  quantity: string;
  contracts?: string;
  instrument?: { lotSize: string; contractMultiplier: string };
}): string {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  // No account rows → the exchange reads as live, which fixes the
  // instrument query's key (simulated = false)
  client.setQueryData(['exchange-accounts'], []);
  if (opts.instrument) {
    client.setQueryData(
      ['opt-instrument', opts.exchange, SYMBOL, false],
      opts.instrument,
    );
  }
  const position = {
    ref: { exchange: opts.exchange, symbol: SYMBOL },
    side: 'long',
    quantity: opts.quantity,
    ...(opts.contracts ? { contracts: opts.contracts } : {}),
    entryPrice: '0.0095',
    markPrice: '0.0096',
  } as unknown as OptionPanelPosition;
  const { container } = render(
    <QueryClientProvider client={client}>
      <OptionPositionPriceSummary position={position} />
    </QueryClientProvider>,
  );
  const label = t('positions-position-size');
  const text = container.textContent ?? '';
  const start = text.indexOf(label) + label.length;
  return text.slice(start, text.indexOf(t('perp-avg-entry-price')));
}

describe('option TP/SL dialog header: position size unit follows the body', () => {
  test('OKX (lot = 1 contract): 张', () => {
    expect(
      sizeCell({
        exchange: 'okx',
        quantity: '0.01',
        contracts: '1',
        instrument: { lotSize: '0.01', contractMultiplier: '0.01' },
      }),
    ).toBe(t('option-v0-contract', { v0: '1' }));
  });

  test('Deribit (lot = 0.1 of a 1-coin contract): coin, not "0.1 张"', () => {
    expect(
      sizeCell({
        exchange: 'deribit',
        quantity: '0.1',
        contracts: '0.1',
        instrument: { lotSize: '0.1', contractMultiplier: '1' },
      }),
    ).toBe('0.1 BTC');
  });

  test('Deribit holding a whole contract still reads in coin', () => {
    expect(
      sizeCell({
        exchange: 'deribit',
        quantity: '1',
        contracts: '1',
        instrument: { lotSize: '0.1', contractMultiplier: '1' },
      }),
    ).toBe('1 BTC');
  });

  test('instrument rules not loaded yet: the old rule (contracts when given)', () => {
    expect(
      sizeCell({ exchange: 'deribit', quantity: '0.1', contracts: '0.1' }),
    ).toBe(t('option-v0-contract', { v0: '0.1' }));
    expect(sizeCell({ exchange: 'okx', quantity: '2' })).toBe('2 BTC');
  });
});
