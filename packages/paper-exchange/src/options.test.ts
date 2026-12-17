import { describe, expect, test } from 'bun:test';
import type { InstrumentMeta } from '@hoko/schemas';
import { ledgerEntry } from './ledger';
import {
  applyOptionFill,
  checkOptionBuy,
  checkOptionSell,
  optionOrderReserve,
  optionPayoffPerCoin,
  optionSettleCurrency,
  optionSettlement,
  optionSideAllowed,
  optionUnrealizedPnl,
  PAPER_OPTION_FEE_CAP,
  paperOptionFee,
  toPaperOptionInstrument,
} from './options';

function option(over: Partial<InstrumentMeta> = {}): InstrumentMeta {
  return {
    ref: {
      exchange: 'okx',
      marketType: 'option',
      symbol: 'BTC-25DEC26-50000-C',
    },
    rawSymbol: 'BTC-USD-261225-50000-C',
    base: 'BTC',
    quote: 'USD',
    settle: 'BTC',
    status: 'live',
    tickSize: '0.0001',
    lotSize: '0.01',
    minTradeSize: '0.01',
    contractMultiplier: '0.01',
    option: {
      underlying: 'BTC',
      settle: 'coin',
      strike: '50000',
      expiryTs: Date.UTC(2026, 11, 25, 8),
      type: 'call',
    },
    ...over,
  };
}

describe('toPaperOptionInstrument', () => {
  test('a live coin-margined BTC / ETH option passes through unchanged', () => {
    const btc = option();
    expect(toPaperOptionInstrument(btc)).toBe(btc);
    const eth = option({ settle: 'eth' });
    expect(toPaperOptionInstrument(eth)).toBe(eth);
  });

  test('USD-margined, other coins, non-live and non-options are refused', () => {
    const usd = option({
      settle: 'USDC',
      option: {
        ...(option().option as NonNullable<InstrumentMeta['option']>),
        settle: 'usd',
      },
    });
    expect(toPaperOptionInstrument(usd)).toBeNull();
    expect(toPaperOptionInstrument(option({ settle: 'SOL' }))).toBeNull();
    expect(toPaperOptionInstrument(option({ status: 'suspended' }))).toBeNull();
    const perp = option({
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
    });
    expect(toPaperOptionInstrument(perp)).toBeNull();
    const { option: _o, ...bare } = option();
    expect(toPaperOptionInstrument(bare)).toBeNull();
  });

  test('settle currency is read case-insensitively', () => {
    expect(optionSettleCurrency({ settle: 'btc' })).toBe('BTC');
    expect(optionSettleCurrency({ settle: 'USDC' })).toBeNull();
  });
});

describe('fees', () => {
  test('rate on the underlying amount when the premium is large enough', () => {
    // 2 BTC at 0.05: premium 0.1; taker 0.03% × 2 = 0.0006 < 12.5% × 0.1
    expect(paperOptionFee({ qty: 2, price: 0.05, liquidity: 'taker' })).toBe(
      0.0006,
    );
    expect(paperOptionFee({ qty: 2, price: 0.05, liquidity: 'maker' })).toBe(
      0.0004,
    );
  });

  test('capped at 12.5% of the premium on cheap options', () => {
    // 1 BTC at 0.0005: premium 0.0005; 0.03% × 1 = 0.0003 > 12.5% × 0.0005
    expect(paperOptionFee({ qty: 1, price: 0.0005, liquidity: 'taker' })).toBe(
      0.0005 * PAPER_OPTION_FEE_CAP,
    );
  });

  test('a resting buy reserves premium + taker fee', () => {
    expect(optionOrderReserve(2, 0.05)).toBe(0.1006);
    expect(optionOrderReserve(0, 0.05)).toBe(0);
  });
});

describe('buyer-only checks', () => {
  test('a buy needs premium + fee in the coin balance', () => {
    expect(checkOptionBuy({ available: 0.1006, qty: 2, price: 0.05 })).toEqual({
      ok: true,
      required: 0.1006,
    });
    expect(checkOptionBuy({ available: 0.1005, qty: 2, price: 0.05 })).toEqual({
      ok: false,
      reason: 'insufficient_balance',
    });
  });

  test('a sell only closes: no position, or more than is free, is refused', () => {
    expect(
      checkOptionSell({ qty: 1, positionQty: 0, restingSellQty: 0 }),
    ).toEqual({ ok: false, reason: 'no_position' });
    expect(
      checkOptionSell({ qty: 0.6, positionQty: 1, restingSellQty: 0.5 }),
    ).toEqual({ ok: false, reason: 'sell_exceeds_position' });
    expect(
      checkOptionSell({ qty: 0.5, positionQty: 1, restingSellQty: 0.5 }),
    ).toEqual({ ok: true });
    // 0.1 + 0.2 on a 0.3 position: float noise must not refuse it
    expect(
      checkOptionSell({ qty: 0.2, positionQty: 0.3, restingSellQty: 0.1 }),
    ).toEqual({ ok: true });
    expect(optionSideAllowed('sell', 0)).toBe(false);
    expect(optionSideAllowed('buy', 0)).toBe(true);
  });
});

