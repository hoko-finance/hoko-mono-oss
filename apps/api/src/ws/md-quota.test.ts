import { describe, expect, test } from 'bun:test';
import { UserChannelQuota } from './md-quota';

const ch = (i: number) => `md:ticker:okx:live:X${i}-USDT-PERP`;

describe('UserChannelQuota (#631)', () => {
  test('a user registering more valid channels than the quota gets only the first N; a new channel of another user is allowed as usual', () => {
    const quota = new UserChannelQuota(3);
    const accepted = [0, 1, 2, 3, 4].filter((i) =>
      quota.tryAcquire('user-a', ch(i)),
    );
    expect(accepted).toEqual([0, 1, 2]);
    expect(quota.size('user-a')).toBe(3);
    // Quota is per person: A filling up doesn't affect B
    expect(quota.tryAcquire('user-b', ch(9))).toBe(true);
  });

  test('cross-connection dedupe: two tabs subscribing the same channel use one unit of quota, and already-held channels can be resubscribed when full', () => {
    const quota = new UserChannelQuota(2);
    expect(quota.tryAcquire('u', ch(0))).toBe(true); // tab 1
    expect(quota.tryAcquire('u', ch(1))).toBe(true); // tab 1
    expect(quota.tryAcquire('u', ch(0))).toBe(true); // tab 2, already held
    expect(quota.size('u')).toBe(2);
    expect(quota.tryAcquire('u', ch(2))).toBe(false);
  });

  test('release counts holders: one tab unsubscribing does not release a channel another tab still uses', () => {
    const quota = new UserChannelQuota(2);
    quota.tryAcquire('u', ch(0));
    quota.tryAcquire('u', ch(0));
    quota.tryAcquire('u', ch(1));
    quota.release('u', ch(0));
    expect(quota.tryAcquire('u', ch(2))).toBe(false);
    quota.release('u', ch(0));
    expect(quota.tryAcquire('u', ch(2))).toBe(true);
  });

  test('a rejected attempt is not registered; releasing an unregistered channel is a no-op; a user at zero is cleared', () => {
    const quota = new UserChannelQuota(1);
    quota.tryAcquire('u', ch(0));
    expect(quota.tryAcquire('u', ch(1))).toBe(false);
    // Never held; must not take ch(0)'s quota away with it
    quota.release('u', ch(1));
    expect(quota.size('u')).toBe(1);
    quota.release('u', ch(0));
    expect(quota.size('u')).toBe(0);
    // Repeated release doesn't go negative
    quota.release('u', ch(0));
    expect(quota.tryAcquire('u', ch(1))).toBe(true);
  });
});

describe('UserChannelQuota.watchers: deduplicated user count per channel (#644)', () => {
  test('two users on the same channel count 2; one user with two tabs counts 1', () => {
    const quota = new UserChannelQuota(10);
    quota.tryAcquire('a', ch(0));
    quota.tryAcquire('b', ch(0));
    quota.tryAcquire('c', ch(1));
    quota.tryAcquire('c', ch(1)); // c's second tab
    expect(quota.watchers(ch(0))).toBe(2);
    expect(quota.watchers(ch(1))).toBe(1);
    expect(quota.watchers(ch(2))).toBe(0);
  });

  test('falls back after unsubscribe / disconnect: decrements only when the last tab of the user leaves', () => {
    const quota = new UserChannelQuota(10);
    quota.tryAcquire('a', ch(0));
    quota.tryAcquire('a', ch(0));
    quota.tryAcquire('b', ch(0));
    quota.release('a', ch(0));
    // a still has one tab open
    expect(quota.watchers(ch(0))).toBe(2);
    quota.release('a', ch(0));
    expect(quota.watchers(ch(0))).toBe(1);
    quota.release('b', ch(0));
    expect(quota.watchers(ch(0))).toBe(0);
  });

  test('an attempt rejected by the quota is not counted as a user', () => {
    const quota = new UserChannelQuota(1);
    quota.tryAcquire('a', ch(0));
    expect(quota.tryAcquire('a', ch(1))).toBe(false);
    expect(quota.watchers(ch(1))).toBe(0);
  });
});

describe('hub wiring (#631)', () => {
  test('subscriptions pass the per-connection limit before taking user quota; unsubscribe and disconnect both release', async () => {
    const src = await Bun.file(new URL('./hub.ts', import.meta.url)).text();
    const perConn = src.indexOf("fail(ws, 'subscription limit reached')");
    const acquire = src.indexOf('mdQuota.tryAcquire(');
    const add = src.indexOf('conn.channels.add(channel)');
    expect(perConn).toBeGreaterThan(-1);
    // In the reverse order, a request rejected by the per-connection cap
    // would hold user quota and never return it
    expect(acquire).toBeGreaterThan(perConn);
    expect(add).toBeGreaterThan(acquire);
    // Returned in two places: unsubscribe and onClose
    expect(src.split('mdQuota.release(').length - 1).toBe(2);
  });

  test('both first registration and renewal of a demand key write the user count, no longer hardcoded to 1 (#644)', async () => {
    const src = await Bun.file(new URL('./hub.ts', import.meta.url)).text();
    expect(src).not.toContain("demandKey(channel), '1'");
    expect(src.split('demandWeight(channel)').length - 1).toBe(2);
  });
});
