import type { PriceAlertEnv } from '@hoko/schemas';

/**
 * "Select this alert's drawing" (#2024): a click on a drawing alert's row
 * in the panel opens the contract's chart and selects the line.
 *
 * Why a request that waits rather than a call: the click usually switches
 * the contract first, and the chart swaps its drawings in asynchronously
 * (chart-persistence's restore, then the server's copy). Selecting right
 * away would look for the id in the old contract's drawings — where `dw-3`
 * may well exist and be an unrelated line. So the panel leaves a request,
 * and the chart takes it once its drawings belong to that env + contract
 * and the id is there (perp-vela-chart.tsx tries on the request and on every
 * `drawing:replaced`).
 *
 * Expires after FOCUS_TTL_MS: a request the chart never satisfies (the
 * drawing was deleted, the chart is on the other environment) must not
 * select a line minutes later when the user opens that contract for
 * something else.
 */

export const FOCUS_TTL_MS = 15_000;

export interface DrawingFocusRequest {
  env: PriceAlertEnv;
  symbol: string;
  /** Cell 1's drawing id (alerts are keyed by it, price-alert-chart.ts) */
  drawingId: string;
  at: number;
}

let pending: DrawingFocusRequest | null = null;
const listeners = new Set<() => void>();

export function requestDrawingFocus(
  req: Omit<DrawingFocusRequest, 'at'>,
  now: number = Date.now(),
): void {
  pending = { ...req, at: now };
  for (const l of listeners) l();
}

/** Called on every new request; returns the unsubscribe */
export function onDrawingFocusRequest(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * The drawing to select now, if the pending request is for `scope` and
 * `has(id)` says the chart holds that drawing; consumed when returned. An
 * expired request is dropped. A request for another scope stays (the chart
 * may still be switching to it).
 */
export function takeDrawingFocus(
  scope: { env: PriceAlertEnv; symbol: string } | null,
  has: (drawingId: string) => boolean,
  now: number = Date.now(),
): string | undefined {
  const p = pending;
  if (!p) return undefined;
  if (now - p.at > FOCUS_TTL_MS) {
    pending = null;
    return undefined;
  }
  if (!scope || scope.env !== p.env || scope.symbol !== p.symbol) {
    return undefined;
  }
  if (!has(p.drawingId)) return undefined;
  pending = null;
  return p.drawingId;
}

/** Tests only */
export function resetDrawingFocus(): void {
  pending = null;
  listeners.clear();
}
