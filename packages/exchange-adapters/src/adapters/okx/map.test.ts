import { beforeEach, describe, expect, test } from 'bun:test';
import {
  __resetTickBandWarnings,
  candleIntervalToOkxBar,
  mapFundingRate,
  mapOkxCandle,
  mapOptionInstrument,
  mapOrderBook,
  mapSwapInstrument,
  mapTicker,
  mulDecimal,
  okxDateToUnified,
  okxInstIdToRef,
  okxOptionInstIdToSymbol,
  refToOkxInstId,
  symbolToOkxOptionInstId,
  tickBandsToSteps,
  underlyingToInstFamily,
  unifiedDateToOkx,
} from './map';

describe('okx map: date segment', () => {
  test('okx → unified', () => {
    expect(okxDateToUnified('260327')).toBe('27MAR26');
    expect(okxDateToUnified('261225')).toBe('25DEC26');
    expect(okxDateToUnified('270101')).toBe('01JAN27');
  });

  test('unified → okx', () => {
    expect(unifiedDateToOkx('27MAR26')).toBe('260327');
    expect(unifiedDateToOkx('01JAN27')).toBe('270101');
  });

  test('round trip', () => {
    for (const d of ['260327', '260930', '281231']) {
      expect(unifiedDateToOkx(okxDateToUnified(d))).toBe(d);
    }
  });

  test('invalid input throws', () => {
    expect(() => okxDateToUnified('261327')).toThrow();
    expect(() => unifiedDateToOkx('27XXX26')).toThrow();
  });
});

describe('okx map: instId ↔ unified symbol', () => {
  test('option (coin-margined)', () => {
    expect(okxOptionInstIdToSymbol('BTC-USD-260327-70000-C')).toBe(
      'BTC-27MAR26-70000-C',
    );
    expect(symbolToOkxOptionInstId('BTC-27MAR26-70000-C')).toBe(
      'BTC-USD-260327-70000-C',
    );
    expect(symbolToOkxOptionInstId('ETH-25DEC26-4000-P')).toBe(
      'ETH-USD-261225-4000-P',
    );
  });

  test('option (USDC-margined _UM)', () => {
    expect(okxOptionInstIdToSymbol('BTC-USD_UM-260327-70000-C')).toBe(
      'BTC_USD-27MAR26-70000-C',
    );
    expect(symbolToOkxOptionInstId('BTC_USD-27MAR26-70000-C')).toBe(
      'BTC-USD_UM-260327-70000-C',
    );
    expect(symbolToOkxOptionInstId('ETH_USD-25DEC26-4000-P')).toBe(
      'ETH-USD_UM-261225-4000-P',
    );
  });

  test('same underlying, expiry and strike: unified symbols of the two margin types do not collide', () => {
    expect(okxOptionInstIdToSymbol('BTC-USD-260327-70000-C')).not.toBe(
      okxOptionInstIdToSymbol('BTC-USD_UM-260327-70000-C'),
    );
  });

  test('option round trip: both margin types map back exactly', () => {
    for (const instId of [
      'BTC-USD-260327-70000-C',
      'BTC-USD_UM-260327-70000-C',
      'ETH-USD-261225-4000-P',
      'ETH-USD_UM-261225-4000-P',
    ]) {
      expect(symbolToOkxOptionInstId(okxOptionInstIdToSymbol(instId))).toBe(
        instId,
      );
    }
  });

  test('perp', () => {
    expect(
      refToOkxInstId({
        exchange: 'okx',
        marketType: 'perp',
        symbol: 'BTC-USDT-PERP',
      }),
    ).toBe('BTC-USDT-SWAP');
    expect(okxInstIdToRef('BTC-USDT-SWAP', 'perp').symbol).toBe(
      'BTC-USDT-PERP',
    );
  });

  test('option ref round trip', () => {
    const ref = okxInstIdToRef('ETH-USD-260626-3500-P', 'option');
    expect(ref.symbol).toBe('ETH-26JUN26-3500-P');
    expect(refToOkxInstId(ref)).toBe('ETH-USD-260626-3500-P');
  });
});

