/**
 * Synthesizes the web app's UI sounds (fill chime, price-alert chime) from
 * scratch and encodes them to mp3.
 *
 * Why synthesize instead of downloading: every byte is ours, so the
 * open-source edition can ship the files with no third-party license to track
 * (issue #2021). Why bake to mp3 instead of synthesizing live in the browser
 * like the old fill sound did: a pleasant bell needs inharmonic partials,
 * per-partial envelopes and a reverb tail, which is a lot of Web Audio graph
 * to build per play and sounds different across browsers' oscillators; a
 * decoded buffer plays identically everywhere.
 *
 * Deterministic: pure math, no randomness without a fixed seed, and `lame`
 * writes no timestamp, so re-running yields byte-identical files (with the
 * same lame build: 3.100 here; another encoder version may differ, which is
 * what --check would then report).
 *
 *   bun run sounds:gen                                  # write apps/web/public/sounds
 *   bun run sounds:gen --check                          # verify the committed files
 *   bun scripts/sounds/generate.ts --candidates <dir>   # all candidates, to audition
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SR = 44100;

type Buf = Float32Array;

function buf(seconds: number): Buf {
  return new Float32Array(Math.ceil(seconds * SR));
}

/** One partial of a struck tone: frequency ratio, level, decay time constant */
type Partial = { ratio: number; gain: number; decay: number };

/**
 * A struck / mallet tone as a sum of exponentially decaying sines. Higher
 * partials decay faster, which is what makes a mallet sound "wooden" or
 * "glassy" rather than like an organ
 */
function strike(
  out: Buf,
  at: number,
  hz: number,
  partials: readonly Partial[],
  level: number,
  attack = 0.002,
): void {
  const start = Math.round(at * SR);
  const atk = Math.max(1, Math.round(attack * SR));
  for (const p of partials) {
    const f = hz * p.ratio;
    if (f >= SR / 2) continue;
    const w = (2 * Math.PI * f) / SR;
    const len = Math.min(out.length - start, Math.round(p.decay * 7 * SR));
    for (let i = 0; i < len; i++) {
      const env = Math.exp(-i / (p.decay * SR)) * (i < atk ? i / atk : 1);
      out[start + i] =
        (out[start + i] ?? 0) + level * p.gain * env * Math.sin(w * i);
    }
  }
}

/**
 * Two-operator FM bell (Chowning): a modulator at a non-integer ratio gives
 * the inharmonic spectrum of a bell, and a decaying modulation index makes
 * the tone start bright and mellow out, like a real strike
 */
function fmBell(
  out: Buf,
  at: number,
  hz: number,
  opts: {
    ratio: number;
    index: number;
    decay: number;
    indexDecay: number;
    level: number;
  },
): void {
  const start = Math.round(at * SR);
  const len = Math.min(out.length - start, Math.round(opts.decay * 7 * SR));
  const wc = (2 * Math.PI * hz) / SR;
  const wm = (2 * Math.PI * hz * opts.ratio) / SR;
  const atk = Math.round(0.002 * SR);
  for (let i = 0; i < len; i++) {
    const idx = opts.index * Math.exp(-i / (opts.indexDecay * SR));
    const env = Math.exp(-i / (opts.decay * SR)) * (i < atk ? i / atk : 1);
    out[start + i] =
      (out[start + i] ?? 0) +
      opts.level * env * Math.sin(wc * i + idx * Math.sin(wm * i));
  }
}

/**
 * Small Schroeder reverb (4 parallel combs → 2 allpasses). Only a short,
 * quiet tail: enough to take the "dry beep" edge off, not enough to smear a
 * sub-second UI sound
 */
function reverb(input: Buf, mix: number, roomScale = 1): Buf {
  const combs = [1116, 1188, 1277, 1356].map((d) => Math.round(d * roomScale));
  const fb = 0.72;
  const damp = 0.35;
  const wet = new Float32Array(input.length);
  for (const d of combs) {
    const line = new Float32Array(d);
    let pos = 0;
    let lp = 0;
    for (let i = 0; i < input.length; i++) {
      const y = line[pos] ?? 0;
      lp = y * (1 - damp) + lp * damp;
      line[pos] = (input[i] ?? 0) + lp * fb;
      wet[i] = (wet[i] ?? 0) + y / combs.length;
      pos = (pos + 1) % d;
    }
  }
  for (const d of [556, 441]) {
    const line = new Float32Array(d);
    let pos = 0;
    for (let i = 0; i < wet.length; i++) {
      const b = line[pos] ?? 0;
      const x = wet[i] ?? 0;
      const y = -x + b;
      line[pos] = x + b * 0.5;
      wet[i] = y;
      pos = (pos + 1) % d;
    }
  }
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    out[i] = (input[i] ?? 0) * (1 - mix) + (wet[i] ?? 0) * mix;
  }
  return out;
}

