import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  test,
} from 'bun:test';
import {
  environmentManager,
  focusManager,
  QueryClient,
  QueryObserver,
  type TimeoutProvider,
  timeoutManager,
} from '@tanstack/react-query';
import {
  POSITIONS_POLL_FAST_MS,
  POSITIONS_POLL_MIN_GAP_MS,
  POSITIONS_POLL_MS,
  sendAnchoredBeat,
} from './perp-positions-poll';

/**
 * Position polling cadence (#357). Asserts **behavior** on react-query, not
 * config literals: the cause of this bug lies in react-query's implementation
 * details (the timer restarts whenever state changes), and asserting only
 * "refetchInterval is a function" can't stop it.
 *
 * ⚠️ The Bun native environment has no `window`, so query-core decides it's
 * running on the server and **`refetchInterval` doesn't apply at all**
 * (`#updateRefetchInterval` returns at the top) — the first version didn't
 * handle this; none of the four groups fired a single beat, and the control
 * group passed falsely via `Math.min() = Infinity` over an empty array. So
 * sampling explicitly switches to client mode, and every group first asserts
 * "at least a few beats fired".
 */

const PERIOD = POSITIONS_POLL_FAST_MS;
const MIN_GAP = POSITIONS_POLL_MIN_GAP_MS;
/**
 * How long the read endpoint soft-waits the fast path when upstream is slow;
 * #357's "3s became 4.5s" is exactly this
 */
const READ_MS = 1_500;
/** A read slower than the period: #357 injected exactly 5s in the browser */
const SLOW_READ_MS = 5_000;
const RUN_MS = 20_000;

/**
 * Virtual clock (#604). The first version sampled the wall clock and asserted
 * "gap < period + 60ms"; the full single-process `bun test` run of 3000+ tests
 * went red under high load (measured `Received: 407`) and green on rerun.
 *
 * The seam is query-core's own `timeoutManager.setTimeoutProvider`: the
 * observer's interval / stale / gc timers all go through it, so replacing just
 * this one spot avoids faking global timers (Bun's `jest.useFakeTimers` only
 * has a synchronous `advanceTimersByTime` that doesn't flush microtasks
 * between two timers, so awaits in queryFn can't proceed). `Date.now()`
 * follows along via `setSystemTime`, so `markSent()` / `remaining()` still
 * take the default "now" as in production, no need to pass the time in.
 *
 * Several timers due at the same moment fire in **registration order**
 * (deterministic, reproducible). After each one fires, yield one macrotask to
 * let the queryFn await chain and the timers react-query restarts as a result
 * finish, then advance.
 */
interface VirtualTimer {
  at: number;
  seq: number;
  every?: number;
  fn: () => void;
}

class VirtualClock {
  now = Date.UTC(2026, 0, 1);
  #seq = 0;
  #nextId = 1;
  readonly #timers = new Map<number, VirtualTimer>();

  setTimeout(fn: () => void, delay: number, every?: number): number {
    const id = this.#nextId++;
    // Same as browsers/Node, <1 counts as 1 — otherwise a 0-period interval
    // makes advancing loop forever
    const step = Math.max(1, delay);
    this.#timers.set(id, {
      at: this.now + step,
      seq: this.#seq++,
      every: every === undefined ? undefined : step,
      fn,
    });
    return id;
  }

  setInterval(fn: () => void, delay: number): number {
    return this.setTimeout(fn, delay, delay);
  }

  clear(id: number): void {
    this.#timers.delete(id);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.setTimeout(resolve, ms));
  }

  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      let next: [number, VirtualTimer] | undefined;
      for (const entry of this.#timers) {
        const [, t] = entry;
        if (t.at > until) continue;
        if (
          !next ||
          t.at < next[1].at ||
          (t.at === next[1].at && t.seq < next[1].seq)
        ) {
          next = entry;
        }
      }
      if (!next) break;
      const [id, timer] = next;
      this.#tick(timer.at);
      if (timer.every === undefined) this.#timers.delete(id);
      else {
        timer.at += timer.every;
        timer.seq = this.#seq++;
      }
      timer.fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.#tick(until);
  }

  #tick(at: number): void {
    this.now = at;
    setSystemTime(new Date(at));
  }
}

let activeClock: VirtualClock | undefined;
/**
 * Fire count of intervals registered through the provider (= the observer's
 * polling timers); re-render timers don't go through it
 */
