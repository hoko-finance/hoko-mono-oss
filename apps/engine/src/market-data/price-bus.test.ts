import { describe, expect, test } from 'bun:test';
import { DEFAULT_MAX_AGE_MS, isFresh, reconnectDelayMs } from './price-bus';

/**
 * Audit E11: freshness gate on cached values (stale prices must not be used
 * for trigger evaluation)
 */
describe('isFresh', () => {
  const now = 1_000_000;

  test('never received a value: not fresh', () => {
    expect(isFresh(0, now, DEFAULT_MAX_AGE_MS)).toBe(false);
  });

  test('just received / exactly at the limit: fresh', () => {
    expect(isFresh(now, now, DEFAULT_MAX_AGE_MS)).toBe(true);
    expect(isFresh(now - DEFAULT_MAX_AGE_MS, now, DEFAULT_MAX_AGE_MS)).toBe(
      true,
    );
  });

  test('too old: not fresh (callers skip evaluation for this round)', () => {
    expect(isFresh(now - DEFAULT_MAX_AGE_MS - 1, now, DEFAULT_MAX_AGE_MS)).toBe(
      false,
    );
  });
});

/**
 * Audit E11: rebuild backoff after a feed drops (must not busy-wait while the
 * exchange is down for long)
 */
describe('reconnectDelayMs', () => {
  test('backs off step by step, capped at 60s', () => {
    expect(reconnectDelayMs(0)).toBe(1_000);
    expect(reconnectDelayMs(1)).toBe(2_000);
    expect(reconnectDelayMs(5)).toBe(60_000);
    expect(reconnectDelayMs(50)).toBe(60_000);
  });

  test('negative input never degrades into a 0 delay', () => {
    expect(reconnectDelayMs(-1)).toBe(1_000);
  });
});