describe('okx map: market data responses', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  test('ticker: 24h change computed from open24h', () => {
    const t = mapTicker(
      {
        instId: 'BTC-USDT-SWAP',
        last: '110',
        bidPx: '109.9',
        askPx: '110.1',
        vol24h: '1000',
        volCcy24h: '123.4',
        open24h: '100',
        ts: '1750000000000',
      },
      ref,
      '110.05',
    );
    expect(t.change24hPct).toBe('10.00');
    expect(t.markPrice).toBe('110.05');
    expect(t.volume24h).toBe('123.4');
    // String form of the third parameter (the two WS call sites still pass it
    // this way) = mark price only
    expect(t.indexPrice).toBeUndefined();
    expect(t.openInterest).toBeUndefined();
  });

  test('ticker: high/low/open, index price and open interest stored; missing ones omitted', () => {
    const raw = {
      instId: 'BTC-USDT-SWAP',
      last: '110',
      bidPx: '109.9',
      askPx: '110.1',
      vol24h: '1000',
      volCcy24h: '123.4',
      open24h: '100',
      high24h: '112',
      low24h: '98',
      ts: '1750000000000',
    };
    const t = mapTicker(raw, ref, {
      markPrice: '110.05',
      indexPrice: '110.02',
      openInterest: '27163.17',
    });
    expect(t.open24h).toBe('100');
    expect(t.high24h).toBe('112');
    expect(t.low24h).toBe('98');
    expect(t.indexPrice).toBe('110.02');
    expect(t.openInterest).toBe('27163.17');
    // OKX's ticker gives no turnover: don't fake upstream data with
    // "volume × price"
    expect(t.turnover24h).toBeUndefined();
    // A failed supplementary endpoint (empty extra) must not take existing
    // fields away
    const bare = mapTicker(raw, ref, {});
    expect(bare.indexPrice).toBeUndefined();
    expect(bare.high24h).toBe('112');
  });

  /**
   * `lastTradePrice` (Discussion #294) is the **only** source for engine's
   * `premium_last` trigger source, so "no trade price" must be expressed as
   * absent, never left as a 0 the consumer would take for a price.
   * OKX has two kinds of "none": never-traded contracts return an empty
   * string; the base frame of a `mark-price` channel backfill frame sets
   * `last` to `'0'` (see rest.ts watchTickers). Both must be absent.
   */
  test('ticker: lastTradePrice stored only when there is a real trade price (empty string / 0 always omitted)', () => {
    const raw = (last: string) => ({
      instId: 'BTC-USDT-SWAP',
      last,
      bidPx: '109.9',
      askPx: '110.1',
      vol24h: '1000',
      volCcy24h: '123.4',
      open24h: '100',
      ts: '1750000000000',
    });
    expect(mapTicker(raw('110'), ref, {}).lastTradePrice).toBe('110');
    expect(mapTicker(raw(''), ref, {}).lastTradePrice).toBeUndefined();
    expect(mapTicker(raw('0'), ref, {}).lastTradePrice).toBeUndefined();
    // The `last` cell stays as is (consumers like the market panel are
    // unaffected)
    expect(mapTicker(raw('0'), ref, {}).last).toBe('0');
  });

  test('order book: contracts → base conversion', () => {
    const book = mapOrderBook(
      {
        asks: [['100.5', '20', '0', '1']],
        bids: [['100.4', '10', '0', '1']],
        ts: '1750000000000',
      },
      ref,
      '0.01',
    );
    expect(book.asks[0]).toEqual(['100.5', '0.2']);
    expect(book.bids[0]).toEqual(['100.4', '0.1']);
  });

  test('funding rate: interval derived from the previous and next settlement times', () => {
    const f = mapFundingRate(
      {
        instId: 'BTC-USDT-SWAP',
        fundingRate: '0.0001',
        fundingTime: '1750003200000',
        nextFundingTime: '1750032000000',
      },
      ref,
    );
    expect(f.intervalHours).toBe(8);
    expect(f.nextFundingTs).toBe(1750003200000);
    expect(f.lastSettledRate).toBeUndefined(); // unset if upstream omits it
  });

  test('funding rate: surfaces the last settled rate; empty string (never settled) is not 0 (#220)', () => {
    const base = {
      instId: 'BTC-USDT-SWAP',
      fundingRate: '-0.00002',
      fundingTime: '1750003200000',
      nextFundingTime: '1750032000000',
    };
    expect(
      mapFundingRate({ ...base, settFundingRate: '0.00005' }, ref)
        .lastSettledRate,
    ).toBe('0.00005');
    expect(
      mapFundingRate({ ...base, settFundingRate: '' }, ref).lastSettledRate,
    ).toBeUndefined();
  });

  test('mulDecimal has no scientific notation and trims trailing zeros', () => {
    expect(mulDecimal('3', '0.01')).toBe('0.03');
    expect(mulDecimal('0.0000001', '0.01')).toBe('0.000000001');
    expect(mulDecimal('100', '1')).toBe('100');
  });

  /**
   * #399: contracts × ctVal on contracts with ctVal 10 / 100 / 1000 used to
   * carry a tail on every order (`toFixed(12)` with trailing zeros stripped
   * doesn't trim float tails), synced all the way into orders.quantity.
   */
  test('mulDecimal has no float tail (contracts with a large ctVal)', () => {
    expect(mulDecimal('8.03', '1000')).toBe('8030');
    expect(mulDecimal('16.1', '1000')).toBe('16100');
    expect(mulDecimal('409.97', '10')).toBe('4099.7');
    expect(mulDecimal('4613.03', '10')).toBe('46130.3');
    expect(mulDecimal('0.3', '0.1')).toBe('0.03');
  });
});