let pollTicks = 0;
/**
 * Installed once and never swapped back: outside production, query-core logs
 * a console.error when the provider is swapped after the old one was already
 * called (`timeoutManager.js`) — swapping back after this file finishes would
 * inevitably trigger it, and since the full `bun test` run shares one module
 * registry, other files would see that noise too. Without an active clock it
 * forwards to the default provider as is (real timer ids are objects, virtual
 * ones numbers, routed by type), so leaking into later files changes no
 * behavior.
 */
const routedProvider: TimeoutProvider = {
  setTimeout: (cb, delay) =>
    activeClock ? activeClock.setTimeout(cb, delay) : setTimeout(cb, delay),
  clearTimeout: (id) => {
    if (typeof id === 'number') activeClock?.clear(id);
    else clearTimeout(id as unknown as Timer);
  },
  setInterval: (cb, delay) => {
    if (!activeClock) return setInterval(cb, delay);
    return activeClock.setInterval(() => {
      pollTicks += 1;
      cb();
    }, delay);
  },
  clearInterval: (id) => {
    if (typeof id === 'number') activeClock?.clear(id);
    else clearInterval(id as unknown as Timer);
  },
};

interface Probe {
  /** Gaps between consecutive sends */
  gaps: number[];
  /** Number of sends */
  sends: number;
  stop: () => void;
}

/**
 * Attach one observer and record the moment of each queryFn call (the caller
 * advances the clock). `rerenderEveryMs`: simulates `useQuery` calling
 * `setOptions` on every render (the panel re-renders often with WS PnL), to
 * test the failure where "the timer gets pushed back again and again and
 * never comes due".
 */
function probe(
  clock: VirtualClock,
  opts: {
    readMs: number;
    anchored: boolean;
    rerenderEveryMs?: number;
    /**
     * Moment of the first re-render; defaults to half a beat offset. Passing
     * `rerenderEveryMs` itself puts every render on the whole beat,
     * coinciding with the due moment (#606). Can't be 0: timers <1 count as
     * 1, which would offset by 1ms.
     */
    rerenderOffsetMs?: number;
    /**
     * Defaults to true (so an environment without document doesn't swallow
     * beats); the "长期过点" (long past due) tests need false
     */
    refetchInBackground?: boolean;
  },
): Probe {
  const client = new QueryClient();
  const beat = sendAnchoredBeat(MIN_GAP);
  const sent: number[] = [];
  const options = () => ({
    queryKey: ['probe'],
    queryFn: async () => {
      sent.push(Date.now());
      beat.markSent();
      try {
        await clock.sleep(opts.readMs);
        return sent.length;
      } finally {
        beat.markSettled();
      }
    },
    retry: false,
    networkMode: 'always' as const,
    refetchIntervalInBackground: opts.refetchInBackground ?? true,
    refetchInterval: opts.anchored ? () => beat.remaining(PERIOD) : PERIOD,
  });
  const observer = new QueryObserver(client, options());
  const unsubscribe = observer.subscribe(() => undefined);
  // Re-renders start half a beat offset: see the comment on the "频繁重渲染"
  // (frequent re-renders) test
  let rerender: number | undefined;
  const every = opts.rerenderEveryMs;
  if (every) {
    rerender = clock.setTimeout(
      () => {
        observer.setOptions(options());
        rerender = clock.setInterval(
          () => observer.setOptions(options()),
          every,
        );
      },
      opts.rerenderOffsetMs ?? every / 2,
    );
  }
  const result: Probe = {
    gaps: [],
    sends: 0,
    stop: () => {
      if (rerender !== undefined) clock.clear(rerender);
      unsubscribe();
      client.clear();
      result.sends = sent.length;
      result.gaps = sent.slice(1).map((v, i) => v - (sent[i] as number));
    },
  };
  return result;
}

