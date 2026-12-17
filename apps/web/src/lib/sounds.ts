import { useEffect } from 'react';
import {
  alertSoundNow,
  fillSoundNow,
  soundInSilentModeNow,
  tpslSoundNow,
} from '@/lib/trade-prefs';

/**
 * UI sounds played from baked mp3 files (public/sounds, rendered by
 * scripts/sounds/generate.ts — synthesized by us, so the open-source
 * edition ships them too; #2021).
 *
 * Web Audio rather than `<audio>` / `new Audio()`: an AudioContext unlocked
 * once by a gesture can then play any number of times without one, which
 * is what a fill ack landing after an await, or a price alert firing in a
 * background tab, needs. An HTMLAudioElement needs its own activation per
 * element on iOS. Plays in a background tab too (user decision 2026-10-28):
 * that's when the sound is most useful.
 *
 * Failure is always silent: a missing file, an offline first load, a codec
 * the browser can't decode — a sound is never worth breaking the toast or
 * the alert it accompanies. Silent to the user, not to us: each is recorded
 * (`hokoSounds()` in the console) and reported once per page (Diagnostics,
 * at the end), and the context and the cached files heal themselves where
 * they can (2026-12-14).
 *
 * Silent mode (2026-12-08, an iPad user heard nothing where the Mac rang):
 * iOS / iPadOS file Web Audio with the ringer ("ambient"), so the switch /
 * Control Center's silent mode mutes it however loud the media volume is.
 * The trade settings' "play in silent mode" (`soundInSilentMode`, off by
 * default) sets the Audio Session API's type to `playback` (iOS 16.4+),
 * which ignores silent mode — and, as media does, interrupts other audio
 * rather than mixing with it. Without the API (older iOS, everything not
 * Safari-based) there's nothing to set and the row isn't shown.
 *
 * Turning it off sets `ambient`, not back to `auto` (2026-12-08, the same
 * iPad): after `playback`, `auto` kept the page playing as media — sounds
 * still rang in silent mode until a reload. `ambient` is what Web Audio
 * gets by default anyway (follows silent mode, mixes with other audio), so
 * a page that never turned the setting on is left at `auto` untouched.
 */

/**
 * `tp` / `sl` / `sl-locked`: a take profit, a stop at a loss, a stop that
 * closed at break-even or better (#2061, lib/tpsl-sound.ts picks)
 */
export type SoundName = 'fill' | 'alert' | 'tp' | 'sl' | 'sl-locked';

const URLS: Readonly<Record<SoundName, string>> = {
  fill: '/sounds/fill.mp3',
  alert: '/sounds/alert.mp3',
  tp: '/sounds/tp.mp3',
  sl: '/sounds/sl.mp3',
  'sl-locked': '/sounds/sl-locked.mp3',
};

/**
 * A sound requested before its file finished loading still plays once it
 * has, but only this soon after: a chime arriving seconds late (a slow
 * network on first use) no longer lines up with the toast it belongs to
 */
const LATE_PLAY_MS = 1500;

type AudioContextCtor = new () => AudioContext;

let ctx: AudioContext | null = null;
/** The session type `ctx` was made under (undefined: no Audio Session API) */
let ctxSession: SessionType | undefined;
const buffers = new Map<SoundName, AudioBuffer>();
const loading = new Map<SoundName, Promise<AudioBuffer | null>>();

/** Media (ignores silent mode) or the device's rules (the default) */
type SessionType = 'playback' | 'ambient';

/** WebKit's Audio Session API: `navigator.audioSession.type` */
interface AudioSessionLike {
  type: string;
}

function audioSession(): AudioSessionLike | undefined {
  const n = (globalThis as { navigator?: { audioSession?: AudioSessionLike } })
    .navigator;
  return n?.audioSession;
}

/**
 * Whether this device has a silent mode the setting can override: the
 * Audio Session API on a touch device (an iPhone / iPad; a Mac's Safari has
 * the API but no silent mode to override)
 */
export function silentModeSettable(): boolean {
  if (!audioSession()) return false;
  const n = (globalThis as { navigator?: { maxTouchPoints?: number } })
    .navigator;
  return (n?.maxTouchPoints ?? 0) > 0;
}

function wantedSession(): SessionType {
  return soundInSilentModeNow() ? 'playback' : 'ambient';
}

/**
 * The type to write, or undefined to leave it: `auto` already means
 * `ambient` for Web Audio, and only a page that went `playback` needs
 * pulling back — explicitly, since `auto` there kept it on media
 */
