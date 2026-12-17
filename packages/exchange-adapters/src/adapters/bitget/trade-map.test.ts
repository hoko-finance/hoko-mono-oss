import { describe, expect, test } from 'bun:test';
import {
  AuthError,
  ExchangeUnavailableError,
  InvalidOrderError,
  OrderGoneError,
  PermissionError,
} from '../../core/errors';
import {
  type BitgetFinancialRecordRaw,
  BitgetPrivateTradingClient,
  bitgetFundingAmount,
  bitgetIsReduceOnly,
  bitgetOrderKind,
  bitgetReduceOnlyKnown,
  bitgetTpslScope,
  bitgetTriggerBy,
  bitgetTriggerLeg,
  bitgetUsdRates,
  bitgetUtaAvailable,
  buildBitgetPresetTpsl,
  groupBitgetTpslOrders,
  isBitgetFundingType,
  mapBitgetFill,
  mapBitgetFundingBill,
  mapBitgetOrder,
  mapBitgetPosition,
  mapBitgetStrategyOrder,
  mapBitgetTransferRecord,
  pickBitgetLeverage,
  pickBitgetLeverageSides,
  readBitgetPresetTpslEcho,
  refineBitgetTradeError,
  roundBitgetTriggerToStep,
  roundToBitgetStep,
  validateBitgetQty,
} from './rest-private';

/**
 * BTCUSDT's real instrument rules (the values read back from instruments on
 * 2026-09-09)
 */
const META = {
  tickSz: '0.1',
  lotSz: '0.0001',
  minSz: '0.001',
  maxSz: '0',
  maxMarketSz: '0',
  minAmount: '0',
};
const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as InvalidOrderError).reason;
  }
  throw new Error('should have thrown');
};

describe('validateBitgetQty', () => {
  test('on grid and above min size → passes and normalized to the step', () => {
    expect(validateBitgetQty('0.0100', META)).toBe('0.01');
  });
  test('off grid → QTY_NOT_REPRESENTABLE', () => {
    expect(() => validateBitgetQty('0.00015', META)).toThrow(InvalidOrderError);
  });
  test('below min size → MIN_SIZE_NOT_MET', () => {
    expect(reasonOf(() => validateBitgetQty('0.0002', META))).toBe(
      'MIN_SIZE_NOT_MET',
    );
  });

  /**
   * Minimum order amount (in quote) and minimum order size (in base) are
   * **two independent gates**. Probe test 2026-09-09: BTCUSDT has
   * minOrderQty=0.0001 and minOrderAmount=5; at a price of 39449, 0.0001 is
   * only 3.94 USDT, and the exchange returns `45110 less than the minimum
   * amount 5 USDT` (`25613` for strategy orders). This used to validate size
   * only, so such orders always had to hit the exchange to learn they'd be
   * rejected.
   */
  describe('minimum order amount (minOrderAmount)', () => {
    const M = { ...META, minSz: '0.0001', minAmount: '5' };
    test('quantity enough but notional too small → MIN_SIZE_NOT_MET', () => {
      expect(
        reasonOf(() =>
          validateBitgetQty('0.0001', M, {
            price: '39449',
            orderType: 'limit',
          }),
        ),
      ).toBe('MIN_SIZE_NOT_MET');
    });
    test('notional enough → passes', () => {
      expect(
        validateBitgetQty('0.0002', M, { price: '39449', orderType: 'limit' }),
      ).toBe('0.0002');
    });
    test('no price available (market order) → skips only this check, no false block', () => {
      expect(validateBitgetQty('0.0001', M, { orderType: 'market' })).toBe(
        '0.0001',
      );
    });
  });

  describe('per-order cap (maxOrderQty / maxMarketOrderQty)', () => {
    const M = { ...META, minSz: '0.0001', maxSz: '10', maxMarketSz: '2' };
    test('limit order above maxOrderQty → MAX_SIZE_EXCEEDED', () => {
      expect(
        reasonOf(() => validateBitgetQty('11', M, { orderType: 'limit' })),
      ).toBe('MAX_SIZE_EXCEEDED');
    });
    test('market orders use a separate (smaller) cap', () => {
      expect(validateBitgetQty('3', M, { orderType: 'limit' })).toBe('3');
      expect(
        reasonOf(() => validateBitgetQty('3', M, { orderType: 'market' })),
      ).toBe('MAX_SIZE_EXCEEDED');
    });
    test('cap of 0 = unlimited', () => {
      expect(
        validateBitgetQty('9999', { ...M, maxSz: '0' }, { orderType: 'limit' }),
      ).toBe('9999');
    });
    test('no opts (the protection-leg amend path) → no cap check', () => {
      expect(validateBitgetQty('11', M)).toBe('11');
    });
  });
});

describe('buildBitgetPresetTpsl', () => {
  test('mark→mark, last→market; limit execution carries LimitPrice, market does not', () => {
    const out = buildBitgetPresetTpsl(
      {
        takeProfit: {
          triggerPrice: '120000.04',
          source: 'mark',
          execution: 'market',
        },
        stopLoss: {
          triggerPrice: '90000',
          source: 'last',
          execution: 'limit',
          price: '89950',
        },
      },
      '0.1',
      { side: 'buy' },
    );
    // Long TP ceils up, SL floors down: round-to-nearest would push the
    // trigger price toward the anchor or even past it
    expect(out.takeProfit).toBe('120000.1');
    expect(out.tpTriggerBy).toBe('mark');
    expect(out.tpOrderType).toBe('market');
    expect(out.tpLimitPrice).toBeUndefined();
    expect(out.stopLoss).toBe('90000');
    // Bitget semantics: market = last price
    expect(out.slTriggerBy).toBe('market');
    expect(out.slOrderType).toBe('limit');
    expect(out.slLimitPrice).toBe('89950');
  });

  /**
   * Attached tp/sl use tpTriggerBy/slTriggerBy. The docs give only
   * market/mark, so this once rejected index fail-closed — disproved by demo
   * trading testing on 2026-09-10
   * (`api/scripts/probe-bitget-tpsl-trigger-source.ts`: index is accepted and
   * read back as is, illegal values return 40020). This pins "no longer
   * rejected": rerun that probe before changing it back to throwing.
   */
  test('index trigger source sent as is (docs list two sources; live accepts all three)', () => {
    const out = buildBitgetPresetTpsl(
      {
        stopLoss: {
          triggerPrice: '90000',
          source: 'index',
          execution: 'market',
        },
      },
      '0.1',
      { side: 'buy' },
    );
    expect(out.slTriggerBy).toBe('index');
    expect(out.stopLoss).toBe('90000');
  });
});

describe('mapBitgetPosition / mapBitgetOrder', () => {
  test('position: field mapping + crossed→cross + USDT PnL treated as USD', () => {
    const p = mapBitgetPosition({
      symbol: 'BTCUSDT',
      posSide: 'long',
      total: '0.5',
      avgPrice: '100000',
      markPrice: '101000',
      unrealisedPnl: '500',
      leverage: '10',
      marginMode: 'crossed',
      liquidationPrice: '91000',
      positionBalance: '5000',
      updatedTime: '1755700000000',
    });
    expect(p?.ref.symbol).toBe('BTC-USDT-PERP');
    expect(p?.side).toBe('long');
    expect(p?.quantity).toBe('0.5');
    expect(p?.marginMode).toBe('cross');
    expect(p?.unrealizedPnlUsd).toBe('500');
    expect(p?.marginUsed).toBe('5000');
    expect(p?.notionalUsd).toBe('50500.00');
  });

  test('position: breakEvenPrice passed through as breakeven price; empty string → omitted', () => {
    const raw = {
      symbol: 'BTCUSDT',
      posSide: 'long' as const,
      total: '0.5',
      avgPrice: '100000',
    };
    expect(
      mapBitgetPosition({ ...raw, breakEvenPrice: '100120.4' })?.breakEvenPrice,
    ).toBe('100120.4');
    expect(
      mapBitgetPosition({ ...raw, breakEvenPrice: '' })?.breakEvenPrice,
    ).toBeUndefined();
  });

  test('empty position rows are dropped', () => {
    expect(
      mapBitgetPosition({ symbol: 'BTCUSDT', posSide: 'long', total: '0' }),
    ).toBeNull();
  });

  /**
   * Basis verified against real demo trading payloads: for a position with
   * curRealisedPnl=0 / totalFunding=0 / openFeeTotal=-3.2852358, the app's
   * positions page shows realized PnL of exactly -3.2853. Passing through only
   * curRealisedPnl would show 0.00 — that's "closing PnL", not that column's
   * basis.
   */
  test('position: realized PnL = close profit + funding fees + trading fees (both open and close)', () => {
    const raw = {
      symbol: 'BTCUSDT',
      posSide: 'long' as const,
      total: '0.5',
      avgPrice: '100000',
      markPrice: '101000',
      unrealisedPnl: '500',
      positionBalance: '5000',
    };
    const fresh = mapBitgetPosition({
      ...raw,
      curRealisedPnl: '0',
      totalFunding: '',
      openFeeTotal: '-3.2852358',
      closeFeeTotal: '0',
    });
    expect(fresh?.realizedPnl).toBe('-3.2852358');
    // USDT-margined: realized PnL in USDT ≈ USD
    expect(fresh?.realizedPnlUsd).toBe('-3.2852358');
    expect(fresh?.realizedPnlParts).toEqual({
      closingPnl: '0',
      funding: '0',
      fee: '-3.2852358',
    });

    const closed = mapBitgetPosition({
      ...raw,
      curRealisedPnl: '120.5',
      totalFunding: '-0.25',
      openFeeTotal: '-3',
      closeFeeTotal: '-3.1',
    });
    expect(closed?.realizedPnl).toBe('114.15');
    expect(closed?.realizedPnlParts?.fee).toBe('-6.1');

    // Only all four empty counts as "not read": `Number('')` is 0, and passing
    // 0 through would show not-read as 0.00
    expect(mapBitgetPosition(raw)?.realizedPnl).toBe(undefined);
    expect(mapBitgetPosition(raw)?.realizedPnlParts).toBe(undefined);
  });

  /**
   * ROE must be upstream's profitRate as is, **not** PnL divided by notional:
   * in the official docs example, profitRate 0.2391929 = unrealisedPnl
   * 1124573.04 / positionBalance 4701531.85, i.e. divided by margin — the same
   * meaning as OKX's uplRatio, and the number on the app's positions page.
   * Dividing by notional loses a leverage factor (for the 10x position below:
   * correct is +10%, the wrong basis only +1%).
   */
  test('position: ROE taken from profitRate (over margin, not over notional)', () => {
    const raw = {
      symbol: 'BTCUSDT',
      posSide: 'long' as const,
      total: '0.5',
      avgPrice: '100000',
      markPrice: '101000',
      unrealisedPnl: '500',
      leverage: '10',
      positionBalance: '5000',
      profitRate: '0.1',
    };
    expect(mapBitgetPosition(raw)?.unrealizedPnlRatio).toBe('0.1');
    // Missing / empty / non-numeric: not given, rather than falling back to a
    // self-computed number
    for (const profitRate of [undefined, null, '', '  ', 'null']) {
      expect(
        mapBitgetPosition({ ...raw, profitRate })?.unrealizedPnlRatio,
      ).toBeUndefined();
    }
  });

  // After Broker attribution moved to the X-CHANNEL-API-CODE request header,
  // clientOid no longer carries a prefix and readback no longer strips one —
  // normal business ids starting with that string used to get mangled
  test('order: clientOid read back as is + status mapping + reduceOnly YES', () => {
    const o = mapBitgetOrder({
      orderId: '1',
      clientOid: 'BRKabc123',
      symbol: 'ETHUSDT',
      category: 'USDT-FUTURES',
      price: '3000',
      qty: '1',
      cumExecQty: '0.4',
      avgPrice: '2999.5',
      orderType: 'limit',
      side: 'sell',
      orderStatus: 'partially_filled',
      reduceOnly: 'YES',
      createdTime: '1755700000000',
      updatedTime: '1755700001000',
    });
    expect(o?.clientOrderId).toBe('BRKabc123');
    expect(o?.status).toBe('partiallyFilled');
    expect(o?.reduceOnly).toBe(true);
    expect(o?.avgFillPrice).toBe('2999.5');
  });
});

