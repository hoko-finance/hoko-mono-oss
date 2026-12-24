import { describe, expect, test } from 'bun:test';
import { fireEvent, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import { fmtCompactUsd } from '@/lib/perp-format';
import { setupDom, typeInto } from '../../test/dom';
import {
  cycleTab,
  initialsOf,
  rowMatches,
  SymbolSearchPanel,
  type SymbolSearchProps,
  type SymbolSearchRow,
} from './symbol-search-dialog';

setupDom();

const row = (
  venue: string,
  ticker: string,
  extra: Partial<SymbolSearchRow> = {},
): SymbolSearchRow => ({
  id: `${venue}:${ticker}`,
  ticker,
  venue,
  category: 'crypto',
  kind: 'perp',
  ...extra,
});

const ROWS = [
  row('okx', 'ETHUSDT', {
    name: 'Ethereum',
    watched: true,
    watchGroup: '主流',
  }),
  row('okx', 'BTCUSDT', { name: 'Bitcoin', watched: true, watchGroup: '主流' }),
  row('bitget', 'BTCUSDT', { name: 'Bitcoin', watched: true }),
  row('bitget', 'SOLUSDT', { name: 'Solana' }),
  row('binance', 'BTCUSDTX', { name: 'Not a real one' }),
];
const VENUES = [
  { id: 'okx', label: 'OKX' },
  { id: 'bitget', label: 'Bitget' },
  { id: 'binance', label: 'Binance' },
];

function open(props: Partial<SymbolSearchProps> = {}) {
  const picked: string[] = [];
  const closed: boolean[] = [];
  const { container } = render(
    <SymbolSearchPanel
      onClose={() => closed.push(true)}
      rows={ROWS}
      venues={VENUES}
      onSelect={(r) => picked.push(r.id)}
      lockedCategories={{ stock: { provider: 'Alpaca' } }}
      {...props}
    />,
  );
  const body = within(container);
  const input = container.querySelector<HTMLInputElement>('[cmdk-input]');
  if (!input) throw new Error('no search box');
  const items = () =>
    [...container.querySelectorAll<HTMLElement>('[cmdk-item]')].map((el) =>
      el.getAttribute('data-value'),
    );
  const selected = () =>
    container
      .querySelector('[cmdk-item][data-selected="true"]')
      ?.getAttribute('data-value');
  return { body, container, input, items, selected, picked, closed };
}

describe('pure helpers', () => {
  test('match on ticker or name, case-insensitive', () => {
    const r = row('okx', 'BTCUSDT', { name: 'Bitcoin' });
    expect(rowMatches(r, 'btc')).toBe(true);
    expect(rowMatches(r, 'coin')).toBe(true);
    expect(rowMatches(r, 'eth')).toBe(false);
    expect(rowMatches(r, '  ')).toBe(true);
  });

  test('Tab wraps both ways', () => {
    expect(cycleTab('all', false)).toBe('stock');
    expect(cycleTab('index', false)).toBe('all');
    expect(cycleTab('all', true)).toBe('index');
  });

  test('initials drop a HIP-3 dex and punctuation', () => {
    expect(initialsOf('xyz:AAPL')).toBe('AA');
    expect(initialsOf('BRK.B')).toBe('BR');
  });
});

describe('SymbolSearchDialog (#2286)', () => {
  test('no query: watched rows by group first, the rest after', () => {
    const { items, body } = open();
    // Bitget BTC is starred but not listed in a section (watchGroup unset)
    expect(items()).toEqual([
      'okx:ETHUSDT',
      'okx:BTCUSDT',
      'bitget:BTCUSDT',
      'bitget:SOLUSDT',
      'binance:BTCUSDTX',
    ]);
    expect(
      body.getByText(t('markets-search-watch-group', { group: '主流' })),
    ).toBeTruthy();
    expect(body.getByText(t('markets-search-popular'))).toBeTruthy();
  });

  test('a search puts the exact ticker first, then prefixes', () => {
    const { input, items } = open();
    typeInto(input, 'btcusdt');
    expect(items()).toEqual([
      'okx:BTCUSDT',
      'bitget:BTCUSDT',
      'binance:BTCUSDTX',
    ]);
  });

  test('↓ then Enter picks the row and closes', () => {
    const { input, selected, picked, closed } = open({
      current: 'okx:ETHUSDT',
    });
    // Opens on the window's own market
    expect(selected()).toBe('okx:ETHUSDT');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selected()).toBe('okx:BTCUSDT');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(picked).toEqual(['okx:BTCUSDT']);
    expect(closed).toEqual([true]);
  });

  test('picking the market already shown closes without a switch', () => {
    const { input, picked, closed } = open({ current: 'okx:ETHUSDT' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(picked).toEqual([]);
    expect(closed).toEqual([true]);
  });

  test('Tab moves to the next tab and keeps focus in the search box', () => {
    const { input, body, items } = open();
    input.focus();
    fireEvent.keyDown(input, { key: 'Tab' });
    // 股票 is locked: the key panel, no rows
    expect(
      body.getByText(
        t('markets-search-needs-key', {
          category: t('markets-search-tab-stock'),
          provider: 'Alpaca',
        }),
      ),
    ).toBeTruthy();
    expect(items()).toEqual([]);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(items().length).toBe(ROWS.length);
  });

  test('the 全部 tab points at locked categories; the key button leaves', () => {
    let settings = 0;
    const { body, closed } = open({ onOpenKeySettings: () => settings++ });
    expect(body.getByText(t('markets-search-more-with-key'))).toBeTruthy();
    fireEvent.click(
      body.getByText(t('markets-search-tab-stock'), { selector: '.underline' }),
    );
    fireEvent.click(body.getByText(t('markets-search-go-settings')));
    expect(settings).toBe(1);
    expect(closed).toEqual([true]);
  });

  test('the star toggles without picking the row', () => {
    const toggled: string[] = [];
    const { body, picked } = open({
      onToggleWatch: (r) => toggled.push(r.id),
      canWatch: (r) => r.venue !== 'binance',
    });
    const solStar = body.getByLabelText(
      t('perp-add-v0-watchlist', { v0: 'SOLUSDT' }),
    );
    fireEvent.pointerDown(solStar);
    fireEvent.click(solStar);
    expect(toggled).toEqual(['bitget:SOLUSDT']);
    expect(picked).toEqual([]);
    // No watch key, no star
    expect(
      body.queryByLabelText(t('perp-add-v0-watchlist', { v0: 'BTCUSDTX' })),
    ).toBeNull();
  });

  test('24h turnover per venue: on the row, in the detail and on the other ways to trade', () => {
    const okx = row('okx', 'BTCUSDT.P', { turnover24h: 8_290_000_000 });
    const binance = row('binance', 'BTCUSDT.P', {
      turnover24h: 10_100_000_000,
    });
    const quiet = row('bitget', 'BTCUSDT.P');
    const { container } = open({
      rows: [okx, binance, quiet],
      detailOf: () => ({ alternatives: [binance, quiet] }),
    });
    const itemText = (id: string) =>
      container.querySelector(`[cmdk-item][data-value="${id}"]`)?.textContent;
    expect(itemText('okx:BTCUSDT.P')).toContain(fmtCompactUsd(8.29e9));
    expect(itemText('binance:BTCUSDT.P')).toContain(fmtCompactUsd(1.01e10));
    // Not known: no number at all
    expect(itemText('bitget:BTCUSDT.P')).not.toContain('$');
    const aside = container.querySelector('aside')?.textContent ?? '';
    expect(aside).toContain(
      `${t('markets-search-turnover-24h')} ${fmtCompactUsd(8.29e9)}`,
    );
    expect(aside).toContain(fmtCompactUsd(1.01e10));
  });

  test('loading says so instead of "no match"', () => {
    const { body } = open({ rows: [], loading: true });
    expect(body.getByText(t('shell-loading'))).toBeTruthy();
  });
});