function sessionToSet(
  current: string,
  want: SessionType,
): SessionType | undefined {
  if (current === want) return undefined;
  if (want === 'ambient' && current === 'auto') return undefined;
  return want;
}

/**
 * Sets the session type the setting asks for. A context made under the
 * other type is closed so the next one picks the new type up — only inside
 * a gesture (`unlockSounds`): a context made outside one starts suspended
 * and an alert would then play nothing. Decoded buffers aren't tied to a
 * context and are kept
 */
function applySession(inGesture: boolean): void {
  const s = audioSession();
  if (!s) return;
  const want = wantedSession();
  const next = sessionToSet(s.type, want);
  if (next) {
    try {
      s.type = next;
    } catch {
      // An unknown type on some build: leave the session as it was
    }
  }
  if (inGesture && ctx && ctxSession !== want) {
    void ctx.close().catch(() => {});
    ctx = null;
  }
}

// —— Keeping the context alive ——
//
// 2026-12-14, a macOS PWA: alerts reached the page, but no sound played —
// not even the settings' preview, played inside a click — until the page
// was reloaded. The context was made once and kept for the page's life, so
// once it stopped making sound (a sleep / wake, an output device change,
// WebKit parking it) nothing ever replaced it. Every gesture now checks it
// and, if it isn't working, makes a new one right there, inside the
// gesture, where a new context is allowed to start. Decoded buffers aren't
// tied to a context and are kept.

/**
 * A resume asked for in a gesture and still not running this long after:
 * the context won't come back (a later gesture replaces it). Generous next
 * to the milliseconds a resume takes, short next to how far apart two
 * gestures usually are
 */
const STUCK_MS = 1000;

/**
 * Says "running" but its clock didn't move: under a quarter of the wall
 * time, over at least this much wall time. A running context's
 * `currentTime` follows the wall clock; one that stalled (the output went
 * away under it) stops there
 */
const STALL_WINDOW_MS = 2000;

/** When a gesture last asked a not-running context to resume */
let resumeAskedAt: number | undefined;
/** The clock seen at the last gesture that found the context running */
let clockMark: { audio: number; wall: number } | undefined;

type BrokenReason = 'closed' | 'stuck' | 'stalled';

function brokenReason(c: AudioContext, now: number): BrokenReason | undefined {
  const state = c.state as string;
  if (state === 'closed') return 'closed';
  if (state !== 'running') {
    return resumeAskedAt !== undefined && now - resumeAskedAt > STUCK_MS
      ? 'stuck'
      : undefined;
  }
  const audio = c.currentTime;
  if (clockMark && typeof audio === 'number') {
    const wall = now - clockMark.wall;
    if (wall >= STALL_WINDOW_MS && (audio - clockMark.audio) * 1000 < wall / 4)
      return 'stalled';
  }
  return undefined;
}

/** Records how this gesture left the context, for the next one to judge */
function markGesture(c: AudioContext, now: number): void {
  if ((c.state as string) === 'running') {
    resumeAskedAt = undefined;
    const audio = c.currentTime;
    clockMark = typeof audio === 'number' ? { audio, wall: now } : undefined;
    return;
  }
  clockMark = undefined;
  resumeAskedAt ??= now;
}

function dropContext(): void {
  const old = ctx;
  ctx = null;
  resumeAskedAt = undefined;
  clockMark = undefined;
  if (old) void old.close().catch(() => {});
}

function audioContext(): AudioContext | null {
  if (ctx) return ctx;
  const g = globalThis as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
  } catch (e) {
    noteFailure('context', undefined, e);
    return null;
  }
  ctxSession = audioSession() ? wantedSession() : undefined;
  return ctx;
}

function resume(c: AudioContext): void {
  // iOS also parks a running context as "interrupted" after a call / the
  // app going to the background, so anything but running gets a resume
  if (c.state !== 'running')
    void c.resume().catch((e) => noteFailure('resume', undefined, e));
}

// —— Loading ——
//
// The files come from the PWA precache. A cached copy that isn't the mp3
// (an HTML page cached in its place, a truncated download) fails the same
// way on every play, since every fetch is answered from the same cache
// entry. So a file that isn't playable is fetched once more from the
// network, past the precache: workbox matches precache entries on the exact
// URL, and a query string it doesn't ignore takes it out of the match.

/**
 * decodeAudioData in both its forms: old Safari has only the callbacks
 * (returning undefined), newer browsers return a promise and may call the
 * callbacks too — whichever settles first wins
 */
