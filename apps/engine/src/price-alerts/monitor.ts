import { schema } from '@hoko/db';
import { expireIfDue, recordAlertFiring } from '@hoko/price-alerts';
import { PRICE_ALERTS_VERSION_KEY, priceAlert } from '@hoko/schemas';
import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { marketEnvFor } from '../lib/clients';
import { db } from '../lib/db';
import { measureTask } from '../lib/metrics';
import { notifyPriceAlertFired } from '../lib/notify-events';
import { redis } from '../lib/redis';
import { errMsg } from '../lib/util';
import type { PriceBus } from '../market-data/price-bus';
import { type Firing, PriceAlertWatch, tickPoint, type Watched } from './watch';

const { priceAlerts, priceAlertFirings } = schema;

/**
 * Chart price alerts, evaluated on the server (#2025; phase 1, epic #2019,
 * evaluated them only in an open page). Shaped like `liq-alerts/monitor.ts`:
 * load the rows, subscribe one ticker feed per contract through `PriceBus`,
 * judge on each tick, notify.
 *
 * ## Loading
 * Rows with `status in ('active','paused')` (paused ones only for expiry).
 * api bumps a Redis counter after every write (PRICE_ALERTS_VERSION_KEY);
 * this polls it every 2 s and reloads on a change, so an alert made on the
 * page is watched within seconds without a subscriber connection. A full
 * reload every minute covers a lost bump (Redis restarted).
 *
 * ## A firing
 * Decided in memory (`watch.ts`, the same `evaluate` as the page), then
 * recorded under `select … for update` with `recordAlertFiring` re-checking
 * the **stored** record: a pause, edit or re-arm that landed after the tick
 * wins, and a firing another evaluator already recorded is not recorded
 * twice. The alert's update and its firing row are one transaction; the
 * notification goes out after commit (`emitNotification`, dedupe key
 * `price:{id}:{firedAt}`), and the page's `price-alert-fired` account event
 * only when that notification row was really inserted.
 *
 * ## Single-instance assumption
 * One engine process. A second one would evaluate the same alerts too; the
 * row lock + re-check + dedupe key make that one notification, not two (the
 * second firing finds the cooldown / `triggered` state already stored), but
 * it doubles the feed subscriptions and the version polling. Rolling
 * deploys overlapping for seconds are fine for the same reason.
 *
 * ## Connections
 * Uses engine's shared pool (`ENGINE_POOL_MAX` in @hoko/db client.ts), no
 * pool of its own: a load is one query a minute (more only while users
 * edit), a firing is one short transaction.
 */

/** How often api's version counter is checked */
const VERSION_POLL_MS = 2_000;
/** Full reload regardless of the counter (a lost bump, a restarted Redis) */
const RELOAD_INTERVAL_MS = 60_000;
/** How often end times are checked (they pass whether or not anything ticks) */
const EXPIRY_CHECK_MS = 15_000;
/**
 * Firing rows kept per user (the panel shows the newest 50): an `every`
 * alert with a 1 s cooldown on a choppy line would otherwise write a row a
 * second, forever
 */
const FIRINGS_KEPT_PER_USER = 200;

export class PriceAlertMonitor {
  private readonly watch = new PriceAlertWatch();
  private readonly subscriptions = new Map<string, () => void>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private running = false;
  private version: string | null | undefined;
  private reloading: Promise<void> | undefined;

  constructor(private readonly bus: PriceBus) {}

