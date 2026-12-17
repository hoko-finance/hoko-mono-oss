import { describe, expect, test } from 'bun:test';
import {
  ExchangeUnavailableError,
  InvalidOrderError,
  OrderGoneError,
} from '../../core/errors';
import type { PlaceOrderRequest } from '../../core/requests';
import {
  buildDeribitOrderParams,
  DERIBIT_ACK_UNKNOWN_CODES,
  type DeribitInstMeta,
  type DeribitOrderRaw,
  type DeribitPositionRaw,
  type DeribitSettlementRaw,
  type DeribitTradeRaw,
  deribitCurrencyForSymbol,
  deribitErrorRaw,
  deribitIndexName,
  deribitOptionNameToSymbol,
  deribitTickFor,
  deribitTradeRejectError,
  mapDeribitOrder,
  mapDeribitPosition,
  mapDeribitSettlement,
  mapDeribitTrade,
  mapDeribitTransfer,
  refToDeribitInstrumentName,
  roundToDeribitTick,
  symbolToDeribitOptionName,
  validateDeribitAmount,
} from './map';

const COIN_META: DeribitInstMeta = {
  tickSize: 0.0001,
  tickSizeSteps: [],
  minTradeAmount: 0.1,
};

/** Common shape of USDC options: coarser tick in the high price range */
const USDC_META: DeribitInstMeta = {
  tickSize: 0.1,
  tickSizeSteps: [{ above_price: 100, tick_size: 1 }],
  minTradeAmount: 0.001,
};

describe('deribitCurrencyForSymbol', () => {
  test('coin-margined belongs to the underlying coin, USDC-margined to USDC', () => {
    expect(deribitCurrencyForSymbol('BTC-08AUG25-100000-C')).toBe('BTC');
    expect(deribitCurrencyForSymbol('ETH-26SEP25-4000-P')).toBe('ETH');
    expect(deribitCurrencyForSymbol('BTC_USDC-08AUG25-100000-C')).toBe('USDC');
  });
});

describe('tick alignment', () => {
  test('base tick: rounds to the nearest tick', () => {
    expect(roundToDeribitTick('0.02345', COIN_META)).toBe('0.0235');
    expect(roundToDeribitTick('0.0234', COIN_META)).toBe('0.0234');
  });

  test('tick_size_steps: coarser tick in the high price range', () => {
    expect(deribitTickFor(USDC_META, 50)).toBe(0.1);
    expect(deribitTickFor(USDC_META, 150)).toBe(1);
    expect(roundToDeribitTick('150.4', USDC_META)).toBe('150');
    expect(roundToDeribitTick('50.44', USDC_META)).toBe('50.4');
  });
});

describe('validateDeribitAmount', () => {
  test('valid when on the min_trade_amount grid', () => {
    expect(validateDeribitAmount('0.3', COIN_META)).toBe('0.3');
    expect(validateDeribitAmount('0.1', COIN_META)).toBe('0.1');
  });

  test('off grid → QTY_NOT_REPRESENTABLE', () => {
    expect(() => validateDeribitAmount('0.15', COIN_META)).toThrow(
      InvalidOrderError,
    );
    try {
      validateDeribitAmount('0.15', COIN_META);
    } catch (e) {
      expect((e as InvalidOrderError).reason).toBe('QTY_NOT_REPRESENTABLE');
    }
  });

  test('zero/negative quantity is also rejected', () => {
    expect(() => validateDeribitAmount('0', COIN_META)).toThrow(
      InvalidOrderError,
    );
  });

  /**
   * Regression lock (full measurement 2026-09-09): an audit once proposed
   * "the step should come from qty_tick_size", but **not one** of BTC+ETH's
   * 1782 listed option contracts returns that field. On options the step
   * and the minimum are the same min_trade_amount.
   */
  test('step and minimum both take min_trade_amount (options have no qty_tick_size field)', () => {
    expect(() => validateDeribitAmount('0.15', COIN_META)).toThrow(
      InvalidOrderError,
    );
  });
});