describe('mapBitgetStrategyOrder', () => {
  test('trigger row → unified conditional order; triggerBy market→last', () => {
    const c = mapBitgetStrategyOrder({
      orderId: 's1',
      clientOid: 'xyz',
      symbol: 'BTCUSDT',
      category: 'USDT-FUTURES',
      qty: '0.01',
      side: 'buy',
      status: 'pending',
      triggerBy: 'market',
      triggerPrice: '120000',
      triggerOrderType: 'limit',
      triggerOrderPrice: '119900',
      createdTime: '1755700000000',
    });
    expect(c?.conditionalOrderId).toBe('s1');
    expect(c?.status).toBe('active');
    expect(c?.request.trigger.source).toBe('last');
    expect(c?.request.execution).toEqual({ type: 'limit', price: '119900' });
  });

  /**
   * category casing: the official docs write lowercase `usdt-futures` on these
   * strategy-order endpoints (request enums of the two lists + history's
   * response table), uppercase everywhere else. Once a check is
   * case-sensitive, lowercase arriving means **silent emptying** — the plan
   * order / protection leg lists go entirely empty, the panel shows "this
   * position has no stop-loss", and placing another stacks two.
   */
  test('lowercase category (as written in the official strategy docs) still accepted, and ref is not malformed', () => {
    const c = mapBitgetStrategyOrder({
      orderId: 's3',
      symbol: 'BTCUSDT',
      category: 'usdt-futures',
      qty: '0.01',
      side: 'buy',
      status: 'pending',
      triggerBy: 'market',
      triggerPrice: '120000',
      triggerOrderType: 'market',
      createdTime: '1755700000000',
    });
    expect(c).not.toBeNull();
    expect(c?.ref.symbol).toBe('BTC-USDT-PERP');
  });

  test('lowercase coin-margined still rejected (after case normalization it still takes the COIN-FUTURES branch)', () => {
    expect(
      mapBitgetStrategyOrder({
        orderId: 's4',
        symbol: 'BTCUSD',
        category: 'coin-futures',
        status: 'pending',
        triggerPrice: '120000',
      }),
    ).toBeNull();
  });

  test('rows without a trigger price (tpsl type mixed in) are dropped', () => {
    expect(
      mapBitgetStrategyOrder({
        orderId: 's2',
        symbol: 'BTCUSDT',
        status: 'pending',
      }),
    ).toBeNull();
  });
});

describe('refineBitgetTradeError: insufficient permission ≠ invalid key', () => {
  /**
   * 40014 shares isBitgetAuthCode's code range with "key invalid"; both
   * become AuthError, which externally reads "API Key 已失效，请重新绑定" (API
   * key invalid, please rebind) — yet when permissions are insufficient,
   * rebinding a key with the same permissions is useless. Misclassifying it
   * sends the user going round in circles on the binding page.
   */
  test('40014 → PermissionError', () => {
    const e = refineBitgetTradeError(
      new AuthError('bitget', 'bitget auth failed: Incorrect permission', {
        code: '40014',
        message: 'Incorrect permission',
      }),
    );
    expect(e).toBeInstanceOf(PermissionError);
  });

  test('wording fallback: code not recognized but the message says permission', () => {
    const e = refineBitgetTradeError(
      new AuthError('bitget', 'bitget auth failed', {
        code: '40099',
        message: 'API key does not have trading permission',
      }),
    );
    expect(e).toBeInstanceOf(PermissionError);
  });

  /**
   * A genuinely invalid key must not be casually reclassified as a
   * permission problem: the remedies differ (rebind vs change permissions)
   */
  test('signature errors are still AuthError', () => {
    const e = refineBitgetTradeError(
      new AuthError('bitget', 'bitget auth failed: sign error', {
        code: '40009',
        message: 'sign signature error',
      }),
    );
    expect(e).toBeInstanceOf(AuthError);
    expect(e).not.toBeInstanceOf(PermissionError);
  });
});

describe('refineBitgetTradeError', () => {
  test('classifies rejection reasons by message keywords', () => {
    const e = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error 43012', {
        code: '43012',
        message: 'Insufficient balance',
      }),
    );
    expect(e).toBeInstanceOf(InvalidOrderError);
    expect((e as InvalidOrderError).reason).toBe('INSUFFICIENT_BALANCE');
  });

  test('goneAware: order does not exist → OrderGoneError', () => {
    const e = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '40109',
        message: 'The order does not exist',
      }),
      { goneAware: true },
    );
    expect(e).toBeInstanceOf(OrderGoneError);
  });

  /**
   * 25575 is the plan-order-cancel-specific "strategy id not found". Its
   * wording (could not be found) has nothing in common with the regular-order
   * one (does not exist), so it was missed entirely — cancelling an already
   * triggered/cancelled plan order was treated as an upstream fault, returning
   * 502 "交易所暂时不可达" (exchange temporarily unreachable), while the
   * correct semantics is order_gone. The payload found in demo trading smoke
   * tests is pinned here verbatim.
   */
  test('goneAware: 25575 strategy id not found when canceling a plan order → OrderGoneError', () => {
    const e = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error 25575', {
        code: '25575',
        message:
          'Failed to stop the strategy because the corresponding strategy ID could not be found',
      }),
      { goneAware: true },
    );
    expect(e).toBeInstanceOf(OrderGoneError);
  });

  /**
   * The wording branch must require the subject to be the order/strategy
   * itself. A bare not found match is fail-open: upper layers would mark an
   * order that is actually still resting as canceled locally, dropping it
   * from the reconciliation set for good.
   */
  test('goneAware: a not found whose subject is not the order is not judged gone', () => {
    const e = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error', {
        code: '40034',
        message: 'Parameter symbol not found',
      }),
      { goneAware: true },
    );
    expect(e).not.toBeInstanceOf(OrderGoneError);
  });

  test('without goneAware, 25575 is not judged gone (the place-order path must not have this meaning)', () => {
    const e = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error 25575', {
        code: '25575',
        message: 'strategy ID could not be found',
      }),
    );
    expect(e).not.toBeInstanceOf(OrderGoneError);
  });

  test('25571 amend with no change → AMEND_NO_CHANGE (does not fall into price rules)', () => {
    const e = refineBitgetTradeError(
      new ExchangeUnavailableError('bitget', 'bitget api error 25571', {
        code: '25571',
        message:
          'The modification price and qty is the same as the original value. Please adjust and try again.',
      }),
      { goneAware: true },
    );
    expect(e).toBeInstanceOf(InvalidOrderError);
    expect((e as InvalidOrderError).reason).toBe('AMEND_NO_CHANGE');
  });

  test('keeps the original error when nothing matches (not swallowed)', () => {
    const orig = new ExchangeUnavailableError('bitget', 'weird', {
      code: '99999',
      message: 'something else',
    });
    expect(refineBitgetTradeError(orig)).toBe(orig);
  });
});

describe('bitgetUtaAvailable (available margin ≠ total equity)', () => {
  test('prefers account-level effEquity - imr (margin already in use is not available)', () => {
    expect(
      bitgetUtaAvailable(
        {
          usdtEquity: '10000',
          effEquity: '9800',
          imr: '2000',
          assets: [
            { coin: 'USDT', equity: '10000', available: '3000' },
            { coin: 'BTC', equity: '0', available: '0' },
          ],
        },
        10000,
      ),
    ).toBe(7800);
  });

  test('multi-currency collateral: a USDT balance of 0 does not make available margin 0', () => {
    expect(
      bitgetUtaAvailable(
        {
          usdtEquity: '0',
          effEquity: '50000',
          imr: '10000',
          assets: [
            { coin: 'USDT', equity: '0', available: '0' },
            { coin: 'BTC', equity: '50000', available: '0.5' },
          ],
        },
        0,
      ),
    ).toBe(40000);
  });

  test('without imr, falls back to assets[USDT].available (more conservative than bare effEquity)', () => {
    expect(
      bitgetUtaAvailable(
        {
          usdtEquity: '10000',
          effEquity: '9800',
          assets: [{ coin: 'USDT', equity: '10000', available: '3000' }],
        },
        10000,
      ),
    ).toBe(3000);
  });

  test('only effEquity: at least the haircut has been applied', () => {
    expect(
      bitgetUtaAvailable({ usdtEquity: '10000', effEquity: '9800' }, 10000),
    ).toBe(9800);
  });

  test('all fields missing (renamed endpoint / old version): falls back to total equity instead of 0 locking the panel', () => {
    expect(bitgetUtaAvailable({ usdtEquity: '10000' }, 10000)).toBe(10000);
    expect(bitgetUtaAvailable(null, 10000)).toBe(10000);
  });

  test('debt makes available negative: clamped to 0, max open size not computed backwards', () => {
    expect(
      bitgetUtaAvailable(
        { usdtEquity: '100', assets: [{ coin: 'usdt', available: '-5' }] },
        100,
      ),
    ).toBe(0);
  });
});

describe('roundBitgetTriggerToStep', () => {
  test('directional rounding up/down, unaffected by floating-point noise', () => {
    expect(roundBitgetTriggerToStep('120000.04', '0.1', true)).toBe('120000.1');
    expect(roundBitgetTriggerToStep('120000.04', '0.1', false)).toBe('120000');
    // Already on the grid: must not be pushed an extra step (the
    // 1200003 * 0.1 float glitch)
    expect(roundBitgetTriggerToStep('120000.3', '0.1', true)).toBe('120000.3');
    expect(roundBitgetTriggerToStep('120000.3', '0.1', false)).toBe('120000.3');
  });

  test('integer steps keep trailing zeros ("120000" must not be cut to "120")', () => {
    expect(roundBitgetTriggerToStep('120000.4', '1', true)).toBe('120001');
    expect(roundToBitgetStep('120000.4', '1')).toBe('120000');
  });

  test('round-to-nearest also formats to the step decimals, no 12-digit float tail', () => {
    expect(roundToBitgetStep('120000.14', '0.1')).toBe('120000.1');
  });
});

describe('bitgetIsReduceOnly (reduceOnly is always NO in hedge mode)', () => {
  /**
   * Fixtures all come from demo trading testing on 2026-09-09 (hedge_mode;
   * payloads copied verbatim from probe-bitget-doc-gaps.ts
   * --only=tradeside). This used to use a hand-made `tradeSide: 'close'` —
   * the exchange actually returns `close_long`, so tests were all green while
   * every close order of hedge-mode users showed as an open order in the
   * order list.
   */
  test('net mode: reduceOnly=yes', () => {
    expect(bitgetIsReduceOnly({ reduceOnly: 'yes' })).toBe(true);
  });

  test('observed live, open order: tradeSide=open_long + reduceOnly=NO → not a close', () => {
    expect(
      bitgetIsReduceOnly({
        tradeSide: 'open_long',
        reduceOnly: 'NO',
        posSide: 'long',
        side: 'buy',
        holdMode: 'hedge_mode',
      }),
    ).toBe(false);
  });

  test('observed live, close order: tradeSide=close_long + reduceOnly=NO → is a close', () => {
    expect(
      bitgetIsReduceOnly({
        tradeSide: 'close_long',
        reduceOnly: 'NO',
        posSide: 'long',
        side: 'sell',
        holdMode: 'hedge_mode',
      }),
    ).toBe(true);
  });

  /** The other close forms in the official enum; they share the word close */
  test.each([
    'close',
    'close_long',
    'close_short',
    'reduce_close_long',
    'offset_close_short',
    'burst_close_long',
    'delivery_close_short',
    'dte_sys_adl_close_long',
    'dte_migrate_position_close_short',
    'dte_rebase_close_long',
  ])('close shape %s → true', (tradeSide) => {
    expect(bitgetIsReduceOnly({ tradeSide, reduceOnly: 'NO' })).toBe(true);
  });

  test.each(['open', 'open_long', 'open_short', 'dte_rebase_open_long'])(
    'open shape %s → false',
    (tradeSide) => {
      expect(bitgetIsReduceOnly({ tradeSide, reduceOnly: 'NO' })).toBe(false);
    },
  );

  /**
   * The open-orders list path **has no tradeSide field** (undefined in
   * testing; not listed in the official response table either): in hedge mode
   * it can only be inferred from posSide × side, with the mapping copied from
   * the official place-order text.
   */
  describe('list path (no tradeSide): inferred from posSide × side', () => {
    const row = (posSide: string, side: string) => ({
      reduceOnly: 'NO',
      posSide,
      side,
      holdMode: 'hedge_mode',
    });
    test('close long posSide=long & side=sell → true', () => {
      expect(bitgetIsReduceOnly(row('long', 'sell'))).toBe(true);
    });
    test('open long posSide=long & side=buy → false', () => {
      expect(bitgetIsReduceOnly(row('long', 'buy'))).toBe(false);
    });
    test('close short posSide=short & side=buy → true', () => {
      expect(bitgetIsReduceOnly(row('short', 'buy'))).toBe(true);
    });
    test('open short posSide=short & side=sell → false', () => {
      expect(bitgetIsReduceOnly(row('short', 'sell'))).toBe(false);
    });
  });

  /**
   * Net mode **can't** infer from posSide × side: there side=sell may be
   * either opening short or closing long, and the only authority is
   * reduceOnly. Misusing it would mark every open-short order as a close.
   */
  test('net mode + sell: not inferred from posSide; only reduceOnly counts', () => {
    expect(
      bitgetIsReduceOnly({
        holdMode: 'one_way_mode',
        posSide: 'long',
        side: 'sell',
        reduceOnly: 'NO',
      }),
    ).toBe(false);
  });

  test('nothing present → false', () => {
    expect(bitgetIsReduceOnly({})).toBe(false);
  });
});

