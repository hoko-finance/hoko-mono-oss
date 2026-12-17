/**
 * Which toast a price alert firing goes to (#2022 follow-up).
 *
 * Alert toasts stay until dismissed (the user is often away when one fires),
 * and they used to share the app's toast container, whose `limit` (2 on
 * small screens, 4 on wide) queues anything past it. A level the price keeps
 * crossing, or a few `once` alerts firing together, then filled every slot:
 * order / cancel / close feedback queued behind them and never showed. So:
 *
 * - alerts have their own container (`PRICE_ALERT_TOAST_CONTAINER`), which
 *   never counts toward the action toasts' limit;
 * - one toast per alert: a later firing of the same alert refreshes the
 *   toast already on screen instead of stacking another;
 * - at most `maxShown` alert toasts at once; past that the oldest one closes.
 *   Nothing is lost by it: every firing is in the panel's firing log (#2024).
 *
 * The bookkeeping is kept here, apart from react-toastify, so it can be
 * tested; the component calls the library with the decisions.
 */

/** The `containerId` of the alerts' own ToastContainer */
export const PRICE_ALERT_TOAST_CONTAINER = 'price-alerts';

/** How many alert toasts may show at once (by the app's md breakpoint) */
export function maxAlertToasts(isMobile: boolean): number {
  return isMobile ? 2 : 4;
}

export interface AlertToastPlacement {
  toastId: string;
  /** The alert already has a toast on screen: refresh it in place */
  update: boolean;
  /** Toasts to close first, oldest first, to stay within `maxShown` */
  evict: string[];
}

export class AlertToastSlots {
  /** alert id → its toast on screen */
  private readonly byAlert = new Map<string, string>();
  /** Toasts on screen, least recently fired first */
  private order: string[] = [];
  private seq = 0;

  place(alertId: string, maxShown: number): AlertToastPlacement {
    const existing = this.byAlert.get(alertId);
    if (existing) {
      // A fresh firing makes it the newest: the last to be evicted
      this.order = [...this.order.filter((id) => id !== existing), existing];
      return { toastId: existing, update: true, evict: [] };
    }
    const evict: string[] = [];
    while (this.order.length >= Math.max(1, maxShown)) {
      const oldest = this.order.shift();
      if (oldest) {
        evict.push(oldest);
        this.forget(oldest);
      }
    }
    // A new id each time, not just the alert's: the library ignores a toast
    // whose id still sits in its map, and a dismissed toast stays there for
    // its exit animation — a firing in that window would vanish
    const toastId = `price-alert:${alertId}:${++this.seq}`;
    this.order.push(toastId);
    this.byAlert.set(alertId, toastId);
    return { toastId, update: false, evict };
  }

  /** The toast left the screen (dismissed by the user, or evicted) */
  closed(toastId: string): void {
    this.order = this.order.filter((id) => id !== toastId);
    this.forget(toastId);
  }

  /** Toasts on screen, least recently fired first (for tests) */
  shown(): readonly string[] {
    return this.order;
  }

  private forget(toastId: string): void {
    for (const [alertId, id] of this.byAlert) {
      if (id === toastId) this.byAlert.delete(alertId);
    }
  }
}