describe('buildDeribitOrderParams', () => {
  const base: PlaceOrderRequest = {
    ref: {
      exchange: 'deribit',
      marketType: 'option',
      symbol: 'BTC-08AUG25-100000-C',
    },
    side: 'buy',
    type: 'limit',
    quantity: '0.2',
    price: '0.0234',
    clientOrderId: 'hkabc123',
  };
  const name = symbolToDeribitOptionName(base.ref.symbol);

  test('limit GTC: amount is the base quantity, label is the business clientOrderId', () => {
    expect(buildDeribitOrderParams(base, name, COIN_META)).toEqual({
      instrument_name: 'BTC-8AUG25-100000-C',
      amount: '0.2',
      type: 'limit',
      label: 'hkabc123',
      price: '0.0234',
      time_in_force: 'good_til_cancelled',
    });
  });

  /**
   * Wiring test for audit R4-11: priceRounding really reaches the price
   * computation
   */
  test('priceRounding=up: a sell price is not below the price the user set', () => {
    const p = buildDeribitOrderParams(
      { ...base, side: 'sell', price: '0.02341', priceRounding: 'up' },
      name,
      COIN_META,
    );
    expect(p.price).toBe('0.0235');
  });

  test('IOC limit (market close path)', () => {
    const p = buildDeribitOrderParams(
      { ...base, timeInForce: 'ioc' },
      name,
      COIN_META,
    );
    expect(p.time_in_force).toBe('immediate_or_cancel');
  });

  test('postOnly: TIF stays GTC, separate post_only param + reject_post_only', () => {
    const p = buildDeribitOrderParams(
      { ...base, timeInForce: 'postOnly' },
      name,
      COIN_META,
    );
    expect(p.time_in_force).toBe('good_til_cancelled');
    expect(p.post_only).toBe('true');
    /**
     * Audit 2026-09-09 M-D1: with only post_only, Deribit **reprices**
     * ("the price will be changed to be just below the spread") rather than
     * rejects — a crossing postOnly order rests at a price we never agreed
     * to, and the `11054 post_only_reject → PRICE_OUT_OF_RANGE` mapping can
     * never be hit.
     */
    expect(p.reject_post_only).toBe('true');
  });

  test('non-postOnly omits reject_post_only (docs: only valid when post_only=true)', () => {
    expect(
      buildDeribitOrderParams(base, name, COIN_META).reject_post_only,
    ).toBeUndefined();
  });

  test('reduceOnly passed through', () => {
    const p = buildDeribitOrderParams(
      { ...base, reduceOnly: true },
      name,
      COIN_META,
    );
    expect(p.reduce_only).toBe('true');
  });

  test('market orders carry no price/time_in_force', () => {
    const p = buildDeribitOrderParams(
      { ...base, type: 'market', price: undefined },
      name,
      COIN_META,
    );
    expect(p.type).toBe('market');
    expect(p.price).toBeUndefined();
    expect(p.time_in_force).toBeUndefined();
  });

  test('limit without price → PRICE_OUT_OF_RANGE', () => {
    expect(() =>
      buildDeribitOrderParams({ ...base, price: '0' }, name, COIN_META),
    ).toThrow(InvalidOrderError);
  });

  test('attached TP/SL (unsupported by capability) throws as a fallback when passed', () => {
    expect(() =>
      buildDeribitOrderParams(
        {
          ...base,
          attached: {
            takeProfit: {
              triggerPrice: '0.03',
              source: 'mark',
              execution: 'limit',
              price: '0.03',
            },
          },
        },
        name,
        COIN_META,
      ),
    ).toThrow(InvalidOrderError);
  });
});

describe('deribitTradeRejectError', () => {
  test('10009 not_enough_funds → INSUFFICIENT_BALANCE', () => {
    const err = deribitTradeRejectError({
      code: '10009',
      message: 'not_enough_funds',
    });
    expect(err).toBeInstanceOf(InvalidOrderError);
    expect((err as InvalidOrderError).reason).toBe('INSUFFICIENT_BALANCE');
  });

  test('codes for orders no longer open → OrderGoneError (10004/10010/11044)', () => {
    for (const code of ['10004', '10010', '11044']) {
      expect(deribitTradeRejectError({ code })).toBeInstanceOf(OrderGoneError);
    }
  });

  test('10039 not_enough_funds_in_currency → INSUFFICIENT_BALANCE', () => {
    const err = deribitTradeRejectError({
      code: '10039',
      message: 'not_enough_funds_in_currency BTC',
    });
    expect((err as InvalidOrderError).reason).toBe('INSUFFICIENT_BALANCE');
  });

  test('instrument-not-tradable family → INSTRUMENT_SUSPENDED', () => {
    for (const code of [
      '10012',
      '10019',
      '10020',
      '10041',
      '11037',
      '11046',
      '13019',
      '13020',
    ]) {
      const err = deribitTradeRejectError({ code });
      expect((err as InvalidOrderError).reason).toBe('INSTRUMENT_SUSPENDED');
    }
  });

  test('quantity/notional family → QTY_NOT_REPRESENTABLE / MIN_SIZE_NOT_MET', () => {
    for (const code of ['10021', '10027']) {
      expect(
        (deribitTradeRejectError({ code }) as InvalidOrderError).reason,
      ).toBe('QTY_NOT_REPRESENTABLE');
    }
    for (const code of ['10002', '10032']) {
      expect(
        (deribitTradeRejectError({ code }) as InvalidOrderError).reason,
      ).toBe('MIN_SIZE_NOT_MET');
    }
  });

  test('ambiguous label lookup (13032) is not a duplicate order: maps to no rejection reason', () => {
    // Placing doesn't validate label uniqueness; 13032 is about by_label
    // hitting multiple orders. Classifying it as DUPLICATE_CLIENT_ORDER_ID
    // would send a query ambiguity into the "first order may be in flight"
    // reconciliation flow
    expect(deribitTradeRejectError({ code: '13032' })).toBeNull();
  });

  test('unrecognized code → null (original error kept)', () => {
    expect(deribitTradeRejectError({ code: '99999' })).toBeNull();
    expect(deribitTradeRejectError({})).toBeNull();
  });
});

