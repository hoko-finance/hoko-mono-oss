import type { PriceAlert } from '@hoko/schemas';
import { accountLine, bodyLines } from './format';
import { type NotifyLang, nt } from './i18n';

/**
 * The words of a chart price alert firing pushed by engine (#2025):
 * Telegram, Web Push and the in-app row say the same thing as the page's
 * toast (`apps/web/src/lib/price-alerts/describe.ts`) — the user's name
 * first, else "{symbol} price alert"; then what happened at what level and
 * the price; the note; "may be late" when the feed had dropped.
 *
 * Digits: the server has no tick size here, so both numbers take the
 * decimals the user saved the level with (a channel's or a line's widest),
 * the same digits for the level and the price so the two compare at a
 * glance; at least two.
 */

export interface PriceAlertFiredText {
  alert: PriceAlert;
  direction: 'up' | 'down';
  level: number;
  price: number;
  late: boolean;
}

function decimalsOf(s: string): number {
  return s.split('.')[1]?.length ?? 0;
}

/** The decimals the alert's saved levels were written with (≥ 2) */
export function alertDecimals(a: PriceAlert): number {
  const t = a.target;
  const saved =
    t.kind === 'price'
      ? [t.price]
      : t.kind === 'channel'
        ? [t.lower, t.upper]
        : t.anchors.map((x) => x.price);
  return Math.max(2, ...saved.map(decimalsOf));
}

function fmt(n: number, decimals: number): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function whatOf(
  lang: NotifyLang,
  f: PriceAlertFiredText,
  decimals: number,
): string {
  const a = f.alert;
  const t = a.target;
  const level = fmt(f.level, decimals);
  if (t.kind === 'channel') {
    const bounds = {
      lower: fmt(Number(t.lower), decimals),
      upper: fmt(Number(t.upper), decimals),
    };
    switch (a.condition) {
      case 'enterChannel':
        return nt(lang, 'price-entered-channel', bounds);
      case 'exitChannel':
        return nt(lang, 'price-left-channel', bounds);
      case 'insideChannel':
        return nt(lang, 'price-inside-channel', bounds);
      default:
        return nt(lang, 'price-outside-channel', bounds);
    }
  }
  const line = t.kind === 'line';
  if (a.condition === 'above')
    return nt(lang, line ? 'price-above-line' : 'price-above', { level });
  if (a.condition === 'below')
    return nt(lang, line ? 'price-below-line' : 'price-below', { level });
  return f.direction === 'up'
    ? nt(lang, line ? 'price-crossed-up-line' : 'price-crossed-up', { level })
    : nt(lang, line ? 'price-crossed-down-line' : 'price-crossed-down', {
        level,
      });
}

export function renderPriceAlertFired(
  lang: NotifyLang,
  f: PriceAlertFiredText,
): { title: string; body: string } {
  const d = alertDecimals(f.alert);
  return {
    title:
      f.alert.name ??
      nt(lang, 'price-alert-symbol', { symbol: f.alert.symbol }),
    body: bodyLines(
      `${whatOf(lang, f, d)} · ${nt(lang, 'price-now', { price: fmt(f.price, d) })}`,
      f.alert.note,
      f.late ? nt(lang, 'price-may-be-late') : undefined,
      // Which market: the same contract on another exchange, or its demo
      // feed, is a different price
      accountLine(
        { exchange: f.alert.exchange, simulated: f.alert.env === 'demo' },
        lang,
      ),
    ),
  };
}
