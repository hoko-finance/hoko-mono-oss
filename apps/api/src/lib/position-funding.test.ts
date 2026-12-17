import { describe, expect, test } from 'bun:test';
import {
  type ExchangeFundingRecord,
  FUNDING_PAIR_TOLERANCE_MS,
  ledgerEligible,
  ledgerFunding,
  overlapIndex,
  type PositionSpan,
  pairExchangeRecords,
} from './position-funding';

const H = 3_600_000;
const T0 = Date.UTC(2026, 9, 19);

const pos = (over: Partial<PositionSpan> = {}): PositionSpan => ({
  id: 'p1',
  accountId: 'acc',
  symbol: 'BTC-USDT-PERP',
  side: 'long',
  marginMode: 'isolated',
  openedAt: T0,
  closedAt: T0 + 24 * H,
  ...over,
});
let seq = 0;
const rec = (
  over: Partial<ExchangeFundingRecord> = {},
): ExchangeFundingRecord => ({
  key: `r${++seq}`,
  accountId: 'acc',
  symbol: 'BTC-USDT-PERP',
  side: 'long',
  marginMode: 'isolated',
  openedAt: T0 + 300,
  funding: '-0.00739033',
  currency: 'USDT',
  ...over,
});
/** Coverage that contains every window used here */
const covered = { from: T0 - H, to: T0 + 48 * H };

describe('pairExchangeRecords', () => {
  test('pairs on account + symbol + side + margin mode + open time', () => {
    const out = pairExchangeRecords([pos()], [rec()]);
    expect(out.get('p1')).toEqual({ source: 'exchange', usd: -0.00739033 });
  });

  test.each<[string, Partial<ExchangeFundingRecord>]>([
    ['other side', { side: 'short' }],
    ['other margin mode', { marginMode: 'cross' }],
    ['other symbol', { symbol: 'ETH-USDT-PERP' }],
    ['other account', { accountId: 'acc2' }],
    ['open time too far', { openedAt: T0 + FUNDING_PAIR_TOLERANCE_MS + 1 }],
  ])('%s → not paired', (_, over) => {
    expect(pairExchangeRecords([pos()], [rec(over)]).has('p1')).toBe(false);
  });

  test('two lifecycles seconds apart each take their nearest record', () => {
    const a = pos({ id: 'a', openedAt: T0, closedAt: T0 + 2_000 });
    const b = pos({ id: 'b', openedAt: T0 + 5_000, closedAt: T0 + H });
    const out = pairExchangeRecords(
      [a, b],
      [
        rec({ openedAt: T0 + 5_100, funding: '-2' }),
        rec({ openedAt: T0 + 50, funding: '-1' }),
      ],
    );
    expect(out.get('a')?.usd).toBe(-1);
    expect(out.get('b')?.usd).toBe(-2);
  });

  test('pairing is page-independent: B alone (a later page) would steal A’s record, so pairing always runs over every closed perp', () => {
    // A closes, B reopens 5s later; only A's record exists (B's not synced)
    const a = pos({ id: 'a', openedAt: T0, closedAt: T0 + 2_000 });
    const b = pos({ id: 'b', openedAt: T0 + 5_000, closedAt: T0 + H });
    const records = [rec({ openedAt: T0 + 100 })];
    // The full set: A takes it, B doesn't
    const full = pairExchangeRecords([a, b], records);
    expect(full.has('a')).toBe(true);
    expect(full.has('b')).toBe(false);
    // What a page-scoped call would have done — the reason it's not allowed
    expect(pairExchangeRecords([b], records).has('b')).toBe(true);
  });

  test('a non-USD record is unknown', () => {
    const out = pairExchangeRecords([pos()], [rec({ currency: 'BTC' })]);
    expect(out.get('p1')).toEqual({ source: 'unknown' });
  });
});

describe('ledgerEligible', () => {
  const run = (t: PositionSpan, all = [t], coverage = covered) =>
    ledgerEligible(t, overlapIndex(all), coverage);

  test('clean window inside coverage → eligible', () => {
    expect(run(pos())).toBe(true);
  });

  test('ledger read only up to before the close (08:30 close, sync last read at 08:05) → not eligible', () => {
    expect(run(pos(), [pos()], { from: T0 - H, to: T0 + 24 * H - 1 })).toBe(
      false,
    );
  });

  test('coverage starting after the open (a gap or a late first sync) → not eligible', () => {
    expect(run(pos(), [pos()], { from: T0 + 1, to: T0 + 48 * H })).toBe(false);
  });

  test('no coverage at all → not eligible', () => {
    expect(ledgerEligible(pos(), overlapIndex([pos()]), undefined)).toBe(false);
  });

  test('genesis (bind-seeded) position: its open time is the seed → not eligible', () => {
    expect(run(pos({ seeded: true }))).toBe(false);
  });

  test('hedge mode: an opposite position overlapping the window → not eligible', () => {
    const short = pos({
      id: 'short',
      side: 'short',
      openedAt: T0 + 2 * H,
      closedAt: T0 + 10 * H,
    });
    expect(run(pos(), [pos(), short])).toBe(false);
  });

  test('same side, other margin mode, still open → not eligible (bills carry no margin mode)', () => {
    const cross = pos({ id: 'x', marginMode: 'cross', closedAt: undefined });
    expect(run(pos(), [pos(), cross])).toBe(false);
  });

  test('one-way reversal: the next position touching at the flip is not an overlap', () => {
    const short = pos({
      id: 'short',
      side: 'short',
      openedAt: T0 + 24 * H,
      closedAt: T0 + 30 * H,
    });
    expect(run(pos(), [pos(), short])).toBe(true);
  });

  test('same instant on another symbol or account is not an overlap', () => {
    const other = pos({ id: 'o', symbol: 'ETH-USDT-PERP' });
    const acc2 = pos({ id: 'a2', accountId: 'acc2' });
    expect(run(pos(), [pos(), other, acc2])).toBe(true);
  });
});

describe('ledgerFunding', () => {
  test('a sum of USD rows', () => {
    expect(ledgerFunding({ usd: -0.25, unusable: 0, zero: 0 })).toEqual({
      source: 'ledger',
      usd: -0.25,
    });
  });

  test('no rows inside a covered window is a real 0', () => {
    expect(ledgerFunding(undefined)).toEqual({ source: 'ledger', usd: 0 });
  });

  test('a row of exactly 0 (pre-#1281 Bitget isolated) → unknown, not 0', () => {
    expect(ledgerFunding({ usd: 0, unusable: 0, zero: 1 })).toEqual({
      source: 'unknown',
    });
  });

  test('a non-USD row in the window → unknown', () => {
    expect(ledgerFunding({ usd: -0.1, unusable: 1, zero: 0 })).toEqual({
      source: 'unknown',
    });
  });
});