describe('deribitTradeRejectError: only the place-order exit closes out unmapped codes', () => {
  test('unmapped code + placement → InvalidOrderError(UNKNOWN), exchange message kept', () => {
    const err = deribitTradeRejectError(
      { code: '10003', message: 'order_overlap' },
      { placement: true },
    );
    expect(err).toBeInstanceOf(InvalidOrderError);
    expect(err).not.toBeInstanceOf(ExchangeUnavailableError);
    expect((err as InvalidOrderError).reason).toBe('UNKNOWN');
    expect(err?.message).toContain('10003');
    expect(err?.message).toContain('order_overlap');
    expect((err as InvalidOrderError).raw).toEqual({
      code: '10003',
      message: 'order_overlap',
    });
  });

  test('the same unmapped code still returns null outside the place-order exit (an unknown error on a position query is not "order rejected")', () => {
    expect(deribitTradeRejectError({ code: '10003' })).toBeNull();
  });

  test('two codes hit on the Test environment: 11030 / -32602 both closed out as definite rejections', () => {
    // 11030 other_reject: the docs' catch-all category for "rare rejections";
    // the real reason is in message
    // -32602: invalid JSON-RPC params (market order with post_only, placing
    // on an expired contract)
    for (const [code, message] of [
      ['11030', 'other_reject invalid_reduce_only_order'],
      ['-32602', 'Invalid params'],
    ]) {
      const err = deribitTradeRejectError(
        { code, message },
        { placement: true },
      );
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect((err as InvalidOrderError).reason).toBe('UNKNOWN');
      expect(err?.message).toContain(message as string);
      // The same code on the query exit: still left to the caller as "outcome
      // unknown"
      expect(deribitTradeRejectError({ code, message })).toBeNull();
    }
  });

  test('envelope-level failure without code → stays null even at the place-order exit (the outcome is genuinely unknown)', () => {
    expect(deribitTradeRejectError({}, { placement: true })).toBeNull();
    expect(
      deribitTradeRejectError({ message: 'http 502' }, { placement: true }),
    ).toBeNull();
  });

  test('"outcome uncertain" codes are not closed out at the place-order exit either (re-placing would double the position)', () => {
    for (const code of DERIBIT_ACK_UNKNOWN_CODES) {
      expect(deribitTradeRejectError({ code }, { placement: true })).toBeNull();
    }
    // Named one by one, so nobody removes the most dangerous ones from the
    // table
    for (const code of ['11094', '13008', '13028', '13888']) {
      expect(DERIBIT_ACK_UNKNOWN_CODES.has(code)).toBe(true);
    }
  });

  test('mapped codes and OrderGone are unaffected by placement', () => {
    expect(
      (
        deribitTradeRejectError(
          { code: '10009', message: 'not_enough_funds' },
          { placement: true },
        ) as InvalidOrderError
      ).reason,
    ).toBe('INSUFFICIENT_BALANCE');
    expect(
      deribitTradeRejectError({ code: '10004' }, { placement: true }),
    ).toBeInstanceOf(OrderGoneError);
  });
});

describe('mapDeribitOrder', () => {
  const raw: DeribitOrderRaw = {
    order_id: 'ETH-123',
    instrument_name: 'BTC-8AUG25-100000-C',
    label: 'hkabc123',
    direction: 'buy',
    price: 0.0234,
    amount: 0.2,
    filled_amount: 0,
    order_state: 'open',
    order_type: 'limit',
    creation_timestamp: 1_700_000_000_000,
    last_update_timestamp: 1_700_000_001_000,
  };

  test('resting order → open, unified symbol date zero-padded', () => {
    expect(mapDeribitOrder(raw)).toEqual({
      ref: {
        exchange: 'deribit',
        marketType: 'option',
        symbol: 'BTC-08AUG25-100000-C',
      },
      orderId: 'ETH-123',
      clientOrderId: 'hkabc123',
      side: 'buy',
      type: 'limit',
      price: '0.0234',
      quantity: '0.2',
      filledQuantity: '0',
      status: 'open',
      reduceOnly: false,
      createdTs: 1_700_000_000_000,
      updatedTs: 1_700_000_001_000,
    });
  });

  test('partial fill: open + filled_amount > 0 → partiallyFilled', () => {
    const o = mapDeribitOrder({
      ...raw,
      filled_amount: 0.1,
      average_price: 0.023,
    });
    expect(o?.status).toBe('partiallyFilled');
    expect(o?.avgFillPrice).toBe('0.023');
  });

  test('market order price echoed as a string → price not mapped', () => {
    const o = mapDeribitOrder({
      ...raw,
      price: 'market_price',
      order_type: 'market',
    });
    expect(o?.price).toBeUndefined();
    expect(o?.type).toBe('market');
  });

  test('cancelled/filled status mapping; untriggered and non-options dropped', () => {
    expect(mapDeribitOrder({ ...raw, order_state: 'cancelled' })?.status).toBe(
      'canceled',
    );
    expect(mapDeribitOrder({ ...raw, order_state: 'filled' })?.status).toBe(
      'filled',
    );
    expect(mapDeribitOrder({ ...raw, order_state: 'untriggered' })).toBeNull();
    expect(
      mapDeribitOrder({ ...raw, instrument_name: 'BTC-PERPETUAL' }),
    ).toBeNull();
  });
});

