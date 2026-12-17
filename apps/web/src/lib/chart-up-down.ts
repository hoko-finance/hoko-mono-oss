import { type ChartUpDownMode, chartUpDownMode } from '@hoko/schemas';

export type { ChartUpDownMode };

/**
 * Up / down colors, site-wide: candles and lines on every chart (Vela basic
 * chart, pro options chart, TradingView) and everything on the page drawn
 * with `--up` / `--down` (buy / sell buttons, PnL, order book, price change).
 * The page gets it as inline custom properties on `<html>` (`upDownStyleVars`,
 * mounted at the App root by useApplyUpDownColors); the charts apply the
 * same pref to the theme's own pair themselves (`applyChartUpDown`, from
 * lib/chart-theme.ts, which reads the fixed pair rather than `--up` /
 * `--down` so nothing is swapped twice).
 *
 * Errors / cancel / delete use `destructive` and "OK / connected" uses
 * `success` instead: those are fixed and never swap (an error must not turn
 * green under red-up).
 *
 * - `green-up`: the theme's colors as they are (default)
 * - `red-up`: the same two colors swapped (the mainland-China convention)
 * - `custom`: two user-picked colors, each with its own fallback
 *
 * Follows the account: `colors:v1` in `/preferences/chart-states`
 * (stores/chart-colors.ts).
 */
export const CHART_UP_DOWN_MODES: readonly ChartUpDownMode[] =
  chartUpDownMode.options;

/**
 * The candle's six colors. `up` / `down` are the body colors and also what
 * the order / position lines and fill markers use; the border and wick
 * pairs exist because both charts' own settings dialogs edit them on their
 * own (two-way sync, see docFromCandleColors)
 */
export interface CandleColors {
  up: string;
  down: string;
  borderUp: string;
  borderDown: string;
  wickUp: string;
  wickDown: string;
}

export const CANDLE_COLOR_KEYS = [
  'up',
  'down',
  'borderUp',
  'borderDown',
  'wickUp',
  'wickDown',
] as const satisfies readonly (keyof CandleColors)[];

/** Border / wick colors that only exist in `custom` and default to the body */
const PART_KEYS = ['borderUp', 'borderDown', 'wickUp', 'wickDown'] as const;

export interface ChartUpDownPref {
  mode: ChartUpDownMode;
  /** Only read in `custom` mode; kept when switching away so it isn't lost */
  up: string;
  down: string;
  /**
   * Custom border / wick colors, set only from a chart's own settings
   * dialog; missing = same as the body. The settings page's two pickers
   * clear them (it sets the whole up or down side)
   */
  borderUp?: string;
  borderDown?: string;
  wickUp?: string;
  wickDown?: string;
}

/** Starting point for custom mode: the dark theme's `--up` / `--down` */
export const DEFAULT_CUSTOM_UP = '#2ebd85';
export const DEFAULT_CUSTOM_DOWN = '#f6465d';

export const DEFAULT_CHART_UP_DOWN: ChartUpDownPref = {
  mode: 'green-up',
  up: DEFAULT_CUSTOM_UP,
  down: DEFAULT_CUSTOM_DOWN,
};

/** Quick picks in the color picker */
export const CHART_COLOR_PRESETS = [
  '#2ebd85',
  '#0ecb81',
  '#26a69a',
  '#3b82f6',
  '#f6465d',
  '#ef5350',
  '#f0a840',
  '#a855f7',
] as const;

const HEX = /^#[0-9a-f]{6}$/i;

/**
 * Stored document (server copy or local cache) → a usable pref (pure). The
 * server checks the shape, but the cache may hold anything (hand-edited):
 * an unknown mode is `green-up`, a malformed color falls back on its own.
 * Only `#rrggbb` is accepted, since TradingView's overrides and the alpha
 * helpers both parse it
 */
