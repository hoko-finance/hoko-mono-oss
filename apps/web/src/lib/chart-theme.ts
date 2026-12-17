import { useEffect, useMemo, useState } from 'react';
import {
  applyChartUpDown,
  type CandleColors,
  docFromCandleColors,
} from '@/lib/chart-up-down';
import {
  chartUpDownNow,
  replaceChartColors,
  useChartUpDown,
} from '@/stores/chart-colors';

/**
 * Candlestick chart colors (shared by the basic chart and TradingView).
 *
 * Both charts take color value strings and don't understand CSS variables or
 * Tailwind class names, so they're read live from `<html>`.
 *
 * `up` / `down` are the theme's **own** pair, read from the fixed
 * `--success` / `--destructive` tokens rather than `--up` / `--down`: the
 * page's `--up` / `--down` already carry the user's up / down setting
 * (hooks/use-up-down-colors.ts sets them inline on `<html>`), and the charts
 * apply that setting themselves in useChartColors (with border / wick parts
 * only the charts have). Reading `--up` here would swap twice under red-up,
 * and docFromCandleColors needs the unswapped pair to tell green-up from
 * red-up
 */
export function readThemeColors() {
  const root = document.documentElement;
  const s = getComputedStyle(root);
  const v = (name: string, fallback: string) =>
    s.getPropertyValue(name).trim() || fallback;
  const up = v('--success', '#2ebd85');
  const down = v('--destructive', '#f6465d');
  return {
    dark: root.classList.contains('dark'),
    up,
    down,
    /**
     * Candle border / wick colors: the body's in the theme; the user's
     * chart colors setting can set them apart (lib/chart-up-down.ts)
     */
    borderUp: up,
    borderDown: down,
    wickUp: up,
    wickDown: down,
    text: v('--muted-foreground', '#a3aebb'),
    border: v('--border', '#283240'),
    card: v('--card', '#161d26'),
    /**
     * Amber: breakeven line (2026-10-17; distinct from the up/down colors so
     * it's instantly clear it isn't the open / TP line)
     */
    warning: v('--warning', '#f0a840'),
    /**
     * Red that stays red: a draft SL band whose size the margin can't carry
     * (2026-12-04). `down` follows the user's up / down setting (green under
     * red-up), this one never does
     */
    danger: v('--destructive', '#f6465d'),
    /**
     * Price alert lines and tags (#2023): the brand teal, apart from every
     * trading color (up / down / amber breakeven) — an alert is no order
     */
    alert: v('--primary', '#3dc2ce'),
  };
}

export type ThemeColors = ReturnType<typeof readThemeColors>;

/**
 * Theme-following colors. When to read is keyed on `<html>`'s class rather
 * than the theme store: the class is applied to the DOM by the App-level
 * useApplyTheme in an effect, and React effects run **child first, parent
 * after** — in the same commit the chart component would still read the
 * pre-flip variables, and colors would lag one beat. MutationObserver
 * doesn't depend on that order and keeps up no matter who changes the class.
 */
export function useChartColors(): ThemeColors {
  const [theme, setColors] = useState<ThemeColors>(readThemeColors);
  // The user's candle up / down choice (settings page) is applied on top of
  // the theme here, the one place all three charts read their colors from,
  // so it reaches candles, order / position lines and overlays alike. Only
  // the charts: the page gets the same choice through `--up` / `--down`
  // (hooks/use-up-down-colors.ts), from the same pref
  const upDown = useChartUpDown();
  useEffect(() => {
    const sync = () => setColors(readThemeColors());
    sync();
    const ob = new MutationObserver(sync);
    ob.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    return () => ob.disconnect();
  }, []);
  // Memoized: the charts treat a new object as "re-theme now" (Vela
  // setTheme, TradingView applyOverrides, every line redrawn)
  return useMemo(
    () => ({ ...theme, ...applyChartUpDown(theme, upDown) }),
    [theme, upDown],
  );
}

/**
 * A chart's own settings dialog changed the candle colors (two-way sync):
 * map the six it now shows back onto the settings (preset mode when they
 * are the theme pair or the pair swapped, else custom), which pushes them
 * to every other chart and, through `colors:v1`, every device. The chart
 * that reported it gets the same colors back and sees no change
 */
export function commitChartColorEdit(six: CandleColors): void {
  const next = docFromCandleColors(six, readThemeColors(), chartUpDownNow());
  replaceChartColors(next);
}
