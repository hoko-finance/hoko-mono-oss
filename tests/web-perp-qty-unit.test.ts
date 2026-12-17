/**
 * Locks down the perp order panel's "数量单位" (quantity unit) conversions
 * (apps/web/src/lib/perp-qty-unit.ts + isTradFiBase in coin-names.ts).
 *
 * Why this chain is worth mechanizing: the number in the input ultimately
 * becomes **an order size in base units** sent to the exchange, and a wrong
 * definition at any step here raises no error, it just quietly places an
 * order of the wrong magnitude —
 *  - Treating "notional value" as "cost": a full order of magnitude off at
 *    10x leverage (1000 USDT notional takes only a bit over 100, and the
 *    reverse is a 10x position);
 *  - Converting "张" (contracts) at 1: one OKX BTC contract is 0.01 BTC, 100x
 *    off;
 *  - Falling back to 1 before the price is read: entering 1000 USDT becomes
 *    1000 coins;
 *  - Rounding up when a percentage button backfills: the backfilled number
 *    immediately exceeds available margin, and the button goes disabled on
 *    click.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-pwa-update-snooze). The module under test depends only on
 * @hoko/schemas pure functions, without React or the browser.
 */
import { describe, expect, test } from 'bun:test';
import { isTradFiBase } from '../apps/web/src/lib/coin-names';
import {
  availablePerpQtyUnits,
  availablePerpSizeUnits,
  fromPerpBaseQty,
  isTradFiUnderlying,
  perpCloseQtyForPercent,
  perpQtyInputRe,
  perpQtyUnitDecimals,
  perpQtyUnitValue,
  toPerpBaseQty,
} from '../apps/web/src/lib/perp-qty-unit';

/**
 * OKX BTC-USDT-PERP's scale: 1 contract = 0.01 BTC, size step 0.01 BTC
 */
const okxBtc = {
  exchange: 'okx' as const,
  price: 100_000,
  leverage: 10,
  contractMultiplier: 0.01,
  tradFi: false,
  // The trade settings' stop percent: the loss basis's stop (#1972)
  stopPct: 50,
};
const okxBtcOpts = { lotSize: 0.01, contractMultiplier: 0.01 };

describe('availablePerpQtyUnits', () => {
  test('OKX offers "contracts": contract value is upstream ctVal, and the converted contract count matches what the user sees on OKX', () => {
    expect(availablePerpQtyUnits(okxBtc)).toEqual([
      'base',
      'quote',
      'cont',
      'cost',
      'loss',
    ]);
  });

  test('Bitget does not offer "contracts": its size is already in base, and contract value is our hardcoded 1 (an invented number)', () => {
    expect(
      availablePerpQtyUnits({ ...okxBtc, exchange: 'bitget' }),
    ).not.toContain('cont');
  });

  test('no "contracts" either when contract value is unknown (contract rules not read yet)', () => {
    expect(
      availablePerpQtyUnits({ ...okxBtc, contractMultiplier: 0 }),
    ).not.toContain('cont');
  });

  test('"lots" appear only for TradFi underlyings', () => {
    expect(availablePerpQtyUnits(okxBtc)).not.toContain('lot');
    expect(availablePerpQtyUnits({ ...okxBtc, tradFi: true })).toContain('lot');
  });

  test('the order book unit list is the size group (cost / loss are not order book bases)', () => {
    expect(availablePerpSizeUnits({ ...okxBtc, tradFi: true })).toEqual([
      'base',
      'quote',
      'cont',
      'lot',
    ]);
  });
});

describe('isTradFiUnderlying (trust upstream first, then fall back to the hand-maintained table)', () => {
  test('when upstream gives a category only that counts — stocks/commodities/forex/bonds are all TradFi', () => {
    // The counterexample is the point: OKX has 160 stock perps while the coin
    // name table has only a dozen or so, so stocks missing from the table must
    // be recognized via upstream
    expect(isTradFiUnderlying({ assetClass: 'equity', base: 'AAOI' })).toBe(
      true,
    );
    for (const cls of ['commodity', 'fx', 'bond'] as const) {
      expect(isTradFiUnderlying({ assetClass: cls, base: 'X' })).toBe(true);
    }
    expect(isTradFiUnderlying({ assetClass: 'crypto', base: 'BTC' })).toBe(
      false,
    );
    // If upstream says crypto, it's crypto, even if the coin name happens to
    // match a table entry
    expect(isTradFiUnderlying({ assetClass: 'crypto', base: 'COIN' })).toBe(
      false,
    );
  });

  test('the table is consulted only when upstream gives no category (Bitget / OKX preopen contracts)', () => {
    expect(isTradFiUnderlying({ assetClass: undefined, base: 'NVDA' })).toBe(
      true,
    );
    expect(isTradFiUnderlying({ assetClass: undefined, base: 'xau' })).toBe(
      true,
    );
    expect(isTradFiUnderlying({ assetClass: undefined, base: 'BTC' })).toBe(
      false,
    );
    // Not in the table → treated as crypto (a miss only costs one unit
    // option)
    expect(isTradFiUnderlying({ assetClass: undefined, base: 'SPCX' })).toBe(
      false,
    );
    expect(isTradFiBase('NVDA')).toBe(true);
  });
});