describe('mapDeribitPosition', () => {
  const raw: DeribitPositionRaw = {
    instrument_name: 'BTC-8AUG25-100000-C',
    kind: 'option',
    direction: 'buy',
    size: 0.3,
    average_price: 0.025,
    mark_price: 0.031,
    floating_profit_loss: 0.0018,
    index_price: 116000,
  };

  test('coin-margined long: PnL converted to USD at the index price, marginMode always cross', () => {
    expect(mapDeribitPosition(raw, 1_700_000_000_000, 1)).toEqual({
      ref: {
        exchange: 'deribit',
        marketType: 'option',
        symbol: 'BTC-08AUG25-100000-C',
      },
      side: 'long',
      quantity: '0.3',
      contracts: '0.3',
      notionalUsd: '34800.00',
      entryPrice: '0.025',
      markPrice: '0.031',
      unrealizedPnl: '0.0018',
      unrealizedPnlUsd: '208.80',
      marginMode: 'cross',
      ts: 1_700_000_000_000,
    });
  });

  test('USDC-margined short: size negative, PnL in USDC ≈ USD raw value', () => {
    const p = mapDeribitPosition(
      {
        ...raw,
        instrument_name: 'BTC_USDC-8AUG25-100000-C',
        direction: 'sell',
        size: -0.5,
        floating_profit_loss: -120.5,
      },
      1,
    );
    expect(p?.side).toBe('short');
    expect(p?.quantity).toBe('0.5');
    expect(p?.unrealizedPnlUsd).toBe('-120.5');
  });

  test('realized PnL: converted to USD on the same basis as unrealized PnL; no breakdown', () => {
    // Measured on Test: 0 right after buying; the fee-inclusive number only
    // appears after closing
    const p = mapDeribitPosition({ ...raw, realized_profit_loss: -0.00004 }, 1);
    expect(p?.realizedPnl).toBe('-0.00004');
    expect(p?.realizedPnlUsd).toBe('-4.64');
    // The position response has no close PnL / fee breakdown, so the panel
    // offers no breakdown entry at all
    expect(p?.realizedPnlParts).toBeUndefined();
    // USD-margined: USDC ≈ USD, taken as is
    expect(
      mapDeribitPosition(
        {
          ...raw,
          instrument_name: 'BTC_USDC-8AUG25-100000-C',
          realized_profit_loss: -12.5,
        },
        1,
      )?.realizedPnlUsd,
    ).toBe('-12.5');
    // 0 means "this position hasn't been closed or charged yet", not "not
    // given" — it must be carried through
    expect(
      mapDeribitPosition({ ...raw, realized_profit_loss: 0 }, 1)?.realizedPnl,
    ).toBe('0');
    // Only absence means "not given": the panel would print 0 as a hard 0
    expect(mapDeribitPosition(raw, 1)?.realizedPnl).toBeUndefined();
  });

  test('contracts = size / contract_size: SOL 10, XRP 1000; base quantity no longer treated as contracts', () => {
    const sol = mapDeribitPosition(
      { ...raw, instrument_name: 'SOL_USDC-30SEP26-102-C', size: 30 },
      1,
      10,
    );
    expect(sol?.quantity).toBe('30');
    expect(sol?.contracts).toBe('3');
    const xrp = mapDeribitPosition(
      { ...raw, instrument_name: 'XRP_USDC-30SEP26-1d3-P', size: -2000 },
      1,
      1000,
    );
    expect(xrp?.ref.symbol).toBe('XRP_USDC-30SEP26-1.3-P');
    expect(xrp?.quantity).toBe('2000');
    expect(xrp?.contracts).toBe('2');
  });

  test('no contracts when contract_size is unavailable (frontend shows base quantity); 1 is not guessed', () => {
    const p = mapDeribitPosition(
      { ...raw, instrument_name: 'SOL_USDC-30SEP26-102-C', size: 30 },
      1,
    );
    expect(p?.quantity).toBe('30');
    expect(p?.contracts).toBeUndefined();
  });

  test('empty positions and non-options dropped', () => {
    expect(mapDeribitPosition({ ...raw, size: 0 }, 1)).toBeNull();
    expect(
      mapDeribitPosition(
        { ...raw, kind: 'future', instrument_name: 'BTC-PERPETUAL' },
        1,
      ),
    ).toBeNull();
  });
});

