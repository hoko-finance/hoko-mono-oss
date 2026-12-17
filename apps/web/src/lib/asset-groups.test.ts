import { describe, expect, test } from 'bun:test';
import type { AccountEquity } from '@hoko/schemas';
import { balanceUsdSums, groupAssetsByExchange } from './asset-groups';

function acct(
  p: Partial<AccountEquity> & { accountId: string },
): AccountEquity {
  return { exchange: 'okx', simulated: false, ...p };
}

describe('groupAssetsByExchange', () => {
  test('two accounts of one exchange share a group; groups sort by USD', () => {
    const groups = groupAssetsByExchange([
      acct({
        accountId: 'b1',
        exchange: 'bitget',
        balances: [
          {
            currency: 'USDT',
            total: '100',
            available: '99',
            frozen: '1',
            usdValue: '100',
          },
        ],
      }),
      acct({
        accountId: 'o1',
        balances: [
          {
            currency: 'BTC',
            total: '0.01',
            available: '0.008',
            frozen: '0.002',
            usdValue: '1000',
          },
        ],
      }),
      acct({
        accountId: 'b2',
        exchange: 'bitget',
        balances: [
          {
            currency: 'USDT',
            total: '178',
            available: '174',
            frozen: '4',
            usdValue: '178',
          },
        ],
      }),
    ]);
    expect(groups.map((g) => g.key)).toEqual(['okx:live', 'bitget:live']);
    const bitget = groups[1];
    expect(bitget?.accounts.map((a) => a.account.accountId)).toEqual([
      'b2',
      'b1',
    ]);
    expect(bitget?.sums.value).toBe(278);
    expect(bitget?.coins).toBe(2);
  });

  test('live and demo of the same exchange are never summed together', () => {
    const groups = groupAssetsByExchange([
      acct({
        accountId: 'a',
        balances: [
          {
            currency: 'USDT',
            total: '1',
            available: '1',
            frozen: '0',
            usdValue: '1',
          },
        ],
      }),
      acct({
        accountId: 'b',
        simulated: true,
        balances: [
          {
            currency: 'USDT',
            total: '1',
            available: '1',
            frozen: '0',
            usdValue: '1',
          },
        ],
      }),
    ]);
    expect(groups.map((g) => g.key)).toEqual(['okx:live', 'okx:demo']);
  });

  test('failed account stays in its group, counted and sorted last', () => {
    const [g] = groupAssetsByExchange([
      acct({ accountId: 'x', equityError: 'unavailable' }),
      acct({ accountId: 'y', balances: [] }),
    ]);
    expect(g?.failedAccounts).toBe(1);
    expect(g?.accounts.map((a) => a.failed)).toEqual([false, true]);
  });
});

describe('balanceUsdSums', () => {
  test('available / in use converted at the coin’s own value', () => {
    const s = balanceUsdSums([
      {
        currency: 'BTC',
        total: '0.01',
        available: '0.008',
        frozen: '0.002',
        usdValue: '1000',
      },
    ]);
    expect(s.available).toBeCloseTo(800);
    expect(s.frozen).toBeCloseTo(200);
  });

  test('coins without USD value are left out and counted, not taken as 0', () => {
    const s = balanceUsdSums([
      { currency: 'X', total: '5', available: '5', frozen: '0' },
      {
        currency: 'USDT',
        total: '10',
        available: '10',
        frozen: '0',
        usdValue: '10',
      },
    ]);
    expect(s).toEqual({ value: 10, available: 10, frozen: 0, unvalued: 1 });
  });
});