function decode(c: AudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    const p = c.decodeAudioData(data, resolve, reject) as
      | Promise<AudioBuffer>
      | undefined;
    if (p && typeof p.then === 'function') p.then(resolve, reject);
  });
}

/** A content type that can't be an mp3 (absent = unknown, let decode try) */
function notAudio(res: Response): boolean {
  const type = res.headers.get('content-type');
  if (!type) return false;
  return !/^(audio\/|application\/octet-stream)/i.test(type);
}

/** One fetch + decode; throws a `SoundLoadError` naming the stage */
async function fetchDecoded(
  c: AudioContext,
  url: string,
  init?: RequestInit,
): Promise<AudioBuffer> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new SoundLoadError('fetch', e);
  }
  if (!res.ok) throw new SoundLoadError('fetch', `HTTP ${res.status}`);
  if (notAudio(res))
    throw new SoundLoadError('not_audio', res.headers.get('content-type'));
  const data = await res.arrayBuffer();
  try {
    return await decode(c, data);
  } catch (e) {
    throw new SoundLoadError('decode', e);
  }
}

class SoundLoadError extends Error {
  constructor(
    readonly stage: FailureStage,
    readonly detail: unknown,
  ) {
    super(stage);
  }
}

/**
 * Fetch + decode once, cached. A failure is not cached: the next play tries
 * again (the PWA precache or the network may be back by then). A file that
 * fails from the cache is tried once more from the network (above); a
 * network error isn't — the network is what failed
 */
function load(c: AudioContext, name: SoundName): Promise<AudioBuffer | null> {
  const cached = buffers.get(name);
  if (cached) return Promise.resolve(cached);
  const inFlight = loading.get(name);
  if (inFlight) return inFlight;
  const p = (async () => {
    try {
      let decoded: AudioBuffer;
      try {
        decoded = await fetchDecoded(c, URLS[name]);
      } catch (e) {
        if (!(e instanceof SoundLoadError) || e.stage === 'fetch') throw e;
        noteFailure(e.stage, name, e.detail);
        decoded = await fetchDecoded(c, `${URLS[name]}?fresh=${Date.now()}`, {
          cache: 'no-store',
        });
      }
      buffers.set(name, decoded);
      return decoded;
    } catch (e) {
      if (e instanceof SoundLoadError) noteFailure(e.stage, name, e.detail);
      else noteFailure('fetch', name, e);
      return null;
    } finally {
      loading.delete(name);
    }
  })();
  loading.set(name, p);
  return p;
}

function start(c: AudioContext, b: AudioBuffer, name: SoundName): void {
  try {
    const src = c.createBufferSource();
    src.buffer = b;
    src.connect(c.destination);
    src.start();
  } catch (e) {
    // A sound is never worth breaking the caller over
    noteFailure('start', name, e);
  }
}

// —— Playing ——

/** Plays a sound now (or as soon as it has loaded, within LATE_PLAY_MS) */
export function playSound(name: SoundName): void {
  applySession(false);
  // A closed context can't play; a new one made outside a gesture starts
  // suspended and may not either, but it's the only chance this play has
  if (ctx && (ctx.state as string) === 'closed') dropContext();
  const c = audioContext();
  if (!c) return;
  resume(c);
  const ready = buffers.get(name);
  if (ready) {
    start(c, ready, name);
    return;
  }
  const asked = Date.now();
  void load(c, name).then((b) => {
    if (b && Date.now() - asked <= LATE_PLAY_MS) start(c, b, name);
  });
}

/** The price alert sound, behind its account toggle (lib/trade-prefs) */
export function playAlertSound(): void {
  if (alertSoundNow()) playSound('alert');
}

/**
 * Whether this tab can play right now without a gesture: a context that
 * a gesture already got running. A tab that was never clicked since it
 * loaded (a background tab, a PWA window just reloaded by an update) can't
 * — so when several tabs race to play one event, the ones that can go
 * first (lib/tpsl-sound `playOnce`)
 */
export function soundsReady(): boolean {
  return ctx !== null && ctx.state === 'running';
}

function enabledSounds(): SoundName[] {
  const on: SoundName[] = [];
  if (fillSoundNow()) on.push('fill');
  if (alertSoundNow()) on.push('alert');
  if (tpslSoundNow()) on.push('tp', 'sl', 'sl-locked');
  return on;
}

/**
 * The ack / alert arrives outside any user activation, and iOS / Safari
 * (and Chrome's autoplay policy) only let a context start inside one. So
 * the context is created and resumed on the user's gestures beforehand; the
 * play itself then needs none. The same gesture warms the buffer cache, so
 * the first fill doesn't wait on a fetch, and replaces a context that
 * stopped working (above). With every sound turned off no context is even
 * created
 */