describe('toPerpBaseQty (user input → base order size)', () => {
  test('coin / lots: as is (1 lot = 1 unit of the underlying)', () => {
    expect(toPerpBaseQty(0.5, 'base', okxBtc)).toBe(0.5);
    expect(toPerpBaseQty(3, 'lot', okxBtc)).toBe(3);
  });

  test('quote currency is **notional**, not cost: independent of leverage', () => {
    expect(toPerpBaseQty(1_000, 'quote', okxBtc)).toBeCloseTo(0.01, 10);
    expect(
      toPerpBaseQty(1_000, 'quote', { ...okxBtc, leverage: 1 }),
    ).toBeCloseTo(0.01, 10);
  });

  test('contracts converted by contract value (OKX BTC: 0.01 BTC per contract)', () => {
    expect(toPerpBaseQty(5, 'cont', okxBtc)).toBeCloseTo(0.05, 10);
  });

  test('cost includes fees and depends on leverage — the same money opens more at higher leverage', () => {
    // 100 / (100000/10 + 100000×0.0005) = 100 / 10050
    expect(toPerpBaseQty(100, 'cost', okxBtc)).toBeCloseTo(100 / 10_050, 12);
    expect(
      toPerpBaseQty(100, 'cost', { ...okxBtc, leverage: 20 }),
    ).toBeGreaterThan(toPerpBaseQty(100, 'cost', okxBtc));
  });

  test('for the same 1000 USDT, "notional" and "cost" differ by the leverage factor — the two bases must never mix', () => {
    const byNotional = toPerpBaseQty(1_000, 'quote', okxBtc);
    const byCost = toPerpBaseQty(1_000, 'cost', okxBtc);
    expect(byCost / byNotional).toBeCloseTo(9.95, 2); // ≈ leverage (less fees)
  });

  test('returns 0 when the conversion does not hold, never falls back to 1', () => {
    expect(toPerpBaseQty(1_000, 'quote', { ...okxBtc, price: 0 })).toBe(0);
    expect(toPerpBaseQty(1_000, 'cost', { ...okxBtc, price: 0 })).toBe(0);
    expect(toPerpBaseQty(5, 'cont', { ...okxBtc, contractMultiplier: 0 })).toBe(
      0,
    );
    expect(toPerpBaseQty(Number.NaN, 'base', okxBtc)).toBe(0);
    expect(toPerpBaseQty(-1, 'base', okxBtc)).toBe(0);
  });
});

/**
 * The loss basis (#1972): the typed number is what the stop at the trade
 * settings' stop percent would lose. Stop distance = price × X% ÷ leverage,
 * size = loss ÷ distance. Wrong here = a stop that loses some other amount
 */
