import { beforeAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { hasBlockedPermissions } from '@hoko/schemas';
import { DEFAULT_BROKER_CODES } from '../../core/broker-code';
import {
  attemptClientOrderId,
  generateClientOrderId,
} from '../../core/client-order-id';
import {
  AuthError,
  ExchangeUnavailableError,
  InvalidOrderError,
  OrderGoneError,
  PermissionError,
} from '../../core/errors';
import type { PlaceOrderRequest } from '../../core/requests';
import {
  attachedLegUp,
  buildOkxPlaceOrderBody,
  classifyOkx50123,
  familyMultiplier,
  isOkxFundingSubType,
  isOkxOptionSettlementSubType,
  mapAccountConfigToCheck,
  mapOkxAccountMargin,
  mapOkxFill,
  mapOkxFundingBill,
  mapOkxSettlementBill,
  mapOkxTransferBill,
  mapPendingOrder,
  mapPosition,
  type OkxBillRaw,
  type OkxInstMeta,
  OkxPrivateTradingClient,
  okxAccountModeSwitchError,
  okxAlgoIsClosing,
  okxAmendRejectError,
  okxAuthHeaders,
  okxCancelRejectError,
  okxOrderGoneError,
  okxPlaceRejectError,
  okxPositionTpslLegs,
  okxResponseError,
  okxSwitchPrecheckOutcome,
  okxTpslScope,
  okxUnmatchedBlocker,
  priceTickSz,
  resetOkxModuleCachesForTest,
  resolveOkxOptionTdMode,
  roundPriceToStep,
  roundToStep,
  roundTriggerToStep,
  stripBrokerPrefix,
} from './rest-private';

describe('okxAuthHeaders', () => {
  const credentials = {
    exchange: 'okx',
    apiKey: 'key-1',
    apiSecret: 'secret-1',
    passphrase: 'pass-1',
  } as const;
  const ts = '2026-07-25T00:00:00.000Z';

  test('signature = Base64(HMAC-SHA256(ts + method + path + body)); live omits the demo header', () => {
    const path = '/api/v5/account/config';
    const headers = okxAuthHeaders(credentials, 'GET', path, '', ts);
    const expected = createHmac('sha256', 'secret-1')
      .update(`${ts}GET${path}`)
      .digest('base64');
    expect(headers['OK-ACCESS-SIGN']).toBe(expected);
    expect(headers['OK-ACCESS-KEY']).toBe('key-1');
    expect(headers['OK-ACCESS-PASSPHRASE']).toBe('pass-1');
    expect(headers['OK-ACCESS-TIMESTAMP']).toBe(ts);
    expect(headers['x-simulated-trading']).toBeUndefined();
  });

  test('simulated=true → adds x-simulated-trading: 1', () => {
    const headers = okxAuthHeaders(
      { ...credentials, simulated: true },
      'GET',
      '/api/v5/account/config',
      '',
      ts,
    );
    expect(headers['x-simulated-trading']).toBe('1');
  });
});

describe('okxResponseError', () => {
  const path = '/api/v5/account/config';

  test('success envelope → no error', () => {
    expect(
      okxResponseError(200, { code: '0', msg: '', data: [] }, path),
    ).toBeNull();
  });

  test('50101 (environment mismatch) → AuthError carrying code so the binding page can suggest switching to demo', () => {
    const err = okxResponseError(
      401,
      {
        code: '50101',
        msg: 'APIKey does not match current environment',
        data: [],
      },
      path,
    );
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).raw?.code).toBe('50101');
  });

  test('non-2xx + business code → error message carries code/msg instead of degrading to "http 4xx"', () => {
    const err = okxResponseError(
      400,
      { code: '51000', msg: 'Parameter error', data: [] },
      path,
    );
    expect(err).toBeInstanceOf(ExchangeUnavailableError);
    expect(err?.message).toContain('51000');
    expect(err?.message).toContain('Parameter error');
  });

  test('missing envelope (gateway 5xx / non-JSON) → reports only the status code', () => {
    expect(okxResponseError(502, null, path)?.message).toBe(
      `okx http 502: ${path}`,
    );
  });
});

describe('mapAccountConfigToCheck', () => {
  test('read + trade, no withdrawal, IP bound', () => {
    const check = mapAccountConfigToCheck({
      uid: '446556018520336384',
      mainUid: '446556018520336384',
      perm: 'read_only,trade',
      ip: '52.74.112.8',
    });
    expect(check).toEqual({
      valid: true,
      permissions: { read: true, trade: true, withdraw: false },
      ipWhitelisted: true,
      ipWhitelist: { entries: ['52.74.112.8'], complete: true },
      accountId: '446556018520336384',
      accountKind: 'master',
      masterAccountId: '446556018520336384',
      brokerAffiliation: 'unknown',
    });
  });

  test('uid ≠ mainUid → sub-account with parent uid surfaced; mainUid missing → no conclusion', () => {
    const sub = mapAccountConfigToCheck({
      uid: '778899',
      mainUid: '446556018520336384',
      perm: 'read_only,trade',
      ip: '',
    });
    expect(sub.accountId).toBe('778899');
    expect(sub.accountKind).toBe('sub');
    expect(sub.masterAccountId).toBe('446556018520336384');
    const unknown = mapAccountConfigToCheck({
      uid: '3',
      mainUid: '',
      perm: 'read_only',
      ip: '',
    });
    expect(unknown.accountKind).toBeUndefined();
    expect(unknown.masterAccountId).toBeUndefined();
  });

  test('withdrawal permission → withdraw=true (upper layer blocks binding)', () => {
    const check = mapAccountConfigToCheck({
      uid: '1',
      mainUid: '1',
      perm: 'read_only,withdraw,trade',
      ip: '',
    });
    expect(check.permissions.withdraw).toBe(true);
    expect(check.ipWhitelisted).toBe(false);
  });

  test('read-only key', () => {
    const check = mapAccountConfigToCheck({
      uid: '2',
      mainUid: '2',
      perm: 'read_only',
      ip: ' ',
    });
    expect(check.permissions).toEqual({
      read: true,
      trade: false,
      withdraw: false,
    });
    expect(check.ipWhitelisted).toBe(false);
  });

  // Audit L9: same basis as Bitget — unknown permission codes fail closed and
  // block, not silently ignored
  test('unknown permission code → counted in unknownScopes and blocked (fail-closed, never silently allowed)', () => {
    const check = mapAccountConfigToCheck({
      uid: '1',
      mainUid: '1',
      perm: 'read_only,trade,okx_future_scope',
      ip: '',
    });
    expect(check.unknownScopes).toEqual(['okx_future_scope']);
    expect(hasBlockedPermissions(check)).toBe(true);
  });

  test('all permission codes recognized → no unknownScopes, not blocked', () => {
    const check = mapAccountConfigToCheck({
      uid: '1',
      mainUid: '1',
      perm: 'read_only,trade',
      ip: '',
    });
    expect(check.unknownScopes).toBeUndefined();
    expect(hasBlockedPermissions(check)).toBe(false);
  });
});

describe('resolveOkxOptionTdMode', () => {
  test('spot mode (1): always cash; the cross reported by the positions endpoint is a quirk and sending it back is rejected with 51010', () => {
    expect(resolveOkxOptionTdMode('1', 'cross')).toBe('cash');
    expect(resolveOkxOptionTdMode('1', 'isolated')).toBe('cash');
    expect(resolveOkxOptionTdMode('1', undefined)).toBe('cash');
  });

  test('spot and futures mode (2): options do not accept cash; missing and cash are both corrected to isolated', () => {
    // Measured live: under acctLv=2 an option order with tdMode=cash returns
    // 51000 Parameter tdMode error
    expect(resolveOkxOptionTdMode('2', undefined)).toBe('isolated');
    expect(resolveOkxOptionTdMode('2', 'cash')).toBe('isolated');
    expect(resolveOkxOptionTdMode('2', 'isolated')).toBe('isolated');
    expect(resolveOkxOptionTdMode('2', 'cross')).toBe('cross');
  });

  test('multi-currency (3) / portfolio (4): no cash concept; cross/isolated respected, missing or cash → cross', () => {
    expect(resolveOkxOptionTdMode('3', 'isolated')).toBe('isolated');
    expect(resolveOkxOptionTdMode('3', 'cash')).toBe('cross');
    expect(resolveOkxOptionTdMode('4', undefined)).toBe('cross');
    expect(resolveOkxOptionTdMode('4', 'cross')).toBe('cross');
  });

  test('acctLv unknown (config fetch failed): caller input passed through for the downstream default or the exchange to decide', () => {
    expect(resolveOkxOptionTdMode(undefined, 'cross')).toBe('cross');
    expect(resolveOkxOptionTdMode(undefined, undefined)).toBeUndefined();
  });
});

describe('mapPosition', () => {
  /**
   * OKX perp long: net mode (posSide=net), pos in contracts, ctVal=0.01
   * BTC/contract
   */
  const swap = {
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    mgnMode: 'isolated',
    posSide: 'net',
    pos: '5',
    avgPx: '118000',
    markPx: '119000',
    upl: '50',
    lever: '10',
    liqPx: '108500.3',
    imr: '',
    margin: '59',
    uTime: '1753401600000',
  };

  test('perp net position: contracts converted to base by ctVal; isolated takes margin', () => {
    expect(mapPosition(swap, '0.01')).toEqual({
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      side: 'long',
      quantity: '0.05',
      contracts: '5',
      entryPrice: '118000',
      markPrice: '119000',
      unrealizedPnl: '50',
      leverage: 10,
      marginMode: 'isolated',
      liquidationPrice: '108500.3',
      marginUsed: '59',
      ts: 1753401600000,
    });
  });

  test('uplRatio/notionalUsd passed through; coin-margined upl converted to USD at the underlying index price', () => {
    const p = mapPosition(
      {
        ...swap,
        instType: 'OPTION',
        instId: 'BTC-USD-260731-125000-C',
        pos: '20',
        upl: '0.005',
        uplRatio: '0.125',
        notionalUsd: '23800',
        idxPx: '119000',
        ccy: 'BTC',
      },
      '0.01',
    );
    expect(p?.contracts).toBe('20');
    expect(p?.unrealizedPnlRatio).toBe('0.125');
    expect(p?.notionalUsd).toBe('23800');
    expect(p?.unrealizedPnlUsd).toBe('595.00');
  });

  test('USDT-margined (ccy=USDT) upl is USD; ccy not matching the underlying and not USD-like → no conversion', () => {
    const usd = mapPosition({ ...swap, ccy: 'USDT', upl: '50' }, '0.01');
    expect(usd?.unrealizedPnlUsd).toBe('50');
    const odd = mapPosition({ ...swap, ccy: 'ETH', idxPx: '119000' }, '0.01');
    expect(odd?.unrealizedPnlUsd).toBeUndefined();
  });

  test('net mode negative pos → short, quantity is the absolute value', () => {
    const short = mapPosition({ ...swap, pos: '-5' }, '0.01');
    expect(short?.side).toBe('short');
    expect(short?.quantity).toBe('0.05');
  });

  test('cross without margin → falls back to imr; no liquidation price (e.g. option buyer) → omitted, not 0', () => {
    const p = mapPosition(
      { ...swap, mgnMode: 'cross', margin: '', imr: '590', liqPx: '' },
      '0.01',
    );
    expect(p?.marginMode).toBe('cross');
    expect(p?.marginUsed).toBe('590');
    expect(p?.liquidationPrice).toBeUndefined();
  });

  test('breakeven price: bePx passed through; empty string / 0 → omitted (the chart then draws no breakeven line)', () => {
    expect(
      mapPosition({ ...swap, bePx: '118120.5' }, '0.01')?.breakEvenPrice,
    ).toBe('118120.5');
    expect(
      mapPosition({ ...swap, bePx: '' }, '0.01')?.breakEvenPrice,
    ).toBeUndefined();
    expect(
      mapPosition({ ...swap, bePx: '0' }, '0.01')?.breakEvenPrice,
    ).toBeUndefined();
  });

  test('option: instId to unified symbol, ctVal 0.01 → 20 contracts = 0.2 BTC', () => {
    const p = mapPosition(
      {
        ...swap,
        instType: 'OPTION',
        instId: 'BTC-USD-260731-125000-C',
        posSide: 'long',
        pos: '20',
        lever: '',
      },
      '0.01',
    );
    expect(p?.ref).toEqual({
      exchange: 'okx',
      marketType: 'option',
      symbol: 'BTC-31JUL26-125000-C',
    });
    expect(p?.quantity).toBe('0.2');
    expect(p?.side).toBe('long');
    expect(p?.leverage).toBeUndefined();
  });

  test('realized PnL: empty string treated as "not given" and omitted, not passed through as 0; USD conversion same as upl', () => {
    // The empty string is OKX's way of saying "this kind of position has no
    // such concept". `Number('')` is 0; passing it through would make the
    // panel show "this exchange didn't give it" as a hard 0.00
    expect(mapPosition({ ...swap, realizedPnl: '' }, '0.01')?.realizedPnl).toBe(
      undefined,
    );
    const usd = mapPosition(
      { ...swap, ccy: 'USDT', realizedPnl: '-1.25' },
      '0.01',
    );
    expect(usd?.realizedPnl).toBe('-1.25');
    expect(usd?.realizedPnlUsd).toBe('-1.25');
    // Coin-margined is converted at the underlying index price (same as
    // unrealizedPnlUsd)
    const coin = mapPosition(
      { ...swap, ccy: 'BTC', idxPx: '119000', realizedPnl: '0.005' },
      '0.01',
    );
    expect(coin?.realizedPnl).toBe('0.005');
    expect(coin?.realizedPnlUsd).toBe('595.00');
    // ccy doesn't match the underlying and isn't USD family → if it can't be
    // converted it isn't given (better missing than wrong)
    const odd = mapPosition(
      { ...swap, ccy: 'ETH', idxPx: '119000', realizedPnl: '0.005' },
      '0.01',
    );
    expect(odd?.realizedPnl).toBe('0.005');
    expect(odd?.realizedPnlUsd).toBeUndefined();
  });

  test('realized PnL breakdown: three parts taken per the official formula, missing ones as 0; no total → whole section omitted', () => {
    const p = mapPosition(
      {
        ...swap,
        ccy: 'USDT',
        realizedPnl: '-0.286306',
        pnl: '0',
        fee: '-0.04911',
        fundingFee: '-0.237196',
      },
      '0.01',
    );
    expect(p?.realizedPnlParts).toEqual({
      closingPnl: '0',
      funding: '-0.237196',
      fee: '-0.04911',
    });
    // OKX writes an empty string for "this position never paid funding";
    // counted as 0 rather than dropping the whole breakdown
    expect(
      mapPosition({ ...swap, realizedPnl: '-1', fundingFee: '' }, '0.01')
        ?.realizedPnlParts?.funding,
    ).toBe('0');
    // No breakdown when the total is absent: with no total to reconcile, the
    // panel would compute a fake "其他" (Other) from it
    expect(
      mapPosition({ ...swap, pnl: '5', fee: '-1' }, '0.01')?.realizedPnlParts,
    ).toBeUndefined();
  });

  test('empty positions and unsupported position types (MARGIN/FUTURES) → null for the caller to drop', () => {
    expect(mapPosition({ ...swap, pos: '0' }, '0.01')).toBeNull();
    expect(mapPosition({ ...swap, instType: 'MARGIN' }, '1')).toBeNull();
  });
});

describe('okxOrderGoneError', () => {
  const path = '/api/v5/trade/order';

  test('51603/51027 → OrderGoneError with the raw code (orders on expired instruments are no longer re-queried forever)', () => {
    for (const code of ['51603', '51027']) {
      const envelope = okxResponseError(
        200,
        { code, msg: 'Contract expired.', data: [] },
        path,
      ) as Error;
      const err = okxOrderGoneError(envelope, 'ord-1');
      expect(err).toBeInstanceOf(OrderGoneError);
      expect((err as OrderGoneError).raw?.code).toBe(code);
      expect(err.message).toContain('ord-1');
    }
  });

  test('other business codes returned as is, not misjudged as "no longer open"', () => {
    const envelope = okxResponseError(
      200,
      { code: '50011', msg: 'rate limited', data: [] },
      path,
    ) as Error;
    expect(okxOrderGoneError(envelope, 'ord-1')).toBe(envelope);
  });
});

describe('okxAmendRejectError', () => {
  test('51503 order does not exist or is complete → OrderGoneError (the panel just refreshes the list)', () => {
    const err = okxAmendRejectError({ sCode: '51503', sMsg: 'gone' });
    expect(err).toBeInstanceOf(OrderGoneError);
  });

  test('51027 instrument expired → OrderGoneError (order chasing stops instead of retrying it as a fault)', () => {
    const err = okxAmendRejectError({
      sCode: '51027',
      sMsg: 'Contract expired.',
    });
    expect(err).toBeInstanceOf(OrderGoneError);
    expect((err as OrderGoneError).raw?.code).toBe('51027');
  });

  test('price/quantity rejections reuse the place-order code table; unknown codes degrade to exchange unavailable', () => {
    const px = okxAmendRejectError({ sCode: '51006', sMsg: 'px limit' });
    expect(px).toBeInstanceOf(InvalidOrderError);
    expect((px as InvalidOrderError).reason).toBe('PRICE_OUT_OF_RANGE');
    const unknown = okxAmendRejectError({ sCode: '59999', sMsg: 'x' });
    expect(unknown).toBeInstanceOf(ExchangeUnavailableError);
  });
});