describe('okx map: option margin type', () => {
  test('instFamily routed by margin type (USDC-margined uses the _UM suffix, not -USDC)', () => {
    expect(underlyingToInstFamily('BTC')).toBe('BTC-USD');
    expect(underlyingToInstFamily('BTC', 'coin')).toBe('BTC-USD');
    expect(underlyingToInstFamily('BTC', 'usd')).toBe('BTC-USD_UM');
    expect(underlyingToInstFamily('ETH', 'usd')).toBe('ETH-USD_UM');
  });

  test('instruments mapping: ctType decides option.settle', () => {
    const inverse = mapOptionInstrument({
      instId: 'BTC-USD-260728-59000-C',
      ctType: 'inverse',
      settleCcy: 'BTC',
      ctVal: '1',
      ctMult: '0.01',
      stk: '59000',
      optType: 'C',
      expTime: '1785225600000',
      tickSz: '0.0001',
      lotSz: '1',
      minSz: '1',
      state: 'live',
    });
    expect(inverse.option?.settle).toBe('coin');
    expect(inverse.ref.symbol).toBe('BTC-28JUL26-59000-C');
    expect(inverse.contractMultiplier).toBe('0.01');

    const linear = mapOptionInstrument({
      instId: 'BTC-USD_UM-260728-59000-C',
      ctType: 'linear',
      settleCcy: 'USD',
      ctVal: '1',
      ctMult: '0.01',
      stk: '59000',
      optType: 'C',
      expTime: '1785225600000',
      tickSz: '5',
      lotSz: '1',
      minSz: '1',
      state: 'live',
    });
    expect(linear.option?.settle).toBe('usd');
    expect(linear.ref.symbol).toBe('BTC_USD-28JUL26-59000-C');
    expect(linear.settle).toBe('USD');
  });

  /**
   * Price tick bands (`instrument-tick-bands`) must be carried into the
   * unified model: the tickSz of `instruments` is only the family's smallest
   * band, and api aligning order prices with it gets a 51006 back.
   * Fixture taken from a real live response on 2026-09-16.
   */
  test('instruments mapping: carries the price ladder tickSizeSteps', () => {
    const withBands = mapOptionInstrument(
      {
        instId: 'BTC-USD-260728-59000-C',
        ctType: 'inverse',
        settleCcy: 'BTC',
        ctVal: '1',
        ctMult: '0.01',
        stk: '59000',
        optType: 'C',
        expTime: '1785225600000',
        tickSz: '0.0001',
        lotSz: '1',
        minSz: '1',
        state: 'live',
      },
      [
        { minPx: '0', maxPx: '0.005', tickSz: '0.0001' },
        { minPx: '0.005', maxPx: '10000000', tickSz: '0.0005' },
      ],
    );
    // The first band equals the base tick and is just noise: only bands
    // "coarser than the base tick" are mapped
    expect(withBands.tickSizeSteps).toEqual([
      { abovePrice: '0.005', tickSize: '0.0005' },
    ]);
  });
});