describe('position polling cadence (real QueryObserver + fake clock)', () => {
  // The four groups sample in parallel on one clock, each with its own
  // QueryClient, without interfering
  let anchored: Probe;
  let control: Probe;
  let slowRead: Probe;
  let rerendered: Probe;
  let aligned: Probe;
  const wasServer = environmentManager.isServer();
  beforeAll(async () => {
    environmentManager.setIsServer(() => false);
    timeoutManager.setTimeoutProvider(routedProvider);
    const clock = new VirtualClock();
    setSystemTime(new Date(clock.now));
    activeClock = clock;
    try {
      anchored = probe(clock, { readMs: READ_MS, anchored: true });
      control = probe(clock, { readMs: READ_MS, anchored: false });
      slowRead = probe(clock, { readMs: SLOW_READ_MS, anchored: true });
      rerendered = probe(clock, {
        readMs: READ_MS,
        anchored: true,
        rerenderEveryMs: 50,
      });
      aligned = probe(clock, {
        readMs: READ_MS,
        anchored: true,
        rerenderEveryMs: 50,
        rerenderOffsetMs: 50,
      });
      await clock.advance(RUN_MS);
      for (const p of [anchored, control, slowRead, rerendered, aligned]) {
        p.stop();
      }
    } finally {
      activeClock = undefined;
      setSystemTime();
    }
  });
  // The full bun test run executes files sequentially in one process; don't
  // leak client mode into later files
  afterAll(() => environmentManager.setIsServer(() => wasServer));

  test('anchored at send time: with a 1.5s read the cadence is the period, not stretched by read time', () => {
    expect(anchored.gaps.length).toBeGreaterThanOrEqual(4);
    expect(anchored.gaps).toEqual(anchored.gaps.map(() => PERIOD));
  });

  /**
   * **Control group**: same read duration, `refetchInterval` given as a number
   * (the pre-change form); the cadence must be "period + read duration". If
   * this group doesn't hold, the green above proves nothing — #357's cause is
   * react-query restarting the timer when query state changes.
   */
  test('control (numeric period): cadence = period + read time', () => {
    expect(control.gaps.length).toBeGreaterThanOrEqual(3);
    expect(control.gaps).toEqual(control.gaps.map(() => PERIOD + READ_MS));
  });

  test('reads slower than the period: the next request waits one floor after the previous returns, no back-to-back requests', () => {
    expect(slowRead.gaps.length).toBeGreaterThanOrEqual(2);
    expect(slowRead.gaps).toEqual(
      slowRead.gaps.map(() => SLOW_READ_MS + MIN_GAP),
    );
  });

  /**
   * One setOptions every 50ms (far faster than the period), simulating the
   * panel re-rendering with WS PnL. The countdown value differs each time, so
   * every render restarts the timer — anchored to an absolute moment, it still
   * lands on the same point after restarting, and the cadence doesn't drift.
   *
   * Re-renders are offset by half a beat (25ms, 75ms, …) so they don't
   * coincide with due moments (whole multiples of the period). When they
   * coincide, "render first, then due" pushes the beat back by one floor: at
   * the render it's already past due, `remaining` returns the floor, which
   * differs from the running countdown, so the timer restarts — that's the
   * cause of the wall-clock version's occasional `407` (= 300 + floor 100 +
   * 7ms late), a race that really exists in production; see also #604. What's
   * proven here is "rendering doesn't push the beat back", so that moment is
   * avoided rather than loosening the criterion.
   */
  test('frequent re-renders do not push the tick back', () => {
    expect(rerendered.gaps.length).toBeGreaterThanOrEqual(4);
    expect(rerendered.gaps).toEqual(rerendered.gaps.map(() => PERIOD));
  });

  test('re-render and due time at the same instant (render first, then due): the tick is not pushed back by a floor (#606)', () => {
    expect(aligned.gaps.length).toBeGreaterThanOrEqual(4);
    expect(aligned.gaps).toEqual(aligned.gaps.map(() => PERIOD));
  });
});

/**
 * "长期过点" (long past due) (#606): after the due moment the callback ran but
 * didn't send (here via a background tab: `isFocused` false,
 * `refetchIntervalInBackground: false`), so the moment stays "past due". The
 * fix reuses the last returned value within the grace period, and when a
 * render lands 25ms before due that value is 25 — what's proven is that the
 * spinning is bounded: at most floor/25 times within the grace period (one
 * floor), after which it falls back to the fixed value, at most once per
 * floor.
 */