  async start(): Promise<void> {
    this.running = true;
    await this.reload().catch((e) =>
      console.warn(`[price-alerts] initial reload failed: ${errMsg(e)}`),
    );
    this.timers = [
      setInterval(() => void this.pollVersion(), VERSION_POLL_MS),
      setInterval(
        () => void this.reload().catch(warn('reload')),
        RELOAD_INTERVAL_MS,
      ),
      setInterval(
        () => void this.expire().catch(warn('expire')),
        EXPIRY_CHECK_MS,
      ),
    ];
    console.log('[price-alerts] price alert monitor started');
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const release of this.subscriptions.values()) release();
    this.subscriptions.clear();
    this.watch.replace([]);
  }

  private async pollVersion(): Promise<void> {
    if (!this.running) return;
    let v: string | null;
    try {
      v = await redis.get(PRICE_ALERTS_VERSION_KEY);
    } catch {
      return; // Redis down: the periodic reload still runs
    }
    if (v === this.version) return;
    this.version = v;
    await this.reload().catch(warn('reload'));
  }

  /** Loads the watched set and grows / shrinks the feeds to match */
  private reload(): Promise<void> {
    // One at a time: a version change during a slow load reloads after it
    if (this.reloading) {
      return this.reloading.then(() => this.reload());
    }
    this.reloading = measureTask('price_alerts', 'price_alert_reload', () =>
      this.reloadInner(),
    ).finally(() => {
      this.reloading = undefined;
    });
    return this.reloading;
  }

  private async reloadInner(): Promise<void> {
    if (!this.running) return;
    const rows = await db
      .select({
        id: priceAlerts.id,
        userId: priceAlerts.userId,
        doc: priceAlerts.doc,
      })
      .from(priceAlerts)
      .where(inArray(priceAlerts.status, ['active', 'paused']));
    const next: Watched[] = [];
    for (const r of rows) {
      const parsed = priceAlert.safeParse(r.doc);
      if (!parsed.success) {
        console.warn(`[price-alerts] alert ${r.id} fails the schema; skipped`);
        continue;
      }
      next.push({ alert: parsed.data, userId: r.userId });
    }
    this.watch.replace(next);
    this.syncFeeds();
  }

  private syncFeeds(): void {
    const wanted = this.watch.feeds();
    for (const [key, release] of this.subscriptions) {
      if (!wanted.has(key)) {
        release();
        this.subscriptions.delete(key);
      }
    }
    for (const [key, a] of wanted) {
      if (this.subscriptions.has(key)) continue;
      try {
        this.subscriptions.set(
          key,
          this.bus.subscribeTicker(
            // The alert's env is the chart's (live / demo); an exchange with
            // no separate demo feed serves both from live
            marketEnvFor(a.exchange, a.env === 'demo'),
            // Every alert is on a perp chart (#2019): the chart's contract
            { exchange: a.exchange, marketType: 'perp', symbol: a.symbol },
            (t) => this.onTick(key, t),
          ),
        );
      } catch (e) {
        // One contract failing doesn't stop the rest; the next reload retries
        console.warn(`[price-alerts] subscribe failed ${key}: ${errMsg(e)}`);
      }
    }
  }

  private onTick(key: string, t: Parameters<typeof tickPoint>[0]): void {
    if (!this.running) return;
    const point = tickPoint(t);
    if (!point) return;
    for (const f of this.watch.tick(key, point, Date.now())) {
      void this.record(f).catch((e) =>
        console.warn(
          `[price-alerts] firing of ${f.next.id} not recorded: ${errMsg(e)}`,
        ),
      );
    }
  }

  /**
   * Records one firing against the stored record and, if it stands, tells
   * the user. The in-memory alert already moved on (watch.ts); after the
   * write it takes the stored result, or the stored record when the firing
   * didn't stand.
   */
  private async record(f: Firing): Promise<void> {
    const id = f.next.id;
    const firedAt = f.next.lastTriggeredAt;
    if (firedAt === undefined) return;
    const barStart =
      f.next.frequency.kind === 'perBar' ? f.next.lastBarStart : undefined;
    const stored = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ doc: priceAlerts.doc })
        .from(priceAlerts)
        .where(eq(priceAlerts.id, id))
        .for('update');
      if (!row) return { kept: undefined, fired: undefined };
      const cur = priceAlert.safeParse(row.doc);
      if (!cur.success) return { kept: undefined, fired: undefined };
      const next = recordAlertFiring(cur.data, { firedAt, barStart });
      if (!next || !priceAlert.safeParse(next).success)
        return { kept: cur.data, fired: undefined };
      await tx
        .update(priceAlerts)
        .set({
          status: next.status,
          doc: next,
          revision: sql`${priceAlerts.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(priceAlerts.id, id));
      await tx.insert(priceAlertFirings).values({
        userId: f.watched.userId,
        alertId: id,
        firedAt: new Date(firedAt),
        exchange: next.exchange,
        env: next.env,
        symbol: next.symbol,
        price: f.price,
        level: f.level,
        direction: f.direction,
        late: f.late,
      });
      await pruneFirings(tx, f.watched.userId);
      return { kept: next, fired: next };
    });
    if (stored.kept) {
      this.watch.update(stored.kept);
      // Done (a `once` alert, the end count): its feed may go
      if (stored.kept.status !== 'active') this.syncFeeds();
    }
    if (!stored.fired) return;
    await notifyPriceAlertFired({
      userId: f.watched.userId,
      alert: stored.fired,
      firedAt,
      direction: f.direction,
      level: f.level,
      price: f.price,
      late: f.late,
    });
  }

  /** Alerts past their end time become `expired` (no notification) */
  private async expire(): Promise<void> {
    if (!this.running) return;
    const now = Date.now();
    const due = this.watch.due(now);
    if (due.length === 0) return;
    for (const w of due) {
      const kept = await db.transaction(async (tx) => {
        const [row] = await tx
          .select({ doc: priceAlerts.doc })
          .from(priceAlerts)
          .where(eq(priceAlerts.id, w.alert.id))
          .for('update');
        if (!row) return undefined;
        const cur = priceAlert.safeParse(row.doc);
        if (!cur.success) return undefined;
        // The stored record decides: the user may have moved the end
        const expired = expireIfDue(cur.data, now);
        if (!expired) return cur.data;
        await tx
          .update(priceAlerts)
          .set({
            status: expired.status,
            doc: expired,
            revision: sql`${priceAlerts.revision} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(priceAlerts.id, w.alert.id));
        return expired;
      });
      if (kept) this.watch.update(kept);
    }
    this.syncFeeds();
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function pruneFirings(tx: Tx, userId: string): Promise<void> {
  const keep = tx
    .select({ id: priceAlertFirings.id })
    .from(priceAlertFirings)
    .where(eq(priceAlertFirings.userId, userId))
    .orderBy(desc(priceAlertFirings.firedAt))
    .limit(FIRINGS_KEPT_PER_USER);
  await tx
    .delete(priceAlertFirings)
    .where(
      and(
        eq(priceAlertFirings.userId, userId),
        notInArray(priceAlertFirings.id, keep),
      ),
    );
}

function warn(what: string): (e: unknown) => void {
  return (e) => console.warn(`[price-alerts] ${what} failed: ${errMsg(e)}`);
}