describe('decimal strikes: Deribit writes `d`, unified symbol writes `.`', () => {
  test('round trip: XRP_USDC-30SEP26-1d3-C ↔ XRP_USDC-30SEP26-1.3-C', () => {
    expect(deribitOptionNameToSymbol('XRP_USDC-30SEP26-1d3-C')).toBe(
      'XRP_USDC-30SEP26-1.3-C',
    );
    expect(symbolToDeribitOptionName('XRP_USDC-30SEP26-1.3-C')).toBe(
      'XRP_USDC-30SEP26-1d3-C',
    );
    // Docs example: 0d625 = 0.625; date zero-padding / unpadding as before
    expect(deribitOptionNameToSymbol('XRP_USDC-8JUN26-0d625-P')).toBe(
      'XRP_USDC-08JUN26-0.625-P',
    );
    expect(symbolToDeribitOptionName('XRP_USDC-08JUN26-0.625-P')).toBe(
      'XRP_USDC-8JUN26-0d625-P',
    );
  });

  test('integer strikes unaffected', () => {
    expect(deribitOptionNameToSymbol('HYPE_USDC-30SEP26-74-C')).toBe(
      'HYPE_USDC-30SEP26-74-C',
    );
    expect(symbolToDeribitOptionName('SOL_USDC-30SEP26-102-P')).toBe(
      'SOL_USDC-30SEP26-102-P',
    );
  });

  test('unified symbols never contain `d` (the api optionSymbol regex would reject the whole row)', () => {
    const sym = deribitOptionNameToSymbol('AVAX_USDC-30SEP26-9d25-C');
    expect(sym).toMatch(
      /^[A-Z0-9]+(_USD[A-Z]*)?-\d{2}[A-Z]{3}\d{2}-\d+(\.\d+)?-[CP]$/,
    );
    expect(Number(sym.split('-')[2])).toBe(9.25);
  });
});

describe('deribitIndexName: only BTC/ETH have _usd indexes', () => {
  test('BTC/ETH → _usd, SOL/XRP/HYPE → _usdc (matches the instrument price_index)', () => {
    expect(deribitIndexName('BTC')).toBe('btc_usd');
    expect(deribitIndexName('eth')).toBe('eth_usd');
    expect(deribitIndexName('SOL')).toBe('sol_usdc');
    expect(deribitIndexName('XRP')).toBe('xrp_usdc');
    expect(deribitIndexName('HYPE')).toBe('hype_usdc');
  });
});

describe('refToDeribitInstrumentName (WS/market-data ref → instrument_name)', () => {
  test('options map with the date segment zero-padding removed', () => {
    expect(
      refToDeribitInstrumentName({
        marketType: 'option',
        symbol: 'BTC-08AUG25-100000-C',
      }),
    ).toBe('BTC-8AUG25-100000-C');
  });

  test('coin-margined perp: BTC-USD-PERP → BTC-PERPETUAL', () => {
    expect(
      refToDeribitInstrumentName({
        marketType: 'perp',
        symbol: 'BTC-USD-PERP',
      }),
    ).toBe('BTC-PERPETUAL');
  });

  test('decimal option strikes converted back to `d`', () => {
    expect(
      refToDeribitInstrumentName({
        marketType: 'option',
        symbol: 'XRP_USDC-30SEP26-1.3-C',
      }),
    ).toBe('XRP_USDC-30SEP26-1d3-C');
  });

  test('linear perp: ETH-USDC-PERP → ETH_USDC-PERPETUAL', () => {
    expect(
      refToDeribitInstrumentName({
        marketType: 'perp',
        symbol: 'ETH-USDC-PERP',
      }),
    ).toBe('ETH_USDC-PERPETUAL');
  });

  test('invalid input throws', () => {
    expect(() =>
      refToDeribitInstrumentName({ marketType: 'perp', symbol: 'BTC-PERP' }),
    ).toThrow();
    expect(() =>
      refToDeribitInstrumentName({ marketType: 'spot', symbol: 'BTC-USDT' }),
    ).toThrow();
  });
});

describe('mapDeribitTransfer (#230: deposits, withdrawals and transfers in the transaction log)', () => {
  // A real deposit row from Deribit Test (read-only probe on 2026-10-06, with
  // fields the mapping doesn't use removed)
  const raw: DeribitSettlementRaw = {
    id: 534048089,
    type: 'deposit',
    timestamp: 1781303397258,
    instrument_name: null,
    currency: 'BTC',
    change: 100,
    cashflow: 100,
  };

  test('real deposit row: amount from change (signed raw value), currency passed through as is', () => {
    expect(mapDeribitTransfer(raw)).toEqual({
      recordId: '534048089',
      amount: '100',
      currency: 'BTC',
      ts: 1781303397258,
    });
  });

  test('withdrawal / transfer out: minus sign kept as is, sign not re-derived from the category name', () => {
    expect(
      mapDeribitTransfer({ ...raw, type: 'withdrawal', change: -0.5 })?.amount,
    ).toBe('-0.5');
    expect(
      mapDeribitTransfer({ ...raw, type: 'transfer', change: -12.3 })?.amount,
    ).toBe('-12.3');
  });

  test.each([
    // Position transfers between accounts on liquidation: the name contains
    // transfer, but it's PnL
    ['LSP transfer'],
    ['ADL transfer'],
    ['stake_reward'],
    ['swap'],
    ['trade'],
    ['settlement'],
  ])('category %s is not a transfer', (type) => {
    expect(mapDeribitTransfer({ ...raw, type })).toBeNull();
  });

  test('change missing or 0 → null', () => {
    expect(mapDeribitTransfer({ ...raw, change: 0 })).toBeNull();
    const { change: _c, ...noChange } = raw;
    expect(mapDeribitTransfer(noChange)).toBeNull();
  });
});

