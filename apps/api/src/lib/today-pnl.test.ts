import { describe, expect, test } from 'bun:test';
import type { AccountTransfer } from '@hoko/exchange-adapters';
import type { Balance } from '@hoko/schemas';
import {
  cachedTransfers,
  computeTodayPnl,
  type LiveAccount,
  type TodayBaseline,
  type TransfersOutcome,
  transfersNetUsd,
} from './today-pnl';

const tx = (amount: string, currency = 'USDT'): AccountTransfer => ({
  recordId: `${currency}:${amount}`,
  amount,
  currency,
  ts: 1,
});
const bal = (currency: string, total: string, usdValue?: string): Balance => ({
  currency,
  total,
  available: total,
  frozen: '0',
  ...(usdValue !== undefined ? { usdValue } : {}),
});

describe('transfersNetUsd: transfers converted to USD (rates taken from the same balance fetch)', () => {
  test('stablecoins sum at the price implied by the balance (≈1), inflows and outflows offsetting', () => {
    expect(
      transfersNetUsd(
        [tx('1000'), tx('-250')],
        [bal('USDT', '5000', '4999.5')],
      ),
    ).toEqual({ status: 'ok', netUsd: 749.925 });
  });

  test('non-stablecoins convert by usdValue / total of the current balance', () => {
    const r = transfersNetUsd([tx('1', 'ETH')], [bal('ETH', '2', '5000')]);
    expect(r).toEqual({ status: 'ok', netUsd: 2500 });
  });

  test('USDT/USDC balance already 0 (all transferred out) still converts at 1', () => {
    expect(transfersNetUsd([tx('-300', 'USDC')], [])).toEqual({
      status: 'ok',
      netUsd: -300,
    });
  });

  test('a non-stablecoin fully transferred out, price not derivable from the balance → unknown, no guessed rate', () => {
    expect(transfersNetUsd([tx('-1', 'ETH')], [])).toEqual({
      status: 'unknown',
      reason: 'unpriced',
    });
  });

  test('a currency present in the balance but not convertible to USD (not in the equity total) → skipped rather than unknown', () => {
    expect(
      transfersNetUsd([tx('100', 'BUIDL'), tx('10')], [bal('BUIDL', '1000')]),
    ).toEqual({ status: 'ok', netUsd: 10 });
  });

  test('usdValue converted in place by the adapter takes priority (Bitget balance has only a USDT row; BTC price cannot be derived)', () => {
    expect(
      transfersNetUsd(
        [{ ...tx('2', 'BTC'), usdValue: '130000' }, tx('100')],
        [bal('USDT', '388000', '388000')],
      ),
    ).toEqual({ status: 'ok', netUsd: 130_100 });
  });

  test('no transfers = a definite 0 (unlike unknown)', () => {
    expect(transfersNetUsd([], [])).toEqual({ status: 'ok', netUsd: 0 });
  });
});

const ok = (netUsd: number): TransfersOutcome => ({ status: 'ok', netUsd });
const unknown: TransfersOutcome = { status: 'unknown', reason: 'unsupported' };
const base = (
  accounts: [string, number][] | undefined,
  equityUsd = 0,
): TodayBaseline => ({
  equityUsd,
  capturedAt: 1_700_000_000_000,
  ...(accounts
    ? {
        accounts: accounts.map(([accountId, e]) => ({
          accountId,
          equityUsd: e,
          currencies: [],
        })),
      }
    : {}),
});
const live = (
  accountId: string,
  equityUsd: number | undefined,
  transfers?: TransfersOutcome,
  simulated = false,
): LiveAccount => ({
  accountId,
  simulated,
  ...(equityUsd !== undefined ? { equityUsd } : {}),
  ...(transfers ? { transfers } : {}),
});