describe('toPerpBaseQty — loss basis', () => {
  test('lossPrice, when given, is where the stop is measured from — both ways (#1976)', () => {
    // A marketable sell limit: the form's price is the limit (90,000), the
    // server anchors the stop at the mark (100,000)
    const ctx = {
      price: 90_000,
      leverage: 20,
      contractMultiplier: 0,
      stopPct: 50,
      lossPrice: 100_000,
    };
    expect(toPerpBaseQty(10, 'loss', ctx)).toBeCloseTo(10 / 2_500, 12);
    expect(fromPerpBaseQty(0.004, 'loss', ctx)).toBeCloseTo(10, 9);
    // Only the loss basis reads it: notional still converts at `price`
    expect(toPerpBaseQty(900, 'quote', ctx)).toBeCloseTo(0.01, 12);
    // Unknown anchor → no size, never a fallback to `price`
    expect(toPerpBaseQty(10, 'loss', { ...ctx, lossPrice: 0 })).toBe(0);
  });

  test('size = loss ÷ (price × stop% ÷ leverage): 10 U at 50% and 20x on 51,000 is 10 ÷ 1,275', () => {
    const ctx = {
      price: 51_000,
      leverage: 20,
      contractMultiplier: 0,
      stopPct: 50,
    };
    expect(toPerpBaseQty(10, 'loss', ctx)).toBeCloseTo(10 / 1_275, 12);
  });

  test('higher leverage = nearer stop = bigger size for the same loss; a wider stop % = smaller size', () => {
    const base = toPerpBaseQty(100, 'loss', okxBtc);
    expect(toPerpBaseQty(100, 'loss', { ...okxBtc, leverage: 20 })).toBeCloseTo(
      base * 2,
      12,
    );
    expect(toPerpBaseQty(100, 'loss', { ...okxBtc, stopPct: 25 })).toBeCloseTo(
      base * 2,
      12,
    );
  });

  test('0 when it does not hold (no price / leverage / stop %), never a fallback number', () => {
    expect(toPerpBaseQty(100, 'loss', { ...okxBtc, price: 0 })).toBe(0);
    expect(toPerpBaseQty(100, 'loss', { ...okxBtc, leverage: 0 })).toBe(0);
    const { stopPct: _omit, ...noStop } = okxBtc;
    expect(toPerpBaseQty(100, 'loss', noStop)).toBe(0);
    expect(fromPerpBaseQty(1, 'loss', noStop)).toBe(0);
  });
});

describe('fromPerpBaseQty (backfill on unit switch / percentage buttons)', () => {
  test.each(['base', 'quote', 'cont', 'lot', 'cost', 'loss'] as const)(
    '%s is the inverse of toPerpBaseQty (switching units back and forth never changes the position size)',
    (unit) => {
      const shown = fromPerpBaseQty(0.25, unit, okxBtc);
      expect(toPerpBaseQty(shown, unit, okxBtc)).toBeCloseTo(0.25, 10);
    },
  );

  test('likewise 0 when it does not hold (never spits Infinity into the input)', () => {
    expect(fromPerpBaseQty(1, 'quote', { ...okxBtc, price: 0 })).toBe(0);
    expect(
      fromPerpBaseQty(1, 'cont', { ...okxBtc, contractMultiplier: 0 }),
    ).toBe(0);
  });
});

describe('per-level order book conversion (fromPerpBaseQty at the own price of each level)', () => {
  const book: [number, number][] = [
    [100_000, 0.5],
    [100_100, 0.25],
  ];
  const ctx = (price: number) => ({ price, contractMultiplier: 0.01 });

  test('the USDT basis uses the price **of that level itself**; the cumulative is the sum of the notional of each level', () => {
    const sizes = book.map(([px, sz]) => fromPerpBaseQty(sz, 'quote', ctx(px)));
    expect(sizes).toEqual([50_000, 25_025]);
    // "Cumulative coin amount × a single price" would give 0.75 × 100000 =
    // 75000, off by 25
    expect(sizes[0]! + sizes[1]!).toBe(75_025);
  });

  test('contracts converted by contract value, lots equal to coins', () => {
    expect(fromPerpBaseQty(0.5, 'cont', ctx(100_000))).toBe(50);
    expect(fromPerpBaseQty(0.5, 'lot', ctx(100_000))).toBe(0.5);
    expect(fromPerpBaseQty(0.5, 'base', ctx(100_000))).toBe(0.5);
  });

  test('the cost basis does not hold without leverage (the order book passes no leverage and should not show cost)', () => {
    expect(fromPerpBaseQty(0.5, 'cost', ctx(100_000))).toBe(0);
    expect(toPerpBaseQty(100, 'cost', ctx(100_000))).toBe(0);
  });
});

describe('perpQtyUnitValue / perpQtyUnitDecimals (backfilled numeric string)', () => {
  test('truncate only, never round up: a 100% backfill never exceeds the openable size', () => {
    // 0.019 BTC → contracts: 1.9 contracts, the contract step is 1
    // (0.01 ÷ 0.01) → 1 contract
    expect(perpQtyUnitValue(1.9, 'cont', okxBtcOpts)).toBe('1');
    // Amounts have two decimals; the third is truncated
    expect(perpQtyUnitValue(1234.5678, 'quote', okxBtcOpts)).toBe('1234.56');
  });

  test('decimal places follow the contract step (contract step = lotSize ÷ contract value)', () => {
    expect(perpQtyUnitDecimals('base', okxBtcOpts)).toBe(2);
    expect(perpQtyUnitDecimals('cont', okxBtcOpts)).toBe(0);
    expect(perpQtyUnitDecimals('quote', okxBtcOpts)).toBe(2);
    expect(perpQtyUnitDecimals('cost', okxBtcOpts)).toBe(2);
    expect(perpQtyUnitDecimals('loss', okxBtcOpts)).toBe(2);
    // Step 0.001 (float tails mustn't turn it into 8 places)
    expect(
      perpQtyUnitDecimals('base', { lotSize: 0.001, contractMultiplier: 1 }),
    ).toBe(3);
  });

  test('empty string when truncated to 0: backfilling "0" would grey out the order button with "enter a size"', () => {
    expect(perpQtyUnitValue(0.004, 'quote', okxBtcOpts)).toBe('');
    expect(perpQtyUnitValue(0, 'base', okxBtcOpts)).toBe('');
  });
});

