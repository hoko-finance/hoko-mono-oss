import { describe, expect, test } from 'bun:test';
import { pickAccountRow } from './account-pick';

/**
 * Account selection rules (#829). The real-DB side (ownership filtering,
 * someone else's accountId) is in root tests/trade-account-resolve.test.ts;
 * the real-DB case with two active rows on the same exchange is in
 * tests/multi-account-binding.test.ts (only constructible after #831 replaced
 * the unique index).
 */
describe('pickAccountRow', () => {
  const A = { id: 'A' };
  const B = { id: 'B' };

  test('no account selected, two active rows for the exchange → account_required, no fallback to the first row', () => {
    expect(pickAccountRow([A, B], undefined)).toBe('account_required');
  });

  test('no account selected, exactly one row → that row (single-Key users and old frontends unchanged)', () => {
    expect(pickAccountRow([A], undefined)).toBe(A);
  });

  test('account selected → candidates are already filtered by id; a hit is returned, a miss → undefined', () => {
    expect(pickAccountRow([B], 'B')).toBe(B);
    expect(pickAccountRow([], 'B')).toBeUndefined();
  });

  test('no candidates at all → undefined (caller handles no_exchange_account / dev hosting)', () => {
    expect(pickAccountRow([], undefined)).toBeUndefined();
  });
});