describe('mapPendingOrder', () => {
  /** OKX option resting order: sz in contracts, ctVal 0.01 BTC/contract */
  const pending = {
    instType: 'OPTION',
    instId: 'BTC-USD-260731-125000-C',
    ordId: 'ord-1',
    clOrdId: 'BRKhk123abc',
    px: '0.013',
    sz: '10',
    accFillSz: '0',
    avgPx: '',
    state: 'live',
    side: 'buy',
    ordType: 'limit',
    reduceOnly: 'false',
    cTime: '1753401600000',
    uTime: '1753401700000',
  };

  test('option resting order: contracts converted to base, Broker prefix stripped, live → open', () => {
    expect(mapPendingOrder(pending, '0.01', 'BRK')).toEqual({
      ref: {
        exchange: 'okx',
        marketType: 'option',
        symbol: 'BTC-31JUL26-125000-C',
      },
      orderId: 'ord-1',
      clientOrderId: 'hk123abc',
      side: 'buy',
      type: 'limit',
      price: '0.013',
      quantity: '0.1',
      filledQuantity: '0',
      status: 'open',
      reduceOnly: false,
      createdTs: 1753401600000,
      updatedTs: 1753401700000,
    });
  });

  test('partial fill: accFillSz also converted from contracts; avgPx surfaced only when set', () => {
    const o = mapPendingOrder(
      { ...pending, state: 'partially_filled', accFillSz: '4', avgPx: '0.012' },
      '0.01',
    );
    expect(o?.status).toBe('partiallyFilled');
    expect(o?.filledQuantity).toBe('0.04');
    expect(o?.avgFillPrice).toBe('0.012');
  });

  test('post_only/fok/ioc grouped into the limit family; market orders without px → price omitted', () => {
    expect(
      mapPendingOrder({ ...pending, ordType: 'post_only' }, '0.01')?.type,
    ).toBe('limit');
    const mkt = mapPendingOrder(
      { ...pending, ordType: 'market', px: '' },
      '0.01',
    );
    expect(mkt?.type).toBe('market');
    expect(mkt?.price).toBeUndefined();
  });

  /**
   * `algoId` names the strategy that placed the order even when Hoko never
   * gave it an algoClOrdId (a position stop set in the OKX app); the api
   * matches it to the position leg it was (empty string = not a child)
   */
  test('algoId surfaced as algoOrderId; empty string means none', () => {
    expect(
      mapPendingOrder({ ...pending, algoId: '3210987654' }, '0.01')
        ?.algoOrderId,
    ).toBe('3210987654');
    expect(
      mapPendingOrder({ ...pending, algoId: '' }, '0.01'),
    ).not.toHaveProperty('algoOrderId');
  });

  test('unsupported market types (SPOT/MARGIN) → null for the caller to drop', () => {
    expect(mapPendingOrder({ ...pending, instType: 'SPOT' }, '1')).toBeNull();
  });

  /**
   * `algoClOrdId` is **the only key for claiming exchange-placed child
   * orders** (see claim-orders.ts): `attachAlgoClOrdId` sent at placement is
   * the parent clOrdId, which the exchange backfills onto the child order on
   * trigger. The Broker prefix is stripped on the same basis as clOrdId —
   * unstripped, claiming wouldn't match the local client_order_id, and that
   * stop-loss close would forever be a fill of unknown origin from elsewhere
   * in the app.
   */
  test('algoClOrdId surfaced with the Broker prefix stripped (the key for child-order claims)', () => {
    const o = mapPendingOrder(
      { ...pending, clOrdId: '', algoClOrdId: 'BRKhkparent1' },
      '0.01',
      'BRK',
    );
    expect(o?.algoClientOrderId).toBe('hkparent1');
    // Regular orders without the field must not grow one out of nowhere
    expect(
      mapPendingOrder(pending, '0.01', 'BRK')?.algoClientOrderId,
    ).toBeUndefined();
  });

  test('category → kind: liquidation/delivery recognized; system currency conversions left empty as they are', () => {
    expect(
      mapPendingOrder({ ...pending, category: 'full_liquidation' }, '0.01')
        ?.kind,
    ).toBe('liquidation');
    expect(
      mapPendingOrder({ ...pending, category: 'delivery' }, '0.01')?.kind,
    ).toBe('delivery');
    expect(
      mapPendingOrder({ ...pending, category: 'twap' }, '0.01')?.kind,
    ).toBeUndefined();
    expect(mapPendingOrder(pending, '0.01')?.kind).toBeUndefined();
  });

  test('avgPx="0" on an unfilled order is not taken as the average fill price (audit L-O3)', () => {
    // The orders-pending response table: "成交均价。如果还没成交，系统返回 0"
    // (average fill price; returns 0 if not yet filled) — a truthiness check
    // would pass this "0" through as a valid average fill price
    expect(
      mapPendingOrder({ ...pending, avgPx: '0' }, '0.01')?.avgFillPrice,
    ).toBeUndefined();
    expect(
      mapPendingOrder({ ...pending, avgPx: '0.013' }, '0.01')?.avgFillPrice,
    ).toBe('0.013');
  });
});

describe('buildOkxPlaceOrderBody', () => {
  /** BTC coin-margined option: 1 contract = 0.01 BTC */
  const optionMeta: OkxInstMeta = {
    multiplier: '0.01',
    lotSz: '1',
    minSz: '1',
    tickSz: '0.0001',
  };
  const baseReq: PlaceOrderRequest = {
    ref: {
      exchange: 'okx',
      marketType: 'option',
      symbol: 'BTC-27MAR26-70000-C',
    },
    side: 'buy',
    type: 'limit',
    quantity: '0.05', // 5 contracts
    price: '0.0155',
    clientOrderId: 'hkabc123',
  };
  const instId = 'BTC-USD-260327-70000-C';

  /**
   * **Wiring** test for audit R4-11: priceRounding really reaches the px
   * computation. Unit-testing roundPriceToStep alone only proves the
   * function is right, not that the place body uses it.
   */
  test('priceRounding=down: a buy px is not above the price the user set', () => {
    const body = buildOkxPlaceOrderBody(
      { ...baseReq, price: '0.01556', priceRounding: 'down' },
      instId,
      optionMeta,
    );
    expect(body.px).toBe('0.0155');
  });

  test('default is still round-to-nearest (platform pricing path unaffected)', () => {
    const body = buildOkxPlaceOrderBody(
      { ...baseReq, price: '0.01556' },
      instId,
      optionMeta,
    );
    expect(body.px).toBe('0.0156');
  });

  test('#1545: every close retry generation is accepted under the 16-char broker prefix', () => {
    const base = generateClientOrderId();
    for (let n = 0; n <= 99; n++) {
      const body = buildOkxPlaceOrderBody(
        { ...baseReq, clientOrderId: attemptClientOrderId(base, n) },
        instId,
        optionMeta,
        DEFAULT_BROKER_CODES.okx,
      );
      expect(String(body.clOrdId).length).toBeLessThanOrEqual(32);
    }
  });

  test('base quantity converted to contracts, limit carries px, tdMode is cash for option buyers', () => {
    const body = buildOkxPlaceOrderBody(baseReq, instId, optionMeta);
    expect(body).toEqual({
      instId,
      tdMode: 'cash',
      side: 'buy',
      ordType: 'limit',
      sz: '5',
      px: '0.0155',
      clOrdId: 'hkabc123',
    });
  });

  test('perp hedge mode: sends only posSide, no longer reduceOnly as well', () => {
    const perpMeta: OkxInstMeta = {
      multiplier: '0.01',
      lotSz: '1',
      minSz: '1',
      tickSz: '0.1',
    };
    const perpReq: PlaceOrderRequest = {
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      side: 'sell',
      type: 'market',
      quantity: '0.05',
      clientOrderId: 'hkperp01',
      positionSide: 'long',
      reduceOnly: true,
    };
    const hedged = buildOkxPlaceOrderBody(perpReq, 'BTC-USDT-SWAP', perpMeta);
    expect(hedged.posSide).toBe('long');
    expect(hedged.reduceOnly).toBeUndefined();

    // Net mode: no posSide; reduceOnly is the only "reduce, never increase"
    // guarantee
    const { positionSide: _drop, ...netReq } = perpReq;
    const net = buildOkxPlaceOrderBody(netReq, 'BTC-USDT-SWAP', perpMeta);
    expect(net.posSide).toBeUndefined();
    expect(net.reduceOnly).toBe(true);
  });

  test('Broker Code injection: clOrdId prefix + tag on both channels; restorable on the report side', () => {
    const body = buildOkxPlaceOrderBody(baseReq, instId, optionMeta, 'brkr1');
    expect(body.clOrdId).toBe('brkr1hkabc123');
    expect(body.tag).toBe('brkr1');
    expect(stripBrokerPrefix('brkr1hkabc123', 'brkr1')).toBe('hkabc123');
    expect(stripBrokerPrefix('hkabc123', undefined)).toBe('hkabc123');
  });

  test('attached TP/SL → single-element attachAlgoOrds, trigger prices aligned in the direction of each leg', () => {
    const body = buildOkxPlaceOrderBody(
      {
        ...baseReq,
        attached: {
          takeProfit: {
            triggerPrice: '0.02015',
            source: 'last',
            execution: 'limit',
            price: '0.020149',
          },
          stopLoss: {
            triggerPrice: '0.01085',
            source: 'last',
            execution: 'market',
          },
        },
      },
      instId,
      optionMeta,
    );
    expect(body.attachAlgoOrds).toEqual([
      {
        tpTriggerPx: '0.0202', // buyer TP rounds up: ceil to 0.0001
        tpTriggerPxType: 'last',
        // Order price has no direction constraint; still nearest
        tpOrdPx: '0.0201',
        // Buyer SL rounds down: floor (nearest rounding would push the SL
        // toward the anchor)
        slTriggerPx: '0.0108',
        slTriggerPxType: 'last',
        slOrdPx: '-1', // market after trigger
        // Ownership key: the same string as the parent clOrdId; on read-back
        // the protection leg echoes it as algoClOrdId
        attachAlgoClOrdId: 'hkabc123',
      },
    ]);
  });

  test('attached-leg attachAlgoClOrdId = main order clOrdId (with Broker prefix); absent when there are no attached legs', () => {
    const withBroker = buildOkxPlaceOrderBody(
      {
        ...baseReq,
        attached: {
          stopLoss: {
            triggerPrice: '0.01085',
            source: 'last',
            execution: 'market',
          },
        },
      },
      instId,
      optionMeta,
      'brkr1',
    );
    // The prefix must be included: only after read-side stripBrokerPrefix
    // does it match the local clientOrderId
    expect(
      (withBroker.attachAlgoOrds as { attachAlgoClOrdId: string }[])[0]
        ?.attachAlgoClOrdId,
    ).toBe('brkr1hkabc123');
    expect(withBroker.clOrdId).toBe('brkr1hkabc123');

    // No attached legs: attachAlgoOrds must not appear at all (don't send the
    // exchange an empty object)
    const bare = buildOkxPlaceOrderBody(baseReq, instId, optionMeta);
    expect(bare.attachAlgoOrds).toBeUndefined();
  });

  test('quantity off the contract grid → QTY_NOT_REPRESENTABLE; below the minimum contracts → MIN_SIZE_NOT_MET', () => {
    expect(() =>
      buildOkxPlaceOrderBody(
        { ...baseReq, quantity: '0.015' },
        instId,
        optionMeta,
      ),
    ).toThrow(InvalidOrderError);
    try {
      buildOkxPlaceOrderBody(
        { ...baseReq, quantity: '0.015' },
        instId,
        optionMeta,
      );
    } catch (e) {
      expect((e as InvalidOrderError).reason).toBe('QTY_NOT_REPRESENTABLE');
    }
    try {
      buildOkxPlaceOrderBody({ ...baseReq, quantity: '0.01' }, instId, {
        ...optionMeta,
        minSz: '2',
      });
    } catch (e) {
      expect((e as InvalidOrderError).reason).toBe('MIN_SIZE_NOT_MET');
    }
  });

  test('clOrdId longer than 32 chars with the prefix → rejected (checked locally, never sent to the exchange)', () => {
    expect(() =>
      buildOkxPlaceOrderBody(
        { ...baseReq, clientOrderId: 'a'.repeat(30) },
        instId,
        optionMeta,
        'brokr',
      ),
    ).toThrow(InvalidOrderError);
  });

  test('perp defaults to cross, posSide passed through; options/spot omit posSide', () => {
    const perp = buildOkxPlaceOrderBody(
      {
        ...baseReq,
        ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
        positionSide: 'long',
        quantity: '0.05',
      },
      'BTC-USDT-SWAP',
      { multiplier: '0.01', lotSz: '1', minSz: '1', tickSz: '0.1' },
    );
    expect(perp.tdMode).toBe('cross');
    expect(perp.posSide).toBe('long');
    const option = buildOkxPlaceOrderBody(
      { ...baseReq, positionSide: 'long' },
      instId,
      optionMeta,
    );
    expect(option.posSide).toBeUndefined();
  });
});

describe('okxCancelRejectError', () => {
  test('51400/51401/51402 (filled/canceled/does not exist) → OrderGoneError with the raw code', () => {
    for (const sCode of ['51400', '51401', '51402']) {
      const err = okxCancelRejectError({ sCode, sMsg: 'order gone' });
      expect(err).toBeInstanceOf(OrderGoneError);
      expect((err as OrderGoneError).raw?.code).toBe(sCode);
    }
  });

  test('51027 (instrument expired) returned at row level is also closed out as OrderGoneError', () => {
    const err = okxCancelRejectError({
      sCode: '51027',
      sMsg: 'Contract expired.',
    });
    expect(err).toBeInstanceOf(OrderGoneError);
    expect((err as OrderGoneError).raw?.code).toBe('51027');
  });

  test('51410 (cancel already in progress) → same end state as the cancel intent, treated as success without throwing', () => {
    expect(
      okxCancelRejectError({ sCode: '51410', sMsg: 'already cancelling' }),
    ).toBeNull();
  });

  test('other business codes → ExchangeUnavailableError with code/msg in the message', () => {
    const err = okxCancelRejectError({ sCode: '50011', sMsg: 'rate limited' });
    expect(err).toBeInstanceOf(ExchangeUnavailableError);
    expect(err?.message).toContain('50011');
    expect(err?.message).toContain('rate limited');
  });
});

describe('roundToStep', () => {
  test('aligns to step and trims trailing zeros; invalid step returns the input unchanged', () => {
    expect(roundToStep('0.020149', '0.0001')).toBe('0.0201');
    expect(roundToStep('5.0000000001', '1')).toBe('5');
    expect(roundToStep('0.0155', '0')).toBe('0.0155');
  });
});

describe('classifyOkx50123 (which kind of "no permission" 50123 really is)', () => {
  test('key genuinely lacks trade permission → points to re-issuing the key', () => {
    expect(classifyOkx50123('perp', 'read_only', '2')).toBe(
      'no_trade_permission',
    );
  });

  test('trade permission + perp in spot mode → points to switching the account mode', () => {
    expect(classifyOkx50123('perp', 'read_only,trade', '1')).toBe(
      'account_mode',
    );
  });

  test('options in spot mode are not an account-mode problem (spot mode can already buy options)', () => {
    expect(classifyOkx50123('option', 'read_only,trade', '1')).toBe('unknown');
  });

  test('perp in futures mode → not attributed to account mode; stays the original auth error', () => {
    expect(classifyOkx50123('perp', 'read_only,trade', '2')).toBe('unknown');
  });

  test('account/config unreadable → always unknown, never pointing the user the wrong way', () => {
    expect(classifyOkx50123('perp', undefined, undefined)).toBe('unknown');
    expect(classifyOkx50123('perp', '', '')).toBe('unknown');
  });

  test('substrings like withdraw must not be misread as trade', () => {
    expect(classifyOkx50123('perp', 'read_only,withdraw', '2')).toBe(
      'no_trade_permission',
    );
  });
});

describe('roundTriggerToStep / attachedLegUp', () => {
  test('directional rounding: up is ceil, down is floor; values on the grid are not pushed a tier', () => {
    expect(roundTriggerToStep('120000.04', '0.1', true)).toBe('120000.1');
    expect(roundTriggerToStep('120000.04', '0.1', false)).toBe('120000');
    expect(roundTriggerToStep('120000.3', '0.1', true)).toBe('120000.3');
  });

  test('formats to the step decimals: never emits a price like "120000.100000000006" that gets rejected', () => {
    expect(roundToStep('120000.14', '0.1')).toBe('120000.1');
    expect(roundToStep('120000.4', '1')).toBe('120000');
  });

  test('long TP rounds up, SL rounds down; with reduce-only a buy closes a short so the direction flips entirely', () => {
    expect(attachedLegUp('tp', { side: 'buy' })).toBe(true);
    expect(attachedLegUp('sl', { side: 'buy' })).toBe(false);
    expect(attachedLegUp('tp', { side: 'sell' })).toBe(false);
    expect(attachedLegUp('tp', { side: 'buy', reduceOnly: true })).toBe(false);
    // Hedge mode: posSide is authoritative; no more inferring from open/close
    expect(attachedLegUp('tp', { side: 'sell', positionSide: 'long' })).toBe(
      true,
    );
  });
});

describe('okxPlaceRejectError (row-level sCode = definite rejection, never classified as "outcome unknown")', () => {
  test('mapped codes keep their attribution (51008 → INSUFFICIENT_BALANCE)', () => {
    const err = okxPlaceRejectError(
      { sCode: '51008', sMsg: 'Insufficient balance' },
      'order',
    );
    expect(err).toBeInstanceOf(InvalidOrderError);
    expect(err.reason).toBe('INSUFFICIENT_BALANCE');
    expect(err.message).toBe('okx order rejected 51008: Insufficient balance');
  });

  test('unmapped code → InvalidOrderError(UNKNOWN) with the exchange message kept, not ExchangeUnavailable', () => {
    const err = okxPlaceRejectError(
      { sCode: '59999', sMsg: 'Some new rejection' },
      'order',
    );
    expect(err).toBeInstanceOf(InvalidOrderError);
    expect(err).not.toBeInstanceOf(ExchangeUnavailableError);
    expect(err.reason).toBe('UNKNOWN');
    expect(err.message).toContain('59999');
    expect(err.message).toContain('Some new rejection');
    expect(err.raw).toEqual({ code: '59999', message: 'Some new rejection' });
  });

  test('51001 instrument does not exist → INSTRUMENT_NOT_FOUND, not mixed up with "trading suspended" 51022 (#221)', () => {
    expect(
      okxPlaceRejectError(
        { sCode: '51001', sMsg: "Instrument ID doesn't exist" },
        'order',
      ).reason,
    ).toBe('INSTRUMENT_NOT_FOUND');
    expect(
      okxPlaceRejectError(
        { sCode: '51022', sMsg: 'Instrument suspended' },
        'order',
      ).reason,
    ).toBe('INSTRUMENT_SUSPENDED');
  });

  test('plan orders use the same function, distinguished by the message prefix (algo order)', () => {
    const err = okxPlaceRejectError(
      { sCode: '51279', sMsg: 'trigger px invalid' },
      'algo order',
    );
    expect(err.message).toBe(
      'okx algo order rejected 51279: trigger px invalid',
    );
  });

  /**
   * Audit T2: 51277–51280 are one family of "trigger price on the wrong side
   * of the current price" rejections. Unmapped they fall into the unmapped
   * branch — the amend path (okxAlgoAmendRejectError) would classify them as
   * ExchangeUnavailable(502), which the frontend treats as a retryable
   * upstream failure, whereas this is a deterministic business rejection
   * with the same answer no matter how many retries.
   */
  test('51277–51280 (trigger price on the wrong side) → TRIGGER_PRICE_INVALID, not UNKNOWN', () => {
    for (const sCode of ['51277', '51278', '51279', '51280']) {
      const err = okxPlaceRejectError(
        { sCode, sMsg: 'trigger px' },
        'algo order',
      );
      expect(err.reason).toBe('TRIGGER_PRICE_INVALID');
    }
  });

  /**
   * The other half of the same family (added when checking the docs on
   * 2026-09-09): 51046–51049 are direction checks of "trigger price vs
   * **order price**", the four above are "trigger price vs last price". With
   * limit execution on attached TP/SL, the trigger price is rounded by
   * direction and the order price to the nearest step, independently; when
   * they collide after rounding, these four codes result. Unmapped, the user
   * only sees "下单被拒绝（UNKNOWN）" (order rejected (UNKNOWN)) and doesn't
   * know which price to change.
   */
  test('51046–51049 (trigger vs order price direction) → TRIGGER_PRICE_INVALID, not UNKNOWN', () => {
    for (const sCode of ['51046', '51047', '51048', '51049']) {
      const err = okxPlaceRejectError({ sCode, sMsg: 'trigger px' }, 'order');
      expect(err.reason).toBe('TRIGGER_PRICE_INVALID');
    }
  });

  /**
   * A real rejection seen live (2026-09-07, a live OKX account buying BTC
   * options): the account had never activated options trading on OKX's
   * options page. Classified as UNKNOWN, the frontend would only have
   * "下单被拒绝（UNKNOWN）" (order rejected (UNKNOWN)), while the exchange
   * had already put the only useful instruction in sMsg.
   */
  test('51198 (account not activated for options trading) → OPTION_TRADING_NOT_ACTIVATED, not UNKNOWN', () => {
    const err = okxPlaceRejectError(
      {
        sCode: '51198',
        sMsg:
          'Visit the options trading page on the app or web, then click any ' +
          'symbol on the options chain to activate trading.',
      },
      'order',
    );
    expect(err).toBeInstanceOf(InvalidOrderError);
    expect(err.reason).toBe('OPTION_TRADING_NOT_ACTIVATED');
    expect(err.message).toContain('activate trading');
  });

  test('51065 (duplicate algoClOrdId) / 51784 (duplicate open clOrdId) / 51068 (attached-leg id exists) → DUPLICATE_CLIENT_ORDER_ID triggers reconciliation', () => {
    for (const sCode of ['51065', '51784', '51068']) {
      const err = okxPlaceRejectError({ sCode, sMsg: 'dup' }, 'algo order');
      expect(err.reason).toBe('DUPLICATE_CLIENT_ORDER_ID');
    }
  });
});