describe('long overdue: idle callbacks are bounded (real QueryObserver + fake clock)', () => {
  /**
   * Renders offset by half a beat: the last render before due is at due − 25,
   * so the pending interval is 25ms
   */
  const RERENDER_MS = 50;
  let hidden: Probe;
  let ticks = 0;
  const wasServer = environmentManager.isServer();
  beforeAll(async () => {
    environmentManager.setIsServer(() => false);
    timeoutManager.setTimeoutProvider(routedProvider);
    const clock = new VirtualClock();
    setSystemTime(new Date(clock.now));
    activeClock = clock;
    pollTicks = 0;
    // The initial send on subscribe ignores focus and goes out; every beat
    // after that is blocked by isFocused
    focusManager.setFocused(false);
    try {
      hidden = probe(clock, {
        readMs: READ_MS,
        anchored: true,
        rerenderEveryMs: RERENDER_MS,
        refetchInBackground: false,
      });
      await clock.advance(RUN_MS);
      hidden.stop();
      ticks = pollTicks;
    } finally {
      focusManager.setFocused(undefined);
      activeClock = undefined;
      setSystemTime();
    }
  });
  afterAll(() => environmentManager.setIsServer(() => wasServer));

  test('only the request at subscription, overdue ever since', () => {
    expect(hidden.sends).toBe(1);
  });

  test('idle count ≤ grace period / pending short interval + one per floor after that', () => {
    const graceTicks = MIN_GAP / (RERENDER_MS / 2);
    const afterGraceTicks = (RUN_MS - PERIOD - MIN_GAP) / MIN_GAP;
    expect(ticks).toBeGreaterThan(0);
    expect(ticks).toBeLessThanOrEqual(graceTicks + afterGraceTicks + 2);
  });
});

describe('sendAnchoredBeat.remaining', () => {
  test('never sent: returns the floor (send one ASAP), always positive — 0 disables polling in react-query', () => {
    const beat = sendAnchoredBeat(MIN_GAP);
    expect(beat.remaining(PERIOD, 1_000)).toBe(MIN_GAP);
  });

  test('just sent: returns the whole period; halfway: returns the remaining half', () => {
    const beat = sendAnchoredBeat(MIN_GAP);
    beat.markSent(1_000);
    expect(beat.remaining(PERIOD, 1_000)).toBe(PERIOD);
    expect(beat.remaining(PERIOD, 1_000 + PERIOD / 2)).toBe(PERIOD / 2);
  });

  test('returns a fixed value when overdue: repeated evaluation gives the same result, the timer is not restarted', () => {
    const beat = sendAnchoredBeat(MIN_GAP);
    beat.markSent(1_000);
    beat.markSettled(1_050);
    expect(beat.remaining(PERIOD, 50_000)).toBe(MIN_GAP);
    expect(beat.remaining(PERIOD, 90_000)).toBe(MIN_GAP);
  });

  test('just overdue, within the grace period: reuses the last returned value, the pending callback fires when due (#606)', () => {
    const beat = sendAnchoredBeat(MIN_GAP);
    beat.markSent(1_000);
    const due = 1_000 + PERIOD;
    expect(beat.remaining(PERIOD, due - 25)).toBe(25);
    // At the due moment and just past it: neither is MIN_GAP, both equal the
    // running 25
    expect(beat.remaining(PERIOD, due)).toBe(25);
    expect(beat.remaining(PERIOD, due + 7)).toBe(25);
    expect(beat.remaining(PERIOD, due + MIN_GAP - 1)).toBe(25);
    // Beyond the grace period: fall back to the fixed value, constant after
    expect(beat.remaining(PERIOD, due + MIN_GAP)).toBe(MIN_GAP);
    expect(beat.remaining(PERIOD, due + MIN_GAP + 1)).toBe(MIN_GAP);
    // After another send, count down by the period again
    beat.markSent(due + MIN_GAP + 1);
    expect(beat.remaining(PERIOD, due + MIN_GAP + 1)).toBe(PERIOD);
  });

  test('no previous value within the grace period (already overdue on first evaluation): returns the floor', () => {
    const beat = sendAnchoredBeat(MIN_GAP);
    beat.markSent(1_000);
    expect(beat.remaining(PERIOD, 1_000 + PERIOD + 1)).toBe(MIN_GAP);
  });

  test('fast and slow tiers tracked separately: an overdue tier reuses the value of its own tier', () => {
    const beat = sendAnchoredBeat(MIN_GAP);
    beat.markSent(0);
    const fast = POSITIONS_POLL_FAST_MS;
    const slow = POSITIONS_POLL_MS;
    expect(beat.remaining(fast, fast - 40)).toBe(40);
    expect(beat.remaining(slow, fast - 40)).toBe(slow - fast + 40);
    expect(beat.remaining(fast, fast + 1)).toBe(40);
    expect(beat.remaining(slow, fast + 1)).toBe(slow - fast - 1);
  });
});
