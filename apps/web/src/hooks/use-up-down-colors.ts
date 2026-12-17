import { useEffect } from 'react';
import { UP_DOWN_VARS, upDownStyleVars } from '@/lib/chart-up-down';
import { useChartUpDown } from '@/stores/chart-colors';

/**
 * Applies the up / down color setting (settings page) site-wide: inline
 * `--up*` / `--down*` on `<html>` override the stylesheet, so every
 * `text-up` / `bg-down` and the charts (which read `<html>`, see
 * lib/chart-theme.ts) agree. Green-up removes the overrides.
 *
 * Mounted at the App root outside the login guards like useApplyTheme: the
 * value comes from the account's document (useChartColorsSync), falling back
 * to the local cache before login. Red-up overrides are `var()` references
 * to the fixed success / destructive tokens, so a theme switch needs no
 * re-run here
 */
export function useApplyUpDownColors(): void {
  const pref = useChartUpDown();
  useEffect(() => {
    const style = document.documentElement.style;
    const vars = upDownStyleVars(pref);
    for (const name of UP_DOWN_VARS) {
      if (vars) style.setProperty(name, vars[name]);
      else style.removeProperty(name);
    }
  }, [pref]);
}