describe('computeTodayPnl: per account (current − day-start − net inflow)', () => {
  test('by definition: each account subtracted separately, then summed', () => {
    expect(
      computeTodayPnl(
        base([
          ['a', 1000],
          ['b', 500],
        ]),
        [live('a', 1100, ok(0)), live('b', 450, ok(0))],
      ),
    ).toEqual({
      status: 'ok',
      pnlUsd: '50.00',
      sinceTs: 1_700_000_000_000,
      transfers: { known: true, netUsd: '0.00' },
      excluded: { added: 0, removed: 0, failed: 0 },
    });
  });

  /** #230's check: depositing X on the day leaves "today's PnL" unchanged */
  test('a 1000 inflow during the day is not counted as earning 1000', () => {
    const r = computeTodayPnl(base([['a', 10_000]]), [
      live('a', 11_000, ok(1000)),
    ]);
    expect(r).toMatchObject({
      pnlUsd: '0.00',
      transfers: { known: true, netUsd: '1000.00' },
    });
  });

  test('outflows during the day are added back too (negative net inflow)', () => {
    expect(
      computeTodayPnl(base([['a', 10_000]]), [live('a', 9200, ok(-1000))]),
    ).toMatchObject({ pnlUsd: '200.00' });
  });

  test('accounts bound today are excluded (otherwise their whole equity becomes profit for today)', () => {
    expect(
      computeTodayPnl(base([['a', 1000]]), [
        live('a', 1010, ok(0)),
        live('new', 50_000),
      ]),
    ).toMatchObject({
      pnlUsd: '10.00',
      excluded: { added: 1, removed: 0, failed: 0 },
    });
  });

  test('accounts unbound today are excluded (otherwise their whole equity is a phantom loss)', () => {
    expect(
      computeTodayPnl(
        base([
          ['a', 1000],
          ['gone', 8000],
        ]),
        [live('a', 990, ok(0))],
      ),
    ).toMatchObject({
      pnlUsd: '-10.00',
      excluded: { added: 0, removed: 1, failed: 0 },
    });
  });

  test('accounts with unavailable equity are excluded and counted (per-account subtraction yields no phantom loss)', () => {
    expect(
      computeTodayPnl(
        base([
          ['a', 1000],
          ['b', 500],
        ]),
        [live('a', 1020, ok(0)), live('b', undefined, ok(0))],
      ),
    ).toMatchObject({
      pnlUsd: '20.00',
      excluded: { added: 0, removed: 0, failed: 1 },
    });
  });

  test('an account with unknown transfers: no transfers deducted, honestly marked known:false (not deducted as 0)', () => {
    expect(
      computeTodayPnl(
        base([
          ['a', 1000],
          ['bitget', 500],
        ]),
        [live('a', 2000, ok(1000)), live('bitget', 600, unknown)],
      ),
    ).toMatchObject({ pnlUsd: '1100.00', transfers: { known: false } });
  });

  test('demo accounts do not take part (the baseline only records live accounts)', () => {
    expect(
      computeTodayPnl(base([['a', 1000]]), [
        live('a', 1000, ok(0)),
        live('sim', 99_999, ok(0), true),
      ]),
    ).toMatchObject({
      pnlUsd: '0.00',
      excluded: { added: 0, removed: 0, failed: 0 },
    });
  });

  test('no baseline for the day yet: no_baseline, never substituted with another number', () => {
    expect(computeTodayPnl(undefined, [live('a', 1)])).toEqual({
      status: 'no_baseline',
    });
  });

  test('no account can be subtracted at all: no_live', () => {
    expect(
      computeTodayPnl(base([['a', 1000]]), [live('a', undefined)]),
    ).toEqual({ status: 'no_live' });
  });

  describe('rows from before #230 (total only)', () => {
    test('sums all live accounts minus the total, also deducting net inflow', () => {
      expect(
        computeTodayPnl(base(undefined, 1500), [
          live('a', 1100, ok(100)),
          live('b', 500, ok(0)),
        ]),
      ).toMatchObject({ pnlUsd: '0.00' });
    });

    test('no number if any live account is unavailable (one account missing = a phantom loss)', () => {
      expect(
        computeTodayPnl(base(undefined, 1500), [
          live('a', 1100, ok(0)),
          live('b', undefined),
        ]),
      ).toEqual({ status: 'no_live' });
    });
  });
});

describe('cachedTransfers: caches only completed results', () => {
  test('same-key hits within 15 seconds; refetches after expiry', async () => {
    let calls = 0;
    let t = 1_000_000;
    const fetch = async () => {
      calls += 1;
      return [tx(String(calls))];
    };
    const now = () => t;
    expect(await cachedTransfers('acct-c', 5, fetch, now)).toEqual([tx('1')]);
    t += 14_000;
    expect(await cachedTransfers('acct-c', 5, fetch, now)).toEqual([tx('1')]);
    t += 2_000;
    expect(await cachedTransfers('acct-c', 5, fetch, now)).toEqual([tx('2')]);
    // A different starting point (next day's snapshot) isn't shared
    expect(await cachedTransfers('acct-c', 6, fetch, now)).toEqual([tx('3')]);
  });

  test('failures are not cached; the next call retries as usual', async () => {
    let calls = 0;
    const fetch = async () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return [];
    };
    await expect(cachedTransfers('acct-f', 1, fetch)).rejects.toThrow('boom');
    expect(await cachedTransfers('acct-f', 1, fetch)).toEqual([]);
  });
});