describe('tickBandsToSteps (OKX band table → unified model tiers)', () => {
  test('unordered input still output in ascending minPx', () => {
    expect(
      tickBandsToSteps(
        [
          { minPx: '100', maxPx: '10000', tickSz: '1' },
          { minPx: '0', maxPx: '100', tickSz: '0.1' },
        ],
        '0.1',
      ),
    ).toEqual([{ abovePrice: '100', tickSize: '1' }]);
  });

  test('every tier equals the base tick (as on live BTC-USD_UM) → no steps', () => {
    expect(
      tickBandsToSteps(
        [
          { minPx: '0', maxPx: '5', tickSz: '5' },
          { minPx: '5', maxPx: '300000', tickSz: '5' },
        ],
        '5',
      ),
    ).toBeUndefined();
  });

  test('no ladder table → omitted (the base tick does not pose as a tier)', () => {
    expect(tickBandsToSteps(undefined, '0.0001')).toBeUndefined();
    expect(tickBandsToSteps([], '0.0001')).toBeUndefined();
  });
});

/**
 * The **equivalence preconditions** for translating a range table into an
 * abovePrice table: ascending (sorted here) + tickSz monotonically coarser +
 * ranges contiguous. If a precondition breaks, the two representations give
 * different answers, and all four consumers now use the translated table
 * (#180) — so it must make noise. Warn only, never throw: bands are
 * auxiliary info, and one malformed table shouldn't take down the whole
 * family's contract table.
 */
