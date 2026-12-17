import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { playFillSound } from './fill-sound';
import {
  playAlertSound,
  playSound,
  resetSoundsForTest,
  type SoundFailureReport,
  setSoundFailureReporter,
  silentModeSettable,
  soundStatus,
  soundsReady,
  unlockSounds,
} from './sounds';
import {
  alertSoundOf,
  EMPTY_TRADE_PREFS,
  resolveTradePrefs,
  soundInSilentModeOf,
  updateTradePrefs,
} from './trade-prefs';

/**
 * The baked-mp3 playback layer (#2021): fetch + decode once, played through
 * an AudioContext unlocked by a gesture; every failure is silent
 */

const g = globalThis as { AudioContext?: unknown; fetch: typeof fetch };
const savedCtx = g.AudioContext;
const savedFetch = g.fetch;

let created: number;
let closed: number;
let resumed: number;
let decoded: string[];
let started: string[];
let fetched: string[];
let failDecode: boolean;
let fetchStatus: number;
let reports: SoundFailureReport[];

/** Lets every pending fetch / decode promise settle */
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  created = 0;
  closed = 0;
  resumed = 0;
  decoded = [];
  started = [];
  fetched = [];
  failDecode = false;
  fetchStatus = 200;
  reports = [];
  resetSoundsForTest();
  setSoundFailureReporter((r) => reports.push(r));
  updateTradePrefs(() => EMPTY_TRADE_PREFS);
  g.fetch = (async (url: string) => {
    fetched.push(url);
    return new Response(new TextEncoder().encode(url), {
      status: fetchStatus,
    });
  }) as unknown as typeof fetch;
  g.AudioContext = class {
    state = 'suspended';
    destination = {};
    constructor() {
      created++;
    }
    close() {
      closed++;
      return Promise.resolve();
    }
    resume() {
      resumed++;
      this.state = 'running';
      return Promise.resolve();
    }
    async decodeAudioData(data: ArrayBuffer) {
      if (failDecode) throw new Error('EncodingError');
      const name = new TextDecoder().decode(data);
      decoded.push(name);
      return { name };
    }
    createBufferSource() {
      const src = {
        buffer: null as { name: string } | null,
        connect: (n: unknown) => n,
        start() {
          started.push(src.buffer?.name ?? '?');
        },
      };
      return src;
    }
  };
});

afterEach(() => {
  g.AudioContext = savedCtx;
  g.fetch = savedFetch;
  setSoundFailureReporter(undefined);
  resetSoundsForTest();
  updateTradePrefs(() => EMPTY_TRADE_PREFS);
});

