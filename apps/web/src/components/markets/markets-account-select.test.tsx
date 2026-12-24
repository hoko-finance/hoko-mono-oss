import { beforeEach, describe, expect, test } from 'bun:test';
import type { ExchangeAccount } from '@hoko/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { t } from '@/i18n';
import { useMarketsTradeStore } from '@/lib/markets/window-env';
import { useTradeAccountStore } from '@/lib/trade-account-store';
import { setupDom } from '../../test/dom';
import { MarketsAccountSelect } from './markets-account-select';

setupDom();

const account = (id: string, simulated: boolean) =>
  ({
    id,
    exchange: 'okx',
    simulated,
    status: 'active',
    label: `name ${id}`,
  }) as ExchangeAccount;

function show(accounts: ExchangeAccount[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  client.setQueryData(['exchange-accounts'], accounts);
  return render(
    <QueryClientProvider client={client}>
      <MarketsAccountSelect exchange='okx' />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useMarketsTradeStore.setState({ viewOnly: {} });
  useTradeAccountStore.setState({ byExchange: {} });
});

describe('MarketsAccountSelect', () => {
  test('names the account trading here and marks a demo one', () => {
    const r = show([account('b', false), account('a', true)]);
    expect(r.getByRole('combobox').textContent).toBe(
      `name a${t('shell-demo')}`,
    );
  });

  test('says so when the venue is only watched', () => {
    useMarketsTradeStore.getState().setViewOnly('okx', true);
    const r = show([account('a', true)]);
    expect(r.getByRole('combobox').textContent).toBe(t('markets-view-only'));
  });

  test('nothing to pick without an account', () => {
    expect(show([]).queryByRole('combobox')).toBeNull();
  });
});