/**
 * URL-dispatching fetch mock (same shape as the deribit tests); returns the
 * call log so paging cursors can be asserted
 */
function withOkxFetchMock(
  handler: (url: string, init?: RequestInit) => unknown,
): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (
    url: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const u = String(url);
    calls.push(u);
    return new Response(JSON.stringify(handler(u, init)));
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = orig;
    },
  };
}

// The contract / account-mode caches are module-level and shared with every
// other test file in the process; start this file from empty ones so a table
// another file cached (e.g. ETH-only) can't stand in for SWAP_INSTRUMENTS
beforeAll(resetOkxModuleCachesForTest);

const okxTestCredentials = {
  exchange: 'okx',
  apiKey: 'key-e2e',
  apiSecret: 'secret-e2e',
  passphrase: 'pass-e2e',
} as const;

/**
 * SWAP contract metadata identical across the table: instMetaCache is a
 * module-level cache, so every test must supply the same copy
 */
const SWAP_INSTRUMENTS = {
  code: '0',
  msg: '',
  data: [
    {
      instId: 'BTC-USDT-SWAP',
      ctVal: '0.01',
      ctMult: '1',
      lotSz: '1',
      minSz: '1',
      tickSz: '0.1',
    },
    // Inverse (coin-margined): ctVal is USD face value, not base quantity; the
    // read path must reject rather than convert
    {
      instId: 'BTC-USD-SWAP',
      ctVal: '100',
      ctMult: '1',
      ctType: 'inverse',
      lotSz: '1',
      minSz: '1',
      tickSz: '0.1',
    },
  ],
};

describe('placeOrder: attribution boundary between row-level rejection and envelope-level failure (audit M2)', () => {
  const req: PlaceOrderRequest = {
    ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-SWAP' },
    side: 'buy',
    type: 'market',
    quantity: '0.01', // ctVal 0.01 → 1 contract
    clientOrderId: 'hke2e1',
    // Given explicitly so the test doesn't also hit account/config
    positionSide: 'long',
  };

  test('HTTP 200 + unmapped data[0].sCode → definite rejection InvalidOrderError(UNKNOWN)', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return {
        code: '1',
        msg: 'All operations failed',
        data: [
          {
            ordId: '',
            clOrdId: '',
            tag: '',
            ts: '0',
            sCode: '59998',
            sMsg: 'brand-new reject reason',
          },
        ],
      };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const err = await client.placeOrder(req).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect((err as InvalidOrderError).reason).toBe('UNKNOWN');
      expect((err as InvalidOrderError).message).toContain(
        'brand-new reject reason',
      );
    } finally {
      mock.restore();
    }
  });

  test('envelope-level failure (code≠0 and empty data) is still ExchangeUnavailableError (genuinely unknown outcome)', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return { code: '50013', msg: 'System busy', data: [] };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const err = await client.placeOrder(req).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect((err as ExchangeUnavailableError).message).toContain('50013');
    } finally {
      mock.restore();
    }
  });
});

describe('open order / plan order pagination (a single 100-row page truncates silently → page by cursor)', () => {
  const pendingRow = (i: number) => ({
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    ordId: `o${i}`,
    clOrdId: '',
    px: '100',
    sz: '1',
    accFillSz: '0',
    avgPx: '',
    state: 'live',
    side: 'buy',
    ordType: 'limit',
    reduceOnly: 'false',
    cTime: '1',
    uTime: '1',
  });
  const algoRow = (i: number) => ({
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    algoId: `a${i}`,
    side: 'buy',
    sz: '1',
    triggerPx: '100',
    state: 'live',
    cTime: '1',
  });
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, k) => from + k);

  test('getOpenOrders: full pages continue (after=last row ordId); a short page ends and results are concatenated', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      const after = new URL(url).searchParams.get('after');
      const rows =
        after === null
          ? range(1, 100).map(pendingRow)
          : after === 'o100'
            ? range(101, 130).map(pendingRow)
            : [];
      return { code: '0', msg: '', data: rows };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const orders = await client.getOpenOrders('perp');
      expect(orders).toHaveLength(130);
      expect(new Set(orders.map((o) => o.orderId)).size).toBe(130);
      const pages = mock.calls.filter((u) => u.includes('orders-pending'));
      expect(pages).toHaveLength(2);
      expect(pages[0]).toContain('limit=100');
      expect(pages[0]).not.toContain('after=');
      expect(pages[1]).toContain('after=o100');
    } finally {
      mock.restore();
    }
  });

  test('getOpenConditionalOrders: same pagination, cursor is algoId', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      const after = new URL(url).searchParams.get('after');
      const rows =
        after === null
          ? range(1, 100).map(algoRow)
          : after === 'a100'
            ? range(101, 105).map(algoRow)
            : [];
      return { code: '0', msg: '', data: rows };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const orders = await client.getOpenConditionalOrders('perp');
      expect(orders).toHaveLength(105);
      const pages = mock.calls.filter((u) => u.includes('orders-algo-pending'));
      expect(pages).toHaveLength(2);
      expect(pages[1]).toContain('after=a100');
      expect(pages[1]).toContain('ordType=trigger');
    } finally {
      mock.restore();
    }
  });

  const fillRow = (i: number) => ({
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    tradeId: `t${i}`,
    ordId: `o${i}`,
    clOrdId: '',
    fillPx: '100',
    fillSz: '1',
    side: 'buy',
    execType: 'T',
    fee: '-0.01',
    feeCcy: 'USDT',
    ts: '1',
    billId: `b${i}`,
  });
  /**
   * Always a full page: the cursor keeps advancing, and only the page cap can
   * stop it
   */
  const endlessPages = (row: (i: number) => unknown) => {
    let next = 0;
    return (url: string) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      const start = next + 1;
      next += 100;
      return { code: '0', msg: '', data: range(start, next).map(row) };
    };
  };
  const collectWarns = () => {
    const warns: string[] = [];
    const logger = {
      debug() {},
      info() {},
      warn(msg: string) {
        warns.push(msg);
      },
      error() {},
    };
    return { warns, logger };
  };

  /**
   * Audit N-L1/OT-L5: how a paging run that hits the cap finishes depends on
   * the read path. Fills are an incremental history read, so a partial list
   * is usable (the rest comes back next round via since); resting orders /
   * plan orders / protection legs are full snapshot reads, where a partial
   * list is indistinguishable upstream from "that's all" — the snapshot gets
   * rebuilt wholesale (missed orders vanish from the panel), OCO groups split
   * by "not readable", protection legs shown as "unprotected" — so they must
   * throw, not warn.
   */
  test('getFills hits the hard cap (10 pages/1000 rows) → stops paging, warns and returns a partial result', async () => {
    const mock = withOkxFetchMock(endlessPages(fillRow));
    const { warns, logger } = collectWarns();
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials, {
        logger,
      });
      const fills = await client.getFills({ since: 0, type: 'perp' });
      expect(fills).toHaveLength(1000);
      expect(mock.calls.filter((u) => u.includes('/trade/fills'))).toHaveLength(
        10,
      );
      expect(warns.some((m) => m.includes('page cap'))).toBe(true);
    } finally {
      mock.restore();
    }
  });

  test('getOpenOrders hits the hard cap → throws open_orders_truncated, never returns a partial result', async () => {
    const mock = withOkxFetchMock(endlessPages(pendingRow));
    const { warns, logger } = collectWarns();
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials, {
        logger,
      });
      const err = await client.getOpenOrders('perp').catch((e) => e);
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect((err as ExchangeUnavailableError).raw?.code).toBe(
        'open_orders_truncated',
      );
      expect(
        mock.calls.filter((u) => u.includes('orders-pending')),
      ).toHaveLength(10);
      // Having thrown, it's no longer "warn and return as usual"
      expect(warns.some((m) => m.includes('page cap'))).toBe(false);
    } finally {
      mock.restore();
    }
  });

  /**
   * The official instType enum of `orders-algo-pending` is only
   * SPOT/SWAP/FUTURES/MARGIN, no OPTION; and option TP/SL is all hosted on
   * the Hoko platform side, so no option protection legs exist on the
   * exchange. Asking with an instType the docs don't have leaves the reply to
   * guesswork, and an empty result would be read by the panel as "this
   * position has no protection" — so the request isn't sent at all.
   */
  test('options: both strategy-order read endpoints return empty immediately without sending a request', async () => {
    const mock = withOkxFetchMock(() => ({ code: '0', msg: '', data: [] }));
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      expect(await client.getOpenConditionalOrders('option')).toEqual([]);
      expect(await client.getPositionTpsl('option')).toEqual([]);
      expect(
        mock.calls.filter((u) => u.includes('orders-algo-pending')),
      ).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });

  /**
   * conditional and oco in one query. Verified on demo 2026-09-09 as a union,
   * not "just the first token": after placing a conditional order, querying
   * `oco,conditional` returned it, and the reverse probe `oco,trigger`
   * returned 51000 (proving the parameter really is validated).
   */
  test('getPositionTpsl: conditional and oco merged into one request', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return { code: '0', msg: '', data: [] };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      await client.getPositionTpsl('perp');
      const calls = mock.calls.filter((u) => u.includes('orders-algo-pending'));
      expect(calls).toHaveLength(1);
      expect(decodeURIComponent(calls[0] ?? '')).toContain(
        'ordType=conditional,oco',
      );
      expect(decodeURIComponent(calls[0] ?? '')).toContain('instType=SWAP');
    } finally {
      mock.restore();
    }
  });

  test('getOpenConditionalOrders hits the hard cap → throws plan_orders_truncated', async () => {
    const mock = withOkxFetchMock(endlessPages(algoRow));
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const err = await client.getOpenConditionalOrders('perp').catch((e) => e);
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect((err as ExchangeUnavailableError).raw?.code).toBe(
        'plan_orders_truncated',
      );
    } finally {
      mock.restore();
    }
  });

  test('getPositionTpsl hits the hard cap → throws position_tpsl_truncated (same name as Bitget)', async () => {
    const mock = withOkxFetchMock(endlessPages(algoRow));
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const err = await client.getPositionTpsl('perp').catch((e) => e);
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect((err as ExchangeUnavailableError).raw?.code).toBe(
        'position_tpsl_truncated',
      );
    } finally {
      mock.restore();
    }
  });

  test('full page without a cursor (malformed field): also "possibly incomplete", snapshot reads still throw', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return {
        code: '0',
        msg: '',
        data: range(1, 100).map((i) => ({ ...pendingRow(i), ordId: '' })),
      };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const err = await client.getOpenOrders('perp').catch((e) => e);
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect((err as Error).message).toContain('cursor missing');
      // An empty after must not spin in place: only one page was fetched
      expect(
        mock.calls.filter((u) => u.includes('orders-pending')),
      ).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });
});

describe('inverse (coin-margined) contracts: read and place-order paths fail closed on the same basis', () => {
  /**
   * An inverse SWAP's ctVal is USD face value (100 for BTC-USD-SWAP), not
   * base quantity. Converting by multiplier inflates position size ~100×.
   * The place side rejects inverse contracts already; if the read side
   * converted as usual, users would see a fake number in the list that's
   * off by orders of magnitude yet looks perfectly normal.
   */
  test('inverse contract in getPositions → the whole read fails closed, no fake quantity inflated 100×', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return {
        code: '0',
        msg: '',
        data: [
          {
            instType: 'SWAP',
            instId: 'BTC-USD-SWAP',
            mgnMode: 'cross',
            posSide: 'net',
            pos: '10',
            avgPx: '100000',
            markPx: '100000',
            upl: '0',
          },
        ],
      };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      await expect(client.getPositions('perp')).rejects.toThrow(
        ExchangeUnavailableError,
      );
    } finally {
      mock.restore();
    }
  });

  test('linear contracts unaffected: USDT-margined rows in the same table convert as usual', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return {
        code: '0',
        msg: '',
        data: [
          {
            instType: 'SWAP',
            instId: 'BTC-USDT-SWAP',
            mgnMode: 'cross',
            posSide: 'net',
            pos: '10', // 10 contracts × ctVal 0.01 = 0.1 BTC
            avgPx: '100000',
            markPx: '100000',
            upl: '0',
          },
        ],
      };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const positions = await client.getPositions('perp');
      expect(positions).toHaveLength(1);
      expect(Number(positions[0]?.quantity)).toBeCloseTo(0.1, 8);
    } finally {
      mock.restore();
    }
  });
});

/**
 * OKX coin-margined option contract table: in the option context,
 * ctType=inverse only denotes the **margin currency** (coin-settled), and
 * ctVal × ctMult is still base quantity (0.01 BTC). This family (BTC-USD-*)
 * is exactly the one the product actually trades; if the read path rejected
 * inverse as "USD face value" on the perp basis, the panel couldn't sync at
 * all.
 */
const OPTION_INSTRUMENTS = {
  code: '0',
  msg: '',
  data: [
    {
      instId: 'BTC-USD-261225-100000-C',
      ctVal: '1',
      ctMult: '0.01',
      ctType: 'inverse',
      lotSz: '1',
      minSz: '1',
      tickSz: '0.0001',
    },
  ],
};

describe('coin-margined options are not "inverse contracts": the read path must convert as usual', () => {
  test('getPositions: option positions with ctType=inverse convert at 0.01 as usual, no fail-closed', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return OPTION_INSTRUMENTS;
      return {
        code: '0',
        msg: '',
        data: [
          {
            instType: 'OPTION',
            instId: 'BTC-USD-261225-100000-C',
            mgnMode: 'cash',
            posSide: 'net',
            pos: '20', // 20 contracts × 0.01 = 0.2 BTC
            avgPx: '0.05',
            markPx: '0.05',
            upl: '0',
          },
        ],
      };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const positions = await client.getPositions('option');
      expect(positions).toHaveLength(1);
      expect(Number(positions[0]?.quantity)).toBeCloseTo(0.2, 8);
    } finally {
      mock.restore();
    }
  });

  test('getOpenOrders: resting orders of the same family are not rejected by the inverse guard either', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return OPTION_INSTRUMENTS;
      return {
        code: '0',
        msg: '',
        data: [
          {
            instType: 'OPTION',
            instId: 'BTC-USD-261225-100000-C',
            ordId: 'o-1',
            clOrdId: 'hk1',
            side: 'buy',
            ordType: 'limit',
            px: '0.05',
            sz: '20',
            accFillSz: '0',
            state: 'live',
            cTime: '1756000000000',
            uTime: '1756000000000',
          },
        ],
      };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const open = await client.getOpenOrders('option');
      expect(open).toHaveLength(1);
      expect(Number(open[0]?.quantity)).toBeCloseTo(0.2, 8);
    } finally {
      mock.restore();
    }
  });
});

describe('mapOkxAccountMargin: available margin of a multi-currency account is an account-level number', () => {
  test('top-level availEq first: an account with 0 USDT detail and BTC collateral must not report 0 available', () => {
    const m = mapOkxAccountMargin({
      totalEq: '52000',
      availEq: '48000',
      details: [
        {
          ccy: 'BTC',
          eq: '0.5',
          availEq: '0.5',
          availBal: '0.5',
          frozenBal: '0',
          eqUsd: '52000',
        },
        {
          ccy: 'USDT',
          eq: '0',
          availEq: '0',
          availBal: '0',
          frozenBal: '0',
          eqUsd: '0',
        },
      ],
    });
    expect(m.available).toBe('48000');
    expect(m.equityUsd).toBe('52000');
  });

  test('single-currency mode with empty top-level availEq → falls back to the USDT detail, not 0', () => {
    const m = mapOkxAccountMargin({
      totalEq: '1000',
      availEq: '',
      details: [
        {
          ccy: 'USDT',
          eq: '1000',
          availEq: '900',
          availBal: '950',
          frozenBal: '100',
          eqUsd: '1000',
        },
      ],
    });
    expect(m.available).toBe('900');
  });

  test('empty availEq in the detail (non-margin currency) → falls back to availBal', () => {
    const m = mapOkxAccountMargin({
      details: [
        {
          ccy: 'USDT',
          eq: '10',
          availEq: '',
          availBal: '10',
          frozenBal: '0',
          eqUsd: '10',
        },
      ],
    });
    expect(m.available).toBe('10');
  });

  test('available of 0 is reported as 0 (distinct from "the exchange did not provide this figure")', () => {
    const m = mapOkxAccountMargin({ availEq: '0', details: [] });
    expect(m.available).toBe('0');
  });

  test('nothing present → available omitted, so the caller reports 0 instead of inventing a number', () => {
    const m = mapOkxAccountMargin(undefined);
    expect(m.available).toBeUndefined();
  });
});

