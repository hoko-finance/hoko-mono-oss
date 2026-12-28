import { expect, test } from 'bun:test';
import { render } from '@testing-library/react';
import { t } from '@/i18n';
import { setupDom } from '../../test/dom';
import { StatsItems, titleQuote } from './markets-symbol-stats';

setupDom();

test('the title: turnover, change, open interest; what isn’t known left out', () => {
  const known = { last: 87432.15, changePct: 1.257, turnover24h: 8.29e9 };
  const oi = t('markets-title-open-interest', { v0: '$4.5B' });
  expect(
    titleQuote('BTCUSDT.P', { ...known, openInterest: 4.5e9 }, '0.1'),
  ).toBe(`BTCUSDT.P $8.2B +1.25% ${oi}`);
  // Spot has no open interest
  expect(titleQuote('BTCUSDT', known, '0.1')).toBe('BTCUSDT $8.2B +1.25%');
  // None of them: the price
  expect(titleQuote('AAPL', { last: 272.4 }, '0.01')).toBe('AAPL 272.40');
  expect(titleQuote('ETHUSDT.P', undefined, undefined)).toBe('ETHUSDT.P');
});

test('the line: turnover with the change after it, then open interest', () => {
  const items = (stats: Parameters<typeof StatsItems>[0]['stats']) =>
    [...render(<StatsItems stats={stats} />).container.children].map(
      (c) => c.textContent,
    );
  const turnover = t('markets-search-turnover-24h');
  const oi = t('markets-stats-open-interest');
  expect(
    items({
      last: 61.2,
      changePct: 3.93,
      turnover24h: 4.3e6,
      openInterest: 1.1e8,
    }),
  ).toEqual([`${turnover}$4.3M+3.93%`, `${oi}$110M`]);
  // Spot; a pair not quoted in dollars
  expect(items({ changePct: -1, turnover24h: 4.3e6 })).toEqual([
    `${turnover}$4.3M-1.00%`,
  ]);
  expect(items({ changePct: -1 })).toEqual(['-1.00%']);
});
