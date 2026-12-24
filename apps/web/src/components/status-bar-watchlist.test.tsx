import { describe, expect, test } from 'bun:test';
import type { PerpContract } from '@hoko/schemas';
import { fireEvent, render, within } from '@testing-library/react';
import { t } from '@/i18n';
import { arrange, type Watchlist } from '@/lib/watchlist-groups';
import { setupDom, typeInto } from '../test/dom';
import { WatchlistMoreList } from './status-bar-watchlist';

setupDom();

const symbol = (base: string) => `${base}-USDT-PERP`;
const rows = ['BTC', 'ETH', 'PEPE', 'SOL'].map(
  (base): PerpContract => ({
    symbol: symbol(base),
    base,
    quote: 'USDT',
    tickSize: '0.01',
    last: '1',
    change24hPct: '0',
    turnover24h: '1000',
  }),
);
const grouped = arrange(
  [
    { symbol: symbol('BTC'), groupId: 'a' },
    { symbol: symbol('ETH'), groupId: 'a' },
    { symbol: symbol('PEPE'), groupId: 'b' },
    { symbol: symbol('SOL'), groupId: null },
  ],
  [
    { id: 'a', name: 'Majors' },
    { id: 'b', name: 'Memes' },
  ],
);

function open(watchlist: Watchlist) {
  const opened: string[] = [];
  const { container } = render(
    <WatchlistMoreList
      watchlist={watchlist}
      rows={rows}
      current={symbol('BTC')}
      coarse={false}
      onOpen={(s) => opened.push(s)}
      onReorder={() => {}}
      onMenu={() => {}}
    />,
  );
  const view = within(container);
  return {
    view,
    opened,
    search: () => view.getByRole('combobox') as HTMLInputElement,
    contracts: () =>
      view.queryAllByRole('option').map((o) => o.getAttribute('data-value')),
  };
}

describe('the "+N" list', () => {
  test('groups with their names, ungrouped last', () => {
    const { view, contracts } = open(grouped);
    expect(contracts()).toEqual(rows.map((r) => r.symbol));
    for (const name of ['Majors', 'Memes', t('perp-ungrouped')]) {
      expect(view.getByText(name)).toBeTruthy();
    }
  });

  test('no groups: a flat list, no header', () => {
    const { view, contracts } = open(
      arrange(
        rows.map((r) => ({ symbol: r.symbol, groupId: null })),
        [],
      ),
    );
    expect(contracts()).toHaveLength(4);
    expect(view.queryByText(t('perp-ungrouped'))).toBeNull();
  });

  test('search, any case: only the hit and its group; Enter opens it', () => {
    const { view, opened, search, contracts } = open(grouped);
    typeInto(search(), ' pep ');
    expect(contracts()).toEqual([symbol('PEPE')]);
    expect(view.queryByText('Majors')).toBeNull();
    fireEvent.keyDown(search(), { key: 'Enter' });
    expect(opened).toEqual([symbol('PEPE')]);
  });

  test('no hit: says so', () => {
    const { view, search } = open(grouped);
    typeInto(search(), 'doge');
    expect(view.getByText(t('perp-no-match-watchlist'))).toBeTruthy();
  });
});