describe('tickBandsToSteps: guarding the equivalence premise', () => {
  // Dedupe is process-wide: if another test file used the same table first,
  // no warning arrives here (red in the full run, green alone)
  beforeEach(() => {
    __resetTickBandWarnings();
  });

  /** Intercepts console.warn; returns the warnings emitted during the call */
  function capture(fn: () => void): string[] {
    const orig = console.warn;
    const out: string[] = [];
    console.warn = (...args: unknown[]) => {
      out.push(args.join(' '));
    };
    try {
      fn();
    } finally {
      console.warn = orig;
    }
    return out;
  }

  test('a real table (ascending, monotonically coarser, contiguous) stays silent', () => {
    const warns = capture(() => {
      tickBandsToSteps(
        [
          { minPx: '0', maxPx: '0.005', tickSz: '0.0001' },
          { minPx: '0.005', maxPx: '10000000', tickSz: '0.0005' },
        ],
        '0.0001',
      );
    });
    expect(warns).toEqual([]);
  });

  test('non-monotonic tickSz → warning', () => {
    const warns = capture(() => {
      tickBandsToSteps(
        [
          { minPx: '0', maxPx: '1', tickSz: '0.01' },
          { minPx: '1', maxPx: '100', tickSz: '0.001' },
        ],
        '0.001',
      );
    });
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain('tickSz 非单调');
  });

  test('non-contiguous ranges (gap/overlap) → warning', () => {
    const warns = capture(() => {
      tickBandsToSteps(
        [
          { minPx: '0', maxPx: '1', tickSz: '0.001' },
          { minPx: '5', maxPx: '100', tickSz: '0.01' },
        ],
        '0.001',
      );
    });
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain('区间不连续');
  });

  test("how an upper bound is written is not a problem ('0.005' and '0.0050' are the same number)", () => {
    const warns = capture(() => {
      tickBandsToSteps(
        [
          { minPx: '0', maxPx: '0.0050', tickSz: '0.0001' },
          { minPx: '0.005', maxPx: '', tickSz: '0.0005' },
        ],
        '0.0001',
      );
    });
    expect(warns).toEqual([]);
  });

  /**
   * mapOptionInstrument is called **per contract** (thousands of contracts in
   * one instFamily share one band table). Without dedupe one malformed table
   * could spew thousands of identical warns and bury the one that matters.
   */
  test('the same malformed table warns only once', () => {
    const bands = [
      { minPx: '0', maxPx: '1', tickSz: '0.01' },
      { minPx: '1', maxPx: '100', tickSz: '0.002' },
    ];
    const warns = capture(() => {
      for (let i = 0; i < 5; i++) tickBandsToSteps([...bands], '0.001');
    });
    expect(warns.length).toBe(1);
  });

  /**
   * The only one of the four preconditions whose violation **actually
   * changes the answer**: the range table says nothing below the lowest
   * band's minPx, while the range-hit reading counts that segment into the
   * lowest band. Without clamping the lower bound, that segment is lost and
   * falls back to the base tick — finer, exactly the side that brings 51006
   * back.
   */
  test('lowest tier not starting at 0: lower bound clamped to 0 (with a warning)', () => {
    let steps: ReturnType<typeof tickBandsToSteps>;
    const warns = capture(() => {
      steps = tickBandsToSteps(
        [
          { minPx: '0.1', maxPx: '1', tickSz: '0.0005' },
          { minPx: '1', maxPx: '100', tickSz: '0.001' },
        ],
        '0.0001',
      );
    });
    expect(steps).toEqual([
      { abovePrice: '0', tickSize: '0.0005' },
      { abovePrice: '1', tickSize: '0.001' },
    ]);
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain('最低档不从 0 起');
  });

  test('real table starting at 0: left as is, no warning', () => {
    const warns = capture(() => {
      expect(
        tickBandsToSteps(
          [
            { minPx: '0', maxPx: '0.005', tickSz: '0.0001' },
            { minPx: '0.005', maxPx: '10000000', tickSz: '0.0005' },
          ],
          '0.0001',
        ),
      ).toEqual([{ abovePrice: '0.005', tickSize: '0.0005' }]);
    });
    expect(warns).toEqual([]);
  });

  /**
   * What's clamped is **the lowest band**, not "the first one left after
   * filtering". When the lowest band equals the base tick it gets filtered
   * out anyway, and the base tick is then correct below the lower bound; the
   * next band must not be dragged down.
   */
  test('lower-bound clamp happens before filtering: when the lowest tier is filtered out the next one is not dragged to 0', () => {
    const warns = capture(() => {
      expect(
        tickBandsToSteps(
          [
            { minPx: '0.1', maxPx: '1', tickSz: '0.0001' },
            { minPx: '1', maxPx: '100', tickSz: '0.0005' },
          ],
          '0.0001',
        ),
      ).toEqual([{ abovePrice: '1', tickSize: '0.0005' }]);
    });
    expect(warns.length).toBe(1);
  });

  test('a malformed table still yields steps: warns only, does not take down the whole instrument table', () => {
    let steps: ReturnType<typeof tickBandsToSteps>;
    const warns = capture(() => {
      steps = tickBandsToSteps(
        [
          { minPx: '0', maxPx: '1', tickSz: '0.05' },
          { minPx: '9', maxPx: '100', tickSz: '0.01' },
        ],
        '0.001',
      );
    });
    // Warning emitted, but the translation completes as usual — without bands
    // everything falls back to the base tick, a worse result
    expect(warns.length).toBe(1);
    expect(steps).toEqual([
      { abovePrice: '0', tickSize: '0.05' },
      { abovePrice: '9', tickSize: '0.01' },
    ]);
  });
});