describe('bitgetReduceOnlyKnown (field present ≠ trustworthy)', () => {
  test('hedge mode + reduceOnly=NO with side missing → undeterminable, reports unknown', () => {
    expect(
      bitgetReduceOnlyKnown({
        holdMode: 'hedge_mode',
        posSide: 'long',
        reduceOnly: 'NO',
      }),
    ).toBe(false);
  });
  test('hedge mode + both posSide and side present → known', () => {
    expect(
      bitgetReduceOnlyKnown({
        posSide: 'long',
        side: 'sell',
        reduceOnly: 'NO',
      }),
    ).toBe(true);
  });
  test('tradeSide present → known', () => {
    expect(bitgetReduceOnlyKnown({ tradeSide: 'open_long' })).toBe(true);
  });
  test('net mode + reduceOnly present → known', () => {
    expect(
      bitgetReduceOnlyKnown({ holdMode: 'one_way_mode', reduceOnly: 'NO' }),
    ).toBe(true);
  });
  test('nothing present → unknown', () => {
    expect(bitgetReduceOnlyKnown({})).toBe(false);
  });
});

describe('mapBitgetOrder: a close order in hedge mode must not show as an open order', () => {
  test('tradeSide=close → reduceOnly=true', () => {
    const o = mapBitgetOrder({
      orderId: 'o1',
      symbol: 'BTCUSDT',
      category: 'USDT-FUTURES',
      qty: '0.01',
      side: 'sell',
      posSide: 'long',
      tradeSide: 'close',
      reduceOnly: 'no',
      orderStatus: 'live',
      orderType: 'limit',
      price: '120000',
    });
    expect(o?.reduceOnly).toBe(true);
  });
});

describe('mapBitgetOrder: margin mode (claimed position TP/SL child orders have no parent to inherit it from)', () => {
  const base = {
    orderId: 'o2',
    symbol: 'MUBARAKUSDT',
    category: 'USDT-FUTURES',
    qty: '6920',
    side: 'buy',
    posSide: 'short',
    tradeSide: 'close_short',
    orderStatus: 'filled',
    orderType: 'market',
  };

  test('isolated / crossed → isolated / cross', () => {
    expect(
      mapBitgetOrder({ ...base, marginMode: 'isolated' })?.marginMode,
    ).toBe('isolated');
    expect(mapBitgetOrder({ ...base, marginMode: 'crossed' })?.marginMode).toBe(
      'cross',
    );
  });

  test('missing or unknown → omitted, never guessed as cross', () => {
    expect(mapBitgetOrder(base)).not.toHaveProperty('marginMode');
    expect(mapBitgetOrder({ ...base, marginMode: 'fixed' })).not.toHaveProperty(
      'marginMode',
    );
  });
});

describe('mapBitgetStrategyOrder: when side is missing, inferred from posSide × tradeSide', () => {
  const base = {
    orderId: 's9',
    symbol: 'BTCUSDT',
    category: 'USDT-FUTURES',
    qty: '0.01',
    status: 'pending',
    triggerBy: 'mark',
    triggerPrice: '120000',
    triggerOrderType: 'market',
  };

  test('posSide=long + open → buy', () => {
    const c = mapBitgetStrategyOrder({ ...base, posSide: 'long' });
    expect(c?.request.side).toBe('buy');
    expect(c?.request.reduceOnly).toBeUndefined();
  });

  test('posSide=long + tradeSide=close → sell (close long), not buy', () => {
    const c = mapBitgetStrategyOrder({
      ...base,
      posSide: 'long',
      tradeSide: 'close',
    });
    expect(c?.request.side).toBe('sell');
    expect(c?.request.reduceOnly).toBe(true);
  });

  test('posSide=short + tradeSide=close → buy (close short)', () => {
    const c = mapBitgetStrategyOrder({
      ...base,
      posSide: 'short',
      tradeSide: 'close',
    });
    expect(c?.request.side).toBe('buy');
  });

  test('when the side field is present it wins (no inference)', () => {
    const c = mapBitgetStrategyOrder({
      ...base,
      side: 'sell',
      posSide: 'long',
    });
    expect(c?.request.side).toBe('sell');
  });

  test('net mode: side/posSide/tradeSide all absent → both direction and reduce-only report unknown', () => {
    const c = mapBitgetStrategyOrder(base);
    // 'buy' is just a type placeholder; unknownFields is the truth — the
    // display layer leaves it blank based on this rather than showing buy
    expect(c?.unknownFields).toEqual(['side', 'reduceOnly']);
  });

  test('posSide present but no tradeSide/reduceOnly → direction is still a guess, reports unknown', () => {
    const c = mapBitgetStrategyOrder({ ...base, posSide: 'long' });
    expect(c?.unknownFields).toEqual(['side', 'reduceOnly']);
  });

  test('hedge mode reduceOnly=no but tradeSide missing → still unknown (no is always no in hedge mode)', () => {
    // This is exactly "field present ≠ trustworthy": in Bitget hedge mode
    // reduceOnly is always 'no', and open/close rests entirely on tradeSide.
    // Trusting it would push a close-long plan order as "买入·开仓" (buy ·
    // open) — exactly reversed, and users decide whether to cancel based on
    // this list
    const c = mapBitgetStrategyOrder({
      ...base,
      posSide: 'long',
      reduceOnly: 'no',
    });
    expect(c?.unknownFields).toEqual(['side', 'reduceOnly']);
  });

  test('hedge mode reduceOnly=yes is positive evidence → close long counts as known', () => {
    const c = mapBitgetStrategyOrder({
      ...base,
      posSide: 'long',
      reduceOnly: 'yes',
    });
    expect(c?.request.side).toBe('sell');
    expect(c?.request.reduceOnly).toBe(true);
    expect(c?.unknownFields).toBeUndefined();
  });

  test('in net mode (no posSide) reduceOnly=no is authoritative → reduce-only counts as known', () => {
    const c = mapBitgetStrategyOrder({
      ...base,
      side: 'sell',
      reduceOnly: 'no',
    });
    expect(c?.request.reduceOnly).toBeUndefined();
    expect(c?.unknownFields).toBeUndefined();
  });

  test('explicit side + explicit tradeSide → no unknown reported', () => {
    const c = mapBitgetStrategyOrder({
      ...base,
      side: 'sell',
      tradeSide: 'close',
    });
    expect(c?.unknownFields).toBeUndefined();
  });

  test('explicit side but reduce-only cannot be read back → reports only reduceOnly', () => {
    const c = mapBitgetStrategyOrder({ ...base, side: 'sell' });
    expect(c?.unknownFields).toEqual(['reduceOnly']);
  });
});

describe('bitgetTriggerBy', () => {
  /**
   * All three sources are supported (demo trading test 2026-09-08: an index
   * order was accepted and readback echoed `triggerBy: "index"` as is;
   * illegal values return 40020, proving the field really is parsed). This
   * used to judge "Bitget has no index-price trigger" per the docs and reject
   * fail-closed, which was wrong.
   */
  test('last/mark/index each mapped; no longer throws on index', () => {
    expect(bitgetTriggerBy('last')).toBe('market');
    expect(bitgetTriggerBy('mark')).toBe('mark');
    expect(bitgetTriggerBy('index')).toBe('index');
  });
});

