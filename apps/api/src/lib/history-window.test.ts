import { describe, expect, test } from 'bun:test';
import {
  fillsFloor,
  planHistoryWindow,
  planOrderHistoryPasses,
} from './history-window';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

/**
 * Lookback window computation — this layer replaces the `3 days` hardcoded in
 * the two sync pipelines.
 *
 * That constant was OKX `/trade/fills`' retention window, at two costs:
 * Bitget's fills endpoint is 90 days yet was squeezed to 3; and if a user
 * didn't open the app for a few days and the cursor fell more than 3 days
 * behind, those fills were **permanently unrecoverable** (fills are the lot
 * ledger's only upstream; the ledger can only fill in genesis / force write
 * off as unknown, and the review is a sea of "无法归因" (unattributable)).
 * Every case below pins these two things.
 */
describe('planHistoryWindow', () => {
  test('no declared window = this stream is not wired, returns undefined (never hit the exchange with a guessed window)', () => {
    expect(
      planHistoryWindow({
        now: NOW,
        cursorAt: undefined,
        windowMs: undefined,
        deepWindowMs: 90 * DAY,
      }),
    ).toBeUndefined();
  });

  test('first backfill: uses the deep tier when available, filling everything possible in one go', () => {
    expect(
      planHistoryWindow({
        now: NOW,
        cursorAt: undefined,
        windowMs: 3 * DAY,
        deepWindowMs: 90 * DAY,
      }),
    ).toEqual({ since: NOW - 90 * DAY, deep: true });
  });

  test('first backfill: without a deep tier uses the shallow tier, never claiming older data is reachable', () => {
    expect(
      planHistoryWindow({
        now: NOW,
        cursorAt: undefined,
        windowMs: 90 * DAY,
        deepWindowMs: undefined,
      }),
    ).toEqual({ since: NOW - 90 * DAY, deep: false });
  });

  test('recent cursor: shallow tier, start = cursor minus one overlap window', () => {
    const cursorAt = NOW - 60_000;
    expect(
      planHistoryWindow({
        now: NOW,
        cursorAt,
        windowMs: 3 * DAY,
        deepWindowMs: 90 * DAY,
        overlapMs: 5 * 60_000,
      }),
    ).toEqual({ since: cursorAt - 5 * 60_000, deep: false });
  });

  /**
   * The criterion keeps a 20% margin instead of sitting on the window edge:
   * with a 3-day shallow tier, 2.9 days behind is still covered by the
   * shallow tier, 3.1 days behind only by the deep tier — and sitting on the
   * edge bets the exchange won't shrink it; losing that bet means silently
   * missing data (the response is an empty list, which looks just like "no
   * fills in this period").
   */
  test('cursor lagging more than 80% of the shallow window → switches to the deep tier', () => {
    const plan = planHistoryWindow({
      now: NOW,
      cursorAt: NOW - 2.9 * DAY,
      windowMs: 3 * DAY,
      deepWindowMs: 90 * DAY,
    });
    expect(plan).toEqual({ since: NOW - 2.9 * DAY, deep: true });
  });

  test('lagging extremely far: start is clamped into the deep tier retention window, never asking for a range the exchange will not serve', () => {
    expect(
      planHistoryWindow({
        now: NOW,
        cursorAt: NOW - 400 * DAY,
        windowMs: 3 * DAY,
        deepWindowMs: 90 * DAY,
      }),
    ).toEqual({ since: NOW - 90 * DAY, deep: true });
  });

  test('without a deep tier, however far behind, only the shallow tier is used, clamped into its window', () => {
    expect(
      planHistoryWindow({
        now: NOW,
        cursorAt: NOW - 400 * DAY,
        windowMs: 90 * DAY,
        deepWindowMs: undefined,
      }),
    ).toEqual({ since: NOW - 90 * DAY, deep: false });
  });
});

/**
 * `fillsFloor` is the lower bound for read paths like candle buy/sell markers
 * ("how early can local fills go"). Each of the three exchanges declares it
 * differently, which is the whole point of replacing the hardcoded 3 days.
 */
describe('fillsFloor follows the declaration of each exchange', () => {
  test('okx uses the 90-day deep tier (the previously hardcoded 3 days cut off 87 days)', () => {
    expect(fillsFloor('okx', NOW)).toBe(NOW - 90 * DAY);
  });
  test('the bitget fills endpoint itself covers 90 days', () => {
    expect(fillsFloor('bitget', NOW)).toBe(NOW - 90 * DAY);
  });
  test('deribit is also 90 days', () => {
    expect(fillsFloor('deribit', NOW)).toBe(NOW - 90 * DAY);
  });
});

/**
 * How many shots for order history.
 *
 * This group pins a fact measured on OKX demo trading on 2026-09-12: the deep
 * tier (orders-history-archive) **does not return `algoClOrdId`**, which is
 * the only key for claiming child orders the exchange placed on our behalf.
 * Going purely by "behind → switch to deep tier", the first sync and the
 * first round after a long disconnect would all use the deep tier and not a
 * single child order could be claimed — and those two rounds are exactly the
 * ones that most need backfilling.
 */
describe('planOrderHistoryPasses', () => {
  /**
   * The start is not the cursor itself but the cursor minus 7 days: the order
   * history endpoint only lists terminal orders and filters by creation time
   * (OKX begin filters on cTime). A child order placed at T0, still in flight
   * in the T1 round and only filled at T2 — once the cursor advances to T1,
   * `begin=T1` can never pick up its cTime=T0. The overlap must cover a child
   * order's lifetime.
   */
  test('recent cursor: one shallow shot, start = cursor minus a child-order-lifetime overlap window (clamped into the 7-day shallow window)', () => {
    const p = planOrderHistoryPasses({
      exchange: 'okx',
      now: NOW,
      cursorAt: NOW - 60_000,
    });
    expect(p).toEqual([{ since: NOW - 7 * DAY, deep: false }]);
  });

  test('the overlap window does not exceed the shallow retention window of the exchange (start clamped into it)', () => {
    const p = planOrderHistoryPasses({
      exchange: 'bitget',
      now: NOW,
      cursorAt: NOW - 89 * DAY,
    });
    expect(p).toEqual([{ since: NOW - 90 * DAY, deep: false }]);
  });

  test('first backfill: deep tier + **an extra shallow shot** (the key only exists in the shallow tier)', () => {
    const p = planOrderHistoryPasses({
      exchange: 'okx',
      now: NOW,
      cursorAt: undefined,
    });
    expect(p).toEqual([
      { since: NOW - 90 * DAY, deep: true },
      { since: NOW - 7 * DAY, deep: false },
    ]);
  });

  test('lagging too far: also two shots', () => {
    const p = planOrderHistoryPasses({
      exchange: 'okx',
      now: NOW,
      cursorAt: NOW - 30 * DAY,
    });
    expect(p.map((x) => x.deep)).toEqual([true, false]);
  });

  test('an exchange without a deep tier (Bitget) always gets a single shot', () => {
    const p = planOrderHistoryPasses({
      exchange: 'bitget',
      now: NOW,
      cursorAt: undefined,
    });
    expect(p).toEqual([{ since: NOW - 90 * DAY, deep: false }]);
  });

  test('an exchange without getOrderHistory (Deribit) returns an empty array; the caller skips the whole section', () => {
    expect(
      planOrderHistoryPasses({
        exchange: 'deribit',
        now: NOW,
        cursorAt: undefined,
      }),
    ).toEqual([]);
  });
});