describe('mapOkxFill', () => {
  /**
   * OKX perp fill: fillSz in contracts (BTC-USDT-SWAP is 0.01 BTC per
   * contract), negative fee is a charge
   */
  const raw = {
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    tradeId: 'trade-1',
    ordId: 'ord-1',
    clOrdId: 'hk123abc',
    fillPx: '110200.5',
    fillSz: '30',
    side: 'buy',
    execType: 'T',
    fee: '-0.66',
    feeCcy: 'USDT',
    ts: '1756180800000',
    billId: 'bill-1',
  };

  test('contracts converted to base, fee flipped to costs-positive, T → taker', () => {
    expect(mapOkxFill(raw, '0.01')).toEqual({
      ref: { exchange: 'okx', marketType: 'perp', symbol: 'BTC-USDT-PERP' },
      fillId: 'trade-1',
      orderId: 'ord-1',
      clientOrderId: 'hk123abc',
      side: 'buy',
      price: '110200.5',
      quantity: '0.3',
      fee: '0.66',
      feeCurrency: 'USDT',
      liquidity: 'taker',
      ts: 1756180800000,
    });
  });

  test('maker fee kickback (positive fee) kept negative, not flattened into a cost', () => {
    const f = mapOkxFill({ ...raw, execType: 'M', fee: '0.12' }, '0.01');
    expect(f?.liquidity).toBe('maker');
    expect(f?.fee).toBe('-0.12');
  });

  test('unsupported market types return null', () => {
    expect(mapOkxFill({ ...raw, instType: 'SPOT' }, '1')).toBeNull();
  });

  /**
   * fillIdxPx (index price at execution) is the basis for converting
   * coin-margined option PnL to USD (#774). In the docs' example it can be an
   * empty string: neither empty string nor 0 is passed through, so it isn't
   * taken as "index price 0" and converted into a 0.
   */
  test('positive fillIdxPx passed through as indexPrice; empty string and 0 are not', () => {
    expect(
      mapOkxFill({ ...raw, fillIdxPx: '27104.1' }, '0.01')?.indexPrice,
    ).toBe('27104.1');
    expect(mapOkxFill({ ...raw, fillIdxPx: '' }, '0.01')).not.toHaveProperty(
      'indexPrice',
    );
    expect(mapOkxFill({ ...raw, fillIdxPx: '0' }, '0.01')).not.toHaveProperty(
      'indexPrice',
    );
  });

  /**
   * subType is the exchange saying outright "how this fill happened". The
   * whole dimension used to be unmapped, so liquidations, ADL, expiry
   * deliveries and the user's own closes looked identical on the panel —
   * when users asked "how did my position disappear" we had no answer.
   */
  describe('subType → kind / open-close', () => {
    test.each([
      ['3', 'normal', 'open'],
      ['4', 'normal', 'open'],
      ['5', 'normal', 'close'],
      ['6', 'normal', 'close'],
      ['104', 'liquidation', 'close'],
      ['112', 'delivery', 'close'],
      ['126', 'adl', 'close'],
    ])('subType=%s → kind=%s effect=%s', (sub, kind, effect) => {
      const f = mapOkxFill({ ...raw, subType: sub }, '0.01');
      expect(f?.kind).toBe(kind as never);
      expect(f?.effect).toBe(effect as never);
    });

    /**
     * subTypes outside the table (conversion, block trades, rollover…) are
     * **left empty rather than defaulting to normal**: "unknown" and "normal
     * fill" are two different statements to the user.
     */
    test('unmapped subType and missing values are left empty, no fallback to normal', () => {
      expect(
        mapOkxFill({ ...raw, subType: '236' }, '0.01')?.kind,
      ).toBeUndefined();
      expect(mapOkxFill(raw, '0.01')?.kind).toBeUndefined();
      expect(mapOkxFill(raw, '0.01')?.effect).toBeUndefined();
    });
  });

  /**
   * `fillPnl` is this fill's realized PnL on the exchange's basis; **opening
   * fills are always "0"**. Passing that 0 through would be read on the panel
   * as "this fill's realized PnL is 0", which says something different from
   * "this fill has no realized PnL".
   */
  test('fillPnl: surfaced only when nonzero; the 0 of an opening fill is not treated as a number', () => {
    const closed = mapOkxFill({ ...raw, fillPnl: '-12.5' }, '0.01');
    expect(closed?.realizedPnl).toBe('-12.5');
    expect(closed?.realizedPnlCurrency).toBe('USDT');
    expect(
      mapOkxFill({ ...raw, fillPnl: '0' }, '0.01')?.realizedPnl,
    ).toBeUndefined();
    expect(mapOkxFill(raw, '0.01')?.realizedPnl).toBeUndefined();
  });

  test('time from fillTime, not ts (audit L-O2: the docs say ts is unsuitable for sorting)', () => {
    expect(mapOkxFill({ ...raw, fillTime: '1756180800123' }, '0.01')?.ts).toBe(
      1756180800123,
    );
    // Falls back to ts when fillTime is missing
    expect(mapOkxFill(raw, '0.01')?.ts).toBe(1756180800000);
  });

  /**
   * Regression lock: in Broker mode the on-wire clOrdId carries a prefix,
   * while local orders.client_order_id stores the pure business ID. Without
   * stripping, the clientOrderId fallback for matching fills to local orders
   * (the only matching path for ack_unknown orders without an
   * exchangeOrderId) never matches, and those fills get dropped as orders
   * from elsewhere. Same basis as mapPendingOrder / mapOkxAlgoOrder.
   */
  test('Broker prefix stripped, restoring the plain business clientOrderId', () => {
    const f = mapOkxFill({ ...raw, clOrdId: 'brkr1hk123abc' }, '0.01', 'brkr1');
    expect(f?.clientOrderId).toBe('hk123abc');
  });

  test('without brokerCode configured, clOrdId passed through as is', () => {
    expect(mapOkxFill(raw, '0.01')?.clientOrderId).toBe('hk123abc');
  });

  test('empty clOrdId → no clientOrderId field (prefix stripping never yields an empty string)', () => {
    expect(
      mapOkxFill({ ...raw, clOrdId: '' }, '0.01', 'brkr1'),
    ).not.toHaveProperty('clientOrderId');
  });
});

describe('mapOkxSettlementBill (option delivery/exercise bills → unified settlement records)', () => {
  /**
   * Field values constructed per the official docs (subType 170/171/172, sz
   * in contracts and always positive, px an exercise-related price, pnl
   * signed, ccy the booking currency) — real responses not smoke-tested; the
   * same list of assumptions as the implementation (see the OkxBillRaw
   * comment).
   */
  const raw = {
    instType: 'OPTION',
    instId: 'BTC-USD-260327-70000-C',
    billId: 'bill-settle-1',
    type: '3',
    subType: '170',
    sz: '30',
    px: '70000',
    pnl: '0.0123',
    ccy: 'BTC',
    ts: '1756281600000',
  };

  test('exercise (170): long direction, contracts converted to base by multiplier, pnl booked at raw value', () => {
    expect(mapOkxSettlementBill(raw, '0.01')).toEqual({
      symbol: 'BTC-27MAR26-70000-C',
      side: 'long',
      quantity: '0.3',
      settlementPrice: '70000',
      // px is actually the USD index price at delivery (see OkxBillRaw.px),
      // also used as the conversion rate (#774)
      indexPrice: '70000',
      pnl: '0.0123',
      pnlCurrency: 'BTC',
      exchangeRecordId: 'bill-settle-1',
      ts: 1756281600000,
      raw,
    });
  });

  test('exercised against (171) maps to short; expired worthless (172) has no determinable direction and is nulled', () => {
    expect(mapOkxSettlementBill({ ...raw, subType: '171' }, '0.01')?.side).toBe(
      'short',
    );
    const expired = mapOkxSettlementBill(
      { ...raw, subType: '172', pnl: '0' },
      '0.01',
    );
    expect(expired?.side).toBeUndefined();
    expect(expired?.pnl).toBe('0');
  });

  test('multiplier missing (expired instrument delisted): quantity nulled rather than defaulting to 1, pnl booked as usual', () => {
    const rec = mapOkxSettlementBill(raw, undefined);
    expect(rec?.quantity).toBeUndefined();
    expect(rec?.pnl).toBe('0.0123');
  });

  test('non-settlement categories (normal fills/funding fees) and non-option rows → null', () => {
    expect(mapOkxSettlementBill({ ...raw, subType: '1' }, '0.01')).toBeNull();
    expect(
      mapOkxSettlementBill(
        { ...raw, instType: 'SWAP', instId: 'BTC-USDT-SWAP' },
        '0.01',
      ),
    ).toBeNull();
  });

  test('missing-field tolerance: pnl missing/non-numeric, ts non-numeric, billId missing, bad instId → null (row skipped)', () => {
    expect(mapOkxSettlementBill({ ...raw, pnl: '' }, '0.01')).toBeNull();
    expect(mapOkxSettlementBill({ ...raw, pnl: 'abc' }, '0.01')).toBeNull();
    expect(mapOkxSettlementBill({ ...raw, ts: '' }, '0.01')).toBeNull();
    expect(mapOkxSettlementBill({ ...raw, billId: '' }, '0.01')).toBeNull();
    expect(
      mapOkxSettlementBill({ ...raw, instId: 'garbage' }, '0.01'),
    ).toBeNull();
  });

  test('missing/0 px → settlement price nulled (docs: bills do not guarantee it)', () => {
    expect(
      mapOkxSettlementBill({ ...raw, px: '' }, '0.01')?.settlementPrice,
    ).toBeUndefined();
    expect(
      mapOkxSettlementBill({ ...raw, px: '0' }, '0.01')?.settlementPrice,
    ).toBeUndefined();
  });

  test('USDC-margined family (BTC-USD_UM) symbol mapping carries the _USD prefix, same basis as fills', () => {
    const rec = mapOkxSettlementBill(
      { ...raw, instId: 'BTC-USD_UM-260327-70000-C', ccy: 'USDC' },
      '0.01',
    );
    expect(rec?.symbol).toBe('BTC_USD-27MAR26-70000-C');
    expect(rec?.pnlCurrency).toBe('USDC');
  });

  test('the category filter only accepts 170/171/172', () => {
    expect(isOkxOptionSettlementSubType('170')).toBeTrue();
    expect(isOkxOptionSettlementSubType('171')).toBeTrue();
    expect(isOkxOptionSettlementSubType('172')).toBeTrue();
    // Futures delivery, not options
    expect(isOkxOptionSettlementSubType('112')).toBeFalse();
    expect(isOkxOptionSettlementSubType('1')).toBeFalse();
  });
});

describe('getLeverage (source of the order panel default leverage)', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  test('queried by mgnMode; a single row takes lever directly', async () => {
    const mock = withOkxFetchMock(() => ({
      code: '0',
      msg: '',
      data: [
        {
          instId: 'BTC-USDT-SWAP',
          mgnMode: 'cross',
          posSide: 'net',
          lever: '7',
        },
      ],
    }));
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      expect(await client.getLeverage(ref, 'cross')).toEqual({
        // The row without posSide is the value shared by both sides
        long: 7,
        short: 7,
        perSide: false,
      });
      expect(mock.calls[0]).toContain('/api/v5/account/leverage-info');
      expect(mock.calls[0]).toContain('instId=BTC-USDT-SWAP');
      expect(mock.calls[0]).toContain('mgnMode=cross');
    } finally {
      mock.restore();
    }
  });

  test('long/short mode returns two rows → both returned as is (collapsing to one number would hide the difference in the panel)', async () => {
    const mock = withOkxFetchMock(() => ({
      code: '0',
      msg: '',
      data: [
        { mgnMode: 'isolated', posSide: 'long', lever: '20' },
        { mgnMode: 'isolated', posSide: 'short', lever: '5' },
      ],
    }));
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      expect(await client.getLeverage(ref, 'isolated')).toEqual({
        long: 20,
        short: 5,
        // When account mode can't be read (this mock's account/config returns
        // no config row), don't guess
        perSide: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('empty data (cross perp in a portfolio-margin account) → leverage omitted, caller falls back to the default', async () => {
    const mock = withOkxFetchMock(() => ({ code: '0', msg: '', data: [] }));
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      // perSide is still returned: whether sides can be set separately is the
      // account's business, unrelated to "can this contract's multiple be
      // queried"
      expect(await client.getLeverage(ref, 'cross')).toEqual({
        perSide: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('non-positive / empty-string lever → undefined, not 0 (0x would make the panel compute an infinite position)', async () => {
    const mock = withOkxFetchMock(() => ({
      code: '0',
      msg: '',
      data: [{ lever: '' }, { lever: '0' }],
    }));
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      expect(await client.getLeverage(ref, 'cross')).toEqual({
        perSide: false,
      });
    } finally {
      mock.restore();
    }
  });

  test('invalid key still throws (swallowing it would make an invalid key look like "the exchange is at default leverage")', async () => {
    const mock = withOkxFetchMock(() => ({
      code: '50111',
      msg: 'Invalid OK-ACCESS-KEY',
      data: [],
    }));
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const err = await client.getLeverage(ref, 'cross').then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AuthError);
    } finally {
      mock.restore();
    }
  });

  // Release #721 review: account/config is cached only on success, and on
  // read failure the three checks — per-side / reduce-only / reduce-only plan
  // orders — each read it again, tripling the panel's worst-case latency. All
  // three derive from one cfg
  test('account/config unreadable: called once, all three judgments omitted (no guessing)', async () => {
    const mock = withOkxFetchMock((url) =>
      url.includes('/api/v5/account/config')
        ? { code: '50001', msg: 'Service temporarily unavailable', data: [] }
        : {
            code: '0',
            msg: '',
            data: [{ mgnMode: 'isolated', posSide: 'net', lever: '3' }],
          },
    );
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      expect(await client.getLeverage(ref, 'isolated')).toEqual({
        long: 3,
        short: 3,
        perSide: false,
      });
      expect(
        mock.calls.filter((u) => u.includes('/api/v5/account/config')).length,
      ).toBe(1);
    } finally {
      mock.restore();
    }
  });
});

/**
 * Reduce-only eligibility comes back with getLeverage (the order panel uses
 * it to decide whether to show that checkbox).
 * Both gates must pass: buy/sell mode (OKX ignores the field in long/short
 * mode) + account mode is futures mode / multi-currency margin mode
 * (portfolio margin mode doesn't apply at all).
 * **If either can't be read, leave it empty** — treating it as true would
 * offer an option the exchange won't honor; treating it as false would
 * block the close path over one read glitch.
 */
describe('getLeverage: returns reduce-only eligibility', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  /**
   * account/config and leverage-info answered separately; config is a
   * module-level cache, so one key per test
   */
  function withConfigRow(row: Record<string, string>) {
    return withOkxFetchMock((url) => {
      if (String(url).includes('/api/v5/account/config')) {
        return { code: '0', msg: '', data: [row] };
      }
      return { code: '0', msg: '', data: [] };
    });
  }

  async function supported(
    key: string,
    row: Record<string, string>,
  ): Promise<boolean | undefined> {
    const mock = withConfigRow(row);
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: key,
      });
      return (await client.getLeverage(ref, 'cross')).reduceOnlySupported;
    } finally {
      mock.restore();
    }
  }

  test('buy/sell mode + futures mode → supported', async () => {
    expect(
      await supported('ro-net-lv2', { posMode: 'net_mode', acctLv: '2' }),
    ).toBe(true);
  });

  test('buy/sell mode + multi-currency margin mode → supported', async () => {
    expect(
      await supported('ro-net-lv3', { posMode: 'net_mode', acctLv: '3' }),
    ).toBe(true);
  });

  test('buy/sell mode + portfolio margin mode → not supported (docs list only futures/multi-currency)', async () => {
    expect(
      await supported('ro-net-lv4', { posMode: 'net_mode', acctLv: '4' }),
    ).toBe(false);
  });

  test('long/short mode → not supported (the exchange ignores the field; close orders are inherently reduce-only)', async () => {
    expect(
      await supported('ro-hedge-lv2', {
        posMode: 'long_short_mode',
        acctLv: '2',
      }),
    ).toBe(false);
  });

  test('posMode absent → left empty (no guessing)', async () => {
    expect(await supported('ro-nopos', { acctLv: '2' })).toBeUndefined();
  });

  test('acctLv absent → left empty (no guessing)', async () => {
    expect(await supported('ro-nolv', { posMode: 'net_mode' })).toBeUndefined();
  });
});

/**
 * Per-side leverage only holds under "isolated + long/short mode". Getting
 * posSide wrong costs both ways: omitted when needed → one write also
 * changes the multiple the user set on the other side; sent when not
 * needed → OKX returns 51000 outright (set-leverage doesn't accept the
 * parameter at all under cross and buy/sell mode).
 */
describe('setLeverage: posSide sent only under isolated + long/short mode', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;
  /**
   * A key separate from other tests: posMode is a module-level cache bucketed
   * by apiKey
   */
  const creds = { ...okxTestCredentials, apiKey: 'key-perside' };

  /**
   * account/config and set-leverage share one response: the former reads
   * posMode, the latter sCode
   */
  function mockHedge() {
    const bodies: Record<string, string>[] = [];
    const mock = withOkxFetchMock((_u, init) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return {
        code: '0',
        msg: '',
        data: [{ posMode: 'long_short_mode', acctLv: '2', sCode: '0' }],
      };
    });
    return { bodies, mock };
  }

  test('one side named → writes only that side (the other side kept as is)', async () => {
    const { bodies, mock } = mockHedge();
    try {
      const client = new OkxPrivateTradingClient(creds);
      await client.setLeverage(ref, 20, 'isolated', 'long');
      expect(bodies).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          lever: '20',
          mgnMode: 'isolated',
          posSide: 'long',
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('no side named → writes each side once (how the mandatory pre-order call uses it)', async () => {
    const { bodies, mock } = mockHedge();
    try {
      const client = new OkxPrivateTradingClient(creds);
      await client.setLeverage(ref, 7, 'isolated');
      expect(bodies.map((b) => b.posSide)).toEqual(['long', 'short']);
    } finally {
      mock.restore();
    }
  });

  test('cross: posSide dropped (OKX rejects it as a parameter error)', async () => {
    const { bodies, mock } = mockHedge();
    try {
      const client = new OkxPrivateTradingClient(creds);
      await client.setLeverage(ref, 7, 'cross', 'short');
      expect(bodies).toEqual([
        { instId: 'BTC-USDT-SWAP', lever: '7', mgnMode: 'cross' },
      ]);
    } finally {
      mock.restore();
    }
  });
});

/**
 * Set-leverage runs **before** placing and is the first write on this path
 * to hit the exchange — read-only keys and spot mode both get stopped here
 * by 50123 first. 50123 comes back as HTTP 401; by the generic rule it
 * would become AuthError and then be collapsed upstream into "杠杆设置未生效"
 * (leverage not applied): the only information that lets the user help
 * themselves (grant permission / switch account mode) vanishes, leaving
 * only a misleading message about leverage.
 * Attribution must land at this step; doing it in placeOrder is too late.
 */
describe('setLeverage: 50123 attribution (same as the place-order path)', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-SWAP',
  } as const;
  const reject50123 = {
    code: '50123',
    msg: 'This API Key does not have trading permission for the Crypto',
    data: [],
  };

  /**
   * acctLv and perm have module-level caches (bucketed by apiKey); switch keys
   * per test so they don't bleed into each other
   */
  const credsWith = (apiKey: string) => ({
    ...okxTestCredentials,
    apiKey,
  });

  test('trade permission + spot mode → ACCOUNT_MODE_UNSUPPORTED (points to switching the account mode)', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/account/config')) {
        return {
          code: '0',
          msg: '',
          data: [{ acctLv: '1', posMode: 'net_mode', perm: 'read_only,trade' }],
        };
      }
      return reject50123;
    });
    try {
      const client = new OkxPrivateTradingClient(credsWith('key-lev-mode'));
      const err = await client.setLeverage(ref, 10, 'cross').then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect((err as InvalidOrderError).reason).toBe(
        'ACCOUNT_MODE_UNSUPPORTED',
      );
    } finally {
      mock.restore();
    }
  });

  test('key without trade permission → PermissionError (points to enabling the permission, not rebinding)', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/account/config')) {
        return {
          code: '0',
          msg: '',
          data: [{ acctLv: '2', posMode: 'net_mode', perm: 'read_only' }],
        };
      }
      return reject50123;
    });
    try {
      const client = new OkxPrivateTradingClient(credsWith('key-lev-perm'));
      const err = await client.setLeverage(ref, 10, 'cross').then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(PermissionError);
    } finally {
      mock.restore();
    }
  });

  /**
   * Envelope-level failures other than 50123 must not be attributed in
   * passing: those are genuinely "not set, cause unknown"
   */
  test('other envelope-level failures are still ExchangeUnavailableError', async () => {
    const mock = withOkxFetchMock(() => ({
      code: '50013',
      msg: 'System busy',
      data: [],
    }));
    try {
      const client = new OkxPrivateTradingClient(credsWith('key-lev-busy'));
      const err = await client.setLeverage(ref, 10, 'cross').then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect((err as ExchangeUnavailableError).message).toContain('50013');
    } finally {
      mock.restore();
    }
  });
});