export function resolveChartUpDown(stored: unknown): ChartUpDownPref {
  const o =
    stored && typeof stored === 'object'
      ? (stored as Record<string, unknown>)
      : {};
  const mode = CHART_UP_DOWN_MODES.includes(o.mode as ChartUpDownMode)
    ? (o.mode as ChartUpDownMode)
    : 'green-up';
  const hex = (v: unknown, fallback: string) =>
    typeof v === 'string' && HEX.test(v) ? v.toLowerCase() : fallback;
  const pref: ChartUpDownPref = {
    mode,
    up: hex(o.up, DEFAULT_CUSTOM_UP),
    down: hex(o.down, DEFAULT_CUSTOM_DOWN),
  };
  for (const k of PART_KEYS) {
    const v = o[k];
    if (typeof v === 'string' && HEX.test(v)) pref[k] = v.toLowerCase();
  }
  return pref;
}

/** One color per side for body, border and wick alike */
function pair(up: string, down: string): CandleColors {
  return {
    up,
    down,
    borderUp: up,
    borderDown: down,
    wickUp: up,
    wickDown: down,
  };
}

/**
 * The theme's up / down colors + the pref → what the chart draws with (pure)
 */
export function applyChartUpDown(
  theme: { up: string; down: string },
  pref: ChartUpDownPref,
): CandleColors {
  switch (pref.mode) {
    case 'red-up':
      return pair(theme.down, theme.up);
    case 'custom':
      return {
        up: pref.up,
        down: pref.down,
        borderUp: pref.borderUp ?? pref.up,
        borderDown: pref.borderDown ?? pref.down,
        wickUp: pref.wickUp ?? pref.up,
        wickDown: pref.wickDown ?? pref.down,
      };
    default:
      return pair(theme.up, theme.down);
  }
}

export function sameCandleColors(a: CandleColors, b: CandleColors): boolean {
  return CANDLE_COLOR_KEYS.every(
    (k) => a[k].toLowerCase() === b[k].toLowerCase(),
  );
}

/**
 * Six colors read back from a chart after the user edited them in its own
 * settings dialog → the document to store (pure). The reverse of
 * applyChartUpDown:
 * - all six are the theme pair (or the pair swapped) → `green-up` /
 *   `red-up`, so the colors keep following the light / dark theme;
 * - anything else → `custom`; a border / wick equal to its body isn't
 *   stored (it follows the body when the settings page changes it).
 * The custom colors already stored are kept when the result is a preset
 * mode, as when the mode is switched on the settings page
 */
export function docFromCandleColors(
  six: CandleColors,
  theme: { up: string; down: string },
  prev: ChartUpDownPref,
): ChartUpDownPref {
  const t = { up: theme.up.toLowerCase(), down: theme.down.toLowerCase() };
  const is = (up: string, down: string) =>
    sameCandleColors(six, pair(up, down));
  if (is(t.up, t.down)) return { ...prev, mode: 'green-up' };
  if (is(t.down, t.up)) return { ...prev, mode: 'red-up' };
  const next: ChartUpDownPref = {
    mode: 'custom',
    up: six.up.toLowerCase(),
    down: six.down.toLowerCase(),
  };
  for (const k of PART_KEYS) {
    const body = k.endsWith('Up') ? next.up : next.down;
    const v = six[k].toLowerCase();
    if (v !== body) next[k] = v;
  }
  return next;
}

/**
 * A color as a chart library reports it → `#rrggbb`, or null when it isn't
 * one we can store. Both libraries' pickers can hand back `#rgb`,
 * `#rrggbbaa` or `rgb()` / `rgba()`; the alpha is dropped — the stored
 * document (and TradingView's overrides) only take opaque `#rrggbb`
 */
