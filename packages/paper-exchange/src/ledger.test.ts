import { describe, expect, test } from 'bun:test';
import {
  coinOpeningEntries,
  epochBalance,
  epochTotals,
  ledgerEntry,
  ledgerKey,
  paperLedgerEntry,
  startEpoch,
} from './ledger';
import { PAPER_INITIAL_BALANCE, PAPER_INITIAL_COIN_BALANCES } from './rules';

describe('epochs', () => {
  test('first epoch starts at 1 with the initial balance', () => {
    const { epoch, entry } = startEpoch(null, 1_000);
    expect(epoch).toBe(1);
    expect(entry).toEqual({
      epoch: 1,
      type: 'reset',
      amount: PAPER_INITIAL_BALANCE,
      currency: 'USDT',
      key: '1:reset:1',
      instrument: undefined,
      ts: 1_000,
    });
  });

  test('reset: old epoch entries never count toward the new balance', () => {
    const e1 = startEpoch(null, 0);
    const loss = ledgerEntry({
      epoch: 1,
      type: 'realized',
      amount: -4_000,
      ref: 'fill-1',
      ts: 1,
    });
    const e2 = startEpoch(e1.epoch, 2);
    const entries = [e1.entry, loss, e2.entry];
    expect(epochBalance(entries, 1)).toBe(6_000);
    expect(epochBalance(entries, 2)).toBe(10_000);
  });
});

describe('entries', () => {
  test('every type round-trips the schema', () => {
    const entries = [
      ledgerEntry({
        epoch: 1,
        type: 'fee',
        amount: -0.05,
        ref: 'f1',
        instrument: 'okx:BTC-USDT-PERP',
        ts: 1,
      }),
      ledgerEntry({
        epoch: 1,
        type: 'funding',
        amount: 1.2,
        ref: 'funding:p1:8',
        ts: 2,
      }),
      ledgerEntry({ epoch: 1, type: 'realized', amount: -3, ref: 'f2', ts: 3 }),
      ledgerEntry({
        epoch: 1,
        type: 'liquidation',
        amount: -10,
        ref: 'p1',
        ts: 4,
      }),
      ledgerEntry({ epoch: 1, type: 'reset', amount: 10_000, ref: '1', ts: 0 }),
    ];
    for (const e of entries) expect(paperLedgerEntry.parse(e)).toEqual(e);
  });

  test('sign rules: fee is a debit, reset a credit', () => {
    expect(() =>
      ledgerEntry({ epoch: 1, type: 'fee', amount: 1, ref: 'x', ts: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      ledgerEntry({ epoch: 1, type: 'reset', amount: -1, ref: 'x', ts: 0 }),
    ).toThrow(RangeError);
    expect(
      ledgerEntry({ epoch: 1, type: 'funding', amount: -1, ref: 'x', ts: 0 })
        .amount,
    ).toBe(-1);
  });

  test('keys include epoch and type', () => {
    expect(ledgerKey(3, 'fee', 'fill-9')).toBe('3:fee:fill-9');
    expect(ledgerKey(4, 'fee', 'fill-9')).not.toBe(
      ledgerKey(3, 'fee', 'fill-9'),
    );
  });

  test('duplicates by key count once (replay safety)', () => {
    const { entry } = startEpoch(null, 0);
    const fee = ledgerEntry({
      epoch: 1,
      type: 'fee',
      amount: -5,
      ref: 'fill-1',
      ts: 1,
    });
    const funding = ledgerEntry({
      epoch: 1,
      type: 'funding',
      amount: -2,
      ref: 'funding:p:8',
      ts: 2,
    });
    const entries = [entry, fee, fee, funding, funding];
    expect(epochBalance(entries, 1)).toBe(9_993);
    expect(epochTotals(entries, 1)).toEqual({
      fee: -5,
      funding: -2,
      realized: 0,
      liquidation: 0,
      reset: 10_000,
      premium: 0,
      settlement: 0,
    });
  });

  test('amounts are rounded to money precision', () => {
    expect(
      ledgerEntry({
        epoch: 1,
        type: 'realized',
        amount: 0.1 + 0.2,
        ref: 'r',
        ts: 0,
      }).amount,
    ).toBe(0.3);
  });
});

describe('currencies (epic #1997)', () => {
  test('USDT keys are unchanged, coin keys carry the currency', () => {
    // Pre-#1997 keys must keep de-duplicating the events they were written
    // for: a USDT key that gained a suffix would book a replayed fill twice
    expect(ledgerKey(1, 'reset', '1')).toBe('1:reset:1');
    expect(ledgerKey(1, 'reset', '1', 'USDT')).toBe('1:reset:1');
    expect(ledgerKey(1, 'reset', '1', 'BTC')).toBe('1:reset:1:BTC');
  });

  test('an entry without a currency parses as USDT', () => {
    expect(
      paperLedgerEntry.parse({
        epoch: 1,
        type: 'fee',
        amount: -1,
        key: '1:fee:x',
        ts: 0,
      }).currency,
    ).toBe('USDT');
  });

  test('opening coin credits: one per coin, apart from the USDT credit', () => {
    const { entry } = startEpoch(null, 0);
    const coins = coinOpeningEntries(1, 0, PAPER_INITIAL_COIN_BALANCES);
    expect(coins.map((e) => [e.currency, e.amount, e.key])).toEqual([
      ['BTC', 10, '1:reset:1:BTC'],
      ['ETH', 100, '1:reset:1:ETH'],
    ]);
    const entries = [entry, ...coins, ...coins];
    expect(epochBalance(entries, 1)).toBe(PAPER_INITIAL_BALANCE);
    expect(epochBalance(entries, 1, 'BTC')).toBe(10);
    expect(epochBalance(entries, 1, 'ETH')).toBe(100);
    expect(epochTotals(entries, 1, 'BTC').reset).toBe(10);
    expect(epochTotals(entries, 1).reset).toBe(PAPER_INITIAL_BALANCE);
  });

  test('a zero or missing coin amount books nothing', () => {
    expect(coinOpeningEntries(2, 0, { BTC: 0 })).toEqual([]);
    expect(coinOpeningEntries(2, 0, {})).toEqual([]);
  });

  test('balances never mix currencies', () => {
    const fee = ledgerEntry({
      epoch: 1,
      type: 'fee',
      amount: -0.001,
      ref: 'f',
      ts: 0,
      currency: 'BTC',
    });
    expect(fee.key).toBe('1:fee:f:BTC');
    expect(epochBalance([fee], 1)).toBe(0);
    expect(epochBalance([fee], 1, 'BTC')).toBe(-0.001);
  });
});
