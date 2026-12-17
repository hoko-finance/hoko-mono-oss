import { useEffect } from 'react';
import { setStatusBarTheme } from '@/platform';
import { useUiStore } from '@/stores/ui';

/**
 * Applies the theme choice to the DOM (`<html class="dark">` + PWA status bar
 * color) and, in the native apps, to the status bar's text.
 *
 * Must be mounted **outside** the login guard: the hard-coded `class="dark"`
 * in index.html is only the first-paint default; this effect is what actually
 * follows the user's choice. Mounted in Layout, it would miss the login page /
 * terms page / terms consent page, which are all outside Layout: a user who
 * chose light would see a dark login page right after logging out.
 */
export function useApplyTheme(): void {
  const theme = useUiStore((s) => s.theme);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'dark' ? '#0C1014' : '#F4F6F8');
    // The iOS / Android apps draw the page under the status bar: the bar's
    // text has to follow the theme (no-op in a browser)
    setStatusBarTheme(theme);
  }, [theme]);
}