/** Peak-normalize, then fade the last few ms so the file never ends on a click */
function finish(b: Buf, peakDb: number, fadeMs = 40): Buf {
  let peak = 0;
  for (const v of b) peak = Math.max(peak, Math.abs(v));
  const g = peak > 0 ? 10 ** (peakDb / 20) / peak : 0;
  const fade = Math.round((fadeMs / 1000) * SR);
  for (let i = 0; i < b.length; i++) {
    const tail = b.length - i;
    b[i] = (b[i] ?? 0) * g * (tail < fade ? tail / fade : 1);
  }
  return b;
}

function wav(b: Buf): Uint8Array {
  const data = new DataView(new ArrayBuffer(44 + b.length * 2));
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) data.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  data.setUint32(4, 36 + b.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, SR, true);
  data.setUint32(28, SR * 2, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  str(36, 'data');
  data.setUint32(40, b.length * 2, true);
  for (let i = 0; i < b.length; i++) {
    const s = Math.max(-1, Math.min(1, b[i] ?? 0));
    data.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return new Uint8Array(data.buffer);
}

// --- timbres -------------------------------------------------------------

/** Marimba: a bar tuned so partials sit near 1 : 4 : 10, decaying fast */
const MARIMBA: readonly Partial[] = [
  { ratio: 1, gain: 1, decay: 0.09 },
  { ratio: 3.98, gain: 0.32, decay: 0.035 },
  { ratio: 9.85, gain: 0.08, decay: 0.012 },
];

/** Glass / celesta: purer, longer ring, a faint inharmonic shimmer */
const GLASS: readonly Partial[] = [
  { ratio: 1, gain: 1, decay: 0.16 },
  { ratio: 2.76, gain: 0.18, decay: 0.07 },
  { ratio: 5.4, gain: 0.06, decay: 0.03 },
];

/** Kalimba: strong fundamental, a bright tine partial that dies almost at once */
const KALIMBA: readonly Partial[] = [
  { ratio: 1, gain: 1, decay: 0.12 },
  { ratio: 5.92, gain: 0.25, decay: 0.018 },
  { ratio: 2.0, gain: 0.08, decay: 0.05 },
];

/** Vibraphone: aluminium bar, 1 : 4 : 10 like marimba but rings much longer */
const VIBES: readonly Partial[] = [
  { ratio: 1, gain: 1, decay: 0.38 },
  { ratio: 3.99, gain: 0.22, decay: 0.12 },
  { ratio: 9.9, gain: 0.05, decay: 0.04 },
];

const NOTE = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

/** Seeded PRNG (mulberry32): noise that renders the same bytes every run */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A band-passed noise burst (RBJ biquad): the mechanical "cha" of a till
 * drawer, the scrape of a coin
 */
function noiseBurst(
  out: Buf,
  at: number,
  opts: { hz: number; q: number; decay: number; level: number; seed: number },
): void {
  const r = rng(opts.seed);
  const start = Math.round(at * SR);
  const len = Math.min(out.length - start, Math.round(opts.decay * 7 * SR));
  const w0 = (2 * Math.PI * opts.hz) / SR;
  const alpha = Math.sin(w0) / (2 * opts.q);
  const a0 = 1 + alpha;
  const a1 = -2 * Math.cos(w0);
  const a2 = 1 - alpha;
  const atk = Math.round(0.001 * SR);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < len; i++) {
    const env = Math.exp(-i / (opts.decay * SR)) * (i < atk ? i / atk : 1);
    const x = (r() * 2 - 1) * env;
    const y = (alpha * x - alpha * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    out[start + i] = (out[start + i] ?? 0) + opts.level * y;
  }
}

/** A small metal coin: high, inharmonic, the upper partials dying first */
const COIN: readonly Partial[] = [
  { ratio: 1, gain: 1, decay: 0.22 },
  { ratio: 1.58, gain: 0.55, decay: 0.16 },
  { ratio: 2.31, gain: 0.4, decay: 0.11 },
  { ratio: 2.92, gain: 0.28, decay: 0.08 },
  { ratio: 3.61, gain: 0.18, decay: 0.05 },
];

/**
 * A coin dropped on a hard surface: the strike, then bounces coming faster
 * and softer until it settles
 */
function coinDrop(
  out: Buf,
  at: number,
  hz: number,
  level: number,
  bounces = 6,
  firstGap = 0.11,
): void {
  let t = at;
  let gap = firstGap;
  let lv = level;
  for (let k = 0; k < bounces; k++) {
    strike(out, t, hz * (1 + k * 0.003), COIN, lv, 0.0008);
    t += gap;
    gap *= 0.68;
    lv *= 0.62;
  }
}

// --- candidates ------------------------------------------------------------

export type Candidate = {
  id: string;
  /**
   * `sl-locked`: a stop that closed at break-even or better (moved up to
   * entry, or trailed into profit) — same family as `sl`, resolving upward
   */
  kind: 'fill' | 'alert' | 'tp' | 'sl' | 'sl-locked';
  title: string;
  description: string;
  render: () => Buf;
};

export const CANDIDATES: readonly Candidate[] = [
  {
    id: 'fill-a',
    kind: 'fill',
    title: 'Fill A · Marimba double-tap',
    description:
      'Two quick wooden marimba notes rising a fourth (G5 → C6): soft, short, a "done" nod.',
    render: () => {
      const b = buf(0.38);
      strike(b, 0, NOTE(79), MARIMBA, 0.8);
      strike(b, 0.075, NOTE(84), MARIMBA, 1);
      return finish(reverb(b, 0.14), -5);
    },
  },
  {
    id: 'fill-b',
    kind: 'fill',
    title: 'Fill B · Glass tick',
    description:
      'A single clear glass/celesta tap on E6 with a light shimmer: the most minimal, barely-there option.',
    render: () => {
      const b = buf(0.4);
      strike(b, 0, NOTE(88), GLASS, 1, 0.001);
      return finish(reverb(b, 0.18), -6);
    },
  },
  {
    id: 'fill-c',
    kind: 'fill',
    title: 'Fill C · Kalimba chord pluck',
    description:
      'Kalimba plucking a major third (C6 + E6, 25 ms apart): warm and round, a bit more "musical".',
    render: () => {
      const b = buf(0.4);
      strike(b, 0, NOTE(84), KALIMBA, 0.9);
      strike(b, 0.025, NOTE(88), KALIMBA, 0.75);
      return finish(reverb(b, 0.15), -5);
    },
  },
  {
    id: 'alert-a',
    kind: 'alert',
    title: 'Alert A · Rising bell triad',
    description:
      'Three FM bell strikes climbing C6 → E6 → G6, then ringing out: clearly "something happened", still friendly.',
    render: () => {
      const b = buf(1.1);
      const bell = { ratio: 1.4, index: 2.2, decay: 0.28, indexDecay: 0.08 };
      fmBell(b, 0, NOTE(84), { ...bell, level: 0.7 });
      fmBell(b, 0.13, NOTE(88), { ...bell, level: 0.8 });
      fmBell(b, 0.26, NOTE(91), { ...bell, decay: 0.4, level: 1 });
      return finish(reverb(b, 0.22), -3, 80);
    },
  },
  {
    id: 'alert-b',
    kind: 'alert',
    title: 'Alert B · Double ding',
    description:
      'A bright desk-bell strike on A6, repeated once (0.35 s apart): the classic "ding-ding", hard to miss.',
    render: () => {
      const b = buf(1.0);
      const bell = {
        ratio: 3.5,
        index: 1.6,
        decay: 0.22,
        indexDecay: 0.05,
      };
      fmBell(b, 0, NOTE(93), { ...bell, level: 1 });
      fmBell(b, 0.35, NOTE(93), { ...bell, decay: 0.3, level: 1 });
      return finish(reverb(b, 0.2), -3, 80);
    },
  },
  {
    id: 'alert-c',
    kind: 'alert',
    title: 'Alert C · Vibraphone arpeggio',
    description:
      'Vibraphone up-and-back arpeggio (E5 G5 B5 E6) with a slow tremolo: warmer and more melodic, longest of the three.',
    render: () => {
      const b = buf(1.15);
      const notes = [76, 79, 83, 88];
      notes.forEach((m, i) => {
        strike(b, i * 0.1, NOTE(m), VIBES, 0.6 + i * 0.12);
      });
      // Vibraphone motor tremolo: a gentle 6 Hz amplitude wobble
      for (let i = 0; i < b.length; i++) {
        b[i] =
          (b[i] ?? 0) *
          (1 - 0.18 * (0.5 - 0.5 * Math.cos((2 * Math.PI * 6 * i) / SR)));
      }
      return finish(reverb(b, 0.2), -3, 80);
    },
  },

  // --- take profit / stop loss (2026-12-08, first listening round) -------
  // Kept apart from fill (marimba G5 → C6) and alert (FM bell C6 E6 G6): a
  // take profit is bright and high, a stop is lower and falls, and a stop
  // that closed at break-even or better starts like the stop but comes back
  // up — "the stop was hit, the gain was kept".

  {
    id: 'tp-a',
    kind: 'tp',
    title: 'TP A · Glass sparkle',
    description:
      'Fast glass run G6 → C7 → E7 with the top note left ringing: light, high, unmistakably "good".',
    render: () => {
      const b = buf(0.9);
      strike(b, 0, NOTE(91), GLASS, 0.6, 0.001);
      strike(b, 0.06, NOTE(96), GLASS, 0.75, 0.001);
      strike(b, 0.12, NOTE(100), GLASS, 1, 0.001);
      strike(b, 0.12, NOTE(88), GLASS, 0.35, 0.001);
      return finish(reverb(b, 0.24), -4, 80);
    },
  },
  {
    id: 'tp-b',
    kind: 'tp',
    title: 'TP B · Coin chime',
    description:
      'Two bright metallic strikes a fourth apart (B6 → E7), the second one longer: a short "cha-ching" without the cash register.',
    render: () => {
      const b = buf(0.95);
      const coin = { ratio: 3.5, index: 1.3, decay: 0.16, indexDecay: 0.04 };
      fmBell(b, 0, NOTE(95), { ...coin, level: 0.75 });
      fmBell(b, 0.09, NOTE(100), { ...coin, decay: 0.3, level: 1 });
      return finish(reverb(b, 0.2), -4, 80);
    },
  },
  {
    id: 'tp-c',
    kind: 'tp',
    title: 'TP C · Kalimba lift',
    description:
      'Kalimba hop C6 → E6 → A6 ending on a soft A6 + C7 chord: warm and round, the gentlest of the three.',
    render: () => {
      const b = buf(0.9);
      strike(b, 0, NOTE(84), KALIMBA, 0.7);
      strike(b, 0.08, NOTE(88), KALIMBA, 0.8);
      strike(b, 0.16, NOTE(93), KALIMBA, 0.95);
      strike(b, 0.17, NOTE(96), KALIMBA, 0.5);
      return finish(reverb(b, 0.2), -4, 80);
    },
  },
  // Second round (user, 2026-12-08: "a take profit should sound like money
  // coming in"): coins and a till, all synthesized — no payment app's or
  // brand's own sound
  {
    id: 'tp-d',
    kind: 'tp',
    title: 'TP D · Coins dropping',
    description:
      'Two coins dropped on a counter (D7, then F7), each bouncing to a stop: money landing, no music.',
    render: () => {
      const b = buf(1.0);
      coinDrop(b, 0, NOTE(98), 1);
      coinDrop(b, 0.16, NOTE(101), 0.8, 6, 0.09);
      return finish(reverb(b, 0.16), -4, 80);
    },
  },
  {
    id: 'tp-e',
    kind: 'tp',
    title: 'TP E · Till cha-ching',
    description:
      'A till drawer\'s "cha" (a short mechanical rasp and thunk), then the bright "ching" of its bell with a coin on top.',
    render: () => {
      const b = buf(1.05);
      noiseBurst(b, 0, { hz: 3200, q: 1.1, decay: 0.03, level: 3.2, seed: 7 });
      strike(
        b,
        0,
        NOTE(55),
        [
          { ratio: 1, gain: 1, decay: 0.04 },
          { ratio: 2.7, gain: 0.3, decay: 0.015 },
        ],
        0.45,
      );
      const bell = { ratio: 3.5, index: 1.5, decay: 0.34, indexDecay: 0.05 };
      fmBell(b, 0.08, NOTE(100), { ...bell, level: 1 });
      fmBell(b, 0.08, NOTE(107), { ...bell, decay: 0.2, level: 0.35 });
      coinDrop(b, 0.2, NOTE(103), 0.45, 4, 0.07);
      return finish(reverb(b, 0.2), -3, 80);
    },
  },
  {
    id: 'tp-f',
    kind: 'tp',
    title: 'TP F · Coins pouring in',
    description:
      'A short shower of coins (about ten, quick and slightly uneven) closing on one bright ring: "a pile came in".',
    render: () => {
      const b = buf(1.1);
      const r = rng(2056);
      const pitches = [NOTE(98), NOTE(100), NOTE(101), NOTE(103)];
      let t = 0;
      for (let k = 0; k < 10; k++) {
        const hz = pitches[Math.floor(r() * pitches.length)] ?? NOTE(100);
        strike(b, t, hz * (0.99 + r() * 0.02), COIN, 0.45 + r() * 0.35, 0.0008);
        noiseBurst(b, t, {
          hz: 5000,
          q: 2,
          decay: 0.006,
          level: 0.6,
          seed: 100 + k,
        });
        t += 0.035 + r() * 0.035;
      }
      fmBell(b, t + 0.02, NOTE(103), {
        ratio: 3.5,
        index: 1.3,
        decay: 0.3,
        indexDecay: 0.05,
        level: 1,
      });
      return finish(reverb(b, 0.18), -3, 80);
    },
  },
  {
    id: 'sl-a',
    kind: 'sl',
    title: 'SL A · Low bell, falling',
    description:
      'Two darker bell strikes falling a minor third (E5 → C#5): serious, noticeable, not an alarm.',
    render: () => {
      const b = buf(1.0);
      const bell = { ratio: 1.4, index: 1.4, decay: 0.3, indexDecay: 0.06 };
      fmBell(b, 0, NOTE(76), { ...bell, level: 0.85 });
      fmBell(b, 0.18, NOTE(73), { ...bell, decay: 0.42, level: 1 });
      return finish(reverb(b, 0.22), -3, 80);
    },
  },
  {
    id: 'sl-b',
    kind: 'sl',
    title: 'SL B · Marimba falling minor',
    description:
      'Marimba A5 → F5 → D5 going down: the same instrument as the fill sound, clearly heading the other way.',
    render: () => {
      const b = buf(0.6);
      strike(b, 0, NOTE(81), MARIMBA, 0.75);
      strike(b, 0.1, NOTE(77), MARIMBA, 0.85);
      strike(b, 0.2, NOTE(74), MARIMBA, 1);
      return finish(reverb(b, 0.16), -4, 60);
    },
  },
  {
    id: 'sl-c',
    kind: 'sl',
    title: 'SL C · Soft double knock',
    description:
      'Two muted low wooden knocks (D5, D5): the most neutral — "a stop happened", no melody.',
    render: () => {
      const b = buf(0.5);
      const wood: readonly Partial[] = [
        { ratio: 1, gain: 1, decay: 0.05 },
        { ratio: 2.7, gain: 0.25, decay: 0.02 },
      ];
      strike(b, 0, NOTE(74), wood, 1);
      strike(b, 0.14, NOTE(74), wood, 0.85);
      return finish(reverb(b, 0.12), -4, 50);
    },
  },
  {
    id: 'sl-locked-a',
    kind: 'sl-locked',
    title: 'SL locked A · Low bell, falls and returns',
    description:
      "SL A's bell (E5 → C#5) then back up to E5: the stop is recognisable, but it lands where it started — gain kept.",
    render: () => {
      const b = buf(1.15);
      const bell = { ratio: 1.4, index: 1.4, decay: 0.28, indexDecay: 0.06 };
      fmBell(b, 0, NOTE(76), { ...bell, level: 0.8 });
      fmBell(b, 0.16, NOTE(73), { ...bell, level: 0.8 });
      fmBell(b, 0.32, NOTE(76), { ...bell, decay: 0.42, level: 1 });
      return finish(reverb(b, 0.22), -3, 80);
    },
  },
  {
    id: 'sl-locked-b',
    kind: 'sl-locked',
    title: 'SL locked B · Marimba dip and rise',
    description:
      'SL B\'s marimba dips A5 → F5, then resolves up to a soft A5 + C#6: "stopped out, still green".',
    render: () => {
      const b = buf(0.7);
      strike(b, 0, NOTE(81), MARIMBA, 0.75);
      strike(b, 0.1, NOTE(77), MARIMBA, 0.8);
      strike(b, 0.22, NOTE(81), MARIMBA, 0.95);
      strike(b, 0.23, NOTE(85), MARIMBA, 0.6);
      return finish(reverb(b, 0.16), -4, 60);
    },
  },
  {
    id: 'sl-locked-c',
    kind: 'sl-locked',
    title: 'SL locked C · Knock then glass',
    description:
      "SL C's single knock followed by a small glass tick on E6: neutral stop, with a light positive finish.",
    render: () => {
      const b = buf(0.65);
      const wood: readonly Partial[] = [
        { ratio: 1, gain: 1, decay: 0.05 },
        { ratio: 2.7, gain: 0.25, decay: 0.02 },
      ];
      strike(b, 0, NOTE(74), wood, 1);
      strike(b, 0.14, NOTE(88), GLASS, 0.7, 0.001);
      return finish(reverb(b, 0.16), -4, 60);
    },
  },
];

async function encodeMp3(wavPath: string, mp3Path: string): Promise<void> {
  // Mono 96 kbps CBR keeps each file well under the 20 KB budget for ~1 s;
  // --noreplaygain and no ID3 tag keep the output free of anything but audio
  const proc = Bun.spawn(
    [
      'lame',
      '--quiet',
      '--noreplaygain',
      '-m',
      'm',
      '-b',
      '96',
      wavPath,
      mp3Path,
    ],
    { stdout: 'inherit', stderr: 'inherit' },
  );
  if ((await proc.exited) !== 0) throw new Error(`lame failed on ${wavPath}`);
}

/**
 * The candidates the user picked by ear (#2021, 2026-12-06; take profit /
 * stop loss 2026-12-08: the till over the musical takes, the low falling
 * bell and its come-back twin for a stop that kept the gain): what ships in
 * apps/web/public/sounds. The losing candidates stay in the table so another
 * listening round starts from them instead of from scratch
 */
const CHOSEN: Readonly<Record<Candidate['kind'], string>> = {
  fill: 'fill-a',
  alert: 'alert-a',
  tp: 'tp-e',
  sl: 'sl-a',
  'sl-locked': 'sl-locked-a',
};

const PUBLIC_SOUNDS = join(import.meta.dir, '../../apps/web/public/sounds');

/** Renders + encodes each candidate into dir as <name>.mp3 */
async function render(
  dir: string,
  jobs: readonly { name: string; candidate: Candidate }[],
): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'hoko-sounds-'));
  try {
    for (const { name, candidate } of jobs) {
      const pcm = candidate.render();
      const wavPath = join(tmp, `${name}.wav`);
      writeFileSync(wavPath, wav(pcm));
      await encodeMp3(wavPath, join(dir, `${name}.mp3`));
      console.log(`${name}  ${(pcm.length / SR).toFixed(2)}s`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function candidate(id: string): Candidate {
  const c = CANDIDATES.find((x) => x.id === id);
  if (!c) throw new Error(`unknown candidate ${id}`);
  return c;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const i = args.indexOf('--candidates');
  if (i >= 0) {
    const outDir = args[i + 1];
    if (!outDir) throw new Error('--candidates needs a directory');
    await render(
      outDir,
      CANDIDATES.map((c) => ({ name: c.id, candidate: c })),
    );
    return;
  }
  const finals = Object.entries(CHOSEN).map(([name, id]) => ({
    name,
    candidate: candidate(id),
  }));
  if (!args.includes('--check')) {
    await render(PUBLIC_SOUNDS, finals);
    return;
  }
  // --check: re-render into a temp dir and compare bytes with what's
  // committed, so a hand-edited or stale file is caught
  const tmp = mkdtempSync(join(tmpdir(), 'hoko-sounds-check-'));
  try {
    await render(tmp, finals);
    const stale = finals
      .map((f) => `${f.name}.mp3`)
      .filter((file) => {
        const a = readFileSync(join(tmp, file));
        const b = readFileSync(join(PUBLIC_SOUNDS, file));
        return !a.equals(b);
      });
    if (stale.length > 0) {
      console.error(`out of date: ${stale.join(', ')} (run sounds:gen)`);
      process.exit(1);
    }
    console.log('sounds up to date');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