describe('funding fee history (bill subType 173/174)', () => {
  const bill = (over: Partial<OkxBillRaw> = {}): OkxBillRaw => ({
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    billId: 'b1',
    type: '8',
    subType: '173',
    sz: '1',
    px: '',
    pnl: '-0.42',
    ccy: 'USDT',
    ts: '1730000000000',
    ...over,
  });

  test('the category filter only accepts 173/174 (both paid and received)', () => {
    expect(isOkxFundingSubType('173')).toBeTrue();
    expect(isOkxFundingSubType('174')).toBeTrue();
    expect(isOkxFundingSubType('172')).toBeFalse(); // option expired OTM
    expect(isOkxFundingSubType('1')).toBeFalse();
  });

  test('signed amount passed through as is: negative = we paid', () => {
    const r = mapOkxFundingBill(bill());
    expect(r?.amount).toBe('-0.42');
    expect(r?.currency).toBe('USDT');
    expect(r?.ref.symbol).toBe('BTC-USDT-PERP');
    expect(r?.ts).toBe(1730000000000);
  });

  test('funding received by a short (positive) is not flattened to an absolute value', () => {
    expect(
      mapOkxFundingBill(bill({ subType: '174', pnl: '0.31' }))?.amount,
    ).toBe('0.31');
  });

  /**
   * Regression lock (measured 2026-09-09): based on the docs, the audit once
   * proposed "the amount should be balChg; pnl is only backed by
   * subType=173", while in real payloads **balChg on funding rows is always
   * "0"** (19/19 rows on smoke-okx-master; the other 81 rows of the same
   * batch had non-zero balChg). Switching to balChg would record the whole
   * funding ledger as 0.
   */
  test('amount from pnl; balChg is always 0 on funding rows — do not switch to balChg', () => {
    expect(
      mapOkxFundingBill(
        bill({ pnl: '-0.010452', balChg: '0.0000000000000000' }),
      )?.amount,
    ).toBe('-0.010452');
  });

  test.each([
    ['非资金费类目', { subType: '1' }],
    ['空 billId', { billId: '' }],
    ['空 ts', { ts: '' }],
    ['空 instId', { instId: '' }],
    ['金额不是数字', { pnl: 'x' }],
  ])('%s → null (better one row short than a fabricated one)', (_l, over) => {
    expect(mapOkxFundingBill(bill(over))).toBeNull();
  });
});

describe('transfer ledger (#230: bill type 1 / 12)', () => {
  // Real bills from demo 028abcd5 on 2026-10-06 (only the fields mapping uses)
  const bill = (over: Partial<OkxBillRaw> = {}): OkxBillRaw => ({
    instType: '',
    instId: '',
    billId: '3887394743459893248',
    type: '1',
    subType: '11',
    sz: '5000',
    px: '',
    pnl: '',
    balChg: '5000',
    ccy: 'USDT',
    ts: '1788355791392',
    ...over,
  });

  test('transfer in: amount from balChg (pnl is an empty string on transfer rows)', () => {
    expect(mapOkxTransferBill(bill())).toEqual({
      recordId: '3887394743459893248',
      amount: '5000',
      currency: 'USDT',
      ts: 1788355791392,
    });
  });

  test('transfers out keep the minus sign; non-stablecoins keep their currency as is, USD conversion is up to the caller', () => {
    expect(
      mapOkxTransferBill(bill({ subType: '12', balChg: '-1', ccy: 'ETH' })),
    ).toMatchObject({ amount: '-1', currency: 'ETH' });
  });

  test('trading-bot and copy-trading transfers are also principal moves', () => {
    for (const subType of ['202', '200', '284', '287']) {
      expect(mapOkxTransferBill(bill({ subType }))).not.toBeNull();
    }
  });

  test.each([
    ['赚币利息（收益，属于盈亏）', { subType: '381' }],
    ['质押奖励', { subType: '392' }],
    ['分润', { subType: '269', type: '12' }],
    ['系统换币', { subType: '118', type: '11' }],
    ['资金费', { subType: '173', type: '8' }],
  ])('%s → not a transfer', (_l, over) => {
    expect(mapOkxTransferBill(bill(over))).toBeNull();
  });

  test.each([
    ['空 billId', { billId: '' }],
    ['空 ts', { ts: '' }],
    ['空金额', { balChg: '' }],
    ['金额为 0', { balChg: '0' }],
    ['空币种', { ccy: '' }],
  ])('%s → null', (_l, over) => {
    expect(mapOkxTransferBill(bill(over))).toBeNull();
  });
});

describe('okxPositionTpslLegs (position-level protection legs: both top-level and attachAlgoOrds are recognized)', () => {
  test('top-level fields: one leg each, sharing one algoId (canceling an oco cancels the whole order)', () => {
    const legs = okxPositionTpslLegs(
      {
        tpTriggerPx: '130000',
        tpOrdPx: '-1',
        tpTriggerPxType: 'mark',
        slTriggerPx: '110000',
        slOrdPx: '109000',
        slTriggerPxType: 'last',
      },
      'algo-1',
      '0.5',
    );
    expect(legs).toEqual([
      {
        leg: 'takeProfit',
        orderId: 'algo-1',
        triggerPrice: '130000',
        source: 'mark',
        execution: 'market',
        quantity: '0.5',
      },
      {
        leg: 'stopLoss',
        orderId: 'algo-1',
        triggerPrice: '110000',
        source: 'last',
        execution: 'limit',
        orderPrice: '109000',
        quantity: '0.5',
      },
    ]);
  });

  test('legs echoed only in attachAlgoOrds are also recognized; reading only the top level would make protection legs vanish', () => {
    const legs = okxPositionTpslLegs(
      { attachAlgoOrds: [{ slTriggerPx: '99000', slTriggerPxType: 'mark' }] },
      'algo-2',
      undefined,
    );
    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({ leg: 'stopLoss', triggerPrice: '99000' });
    // Quantity omitted when the multiplier is unavailable, not faked (same
    // basis as audit M4)
    expect(legs[0]).not.toHaveProperty('quantity');
  });

  test('no legs at all → empty array (the caller skips it instead of creating an empty protection group)', () => {
    expect(okxPositionTpslLegs({}, 'algo-3', '1')).toEqual([]);
  });

  test('algoClOrdId set on every leg (the ownership key); otherwise the whole field is omitted', () => {
    const [tp, sl] = okxPositionTpslLegs(
      {
        tpTriggerPx: '130000',
        tpTriggerPxType: 'mark',
        slTriggerPx: '110000',
        slTriggerPxType: 'mark',
      },
      'algo-4',
      '0.5',
      'hkabc123',
    );
    // One oco order, two legs, same owning order
    expect(tp).toMatchObject({ clientOrderId: 'hkabc123' });
    expect(sl).toMatchObject({ clientOrderId: 'hkabc123' });

    // Legs placed elsewhere lack this value: absent = ownership unknown, never
    // written as an empty string (an empty string would be matched as a real
    // clientOrderId)
    const [anon] = okxPositionTpslLegs(
      { slTriggerPx: '110000', slTriggerPxType: 'mark' },
      'algo-5',
      undefined,
    );
    expect(anon).not.toHaveProperty('clientOrderId');
  });

  test('order time and paused flag set on every leg (facts of the one order both legs share)', () => {
    const [tp, sl] = okxPositionTpslLegs(
      {
        tpTriggerPx: '130000',
        tpTriggerPxType: 'mark',
        slTriggerPx: '110000',
        slTriggerPxType: 'mark',
      },
      'algo-6',
      '0.5',
      undefined,
      { createdTs: 1_787_988_630_230, paused: true },
    );
    expect(tp).toMatchObject({ createdTs: 1_787_988_630_230, paused: true });
    expect(sl).toMatchObject({ createdTs: 1_787_988_630_230, paused: true });
  });

  test('no time given / not paused → both fields omitted (the panel shows "—" rather than local time)', () => {
    const [leg] = okxPositionTpslLegs(
      { slTriggerPx: '110000', slTriggerPxType: 'mark' },
      'algo-7',
      undefined,
      undefined,
      { paused: false },
    );
    expect(leg).not.toHaveProperty('createdTs');
    expect(leg).not.toHaveProperty('paused');
  });

  test('scope set on every leg; omitted when not given (omitted means unknown)', () => {
    const [tp, sl] = okxPositionTpslLegs(
      {
        tpTriggerPx: '130000',
        tpTriggerPxType: 'mark',
        slTriggerPx: '110000',
        slTriggerPxType: 'mark',
      },
      'algo-8',
      '0.5',
      undefined,
      { scope: 'order' },
    );
    expect(tp?.scope).toBe('order');
    expect(sl?.scope).toBe('order');
    const [anon] = okxPositionTpslLegs(
      { slTriggerPx: '110000', slTriggerPxType: 'mark' },
      'algo-9',
      undefined,
    );
    expect(anon).not.toHaveProperty('scope');
  });
});

/**
 * Per-order / whole-position (#1016). Demo read-back 2026-10-16
 * (probe-okx-close-fraction-readback.ts): a whole-position oco is `sz=""`,
 * `closeFraction="1"`; a size-based conditional is `sz="0.01"`,
 * `closeFraction=""`; the oco after an attached order fills is the same as
 * size-based (§8.1).
 */
describe('okxTpslScope (misjudgments may only err toward blocking more)', () => {
  test.each([
    ['整仓 oco 实测形状', { sz: '', closeFraction: '1' }, 'position'],
    ['按量 / 随单附带实测形状', { sz: '0.01', closeFraction: '' }, 'order'],
    // long_short_mode reads back the same shape (2026-10-16, one order each
    // for long and short)
    ['开平仓模式整仓 oco', { sz: '', closeFraction: '1' }, 'position'],
    ['开平仓模式随单附带 oco', { sz: '0.01', closeFraction: '' }, 'order'],
    ['closeFraction 缺字段、有 sz', { sz: '1' }, 'order'],
    // Docs orders-algo-history example: a whole-position order also echoes sz
    // on read-back — must not be reported as per-order because of it
    [
      '整仓且回显 sz（文档示例）',
      { sz: '100', closeFraction: '1' },
      'position',
    ],
    ['两个都空', { sz: '', closeFraction: '' }, 'unknown'],
    ['sz 为 0', { sz: '0' }, 'unknown'],
    ['closeFraction 读不懂', { sz: '1', closeFraction: 'x' }, 'unknown'],
    ['closeFraction 为 0', { sz: '1', closeFraction: '0' }, 'unknown'],
  ] as const)('%s → %s', (_l, raw, want) => {
    expect(okxTpslScope(raw)).toBe(want);
  });
});

/**
 * Audit R4-11: directional alignment of order prices.
 *
 * Nearest rounding can push the order price **beyond the boundary** the user
 * gave — half a tick up on a buy is "filled above the cap I set". The whole
 * point of a limit order is that number, so user-typed limit prices always
 * floor for buys / ceil for sells; platform-chosen opposite prices stay
 * nearest (pushing toward the conservative side would leave them
 * unfilled).
 */
describe('roundPriceToStep: user limit price does not cross its bound', () => {
  test('default is identical to round-to-nearest (platform pricing path unaffected)', () => {
    expect(roundPriceToStep('100.06', '0.1')).toBe(
      roundToStep('100.06', '0.1'),
    );
    expect(roundPriceToStep('100.06', '0.1', 'nearest')).toBe('100.1');
  });

  test('buy rounds down: never above the price the user set', () => {
    expect(roundPriceToStep('100.06', '0.1', 'down')).toBe('100');
    expect(roundPriceToStep('100.19', '0.1', 'down')).toBe('100.1');
  });

  test('sell rounds up: never below the price the user set', () => {
    expect(roundPriceToStep('100.04', '0.1', 'up')).toBe('100.1');
    expect(roundPriceToStep('100.11', '0.1', 'up')).toBe('100.2');
  });

  test('a price already on the grid is not pushed away (float noise must not push it a tier)', () => {
    expect(roundPriceToStep('100.1', '0.1', 'up')).toBe('100.1');
    expect(roundPriceToStep('100.1', '0.1', 'down')).toBe('100.1');
    expect(roundPriceToStep('0.3', '0.1', 'up')).toBe('0.3');
  });

  test('invalid step returns the input unchanged', () => {
    expect(roundPriceToStep('100.06', '0', 'down')).toBe('100.06');
  });
});

describe('account mode switch: the precheck answer is in the response body, not in an error', () => {
  test('sCode=1 + unmatchedInfoCheck → cannot switch (observed: holding isolated option positions)', () => {
    expect(
      okxSwitchPrecheckOutcome({
        sCode: '1',
        unmatchedInfoCheck: [
          { type: 'isolated_option', posList: ['386…488', '386…112'] },
        ],
      }),
    ).toEqual({
      switchable: false,
      reason: 'precheck sCode=1 unmatched=isolated_option',
      codes: ['option_positions'],
    });
  });

  test('multiple unmatched types: grouped by user action, deduplicated, in a fixed order (#218)', () => {
    expect(
      okxSwitchPrecheckOutcome({
        sCode: '1',
        unmatchedInfoCheck: [
          { type: 'repay_borrowings' },
          { type: 'pending_algos' },
          { type: 'pending_orders' },
          { type: 'something_new_from_okx' },
        ],
      }).codes,
    ).toEqual(['open_orders', 'borrowings', 'other']);
  });

  test('every unmatched type listed in the docs has a group; anything else is other', () => {
    const expected: Record<string, string> = {
      pending_orders: 'open_orders',
      pending_algos: 'open_orders',
      isolated_option: 'option_positions',
      cross_option_buyer: 'option_positions',
      all_positions: 'positions',
      isolated_contract: 'positions',
      growth_fund: 'positions',
      repay_borrowings: 'borrowings',
      isolated_margin: 'borrowings',
      cross_margin: 'borrowings',
      spot_lead_copy_only_simple_single: 'copy_trading',
      stop_spot_custom: 'copy_trading',
      stop_futures_custom: 'copy_trading',
      lead_portfolio: 'copy_trading',
      futures_smart_sync: 'copy_trading',
      compliance_restriction: 'compliance',
      compliance_kyc2: 'compliance',
      asset_validation: 'other',
      contract_long_short: 'other',
    };
    for (const [type, code] of Object.entries(expected)) {
      expect([type, okxUnmatchedBlocker(type)]).toEqual([type, code]);
    }
  });

  test('sCode=0 → can switch', () => {
    expect(
      okxSwitchPrecheckOutcome({ sCode: '0', unmatchedInfoCheck: [] }),
    ).toEqual({ switchable: true });
  });

  /**
   * With no row / no sCode it stays fail-open: if it really can't,
   * set-account-level will still reject
   */
  test('missing row or sCode → stays switchable (fail-open)', () => {
    expect(okxSwitchPrecheckOutcome(undefined)).toEqual({ switchable: true });
    expect(okxSwitchPrecheckOutcome({})).toEqual({ switchable: true });
  });

  test('sCode≠0 without unmatchedInfoCheck → still cannot switch; raw text carries only sCode', () => {
    expect(okxSwitchPrecheckOutcome({ sCode: '2' })).toEqual({
      switchable: false,
      reason: 'precheck sCode=2',
      codes: ['other'],
    });
  });

  test('getTradingEligibility reports switchable=false accordingly (previously always true)', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/account/config')) {
        return {
          code: '0',
          msg: '',
          data: [{ acctLv: '1', posMode: 'net_mode', perm: 'read_only,trade' }],
        };
      }
      if (url.includes('set-account-switch-precheck')) {
        return {
          code: '0',
          msg: '',
          data: [
            {
              sCode: '1',
              unmatchedInfoCheck: [{ type: 'isolated_option', posList: ['1'] }],
            },
          ],
        };
      }
      return { code: '0', msg: '', data: [] };
    });
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-switch-precheck',
      });
      expect(await client.getTradingEligibility('perp')).toEqual({
        eligible: false,
        mode: '现货模式',
        switchable: false,
        blockedReason: 'precheck sCode=1 unmatched=isolated_option',
        blockedCodes: ['option_positions'],
      });
    } finally {
      mock.restore();
    }
  });

  test('precheck returns 51070 directly (upgrade requirements not met) → blockedCodes=not_eligible', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/account/config')) {
        return {
          code: '0',
          msg: '',
          data: [{ acctLv: '1', posMode: 'net_mode', perm: 'read_only,trade' }],
        };
      }
      if (url.includes('set-account-switch-precheck')) {
        return { code: '51070', msg: 'not eligible', data: [] };
      }
      return { code: '0', msg: '', data: [] };
    });
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-switch-precheck-51070',
      });
      const e = await client.getTradingEligibility('perp');
      expect(e.switchable).toBe(false);
      expect(e.blockedCodes).toEqual(['not_eligible']);
    } finally {
      mock.restore();
    }
  });
});

/**
 * Options are a separate gate: when the account has never activated options
 * trading on OKX's options page, every option order is rejected with 51198
 * (has happened live). The check is account/config's `opAuth`.
 */
describe('options trading eligibility (opAuth)', () => {
  const withConfig = (cfg: Record<string, string>) =>
    withOkxFetchMock((url) =>
      url.includes('/api/v5/account/config')
        ? { code: '0', msg: '', data: [cfg] }
        : { code: '0', msg: '', data: [] },
    );

  test("opAuth='0' → not eligible, and switchable=false (no API to activate options)", async () => {
    const mock = withConfig({ acctLv: '2', posMode: 'net_mode', opAuth: '0' });
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-opauth-off',
      });
      expect(await client.getTradingEligibility('option')).toEqual({
        eligible: false,
        switchable: false,
      });
    } finally {
      mock.restore();
    }
  });

  /**
   * fail-open is the only acceptable default for this gate: we have no
   * account to reproduce the '0' side, and treating "not read" as ineligible
   * too would lock users' order panels on an unverified check.
   */
  test("opAuth='1' / field missing / config unreadable → always allowed", async () => {
    const cases: Record<string, string>[] = [
      { acctLv: '2', posMode: 'net_mode', opAuth: '1' },
      { acctLv: '1', posMode: 'net_mode' }, // field missing
    ];
    for (const cfg of cases) {
      const mock = withConfig(cfg);
      try {
        const client = new OkxPrivateTradingClient({
          ...okxTestCredentials,
          apiKey: `key-opauth-${cfg.opAuth ?? 'absent'}`,
        });
        expect(await client.getTradingEligibility('option')).toEqual({
          eligible: true,
        });
      } finally {
        mock.restore();
      }
    }
    // Whole config unreadable (gateway 5xx)
    const mock = withOkxFetchMock(() => ({ code: '1', msg: 'boom', data: [] }));
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-opauth-unreadable',
      });
      expect(await client.getTradingEligibility('option')).toEqual({
        eligible: true,
      });
    } finally {
      mock.restore();
    }
  });

  /**
   * Regression test: accountConfig's cache-hit branch is **a separate
   * return**, which early on only carried acctLv / posMode / perm. Missing
   * opAuth there, eligibility never gets a value during the 5-minute cache
   * lifetime, and the gate only works on the single cold-cache call.
   */
  test('opAuth must also come back on a cache hit (otherwise this gate only works on a cold start)', async () => {
    const client = new OkxPrivateTradingClient({
      ...okxTestCredentials,
      apiKey: 'key-opauth-cached',
    });
    // First call: really hit config once, feeding acctLv / posMode / opAuth
    // into the cache
    const first = withConfig({ acctLv: '2', posMode: 'net_mode', opAuth: '0' });
    try {
      expect(await client.getTradingEligibility('option')).toEqual({
        eligible: false,
        switchable: false,
      });
    } finally {
      first.restore();
    }
    // Second call: switch to a response **without opAuth**. If the cache
    // branch dropped opAuth, this would become eligible:true — whereas the
    // real behavior is not sending this request again at all
    const second = withConfig({ acctLv: '2', posMode: 'net_mode' });
    try {
      expect(await client.getTradingEligibility('option')).toEqual({
        eligible: false,
        switchable: false,
      });
      expect(second.calls).toHaveLength(0);
    } finally {
      second.restore();
    }
  });
});

