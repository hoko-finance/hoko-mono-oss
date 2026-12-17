import { afterEach, describe, expect, test } from 'bun:test';
import type { TpslFiredEvent } from '@hoko/schemas';
import { onAccountEvent, playOnce, tpslSoundOf } from './tpsl-sound';
import { EMPTY_TRADE_PREFS, updateTradePrefs } from './trade-prefs';

/**
 * Take-profit / stop-loss sounds (#2061): which of the three plays, and
 * that an event plays in one tab only
 */

afterEach(() => updateTradePrefs(() => EMPTY_TRADE_PREFS));

describe('which sound', () => {
  const of = (role: TpslFiredEvent['role'], pnl: number | null) =>
    tpslSoundOf({ role, pnl });

  test('take profit is the till, whatever the PnL', () => {
    expect(of('tp', 12)).toBe('tp');
    expect(of('tp', null)).toBe('tp');
  });

  test('a stop: a loss falls, break-even or better comes back (moved-up stop), unreadable = a loss', () => {
    expect(of('sl', -3)).toBe('sl');
    expect(of('sl', 0)).toBe('sl-locked');
    expect(of('sl', 8)).toBe('sl-locked');
    expect(of('sl', null)).toBe('sl');
  });

  test('the break-even backstop always kept the gain', () => {
    expect(of('breakeven', null)).toBe('sl-locked');
    expect(of('breakeven', -0.01)).toBe('sl-locked');
  });

  test('leg unknown: by the PnL sign; nothing to go by = no sound', () => {
    expect(of(null, 5)).toBe('tp');
    expect(of(null, -5)).toBe('sl');
    expect(of(null, 0)).toBe('sl-locked');
    expect(of(null, null)).toBeUndefined();
  });
});

/** A localStorage shared by "tabs" */
function sharedStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}

/** Web Locks as the browser does it: `ifAvailable` → null when held */
function fakeLocks() {
  const held = new Set<string>();
  return {
    request: (async (
      name: string,
      _opts: unknown,
      cb: (lock: unknown) => Promise<void>,
    ) => {
      if (held.has(name)) return cb(null);
      held.add(name);
      try {
        return await cb({ name });
      } finally {
        held.delete(name);
      }
    }) as unknown as LockManager['request'],
  };
}

describe('one tab per event', () => {
  test('two tabs getting the same frame together: one plays', async () => {
    const storage = sharedStorage();
    const locks = fakeLocks();
    let plays = 0;
    const play = () => plays++;
    const a = playOnce('e-1', play, { storage, locks });
    const b = playOnce('e-1', play, { storage, locks });
    await Promise.all([a, b]);
    expect(plays).toBe(1);
  }, 10_000);

  test('a tab whose frame comes after the winner let go: the played list stops it', async () => {
    const storage = sharedStorage();
    let plays = 0;
    await playOnce('e-2', () => plays++, { storage });
    await playOnce('e-2', () => plays++, { storage });
    expect(plays).toBe(1);
    // a different event still plays
    await playOnce('e-3', () => plays++, { storage });
    expect(plays).toBe(2);
  });

  test('storage unavailable: still plays (better twice than never)', async () => {
    let plays = 0;
    await playOnce('e-4', () => plays++, {
      storage: {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      },
    });
    expect(plays).toBe(1);
  });

  test('a tab that can play wins over one that cannot, even when its frame comes later', async () => {
    // A tab never clicked since it loaded (a PWA window an update just
    // reloaded) can't start its audio; claiming first, it played nothing
    const storage = sharedStorage();
    const locks = fakeLocks();
    const who: string[] = [];
    const cold = playOnce('e-5', () => who.push('cold'), {
      storage,
      locks,
      ready: () => false,
    });
    await new Promise((r) => setTimeout(r, 20));
    const warm = playOnce('e-5', () => who.push('warm'), {
      storage,
      locks,
      ready: () => true,
    });
    await Promise.all([cold, warm]);
    expect(who).toEqual(['warm']);
  }, 10_000);

  test('no tab can play: the waiting one still plays, just later', async () => {
    let plays = 0;
    await playOnce('e-6', () => plays++, {
      storage: sharedStorage(),
      ready: () => false,
    });
    expect(plays).toBe(1);
  });
});

describe('pushed frames', () => {
  const frame = {
    type: 'tpsl-fired',
    id: 'tpsl:done:c-1:1:o-1',
    accountId: '00000000-0000-4000-8000-0000000020c0',
    symbol: 'BTC-USDT-PERP',
    marketType: 'perp',
    role: 'tp',
    pnl: 4,
    ts: 1_765_000_000_000,
  };

  /** Whether the frame got as far as claiming its id */
  function claimed(data: unknown): string | null {
    const storage = sharedStorage();
    onAccountEvent(data, { storage });
    return storage.getItem('hoko:tpsl-sound:played');
  }

  test('a valid frame is claimed (and played)', () => {
    expect(claimed(frame)).toContain(frame.id);
  });

  test('ignored: a malformed frame, an unknown leg with no PnL, the toggle off', () => {
    expect(claimed({ ...frame, role: 'entry' })).toBeNull();
    expect(claimed({ ...frame, id: '' })).toBeNull();
    expect(claimed({ ...frame, role: null, pnl: null })).toBeNull();
    updateTradePrefs((d) => ({ ...d, tpslSound: false }));
    expect(claimed(frame)).toBeNull();
  });
});
