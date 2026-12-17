import { describe, expect, test } from 'bun:test';
import {
  AuthError,
  ExchangeUnavailableError,
  InvalidOrderError,
  NetworkError,
  RateLimitError,
  RequestTimeoutError,
} from '@hoko/exchange-adapters';
import { syncErrorCodes } from './sync-error';

describe('syncErrorCodes: external reason codes for sync failures', () => {
  test('raw.code of an ExchangeUnavailableError surfaces as detail; the collapsed error cannot tell the real cause', () => {
    const err = new ExchangeUnavailableError(
      'okx',
      'okx contract_meta_unavailable: BTC-USD-261225-100000-C',
      { code: 'contract_meta_unavailable', message: 'BTC-USD-261225-100000-C' },
    );
    expect(syncErrorCodes(err)).toEqual({
      error: 'exchange_unavailable',
      detail: 'contract_meta_unavailable',
    });
  });

  test('an invalid Key still reports invalid_key (the panel guides rebinding from it), with the business code in detail', () => {
    const err = new AuthError('okx', 'env mismatch', { code: '50101' });
    expect(syncErrorCodes(err)).toEqual({
      error: 'invalid_key',
      detail: '50101',
    });
  });

  test('IP not on the whitelist maps to ip_rejected, not Key invalid (#407: rebinding cannot fix it)', () => {
    // Shape observed in production: Deribit 13009 unauthorized, real cause in
    // data.reason
    const deribit = new AuthError('deribit', 'deribit auth failed', {
      code: '13009',
      message: 'unauthorized',
      reason: 'bad_ip',
    });
    expect(syncErrorCodes(deribit)).toEqual({
      error: 'ip_rejected',
      detail: '13009',
    });
    expect(
      syncErrorCodes(new AuthError('okx', 'ip', { code: '50110' })).error,
    ).toBe('ip_rejected');
    expect(
      syncErrorCodes(new AuthError('bitget', 'ip', { code: '40018' })).error,
    ).toBe('ip_rejected');
  });

  test('other Deribit 13009 (token expired / scope) is still invalid_key', () => {
    const err = new AuthError('deribit', 'deribit auth failed', {
      code: '13009',
      message: 'unauthorized',
    });
    expect(syncErrorCodes(err).error).toBe('invalid_key');
  });

  test('deterministic rejections keep the normalized reason, not collapsed into "upstream down"', () => {
    const err = new InvalidOrderError('okx', 'INSTRUMENT_SUSPENDED', 'gone');
    expect(syncErrorCodes(err).error).toBe('INSTRUMENT_SUSPENDED');
  });

  test('rate limit / timeout / network each have their own detail', () => {
    expect(syncErrorCodes(new RateLimitError('okx', 'slow down')).detail).toBe(
      'rate_limited',
    );
    expect(syncErrorCodes(new Error('timeout after 8000ms')).detail).toBe(
      'timeout',
    );
    expect(syncErrorCodes(new NetworkError('okx', 'fetch failed')).detail).toBe(
      'network_error',
    );
  });

  test('adapter public REST timeouts (#546) yield timeout, not swallowed by the NetworkError branch as network_error', () => {
    const err = new RequestTimeoutError('bitget', 'timed out', 8_000);
    expect(err).toBeInstanceOf(NetworkError);
    expect(syncErrorCodes(err)).toEqual({
      error: 'exchange_unavailable',
      detail: 'timeout',
    });
  });

  test('upstream free text never enters the receipt: detail only accepts short machine-readable codes', () => {
    const err = new ExchangeUnavailableError('okx', 'rejected', {
      code: 'order 12345 for account 5542b751 rejected: 余额不足',
    });
    expect(syncErrorCodes(err)).toEqual({ error: 'exchange_unavailable' });
  });

  test('non-normalized errors (internal bugs) get no guessed cause, only the collapsed code', () => {
    expect(syncErrorCodes(new TypeError('x is not a function'))).toEqual({
      error: 'exchange_unavailable',
    });
  });
});
