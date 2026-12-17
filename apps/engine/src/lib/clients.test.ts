import { describe, expect, spyOn, test } from 'bun:test';
import { type AccountRow, ownedAccount } from './clients';

/**
 * Account-row ownership re-check (#683): when the account an order row points
 * to doesn't belong to that row's user, engine won't decrypt and execute with
 * it (treated as not found), and logs one error, once per row.
 */
describe('ownedAccount', () => {
  const account = { id: 'acct-1', userId: 'user-a' } as AccountRow;

  test('ownership matches: returned as is', () => {
    expect(ownedAccount(account, { id: 'row-1', userId: 'user-a' })).toBe(
      account,
    );
  });

  test('account not found: returns undefined as is, no error logged', () => {
    const spy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(
        ownedAccount(undefined, { id: 'row-2', userId: 'user-a' }),
      ).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('ownership mismatch: returns undefined, logs error only once per row', () => {
    const spy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const row = { id: 'row-3', userId: 'user-b' };
      expect(ownedAccount(account, row)).toBeUndefined();
      expect(ownedAccount(account, row)).toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain('row=row-3');
    } finally {
      spy.mockRestore();
    }
  });
});
