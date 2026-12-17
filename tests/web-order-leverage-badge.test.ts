/**
 * Where the open order row's "逐仓/全仓 + 倍数" (isolated/cross + leverage)
 * badge gets its data (orderLeverageBadge in apps/web/src/lib/perp-format.ts).
 *
 * Why these few lines are worth mechanizing: the badge answers "how was this
 * order of mine sent", and when wrong it likewise raises no error, just
 * quietly shows something else —
 *  - The position as the only source: while the open order hasn't filled
 *    (position 0 on that contract) the badge vanishes entirely, as in the
 *    2026-09-10 production screenshot, so users can't see whether they
 *    ordered cross or isolated;
 *  - Mixing sources per field: the order froze isolated but has no leverage,
 *    and filling in the current cross position's 20x would print "逐仓 20x"
 *    (isolated 20x), whose two halves each have a source but together never
 *    existed.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup
 * (same as web-pnl-ratio-fallback).
 */
import { describe, expect, test } from 'bun:test';
import { orderLeverageBadge } from '../apps/web/src/lib/perp-format';

const POS = { marginMode: 'cross' as const, leverage: 20 };

describe('orderLeverageBadge', () => {
  test('the order froze its own values → uses those of the order, ignoring the position', () => {
    expect(
      orderLeverageBadge({ marginMode: 'isolated', leverage: 5 }, POS),
    ).toEqual({ marginMode: 'isolated', leverage: 5 });
  });

  test('the order has only the mode (no leverage declared at placement / close order / placed child order) → prints only the mode', () => {
    // Recurrence check: filling in the position's 20x here would give a
    // nonexistent combination like "逐仓 20x" (isolated 20x)
    expect(orderLeverageBadge({ marginMode: 'isolated' }, POS)).toEqual({
      marginMode: 'isolated',
    });
  });

  test('the order has only the leverage → prints only the leverage, likewise without mixing in the position mode', () => {
    expect(orderLeverageBadge({ leverage: 5 }, POS)).toEqual({ leverage: 5 });
  });

  test('the order has neither (history rows before 0033) → falls back entirely to the position snapshot', () => {
    expect(orderLeverageBadge({}, POS)).toEqual(POS);
  });

  test('neither source → empty object, and the caller skips drawing the whole section', () => {
    expect(orderLeverageBadge({}, undefined)).toEqual({});
    expect(orderLeverageBadge({}, {})).toEqual({});
  });
});
