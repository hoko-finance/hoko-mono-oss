import { describe, expect, test } from 'bun:test';
import { rankSymbols, refusalSpeaksForClass, withPlanNotes } from './service';
import { MarketDataError, type MarketDataSymbol } from './types';

const row = (ticker: string, description = ticker): MarketDataSymbol => ({
  ticker,
  description,
  type: 'stock',
});

describe('rankSymbols (#2283)', () => {
  const rows = [
    row('AAPB', 'Leveraged Apple'),
    row('APLE', 'Apple Hospitality'),
    row('AAPL', 'Apple Inc.'),
    row('MSFT', 'Microsoft'),
  ];

  test('exact ticker, then prefix, then contains, then name', () => {
    expect(rankSymbols(rows, 'aapl').map((r) => r.ticker)).toEqual(['AAPL']);
    expect(rankSymbols(rows, 'aap').map((r) => r.ticker)).toEqual([
      'AAPB',
      'AAPL',
    ]);
    expect(rankSymbols(rows, 'apple').map((r) => r.ticker)).toEqual([
      'AAPB',
      'APLE',
      'AAPL',
    ]);
  });

  test('empty query: leaders in their order first, then the list', () => {
    expect(
      rankSymbols(rows, ' ', ['MSFT', 'AAPL', 'NOPE']).map((r) => r.ticker),
    ).toEqual(['MSFT', 'AAPL', 'AAPB', 'APLE']);
  });

  test('at most 50 rows', () => {
    const many = Array.from({ length: 80 }, (_, i) => row(`T${i}`));
    expect(rankSymbols(many, '')).toHaveLength(50);
  });
});

describe('withPlanNotes (#2311)', () => {
  const run = async (
    known: boolean | undefined,
    call: () => Promise<string>,
    classRefusal = true,
  ) => {
    const notes: boolean[] = [];
    const out = await withPlanNotes(
      async (v) => notes.push(v),
      known,
      classRefusal,
      call,
    ).catch((e: unknown) => e);
    return { out, notes };
  };

  test('a 403 marks the class as not included and still fails the request', async () => {
    const { out, notes } = await run(true, async () => {
      throw new MarketDataError('plan_not_entitled', 'I:SPX');
    });
    expect(out).toBeInstanceOf(MarketDataError);
    expect(notes).toEqual([false]);
  });

  test('a refusal that may be about the timeframe fails the request and records nothing (#2315 review)', async () => {
    // Recorded, it hid the class for good: its source is skipped from then
    // on, so nothing asks again
    for (const known of [true, undefined]) {
      const { out, notes } = await run(
        known,
        async () => {
          throw new MarketDataError('plan_not_entitled', 'HTTP 403');
        },
        false,
      );
      expect((out as MarketDataError).failure).toBe('plan_not_entitled');
      expect(notes).toEqual([]);
    }
    // A success still counts, whatever was asked
    expect((await run(undefined, async () => 'bars', false)).notes).toEqual([
      true,
    ]);
  });

  test('the first success where nothing was known marks it included', async () => {
    expect(await run(undefined, async () => 'bars')).toEqual({
      out: 'bars',
      notes: [true],
    });
    // Already known: nothing to write
    expect((await run(true, async () => 'bars')).notes).toEqual([]);
  });

  test('other failures say nothing about the plan', async () => {
    for (const failure of ['rate_limited', 'vendor_unreachable'] as const) {
      const { notes } = await run(undefined, async () => {
        throw new MarketDataError(failure);
      });
      expect(notes).toEqual([]);
    }
  });
});

describe('refusalSpeaksForClass (#2315 review)', () => {
  test("only the shape the save's probes ask: Massive, daily, newest page", () => {
    expect(refusalSpeaksForClass('massive', { interval: '1D' })).toBe(true);
    // Intraday (free stocks are end-of-day), or an older page (history depth)
    expect(refusalSpeaksForClass('massive', { interval: '5m' })).toBe(false);
    expect(refusalSpeaksForClass('massive', { interval: '1H' })).toBe(false);
    expect(
      refusalSpeaksForClass('massive', { interval: '1D', before: 1_700_000 }),
    ).toBe(false);
  });

  test('Alpaca never: every plan has stocks and ETFs, its 403 is about recency', () => {
    expect(refusalSpeaksForClass('alpaca', { interval: '1D' })).toBe(false);
    expect(refusalSpeaksForClass('alpaca', { interval: '1m' })).toBe(false);
  });
});
