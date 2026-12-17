import { describe, expect, test } from 'bun:test';
import type { FundingPayment } from '@hoko/exchange-adapters';
import { ExchangeUnavailableError } from '@hoko/exchange-adapters';
import {
  FUNDING_BOOKING_LAG_MS,
  FUNDING_SYNC_MIN_INTERVAL_MS,
  fundingRows,
  isIncompleteRead,
  nextFundingCoverage,
  shouldSyncFundingPayments,
} from './funding-payments';

describe('funding fee fetch throttle (at most once per hour per account, in-process)', () => {
  const now = 1_756_281_600_000;

  test('never fetched → fetch', () => {
    expect(shouldSyncFundingPayments(undefined, now)).toBeTrue();
  });

  test('attempted within the hour (success or failure) → no fetch: a broken upstream must not be hit repeatedly by the 10s poll', () => {
    expect(shouldSyncFundingPayments(now - 1, now)).toBeFalse();
    expect(
      shouldSyncFundingPayments(now - FUNDING_SYNC_MIN_INTERVAL_MS + 1, now),
    ).toBeFalse();
  });

  test('a full hour passed → fetching resumes (boundary inclusive)', () => {
    expect(
      shouldSyncFundingPayments(now - FUNDING_SYNC_MIN_INTERVAL_MS, now),
    ).toBeTrue();
  });

  test('throttle window is not longer than the settlement period: with 8-hour settlement, a wider window would miss whole rounds', () => {
    expect(FUNDING_SYNC_MIN_INTERVAL_MS).toBeLessThanOrEqual(8 * 60 * 60_000);
  });
});

describe('nextFundingCoverage: the span the ledger is known complete over', () => {
  const now = 1_793_000_000_000;
  const since = now - 7 * 86_400_000;
  const lag = FUNDING_BOOKING_LAG_MS;

  test('first complete read → [since, read − booking lag]', () => {
    expect(nextFundingCoverage({ from: null, to: null }, since, now)).toEqual({
      from: since,
      to: now - lag,
    });
  });

  test('a read reaching back into the old span extends it', () => {
    const old = { from: since - 30 * 86_400_000, to: now - 3_600_000 };
    expect(nextFundingCoverage(old, since, now)).toEqual({
      from: old.from,
      to: now - lag,
    });
  });

  test('a read starting after the old span ended (account unvisited > lookback) restarts at since: the hole is not covered', () => {
    const old = { from: since - 30 * 86_400_000, to: since - 1 };
    expect(nextFundingCoverage(old, since, now)).toEqual({
      from: since,
      to: now - lag,
    });
  });
});

describe('fundingRows: malformed records are counted, not just dropped', () => {
  const account = {
    id: 'acc',
    userId: 'u',
    exchange: 'okx' as const,
    simulated: false,
  };
  const good: FundingPayment = {
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    recordId: 'b1',
    amount: '-0.42',
    currency: 'USDT',
    ts: 1_730_000_000_000,
  };

  test('clean records → rows, nothing skipped', () => {
    const { rows, skipped } = fundingRows(account, [good]);
    expect(skipped).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      exchangeAccountId: 'acc',
      exchangeRecordId: 'b1',
      amount: '-0.42',
    });
  });

  test.each<[string, Partial<FundingPayment>]>([
    ['empty record id', { recordId: '' }],
    ['empty amount', { amount: '' }],
    ['non-numeric amount', { amount: 'x' }],
    ['NaN ts', { ts: Number.NaN }],
  ])(
    '%s → skipped and counted, so coverage is not claimed over the hole',
    (_, patch) => {
      const { rows, skipped } = fundingRows(account, [
        good,
        { ...good, ...patch },
      ]);
      expect(rows).toHaveLength(1);
      expect(skipped).toBe(1);
    },
  );

  test('a missing currency is NOT a reason to skip (the amount is still known)', () => {
    const { rows, skipped } = fundingRows(account, [{ ...good, currency: '' }]);
    expect(skipped).toBe(0);
    expect(rows).toHaveLength(1);
  });
});

describe('isIncompleteRead: which strict-read failures still deserve a lenient re-read', () => {
  test('page cap and unmappable row → incomplete (rows worth storing, coverage not)', () => {
    expect(
      isIncompleteRead(
        new ExchangeUnavailableError('okx', 'x', { code: 'funding_truncated' }),
      ),
    ).toBeTrue();
    expect(
      isIncompleteRead(
        new ExchangeUnavailableError('bitget', 'x', {
          code: 'funding_unmappable',
        }),
      ),
    ).toBeTrue();
  });

  test('anything else propagates (a down exchange is retried an hour later, not re-read now)', () => {
    expect(
      isIncompleteRead(
        new ExchangeUnavailableError('okx', 'x', { code: '50013' }),
      ),
    ).toBeFalse();
    expect(isIncompleteRead(new Error('timeout after 8000ms'))).toBeFalse();
  });
});