describe('account mode switch: a business rejection is not an upstream fault', () => {
  test('59134 (close unsupported positions first) → InvalidOrderError + normalized reason', () => {
    const err = okxAccountModeSwitchError(
      new ExchangeUnavailableError(
        'okx',
        'okx api error 59134: Failed to apply settings. Close all unsupported positions.',
        { code: '59134', message: 'Close all unsupported positions.' },
      ),
    );
    expect(err).toBeInstanceOf(InvalidOrderError);
    expect((err as InvalidOrderError).reason).toBe(
      'ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP',
    );
  });

  test('51070 (switch conditions not met) → a different reason (different user action)', () => {
    const err = okxAccountModeSwitchError(
      new ExchangeUnavailableError('okx', 'okx api error 51070: …', {
        code: '51070',
        message: '…',
      }),
    );
    expect((err as InvalidOrderError).reason).toBe(
      'ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE',
    );
  });

  test('genuine upstream faults returned as is (still 502)', () => {
    const raw = new ExchangeUnavailableError('okx', 'okx http 502: /path');
    expect(okxAccountModeSwitchError(raw)).toBe(raw);
  });

  test('switchAccountMode end to end: 59134 throws InvalidOrderError', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/account/config')) {
        return {
          code: '0',
          msg: '',
          data: [{ acctLv: '1', posMode: 'net_mode', perm: 'read_only,trade' }],
        };
      }
      return {
        code: '59134',
        msg: 'Failed to apply settings. Close all unsupported positions.',
        data: [],
      };
    });
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-switch-59134',
      });
      const err = await client.switchAccountMode('perp').then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect((err as InvalidOrderError).reason).toBe(
        'ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP',
      );
    } finally {
      mock.restore();
    }
  });
});

/**
 * Audit M2 (2026-09-02): `getPositionTpsl` pulls all live oco|conditional
 * rows and previously made no open/close judgment — a **breakout add-on**
 * order the user placed in the OKX app (same order type) would be mapped to
 * that position's stop-loss leg; on trigger it adds instead of closing, and
 * on the panel it looks just like a raised stop-loss.
 */
describe('okxAlgoIsClosing (protection leg vs entry order)', () => {
  test('hedge mode: only sell/long and buy/short are closing pairs', () => {
    expect(okxAlgoIsClosing({ side: 'sell', posSide: 'long' })).toBe(true);
    expect(okxAlgoIsClosing({ side: 'buy', posSide: 'short' })).toBe(true);
    // A buy on a long position = adding to it, not a protection leg
    expect(okxAlgoIsClosing({ side: 'buy', posSide: 'long' })).toBe(false);
    expect(okxAlgoIsClosing({ side: 'sell', posSide: 'short' })).toBe(false);
  });

  test('net mode: only reduceOnly=true counts', () => {
    expect(okxAlgoIsClosing({ side: 'sell', reduceOnly: 'true' })).toBe(true);
    expect(okxAlgoIsClosing({ side: 'sell', reduceOnly: 'false' })).toBe(false);
    expect(
      okxAlgoIsClosing({ side: 'buy', posSide: 'net', reduceOnly: 'false' }),
    ).toBe(false);
  });

  test('upstream omits the reduceOnly field: allowed (fail-open, back to the pre-change behavior)', () => {
    // Dropping real protection legs wholesale = the panel shows "unprotected",
    // far more dangerous than letting one entry order through
    expect(okxAlgoIsClosing({ side: 'sell' })).toBe(true);
  });

  test('reduceOnly is an empty string: same as missing, allowed', () => {
    // OKX conventionally returns "" for inapplicable / unset fields rather
    // than omitting the key; accepting only undefined would silently drop such
    // real protection legs as entry orders — exactly the false-report
    // direction the previous test guards against
    expect(okxAlgoIsClosing({ side: 'sell', reduceOnly: '' })).toBe(true);
    expect(
      okxAlgoIsClosing({ side: 'buy', posSide: 'net', reduceOnly: '' }),
    ).toBe(true);
  });
});

describe('mapOkxAlgoState', () => {
  test('terminal state mapping: live family / effective family / canceled / everything else unknown', async () => {
    const { mapOkxAlgoState } = await import('./rest-private');
    expect(mapOkxAlgoState('live')).toBe('live');
    expect(mapOkxAlgoState('pause')).toBe('live');
    expect(mapOkxAlgoState('partially_effective')).toBe('live');
    expect(mapOkxAlgoState('effective')).toBe('triggered');
    expect(mapOkxAlgoState('partially_failed')).toBe('triggered');
    expect(mapOkxAlgoState('canceled')).toBe('canceled');
    // order_failed = triggered but the child order was rejected: neither
    // canceled nor closed; left to position evidence
    expect(mapOkxAlgoState('order_failed')).toBe('unknown');
    expect(mapOkxAlgoState(undefined)).toBe('unknown');
  });
});

describe('amendConditionalOrder: sends only what changes (observed 2026-09-09; not the documented "required")', () => {
  const ref = {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-SWAP',
  };
  function withAmendCapture() {
    const bodies: unknown[] = [];
    const mock = withOkxFetchMock((url, init) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      if (url.includes('/api/v5/trade/amend-algos')) {
        bodies.push(JSON.parse(String(init?.body ?? 'null')));
        return { code: '0', msg: '', data: [{ algoId: 'a1', sCode: '0' }] };
      }
      return { code: '0', msg: '', data: [] };
    });
    return { bodies, mock };
  }

  /**
   * The plan order table of `algo-trading.md#post-amend-algo-order` marks
   * newTriggerPx and newOrdPx as "是（必须）" (required), but the endpoint's
   * own request example only sends `{algoId, newSz, instId}`. Measured on
   * smoke-okx-master (scripts/probe-okx-amend-algos-trigger.ts): all three
   * partial shapes got `sCode=0` and **really changed**, with unsent fields
   * preserved as is.
   * These tests lock in "don't go back to always sending both for those two
   * 'required's".
   */
  test('quantity only: body has only newSz; no trigger/order price invented for the caller', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendConditionalOrder?.({
        ref,
        conditionalOrderId: 'algo-1',
        quantity: '0.1',
        execution: 'limit',
        newQuantity: '0.2',
      });
      expect(bodies[0]).toEqual([
        { instId: 'BTC-USDT-SWAP', algoId: 'algo-1', newSz: '20' },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('trigger price only on a market-execution order: newOrdPx not sent (-1 is how market is expressed; omitting keeps it, observed)', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendConditionalOrder?.({
        ref,
        conditionalOrderId: 'algo-1',
        quantity: '0.1',
        execution: 'market',
        newTriggerPrice: '111000',
        triggerDirection: 'risesTo',
      });
      expect(bodies[0]).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          algoId: 'algo-1',
          newTriggerPx: '111000',
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  /**
   * On OKX the execution mode has no field of its own; it's encoded in the
   * order price (`newOrdPx = -1` means a market order). These tests lock that
   * encoding itself, plus the boundary that must not be crossed: `0` on the
   * same field means delete.
   */
  test('market → limit: newOrdPx sends that price', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendConditionalOrder?.({
        ref,
        conditionalOrderId: 'algo-1',
        quantity: '0.1',
        execution: 'market',
        newExecution: 'limit',
        newPrice: '110500',
      });
      expect(bodies[0]).toEqual([
        { instId: 'BTC-USDT-SWAP', algoId: 'algo-1', newOrdPx: '110500' },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('limit → market: newOrdPx sends -1 (not 0; 0 means delete on this field)', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendConditionalOrder?.({
        ref,
        conditionalOrderId: 'algo-1',
        quantity: '0.1',
        execution: 'limit',
        newExecution: 'market',
      });
      expect(bodies[0]).toEqual([
        { instId: 'BTC-USDT-SWAP', algoId: 'algo-1', newOrdPx: '-1' },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('changed to limit without a price → rejected locally (a market order has no order price to inherit)', async () => {
    const { okxAdapter } = await import('./index');
    const { InvalidOrderError } = await import('../../core/errors');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await expect(
        client.amendConditionalOrder?.({
          ref,
          conditionalOrderId: 'algo-1',
          quantity: '0.1',
          execution: 'market',
          newExecution: 'limit',
        }),
      ).rejects.toBeInstanceOf(InvalidOrderError);
      expect(bodies).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });

  test('never adds a -1 out of nowhere when the execution type was not named for change', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendConditionalOrder?.({
        ref,
        conditionalOrderId: 'algo-1',
        quantity: '0.1',
        execution: 'market',
        newQuantity: '0.2',
      });
      expect(bodies[0]).toEqual([
        { instId: 'BTC-USDT-SWAP', algoId: 'algo-1', newSz: '20' },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('rejected only when there is no new value at all (stopped locally, no request that is bound to be rejected)', async () => {
    const { okxAdapter } = await import('./index');
    const { InvalidOrderError } = await import('../../core/errors');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await expect(
        client.amendConditionalOrder?.({
          ref,
          conditionalOrderId: 'algo-1',
          quantity: '0.1',
          execution: 'limit',
        }),
      ).rejects.toBeInstanceOf(InvalidOrderError);
      expect(bodies).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });
});

describe('amendPositionTpsl: execution type is encoded in the order price (-1 = market, 0 = delete leg)', () => {
  const ref = {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-SWAP',
  };
  function withAmendCapture() {
    const bodies: unknown[] = [];
    const mock = withOkxFetchMock((url, init) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      if (url.includes('/api/v5/trade/amend-algos')) {
        bodies.push(JSON.parse(String(init?.body ?? 'null')));
        return { code: '0', msg: '', data: [{ algoId: 'a1', sCode: '0' }] };
      }
      return { code: '0', msg: '', data: [] };
    });
    return { bodies, mock };
  }

  test('TP changed to market: newTpOrdPx = -1, not a single extra field for the SL half', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendPositionTpsl?.({
        ref,
        orderId: 'algo-1',
        takeProfit: { triggerPrice: '120000', execution: 'market' },
      });
      expect(bodies[0]).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          algoId: 'algo-1',
          newTpTriggerPx: '120000',
          newTpOrdPx: '-1',
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('SL changed to limit: newSlOrdPx sends that price', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendPositionTpsl?.({
        ref,
        orderId: 'algo-1',
        stopLoss: {
          triggerPrice: '90000',
          price: '89900',
          execution: 'limit',
        },
      });
      expect(bodies[0]).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          algoId: 'algo-1',
          newSlTriggerPx: '90000',
          newSlOrdPx: '89900',
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('changed to limit without a price → rejected locally, no request sent', async () => {
    const { okxAdapter } = await import('./index');
    const { InvalidOrderError } = await import('../../core/errors');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await expect(
        client.amendPositionTpsl?.({
          ref,
          orderId: 'algo-1',
          takeProfit: { execution: 'limit' },
        }),
      ).rejects.toBeInstanceOf(InvalidOrderError);
      expect(bodies).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });

  test('changing only the execution type counts as "has a new value" and is no longer stopped locally as "no new value"', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendPositionTpsl?.({
        ref,
        orderId: 'algo-1',
        takeProfit: { execution: 'market' },
      });
      expect(bodies[0]).toEqual([
        { instId: 'BTC-USDT-SWAP', algoId: 'algo-1', newTpOrdPx: '-1' },
      ]);
    } finally {
      mock.restore();
    }
  });
});

/**
 * Amending a plan order's **attached** TP/SL (amend-algos' attachAlgoOrds).
 *
 * The check is **the payload sent**: this path does nothing but build this
 * one body, and the exchange-side behavior was confirmed on demo by
 * scripts/probe-okx-amend-algos-attach.ts (2026-09-13: sending one leg
 * keeps the other; sending both amends both).
 */
describe('amendConditionalAttachedTpsl: amending the TP/SL attached to a plan order', () => {
  const ref = {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-SWAP',
  };
  function withAmendCapture() {
    const bodies: unknown[] = [];
    const mock = withOkxFetchMock((url, init) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      if (url.includes('/api/v5/trade/amend-algos')) {
        bodies.push(JSON.parse(String(init?.body ?? 'null')));
        return { code: '0', msg: '', data: [{ algoId: 'a1', sCode: '0' }] };
      }
      return { code: '0', msg: '', data: [] };
    });
    return { bodies, mock };
  }

  test('uses attachAlgoOrds on amend-algos, without querying the order for attachAlgoId', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendConditionalAttachedTpsl?.({
        ref,
        conditionalOrderId: 'algo-1',
        side: 'buy',
        takeProfit: {
          triggerPrice: '120000',
          source: 'mark',
          execution: 'market',
        },
        stopLoss: {
          triggerPrice: '90000',
          source: 'mark',
          execution: 'limit',
          price: '89900',
        },
      });
      // Parent is a buy (long): TP rounds up, SL rounds down (attachedLegUp)
      expect(bodies[0]).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          algoId: 'algo-1',
          attachAlgoOrds: [
            {
              newTpTriggerPx: '120000',
              newTpTriggerPxType: 'mark',
              // Market-execution leg: order price is -1 (sent paired with the
              // trigger price, see docs)
              newTpOrdPx: '-1',
              newSlTriggerPx: '90000',
              newSlTriggerPxType: 'mark',
              newSlOrdPx: '89900',
            },
          ],
        },
      ]);
      // No order query: attached legs are located by algoId, with no
      // attachAlgoId ownership key layer
      expect(mock.calls.some((u) => u.includes('/api/v5/trade/order?'))).toBe(
        false,
      );
    } finally {
      mock.restore();
    }
  });

  test('only one leg sent: none of the fields of the other leg appear (omitted = kept, observed)', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendConditionalAttachedTpsl?.({
        ref,
        conditionalOrderId: 'algo-1',
        side: 'sell',
        stopLoss: {
          triggerPrice: '120000',
          source: 'last',
          execution: 'market',
        },
      });
      expect(bodies[0]).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          algoId: 'algo-1',
          attachAlgoOrds: [
            {
              // Parent is a sell (short): SL is above, rounded up
              // directionally
              newSlTriggerPx: '120000',
              newSlTriggerPxType: 'last',
              newSlOrdPx: '-1',
            },
          ],
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test("'remove' sends 0 for trigger and order price; the other leg untouched (#1666)", async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendConditionalAttachedTpsl?.({
        ref,
        conditionalOrderId: 'algo-1',
        side: 'buy',
        stopLoss: 'remove',
      });
      expect(bodies[0]).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          algoId: 'algo-1',
          attachAlgoOrds: [{ newSlTriggerPx: '0', newSlOrdPx: '0' }],
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('rejected locally when no leg is named (no request that is bound to be rejected)', async () => {
    const { okxAdapter } = await import('./index');
    const { InvalidOrderError } = await import('../../core/errors');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await expect(
        client.amendConditionalAttachedTpsl?.({
          ref,
          conditionalOrderId: 'algo-1',
          side: 'buy',
        }),
      ).rejects.toBeInstanceOf(InvalidOrderError);
      expect(bodies).toHaveLength(0);
    } finally {
      mock.restore();
    }
  });
});

describe('cancelPositionTpsl: canceling protection legs amends with 0 (not cancel-algos)', () => {
  const ref = {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-SWAP',
  };
  /**
   * Captures the payloads actually sent: this path's entire behavior is
   * "what was sent"
   */
  function withAmendCapture() {
    const bodies: unknown[] = [];
    const mock = withOkxFetchMock((url, init) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      if (url.includes('/api/v5/trade/amend-algos')) {
        bodies.push(JSON.parse(String(init?.body ?? 'null')));
        return { code: '0', msg: '', data: [{ algoId: 'a1', sCode: '0' }] };
      }
      return { code: '0', msg: '', data: [] };
    });
    return { bodies, mock };
  }

  test('by default both legs are canceled: trigger price and order price both sent as 0', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.cancelPositionTpsl?.({ ref, orderId: 'algo-1' });
      expect(mock.calls.some((u) => u.includes('cancel-algos'))).toBe(false);
      expect(bodies[0]).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          algoId: 'algo-1',
          newTpTriggerPx: '0',
          newTpOrdPx: '0',
          newSlTriggerPx: '0',
          newSlOrdPx: '0',
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('cancel TP only: no SL fields in the request (the other leg must stay as is)', async () => {
    const { okxAdapter } = await import('./index');
    const { bodies, mock } = withAmendCapture();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.cancelPositionTpsl?.({
        ref,
        orderId: 'algo-1',
        legs: ['takeProfit'],
      });
      expect(bodies[0]).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          algoId: 'algo-1',
          newTpTriggerPx: '0',
          newTpOrdPx: '0',
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('leg already gone (51527) → OrderGoneError, not "upstream unavailable"', async () => {
    const { okxAdapter } = await import('./index');
    const { OrderGoneError } = await import('../../core/errors');
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return {
        code: '1',
        msg: '',
        // Measured verbatim: deleting a leg again after it was deleted returns
        // this
        data: [
          {
            algoId: '',
            sCode: '51527',
            sMsg: 'Order modification failed. At least 1 of the attached TP/SL orders does not exist. ',
          },
        ],
      };
    });
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await expect(
        client.cancelPositionTpsl?.({ ref, orderId: 'algo-1' }),
      ).rejects.toBeInstanceOf(OrderGoneError);
    } finally {
      mock.restore();
    }
  });
});

/**
 * The option minimum price increment is **banded by price range**, while the
 * `tickSz` of `GET /api/v5/public/instruments` is only the smallest of those
 * bands (stated explicitly in the official docs' tickSz row; exact bands are
 * in `GET /api/v5/public/instrument-tick-bands`). Rounding a high-priced
 * contract with the smallest band produces a price the exchange won't
 * accept, getting 51006 back.
 *
 * The fixture is a real response from 2026-09-09
 * (`instrument-tick-bands?instType=OPTION`): BTC-USD coin-margined has two
 * bands — premium < 0.005 BTC uses 0.0001, ≥ 0.005 uses **0.0005**; while
 * on the same day the tickSz of all 648 BTC-USD options in instruments was
 * **0.0001**. That is: every option with premium ≥ 0.005 had been quoted at
 * a band one step too fine.
 */
/**
 * Attached-leg amend on resting orders (amend-order's attachAlgoOrds). Only
 * **error handling** is tested here; the payload itself is covered by
 * buildOkxAmendAttachBody in amend-attach.test.ts.
 */
describe('amendAttachedTpsl: closing out 51527', () => {
  const ref = {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-SWAP',
  };
  /**
   * Parent order found, amend-order returns 51527 (the attached leg to delete
   * doesn't exist on the exchange)
   */
  function with51527() {
    return withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      if (url.includes('/api/v5/trade/order')) {
        // attachAlgoId present (the other leg still exists), so the "decide
        // before sending" gate lets it through, and it reaches the 51527 one
        return {
          code: '0',
          msg: '',
          data: [
            {
              ordId: 'ord-1',
              clOrdId: 'hokoabc',
              attachAlgoOrds: [{ attachAlgoId: 'algo-9' }],
            },
          ],
        };
      }
      return {
        code: '1',
        msg: '',
        data: [
          {
            ordId: 'ord-1',
            sCode: '51527',
            sMsg: 'Order modification failed. At least 1 of the attached TP/SL orders does not exist. ',
          },
        ],
      };
    });
  }

  /**
   * Measured (2026-09-12 demo): sending `0` without attachAlgoId, OKX
   * actually returns 51000 "Parameter attachAlgoOrds error", a **generic
   * parameter error** — catching it by code doesn't work (swallowing it
   * would swallow real payload errors too), so decide before sending.
   */
  test('delete-only with no attached legs on the order: no request sent, counted as success directly', async () => {
    const { okxAdapter } = await import('./index');
    const calls: string[] = [];
    const mock = withOkxFetchMock((url) => {
      calls.push(url);
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      if (url.includes('/api/v5/trade/order')) {
        // attachAlgoOrds absent entirely = no attached legs on the exchange
        return {
          code: '0',
          msg: '',
          data: [{ ordId: 'ord-1', clOrdId: 'hokoabc' }],
        };
      }
      return { code: '1', msg: '', data: [] };
    });
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendAttachedTpsl?.({
        ref,
        orderId: 'ord-1',
        side: 'buy',
        stopLoss: 'remove',
      });
      expect(calls.some((u) => u.includes('/trade/amend-order'))).toBe(false);
    } finally {
      mock.restore();
    }
  });

  test('delete-only counts as success: same end state as the intent, so the caller clears its local phantom leg', async () => {
    const { okxAdapter } = await import('./index');
    const mock = with51527();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await client.amendAttachedTpsl?.({
        ref,
        orderId: 'ord-1',
        side: 'buy',
        takeProfit: 'remove',
      });
    } finally {
      mock.restore();
    }
  });

  test('throws as usual when the request contains a "set": that leg did not take effect, so success must not be reported', async () => {
    const { okxAdapter } = await import('./index');
    const mock = with51527();
    try {
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      await expect(
        client.amendAttachedTpsl?.({
          ref,
          orderId: 'ord-1',
          side: 'buy',
          takeProfit: 'remove',
          stopLoss: {
            triggerPrice: '90000',
            source: 'mark',
            execution: 'market',
          },
        }),
      ).rejects.toThrow();
    } finally {
      mock.restore();
    }
  });
});

/**
 * Expired contracts in order history are already delisted from the contract
 * table, so the multiplier can only be borrowed from a live contract in the
 * same family: OKX options in one family share ctVal (BTC-USD is always 0.01
 * BTC). None in the family → undefined.
 */
describe('familyMultiplier (delisted instruments borrow the family multiplier)', () => {
  const meta = (multiplier: string): OkxInstMeta => ({
    multiplier,
    lotSz: '1',
    minSz: '1',
    tickSz: '0.0001',
    inverse: true,
  });
  test('a live instrument in the same instFamily → borrows its multiplier', () => {
    const metas = new Map([
      ['BTC-USD-260327-80000-C', meta('0.01')],
      ['ETH-USD-260327-4000-C', meta('0.1')],
    ]);
    expect(familyMultiplier(metas, 'BTC-USD-251226-70000-P')).toBe('0.01');
    expect(familyMultiplier(metas, 'ETH-USD-251226-3000-C')).toBe('0.1');
  });
  test('prefixes compared by segment (BTC-USD must not lend to BTC-USDT)', () => {
    const metas = new Map([['BTC-USDT-260327-80000-C', meta('0.01')]]);
    expect(familyMultiplier(metas, 'BTC-USD-251226-70000-P')).toBeUndefined();
  });
});

describe('priceTickSz (option price ladder)', () => {
  const meta: OkxInstMeta = {
    multiplier: '0.01',
    lotSz: '1',
    minSz: '1',
    tickSz: '0.0001',
    tickBands: [
      { minPx: '0', maxPx: '0.005', tickSz: '0.0001' },
      { minPx: '0.005', maxPx: '10000000', tickSz: '0.0005' },
    ],
  };

  test('falls back to the instruments tickSz without a ladder table', () => {
    const { tickBands: _none, ...bare } = meta;
    expect(priceTickSz(bare, '0.0155')).toBe('0.0001');
  });

  test('selects the tier by price', () => {
    expect(priceTickSz(meta, '0.001')).toBe('0.0001');
    expect(priceTickSz(meta, '0.0049')).toBe('0.0001');
    expect(priceTickSz(meta, '0.0155')).toBe('0.0005');
  });

  test('boundaries take the coarser tier: 0.005 belongs to the upper tier', () => {
    // The opposite (taking 0.0001) would produce an illegal price like 0.0051;
    // taking the coarser one only loses a little precision
    expect(priceTickSz(meta, '0.005')).toBe('0.0005');
  });

  test('above the upper bound of the top tier uses the top tier, not the smallest', () => {
    expect(priceTickSz(meta, '99999999')).toBe('0.0005');
  });

  test('missing maxPx = top tier has no upper bound', () => {
    const openTop: OkxInstMeta = {
      ...meta,
      tickBands: [
        { minPx: '0', maxPx: '0.005', tickSz: '0.0001' },
        { minPx: '0.005', maxPx: '', tickSz: '0.0005' },
      ],
    };
    expect(priceTickSz(openTop, '1000000')).toBe('0.0005');
  });

  test('unreadable price (market -1, empty string) is not guessed; falls back to tickSz', () => {
    expect(priceTickSz(meta, '-1')).toBe('0.0001');
    expect(priceTickSz(meta, '')).toBe('0.0001');
  });

  test('the USDC-margined family has a single tier (observed BTC-USD_UM: both tickSz segments are 5)', () => {
    const um: OkxInstMeta = {
      ...meta,
      tickSz: '5',
      tickBands: [
        { minPx: '0', maxPx: '5', tickSz: '5' },
        { minPx: '5', maxPx: '300000', tickSz: '5' },
      ],
    };
    expect(priceTickSz(um, '2450')).toBe('5');
  });
});

/**
 * Wiring test: proves the place body really rounds by bands, not just that
 * priceTickSz itself is right.
 * The optionMeta of the describe above deliberately has no band table (it
 * tests priceRounding wiring); here it's included, using the real two bands
 * of BTC-USD coin-margined.
 */
describe('buildOkxPlaceOrderBody: option prices rounded by the ladder', () => {
  const meta: OkxInstMeta = {
    multiplier: '0.01',
    lotSz: '1',
    minSz: '1',
    tickSz: '0.0001',
    tickBands: [
      { minPx: '0', maxPx: '0.005', tickSz: '0.0001' },
      { minPx: '0.005', maxPx: '10000000', tickSz: '0.0005' },
    ],
  };
  const req: PlaceOrderRequest = {
    ref: {
      exchange: 'okx',
      marketType: 'option',
      symbol: 'BTC-27MAR26-70000-C',
    },
    side: 'buy',
    type: 'limit',
    quantity: '0.05',
    price: '0.0156',
    clientOrderId: 'hkabc123',
  };
  const instId = 'BTC-USD-260327-70000-C';

  test('premium ≥ 0.005 uses the coarse tier 0.0005 (0.0156 is not a multiple of it and was previously sent as is)', () => {
    expect(buildOkxPlaceOrderBody(req, instId, meta).px).toBe('0.0155');
  });

  test('premium < 0.005 still uses the fine tier 0.0001', () => {
    expect(
      buildOkxPlaceOrderBody({ ...req, price: '0.0031' }, instId, meta).px,
    ).toBe('0.0031');
  });

  test('attached TP/SL trigger and order prices each rounded by their own tier', () => {
    const body = buildOkxPlaceOrderBody(
      {
        ...req,
        attached: {
          takeProfit: {
            triggerPrice: '0.0322',
            price: '0.0322',
            source: 'last',
            execution: 'limit',
          },
          stopLoss: {
            triggerPrice: '0.0043',
            price: '0.0043',
            source: 'last',
            execution: 'limit',
          },
        },
      },
      instId,
      meta,
    );
    const [attach] = body.attachAlgoOrds as Record<string, string>[];
    expect(attach?.tpOrdPx).toBe('0.032');
    expect(attach?.slOrdPx).toBe('0.0043');
  });
});

/**
 * **Fetch wiring** of the band table: the two describes above prove the pure
 * function and the place body, but not that the client actually fetches
 * `/api/v5/public/instrument-tick-bands` and attaches it to meta.
 * The ETH-USD family is used because instMetaCache is module-level, so tests
 * can't share cache keys.
 */
describe('option ladder table fetching and degradation', () => {
  const OPTION_INSTRUMENTS = {
    code: '0',
    msg: '',
    data: [
      {
        instId: 'ETH-USD-260327-3000-C',
        ctVal: '1',
        ctMult: '0.01',
        lotSz: '1',
        minSz: '1',
        // instruments only gives the smallest band (measured: all 648 in the
        // family have the same value)
        tickSz: '0.0001',
      },
    ],
  };
  const TICK_BANDS = {
    code: '0',
    msg: '',
    data: [
      {
        instType: 'OPTION',
        instFamily: 'ETH-USD',
        tickBand: [
          // Deliberately sent out of order: priceTickSz's range check depends
          // on ascending order, so sorting must be ours
          { minPx: '0.005', maxPx: '10000000', tickSz: '0.0005' },
          { minPx: '0', maxPx: '0.005', tickSz: '0.0001' },
        ],
      },
    ],
  };
  const ACCOUNT_CONFIG = {
    code: '0',
    msg: '',
    data: [{ acctLv: '2', posMode: 'net_mode', perm: 'read_only,trade' }],
  };
  const req: PlaceOrderRequest = {
    ref: {
      exchange: 'okx',
      marketType: 'option',
      symbol: 'ETH-27MAR26-3000-C',
    },
    side: 'buy',
    type: 'limit',
    quantity: '0.05', // 5 contracts
    price: '0.0156',
    clientOrderId: 'hke2etb1',
  };
  const ack = {
    code: '0',
    msg: '',
    data: [
      {
        ordId: 'o-tb-1',
        clOrdId: 'hke2etb1',
        tag: '',
        ts: '1',
        sCode: '0',
        sMsg: '',
      },
    ],
  };

  test('ladder table fetched → order price rounded by the coarse tier', async () => {
    let placed = '';
    const mock = withOkxFetchMock((url, init) => {
      if (url.includes('/instrument-tick-bands')) return TICK_BANDS;
      if (url.includes('/api/v5/public/instruments')) return OPTION_INSTRUMENTS;
      if (url.includes('/api/v5/account/config')) return ACCOUNT_CONFIG;
      placed = String(init?.body ?? '');
      return ack;
    });
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-tickband-ok',
      });
      const ackOrder = await client.placeOrder(req);
      // The ack carries the price as sent, not as requested: the engine
      // persists it (demo 2026-11-22 kept an off-tick 0.02646 in orders.price)
      expect(ackOrder.price).toBe('0.0155');
      expect(mock.calls.some((u) => u.includes('/instrument-tick-bands'))).toBe(
        true,
      );
      // instFamily is required: without it every family of OPTION is fetched
      expect(mock.calls.some((u) => u.includes('instFamily=ETH-USD'))).toBe(
        true,
      );
      expect(JSON.parse(placed).px).toBe('0.0155');
    } finally {
      mock.restore();
    }
  });

  test('ladder table unavailable → order still sent, falling back to the instruments tickSz (the helper table is not the backbone)', async () => {
    // Switch families: instMetaCache caches by instFamily without the API key,
    // so the family above would hit the cache that already has bands, and the
    // degraded path would never be reached
    let placed = '';
    const mock = withOkxFetchMock((url, init) => {
      if (url.includes('/instrument-tick-bands')) {
        return { code: '50011', msg: 'Rate limit reached', data: [] };
      }
      if (url.includes('/api/v5/public/instruments')) {
        return {
          code: '0',
          msg: '',
          data: [
            {
              instId: 'SOL-USD-260327-200-C',
              ctVal: '1',
              ctMult: '0.01',
              lotSz: '1',
              minSz: '1',
              tickSz: '0.0001',
            },
          ],
        };
      }
      if (url.includes('/api/v5/account/config')) return ACCOUNT_CONFIG;
      placed = String(init?.body ?? '');
      return ack;
    });
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-tickband-down',
      });
      await client.placeOrder({
        ...req,
        ref: {
          exchange: 'okx',
          marketType: 'option',
          symbol: 'SOL-27MAR26-200-C',
        },
      });
      expect(JSON.parse(placed).px).toBe('0.0156');
    } finally {
      mock.restore();
    }
  });

  /**
   * #560 L3: band-less metadata must not be cached for 5 minutes. The
   * pre-read deadline often lets the contract table return first and cuts
   * off the bands — if that band-less entry lived 5 minutes, every option
   * order in that window would round at the smallest band and get rejected
   * by 51006 in the high-price range. Before the fix the second order hit the
   * cache directly: no band fetch, price still at the smallest band's
   * 0.0156.
   */
  test('ladder table missed this time → metadata without tiers is cached only briefly; the next order refetches the ladder', async () => {
    const placed: string[] = [];
    let bandsUp = false;
    const mock = withOkxFetchMock((url, init) => {
      if (url.includes('/instrument-tick-bands')) {
        if (!bandsUp) return { code: '50011', msg: 'Rate limit reached' };
        return {
          ...TICK_BANDS,
          data: [{ ...TICK_BANDS.data[0], instFamily: 'ADA-USD' }],
        };
      }
      if (url.includes('/api/v5/public/instruments')) {
        return {
          code: '0',
          msg: '',
          data: [
            {
              instId: 'ADA-USD-260327-1-C',
              ctVal: '1',
              ctMult: '0.01',
              lotSz: '1',
              minSz: '1',
              tickSz: '0.0001',
            },
          ],
        };
      }
      if (url.includes('/api/v5/account/config')) return ACCOUNT_CONFIG;
      placed.push(String(init?.body ?? ''));
      return ack;
    });
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-tickband-degraded',
      });
      const adaReq: PlaceOrderRequest = {
        ...req,
        ref: {
          exchange: 'okx',
          marketType: 'option',
          symbol: 'ADA-27MAR26-1-C',
        },
      };
      await client.placeOrder(adaReq);
      expect(JSON.parse(placed[0] ?? '{}').px).toBe('0.0156');

      // Band endpoint recovers; the band-less entry should have expired long
      // ago (the short lifetime is far below 5 minutes) — here the clock is
      // fast-forwarded past it rather than actually waiting
      bandsUp = true;
      const realNow = Date.now;
      Date.now = () => realNow() + 60_000;
      try {
        await client.placeOrder(adaReq);
      } finally {
        Date.now = realNow;
      }
      expect(
        mock.calls.filter((u) => u.includes('/instrument-tick-bands')).length,
      ).toBe(2);
      expect(JSON.parse(placed[1] ?? '{}').px).toBe('0.0155');
    } finally {
      mock.restore();
    }
  });
});

