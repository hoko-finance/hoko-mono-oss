import { describe, expect, test } from 'bun:test';
import {
  accountModeBlockerLines,
  accountModeGateText,
  PERP_ACCOUNT_MODE_TEXT,
  PERP_BITGET_ACCOUNT_MODE_TEXT,
} from './perp-orders';

/**
 * #217: the account-mode gate card gives per-exchange guidance. OKX needs a
 * switch to "合约模式" (futures mode), Bitget an upgrade to "统一账户"
 * (unified account); previously every non-OKX exchange fell through to
 * "请在交易所切换账户模式" (switch account mode on the exchange) — wrong
 * guidance for Bitget.
 */
describe('accountModeGateText (#217)', () => {
  // Same sentence as the rejection copy: both reference the
  // PERP_BITGET_ACCOUNT_MODE_TEXT constant
  test('Bitget: says upgrade to the unified account; no made-up App menu path', () => {
    const { hint, guide } = accountModeGateText('bitget', '经典账户');
    expect(hint).toBe(PERP_BITGET_ACCOUNT_MODE_TEXT);
    // The test environment uses the English locale; don't assert on Chinese
    // wording
    expect(hint).toContain('Bitget');
    expect(guide).toBeUndefined();
  });

  test('OKX: unchanged (hint + App path)', () => {
    const { hint, guide } = accountModeGateText('okx', '现货模式');
    expect(hint).toBe(PERP_ACCOUNT_MODE_TEXT);
    expect(guide).toContain('OKX');
  });

  test('other exchanges: generic copy including the mode name', () => {
    const { hint, guide } = accountModeGateText('deribit', 'X');
    expect(hint).toContain('X');
    expect(guide).toBeDefined();
  });
});

/**
 * #218: when we can't switch on the user's behalf, list "what to do before
 * switching" by reason category. Categories come from the adapter's
 * normalization of the exchange's structured precheck; `other` has no
 * matching action, so no sentence may be made up for it.
 */
describe('accountModeBlockerLines (#218)', () => {
  test('one line per category with an action, in input order (already sorted by the adapter)', () => {
    const { actions, compliance } = accountModeBlockerLines([
      'open_orders',
      'option_positions',
      'borrowings',
    ]);
    expect(actions).toHaveLength(3);
    expect(new Set(actions).size).toBe(3);
    expect(compliance).toBe(false);
  });

  test('other / absent → no list, the gate card falls back to just the exchange path', () => {
    expect(accountModeBlockerLines(['other']).actions).toEqual([]);
    expect(accountModeBlockerLines(undefined)).toEqual({
      actions: [],
      compliance: false,
    });
  });

  test('compliance restrictions are not actions the user can take: kept out of the list, flagged separately', () => {
    const r = accountModeBlockerLines(['compliance']);
    expect(r.actions).toEqual([]);
    expect(r.compliance).toBe(true);
  });
});