describe('mapDeribitSettlement (expiry/delivery rows of the transaction log → unified settlement records)', () => {
  /**
   * **A real `private/get_transaction_log` row captured on Deribit Test**
   * (the payload printed by `probe-deribit-settlement.ts`, moved over as is
   * with only mapping-irrelevant fields removed); same discipline as
   * mapDeribitTrade below: a hand-made object only proves the code is
   * self-consistent, not that it matches the exchange — and the previous
   * version of this function was exactly "self-consistent but mismatched":
   * it read `type=delivery` + `profit_loss` from
   * `get_settlement_history_by_currency`, and measured, that endpoint gives
   * `type=exercise` for option expiry (unfetchable) and `profit_loss` is a
   * platform-wide aggregate (wrong value too). Criteria in `gotchas.md`.
   *
   * This one is an OTM expiry: `change=0` (no cash change), `price=0`
   * (option settlement price is 0), while `amount=0.2` is the delivered
   * quantity and `side="close sell"` shows it was long.
   */
  const raw: DeribitSettlementRaw = {
    id: 568515502,
    type: 'expiry',
    timestamp: 1788163200181,
    instrument_name: 'BTC-31AUG26-81000-C',
    currency: 'BTC',
    change: 0,
    amount: 0.2,
    contracts: 0.2,
    price: 0,
    mark_price: 0,
    side: 'close sell',
    // Position **after** the trade, always 0 at expiry — quantity can't come
    // from it
    position: 0,
    cashflow: 0,
    index_price: 78182.07,
    settlement_price: 78203.47,
  };

  test('real expiry row: date segment zero-padded, direction restored from side, pnl from change, quote currency from the log', () => {
    expect(mapDeribitSettlement(raw)).toEqual({
      symbol: 'BTC-31AUG26-81000-C',
      side: 'long', // close sell = closed by selling ⇒ was long
      // Taken from amount, not position (position is the post-trade 0)
      quantity: '0.2',
      settlementPrice: '0',
      // In the measured row price is 0 (OTM expiry); the real delivery index
      // is in index_price (#774)
      indexPrice: '78182.07',
      // change=0 is a legal value (OTM expiry has no cash change) and must not
      // be eaten by a truthiness check
      pnl: '0',
      pnlCurrency: 'BTC',
      exchangeRecordId: 'BTC-31AUG26-81000-C:1788163200181',
      ts: 1788163200181,
      raw,
    });
  });

  test('in-the-money expiry (signed change): long/short direction, quantity and PnL each restored independently', () => {
    const rec = mapDeribitSettlement({
      ...raw,
      side: 'close buy',
      amount: 2,
      change: -0.05,
      price: 0.031,
    });
    expect(rec?.side).toBe('short'); // close buy = closed by buying ⇒ was short
    expect(rec?.quantity).toBe('2');
    expect(rec?.pnl).toBe('-0.05');
    expect(rec?.settlementPrice).toBe('0.031');
  });

  test('USDC-margined (BTC_USDC family): quote currency follows the currency of the log', () => {
    const rec = mapDeribitSettlement({
      ...raw,
      instrument_name: 'BTC_USDC-8AUG25-100000-C',
      currency: 'USDC',
    });
    expect(rec?.symbol).toBe('BTC_USDC-08AUG25-100000-C');
    expect(rec?.pnlCurrency).toBe('USDC');
  });

  test('currency missing → falls back to the instrument settlement currency (underlying coin for coin-margined / USDC)', () => {
    expect(
      mapDeribitSettlement({ ...raw, currency: undefined })?.pnlCurrency,
    ).toBe('BTC');
    expect(
      mapDeribitSettlement({
        ...raw,
        instrument_name: 'BTC_USDC-8AUG25-100000-C',
        currency: undefined,
      })?.pnlCurrency,
    ).toBe('USDC');
  });

  test('category filter: only expiry / delivery; other records (trade, daily summary) → null', () => {
    expect(mapDeribitSettlement({ ...raw, type: 'delivery' })).not.toBeNull();
    expect(mapDeribitSettlement({ ...raw, type: 'trade' })).toBeNull();
    expect(mapDeribitSettlement({ ...raw, type: 'settlement' })).toBeNull();
    // The instrument_name of the daily summary row options_settlement_summary
    // is exactly null
    expect(
      mapDeribitSettlement({
        ...raw,
        type: 'options_settlement_summary',
        instrument_name: null,
      }),
    ).toBeNull();
  });

  test('non-options: two-segment futures names and missing instrument_name both → null', () => {
    expect(
      mapDeribitSettlement({ ...raw, instrument_name: 'BTC-30MAR18' }),
    ).toBeNull();
    expect(
      mapDeribitSettlement({ ...raw, instrument_name: undefined }),
    ).toBeNull();
  });

  test('missing-field tolerance: change missing (pnl must not be empty) or bad timestamp → null (row skipped)', () => {
    expect(mapDeribitSettlement({ ...raw, change: undefined })).toBeNull();
    expect(mapDeribitSettlement({ ...raw, change: Number.NaN })).toBeNull();
    expect(mapDeribitSettlement({ ...raw, timestamp: 0 })).toBeNull();
  });

  test('missing price and quantity → each nulled, but PnL still booked (the reason this table exists)', () => {
    const rec = mapDeribitSettlement({
      ...raw,
      price: undefined,
      mark_price: undefined,
      amount: undefined,
      contracts: undefined,
      side: undefined,
      change: 0.0123,
    });
    expect(rec?.settlementPrice).toBeUndefined();
    expect(rec?.side).toBeUndefined();
    expect(rec?.quantity).toBeUndefined();
    expect(rec?.pnl).toBe('0.0123');
  });
});