/**
 * posSide translation for isolated margin adjustment uses the same check as
 * placing: in buy/sell mode (net_mode) the exchange only accepts `net`,
 * while the position row the caller sees says long/short (derived by
 * getPositions from the sign of pos). Sending long/short gets rejected by
 * 51000; in long/short mode the real direction must be sent.
 * Rejections land on the envelope code (not hidden in data[0].sCode like
 * placing); the three deterministic codes each map to a rejection reason
 * with an actionable hint; see OKX_MARGIN_ADJUST_REJECT_REASONS.
 */
describe('adjustPositionMargin: posSide translated by position mode, rejection reasons normalized by envelope code', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  /**
   * account/config and margin-balance answered separately: posMode is a
   * module-level cache bucketed by apiKey
   */
  function withMock(posMode: string, reject?: { code: string; msg: string }) {
    const bodies: Record<string, string>[] = [];
    const mock = withOkxFetchMock((u, init) => {
      if (u.includes('/account/config')) {
        return { code: '0', msg: '', data: [{ posMode, acctLv: '2' }] };
      }
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      if (reject) return { code: reject.code, msg: reject.msg, data: [] };
      return { code: '0', msg: '', data: [{ amt: '1', type: 'add' }] };
    });
    return { bodies, mock };
  }

  test('long/short mode: carries the real direction of the position', async () => {
    const { bodies, mock } = withMock('long_short_mode');
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-margin-hedge',
      });
      await client.adjustPositionMargin(ref, {
        positionSide: 'short',
        type: 'add',
        amount: '12.5',
      });
      expect(bodies).toEqual([
        {
          instId: 'BTC-USDT-SWAP',
          posSide: 'short',
          type: 'add',
          amt: '12.5',
        },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('buy/sell mode: posSide translated to net (long/short is rejected with 51000)', async () => {
    const { bodies, mock } = withMock('net_mode');
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-margin-net',
      });
      await client.adjustPositionMargin(ref, {
        positionSide: 'long',
        type: 'reduce',
        amount: '3',
      });
      expect(bodies).toEqual([
        { instId: 'BTC-USDT-SWAP', posSide: 'net', type: 'reduce', amt: '3' },
      ]);
    } finally {
      mock.restore();
    }
  });

  test('59301 (exceeds max adjustable amount) → MARGIN_ADJUST_EXCEEDED, a definite rejection', async () => {
    const { mock } = withMock('net_mode', {
      code: '59301',
      msg: 'Margin adjustment exceeds the maximum',
    });
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-margin-reject',
      });
      const err = await client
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
      expect((err as InvalidOrderError).raw?.code).toBe('59301');
    } finally {
      mock.restore();
    }
  });

  test('non-positive amounts rejected locally, never sent to the exchange', async () => {
    const { bodies, mock } = withMock('net_mode');
    try {
      const client = new OkxPrivateTradingClient({
        ...okxTestCredentials,
        apiKey: 'key-margin-zero',
      });
      await expect(
        client.adjustPositionMargin(ref, {
          positionSide: 'long',
          type: 'add',
          amount: '0',
        }),
      ).rejects.toBeInstanceOf(InvalidOrderError);
      expect(bodies).toEqual([]);
    } finally {
      mock.restore();
    }
  });
});

/**
 * **Child orders placed after a plan order triggers** (the sole data source
 * of engine's fast path; internal plan "Perp Plan Order Platform Tpsl Plan"
 * §5.1).
 *
 * The ways to get this wrong are all quiet: reading the wrong field hands an
 * algoId / empty string to `getOrder` as a regular order id; engine hits the
 * exchange every 60s, gets a 404 each time, and the leg stays pending — the
 * logs show only a few warns, while the position really has no stop-loss.
 */
describe('mapOkxAlgoChildren (child orders placed after a trigger)', () => {
  test('ordIdList passed through as is (several when a market order is split)', async () => {
    const { mapOkxAlgoChildren } = await import('./rest-private');
    expect(
      mapOkxAlgoChildren({ state: 'effective', ordIdList: ['o1', 'o2'] }),
    ).toEqual({ state: 'triggered', childOrderIds: ['o1', 'o2'] });
  });

  /**
   * When not triggered OKX returns `ordId: ""` / `ordIdList: []` rather than
   * omitting them. Without filtering empty strings, an empty string would go
   * to getOrder as a child order id.
   */
  test('empty strings are not child orders', async () => {
    const { mapOkxAlgoChildren } = await import('./rest-private');
    expect(
      mapOkxAlgoChildren({ state: 'live', ordId: '', ordIdList: [] }),
    ).toEqual({ state: 'live', childOrderIds: [] });
  });

  test('falls back to ordId when an old order has only it (that column is being deprecated)', async () => {
    const { mapOkxAlgoChildren } = await import('./rest-private');
    expect(mapOkxAlgoChildren({ state: 'effective', ordId: 'o9' })).toEqual({
      state: 'triggered',
      childOrderIds: ['o9'],
    });
  });

  /**
   * `partially_effective` maps to `live` on the ConditionalOrderState basis
   * (OCO reaping shouldn't cancel the sibling leg on it), but the child order
   * **already exists**. So the caller's check must be `childOrderIds`
   * non-empty, not state — this pins "two questions, two checks".
   */
  test('partial trigger: state is still live but child orders already exist', async () => {
    const { mapOkxAlgoChildren } = await import('./rest-private');
    const out = mapOkxAlgoChildren({
      state: 'partially_effective',
      ordIdList: ['o1'],
    });
    expect(out.state).toBe('live');
    expect(out.childOrderIds).toEqual(['o1']);
  });

  test('algo order not found → unknown + empty (not "not triggered")', async () => {
    const { mapOkxAlgoChildren } = await import('./rest-private');
    expect(mapOkxAlgoChildren({})).toEqual({
      state: 'unknown',
      childOrderIds: [],
    });
  });
});

