import { describe, expect, test } from 'bun:test';
import {
  AuthError,
  ExchangeUnavailableError,
  InvalidOrderError,
  NetworkError,
  OrderGoneError,
  PermissionError,
  PreWriteTimeoutError,
  RateLimitError,
  RequestTimeoutError,
  UnsupportedError,
} from '@hoko/exchange-adapters';
import type { PerpTpslLeg, PositionTpslLeg } from '@hoko/schemas';
import {
  amendAckUnknown,
  amendFailureOutcome,
  attachedAmendAuditRows,
  positionLegAfter,
} from './perp-tpsl-amendments';

/**
 * Pure-function checks for amend auditing (#390). The real-DB half (both
 * paths really write rows, raw.tpsl untouched) is in
 * tests/perp-tpsl-amendments.test.ts.
 */

describe('amendFailureOutcome: only "nothing changed on the exchange" is not recorded', () => {
  test.each([
    ['InvalidOrderError', new InvalidOrderError('okx', 'UNKNOWN', 'x')],
    ['OrderGoneError', new OrderGoneError('okx', 'x')],
    ['PermissionError', new PermissionError('okx', 'x')],
    ['AuthError', new AuthError('okx', 'x')],
    ['RateLimitError', new RateLimitError('okx', 'x')],
    // Adapter lacks the method and the request never went out (#523: amending
    // attached legs of plan orders once threw a bare Error)
    ['UnsupportedError', new UnsupportedError('okx', 'x', 'x')],
    // Pre-write read cut off by the deadline: the amend POST never left (#560)
    ['PreWriteTimeoutError', new PreWriteTimeoutError('okx', 'x', 6_000)],
  ])('%s → not recorded', (_name, e) => {
    expect(amendFailureOutcome(e)).toBeUndefined();
  });

  test.each([
    ['withTimeout 的裸 Error', new Error('timeout after 10000ms')],
    ['NetworkError', new NetworkError('okx', 'x')],
    // Red line (#560): only the pre-read deadline subclass counts as not sent;
    // other timeouts are still outcome-unknown
    ['RequestTimeoutError', new RequestTimeoutError('okx', 'x', 8_000)],
    ['ExchangeUnavailableError', new ExchangeUnavailableError('okx', 'x')],
    ['非 Error 的抛出物', 'boom'],
  ])('%s → ack_unknown', (_name, e) => {
    expect(amendFailureOutcome(e)).toBe('ack_unknown');
  });
});

/**
 * The flag every amend endpoint's 502 carries (2026-11-13: a Bitget plan
 * order amend timed out, the frontend said "not updated", the exchange had
 * applied it). Same classification as the audit above — the two must not
 * disagree on "could it have taken effect".
 */
describe('amendAckUnknown: the 502 says "outcome unknown" exactly when the audit does', () => {
  test.each([
    ['withTimeout 的裸 Error', new Error('timeout after 10000ms')],
    ['NetworkError', new NetworkError('bitget', 'x')],
    ['RequestTimeoutError', new RequestTimeoutError('bitget', 'x', 8_000)],
    ['ExchangeUnavailableError', new ExchangeUnavailableError('bitget', 'x')],
  ])('%s → ackUnknown', (_name, e) => {
    expect(amendAckUnknown(e)).toEqual({ ackUnknown: true });
  });

  test.each([
    ['PreWriteTimeoutError', new PreWriteTimeoutError('bitget', 'x', 6_000)],
    ['RateLimitError', new RateLimitError('bitget', 'x')],
    ['InvalidOrderError', new InvalidOrderError('bitget', 'UNKNOWN', 'x')],
    ['OrderGoneError', new OrderGoneError('bitget', 'x')],
    ['UnsupportedError', new UnsupportedError('bitget', 'x', 'x')],
  ])('%s → no flag (nothing changed on the exchange)', (_name, e) => {
    expect(amendAckUnknown(e)).toEqual({});
  });
});

describe('positionLegAfter: fields not sent = unchanged on the exchange side', () => {
  const before: PositionTpslLeg = {
    leg: 'stopLoss',
    orderId: 'x',
    triggerPrice: '100',
    source: 'last',
    execution: 'limit',
    orderPrice: '99',
    quantity: '1',
  };

  test('trigger price only: source, execution, order price and size all carry over', () => {
    expect(positionLegAfter(before, { triggerPrice: '98' })).toEqual({
      triggerPrice: '98',
      source: 'last',
      execution: 'limit',
      orderPrice: '99',
      quantity: '1',
    });
  });

  test('changed to market: a leftover order price from before is not carried over', () => {
    const after = positionLegAfter(before, {
      triggerPrice: '100',
      execution: 'market',
    });
    expect(after.execution).toBe('market');
    expect('orderPrice' in after).toBe(false);
  });

  test('source change together with an order price change', () => {
    expect(
      positionLegAfter(before, {
        triggerPrice: '100',
        triggerSource: 'mark',
        price: '97',
      }),
    ).toMatchObject({ source: 'mark', orderPrice: '97' });
  });
});

describe('attachedAmendAuditRows: the before-state takes the legs actually registered on the exchange', () => {
  const order = {
    id: '00000000-0000-4000-8000-000000000001',
    exchangeAccountId: '00000000-0000-4000-8000-000000000002',
    exchange: 'bitget' as const,
    simulated: true,
    symbol: 'BTC-USDT-PERP',
  };
  const leg = (registered: boolean | undefined): PerpTpslLeg => ({
    leg: 'stopLoss',
    triggerPrice: '100',
    orderPrice: '99',
    source: 'last',
    ...(registered !== undefined ? { registered } : {}),
  });
  const next: PerpTpslLeg = {
    leg: 'stopLoss',
    triggerPrice: '98',
    source: 'mark',
  };
  const rowFor = (before: PerpTpslLeg | undefined) =>
    attachedAmendAuditRows({
      userId: '00000000-0000-4000-8000-000000000003',
      order,
      exchangeOrderId: 'O1',
      changes: [{ leg: 'stopLoss', before, after: next }],
      outcome: 'accepted',
    })[0];

  test('frozen legs with registered:false = never on the exchange; before-state recorded empty (this is an addition)', () => {
    expect(rowFor(leg(false))?.before).toBeNull();
  });

  test('verified / unverified (default) legs record the before-state as usual', () => {
    const expected = {
      triggerPrice: '100',
      source: 'last',
      execution: 'limit',
      orderPrice: '99',
    } as const;
    expect(rowFor(leg(true))?.before).toEqual(expected);
    // Absent ≠ false: unverified does not mean not placed (the three states of
    // PerpTpslLeg.registered)
    expect(rowFor(leg(undefined))?.before).toEqual(expected);
  });

  test('no order price after the amend = market; the row carries the local main order id, position side empty', () => {
    expect(rowFor(leg(true))).toMatchObject({
      target: 'order_attached',
      localOrderId: order.id,
      positionSide: null,
      after: { triggerPrice: '98', source: 'mark', execution: 'market' },
    });
  });
});