/**
 * Audit R4-11: directional order price alignment on the Deribit side (same
 * basis as OKX / Bitget).
 * Ticks are banded by price, so directional rounding must land on **the
 * band applicable at that price**.
 */
describe('mapDeribitTrade (fill → unified Fill)', () => {
  /**
   * **Real fills captured from a Deribit Test run** (the payload printed by
   * smoke-deribit-fills.ts, moved over as is with only mapping-irrelevant
   * fields removed). Real payloads rather than hand-made objects: hand-made
   * ones only prove the code is self-consistent, not that it matches the
   * exchange — the same discipline as the tpsl/Bitget groups in this file.
   *
   * Note the date segment of `instrument_name` is **not zero-padded**
   * (`BTC-4SEP26-…`), while the unified symbol pads it to `BTC-04SEP26-…`.
   * This nearly tripped up the smoke script itself: using the contract name
   * as an upstream/downstream pairing key never matches, and looks like
   * "upstream didn't return this fill".
   */
  const raw: DeribitTradeRaw = {
    trade_id: '264312961',
    order_id: '116577713741',
    instrument_name: 'BTC-4SEP26-78000-C',
    label: 'smokebmth6bf02',
    direction: 'buy',
    price: 0.017,
    amount: 0.1,
    fee: 0.00003,
    fee_currency: 'BTC',
    liquidity: 'T',
    timestamp: 1788176834328,
  };

  test('observed row: amount is base quantity without conversion, date segment zero-padded, label is clientOrderId', () => {
    expect(mapDeribitTrade(raw)).toEqual({
      ref: {
        exchange: 'deribit',
        marketType: 'option',
        symbol: 'BTC-04SEP26-78000-C',
      },
      fillId: '264312961',
      orderId: '116577713741',
      clientOrderId: 'smokebmth6bf02',
      side: 'buy',
      price: '0.017',
      quantity: '0.1',
      fee: '0.00003',
      feeCurrency: 'BTC',
      liquidity: 'taker',
      ts: 1788176834328,
    });
  });

  /**
   * The closing leg (sell side) captured in the same round; measured as
   * taker too, with a positive fee as well
   */
  test('observed row: sell leg', () => {
    expect(
      mapDeribitTrade({
        ...raw,
        trade_id: '264312986',
        order_id: '116577721759',
        label: 'smokesmth6bj4q',
        direction: 'sell',
        price: 0.016,
        timestamp: 1788176839306,
      }),
    ).toMatchObject({ side: 'sell', price: '0.016', fee: '0.00003' });
  });

  /**
   * The unified model's basis is **charge positive, kickback negative**, and
   * Deribit already uses that sign — copying OKX's negation would book every
   * fee as a kickback (Bitget really had this incident; see the
   * mapBitgetFill comment).
   */
  /**
   * Index price at the moment of the fill: the basis for converting
   * coin-margined option PnL to USD (#774)
   */
  test('index_price passed through as indexPrice; omitted when missing or non-positive', () => {
    expect(
      mapDeribitTrade({ ...raw, index_price: 111234.56 })?.indexPrice,
    ).toBe('111234.56');
    expect(mapDeribitTrade(raw)).not.toHaveProperty('indexPrice');
    expect(mapDeribitTrade({ ...raw, index_price: 0 })).not.toHaveProperty(
      'indexPrice',
    );
  });

  test('fee passed through without negation: costs positive (observed taker charged 0.00003 BTC)', () => {
    expect(mapDeribitTrade(raw)?.fee).toBe('0.00003');
  });

  test('maker fee kickback (negative upstream) kept negative', () => {
    const r = mapDeribitTrade({ ...raw, fee: -0.0000125, liquidity: 'M' });
    expect(r?.fee).toBe('-0.0000125');
    expect(r?.liquidity).toBe('maker');
  });

  test('liquidity M alone means maker; everything else (including missing) is taker', () => {
    expect(mapDeribitTrade({ ...raw, liquidity: undefined })?.liquidity).toBe(
      'taker',
    );
  });

  test('orders placed elsewhere have no label: clientOrderId omitted entirely, not an empty string', () => {
    const r = mapDeribitTrade({ ...raw, label: undefined });
    expect(r).not.toBeNull();
    expect('clientOrderId' in (r as object)).toBe(false);
  });

  /**
   * The fill itself is certain, and a missing fee only affects the broker
   * fee-share attribution item; dropping the whole row would make the lot
   * ledger lose an open/close out of nowhere — that's the unrecoverable
   * error.
   */
  test('missing fee is recorded as 0 and the row kept; the fill is not dropped', () => {
    const r = mapDeribitTrade({
      ...raw,
      fee: undefined,
      fee_currency: undefined,
    });
    expect(r?.fee).toBe('0');
    // Currency falls back to the contract's settlement currency (same source
    // as deribitCurrencyForSymbol)
    expect(r?.feeCurrency).toBe('BTC');
  });

  test('USDC-margined instruments: settlement currency falls back to USDC, not the underlying coin', () => {
    const r = mapDeribitTrade({
      ...raw,
      instrument_name: 'BTC_USDC-8AUG25-100000-C',
      fee_currency: undefined,
    });
    expect(r?.feeCurrency).toBe('USDC');
  });

  test('non-option instruments (not four segments) return null for the caller to drop', () => {
    expect(
      mapDeribitTrade({ ...raw, instrument_name: 'BTC-PERPETUAL' }),
    ).toBeNull();
  });

  test('missing trade_id / bad timestamp: row skipped, never fabricated', () => {
    expect(mapDeribitTrade({ ...raw, trade_id: '' })).toBeNull();
    expect(mapDeribitTrade({ ...raw, timestamp: Number.NaN })).toBeNull();
  });
});