export function unlockSounds(): void {
  const on = enabledSounds();
  if (on.length === 0) return;
  applySession(true);
  const now = Date.now();
  if (ctx) {
    const reason = brokenReason(ctx, now);
    if (reason) {
      noteFailure(
        reason === 'closed' ? 'context' : reason,
        undefined,
        ctx.state,
      );
      dropContext();
    }
  }
  const c = audioContext();
  if (!c) return;
  resume(c);
  markGesture(c, now);
  for (const name of on) void load(c, name);
}

/**
 * pointerdown alone isn't enough: for touch, browsers grant user activation
 * on pointerup / touchend, not on the down
 */
const UNLOCK_EVENTS = ['pointerdown', 'pointerup', 'touchend', 'keydown'];

/** Mounted once at the App root */
export function useSoundUnlock(): void {
  useEffect(() => {
    const on = () => unlockSounds();
    for (const e of UNLOCK_EVENTS) {
      window.addEventListener(e, on, { capture: true, passive: true });
    }
    // For the console of a device where sounds don't play (Safari: Develop
    // › the device › the page): `hokoSounds()`
    const w = window as { hokoSounds?: () => SoundStatus };
    w.hokoSounds = soundStatus;
    return () => {
      for (const e of UNLOCK_EVENTS) {
        window.removeEventListener(e, on, { capture: true });
      }
      if (w.hokoSounds === soundStatus) w.hokoSounds = undefined;
    };
  }, []);
}

// —— Diagnostics ——
//
// Every failure above stays silent to the user (a sound is never worth an
// error toast), which left a muted device with nothing to go on. Each is
// recorded here (`hokoSounds()` in the console) and reported once per page
// per kind (`setSoundFailureReporter`; the App root passes trackBlocker,
// which dedupes): enough to tell a bad cached file from a
// context that won't start without asking the user to run anything.

type FailureStage =
  | 'context'
  | 'resume'
  | 'stuck'
  | 'stalled'
  | 'fetch'
  | 'not_audio'
  | 'decode'
  | 'start';

interface SoundFailure {
  stage: FailureStage;
  sound: SoundName | undefined;
  detail: string;
  at: number;
}

const FAILURES_KEPT = 20;
const failures: SoundFailure[] = [];

function detailOf(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`.slice(0, 160);
  return String(e).slice(0, 160);
}

function noteFailure(
  stage: FailureStage,
  sound: SoundName | undefined,
  e: unknown,
): void {
  const detail = detailOf(e);
  failures.push({ stage, sound, detail, at: Date.now() });
  if (failures.length > FAILURES_KEPT) failures.shift();
  try {
    reporter?.({
      stage,
      sound: sound ?? null,
      // The error's kind, not its text: the same failure says it differently
      // per browser, and a free-text property defeats the per-page dedupe
      reason: e instanceof Error ? e.name : stage,
    });
  } catch {
    // Reporting a failed sound must not fail anything else
  }
}

export interface SoundFailureReport {
  stage: FailureStage;
  sound: SoundName | null;
  reason: string;
}

let reporter: ((r: SoundFailureReport) => void) | undefined;

/**
 * Where failures are reported: the App root passes telemetry's
 * `trackBlocker` (deduped per page). Injected rather than imported so this
 * module stays free of the PostHog build constants it would drag into every
 * test that plays a sound
 */
export function setSoundFailureReporter(
  next: ((r: SoundFailureReport) => void) | undefined,
): void {
  reporter = next;
}

interface SoundStatus {
  state: string | null;
  currentTime: number | null;
  sampleRate: number | null;
  session: string | null;
  loaded: SoundName[];
  enabled: SoundName[];
  failures: SoundFailure[];
}

export function soundStatus(): SoundStatus {
  return {
    state: ctx?.state ?? null,
    currentTime: typeof ctx?.currentTime === 'number' ? ctx.currentTime : null,
    sampleRate: typeof ctx?.sampleRate === 'number' ? ctx.sampleRate : null,
    session: audioSession()?.type ?? null,
    loaded: [...buffers.keys()],
    enabled: enabledSounds(),
    failures: [...failures],
  };
}

export function resetSoundsForTest(): void {
  ctx = null;
  ctxSession = undefined;
  resumeAskedAt = undefined;
  clockMark = undefined;
  buffers.clear();
  loading.clear();
  failures.length = 0;
}
