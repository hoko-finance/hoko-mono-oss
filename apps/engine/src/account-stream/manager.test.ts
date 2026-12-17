import { describe, expect, test } from 'bun:test';
import {
  activeDemands,
  demandId,
  parseDemandKey,
  planStreams,
  splitDemands,
} from './manager';

/**
 * Open/close decisions for on-demand private WS (Issue #353). Pins two
 * things: **hysteresis** after demand disappears (tab-switching jitter must
 * not make the exchange connection open and close repeatedly) and **backoff**
 * after login failure (an account with a revoked key must not retry every
 * 5s).
 */
describe('activeDemands: hysteresis', () => {
  test('a demand key still counts as present within lingerMs after it disappears; removed only after that', () => {
    const seen = new Map([
      ['did:a', 1_000],
      ['did:b', 100_000],
    ]);
    expect(activeDemands(seen, 100_000, 150_000).sort()).toEqual([
      'did:a',
      'did:b',
    ]);
    expect(activeDemands(seen, 151_001, 150_000)).toEqual(['did:b']);
  });
});

describe('planStreams: which to open, which to close', () => {
  test('wanted and not open → open; open but no longer wanted → close; streams in backoff are not opened', () => {
    const plan = planStreams({
      wantedAccountIds: ['a', 'b', 'c'],
      streaming: ['b', 'z'],
      retryAt: new Map([['c', 2_000]]),
      now: 1_000,
    });
    expect(plan.open).toEqual(['a']);
    expect(plan.close).toEqual(['z']);
  });

  test('can reopen once backoff expires', () => {
    const plan = planStreams({
      wantedAccountIds: ['c'],
      streaming: [],
      retryAt: new Map([['c', 2_000]]),
      now: 2_000,
    });
    expect(plan.open).toEqual(['c']);
  });
});

/**
 * Both old and new demand keys (#837): the old per-user key (still written by
 * the old frontend cached by the PWA during a release) and the new per-account
 * key must both be recognized, with the same hysteresis.
 */
describe('demand keys: per user and per account', () => {
  const ACC = '00000000-0000-4000-8000-0000000837a1';

  test('both key kinds parse; other keys and non-uuid account ids are rejected', () => {
    expect(parseDemandKey('acct:demand:positions:did:privy:abc')).toEqual({
      kind: 'user',
      did: 'did:privy:abc',
    });
    expect(parseDemandKey(`acct:demand:positions-acct:${ACC}`)).toEqual({
      kind: 'account',
      id: ACC,
    });
    expect(parseDemandKey('acct:demand:positions-acct:not-a-uuid')).toBe(
      undefined,
    );
    expect(parseDemandKey('md:demand:ticker:okx:live:BTC')).toBe(undefined);
  });

  test('when both coexist each goes to its own group; hysteresis applies equally to both', () => {
    const seen = new Map([
      [demandId({ kind: 'user', did: 'did:privy:abc' }), 1_000],
      [demandId({ kind: 'account', id: ACC }), 1_000],
    ]);
    expect(splitDemands(activeDemands(seen, 100_000, 150_000))).toEqual({
      dids: ['did:privy:abc'],
      accountIds: [ACC],
    });
    expect(splitDemands(activeDemands(seen, 151_001, 150_000))).toEqual({
      dids: [],
      accountIds: [],
    });
  });
});