describe('okx map: underlying asset class (instCategory)', () => {
  /**
   * Fixtures all taken from real responses on 2026-08-28
   * (`GET /api/v5/public/instruments?instType=SWAP`, of 459 rows: 290 crypto
   * / 160 stocks / 8 commodities / 1 empty) — this chain has been burned by
   * "fixtures made up from the docs"; see the Bitget fee sign entry in TODO.
   */
  const swap = (instId: string, instCategory: string) => ({
    instId,
    instCategory,
    ctType: 'linear',
    settleCcy: 'USDT',
    ctVal: '1',
    lever: '25',
    tickSz: '0.01',
    lotSz: '0.01',
    minSz: '0.01',
    state: 'live',
  });

  test('1 crypto / 3 stocks / 4 commodities', () => {
    expect(mapSwapInstrument(swap('BTC-USDT-SWAP', '1')).assetClass).toBe(
      'crypto',
    );
    expect(mapSwapInstrument(swap('NVDA-USDT-SWAP', '3')).assetClass).toBe(
      'equity',
    );
    expect(mapSwapInstrument(swap('XAU-USDT-SWAP', '4')).assetClass).toBe(
      'commodity',
    );
    expect(mapSwapInstrument(swap('EUR-USDT-SWAP', '5')).assetClass).toBe('fx');
    expect(mapSwapInstrument(swap('BOND-USDT-SWAP', '6')).assetClass).toBe(
      'bond',
    );
  });

  test('empty string / missing field / unrecognized value → omitted, no fallback to crypto', () => {
    // The empty string really occurs: JP225-USDT-SWAP (state=preopen) returns
    // exactly that
    expect(
      mapSwapInstrument(swap('JP225-USDT-SWAP', '')).assetClass,
    ).toBeUndefined();
    expect(mapSwapInstrument(swap('X-USDT-SWAP', '99')).assetClass).toBe(
      undefined,
    );
    const { instCategory: _omitted, ...noField } = swap('Y-USDT-SWAP', '1');
    expect(mapSwapInstrument(noField).assetClass).toBeUndefined();
  });
});

describe('okx map: candles', () => {
  const row = [
    '1756180800000',
    '110000',
    '110500',
    '109800',
    '110200',
    '1234', // derivatives: vol=contracts; spot: vol=base
    '12.34', // derivatives: volCcy=base; spot: volCcy=quote
    '1360000',
    '1',
  ];

  test('derivatives use volCcy (base), not vol (contracts)', () => {
    const c = mapOkxCandle(row);
    expect(c).toEqual({
      ts: 1756180800000,
      open: '110000',
      high: '110500',
      low: '109800',
      close: '110200',
      volume: '12.34',
    });
  });

  test('spot uses vol (base); the volCcy column is quote-denominated, the exact opposite of derivatives', () => {
    // Taking volCcy like derivatives would draw a BTC spot bar's volume as
    // turnover (USDT)
    expect(mapOkxCandle(row, 'spot')?.volume).toBe('1234');
    expect(mapOkxCandle(row, 'perp')?.volume).toBe('12.34');
    expect(mapOkxCandle(row, 'option')?.volume).toBe('12.34');
  });

  test('rows with missing columns are dropped, not zero-filled', () => {
    expect(mapOkxCandle(['1756180800000', '110000'])).toBeNull();
  });

  test('interval mapping is case-sensitive (OKX does not accept 1h)', () => {
    expect(candleIntervalToOkxBar('1H')).toBe('1H');
    expect(candleIntervalToOkxBar('15m')).toBe('15m');
  });
});

describe('okx map: instrument state', () => {
  const swap = (state: string) => ({
    instId: 'BTC-USDT-SWAP',
    instCategory: '1',
    ctType: 'linear',
    settleCcy: 'USDT',
    ctVal: '1',
    lever: '25',
    tickSz: '0.01',
    lotSz: '0.01',
    minSz: '0.01',
    state,
  });

  test('live and suspend unchanged', () => {
    expect(mapSwapInstrument(swap('live')).status).toBe('live');
    expect(mapSwapInstrument(swap('suspend')).status).toBe('suspended');
  });

  test('preopen / post_only / rebase / test / settling are suspended, not delisted', () => {
    // The official state has 7 values (see the instruments section of
    // skills/okx-api). These four all mean "contract still exists, temporarily
    // not normally tradable", and used to be lumped into delisted with real
    // delistings — each round's newly listed option and futures contracts
    // were recorded as delisted during preopen
    for (const s of ['preopen', 'post_only', 'rebase', 'test', 'settling']) {
      expect(mapSwapInstrument(swap(s)).status).toBe('suspended');
    }
  });

  test('unrecognized states fail closed to delisted', () => {
    expect(mapSwapInstrument(swap('brand_new_state')).status).toBe('delisted');
    expect(mapSwapInstrument(swap('')).status).toBe('delisted');
  });
});