/**
 * The close form's percentage buttons (Issue #465). Check: the backfilled
 * value must pass the field's own input regex, or the number in the field
 * can't be edited — on an integer-step contract 50% once filled 2.5, and the
 * 0-decimal regex doesn't even accept a decimal point, so backspacing to "2."
 * was rejected and the only option was select-all and retype.
 */
describe('perpCloseQtyForPercent (percentage backfill of the close size box)', () => {
  const closeRe = (lotSize: number) =>
    perpQtyInputRe(
      perpQtyUnitDecimals('base', { lotSize, contractMultiplier: 0 }),
    );

  test('integer step: floors to an integer step, and the backfilled value passes the input regex', () => {
    expect(perpCloseQtyForPercent(5, 50, 1)).toBe('2');
    expect(perpCloseQtyForPercent(5, 75, 1)).toBe('3');
    expect(perpCloseQtyForPercent(5, 100, 1)).toBe('5');
    for (const pct of [25, 50, 75, 100]) {
      expect(closeRe(1).test(perpCloseQtyForPercent(5, pct, 1))).toBe(true);
    }
  });

  test('aligns to the step itself, not just decimal places: with lotSize=5, 50% of 12 is 5, not 6', () => {
    expect(perpCloseQtyForPercent(12, 50, 5)).toBe('5');
  });

  test('decimal steps as usual: digits follow the step, values on the grid not trimmed by a step', () => {
    expect(perpCloseQtyForPercent(0.58, 50, 0.01)).toBe('0.29');
    expect(perpCloseQtyForPercent(0.03, 25, 0.001)).toBe('0.007');
    expect(closeRe(0.01).test(perpCloseQtyForPercent(0.58, 50, 0.01))).toBe(
      true,
    );
  });

  /**
   * Issue #484: 100% must cover the position size to reach "close all" (on
   * submit, q >= heldQty sends no size and the server closes the live
   * position). When the position is off-grid (old positions from before a step
   * change, ADL remnants), snapping down fills a number smaller than the
   * position, submitting a partial close that leaves a remnant.
   */
  test('100%: when the position is off the grid, aligns up so the backfill is ≥ position size and passes the input regex', () => {
    expect(perpCloseQtyForPercent(0.123, 100, 0.01)).toBe('0.13');
    expect(
      Number(perpCloseQtyForPercent(0.123, 100, 0.01)),
    ).toBeGreaterThanOrEqual(0.123);
    expect(closeRe(0.01).test(perpCloseQtyForPercent(0.123, 100, 0.01))).toBe(
      true,
    );
    expect(perpCloseQtyForPercent(2.5, 100, 1)).toBe('3');
    expect(closeRe(1).test(perpCloseQtyForPercent(2.5, 100, 1))).toBe(true);
    // An on-grid position isn't overfilled by a step
    expect(perpCloseQtyForPercent(0.58, 100, 0.01)).toBe('0.58');
    // Other levels still snap down: they mean "close at most this much"
    expect(perpCloseQtyForPercent(0.123, 50, 0.01)).toBe('0.06');
  });

  test('gives "0" rather than an empty string when truncated to 0: an empty close box means close all, irreversibly', () => {
    expect(perpCloseQtyForPercent(1, 25, 1)).toBe('0');
    expect(perpCloseQtyForPercent(1, 50, 1)).toBe('0');
  });

  test('8 digits only when the step is missing (≤0), not to be confused with "integer step = 0 digits"', () => {
    expect(perpCloseQtyForPercent(5, 50, 0)).toBe('2.5');
    expect(closeRe(0).test('2.5')).toBe(true);
    expect(closeRe(1).test('2.5')).toBe(false);
  });
});
