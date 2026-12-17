import { evaluate, expireIfDue, type PricePoint } from '@hoko/price-alerts';
import type { PriceAlert, Ticker } from '@hoko/schemas';

/**
 * The in-memory half of engine's price alert evaluation (#2025): which
 * alerts are watched, the previous tick per alert, and what a tick fires.
 * No I/O — `monitor.ts` loads the rows, subscribes the feeds, writes the
 * firings and sends the notifications; this file only decides, so the
 * decisions are testable without a database or an exchange.
 *
 * Same evaluation as phase 1's page runtime (`apps/web/src/lib/price-alerts/
 * runtime.ts`), on purpose: `evaluate` from `@hoko/price-alerts`, one
 * previous tick **per alert** (a new, resumed, moved or re-armed alert only
 * primes on its first tick, so a crossing from before it existed can't fire
 * it), `last` as the price and the exchange's `ts` as the tick time.
 */

/**
 * Two ticks further apart than this make a firing "possibly late" (the
 * feed dropped and the crossing happened somewhere in the gap). Same value
 * as the page's PRICE_ALERT_LATE_GAP_MS and for the same reason: OKX pushes
 * a quiet contract's ticker about once a minute, so up to ~60 s is a live
 * feed.
 */
export const PRICE_ALERT_LATE_GAP_MS = 90_000;

/** One feed's identity: the exchange's market for an alert */
export function feedKeyOf(
  a: Pick<PriceAlert, 'exchange' | 'env' | 'symbol'>,
): string {
  return `${a.exchange}:${a.env}:${a.symbol}`;
}

/**
 * The tick an alert compares with. `last`, not mark: users draw on the
 * last-price chart. OKX's mark-price backfill frames carry `last: '0'` as a
 * placeholder; those are not a price and are skipped.
 */
export function tickPoint(
  t: Pick<Ticker, 'last' | 'ts'>,
): PricePoint | undefined {
  const price = Number(t.last);
  if (!Number.isFinite(price) || price <= 0) return undefined;
  return { time: t.ts, price };
}

export interface Watched {
  alert: PriceAlert;
  userId: string;
}

export interface Firing {
  watched: Watched;
  /** The alert as evaluated after firing (what the page would have saved) */
  next: PriceAlert;
  direction: 'up' | 'down';
  level: number;
  price: number;
  late: boolean;
}

interface Seen {
  point: PricePoint;
  /** The alert's `armedAt` then: a different one means it moved since */
  armedAt: number | undefined;
}

export class PriceAlertWatch {
  private readonly watched = new Map<string, Watched>();
  private readonly seen = new Map<string, Seen>();

  /** Replaces the watched set (a reload); ticks seen are kept per alert */
  replace(rows: readonly Watched[]): void {
    this.watched.clear();
    for (const w of rows) this.watched.set(w.alert.id, w);
    for (const id of this.seen.keys()) {
      const w = this.watched.get(id);
      // Gone, or no longer active: resuming must prime again rather than
      // compare with a price from long ago
      if (w?.alert.status !== 'active') this.seen.delete(id);
    }
  }

  /** Puts one alert's newer state in place (after a write) */
  update(alert: PriceAlert): void {
    const w = this.watched.get(alert.id);
    if (!w) return;
    w.alert = alert;
    if (alert.status !== 'active') this.seen.delete(alert.id);
  }

  all(): Watched[] {
    return [...this.watched.values()];
  }

  /** The feeds the active alerts need, one per exchange + env + symbol */
  feeds(): Map<string, PriceAlert> {
    const out = new Map<string, PriceAlert>();
    for (const { alert } of this.watched.values()) {
      if (alert.status === 'active') out.set(feedKeyOf(alert), alert);
    }
    return out;
  }

  /**
   * Evaluates every active alert on `feedKey` against this tick. A firing
   * is applied in memory at once (the cooldown, a `once` alert done), so
   * the ticks that arrive while its write is in flight don't fire it again;
   * the write re-checks the stored record anyway.
   */
  tick(feedKey: string, point: PricePoint, now: number): Firing[] {
    const out: Firing[] = [];
    for (const w of this.watched.values()) {
      const a = w.alert;
      if (a.status !== 'active' || feedKeyOf(a) !== feedKey) continue;
      const seen = this.seen.get(a.id);
      const prev = seen && seen.armedAt === a.armedAt ? seen.point : undefined;
      // The same tick twice (a re-sent frame): nothing new to compare
      if (prev && prev.time === point.time && prev.price === point.price)
        continue;
      this.seen.set(a.id, { point, armedAt: a.armedAt });
      const r = evaluate(a, prev, point, now);
      if (!r.fired) continue;
      w.alert = r.alert;
      if (r.alert.status !== 'active') this.seen.delete(a.id);
      out.push({
        watched: w,
        next: r.alert,
        direction: r.direction,
        level: r.level,
        price: point.price,
        late: r.gapMs > PRICE_ALERT_LATE_GAP_MS,
      });
    }
    return out;
  }

  /** Alerts whose end time has passed (expire on the clock, ticks or not) */
  due(now: number): Watched[] {
    return this.all().filter((w) => expireIfDue(w.alert, now) !== undefined);
  }
}