describe('applyOptionFill', () => {
  test('buys average the entry, sells realize against it', () => {
    const a = applyOptionFill(null, { side: 'buy', qty: 1, price: 0.04 });
    expect(a).toEqual({
      position: { qty: 1, entryPrice: 0.04 },
      premium: -0.04,
      realizedPnl: 0,
    });
    const b = applyOptionFill(a.position, { side: 'buy', qty: 1, price: 0.06 });
    expect(b.position?.qty).toBe(2);
    expect(b.position?.entryPrice).toBeCloseTo(0.05, 12);
    const c = applyOptionFill(b.position, {
      side: 'sell',
      qty: 0.5,
      price: 0.08,
    });
    expect(c.position?.qty).toBe(1.5);
    expect(c.position?.entryPrice).toBe(b.position?.entryPrice as number);
    expect(c.premium).toBe(0.04);
    expect(c.realizedPnl).toBe(0.015);
    const d = applyOptionFill(c.position, {
      side: 'sell',
      qty: 1.5,
      price: 0.01,
    });
    expect(d.position).toBeNull();
    expect(d.realizedPnl).toBe(-0.06);
    expect(optionUnrealizedPnl({ qty: 2, entryPrice: 0.05 }, 0.07)).toBe(0.04);
  });

  test('a sell beyond the position throws instead of opening a short', () => {
    expect(() =>
      applyOptionFill(null, { side: 'sell', qty: 1, price: 0.01 }),
    ).toThrow(RangeError);
    expect(() =>
      applyOptionFill(
        { qty: 1, entryPrice: 0.01 },
        { side: 'sell', qty: 1.01, price: 0.01 },
      ),
    ).toThrow(RangeError);
  });
});

describe('expiry settlement', () => {
  test('call / put payoff per coin is intrinsic ÷ delivery price', () => {
    expect(
      optionPayoffPerCoin({
        type: 'call',
        strike: 40_000,
        deliveryPrice: 50_000,
      }),
    ).toBe(0.2);
    expect(
      optionPayoffPerCoin({
        type: 'put',
        strike: 60_000,
        deliveryPrice: 50_000,
      }),
    ).toBe(0.2);
    // At the money and out of the money: nothing
    for (const [type, strike] of [
      ['call', 50_000],
      ['put', 50_000],
      ['call', 60_000],
      ['put', 40_000],
    ] as const) {
      expect(optionPayoffPerCoin({ type, strike, deliveryPrice: 50_000 })).toBe(
        0,
      );
    }
  });

  test('ITM pays qty × payoff minus the exercise fee', () => {
    // 2 BTC of a 40k call at 50k: gross 0.4; fee 0.015% × 2 = 0.0003
    expect(
      optionSettlement({
        type: 'call',
        strike: 40_000,
        deliveryPrice: 50_000,
        qty: 2,
      }),
    ).toEqual({ itm: true, gross: 0.4, fee: 0.0003, net: 0.3997 });
  });

  test('the exercise fee is capped at 12.5% of a tiny payout', () => {
    // 10 BTC of a 49,999 call at 50,000: gross 10 × 1/50,000 = 0.0002
    const s = optionSettlement({
      type: 'call',
      strike: 49_999,
      deliveryPrice: 50_000,
      qty: 10,
    });
    expect(s.gross).toBe(0.0002);
    expect(s.fee).toBe(0.0002 * PAPER_OPTION_FEE_CAP);
    expect(s.net).toBe(0.000175);
  });

  test('OTM settles at zero with no fee', () => {
    expect(
      optionSettlement({
        type: 'put',
        strike: 40_000,
        deliveryPrice: 50_000,
        qty: 3,
      }),
    ).toEqual({ itm: false, gross: 0, fee: 0, net: 0 });
  });

  test('a missing delivery price throws instead of voiding ITM positions', () => {
    for (const deliveryPrice of [0, Number.NaN, -1]) {
      expect(() =>
        optionSettlement({ type: 'call', strike: 1, deliveryPrice, qty: 1 }),
      ).toThrow(RangeError);
    }
  });
});

describe('ledger types', () => {
  test('premium books either sign; settlement must be a credit', () => {
    const base = { epoch: 1, ref: 'x', ts: 0, currency: 'BTC' as const };
    expect(
      ledgerEntry({ ...base, type: 'premium', amount: -0.04 }).amount,
    ).toBe(-0.04);
    expect(ledgerEntry({ ...base, type: 'premium', amount: 0.04 }).amount).toBe(
      0.04,
    );
    expect(ledgerEntry({ ...base, type: 'settlement', amount: 0 }).amount).toBe(
      0,
    );
    expect(() =>
      ledgerEntry({ ...base, type: 'settlement', amount: -0.1 }),
    ).toThrow(RangeError);
  });
});
