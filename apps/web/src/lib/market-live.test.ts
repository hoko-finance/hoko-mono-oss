import { afterEach, describe, expect, test } from 'bun:test';
import { useMarketStore } from '@/stores/market';
import {
  optionQuotesLive,
  REST_FALLBACK_MS,
  restInterval,
  shouldBlankLiveTable,
} from './market-live';

/**
 * Gear-shift check for the polling interval (see restInterval's gearLatch).
 *
 * Why it deserves its own lock: react-query rebuilds the refetchInterval
 * timer only when **the value changes**, so "the value flipping back and
 * forth" equals "the timer always rebuilt, never firing" — the whole REST
 * fallback stalls while the page's other path (WS-pushed book levels) keeps
 * ticking, and all you can see is "the two prices in the middle stopped
 * moving", with no error. With a channel's push cadence hovering around
 * maxAge, such flipping is the norm, not an edge case.
 */

const FAST = 2_000;
const MAX_AGE = 6_000;

/**
 * Sets a channel's "last push time" to now (channelAt uses Date.now()
 * itself)
 */
function push(channel: string): void {
  useMarketStore.getState().applyBatch({
    tickers: [],
    optionQuotes: [],
    books: [],
    channels: [channel],
  });
}

const realNow = Date.now;
afterEach(() => {
  Date.now = realNow;
});

describe('restInterval tier switching', () => {
  test('slows down when the channel is fresh, back to normal speed when it starves', () => {
    let now = 1_000_000;
    Date.now = () => now;
    const ch = 'md:ticker:test:live:A';
    push(ch);
    const next = restInterval([ch], MAX_AGE, FAST);

    expect(next()).toBe(REST_FALLBACK_MS);
    // Feed cut off
    now += MAX_AGE + 1_000;
    expect(next()).toBe(FAST);
  });

  test('the fast tier lives at least one full period of its own and is not flipped back to slow by the next frame', () => {
    let now = 2_000_000;
    Date.now = () => now;
    const ch = 'md:ticker:test:live:B';
    push(ch);
    const next = restInterval([ch], MAX_AGE, FAST);
    expect(next()).toBe(REST_FALLBACK_MS);

    // Push cadence just past maxAge → drops to the fast gear
    now += MAX_AGE + 500;
    expect(next()).toBe(FAST);

    // Right after, a frame arrives (channel fresh again): flipping back to
    // the slow gear now would clear and rebuild the 2s timer, round and round,
    // never firing. So within this half second it still reports fast
    now += 500;
    push(ch);
    expect(next()).toBe(FAST);

    // Yields only after one full fast-gear period
    now += FAST;
    expect(next()).toBe(REST_FALLBACK_MS);
  });

  test('the slow tier need not run its full 30s: back to fast as soon as WS drops', () => {
    let now = 3_000_000;
    Date.now = () => now;
    const ch = 'md:ticker:test:live:C';
    push(ch);
    const next = restInterval([ch], MAX_AGE, FAST);
    expect(next()).toBe(REST_FALLBACK_MS);

    // The slow gear has been in effect only 6s, far short of 30s
    now += MAX_AGE + 1;
    expect(next()).toBe(FAST);
  });
});

/**
 * After #330 switched networkMode to 'always' site-wide, market queries
 * **actually fail** on a false offline reading instead of being paused, so
 * the `if (error)` at the top of `OrderBookPanel` became reachable for the
 * first time. It used to unconditionally replace the whole book with an
 * error line — for Bitget that wipes a real book still being pushed live
 * over WS. These tests lock down that branch.
 */
describe('shouldBlankLiveTable: whether to replace the whole table when REST fails', () => {
  const ok = { failed: false, liveFromWs: true, hasSnapshot: true };

  test('never replaced without a failure (with or without WS)', () => {
    expect(shouldBlankLiveTable(ok)).toBe(false);
    expect(shouldBlankLiveTable({ ...ok, liveFromWs: false })).toBe(false);
  });

  test('book levels from REST only (OKX): failing means a frozen stale depth, replace the whole block', () => {
    expect(
      shouldBlankLiveTable({
        failed: true,
        liveFromWs: false,
        hasSnapshot: true,
      }),
    ).toBe(true);
  });

  test('book levels via WS (Bitget): the connection is still alive, do not wipe the real book', () => {
    expect(
      shouldBlankLiveTable({
        failed: true,
        liveFromWs: true,
        hasSnapshot: true,
      }),
    ).toBe(false);
  });

  test('never succeeded once: however fresh WS is, the whole panel cannot be drawn (funding rate etc. only come from REST)', () => {
    expect(
      shouldBlankLiveTable({
        failed: true,
        liveFromWs: true,
        hasSnapshot: false,
      }),
    ).toBe(true);
  });
});

/**
 * #335: the option chain and the perp book share shouldBlankLiveTable; the
 * only difference is how `liveFromWs` is computed. Options are per
 * contract, so it takes "most contracts fresh right now" — the reasoning
 * (measured on both exchanges: pushes are near-constant like a heartbeat,
 * real states are only 100% or 0%, and 0.5 is the midpoint between them,
 * not a tuned parameter) is in optionQuotesLive's comment.
 */
describe('optionQuotesLive: whether the option chain counts as "live"', () => {
  test('the two measured extremes: whole chain fresh = live, none fresh = dead', () => {
    expect(optionQuotesLive(80, 80)).toBe(true);
    expect(optionQuotesLive(0, 80)).toBe(false);
  });

  test('live only above half — exactly half does not count (must not count as live while subscriptions are still spreading)', () => {
    expect(optionQuotesLive(40, 80)).toBe(false);
    expect(optionQuotesLive(41, 80)).toBe(true);
  });

  test('an empty chain is not live: saying "live" with no instruments would swallow the whole error hint', () => {
    expect(optionQuotesLive(0, 0)).toBe(false);
  });
});

/**
 * Both tables share one predicate; the likeliest way to break it is someone
 * carving out an exception for just one of them. This pins "same three
 * inputs → same answer".
 */
describe('perp book and option chain share the same check', () => {
  const cases = [
    { failed: true, liveFromWs: false, hasSnapshot: true },
    { failed: true, liveFromWs: true, hasSnapshot: true },
    { failed: true, liveFromWs: true, hasSnapshot: false },
    { failed: false, liveFromWs: false, hasSnapshot: false },
  ];
  test('each of the four input combinations has exactly one answer', () => {
    expect(cases.map(shouldBlankLiveTable)).toEqual([true, false, true, false]);
  });
});
