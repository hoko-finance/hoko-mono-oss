import type { PerpContract } from '@hoko/schemas';
import { useSyncExternalStore } from 'react';
import type { HokoDesktopTrayTick } from '../platform';
import { fmtPct } from './perp-format';
import { fmtPrice } from './price-format';

/**
 * The desktop app's menu bar / tray price (#2338): which contract it shows
 * and the text sent to the shell. The runtime is
 * components/desktop-tray-runtime.tsx; the setting is the desktop card on
 * the settings page.
 *
 * The choice is per device (localStorage), not synced to the account: it
 * only means something where the desktop app runs. Values:
 * - absent / `auto`: the first watchlist contract listed on the current
 *   exchange (the status bar strip's first chip);
 * - `off`: no price (the tray icon stays: it is how a hidden window comes
 *   back);
 * - a contract (`BTC-USDT-PERP`): that one, while it is listed on the
 *   current exchange; otherwise nothing rather than some other contract's
 *   price under a name the user didn't pick.
 */

export const TRAY_CHOICE_KEY = 'hoko-desktop:tray-symbol';

export type TrayChoice = 'auto' | 'off' | (string & {});

const listeners = new Set<() => void>();

function readChoice(): TrayChoice {
  try {
    return localStorage.getItem(TRAY_CHOICE_KEY) || 'auto';
  } catch {
    return 'auto';
  }
}

export function setTrayChoice(choice: TrayChoice): void {
  try {
    if (choice === 'auto') localStorage.removeItem(TRAY_CHOICE_KEY);
    else localStorage.setItem(TRAY_CHOICE_KEY, choice);
  } catch {
    // Private mode / quota: the choice just doesn't stick
  }
  for (const l of listeners) l();
}

/**
 * Subscribed both to this page and to the `storage` event: the setting may
 * be changed in a popped-out window's settings page while the main
 * window's page is the one feeding the tray
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key === TRAY_CHOICE_KEY || e.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useTrayChoice(): TrayChoice {
  return useSyncExternalStore(subscribe, readChoice, () => 'auto');
}

/** The row the tray shows, from the watchlist's rows in watchlist order */
export function pickTrayRow(
  rows: readonly PerpContract[],
  choice: TrayChoice,
): PerpContract | null {
  if (choice === 'off') return null;
  if (choice === 'auto') return rows[0] ?? null;
  return rows.find((r) => r.symbol === choice) ?? null;
}

/**
 * The text for the shell: the base coin (as the strip's chips) and the
 * last price at the contract's tick, with the 24h change as the strip has
 * it. null when there's nothing honest to show (no row, an unparseable
 * price)
 */
export function trayTickOf(
  row: PerpContract | null,
): HokoDesktopTrayTick | null {
  if (!row) return null;
  const price = fmtPrice(row.last, row.tickSize);
  if (price === '—') return null;
  const change = fmtPct(row.change24hPct);
  return change === '—'
    ? { symbol: row.base, price }
    : { symbol: row.base, price, change };
}
