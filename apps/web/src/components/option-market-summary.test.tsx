import { describe, expect, test } from 'bun:test';
import type { ExchangeId, OptionQuote } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { t } from '@/i18n';
import { setupDom } from '../test/dom';
import { OptionMarketSummary } from './option-market-summary';

setupDom();

const quote = (exchange: ExchangeId): OptionQuote => ({
  ref: { exchange, marketType: 'option', symbol: 'BTC-27NOV26-80000-C' },
  markPrice: '0.05',
  markIv: '50',
  openInterest: '10',
  volume24h: '1',
  underlyingPrice: '100000',
  quoteTs: 0,
});

function headlineLabel(
  exchange: ExchangeId,
  basis: 'mark' | 'last',
): string | null | undefined {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { container } = render(
    <QueryClientProvider client={qc}>
      <OptionMarketSummary
        exchange={exchange}
        quote={quote(exchange)}
        asset='BTC'
        settle='coin'
        spot={100000}
        iv='50%'
        delta='0.5'
        fmtSettle={(n) => String(n)}
        basis={basis}
        priceSelect={<span>basis-dropdown</span>}
      />
    </QueryClientProvider>,
  );
  // The block holding the headline: its first line is the label (or the
  // basis dropdown standing in for it)
  return container.querySelector('.min-w-0')?.firstElementChild?.textContent;
}

/**
 * Small-screen chart sheet headline (#1380 review): the host always passes
 * the basis dropdown, which renders nothing on Deribit — the headline then
 * showed the last price under no label at all
 */
describe('OptionMarketSummary headline label', () => {
  test('Deribit (trade-price candles only): labelled last price, no dropdown', () => {
    expect(headlineLabel('deribit', 'last')).toBe(
      t('option-summary-last-price-label'),
    );
  });

  test('a mark basis without a dropdown is labelled mark price', () => {
    expect(headlineLabel('deribit', 'mark')).toBe(
      t('option-summary-mark-price'),
    );
  });

  test('OKX: the basis dropdown is the label', () => {
    expect(headlineLabel('okx', 'mark')).toBe('basis-dropdown');
    expect(headlineLabel('okx', 'last')).toBe('basis-dropdown');
  });
});
