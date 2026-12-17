import { describe, expect, test } from 'bun:test';
import { canBindMore, exchangeFull } from './exchanges';

/**
 * "Can another account be bound" (#831 / #832). In single-key mode each
 * exchange allows one account; in multi-account mode the check uses the caps
 * sent by the server (default 5 per exchange, 10 total, tunable via api env
 * vars). Input is exchange ids, one entry per account.
 */
const DEFAULT = { perExchange: 5, perUser: 10 };

describe('single-Key mode', () => {
  test('full once bound; nothing left to bind when all three are bound', () => {
    expect(exchangeFull(['okx'], 'okx', DEFAULT, false)).toBe(true);
    expect(exchangeFull(['okx'], 'bitget', DEFAULT, false)).toBe(false);
    expect(canBindMore(['okx', 'bitget'], DEFAULT, false)).toBe(true);
    expect(canBindMore(['okx', 'bitget', 'deribit'], DEFAULT, false)).toBe(
      false,
    );
  });

  test('exchange ids missing from the table are not counted (no false "full")', () => {
    expect(canBindMore(['okx', 'bitget', 'hyperliquid'], DEFAULT, false)).toBe(
      true,
    );
  });
});

describe('multi-account mode', () => {
  const n = (ex: string, k: number) => Array.from({ length: k }, () => ex);

  test('can bind again after several on the same exchange, up to the per-exchange limit', () => {
    expect(exchangeFull(n('okx', 2), 'okx', DEFAULT, true)).toBe(false);
    expect(exchangeFull(n('okx', 5), 'okx', DEFAULT, true)).toBe(true);
    expect(canBindMore(n('okx', 5), DEFAULT, true)).toBe(true);
  });

  test('total at the limit: no exchange can bind more', () => {
    const ten = [...n('okx', 5), ...n('bitget', 5)];
    expect(exchangeFull(ten, 'deribit', DEFAULT, true)).toBe(true);
    expect(canBindMore(ten, DEFAULT, true)).toBe(false);
  });

  test('the limit is judged by the delivered value (after env vars change it)', () => {
    const tight = { perExchange: 2, perUser: 3 };
    expect(exchangeFull(n('okx', 2), 'okx', tight, true)).toBe(true);
    expect(exchangeFull(['okx', 'bitget', 'okx'], 'deribit', tight, true)).toBe(
      true,
    );
    expect(canBindMore(['okx', 'bitget'], tight, true)).toBe(true);
  });
});
