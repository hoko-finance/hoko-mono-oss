import { PRICE_ALERT_FIRINGS_MAX, type PriceAlertFiring } from '@hoko/schemas';
import { create } from 'zustand';

/**
 * The firing log (#2024): the last firings, newest first, so a user who
 * was away when it rang can still see what fired, when and at what price.
 * Since #2025 it is the server's record (`price_alert_firings`, written by
 * engine with the firing), loaded with the alert list and topped up by the
 * `price-alert-fired` event — so it includes the firings that rang while no
 * page was open. Phase 1's per-browser log (`hoko:price-alert-log:v1:*`)
 * isn't carried over.
 */

export type FiringLogEntry = PriceAlertFiring;

/** How many firings the panel shows (the server returns as many) */
export const FIRING_LOG_MAX = PRICE_ALERT_FIRINGS_MAX;

interface FiringLogState {
  log: FiringLogEntry[];
}

export const useFiringLogStore = create<FiringLogState>(() => ({ log: [] }));

/** Replaces the log (a load from the server, or signing out) */
export function setFiringLog(log: readonly FiringLogEntry[]): void {
  useFiringLogStore.setState({ log: log.slice(0, FIRING_LOG_MAX) });
}

/**
 * Puts a pushed firing first, keeping at most FIRING_LOG_MAX. The same
 * firing twice (the event, then a reload that already has it) stays one
 * line: matched by alert and time, since the pushed copy has no row id yet.
 */
export function prependFiring(entry: FiringLogEntry): void {
  const log = useFiringLogStore.getState().log;
  if (
    log.some((e) => e.alertId === entry.alertId && e.firedAt === entry.firedAt)
  )
    return;
  setFiringLog([entry, ...log]);
}