describe('loading and playing', () => {
  test('first play fetches, decodes, then plays; later plays reuse the buffer', async () => {
    playSound('fill');
    await settle();
    expect(fetched).toEqual(['/sounds/fill.mp3']);
    expect(started).toEqual(['/sounds/fill.mp3']);
    playSound('fill');
    // Cached: plays synchronously, no second fetch / decode
    expect(started).toHaveLength(2);
    expect(fetched).toHaveLength(1);
    expect(decoded).toHaveLength(1);
    expect(created).toBe(1);
  });

  test('a gesture resumes the context and warms the enabled sounds', async () => {
    unlockSounds();
    await settle();
    expect(resumed).toBe(1);
    expect(fetched.sort()).toEqual([
      '/sounds/alert.mp3',
      '/sounds/fill.mp3',
      '/sounds/sl-locked.mp3',
      '/sounds/sl.mp3',
      '/sounds/tp.mp3',
    ]);
    expect(started).toEqual([]);
    playFillSound();
    // Already decoded: the ack's chime doesn't wait on the network
    expect(started).toEqual(['/sounds/fill.mp3']);
  });

  test('a load slower than the late-play window stays silent', async () => {
    let now = 1_000;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    try {
      playSound('alert');
      now += 5_000;
      await settle();
      expect(started).toEqual([]);
      // Still cached for next time
      playSound('alert');
      expect(started).toEqual(['/sounds/alert.mp3']);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('failures are silent', () => {
  test('a decode failure plays nothing, and the next play tries again', async () => {
    failDecode = true;
    expect(() => playSound('fill')).not.toThrow();
    await settle();
    expect(started).toEqual([]);
    // Once from the cache, once more from the network past it
    expect(fetched).toHaveLength(2);
    expect(fetched[1]).toStartWith('/sounds/fill.mp3?fresh=');
    failDecode = false;
    playSound('fill');
    await settle();
    expect(fetched).toHaveLength(3);
    expect(started).toEqual(['/sounds/fill.mp3']);
    // Recorded and reported, silent to the user
    expect(soundStatus().failures.map((f) => f.stage)).toEqual([
      'decode',
      'decode',
    ]);
    expect(reports[0]).toEqual({
      stage: 'decode',
      sound: 'fill',
      reason: 'Error',
    });
  });

  test('a cached copy that is not the mp3 is fetched again past the cache, and plays', async () => {
    // 2026-12-14: a PWA where no sound played at all; a page cached in the
    // file's place fails the same way on every play unless refetched
    const inits: (RequestInit | undefined)[] = [];
    g.fetch = (async (url: string, init?: RequestInit) => {
      fetched.push(url);
      inits.push(init);
      const fresh = url.includes('?fresh=');
      return new Response(
        new TextEncoder().encode(fresh ? '/sounds/alert.mp3' : '<html>'),
        {
          headers: { 'content-type': fresh ? 'audio/mpeg' : 'text/html' },
        },
      );
    }) as unknown as typeof fetch;
    playSound('alert');
    await settle();
    await settle();
    expect(fetched).toHaveLength(2);
    expect(inits[1]?.cache).toBe('no-store');
    expect(started).toEqual(['/sounds/alert.mp3']);
    expect(reports.map((r) => r.stage)).toEqual(['not_audio']);
    // Healed for the page: the next play is the decoded buffer
    playSound('alert');
    expect(started).toHaveLength(2);
    expect(fetched).toHaveLength(2);
  });

  test('a network failure is not retried (the network is what failed)', async () => {
    fetchStatus = 404;
    playSound('alert');
    await settle();
    expect(fetched).toEqual(['/sounds/alert.mp3']);
    expect(reports.map((r) => r.stage)).toEqual(['fetch']);
  });

  test('a missing file (404) or a network error plays nothing', async () => {
    fetchStatus = 404;
    playSound('alert');
    await settle();
    g.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    playSound('alert');
    await settle();
    expect(started).toEqual([]);
    expect(decoded).toEqual([]);
  });

  test('no Web Audio at all: nothing, no fetch', async () => {
    g.AudioContext = undefined;
    expect(() => playAlertSound()).not.toThrow();
    unlockSounds();
    await settle();
    expect(fetched).toEqual([]);
  });
});

describe('the sound toggles are independent', () => {
  test('alert sound is on when never set; an unreadable value falls back', () => {
    expect(alertSoundOf(EMPTY_TRADE_PREFS)).toBe(true);
    expect(alertSoundOf({ alertSound: false })).toBe(false);
    expect(resolveTradePrefs({ alertSound: 'no' })).toEqual(EMPTY_TRADE_PREFS);
  });

  test('fill off: fill silent, alert still plays', async () => {
    updateTradePrefs((d) => ({ ...d, fillSound: false }));
    playFillSound();
    playAlertSound();
    await settle();
    expect(started).toEqual(['/sounds/alert.mp3']);
  });

  test('alert off: alert silent, fill still plays; unlock warms only fill', async () => {
    updateTradePrefs((d) => ({ ...d, alertSound: false, tpslSound: false }));
    unlockSounds();
    await settle();
    expect(fetched).toEqual(['/sounds/fill.mp3']);
    playAlertSound();
    playFillSound();
    await settle();
    expect(started).toEqual(['/sounds/fill.mp3']);
  });

  test('TP / SL on alone: unlock warms just its three (#2061)', async () => {
    updateTradePrefs((d) => ({ ...d, fillSound: false, alertSound: false }));
    unlockSounds();
    await settle();
    expect(fetched.sort()).toEqual([
      '/sounds/sl-locked.mp3',
      '/sounds/sl.mp3',
      '/sounds/tp.mp3',
    ]);
  });

  test('all off: gestures do not even create a context', async () => {
    updateTradePrefs((d) => ({
      ...d,
      fillSound: false,
      alertSound: false,
      tpslSound: false,
    }));
    unlockSounds();
    playFillSound();
    playAlertSound();
    await settle();
    expect(created).toBe(0);
    expect(fetched).toEqual([]);
  });
});

describe('a context that stops working is replaced on the next gesture', () => {
  /**
   * 2026-12-14, a macOS PWA: even the settings' preview, played inside a
   * click, was silent until the page reloaded. The context was kept for
   * the page's life, so one that stopped making sound never got replaced
   */
  let resumeWorks: boolean;
  let clock: number;
  let audioClock: number;
  let nowSpy: ReturnType<typeof spyOn>;
  let instances: { state: string }[];

  beforeEach(() => {
    resumeWorks = true;
    instances = [];
    clock = 10_000;
    audioClock = 0;
    nowSpy = spyOn(Date, 'now').mockImplementation(() => clock);
    g.AudioContext = class {
      state = 'suspended';
      destination = {};
      get currentTime() {
        return audioClock;
      }
      constructor() {
        created++;
        instances.push(this);
      }
      close() {
        closed++;
        this.state = 'closed';
        return Promise.resolve();
      }
      resume() {
        resumed++;
        if (resumeWorks) this.state = 'running';
        return Promise.resolve();
      }
      async decodeAudioData(data: ArrayBuffer) {
        return { name: new TextDecoder().decode(data) };
      }
      createBufferSource() {
        const src = {
          buffer: null as { name: string } | null,
          connect: (n: unknown) => n,
          start() {
            started.push(src.buffer?.name ?? '?');
          },
        };
        return src;
      }
    };
  });

  afterEach(() => nowSpy.mockRestore());

  test('a resume that never takes: the next gesture makes a new context', () => {
    resumeWorks = false;
    unlockSounds();
    expect(created).toBe(1);
    expect(soundsReady()).toBe(false);
    // The same tap's pointerup a few ms later: too soon to call it stuck
    clock += 5;
    unlockSounds();
    expect(created).toBe(1);
    // A later tap: the first resume never took
    clock += 2_000;
    resumeWorks = true;
    unlockSounds();
    expect(closed).toBe(1);
    expect(created).toBe(2);
    expect(soundsReady()).toBe(true);
    expect(reports.map((r) => r.stage)).toEqual(['stuck']);
  });

  test('"running" with a clock that stopped: replaced; a clock that moves: kept', () => {
    unlockSounds();
    clock += 3_000;
    audioClock += 3;
    unlockSounds();
    expect(created).toBe(1);
    // the output went away under it: the clock stands still
    clock += 3_000;
    unlockSounds();
    expect(closed).toBe(1);
    expect(created).toBe(2);
    expect(reports.map((r) => r.stage)).toEqual(['stalled']);
  });

  test('two gestures close together never judge the clock', () => {
    unlockSounds();
    clock += 500;
    unlockSounds();
    expect(created).toBe(1);
  });

  test('a closed context: a play replaces it, keeping the decoded sounds', async () => {
    unlockSounds();
    await settle();
    expect(soundStatus().state).toBe('running');
    // closed under us, outside any gesture
    const live = instances.at(-1);
    if (live) live.state = 'closed';
    const fetchedBefore = fetched.length;
    playAlertSound();
    expect(created).toBe(2);
    // decoded buffers aren't tied to a context: no refetch, it plays
    expect(fetched.length).toBe(fetchedBefore);
    expect(started).toEqual(['/sounds/alert.mp3']);
  });
});

describe('silent mode (iPhone / iPad)', () => {
  const nav = globalThis.navigator as unknown as Record<string, unknown>;
  const saved = {
    audioSession: Object.getOwnPropertyDescriptor(nav, 'audioSession'),
    maxTouchPoints: Object.getOwnPropertyDescriptor(nav, 'maxTouchPoints'),
  };
  let session: { type: string };

  /** The Audio Session API, on a touch device or not */
  function device(touchPoints: number, api = true) {
    session = { type: 'auto' };
    Object.defineProperty(nav, 'audioSession', {
      configurable: true,
      value: api ? session : undefined,
    });
    Object.defineProperty(nav, 'maxTouchPoints', {
      configurable: true,
      value: touchPoints,
    });
  }

  afterEach(() => {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(nav, k, d);
      else delete nav[k];
    }
  });

  test('off unless set: follows the device', () => {
    expect(soundInSilentModeOf(resolveTradePrefs({}))).toBe(false);
    expect(
      soundInSilentModeOf(resolveTradePrefs({ soundInSilentMode: true })),
    ).toBe(true);
  });

  test('the row is offered only where silent mode exists', () => {
    device(5);
    expect(silentModeSettable()).toBe(true);
    // a Mac: Safari has the API, the Mac has no silent mode
    device(0);
    expect(silentModeSettable()).toBe(false);
    // older iOS / not Safari-based: nothing to set
    device(5, false);
    expect(silentModeSettable()).toBe(false);
  });

  test('on: the session plays as media, in a context made after the switch', async () => {
    device(5);
    unlockSounds();
    expect(session.type).toBe('auto');
    expect(created).toBe(1);
    updateTradePrefs((d) => ({ ...d, soundInSilentMode: true }));
    // the switch's tap: the context made under "auto" is replaced
    unlockSounds();
    expect(session.type).toBe('playback');
    expect(closed).toBe(1);
    expect(created).toBe(2);
    await settle();
    playAlertSound();
    expect(started).toEqual(['/sounds/alert.mp3']);
    // a later gesture under the same type keeps the context
    unlockSounds();
    expect(created).toBe(2);
    // off again: back to the device's rules — `ambient` spelled out, since
    // `auto` after `playback` kept an iPad ringing in silent mode until a
    // reload (2026-12-08)
    updateTradePrefs((d) => ({ ...d, soundInSilentMode: false }));
    unlockSounds();
    expect(session.type).toBe('ambient');
    expect(created).toBe(3);
    // and stays put on later gestures
    unlockSounds();
    playAlertSound();
    expect(session.type).toBe('ambient');
    expect(created).toBe(3);
  });

  test('never turned on: the session is left at the browser default', () => {
    device(5);
    unlockSounds();
    playAlertSound();
    unlockSounds();
    expect(session.type).toBe('auto');
    expect(created).toBe(1);
    expect(closed).toBe(0);
  });

  test('changed outside a gesture (the setting arrives from the server): the type follows, the context stays', () => {
    device(5);
    unlockSounds();
    updateTradePrefs((d) => ({ ...d, soundInSilentMode: true }));
    playAlertSound();
    expect(session.type).toBe('playback');
    // a context made now would start suspended and play nothing
    expect(closed).toBe(0);
    expect(created).toBe(1);
  });

  test('without the API nothing is touched', () => {
    device(5, false);
    updateTradePrefs((d) => ({ ...d, soundInSilentMode: true }));
    unlockSounds();
    unlockSounds();
    expect(created).toBe(1);
    expect(closed).toBe(0);
  });
});