export function normalizeChartColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  let m = /^#([0-9a-f]{3})$/.exec(s);
  if (m?.[1]) return `#${[...m[1]].map((c) => c + c).join('')}`;
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(s);
  if (m?.[1]) return `#${m[1]}`;
  const rgb =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/.exec(
      s,
    );
  if (!rgb) return null;
  const parts = rgb.slice(1, 4).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return `#${parts.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * What a chart reports after a config change + the six colors last applied
 * to it → the six it now shows (pure). Field by field: only what the user
 * actually changed moves; unreadable values keep the applied one. `barsUp` /
 * `barsDown` are Vela's OHLC-bars style colors, which we keep equal to the
 * body: a bars edit is taken as a body edit (only when the candle body
 * itself didn't change in the same report)
 */
export function mergeChartEdit(
  applied: CandleColors,
  read: Partial<Record<keyof CandleColors | 'barsUp' | 'barsDown', unknown>>,
): CandleColors {
  const next = { ...applied };
  for (const k of CANDLE_COLOR_KEYS) {
    const v = normalizeChartColor(read[k]);
    if (v) next[k] = v;
  }
  const barsUp = normalizeChartColor(read.barsUp);
  if (barsUp && barsUp !== applied.up.toLowerCase() && next.up === applied.up)
    next.up = barsUp;
  const barsDown = normalizeChartColor(read.barsDown);
  if (
    barsDown &&
    barsDown !== applied.down.toLowerCase() &&
    next.down === applied.down
  )
    next.down = barsDown;
  return next;
}

/** The custom properties the setting owns on `<html>` */
export const UP_DOWN_VARS = [
  '--up',
  '--up-foreground',
  '--up-muted',
  '--up-text',
  '--down',
  '--down-foreground',
  '--down-muted',
  '--down-text',
] as const;

export type UpDownVar = (typeof UP_DOWN_VARS)[number];

/**
 * The pref → inline overrides for `<html>` (pure); `null` = none, the
 * stylesheet's values stand (green-up).
 *
 * Red-up points each `--up*` at the fixed red (`--destructive*`) and each
 * `--down*` at the fixed green (`--success*`): those two sets are the theme's
 * own pair (index.css), so the swap follows light / dark by itself, with no
 * reading of computed colors and no re-run on theme change. The brightened
 * dark-theme red text moves to `--up-text` with it.
 *
 * Custom: foreground is white when it passes WCAG AA (4.5:1) on the picked
 * color, as on the theme's own buttons, else whichever of white / near-black
 * contrasts more; muted is the color mixed into the card background, like the theme's
 * muted tints. Text uses the color as picked
 */
export function upDownStyleVars(
  pref: ChartUpDownPref,
): Record<UpDownVar, string> | null {
  switch (pref.mode) {
    case 'red-up':
      return {
        '--up': 'var(--destructive)',
        '--up-foreground': 'var(--destructive-foreground)',
        '--up-muted': 'var(--destructive-muted)',
        '--up-text': 'var(--destructive-text)',
        '--down': 'var(--success)',
        '--down-foreground': 'var(--success-foreground)',
        '--down-muted': 'var(--success-muted)',
        '--down-text': 'var(--success)',
      };
    case 'custom':
      return {
        '--up': pref.up,
        '--up-foreground': foregroundOn(pref.up),
        '--up-muted': mutedOf(pref.up),
        '--up-text': pref.up,
        '--down': pref.down,
        '--down-foreground': foregroundOn(pref.down),
        '--down-muted': mutedOf(pref.down),
        '--down-text': pref.down,
      };
    default:
      return null;
  }
}

/** Text on a picked color: white, or the dark theme's page background */
export const ON_COLOR_LIGHT = '#ffffff';
export const ON_COLOR_DARK = '#0c1014';

/**
 * Share of the color in its muted tint. The theme's muted tints sit at
 * ~10–15% of their color over the card (e.g. dark up-muted #0f2a22)
 */
const MUTED_SHARE = 14;

function mutedOf(hex: string): string {
  return `color-mix(in srgb, ${hex} ${MUTED_SHARE}%, var(--card))`;
}

/** WCAG relative luminance of `#rrggbb` */
export function luminance(hex: string): number {
  const ch = (i: number) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
}

/** White if it passes AA on `hex`, else the more legible of the two */
export function foregroundOn(hex: string): string {
  const white = contrastRatio(hex, ON_COLOR_LIGHT);
  if (white >= 4.5) return ON_COLOR_LIGHT;
  return white >= contrastRatio(hex, ON_COLOR_DARK)
    ? ON_COLOR_LIGHT
    : ON_COLOR_DARK;
}
