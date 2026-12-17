import { t } from '@/i18n';
import { fmtPrice } from '@/lib/price-format';
import type { FiredPriceAlert } from './runtime';

export interface FiringText {
  title: string;
  /** Which way it crossed, at what level */
  what: string;
  /** The price that crossed */
  now: string;
  note?: string;
  /** Set when the firing may be late (see PRICE_ALERT_LATE_GAP_MS) */
  late?: string;
}

/**
 * The words of a firing, shared by the in-app toast and the system
 * notification so the two never describe one alert differently.
 *
 * No tick size here (the runtime has no contract table loaded), so both
 * numbers take fmtPrice's magnitude ladder — the same digits for the level
 * and the price, which is what makes them comparable at a glance. A line's
 * level is interpolated and rarely sits on the tick anyway.
 */
/**
 * A saved level as it was typed: its own decimals, grouped. The firing has
 * no tick size to go by, and the magnitude-based default would write a
 * channel's two bounds with different decimals (`90.0000 – 110.00`)
 */
function fmtSaved(decimal: string): string {
  const d = decimal.split('.')[1]?.length ?? 0;
  return fmtPrice(Number(decimal), d > 0 ? `0.${'0'.repeat(d - 1)}1` : '1');
}

/** What happened, by condition (a crossing by the way it went) */
function whatOf(f: FiredPriceAlert): string {
  const level = fmtPrice(f.level);
  const target = f.alert.target;
  const line = target.kind === 'line';
  if (target.kind === 'channel') {
    const bounds = {
      lower: fmtSaved(target.lower),
      upper: fmtSaved(target.upper),
    };
    const key = (
      {
        enterChannel: 'price-alert-fired-enter-channel',
        exitChannel: 'price-alert-fired-exit-channel',
        insideChannel: 'price-alert-fired-inside-channel',
        outsideChannel: 'price-alert-fired-outside-channel',
      } as const
    )[f.alert.condition as 'enterChannel'];
    if (key) return t(key, bounds);
  }
  if (f.alert.condition === 'above')
    return t(
      line ? 'price-alert-fired-above-line' : 'price-alert-fired-above',
      {
        level,
      },
    );
  if (f.alert.condition === 'below')
    return t(
      line ? 'price-alert-fired-below-line' : 'price-alert-fired-below',
      {
        level,
      },
    );
  return f.direction === 'up'
    ? t(line ? 'price-alert-crossed-up-line' : 'price-alert-crossed-up', {
        level,
      })
    : t(line ? 'price-alert-crossed-down-line' : 'price-alert-crossed-down', {
        level,
      });
}

export function describeFiring(f: FiredPriceAlert): FiringText {
  const what = whatOf(f);
  const out: FiringText = {
    // The user's name leads when there is one (#2051)
    // The user's own name leads when there is one (#2051); a generated one
    // would only repeat the line under it
    title:
      f.alert.name ?? t('price-alert-fired-title', { symbol: f.alert.symbol }),
    what,
    now: t('price-alert-now', { price: fmtPrice(f.price) }),
  };
  if (f.alert.note) out.note = f.alert.note;
  if (f.late) out.late = t('price-alert-late');
  return out;
}

/** One-string form for the system notification body */
export function firingBody(text: FiringText): string {
  return [`${text.what} · ${text.now}`, text.note, text.late]
    .filter(Boolean)
    .join('\n');
}