describe('mapBitgetFill', () => {
  /**
   * Bitget v3 fills: execQty is already in base; feeDetail.fee is **positive
   * for costs**.
   *
   * This fixture's fee numbers come from real responses (three demo BTCUSDT
   * fills: taker 0.87949839 and 0.30263539, maker 1.610212, all positive). It
   * used to be written per the docs as `-0.66`, so an implementation that
   * "negates into cost-positive" paired with fake data whose sign was already
   * reversed kept tests green all the way, while on real data every fee was
   * booked as a fee kickback.
   */
  const raw = {
    execId: 'exec-1',
    orderId: 'ord-1',
    clientOid: 'hk123abc',
    symbol: 'BTCUSDT',
    category: 'USDT-FUTURES',
    side: 'sell',
    execPrice: '110200.5',
    execQty: '0.3',
    tradeScope: 'maker',
    feeDetail: [{ feeCoin: 'USDT', fee: '1.610212' }],
    createdTime: '1756180800000',
  };

  test('native symbol → unified ref; fee passed through as is (upstream already reports costs as positive)', () => {
    expect(mapBitgetFill(raw)).toEqual({
      ref: { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      fillId: 'exec-1',
      orderId: 'ord-1',
      clientOrderId: 'hk123abc',
      side: 'sell',
      price: '110200.5',
      quantity: '0.3',
      fee: '1.610212',
      feeCurrency: 'USDT',
      liquidity: 'maker',
      ts: 1756180800000,
    });
  });

  /**
   * Fee kickbacks (negative) must keep their minus sign: the unified basis is
   * "costs positive, kickbacks negative", and flipping them positive too
   * books an incoming amount as a cost.
   */
  test('fee kickbacks keep their negative sign', () => {
    const f = mapBitgetFill({
      ...raw,
      feeDetail: [{ feeCoin: 'USDT', fee: '-0.25' }],
    });
    expect(f?.fee).toBe('-0.25');
  });

  test('coin-margined not supported → null (same basis as mapBitgetOrder)', () => {
    expect(mapBitgetFill({ ...raw, category: 'COIN-FUTURES' })).toBeNull();
  });

  test('without feeDetail the fee is 0, no throw', () => {
    const f = mapBitgetFill({ ...raw, feeDetail: null });
    expect(f?.fee).toBe('0');
    expect(f?.feeCurrency).toBe('');
  });

  /**
   * Both forms of `tradeSide` must be recognized: the docs' fills page says
   * `open` / `close`, while the orders page **in testing** returns long
   * directional forms like `open_long` / `close_short`. Recognizing only the
   * short form leaves `effect` always empty on real data.
   */
  test('tradeSide: both the short form and the long directional form are recognized', () => {
    expect(mapBitgetFill({ ...raw, tradeSide: 'close' })?.effect).toBe('close');
    expect(mapBitgetFill({ ...raw, tradeSide: 'close_long' })?.effect).toBe(
      'close',
    );
    expect(mapBitgetFill({ ...raw, tradeSide: 'open_short' })?.effect).toBe(
      'open',
    );
    expect(mapBitgetFill(raw)?.effect).toBeUndefined();
  });

  /**
   * Fill rows **don't carry** "liquidation/delivery or not" — that's on the
   * order's delegateType/execType. Never hard-fill normal here: that would
   * make a liquidation fill read as "you closed it yourself" on the panel.
   */
  test('fill rows do not classify themselves; kind is always empty (set from the order side)', () => {
    expect(
      mapBitgetFill({ ...raw, tradeSide: 'close_long' })?.kind,
    ).toBeUndefined();
  });

  test('execPnl surfaced only when nonzero; its currency is the fee currency', () => {
    expect(mapBitgetFill({ ...raw, execPnl: '31.2' })?.realizedPnl).toBe(
      '31.2',
    );
    expect(
      mapBitgetFill({ ...raw, execPnl: '31.2' })?.realizedPnlCurrency,
    ).toBe('USDT');
    expect(
      mapBitgetFill({ ...raw, execPnl: '0' })?.realizedPnl,
    ).toBeUndefined();
  });
});

/**
 * `bitgetOrderKind`: coarse `execType` first, fine `delegateType` as the
 * fallback.
 *
 * The fine tier uses **semantic substrings** rather than enumerating nearly a
 * hundred enum values, nor a prefix table maintained from observed values:
 * a miss lands on `undefined` (an honest "don't know"), but the claim path
 * treats "don't know" as "no", so the order row, fill attribution and
 * notification all silently vanish together (Issue #344).
 */
describe('bitgetOrderKind', () => {
  test('execType takes precedence (coarse, 5 values)', () => {
    expect(bitgetOrderKind({ execType: 'liquidation' })).toBe('liquidation');
    expect(bitgetOrderKind({ execType: 'reduce' })).toBe('adl');
    expect(bitgetOrderKind({ execType: 'delivery' })).toBe('delivery');
  });

  test('only delegateType can tell a conditional-order trigger, which is exactly the class to flag', () => {
    for (const d of [
      'stop_loss_market',
      'stop_profit_limit',
      'position_stop_loss_market',
      'move_stop_market',
      'plan_market',
      'tracking_plan_limit',
    ]) {
      expect(bitgetOrderKind({ delegateType: d })).toBe('trigger');
    }
  });

  test('liquidation/delivery in delegateType are also recognized', () => {
    expect(bitgetOrderKind({ delegateType: 'liquidation' })).toBe(
      'liquidation',
    );
    expect(
      bitgetOrderKind({ delegateType: 'liquidation_take_over_long' }),
    ).toBe('liquidation');
    expect(bitgetOrderKind({ delegateType: 'delivery_close_short' })).toBe(
      'delivery',
    );
  });

  /**
   * ⚠️ Observed values don't match the docs: the docs say
   * `position_stop_loss_market` (position stop-loss), while
   * `/api/v3/trade/history-orders` actually returns **`pos_loss_market`**
   * (demo trading 2026-09-15, the child order triggered by a stop-loss preset
   * on an order). Recognizing only the documented one fails silently: kind
   * becomes undefined, the claim path's "this is a child order triggered by a
   * conditional order" never holds, so the user's stop-loss takes out the
   * position and nothing shows up in the app.
   */
  test('child orders triggered by a preset TP/SL on the order (enum observed live, not in the docs)', () => {
    expect(bitgetOrderKind({ delegateType: 'pos_loss_market' })).toBe(
      'trigger',
    );
    expect(bitgetOrderKind({ delegateType: 'pos_profit_market' })).toBe(
      'trigger',
    );
    expect(bitgetOrderKind({ delegateType: 'strategy_trace_market' })).toBe(
      'trigger',
    );
  });

  test('plain orders are normal; values outside the table (grid/copy trading/DCA) are left empty, no fallback', () => {
    expect(bitgetOrderKind({ delegateType: 'normal' })).toBe('normal');
    expect(
      bitgetOrderKind({ delegateType: 'strategy_grid_positive' }),
    ).toBeUndefined();
    expect(bitgetOrderKind({})).toBeUndefined();
  });

  /**
   * **The batch checked against the full official enum table** (2026-09-21,
   * Issue #344).
   *
   * The previous prefix table was pieced together as "stop-loss observed as
   * `pos_loss_market` → take-profit symmetrically inferred as
   * `pos_profit*`"; feeding the docs
   * (skills/bitget-api/references/trade-orders.md#get-order-history) through
   * one by one revealed **a full 21 with TP/SL semantics judged "not a
   * trigger order"**. The worst were `bbo_*_profit` / `dummy_bbo_profit` —
   * the family a protection leg lands in when its execution is set to "best
   * price", and exactly the one the user reported (a live take-profit closed
   * the position, and nothing showed up in the app).
   */
  test('every entry in the full doc table with TP/SL semantics counts as a trigger order (#344: the prefix table once missed 21)', () => {
    for (const d of [
      'bbo_opponent1_profit',
      'bbo_companion5_profit',
      'bbo_opponent1_loss',
      'bbo_companion5_loss',
      'dummy_bbo_profit',
      'dummy_bbo_loss',
      'trader_stop_profit',
      'trader_stop_loss',
      'strategy_oco_trigger',
      'strategy_tpsl_market',
      'strategy_pre_tpsl_limit',
      'strategy_preset_tpsl_market',
      'tg_signal_tp_market',
      'tg_signal_sl_market',
    ]) {
      expect(bitgetOrderKind({ delegateType: d })).toBe('trigger');
    }
  });

  /**
   * Where the loosening stops: **anything without TP/SL semantics in its
   * literal never counts**. `bbo_opponent1` (no `_profit`/`_loss`) is a
   * regular order's pricing method, not a protection leg; counting it as a
   * trigger order would add a "conditional order triggered" badge to every
   * regular BBO order on the panel.
   */
  test('entries with only a BBO pricing mode and no TP/SL semantics are still not trigger orders', () => {
    for (const d of [
      'bbo_opponent1',
      'bbo_companion5',
      'trader_iceberg_limit',
      'strategy_dca_positive',
      'strategy_arbitrage_reverse',
      'off_close',
    ]) {
      expect(bitgetOrderKind({ delegateType: d })).not.toBe('trigger');
    }
  });
});

/**
 * `bitgetTriggerLeg`: whether a take-profit or a stop-loss was hit. Only
 * `delegateType` can tell, and getting those two words backwards in a
 * notification is worse than saying nothing — users would think they're
 * making money.
 */
describe('bitgetTriggerLeg', () => {
  test('stop-loss side', () => {
    for (const d of [
      'pos_loss_market',
      'stop_loss_limit',
      'position_stop_loss_market',
      'mmr_stop_loss_market',
    ]) {
      expect(bitgetTriggerLeg({ delegateType: d })).toBe('sl');
    }
  });

  test('take-profit side', () => {
    for (const d of [
      'pos_profit_market',
      'stop_profit_limit',
      'stop_profit_chase',
    ]) {
      expect(bitgetTriggerLeg({ delegateType: d })).toBe('tp');
    }
  });

  test('abbreviated leg kinds (tg_signal_tp_market / _sl_) are also recognized', () => {
    expect(bitgetTriggerLeg({ delegateType: 'tg_signal_tp_market' })).toBe(
      'tp',
    );
    expect(bitgetTriggerLeg({ delegateType: 'tg_signal_sl_market' })).toBe(
      'sl',
    );
    expect(bitgetTriggerLeg({ delegateType: 'dummy_bbo_profit' })).toBe('tp');
    expect(bitgetTriggerLeg({ delegateType: 'bbo_companion5_loss' })).toBe(
      'sl',
    );
  });

  test('trigger order with an ambiguous leg kind / not a trigger order at all → left empty', () => {
    expect(bitgetTriggerLeg({ delegateType: 'plan_market' })).toBeUndefined();
    // `strategy_tpsl_*` literally covers both legs: guessing either is wrong,
    // so leave it empty and let the caller infer from price
    expect(
      bitgetTriggerLeg({ delegateType: 'strategy_tpsl_market' }),
    ).toBeUndefined();
    expect(
      bitgetTriggerLeg({ delegateType: 'move_stop_market' }),
    ).toBeUndefined();
    expect(bitgetTriggerLeg({ delegateType: 'normal' })).toBeUndefined();
    expect(bitgetTriggerLeg({})).toBeUndefined();
  });
});

describe('reading open strategy orders: no pagination, everything in one response', () => {
  /**
   * Demo trading test 2026-09-09 (apps/api/scripts/probe-bitget-doc-gaps.ts):
   * `/api/v3/trade/unfilled-strategy-orders` **doesn't paginate**. With 200
   * resting, all four reads — no params / limit=100 / limit=500 / limit=10 —
   * return 200 rows as a bare array with no cursor — `limit` is ignored
   * entirely. Resting strategy orders also have an account-level hard cap of
   * 200 (error code 25623, aggregated across instruments, not in the official
   * error code table), so a single request holds them all.
   *
   * This used to page by limit+cursor, asserting "hitting the 20-page cap
   * must throw plan_orders_truncated". Those assertions were proven against
   * **a stub that pages**, while the real endpoint doesn't: cursor is always
   * undefined, the loop always breaks on the first page, and that guard
   * would never fire once. A stub proves self-consistency, not agreement
   * with the exchange — which is exactly why the criteria are pinned to
   * testing.
   */
  const client = () =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey: 'k',
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  const planRow = (i: number) => ({
    orderId: `plan-${i}`,
    symbol: 'BTCUSDT',
    category: 'USDT-FUTURES',
    side: 'buy',
    tradeSide: 'open',
    qty: '0.01',
    triggerPrice: '50000',
    triggerBy: 'mark',
    triggerOrderType: 'market',
    status: 'live',
  });
  const tpslRow = (i: number) => ({
    orderId: `tpsl-${i}`,
    symbol: 'BTCUSDT',
    category: 'USDT-FUTURES',
    qty: '0.01',
    stopLoss: '40000',
    slTriggerBy: 'mark',
    slOrderType: 'market',
    posSide: i % 2 === 0 ? 'long' : 'short',
  });
  const range = <T>(from: number, to: number, f: (i: number) => T) =>
    Array.from({ length: to - from + 1 }, (_, i) => f(from + i));

  function withFetchMock(handler: (url: string) => unknown) {
    const calls: string[] = [];
    const original = globalThis.fetch;
    const stub = ((input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      const data = url.includes('/api/v3/account/settings')
        ? { accountMode: 'unified' }
        : handler(url);
      return Promise.resolve(
        new Response(JSON.stringify({ code: '00000', msg: 'success', data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      // The stub implements only the half of the signature that's called
      // (fetch also has preconnect), hence the explicit cast
    }) as unknown as typeof fetch;
    globalThis.fetch = stub;
    const restore = () => {
      globalThis.fetch = original;
    };
    return { calls, restore };
  }

  /** The real response shape: a bare array, not {list,cursor} */
  test('trigger: 200 rows in one go, a single request, without limit/cursor', async () => {
    const mock = withFetchMock(() => range(1, 200, planRow));
    try {
      const rows = await client().getOpenConditionalOrders('perp');
      expect(rows).toHaveLength(200);
      const reads = mock.calls.filter((u) =>
        u.includes('unfilled-strategy-orders'),
      );
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain('type=trigger');
      // Sending them would be ignored anyway, so don't — lest the next person
      // think they matter
      expect(reads[0]).not.toContain('limit=');
      expect(reads[0]).not.toContain('cursor=');
    } finally {
      mock.restore();
    }
  });

  test('tpsl: same endpoint with a different type, also a single read without pagination params', async () => {
    const mock = withFetchMock(() => range(1, 200, tpslRow));
    try {
      const groups = await client().getPositionTpsl('perp');
      // 200 rows grouped by (instrument, position side) into 2 groups
      expect(groups).toHaveLength(2);
      expect(groups.reduce((n, g) => n + g.legs.length, 0)).toBe(200);
      const reads = mock.calls.filter((u) =>
        u.includes('unfilled-strategy-orders'),
      );
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain('type=tpsl');
      expect(reads[0]).not.toContain('limit=');
      expect(reads[0]).not.toContain('cursor=');
    } finally {
      mock.restore();
    }
  });

  /**
   * The cap itself is the only criterion still worth watching: if the
   * exchange raises 200, the endpoint **may** start paginating, and someone
   * must come back and retest at that point. Log a trace rather than throw —
   * extra rows coming back aren't lost rows.
   */
  test('more rows than the observed cap of 200 → logs a warning but still returns all of them', async () => {
    const mock = withFetchMock(() => range(1, 201, planRow));
    const warn = console.warn;
    const warns: string[] = [];
    console.warn = (msg: string) => void warns.push(String(msg));
    try {
      const rows = await client().getOpenConditionalOrders('perp');
      expect(rows).toHaveLength(201);
      expect(warns.some((w) => w.includes('200'))).toBe(true);
    } finally {
      console.warn = warn;
      mock.restore();
    }
  });

  /**
   * The `{list}` shape is accepted too: history-strategy-orders and others
   * use it, and rowsOf accepts both; don't delete the other just because
   * unfilled returns a bare array.
   */
  test('the {list} shape is also accepted', async () => {
    const mock = withFetchMock(() => ({ list: range(1, 3, planRow) }));
    try {
      expect(await client().getOpenConditionalOrders('perp')).toHaveLength(3);
    } finally {
      mock.restore();
    }
  });

  /**
   * `/api/v3/trade/unfilled-orders` (regular resting orders) differs from
   * strategy orders: the official docs clearly have limit + cursor, and the
   * response carries a cursor. That path's paging and page cap **stay**.
   */
  test('getOpenOrders still paginates: hitting the page cap throws open_orders_truncated', async () => {
    let next = 0;
    const mock = withFetchMock(() => {
      const start = next + 1;
      next += 100;
      return { list: range(start, next, planRow), cursor: `c${next}` };
    });
    try {
      const err = await client()
        .getOpenOrders('perp')
        .catch((e) => e);
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect((err as ExchangeUnavailableError).raw?.code).toBe(
        'open_orders_truncated',
      );
      expect(
        mock.calls.filter((u) => u.includes('/trade/unfilled-orders')),
      ).toHaveLength(20);
    } finally {
      mock.restore();
    }
  });
});

describe('getLeverage (source of the order panel default leverage)', () => {
  const ref = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  const client = () =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey: 'k',
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  /**
   * account/settings stub: accountMode passes the UTA gate,
   * symbolConfigList given per test
   */
  function withSettingsMock(symbolConfigList: unknown[]) {
    const original = globalThis.fetch;
    const stub = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            code: '00000',
            msg: 'success',
            data: { accountMode: 'unified', symbolConfigList },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )) as unknown as typeof fetch;
    globalThis.fetch = stub;
    return {
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('locates the row by category + symbol + marginMode', async () => {
    const mock = withSettingsMock([
      {
        category: 'USDT-FUTURES',
        symbol: 'ETHUSDT',
        marginMode: 'crossed',
        leverage: '20',
      },
      {
        category: 'USDT-FUTURES',
        symbol: 'BTCUSDT',
        marginMode: 'crossed',
        leverage: '1',
      },
    ]);
    try {
      expect(await client().getLeverage(ref, 'cross')).toEqual({
        long: 1,
        short: 1,
        // Cross is never per side
        perSide: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('only a cross row but isolated asked → leverage omitted (do not borrow the leverage of the other mode), perSide still returned', async () => {
    const mock = withSettingsMock([
      {
        category: 'USDT-FUTURES',
        symbol: 'BTCUSDT',
        marginMode: 'crossed',
        leverage: '10',
      },
    ]);
    try {
      expect(await client().getLeverage(ref, 'isolated')).toEqual({
        perSide: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('symbol not in the table → leverage omitted (exchange default tier applies), perSide still returned', async () => {
    const mock = withSettingsMock([
      {
        category: 'USDT-FUTURES',
        symbol: 'DOGEUSDT',
        marginMode: 'crossed',
        leverage: '20',
      },
    ]);
    try {
      expect(await client().getLeverage(ref, 'cross')).toEqual({
        perSide: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('symbolConfigList absent (new account with nothing set) → leverage omitted, no throw', async () => {
    const mock = withSettingsMock([]);
    try {
      expect(await client().getLeverage(ref, 'cross')).toEqual({
        perSide: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('per-side fields returned individually; an absent side falls back to the shared leverage', async () => {
    const mock = withSettingsMock([
      {
        category: 'USDT-FUTURES',
        symbol: 'BTCUSDT',
        marginMode: 'isolated',
        leverage: '10',
        longLeverage: '20',
        shortLeverage: null,
      },
    ]);
    try {
      expect(await client().getLeverage(ref, 'isolated')).toEqual({
        long: 20,
        short: 10,
        // holdMode is answered by the same settings stub; no holdMode field →
        // not hedge
        perSide: false,
      });
    } finally {
      mock.restore();
    }
  });
});

/**
 * Reduce-only eligibility comes back along with getLeverage (the order panel
 * uses it to decide whether to show that checkbox). On Bitget the only gate
 * is position mode (the account-mode gate is already enforced in
 * ensureUta), same check as the order path's resolvePosSide; **empty only
 * when unreadable** — treating it as true offers an option the exchange
 * won't accept on hedge accounts, treating it as false blocks the close
 * path.
 */
describe('getLeverage: returns reduce-only eligibility', () => {
  const ref = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;
  /**
   * A different key per test: holdMode is a module-level cache bucketed by
   * key
   */
  const client = (apiKey: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey,
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  function withMock(holdMode?: string) {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: '00000',
          msg: 'success',
          data: {
            accountMode: 'unified',
            ...(holdMode ? { holdMode } : {}),
            symbolConfigList: [],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    return {
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('net mode → supported', async () => {
    const mock = withMock('one_way_mode');
    try {
      expect(
        (await client('ro-oneway').getLeverage(ref, 'cross'))
          .reduceOnlySupported,
      ).toBe(true);
    } finally {
      mock.restore();
    }
  });

  test('hedge mode → not supported (under isolated also perSide)', async () => {
    const mock = withMock('hedge_mode');
    try {
      expect(await client('ro-hedge').getLeverage(ref, 'isolated')).toEqual({
        perSide: true,
        reduceOnlySupported: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('cross + hedge: perSide is false and reduce-only is also unsupported (neither implies the other)', async () => {
    const mock = withMock('hedge_mode');
    try {
      expect(await client('ro-hedge-cross').getLeverage(ref, 'cross')).toEqual({
        perSide: false,
        reduceOnlySupported: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('no holdMode in the ack → the whole field is omitted (not treated as net mode)', async () => {
    const mock = withMock();
    try {
      expect(
        (await client('ro-unknown').getLeverage(ref, 'cross'))
          .reduceOnlySupported,
      ).toBeUndefined();
    } finally {
      mock.restore();
    }
  });
});

/**
 * Under isolated + hedge mode, set-leverage takes "how much on each side".
 * When changing only one side, the other **must be sent along unchanged
 * too** — omitting a field lets the exchange decide what that side becomes.
 */
describe('setLeverage: changing one side reads the other side back and writes both', () => {
  const ref = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  /**
   * A different key per test: holdMode is a module-level cache bucketed by
   * key
   */
  const client = (apiKey: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey,
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  /**
   * One settings ack answers accountMode / holdMode / current per-side
   * multipliers at once
   */
  function withMock(holdMode: string) {
    const original = globalThis.fetch;
    const bodies: Record<string, string>[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return new Response(
        JSON.stringify({
          code: '00000',
          msg: 'success',
          data: {
            accountMode: 'unified',
            holdMode,
            symbolConfigList: [
              {
                category: 'USDT-FUTURES',
                symbol: 'BTCUSDT',
                marginMode: 'isolated',
                longLeverage: '20',
                shortLeverage: '3',
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    return {
      bodies,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('isolated + hedge: changing short carries the long leverage at its current value', async () => {
    const mock = withMock('hedge_mode');
    try {
      await client('k-hedge').setLeverage(ref, 8, 'isolated', 'short');
      expect(mock.bodies.at(-1)).toMatchObject({
        marginMode: 'isolated',
        longLeverage: '20',
        shortLeverage: '8',
      });
    } finally {
      mock.restore();
    }
  });

  test('net mode: a single leverage, posSide dropped (sending longLeverage is rejected)', async () => {
    const mock = withMock('one_way_mode');
    try {
      await client('k-oneway').setLeverage(ref, 8, 'isolated', 'short');
      expect(mock.bodies.at(-1)).toMatchObject({
        marginMode: 'isolated',
        leverage: '8',
      });
      expect(mock.bodies.at(-1)?.longLeverage).toBeUndefined();
    } finally {
      mock.restore();
    }
  });
});

describe('pickBitgetLeverageSides', () => {
  test('per-side first, absent side falls back to the shared value', () => {
    expect(
      pickBitgetLeverageSides({
        leverage: '10',
        longLeverage: '20',
        shortLeverage: '5',
      }),
    ).toEqual({ long: 20, short: 5 });
    expect(pickBitgetLeverageSides({ leverage: '10' })).toEqual({
      long: 10,
      short: 10,
    });
  });

  test('none of the three → both sides omitted (must not be treated as 0)', () => {
    expect(pickBitgetLeverageSides({})).toEqual({});
    expect(pickBitgetLeverageSides({ leverage: '0' })).toEqual({});
  });
});

describe('pickBitgetLeverage', () => {
  test('observed shape: leverage is a string, both per-side fields null', () => {
    expect(
      pickBitgetLeverage({
        leverage: '10',
        longLeverage: null,
        shortLeverage: null,
      }),
    ).toBe(10);
  });

  test('isolated + hedge: leverage empty, both per-side fields set → takes the smaller', () => {
    expect(
      pickBitgetLeverage({
        leverage: null,
        longLeverage: '20',
        shortLeverage: '5',
      }),
    ).toBe(5);
  });

  test('array (the documented shape) is also accepted', () => {
    expect(pickBitgetLeverage({ leverage: ['20', '5'] })).toBe(5);
    expect(
      pickBitgetLeverage({ leverage: [{ leverage: '20' }, { leverage: '3' }] }),
    ).toBe(3);
  });

  test('empty/0/non-numeric → undefined, not 0 (0x would make the panel compute an infinite position)', () => {
    expect(pickBitgetLeverage({ leverage: '' })).toBeUndefined();
    expect(pickBitgetLeverage({ leverage: '0' })).toBeUndefined();
    expect(pickBitgetLeverage({ leverage: null })).toBeUndefined();
    expect(pickBitgetLeverage({ leverage: ['abc'] })).toBeUndefined();
    expect(pickBitgetLeverage({})).toBeUndefined();
  });
});

/**
 * Bitget funding history (v3 financial records).
 *
 * The fixtures are **real rows captured from live runs on demo trading**
 * (the funding rows from 58 rows of a 29-day window, copied verbatim), not
 * hand-made objects — the previous version hand-made a row with
 * `businessType: 'funding_fee'`, tests were all green, while the real
 * endpoint `/api/v3/account/bills` returns 40404 outright and the real enum
 * has no word "funding". Hand-made fixtures prove only that the code is
 * self-consistent, not that it matches the exchange.
 */
describe('bitgetUsdRates: transfers valued at usdValue / equity from assets[] (#800)', () => {
  test('derives a rate per currency; none when equity is 0 or fields are missing (no guessing an underivable price)', () => {
    const rates = bitgetUsdRates({
      assets: [
        { coin: 'BTC', equity: '2', usdValue: '130000' },
        { coin: 'usdt', equity: '50000', usdValue: '49985' },
        { coin: 'ETH', equity: '0', usdValue: '0' },
        { coin: 'SOL', equity: '100', usdValue: null },
      ],
    });
    expect(rates.get('BTC')).toBe(65_000);
    expect(rates.get('USDT')).toBeCloseTo(0.9997, 10);
    expect(rates.has('ETH')).toBeFalse();
    expect(rates.has('SOL')).toBeFalse();
    expect(bitgetUsdRates(null).size).toBe(0);
  });
});

describe('Bitget transfer ledger (#800: principal moves in the v3 financial records)', () => {
  /**
   * Observed row (2026-10-06, claiming demo funds on demo trading):
   * category=OTHER, a type not in the documented enum
   */
  const claimed: BitgetFinancialRecordRaw = {
    category: 'OTHER',
    id: '1491232915893669893',
    symbol: '',
    coin: 'USDT',
    type: 'PAPTRADING_USER_IN',
    amount: '50000',
    ts: '1791263553593',
  };

  test('claiming demo coins: just a deposit, amount and currency passed through as is', () => {
    expect(mapBitgetTransferRecord(claimed)).toEqual({
      recordId: '1491232915893669893',
      amount: '50000',
      currency: 'USDT',
      ts: 1791263553593,
    });
  });

  test('transfers out keep their minus sign (the observed convention that _OUT is negative in the same table); the sign is not re-derived from the type name', () => {
    expect(
      mapBitgetTransferRecord({
        ...claimed,
        type: 'TRANSFER_OUT',
        amount: '-120.5',
        coin: 'ETH',
      }),
    ).toMatchObject({ amount: '-120.5', currency: 'ETH' });
  });

  test.each([
    ['TRANSFER_IN'],
    ['TRACE_TRANSFER_USER_OUT'],
    ['FINANCIAL_TRANSFER_IN'],
    ['MT5_TRANSFER_OUT'],
  ])('%s is a principal move', (type) => {
    expect(mapBitgetTransferRecord({ ...claimed, type })).not.toBeNull();
  });

  test.each([
    ['闪兑（同账户换币）', 'CONVERT_TRANSFER_IN'],
    ['跟单冻结（钱没离开账户）', 'TRACE_LOCK_USER_OUT'],
    ['资金费（盈亏）', 'CONTRACT_MAIN_SETTLE_FEE_USER_IN'],
    ['成交', 'SELL_DEAL'],
    ['机构借款', 'BORROW'],
  ])('%s → not a transfer', (_l, type) => {
    expect(mapBitgetTransferRecord({ ...claimed, type })).toBeNull();
  });

  test.each([
    ['空 id', { id: '' }],
    ['模拟盘回 null 的 ts', { ts: null }],
    ['金额为 0', { amount: '0' }],
    ['空币种', { coin: '' }],
  ])('%s → null', (_l, over) => {
    expect(mapBitgetTransferRecord({ ...claimed, ...over })).toBeNull();
  });
});

describe('Bitget funding fee history (v3 financial records; fixtures are observed payloads)', () => {
  /** Observed row: we paid (cross), amount is negative already */
  const paidOut: BitgetFinancialRecordRaw = {
    category: 'USDT-FUTURES',
    id: '1478229103440412677',
    symbol: 'BTCUSDT',
    coin: 'USDT',
    type: 'CONTRACT_MAIN_SETTLE_FEE_USER_OUT',
    amount: '-1.417194905',
    ts: '1788163203105',
  };
  /** Observed row: we received, amount is positive */
  const received: BitgetFinancialRecordRaw = {
    category: 'USDT-FUTURES',
    id: '1478108308508622849',
    symbol: 'BTCUSDT',
    coin: 'USDT',
    type: 'CONTRACT_MAIN_SETTLE_FEE_USER_IN',
    amount: '1.410642723',
    ts: '1788134403349',
  };
  const rec = (over: Partial<BitgetFinancialRecordRaw> = {}) => ({
    ...paidOut,
    ...over,
  });

  test('observed row: our payment parsed as is (amount negative, sign not touched)', () => {
    expect(mapBitgetFundingBill(paidOut)).toEqual({
      ref: { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      recordId: '1478229103440412677',
      amount: '-1.417194905',
      currency: 'USDT',
      ts: 1788163203105,
    });
  });

  test('observed row: our receipt (positive) is not flattened', () => {
    expect(mapBitgetFundingBill(received)?.amount).toBe('1.410642723');
  });

  /**
   * The real enum has no word "funding". Matching by the old "contains
   * funding" hits none of the four enums, and the symptom is only "funding
   * is always 0" — no error, not visibly a bug.
   */
  test('type check by SETTLE_FEE_USER_, recognizing both the cross and isolated groups', () => {
    expect(isBitgetFundingType('CONTRACT_MAIN_SETTLE_FEE_USER_OUT')).toBeTrue();
    expect(isBitgetFundingType('CONTRACT_MAIN_SETTLE_FEE_USER_IN')).toBeTrue();
    expect(isBitgetFundingType('MARGIN_SETTLE_FEE_USER_OUT')).toBeTrue();
    expect(isBitgetFundingType('MARGIN_SETTLE_FEE_USER_IN')).toBeTrue();
  });

  test('other records in the same table must not leak in (financial records are a mixed table)', () => {
    // These types also showed up in the same batch of responses in testing
    for (const t of ['OPEN_LONG', 'CLOSE_LONG', 'OPEN_SHORT', 'CLOSE_SHORT']) {
      expect(isBitgetFundingType(t)).toBeFalse();
      expect(mapBitgetFundingBill(rec({ type: t }))).toBeNull();
    }
    expect(isBitgetFundingType('funding_fee')).toBeFalse(); // Old fake value
    expect(isBitgetFundingType(null)).toBeFalse();
  });

  test.each([
    ['币本位（未接入）', { category: 'COIN-FUTURES' }],
    ['现货（未接入）', { category: 'SPOT' }],
    ['空 id', { id: '' }],
    ['空 symbol', { symbol: '' }],
    ['时间戳非法', { ts: 'x' }],
    ['金额不是数字', { amount: 'x' }],
  ])('%s → null', (_l, over) => {
    expect(mapBitgetFundingBill(rec(over))).toBeNull();
  });

  /**
   * #1280: isolated funding is booked against the position margin —
   * `amount` is always "0" and the fee is in `positionAmount`. Both rows are
   * observed payloads (demo UTA, BTCUSDT hedge mode, 2026-10-19/20; the IN
   * row belongs to the short whose history-position totalFunding is
   * 0.00248083).
   */
  const isoIn: BitgetFinancialRecordRaw = {
    category: 'USDT-FUTURES',
    id: '1495986099077926917',
    symbol: 'BTCUSDT',
    coin: 'USDT',
    type: 'MARGIN_SETTLE_FEE_USER_IN',
    positionType: 'isolated',
    amount: '0',
    positionAmount: '0.00248083',
    ts: '1792396800774',
  };
  const isoOut: BitgetFinancialRecordRaw = {
    category: 'USDT-FUTURES',
    id: '1496348493495033876',
    symbol: 'BTCUSDT',
    coin: 'USDT',
    type: 'MARGIN_SETTLE_FEE_USER_OUT',
    positionType: 'isolated',
    amount: '0',
    positionAmount: '-0.00081519',
    ts: '1792483202336',
  };
  /** Observed cross row carrying positionAmount: "0" explicitly */
  const crossWithZeroPosition: BitgetFinancialRecordRaw = {
    category: 'USDT-FUTURES',
    id: '1482819339558473728',
    symbol: 'XRPUSDT',
    coin: 'USDT',
    type: 'CONTRACT_MAIN_SETTLE_FEE_USER_OUT',
    positionType: 'crossed',
    amount: '-0.0006652',
    positionAmount: '0',
    ts: '1789257600678',
  };

  test('isolated received: the fee comes from positionAmount, not the always-0 amount', () => {
    expect(mapBitgetFundingBill(isoIn)).toEqual({
      ref: { exchange: 'bitget', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      recordId: '1495986099077926917',
      amount: '0.00248083',
      currency: 'USDT',
      ts: 1792396800774,
    });
  });

  test('isolated paid: positionAmount is already negative, sign passed through', () => {
    expect(mapBitgetFundingBill(isoOut)?.amount).toBe('-0.00081519');
  });

  test('cross still reads amount; its positionAmount "0" is ignored', () => {
    expect(mapBitgetFundingBill(crossWithZeroPosition)?.amount).toBe(
      '-0.0006652',
    );
  });

  test('either signal marks a row isolated: positionType alone, or the MARGIN_ type alone', () => {
    expect(
      bitgetFundingAmount({ ...isoIn, type: 'X_SETTLE_FEE_USER_IN' }),
    ).toBe('0.00248083');
    expect(bitgetFundingAmount({ ...isoIn, positionType: null })).toBe(
      '0.00248083',
    );
  });

  test('both fields non-zero (never observed): take the mode field, never the sum', () => {
    expect(bitgetFundingAmount({ ...isoIn, amount: '0.00248083' })).toBe(
      '0.00248083',
    );
    expect(
      bitgetFundingAmount({ ...crossWithZeroPosition, positionAmount: '-1' }),
    ).toBe('-0.0006652');
  });

  /**
   * A stored row is never corrected (onConflictDoNothing), so a value that
   * can't be read must be skipped, not stored as 0 — and not guessed from
   * the other field either.
   */
  test.each([
    ['逐仓缺 positionAmount', { ...isoIn, positionAmount: undefined }],
    [
      '逐仓 positionAmount 为 0（即便 amount 非 0）',
      { ...isoIn, positionAmount: '0', amount: '5' },
    ],
    ['逐仓 positionAmount 非数字', { ...isoIn, positionAmount: 'x' }],
    [
      '全仓 amount 为 0（即便 positionAmount 非 0）',
      { ...crossWithZeroPosition, amount: '0', positionAmount: '-1' },
    ],
  ])('%s → null', (_l, raw) => {
    expect(mapBitgetFundingBill(raw)).toBeNull();
  });
});

describe('groupBitgetTpslOrders (unreadable ≠ no protection)', () => {
  const base = { orderId: 'o1', symbol: 'BTCUSDT', category: 'USDT-FUTURES' };

  test('lowercase category still accepted: the protection-leg list does not vanish over case', () => {
    const out = groupBitgetTpslOrders([
      { ...base, category: 'usdt-futures', stopLoss: '100000', qty: '0.01' },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.symbol).toBe('BTC-USDT-PERP');
    expect(out[0]?.legs.some((l) => l.leg === 'stopLoss')).toBe(true);
  });

  /**
   * **Real rows** captured from live runs on demo trading (payloads printed by
   * smoke-perp-tpsl-attach.ts, copied verbatim). Real payloads rather than
   * hand-made objects as fixtures: hand-made ones prove only that the code is
   * self-consistent, not that it matches the exchange. Note tpLimitPrice is
   * an empty string rather than null, and triggerPrice is always null.
   */
  test('observed rows: real Bitget demo payloads parsed as is', () => {
    const out = groupBitgetTpslOrders([
      {
        orderId: '1477496891730456576',
        clientOid: '1477496891730456576',
        symbol: 'BTCUSDT',
        category: 'USDT-FUTURES',
        qty: '0.0001',
        posSide: 'long',
        tpTriggerBy: 'mark',
        slTriggerBy: 'mark',
        takeProfit: '85231.9',
        stopLoss: '73609.3',
        tpOrderType: 'market',
        slOrderType: 'market',
        tpLimitPrice: '',
        slLimitPrice: '',
        createdTime: '1787988630230',
        marginMode: 'crossed',
        type: 'tpsl',
        status: 'pending',
        triggerBy: null,
        triggerPrice: null,
        triggerOrderType: null,
        triggerOrderPrice: null,
      } as never,
    ]);
    expect(out).toEqual([
      {
        symbol: 'BTC-USDT-PERP',
        positionSide: 'long',
        legs: [
          {
            leg: 'takeProfit',
            orderId: '1477496891730456576',
            triggerPrice: '85231.9',
            source: 'mark',
            execution: 'market',
            quantity: '0.0001',
            // Both legs share this order's createdTime (the panel's "委托时间"
            // (order time) column uses it)
            createdTs: 1787988630230,
          },
          {
            leg: 'stopLoss',
            orderId: '1477496891730456576',
            triggerPrice: '73609.3',
            source: 'mark',
            execution: 'market',
            quantity: '0.0001',
            createdTs: 1787988630230,
          },
        ],
      },
    ]);
  });

  test('preset style: one row with two legs, grouped by contract + position side', () => {
    const out = groupBitgetTpslOrders([
      {
        ...base,
        posSide: 'long',
        qty: '0.5',
        takeProfit: '130000',
        tpTriggerBy: 'mark',
        tpOrderType: 'market',
        stopLoss: '110000',
        slTriggerBy: 'market',
        slOrderType: 'limit',
        slLimitPrice: '109900',
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.symbol).toBe('BTC-USDT-PERP');
    expect(out[0]?.positionSide).toBe('long');
    expect(out[0]?.legs.map((l) => l.leg)).toEqual(['takeProfit', 'stopLoss']);
    // triggerBy=market is what Bitget calls "last price", not "market
    // execution"
    expect(out[0]?.legs[1]).toMatchObject({
      source: 'last',
      execution: 'limit',
      orderPrice: '109900',
    });
  });

  /**
   * Tested: when only one leg is declared, Bitget **still returns a
   * preset-style row**, with the other as an empty string. A branch was once
   * written on speculation for "one row per leg, telling legs apart by
   * planType"; this test is the one that should have been written back then
   * — it would have shown there's no single-leg form at all.
   */
  test('observed row (SL only): same shape with TP empty yields one leg', () => {
    const out = groupBitgetTpslOrders([
      {
        orderId: '1477592901098041344',
        clientOid: '1477592901098041344',
        symbol: 'BTCUSDT',
        category: 'USDT-FUTURES',
        qty: '0.0001',
        posSide: 'long',
        // With no take-profit set, tpTriggerBy falls back to the default
        // market, but takeProfit is an empty string, so this leg isn't
        // generated at all — the trigger price type doesn't matter
        tpTriggerBy: 'market',
        slTriggerBy: 'mark',
        takeProfit: '',
        stopLoss: '73010.3',
        tpOrderType: 'market',
        slOrderType: 'market',
        tpLimitPrice: '',
        slLimitPrice: '',
        marginMode: 'crossed',
        type: 'tpsl',
        status: 'pending',
        triggerPrice: null,
      } as never,
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.legs).toEqual([
      {
        leg: 'stopLoss',
        orderId: '1477592901098041344',
        triggerPrice: '73010.3',
        source: 'mark',
        execution: 'market',
        quantity: '0.0001',
      },
    ]);
  });

  test('multiple tpsl orders on the same position side merge into one group (observed coexisting)', () => {
    const out = groupBitgetTpslOrders([
      { ...base, orderId: 'a', posSide: 'long', stopLoss: '73010.3' },
      {
        ...base,
        orderId: 'b',
        posSide: 'long',
        takeProfit: '85435.4',
        stopLoss: '73785',
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.legs.map((l) => `${l.leg}:${l.orderId}`)).toEqual([
      'stopLoss:a',
      'takeProfit:b',
      'stopLoss:b',
    ]);
  });

  test('genuinely no protection → empty array (a "known none" that must return normally)', () => {
    expect(groupBitgetTpslOrders([])).toEqual([]);
  });

  test('rows present but no leg parses → throws; never returns an empty array posing as "no protection"', () => {
    expect(() =>
      groupBitgetTpslOrders([{ ...base, someUnknownShape: '1' } as never]),
    ).toThrow(ExchangeUnavailableError);
  });

  test('coin-margined/inverse contracts rejected along the whole chain: skipped without affecting the parse count of other rows', () => {
    const out = groupBitgetTpslOrders([
      { ...base, category: 'COIN-FUTURES', takeProfit: '1' },
      { ...base, posSide: 'long', takeProfit: '130000' },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.symbol).toBe('BTC-USDT-PERP');
  });
});

/**
 * Per order / whole position (#1016). Based on
 * probe-bitget-tpsl-scope-fields.ts (demo trading 2026-10-16, one_way_mode):
 * readback has no tpslMode, and a whole-position order is field-for-field
 * identical to a partial of the same size; a whole-position order's qty moves
 * with the position, while partial / preset ones stay fixed. So only "qty ≠
 * position size → per order" is recognized; equal reports unknown, never
 * whole position.
 */
describe('scope of bitgetTpslScope / groupBitgetTpslOrders', () => {
  const row = (over: Record<string, string>) => ({
    orderId: 'o',
    symbol: 'ETHUSDT',
    category: 'USDT-FUTURES',
    posSide: 'long',
    marginMode: 'crossed',
    stopLoss: '2000',
    slTriggerBy: 'mark',
    qty: '0.01',
    ...over,
  });
  const totals = new Map([['ETHUSDT|long|crossed', '0.03']]);

  test.each([
    ['qty 小于仓位（预设 / partial）', { qty: '0.01' }, 'order'],
    ['qty 大于仓位（预设那张减仓后不缩，#566）', { qty: '0.05' }, 'order'],
    ['qty 等于仓位：整仓与同量 partial 分不开', { qty: '0.03' }, 'unknown'],
    ['qty 写法不同但数值相等', { qty: '0.030' }, 'unknown'],
    ['保证金模式对不上：不猜', { marginMode: 'isolated' }, 'unknown'],
    ['方向对不上', { posSide: 'short' }, 'unknown'],
    ['qty 读不出', { qty: '' }, 'unknown'],
  ] as const)('%s → %s', (_l, over, want) => {
    expect(bitgetTpslScope(row(over), totals)).toBe(want);
  });

  test('no position → unknown', () => {
    expect(bitgetTpslScope(row({}), new Map())).toBe('unknown');
  });

  /**
   * hedge_mode (demo trading 2026-10-16, XRPUSDT): long and short each have
   * whole-position / partial / preset orders, and a whole-position order only
   * follows its own side's position. Pair by side; long orders must not be
   * compared against the short position size.
   */
  test('hedge mode: long and short each judged against the same-side position size, never mixed', () => {
    const hedgeTotals = new Map([
      ['XRPUSDT|long|crossed', '20'],
      ['XRPUSDT|short|crossed', '10'],
    ]);
    const xrp = (posSide: string, qty: string) =>
      row({ symbol: 'XRPUSDT', posSide, qty });
    // Comparing the short whole-position 10 against the long position (20)
    // would misreport it as per order
    expect(bitgetTpslScope(xrp('long', '20'), hedgeTotals)).toBe('unknown');
    expect(bitgetTpslScope(xrp('short', '10'), hedgeTotals)).toBe('unknown');
    expect(bitgetTpslScope(xrp('long', '10'), hedgeTotals)).toBe('order');
    expect(bitgetTpslScope(xrp('short', '5'), hedgeTotals)).toBe('order');
    const groups = groupBitgetTpslOrders(
      [
        { ...xrp('long', '20'), orderId: 'lf' },
        { ...xrp('short', '5'), orderId: 'sp' },
      ],
      hedgeTotals,
    );
    expect(
      groups.map((g) => [g.positionSide, g.legs[0]?.orderId, g.legs[0]?.scope]),
    ).toEqual([
      ['long', 'lf', 'unknown'],
      ['short', 'sp', 'order'],
    ]);
  });

  test('scope set only when positions are passed; omitted otherwise (old callers and snapshots unchanged)', () => {
    const [withTotals] = groupBitgetTpslOrders(
      [row({ takeProfit: '4000', tpTriggerBy: 'mark' })],
      totals,
    );
    expect(withTotals?.legs.map((l) => l.scope)).toEqual(['order', 'order']);
    const [without] = groupBitgetTpslOrders([row({})]);
    expect(without?.legs[0]).not.toHaveProperty('scope');
  });
});

/**
 * The position must be read around the strategy orders (see
 * getPositionTpsl's comment): if a fill happens in between, a whole-position
 * order's qty won't match the position size read earlier, and without a
 * re-check it would be reported as per order — the one direction the gate
 * must never get wrong.
 */
describe('getPositionTpsl: scope uses the position size from the bracketing reads', () => {
  const client = (apiKey: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey,
      apiSecret: 'cw==',
      passphrase: 'p',
    });
  const tpsl = (orderId: string, qty: string) => ({
    orderId,
    symbol: 'ETHUSDT',
    category: 'USDT-FUTURES',
    posSide: 'long',
    marginMode: 'crossed',
    stopLoss: '2000',
    slTriggerBy: 'mark',
    qty,
    type: 'tpsl',
    status: 'pending',
  });

  function withMock(opts: { positions: (string | Error)[]; rows: unknown[] }) {
    const original = globalThis.fetch;
    let positionReads = 0;
    globalThis.fetch = (async (url: unknown) => {
      const path = new URL(String(url)).pathname;
      const ok = (data: unknown) =>
        new Response(JSON.stringify({ code: '00000', msg: 'success', data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (path.endsWith('/account/settings'))
        return ok({ accountMode: 'unified', holdMode: 'one_way_mode' });
      if (path.endsWith('/position/current-position')) {
        const total =
          opts.positions[Math.min(positionReads, opts.positions.length - 1)];
        positionReads++;
        if (total instanceof Error) throw total;
        return ok([
          {
            symbol: 'ETHUSDT',
            posSide: 'long',
            marginMode: 'crossed',
            total,
          },
        ]);
      }
      if (path.endsWith('/trade/unfilled-strategy-orders'))
        return ok(opts.rows);
      throw new Error(`unexpected GET ${path}`);
    }) as unknown as typeof fetch;
    return {
      reads: () => positionReads,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }
  const scopes = (groups: { legs: { orderId: string; scope?: string }[] }[]) =>
    Object.fromEntries(
      groups.flatMap((g) => g.legs.map((l) => [l.orderId, l.scope])),
    );

  test('position unchanged across reads: full position (qty=position) unknown, preset per-order', async () => {
    const mock = withMock({
      positions: ['0.03', '0.03'],
      rows: [tpsl('full', '0.03'), tpsl('preset', '0.01')],
    });
    try {
      const out = await client('k-scope-stable').getPositionTpsl('perp');
      expect(scopes(out)).toEqual({ full: 'unknown', preset: 'order' });
      expect(mock.reads()).toBe(2);
    } finally {
      mock.restore();
    }
  });

  test('position changed between the two reads: all candidates downgraded to unknown', async () => {
    // First read 0.03; the whole-position order has already grown to 0.04;
    // the re-check reads 0.04
    const mock = withMock({
      positions: ['0.03', '0.04'],
      rows: [tpsl('full', '0.04'), tpsl('preset', '0.01')],
    });
    try {
      const out = await client('k-scope-moved').getPositionTpsl('perp');
      expect(scopes(out)).toEqual({ full: 'unknown', preset: 'unknown' });
    } finally {
      mock.restore();
    }
  });

  test('no per-order candidates → no re-read', async () => {
    const mock = withMock({
      positions: ['0.03'],
      rows: [tpsl('full', '0.03')],
    });
    try {
      const out = await client('k-scope-noread').getPositionTpsl('perp');
      expect(scopes(out)).toEqual({ full: 'unknown' });
      expect(mock.reads()).toBe(1);
    } finally {
      mock.restore();
    }
  });

  test('position read fails: protection legs returned as usual, scope all unknown', async () => {
    const mock = withMock({
      positions: [new Error('down')],
      rows: [tpsl('preset', '0.01')],
    });
    try {
      const out = await client('k-scope-down').getPositionTpsl('perp');
      expect(scopes(out)).toEqual({ preset: 'unknown' });
    } finally {
      mock.restore();
    }
  });
});

describe('readBitgetPresetTpslEcho (key absent = unknown, not "not placed")', () => {
  test('key present with a price → registered', () => {
    expect(
      readBitgetPresetTpslEcho({ takeProfit: '130000', stopLoss: '110000' }),
    ).toEqual({ takeProfit: true, stopLoss: true });
  });

  /**
   * order-info's observed echo (as above, a real payload; tpLimitPrice being
   * null doesn't affect the verdict)
   */
  test('observed echo: both legs of a real order-info payload judged registered', () => {
    expect(
      readBitgetPresetTpslEcho({
        orderId: '1477495969182760960',
        symbol: 'BTCUSDT',
        orderStatus: 'new',
        posSide: 'long',
        tradeSide: 'open_long',
        holdMode: 'hedge_mode',
        tpTriggerBy: 'mark',
        slTriggerBy: 'mark',
        takeProfit: '51146.6',
        stopLoss: '44172',
        tpOrderType: 'market',
        slOrderType: 'market',
        tpLimitPrice: null,
        slLimitPrice: null,
      }),
    ).toEqual({ takeProfit: true, stopLoss: true });
  });

  test('key present but empty → explicitly not registered (the only case that may alert)', () => {
    expect(readBitgetPresetTpslEcho({ takeProfit: '', stopLoss: '0' })).toEqual(
      {
        takeProfit: false,
        stopLoss: false,
      },
    );
  });

  test('no keys present → everything omitted. A wrong guess of the field name must degrade quietly to unknown,', () => {
    // otherwise every order with a stop-loss would be flagged "protection not
    // placed", and users would go re-attach a second one
    expect(readBitgetPresetTpslEcho({ orderId: 'x', qty: '1' })).toEqual({});
  });

  test('one leg present, one absent → concludes only for the present leg', () => {
    expect(readBitgetPresetTpslEcho({ stopLoss: '110000' })).toEqual({
      stopLoss: true,
    });
  });
});

/**
 * Audit 2026-09-09 T-B7 (demo trading test): `modify-strategy-order`'s `qty`
 * is marked "required" in the docs, yet in testing full-mode protection legs
 * without qty were accepted and really amended; only `qty="0"` returns
 * 40020. So when the quantity can't be read back, **omit** the key rather
 * than reject locally — a local rejection blocks exactly "protection legs
 * can't be amended".
 */
describe('amendPositionTpsl: qty omitted when it cannot be read back, no local rejection', () => {
  const ref = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;
  const client = (apiKey: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey,
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  function withMock() {
    const original = globalThis.fetch;
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const ok = (data: unknown) =>
        new Response(JSON.stringify({ code: '00000', msg: 'success', data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (init?.method === 'POST') {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        return ok({ orderId: '1' });
      }
      if (path.endsWith('/account/settings'))
        return ok({ accountMode: 'unified', holdMode: 'hedge_mode' });
      if (path.endsWith('/market/instruments'))
        return ok([
          {
            symbol: 'BTCUSDT',
            priceMultiplier: '0.1',
            pricePrecision: '1',
            quantityMultiplier: '0.0001',
            quantityPrecision: '4',
            minOrderQty: '0.0001',
          },
        ]);
      throw new Error(`unexpected GET ${path}`);
    }) as unknown as typeof fetch;
    return {
      posts,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('quantity omitted → request body has no qty key; other fields sent as usual', async () => {
    const mock = withMock();
    try {
      await client('k-amend-noqty').amendPositionTpsl({
        ref,
        orderId: '148',
        takeProfit: { triggerPrice: '104105.04' },
        stopLoss: { triggerPrice: '70000' },
      });
      const post = mock.posts.find((p) =>
        p.path.endsWith('/trade/modify-strategy-order'),
      );
      expect(post).toBeDefined();
      expect(post?.body).toEqual({
        orderId: '148',
        takeProfit: '104105',
        stopLoss: '70000',
      });
      expect('qty' in (post?.body ?? {})).toBe(false);
    } finally {
      mock.restore();
    }
  });

  test('quantity given → step-validated and sent as usual', async () => {
    const mock = withMock();
    try {
      await client('k-amend-qty').amendPositionTpsl({
        ref,
        orderId: '148',
        quantity: '0.0012',
        takeProfit: { triggerPrice: '104105' },
      });
      const post = mock.posts.find((p) =>
        p.path.endsWith('/trade/modify-strategy-order'),
      );
      expect(post?.body).toEqual({
        orderId: '148',
        qty: '0.0012',
        takeProfit: '104105',
      });
    } finally {
      mock.restore();
    }
  });
});

/**
 * Field mapping for execution type (market ↔ limit). This is where Bitget
 * differs from OKX: it has separate `tpOrderType`/`slOrderType`/
 * `triggerOrderType`, and the docs note the order price field **can only be
 * changed when `=limit`** — when switching back to market, that price must
 * not be sent.
 */
describe('execution-type amend: Bitget type fields and the order price that only limit can change', () => {
  const ref = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;
  const client = (apiKey: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey,
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  function withMock() {
    const original = globalThis.fetch;
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const ok = (data: unknown) =>
        new Response(JSON.stringify({ code: '00000', msg: 'success', data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (init?.method === 'POST') {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        return ok({ orderId: '1' });
      }
      if (path.endsWith('/account/settings'))
        return ok({ accountMode: 'unified', holdMode: 'hedge_mode' });
      if (path.endsWith('/market/instruments'))
        return ok([
          {
            symbol: 'BTCUSDT',
            priceMultiplier: '0.1',
            pricePrecision: '1',
            quantityMultiplier: '0.0001',
            quantityPrecision: '4',
            minOrderQty: '0.0001',
          },
        ]);
      throw new Error(`unexpected GET ${path}`);
    }) as unknown as typeof fetch;
    return {
      posts,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }
  const bodyOf = (posts: Array<{ path: string; body: unknown }>) =>
    posts.find((p) => p.path.endsWith('/trade/modify-strategy-order'))?.body;

  test('protection leg changed to market: sends only tpOrderType, no tpLimitPrice at all', async () => {
    const mock = withMock();
    try {
      await client('k-exec-mkt').amendPositionTpsl({
        ref,
        orderId: '148',
        takeProfit: { triggerPrice: '104105', execution: 'market' },
      });
      expect(bodyOf(mock.posts)).toEqual({
        orderId: '148',
        takeProfit: '104105',
        tpOrderType: 'market',
      });
    } finally {
      mock.restore();
    }
  });

  test('protection leg changed to limit: type and order price sent together', async () => {
    const mock = withMock();
    try {
      await client('k-exec-lmt').amendPositionTpsl({
        ref,
        orderId: '148',
        stopLoss: {
          triggerPrice: '70000',
          price: '69900',
          execution: 'limit',
        },
      });
      expect(bodyOf(mock.posts)).toEqual({
        orderId: '148',
        stopLoss: '70000',
        slOrderType: 'limit',
        slLimitPrice: '69900',
      });
    } finally {
      mock.restore();
    }
  });

  test('execution type of one leg only: none of the fields of the other leg appear', async () => {
    const mock = withMock();
    try {
      await client('k-exec-one').amendPositionTpsl({
        ref,
        orderId: '148',
        takeProfit: { execution: 'market' },
      });
      const body = bodyOf(mock.posts) as Record<string, unknown>;
      expect(body).toEqual({ orderId: '148', tpOrderType: 'market' });
      for (const k of ['stopLoss', 'slOrderType', 'slLimitPrice']) {
        expect(k in body).toBe(false);
      }
    } finally {
      mock.restore();
    }
  });

  test('protection leg changed to limit without a price → rejected locally, no request sent', async () => {
    const mock = withMock();
    try {
      await expect(
        client('k-exec-bad').amendPositionTpsl({
          ref,
          orderId: '148',
          takeProfit: { execution: 'limit' },
        }),
      ).rejects.toBeInstanceOf(InvalidOrderError);
      expect(bodyOf(mock.posts)).toBeUndefined();
    } finally {
      mock.restore();
    }
  });

  test('plan order changed to market: triggerOrderType=market, triggerOrderPrice not sent', async () => {
    const mock = withMock();
    try {
      await client('k-plan-mkt').amendConditionalOrder({
        ref,
        conditionalOrderId: '148',
        quantity: '0.0012',
        execution: 'limit',
        newExecution: 'market',
      });
      expect(bodyOf(mock.posts)).toEqual({
        orderId: '148',
        qty: '0.0012',
        triggerOrderType: 'market',
      });
    } finally {
      mock.restore();
    }
  });

  test('plan order changed to limit: triggerOrderType=limit + triggerOrderPrice', async () => {
    const mock = withMock();
    try {
      await client('k-plan-lmt').amendConditionalOrder({
        ref,
        conditionalOrderId: '148',
        quantity: '0.0012',
        execution: 'market',
        newExecution: 'limit',
        newPrice: '69900',
      });
      expect(bodyOf(mock.posts)).toEqual({
        orderId: '148',
        qty: '0.0012',
        triggerOrderType: 'limit',
        triggerOrderPrice: '69900',
      });
    } finally {
      mock.restore();
    }
  });

  test('plan order changed to limit without a price → rejected locally', async () => {
    const mock = withMock();
    try {
      await expect(
        client('k-plan-bad').amendConditionalOrder({
          ref,
          conditionalOrderId: '148',
          quantity: '0.0012',
          execution: 'market',
          newExecution: 'limit',
        }),
      ).rejects.toBeInstanceOf(InvalidOrderError);
      expect(bodyOf(mock.posts)).toBeUndefined();
    } finally {
      mock.restore();
    }
  });
});

/**
 * Request shape of adjusting isolated margin (POST
 * /api/v3/account/set-margin): posSide is always long/short (net-mode
 * position rows are labeled that way too, unlike orders), the reduce action
 * is named `remove`, and the amount is passed through as is without
 * precision snapping. Reject reasons are normalized via
 * refineBitgetTradeError.
 */
describe('adjustPositionMargin: set-margin request shape and rejection reasons', () => {
  const ref = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  const client = (apiKey: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey,
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  function withMock(reject?: { code: string; msg: string }) {
    const original = globalThis.fetch;
    const calls: { url: string; body?: Record<string, string> }[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/account/settings')) {
        return new Response(
          JSON.stringify({
            code: '00000',
            msg: 'success',
            data: { accountMode: 'unified', holdMode: 'one_way_mode' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      calls.push({
        url: u,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      return new Response(
        JSON.stringify(
          reject
            ? { code: reject.code, msg: reject.msg, data: null }
            : { code: '00000', msg: 'success', data: 'success' },
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    return {
      calls,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('decrease → operation=remove, posSide and amount as is', async () => {
    const mock = withMock();
    try {
      await client('k-margin-remove').adjustPositionMargin(ref, {
        positionSide: 'short',
        type: 'reduce',
        amount: '7.25',
      });
      expect(mock.calls).toHaveLength(1);
      expect(mock.calls[0]?.url.endsWith('/api/v3/account/set-margin')).toBe(
        true,
      );
      expect(mock.calls[0]?.body).toEqual({
        category: 'USDT-FUTURES',
        symbol: 'BTCUSDT',
        posSide: 'short',
        operation: 'remove',
        amount: '7.25',
      });
    } finally {
      mock.restore();
    }
  });

  test('increase → operation=add', async () => {
    const mock = withMock();
    try {
      await client('k-margin-add').adjustPositionMargin(ref, {
        positionSide: 'long',
        type: 'add',
        amount: '100',
      });
      expect(mock.calls[0]?.body).toMatchObject({
        posSide: 'long',
        operation: 'add',
        amount: '100',
      });
    } finally {
      mock.restore();
    }
  });

  test('40801 (exceeds max transferable margin) → MARGIN_ADJUST_EXCEEDED, not insufficient balance', async () => {
    const mock = withMock({
      code: '40801',
      msg: 'Cannot exceed the maximum transferable margin amount',
    });
    try {
      const err = await client('k-margin-40801')
        .adjustPositionMargin(ref, {
          positionSide: 'long',
          type: 'reduce',
          amount: '999',
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect((err as InvalidOrderError).reason).toBe('MARGIN_ADJUST_EXCEEDED');
    } finally {
      mock.restore();
    }
  });

  test('40802 (position is zero) → POSITION_NOT_FOUND', async () => {
    const mock = withMock({
      code: '40802',
      msg: 'The position is zero and margin cannot be added',
    });
    try {
      const err = await client('k-margin-40802')
        .adjustPositionMargin(ref, {
          positionSide: 'long',
          type: 'add',
          amount: '1',
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect((err as InvalidOrderError).reason).toBe('POSITION_NOT_FOUND');
    } finally {
      mock.restore();
    }
  });
});

describe('getPerpMaxOpen: max open size by the exchange definition (#460)', () => {
  const ref = {
    exchange: 'bitget',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  const client = () =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey: 'k',
      apiSecret: 'cw==',
      passphrase: 'p',
    });

  /**
   * settings (cross 3x, isolated 20x) + max-open-available stub, recording
   * POST bodies
   */
  function withMock() {
    const original = globalThis.fetch;
    const posts: unknown[] = [];
    const json = (data: unknown) =>
      new Response(JSON.stringify({ code: '00000', msg: 'success', data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    globalThis.fetch = (async (
      url: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      if (String(url).includes('/api/v3/account/max-open-available')) {
        posts.push(JSON.parse(String(init?.body)));
        return json({
          available: '16851.44',
          maxBuyOpen: '0.5829',
          maxSellOpen: '0.5827',
        });
      }
      return json({
        accountMode: 'unified',
        symbolConfigList: [
          {
            category: 'USDT-FUTURES',
            symbol: 'BTCUSDT',
            marginMode: 'crossed',
            leverage: '3',
          },
          {
            category: 'USDT-FUTURES',
            symbol: 'BTCUSDT',
            marginMode: 'isolated',
            leverage: '20',
            longLeverage: '20',
            shortLeverage: '20',
          },
        ],
      });
    }) as typeof fetch;
    return {
      posts,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }

  test('cross with leverage matching the cross row → both sides used; market orders carry no price', async () => {
    const mock = withMock();
    try {
      const r = await client().getPerpMaxOpen(ref, {
        marginMode: 'cross',
        orderType: 'market',
        leverage: { long: 3, short: 3 },
      });
      expect(r).toEqual({ buy: '0.5829', sell: '0.5827' });
      expect(mock.posts).toEqual([
        {
          category: 'USDT-FUTURES',
          symbol: 'BTCUSDT',
          orderType: 'market',
          side: 'buy',
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('isolated never answered: the endpoint uses cross leverage and account-level equity, while isolated can only use the USDT balance (observed)', async () => {
    const mock = withMock();
    try {
      const r = await client().getPerpMaxOpen(ref, {
        marginMode: 'isolated',
        orderType: 'market',
        leverage: { long: 20, short: 20 },
      });
      expect(r).toBeUndefined();
      expect(mock.posts).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });

  test('panel leverage differs from the exchange (changed but not yet ordered) → not used; no stale-leverage numbers substituted', async () => {
    const mock = withMock();
    try {
      const r = await client().getPerpMaxOpen(ref, {
        marginMode: 'cross',
        orderType: 'limit',
        price: '80000',
        leverage: { long: 10, short: 10 },
      });
      expect(r).toBeUndefined();
      expect(mock.posts).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });
});

/**
 * Perp position mode (#562). Consumers use it to decide "is this order a
 * close": guessing net mode would exclude a hedge account's open orders as
 * offsets, and that errors nowhere. So unlike resolvePosSide's "anything not
 * hedge goes as net", unseen values and unreadable must both be undefined
 * here.
 */
describe('getPerpPositionMode', () => {
  /**
   * A different key per test: holdMode is a module-level cache bucketed by
   * key
   */
  const client = (apiKey: string) =>
    new BitgetPrivateTradingClient({
      exchange: 'bitget',
      apiKey,
      apiSecret: 'cw==',
      passphrase: 'p',
    });
  function withMock(body: unknown) {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    return {
      restore: () => {
        globalThis.fetch = original;
      },
    };
  }
  const settings = (holdMode?: string) => ({
    code: '00000',
    msg: 'success',
    data: { accountMode: 'unified', ...(holdMode ? { holdMode } : {}) },
  });

  test.each([
    ['one_way_mode', 'one_way'],
    ['hedge_mode', 'hedge'],
  ] as const)('holdMode=%s → %s', async (holdMode, want) => {
    const mock = withMock(settings(holdMode));
    try {
      expect(await client(`pm-${holdMode}`).getPerpPositionMode()).toBe(want);
    } finally {
      mock.restore();
    }
  });

  test('unseen value / missing field / read failure → undefined, not guessed as net mode', async () => {
    for (const [key, body] of [
      ['pm-unknown', settings('some_new_mode')],
      ['pm-missing', settings()],
      ['pm-error', { code: '40001', msg: 'boom', data: null }],
    ] as const) {
      const mock = withMock(body);
      try {
        expect(await client(key).getPerpPositionMode()).toBeUndefined();
      } finally {
        mock.restore();
      }
    }
  });
});