describe('getConditionalOrderChildren: hits the right endpoint and reads the right fields', () => {
  const ref = {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-SWAP',
  };

  test('GET /trade/order-algo?algoId=… → state + ordIdList', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      if (url.includes('/api/v5/trade/order-algo')) {
        return {
          code: '0',
          msg: '',
          data: [
            {
              algoId: 'a1',
              state: 'effective',
              ordId: 'o1',
              ordIdList: ['o1', 'o2'],
              // A chase order generates a strategy order, not a regular order
              // — reading it is a guaranteed 404
              subAlgoIdList: ['sub-1'],
            },
          ],
        };
      }
      return { code: '0', msg: '', data: [] };
    });
    try {
      const { okxAdapter } = await import('./index');
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      const out = await client.getConditionalOrderChildren?.(ref, 'a1');
      expect(out).toEqual({
        state: 'triggered',
        childOrderIds: ['o1', 'o2'],
      });
      expect(
        mock.calls.some((u) =>
          u.includes('/api/v5/trade/order-algo?algoId=a1'),
        ),
      ).toBe(true);
    } finally {
      mock.restore();
    }
  });
});

/**
 * **Order history's time window can't go to `begin`** (measured on demo
 * 2026-09-15; the docs say nothing).
 *
 * Once `orders-history` / `orders-history-archive` get a `begin`, the
 * response flips from the default descending (newest first) to
 * **ascending** (oldest first), while the paging cursor `after` means
 * "older data". Combined, paging continues from the window's oldest page
 * toward even older: **the newest few orders are never read**. Measured on
 * an account with 199 history rows, the newest row stopped four hours ago,
 * and the child order just taken out by a stop-loss wasn't in the results
 * at all — so claiming silently fails for any OKX account with hundreds of
 * historical orders.
 *
 * The checks pin three things: no `begin`, stop once past the window start,
 * and rows outside the window aren't returned to the caller.
 */
describe('getOrderHistory: time window filtered locally, not delegated to begin', () => {
  const now = 1_700_000_000_000;
  const since = now - 7 * 86_400_000;
  const row = (id: number, cTime: number) => ({
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    ordId: `o${id}`,
    clOrdId: '',
    algoClOrdId: '',
    side: 'sell',
    ordType: 'market',
    px: '',
    sz: '1',
    accFillSz: '1',
    avgPx: '100',
    state: 'filled',
    reduceOnly: 'true',
    cTime: String(cTime),
    uTime: String(cTime),
  });

  test('no begin sent; stops at the first page older than since; rows outside the window are not returned', async () => {
    // First page is a full 100, all within the window → keep paging; the
    // second page's last row is before since → stop
    const page1 = Array.from({ length: 100 }, (_, i) =>
      row(i, now - i * 60_000),
    );
    const page2 = Array.from({ length: 100 }, (_, i) =>
      row(100 + i, i < 50 ? now - (100 + i) * 60_000 : since - 1_000),
    );
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      if (url.includes('/api/v5/trade/orders-history')) {
        return {
          code: '0',
          msg: '',
          data: url.includes('after=') ? page2 : page1,
        };
      }
      return { code: '0', msg: '', data: [] };
    });
    try {
      const { okxAdapter } = await import('./index');
      const client = okxAdapter.createPrivateClient(okxTestCredentials);
      const out = await client.getOrderHistory?.({ since, type: 'perp' });
      const history = mock.calls.filter((u) =>
        u.includes('/api/v5/trade/orders-history'),
      );
      // ① No request may carry begin (with it the order flips to ascending
      // and the newest orders are never read)
      expect(history.every((u) => !u.includes('begin='))).toBe(true);
      // ② The second page's last row is already before since → stop here, no
      // further paging into older data
      expect(history.length).toBe(2);
      // ③ Rows outside the window aren't returned to the caller (filtering
      // moved from the exchange to local)
      expect(out?.length).toBe(150);
      expect(out?.every((o) => o.createdTs >= since)).toBe(true);
    } finally {
      mock.restore();
    }
  });
});

/**
 * Open time reads `cTime` (official response table: "持仓创建时间" (position
 * creation time)), not `uTime` ("最近一次持仓更新时间" (last position update
 * time)). The two differ widely on a position that has been added to and
 * paid funding, and substituting the latter would make a three-day-old
 * position show as "just opened" after every add.
 */
describe('mapPosition open time', () => {
  const base = {
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    mgnMode: 'cross' as const,
    posSide: 'net',
    pos: '10',
    avgPx: '100000',
    markPx: '100000',
    upl: '0',
    lever: '3',
    liqPx: '',
    imr: '100',
    margin: '',
  };

  test('when cTime differs from uTime, openedTs takes cTime', () => {
    const p = mapPosition(
      { ...base, cTime: '1700000000000', uTime: '1700009999000' },
      '0.01',
    );
    expect(p?.openedTs).toBe(1_700_000_000_000);
    expect(p?.ts).toBe(1_700_009_999_000);
  });

  test('cTime missing / 0 does not invent a 0 (0 would render as 1970)', () => {
    expect(
      mapPosition({ ...base, uTime: '1700009999000' }, '0.01')?.openedTs,
    ).toBeUndefined();
    expect(
      mapPosition({ ...base, cTime: '0', uTime: '1700009999000' }, '0.01')
        ?.openedTs,
    ).toBeUndefined();
  });
});

describe('getPerpMaxOpen: max open size by the exchange definition (#460)', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-SWAP',
  } as const;

  test('contracts converted to base by ctVal; queried with the requested leverage and mode; market orders carry no px', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return {
        code: '0',
        msg: '',
        data: [{ instId: 'BTC-USDT-SWAP', maxBuy: '58.35', maxSell: '58.64' }],
      };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const r = await client.getPerpMaxOpen(ref, {
        marginMode: 'cross',
        orderType: 'market',
        leverage: { long: 10, short: 10 },
      });
      expect(r).toEqual({ buy: '0.5835', sell: '0.5864' });
      const asks = mock.calls.filter((u) => u.includes('/account/max-size'));
      // Same multiple on both sides: asked only once
      expect(asks).toHaveLength(1);
      const q = new URL(asks[0] as string).searchParams;
      expect(q.get('tdMode')).toBe('cross');
      expect(q.get('leverage')).toBe('10');
      expect(q.has('px')).toBe(false);
    } finally {
      mock.restore();
    }
  });

  test('different long/short leverage queries each once: open long takes maxBuy from the long query, open short takes maxSell from the short query', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      const lev = new URL(url).searchParams.get('leverage');
      return {
        code: '0',
        msg: '',
        data: [
          lev === '20'
            ? { maxBuy: '200', maxSell: '201' }
            : { maxBuy: '30', maxSell: '31' },
        ],
      };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const r = await client.getPerpMaxOpen(ref, {
        marginMode: 'isolated',
        orderType: 'limit',
        price: '80000',
        leverage: { long: 20, short: 3 },
      });
      expect(r).toEqual({ buy: '2', sell: '0.31' });
      const asks = mock.calls.filter((u) => u.includes('/account/max-size'));
      expect(asks).toHaveLength(2);
      for (const u of asks) {
        expect(new URL(u).searchParams.get('px')).toBe('80000');
      }
    } finally {
      mock.restore();
    }
  });

  test('business code failure (e.g. portfolio-margin cross cannot compute) → undefined, caller falls back to the local estimate', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return { code: '51000', msg: 'Parameter tdMode error', data: [] };
    });
    try {
      const client = new OkxPrivateTradingClient(okxTestCredentials);
      const r = await client.getPerpMaxOpen(ref, {
        marginMode: 'cross',
        orderType: 'market',
        leverage: { long: 3, short: 3 },
      });
      expect(r).toBeUndefined();
    } finally {
      mock.restore();
    }
  });
});

/**
 * Perp position mode (#562): account/config's posMode. Unseen values and
 * read failures are both undefined — consumers use it to judge "is this
 * order closing", and a wrong guess would surface nowhere.
 */
describe('getPerpPositionMode', () => {
  /**
   * A different key per test: posMode is a module-level cache bucketed by
   * apiKey
   */
  const client = (apiKey: string) =>
    new OkxPrivateTradingClient({ ...okxTestCredentials, apiKey });

  test.each([
    ['net_mode', 'one_way'],
    ['long_short_mode', 'hedge'],
  ] as const)('posMode=%s → %s', async (posMode, want) => {
    const mock = withOkxFetchMock(() => ({
      code: '0',
      msg: '',
      data: [{ posMode, acctLv: '2' }],
    }));
    try {
      expect(await client(`pm-${posMode}`).getPerpPositionMode()).toBe(want);
      expect(mock.calls[0]).toContain('/api/v5/account/config');
    } finally {
      mock.restore();
    }
  });

  test('unseen value / missing field / read failure → undefined, not guessed as net mode', async () => {
    for (const [key, body] of [
      ['pm-unknown', { code: '0', msg: '', data: [{ posMode: 'x_mode' }] }],
      ['pm-missing', { code: '0', msg: '', data: [{ acctLv: '2' }] }],
      ['pm-error', { code: '50001', msg: 'boom', data: [] }],
    ] as const) {
      const mock = withOkxFetchMock(() => body);
      try {
        expect(await client(key).getPerpPositionMode()).toBeUndefined();
      } finally {
        mock.restore();
      }
    }
  });
});

/**
 * Eligibility for reduce-only **plan orders** (#718). In OKX net mode
 * `ordType: trigger` doesn't accept reduceOnly (the plan order section of the
 * docs lacks the parameter; measured 51205 on demo 2026-09-29), and what
 * goes out without it isn't protection — once the position is gone it
 * would open the opposite way. So:
 * - eligibility only looks at position mode: net false, hedge true,
 *   unreadable empty;
 * - in net mode a plan order with reduceOnly is **rejected before going
 *   out** (not a single POST);
 * - if it does go out anyway (mode unread, just switched), 51205 maps to the
 *   same code rather than UNKNOWN.
 */
describe('reduce-only plan orders (#718)', () => {
  const ref = {
    exchange: 'okx',
    marketType: 'perp',
    symbol: 'BTC-USDT-PERP',
  } as const;

  function clientWith(key: string, config: Record<string, string>) {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/account/config')) {
        return { code: '0', msg: '', data: [config] };
      }
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return { code: '0', msg: '', data: [] };
    });
    const client = new OkxPrivateTradingClient({
      ...okxTestCredentials,
      apiKey: key,
    });
    return { client, mock };
  }

  test('net mode → false, also returned by getLeverage', async () => {
    const { client, mock } = clientWith('plan-ro-net', {
      posMode: 'net_mode',
      acctLv: '2',
    });
    try {
      expect(await client.planReduceOnlySupported()).toBe(false);
      const lev = await client.getLeverage(ref, 'cross');
      expect(lev.planReduceOnlySupported).toBe(false);
      // Reduce-only eligibility of regular orders is unaffected: the two
      // booleans answer separately
      expect(lev.reduceOnlySupported).toBe(true);
    } finally {
      mock.restore();
    }
  });

  test('hedge mode → true (close direction expressed by posSide, no reduceOnly sent)', async () => {
    const { client, mock } = clientWith('plan-ro-hedge', {
      posMode: 'long_short_mode',
      acctLv: '2',
    });
    try {
      expect(await client.planReduceOnlySupported()).toBe(true);
    } finally {
      mock.restore();
    }
  });

  test('position mode unreadable → left empty (no guessing)', async () => {
    const { client, mock } = clientWith('plan-ro-none', { acctLv: '2' });
    try {
      expect(await client.planReduceOnlySupported()).toBeUndefined();
    } finally {
      mock.restore();
    }
  });

  test('net mode + reduceOnly plan order: rejected before sending, no order-algo request at all', async () => {
    const { client, mock } = clientWith('plan-ro-guard', {
      posMode: 'net_mode',
      acctLv: '2',
    });
    try {
      const err = await client
        .placeConditionalOrder({
          ref,
          side: 'sell',
          quantity: '0.01',
          trigger: { source: 'last', price: '90000', direction: 'fallsTo' },
          execution: { type: 'market' },
          marginMode: 'cross',
          reduceOnly: true,
          clientOrderId: 'hk718guard',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InvalidOrderError);
      expect((err as InvalidOrderError).reason).toBe('REDUCE_ONLY_UNSUPPORTED');
      expect(mock.calls.some((u) => u.includes('/trade/order-algo'))).toBe(
        false,
      );
    } finally {
      mock.restore();
    }
  });

  test('51205 → REDUCE_ONLY_UNSUPPORTED (not UNKNOWN)', () => {
    const err = okxPlaceRejectError(
      { sCode: '51205', sMsg: 'Reduce Only is not available.' },
      'algo order',
    );
    expect(err.reason).toBe('REDUCE_ONLY_UNSUPPORTED');
  });

  // Release #721 review: this code is classified only for plan orders.
  // Regular orders (net mode market closes always carry reduceOnly) hitting
  // it can't use the "去掉只减仓 / 切双向持仓" (remove reduce-only / switch
  // to hedge mode) message — closes have no such checkbox
  test('51205 stays UNKNOWN on the regular place-order path (the frontend only prints the exchange message)', () => {
    const err = okxPlaceRejectError(
      { sCode: '51205', sMsg: 'Reduce Only is not available.' },
      'order',
    );
    expect(err.reason).toBe('UNKNOWN');
    expect(err.message).toContain('51205');
  });
});

/**
 * #892: after the OKX code became injected by default, orders placed before
 * deploy without a code are registered on the exchange as bare `hk…`. Rows
 * with no local order id that can only be addressed by clientOrderId
 * (ack_unknown etc.) miss when looked up by "code + id" — sync then settles
 * filled orders as canceled, and engine judges live orders as never
 * accepted. So when the prefixed request finds no such order, retry once
 * with the bare id.
 */
describe('addressing by clientOrderId: falls back to the bare id when the prefixed lookup finds nothing (#892)', () => {
  const ref = {
    exchange: 'okx' as const,
    marketType: 'perp' as const,
    symbol: 'BTC-USDT-SWAP',
  };
  const liveRow = {
    instType: 'SWAP',
    instId: 'BTC-USDT-SWAP',
    ordId: 'ord-old',
    clOrdId: 'hkold1',
    px: '60000',
    sz: '1',
    accFillSz: '1',
    avgPx: '60000',
    state: 'filled',
    side: 'buy',
    ordType: 'limit',
    reduceOnly: 'false',
    cTime: '1753401600000',
    uTime: '1753401700000',
  };
  const NOT_EXIST = { code: '51603', msg: 'Order does not exist', data: [] };
  const clOrdIdOf = (url: string) => new URL(url).searchParams.get('clOrdId');
  const brokered = () =>
    new OkxPrivateTradingClient(okxTestCredentials, {
      broker: { code: 'BRK' },
    });

  test('query: prefixed 51603 → found by bare id, clientOrderId restored as is', async () => {
    const asked: (string | null)[] = [];
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      const cl = clOrdIdOf(url);
      asked.push(cl);
      return cl === 'hkold1'
        ? { code: '0', msg: '', data: [liveRow] }
        : NOT_EXIST;
    });
    try {
      const order = await brokered().getOrder(ref, { clientOrderId: 'hkold1' });
      expect(asked).toEqual(['BRKhkold1', 'hkold1']);
      expect(order.orderId).toBe('ord-old');
      expect(order.clientOrderId).toBe('hkold1');
      expect(order.status).toBe('filled');
    } finally {
      mock.restore();
    }
  });

  test('query: both lookups find nothing → OrderGoneError (still "this order is not there")', async () => {
    const mock = withOkxFetchMock((url) =>
      url.includes('/api/v5/public/instruments') ? SWAP_INSTRUMENTS : NOT_EXIST,
    );
    try {
      await expect(
        brokered().getOrder(ref, { clientOrderId: 'hkgone1' }),
      ).rejects.toBeInstanceOf(OrderGoneError);
      expect(
        mock.calls.filter((u) => u.includes('/trade/order?')),
      ).toHaveLength(2);
    } finally {
      mock.restore();
    }
  });

  test('query: the fallback lookup hits a fault → throws the fault, not folded into gone (not answered ≠ not there)', async () => {
    const mock = withOkxFetchMock((url) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      return clOrdIdOf(url) === 'hkold1'
        ? { code: '50001', msg: 'Service temporarily unavailable', data: [] }
        : NOT_EXIST;
    });
    try {
      const err = await brokered()
        .getOrder(ref, { clientOrderId: 'hkold1' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ExchangeUnavailableError);
      expect(err).not.toBeInstanceOf(OrderGoneError);
    } finally {
      mock.restore();
    }
  });

  test('with an order id, only one ordId lookup, no fallback', async () => {
    const mock = withOkxFetchMock((url) =>
      url.includes('/api/v5/public/instruments') ? SWAP_INSTRUMENTS : NOT_EXIST,
    );
    try {
      await expect(
        brokered().getOrder(ref, { orderId: 'ord-x', clientOrderId: 'hkx' }),
      ).rejects.toBeInstanceOf(OrderGoneError);
      const reads = mock.calls.filter((u) => u.includes('/trade/order?'));
      expect(reads).toHaveLength(1);
      expect(new URL(reads[0] ?? '').searchParams.get('ordId')).toBe('ord-x');
    } finally {
      mock.restore();
    }
  });

  test('no fallback when no code is configured (no prefix to strip; both lookups would use the same id)', async () => {
    const mock = withOkxFetchMock((url) =>
      url.includes('/api/v5/public/instruments') ? SWAP_INSTRUMENTS : NOT_EXIST,
    );
    try {
      await expect(
        new OkxPrivateTradingClient(okxTestCredentials).getOrder(ref, {
          clientOrderId: 'hkx',
        }),
      ).rejects.toBeInstanceOf(OrderGoneError);
      expect(
        mock.calls.filter((u) => u.includes('/trade/order?')),
      ).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test('cancel: prefixed 51400 → canceled by bare id', async () => {
    const bodies: Record<string, unknown>[] = [];
    const mock = withOkxFetchMock((_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return body.clOrdId === 'hkold1'
        ? { code: '0', msg: '', data: [{ sCode: '0', sMsg: '', ordId: 'o' }] }
        : {
            code: '1',
            msg: 'All operations failed',
            data: [
              {
                sCode: '51400',
                sMsg: 'Cancellation failed as the order has been filled, canceled or does not exist.',
              },
            ],
          };
    });
    try {
      await brokered().cancelOrder(ref, { clientOrderId: 'hkold1' });
      expect(bodies.map((b) => b.clOrdId)).toEqual(['BRKhkold1', 'hkold1']);
    } finally {
      mock.restore();
    }
  });

  test('cancel: prefixed 51401 (already canceled = found) → no fallback, OrderGoneError as is', async () => {
    const mock = withOkxFetchMock(() => ({
      code: '1',
      msg: 'All operations failed',
      data: [{ sCode: '51401', sMsg: 'Order has been canceled' }],
    }));
    try {
      await expect(
        brokered().cancelOrder(ref, { clientOrderId: 'hkx' }),
      ).rejects.toBeInstanceOf(OrderGoneError);
      expect(mock.calls).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  test('amend: prefixed 51503 → amended by bare id', async () => {
    const amended: unknown[] = [];
    const mock = withOkxFetchMock((url, init) => {
      if (url.includes('/api/v5/public/instruments')) return SWAP_INSTRUMENTS;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      amended.push(body.clOrdId);
      return body.clOrdId === 'hkold1'
        ? { code: '0', msg: '', data: [{ sCode: '0', sMsg: '', ordId: 'o' }] }
        : {
            code: '1',
            msg: '',
            data: [{ sCode: '51503', sMsg: 'Order does not exist' }],
          };
    });
    try {
      await brokered().amendOrder({
        ref,
        clientOrderId: 'hkold1',
        newPrice: '60000',
      });
      expect(amended).toEqual(['BRKhkold1', 'hkold1']);
    } finally {
      mock.restore();
    }
  });
});