describe('roundToDeribitTick: user limit price does not cross its bound', () => {
  test('default is still round-to-nearest (existing behavior unchanged)', () => {
    expect(roundToDeribitTick('0.02345', COIN_META)).toBe('0.0235');
  });

  test('buy rounds down: never above the price the user set', () => {
    expect(roundToDeribitTick('0.02345', COIN_META, 'down')).toBe('0.0234');
  });

  test('sell rounds up: never below the price the user set', () => {
    expect(roundToDeribitTick('0.02341', COIN_META, 'up')).toBe('0.0235');
  });

  test('a price already on the grid is not pushed away', () => {
    expect(roundToDeribitTick('0.0234', COIN_META, 'up')).toBe('0.0234');
    expect(roundToDeribitTick('0.0234', COIN_META, 'down')).toBe('0.0234');
  });
});

/**
 * Error reason extraction (2026-09-09).
 *
 * Deribit's `message` often carries no information — `-32602` is always
 * "Invalid params", `-32000` always "Missing params", and what's actually
 * wrong is in `data.reason` and `data.param(s)`.
 * Previously only code/message were taken, and debugging one -32602 in
 * production required temporarily adding a raw fetch to see the real
 * cause; both of these reasons are verbatim captures from the Test
 * environment.
 */
describe('deribitErrorRaw: the real cause is in data, not in message', () => {
  test('data.reason + data.param (singular) → joined into reason, message kept verbatim', () => {
    expect(
      deribitErrorRaw({
        code: -32602,
        message: 'Invalid params',
        data: { reason: 'must conform to tick size', param: 'price' },
      }),
    ).toEqual({
      code: '-32602',
      // Upstream original untouched: normalized mapping goes by code, not by
      // text
      message: 'Invalid params',
      reason: 'must conform to tick size (price)',
    });
  });

  test('data.params (plural) → comma-joined', () => {
    expect(
      deribitErrorRaw({
        code: -32000,
        message: 'Missing params',
        data: {
          reason: 'at least one of required parameters is missing',
          params: ['amount', 'contracts'],
        },
      }).reason,
    ).toBe(
      'at least one of required parameters is missing (amount, contracts)',
    );
  });

  test('no data → no reason field emitted (rather than an empty string)', () => {
    const raw = deribitErrorRaw({ code: 10009, message: 'not_enough_funds' });
    expect(raw).toEqual({ code: '10009', message: 'not_enough_funds' });
    expect('reason' in raw).toBe(false);
  });

  test('param without reason is still surfaced', () => {
    expect(
      deribitErrorRaw({
        code: -32602,
        message: 'Invalid params',
        data: { param: 'amount' },
      }).reason,
    ).toBe('(amount)');
  });
});

describe('deribitTradeRejectError joins reason into the error message', () => {
  test('rejection message carries reason; otherwise the log only says Invalid params', () => {
    const err = deribitTradeRejectError(
      {
        code: '10043',
        message: 'price_wrong_tick',
        reason: 'must conform to tick size (price)',
      },
      { placement: true },
    );
    expect(err).toBeInstanceOf(InvalidOrderError);
    expect(err?.message).toContain('must conform to tick size (price)');
    expect((err as InvalidOrderError).reason).toBe('PRICE_OUT_OF_RANGE');
  });

  test('no dangling separator in the message when there is no reason', () => {
    const err = deribitTradeRejectError(
      { code: '10009', message: 'not_enough_funds' },
      { placement: true },
    );
    expect(err?.message).toBe('deribit order rejected 10009: not_enough_funds');
  });
});
