/**
 * The pace of requests this browser sends straight to an exchange (#2602).
 *
 * Exchanges limit public REST by IP, so every window of the app shares one
 * quota, and none of them knows about the others. Three markets windows with
 * six charts each sent 108 history requests within a second (measured
 * 2026-12-28 against Bitget: 96 of 256 answered 429, and two thirds of the
 * pages ended up on our api). So the send times are handed out from one
 * place: the next free one per quota sits in localStorage, taken under a Web
 * Lock, which every window of this browser shares.
 *
 * - Only the start of a request is paced, not how many are in flight: the
 *   limits count requests a second.
 * - A window asks for its next turn only when its previous one has come, so
 *   `pause` (after a 429) holds back everything still queued, and a hidden
 *   window, whose timers the browser slows down, delays only itself.
 * - Neither API is a must: without Web Locks (plain-http self-hosting) two
 *   windows may take the same slot now and then, without storage each window
 *   paces itself. The 429 retry in direct-candles.ts covers the rest.
 */

/** A published limit: `max` requests per `windowMs`, counted per IP */
export interface Quota {
  /** Names the quota across windows; one per limit the exchange counts */
  key: string;
  max: number;
  windowMs: number;
}

export interface PaceDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The next free send time per quota key; null = none stored */
  read: (key: string) => number | null;
  write: (key: string, at: number) => void;
  /** Runs `fn` while no other window runs one for the same key */
  exclusive: <T>(key: string, fn: () => T) => Promise<T>;
}

const STORE_PREFIX = 'hoko:direct-pace:';

/**
 * A stored time further ahead than this is not a queue (each window holds at
 * most one slot ahead, a pause is a few seconds): the clock was set back.
 * Without the bound every direct request would wait until it caught up
 */
const MAX_AHEAD_MS = 15_000;

/**
 * The lock is held for one read and one write, so waiting this long means a
 * suspended window has it (or the page may not use locks): go on without.
 * Two windows on one slot is a 429 at worst; no slot at all is a blank chart
 */
const LOCK_WAIT_MS = 1_000;

/** Used when storage refuses (private mode, quota): this window alone */
const memory = new Map<string, number>();

const browserDeps: PaceDeps = {
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  read(key) {
    try {
      const raw = globalThis.localStorage?.getItem(STORE_PREFIX + key);
      if (raw) return Number(raw);
    } catch {
      // Falls through to this window's own memory
    }
    return memory.get(key) ?? null;
  },
  write(key, at) {
    memory.set(key, at);
    try {
      globalThis.localStorage?.setItem(STORE_PREFIX + key, String(at));
    } catch {
      // Kept in memory above
    }
  },
  async exclusive(key, fn) {
    const locks = globalThis.navigator?.locks;
    if (!locks) return fn();
    try {
      return await locks.request(
        STORE_PREFIX + key,
        { signal: AbortSignal.timeout(LOCK_WAIT_MS) },
        () => fn(),
      );
    } catch {
      return fn();
    }
  },
};

/**
 * Share of a quota that may go out at once after a quiet spell; the rest is
 * spread evenly. Together they never exceed `max` in any window, and a page
 * left on one chart (four pages) doesn't wait at all
 */
const BURST_SHARE = 0.3;

export function createPacer(deps: PaceDeps = browserDeps) {
  /** Tail of this window's queue, per quota */
  const queues = new Map<string, Promise<void>>();

  const stored = (key: string, now: number): number => {
    const at = deps.read(key);
    return at === null || !Number.isFinite(at) || at > now + MAX_AHEAD_MS
      ? 0
      : at;
  };

  const take = async (quota: Quota): Promise<void> => {
    const burst = Math.max(1, Math.floor(quota.max * BURST_SHARE));
    const spacing = quota.windowMs / (quota.max - burst);
    const wait = await deps.exclusive(quota.key, () => {
      const now = deps.now();
      // Credit for a quiet spell: `burst` sends may share one moment
      const at = Math.max(stored(quota.key, now), now - (burst - 1) * spacing);
      deps.write(quota.key, at + spacing);
      return at - now;
    });
    if (wait > 0) await deps.sleep(wait);
  };

  return {
    /**
     * Resolves when this request may go out, in the order asked. `skip` is
     * read when its turn comes: true lets it through without using a slot
     * (it no longer goes to the exchange)
     */
    turn(quota: Quota, skip: () => boolean = () => false): Promise<void> {
      const ahead = queues.get(quota.key) ?? Promise.resolve();
      const mine = ahead.then(() => (skip() ? undefined : take(quota)));
      // A turn that failed must not fail everyone behind it
      queues.set(
        quota.key,
        mine.catch(() => {}),
      );
      return mine;
    },

    /** Nothing more to this quota for `ms`, in any window */
    async pause(quota: Quota, ms: number): Promise<void> {
      await deps.exclusive(quota.key, () => {
        const now = deps.now();
        deps.write(quota.key, Math.max(stored(quota.key, now), now + ms));
      });
    },
  };
}

export type Pacer = ReturnType<typeof createPacer>;
