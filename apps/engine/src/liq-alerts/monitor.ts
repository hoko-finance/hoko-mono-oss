import { schema } from '@hoko/db';
import { type NotificationAccount, perpPositionKey } from '@hoko/notifications';
import {
  LIQUIDATION_PROTECTED_BUCKET,
  liquidationBucket,
  liquidationBufferUsedPct,
  liquidationDistance,
  liquidationPriceBand,
  type StopLossProtection,
  stopLossProtection,
  wrongSideStopLosses,
} from '@hoko/position-risk';
import type { InstrumentRef, PositionTpslLeg } from '@hoko/schemas';
import { eq, isNull } from 'drizzle-orm';
import { type MarketEnv, marketEnvFor } from '../lib/clients';
import { db } from '../lib/db';
import { measureTask } from '../lib/metrics';
import {
  notifyLiquidationRisk,
  notifyStopLossWrongSide,
} from '../lib/notify-events';
import { inAccountContext } from '../lib/telemetry-context';
import { decStr, errMsg } from '../lib/util';
import type { PriceBus } from '../market-data/price-bus';

const { exchangeAccounts, perpPositions } = schema;

/**
 * Liquidation alert: continuously compare the mark price against the
 * liquidation price and alert once each time the **margin buffer** is 50% /
 * 70% / 85% used (plus one absolute fallback at <2% from liquidation).
 *
 * It lives in engine rather than api's sync path because this criterion
 * needs the **current price**, not "the price as of the last sync" — api's
 * position snapshot refreshes only every 60s, and in a violent market that
 * minute is enough to drop from 20% through to liquidation. engine already
 * has the public market-data stream, so it just subscribes.
 *
 * Where positions come from: still the `perp_positions` snapshot maintained by
 * api. The liquidation price is an **account-level** exchange computation
 * (affected by cross margin, other positions, fee rates), which engine can't
 * compute accurately itself, so it must use the exchange's value; refreshing
 * it every 60s is enough — the liquidation price moves far slower than the
 * price. Hence: **liquidation price from the snapshot, mark price live**, each
 * playing to its strength.
 *
 * **Positions with an effective SL are downgraded to one alert a day**
 * (sounding only at the most severe bucket). The downgrade criterion is
 * whether the SL "can save this position", not "is one placed" — SLs on the
 * far side of the liquidation price, covering only 30%, executing as limit,
 * or paused don't count; those report every bucket as usual and name the
 * reason in the body. The judgement is `stopLossProtection` in
 * `@hoko/position-risk` (the page will later show the same conclusion).
 *
 * Protection legs also come from the snapshot (`perp_positions.tpsl`), with
 * **the three states used as is**: NULL means "not read", not "no
 * protection", and reports every bucket as unprotected (fail-open). Why: see
 * Issue #280 — going silent on read failure means the whole alert vanishes
 * exactly when markets are wildest and sync is most likely to break.
 *
 * There is also a **bucket-independent** notification: sent on its own when
 * the SL sits on the far side of the liquidation price (Issue #281,
 * `wrongSideStopLossDecision`). It isn't "danger went up a bucket" but "your
 * configuration is wrong", so it isn't gated by bucket hits — a position still
 * 60% from liquidation gets it too, and its dedupe key uses a separate
 * namespace.
 */

/**
 * Bucket judgement and "how far from liquidation" both come from
 * `@hoko/position-risk`.
 *
 * **This file used to have its own copy** (the `BUCKETS` constant + the
 * direction check in evaluateInner below). It moved to the shared package
 * because the position management page needs the same number computed
 * server-side: once the criterion forks in two places, the only symptom is
 * "wrong alert bucket" or "the positions flagged red on the page aren't the
 * ones pushed", with nothing visibly broken. Re-exported here unchanged so
 * existing imports (engine internals and tests reference it by name) don't
 * break.
 */
export { liquidationBucket };

/**
 * Evaluation cadence. The market-data stream is push-based, but judgement
 * runs on a timer so every tick doesn't scan the whole watch set
 */
const EVAL_INTERVAL_MS = 15_000;

/**
 * Reload cadence for the position set (api refreshes the snapshot every 60s;
 * keeping pace is enough)
 */
const RELOAD_INTERVAL_MS = 60_000;

/**
 * Freshness threshold for the live price. Past it, fall back to the
 * snapshot's markPrice — better to alert once on a minute-old price than to
 * have the whole alert go silent because the stream dropped (exactly when
 * it's needed most).
 */
const PRICE_MAX_AGE_MS = 30_000;

/**
 * Whether to send this round, and which bucket (`undefined` = don't send)
 */
export interface LiquidationAlertDecision {
  bucketPct: number;
  distancePct: number;
  bufferUsedPct?: number;
  /**
   * SL effectiveness verdict, carried all the way into the notification body
   * and dedupe key
   */
  protection: StopLossProtection;
}

/**
 * One position's verdict for this round, a **pure function** (tests pin the
 * three-state behavior against it; see monitor.test.ts).
 *
 * Split out of `evaluateInner` only for testability: the loop does nothing
 * besides fetching the live price and sending notifications — the criterion
 * is entirely here; don't add a second "should we send" condition at the
 * call site.
 */
export function liquidationAlertDecision(args: {
  side: 'long' | 'short';
  /**
   * Live mark price (the caller already fell back to the snapshot price when
   * unavailable)
   */
  markPrice: number;
  liquidationPrice: number;
  entryPrice: number | undefined;
  quantity: number | undefined;
  /** Three states: `[...]` / `[]` / `null` (not read) — see Watched.tpsl */
  tpsl: PositionTpslLeg[] | null;
}): LiquidationAlertDecision | undefined {
  // Direction matters: for a long the price **falls** toward liquidation, for a
  // short it **rises**. Using absolute distance would alert a position "already
  // moving away from liquidation" in the opposite direction too — the
  // criterion moved into @hoko/position-risk along with this rationale, and
  // the safe direction returns undefined (not a tiny positive number)
  const distancePct = liquidationDistance(args);
  if (distancePct === undefined) return undefined;
  // Buckets go by **margin buffer used**, not distance. Don't compute the
  // ratio here and pass it in: this criterion has exactly one implementation,
  // and the page reads buckets computed by the same function
  const bucketPct = liquidationBucket(args);
  if (bucketPct === undefined) return undefined;
  const bufferUsedPct = liquidationBufferUsedPct(args);

  /**
   * Whether the SL **can save this position** — the criterion lives in
   * @hoko/position-risk, and engine doesn't write a second copy (the page will
   * show the same conclusion later). All three states are in this one return
   * value: only `effective` true downgrades; when false, `flaws` explains why
   * every bucket still reports, and "not read" (tpsl NULL, qty/trigger price
   * not computable) lands on `unknown` with `effective` always false —
   * **fail-open**.
   */
  const protection = stopLossProtection({ ...args, legs: args.tpsl });
  /**
   * Downgrade: effective protection sounds only at the most severe bucket.
   *
   * If the price later crosses the SL trigger price, the criterion
   * invalidates itself (`already_passed`) and alerts return to every bucket —
   * "SL placed but not filled" is exactly when it should sound loudest; that's
   * no coincidence but the payoff of judging "can it save" rather than "is one
   * placed".
   */
  if (protection.effective && bucketPct < LIQUIDATION_PROTECTED_BUCKET) {
    return undefined;
  }

  return {
    bucketPct,
    distancePct,
    ...(bufferUsedPct !== undefined ? { bufferUsedPct } : {}),
    protection,
  };
}

/**
 * The notification to send for a wrong-side SL (`undefined` = no wrong-side
 * leg, don't send)
 */
export interface WrongSideStopLossDecision {
  /**
   * Wrong-side trigger prices, ascending; the body reports them together with
   * the liquidation price
   */
  triggerPrices: number[];
  /**
   * Dedupe fingerprint: raw trigger prices + the band the liquidation price
   * falls in (`liquidationPriceBand`).
   *
   * Each component guards one failure direction and neither can be dropped —
   * why the liquidation half uses the band rather than the raw value, and why
   * it's required at all: see the `liquidationPriceBand` comment.
   */
  fingerprint: string;
}

/**
 * "This position's SL sits on the far side of the liquidation price" — a
 * check **fully independent of bucket judgement**.
 *
 * Not reusing `liquidationAlertDecision`'s return value (whose
 * `protection.flaws` already contains `wrong_side`) is the whole point of
 * this Issue: that path returns something only after hitting a bucket, while
 * wrong side is orthogonal to "danger went up a bucket" — with the position
 * still 60% from liquidation and no bucket hit, that SL is just as broken.
 * Hanging it behind bucket judgement would quietly change this
 * notification's trigger to "wait until it's dangerous first", missing
 * exactly the window when the user can still calmly fix the price.
 *
 * The criterion itself is in `@hoko/position-risk` (sharing the same
 * `stopLossOnWrongSide` with the downgrade judgement); this only builds the
 * dedupe fingerprint.
 */
export function wrongSideStopLossDecision(args: {
  side: 'long' | 'short';
  /**
   * Live mark price (the caller already fell back to the snapshot price when
   * unavailable): only used to filter out dirty data in the safe direction
   */
  markPrice: number;
  liquidationPrice: number;
  /** Three states: `[...]` / `[]` / `null` (not read) — see Watched.tpsl */
  tpsl: PositionTpslLeg[] | null;
}): WrongSideStopLossDecision | undefined {
  const triggerPrices = wrongSideStopLosses({
    side: args.side,
    markPrice: args.markPrice,
    liquidationPrice: args.liquidationPrice,
    // Coverage is irrelevant to wrong side; the criterion ignores this field
    quantity: null,
    legs: args.tpsl,
  });
  if (triggerPrices.length === 0) return undefined;
  const band = liquidationPriceBand(args.liquidationPrice);
  // Don't send when the liquidation price has no band (dirty data): upstream
  // already used this number, so failing to build a fingerprint here means it
  // is negative/zero, and an undedupable notification is worse than none
  if (band === undefined) return undefined;
  return {
    triggerPrices,
    fingerprint: `${triggerPrices.map((p) => decStr(p)).join(',')}@${band}`,
  };
}

interface Watched {
  /**
   * Stable position identity
   * `{exchangeAccountId}:{symbol}:{side}:{marginMode}`.
   * **Can't use perp_positions.id**: that table deletes and reinserts on every
   * sync, so row ids change every 60s, and using one as the dedupe key would
   * produce a "new" alert every round.
   */
  positionKey: string;
  userId: string;
  /**
   * For the reporting context (#418): attach the account when an alert
   * notification fails
   */
  exchangeAccountId: string;
  symbol: string;
  ref: InstrumentRef;
  marketEnv: MarketEnv;
  side: 'long' | 'short';
  liquidationPrice: number;
  /**
   * Entry price: the starting point for buffer used.
   *
   * Left undefined when unavailable (dirty data) rather than guessed —
   * bucket judgement falls back on its own to the "<2% from liquidation
   * absolute fallback" bucket, far more honest than passing the mark price
   * off as the entry price (always computing 0% used and silencing the whole
   * alert).
   */
  entryPrice: number | undefined;
  /** Snapshot mark price; fallback when the live price is unavailable */
  snapshotMark: number;
  /**
   * Position qty (in base): the denominator of SL coverage; undefined when
   * unreadable (treated as not read)
   */
  quantity: number | undefined;
  /**
   * Protection legs resting on the exchange right now. **The three states are
   * carried over as is; `null` must never fold into `[]`**: `NULL` in
   * `perp_positions.tpsl` means "not read" (exchange doesn't implement
   * getPositionTpsl, read failure, or an old snapshot from before this column
   * shipped), not "this position has no protection". Folding into an empty
   * array would make the downgrade criterion read "read failure" as "naked
   * position" — the reverse direction would be the disaster; this direction
   * merely over-reports.
   */
  tpsl: PositionTpslLeg[] | null;
  account: NotificationAccount;
}

export class LiquidationAlertMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private reloadTimer: ReturnType<typeof setInterval> | null = null;
  private watched: Watched[] = [];
  /** Subscription handles, keyed by `${exchange}:${marketEnv}:${symbol}` */
  private subscriptions = new Map<string, () => void>();
  private running = false;

  constructor(private readonly bus: PriceBus) {}

  async start(): Promise<void> {
    this.running = true;
    await this.reload().catch((e) =>
      console.warn(`[liq] initial reload failed: ${errMsg(e)}`),
    );
    this.reloadTimer = setInterval(() => {
      void this.reload().catch((e) =>
        console.warn(`[liq] reload failed: ${errMsg(e)}`),
      );
    }, RELOAD_INTERVAL_MS);
    this.timer = setInterval(() => {
      void this.evaluate().catch((e) =>
        console.warn(`[liq] evaluate failed: ${errMsg(e)}`),
      );
    }, EVAL_INTERVAL_MS);
    console.log('[liq] liquidation alert monitor started');
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    if (this.reloadTimer) clearInterval(this.reloadTimer);
    this.timer = null;
    this.reloadTimer = null;
    for (const release of this.subscriptions.values()) release();
    this.subscriptions.clear();
    this.watched = [];
  }

  /**
   * Reload the watch set and grow/shrink market-data subscriptions to match.
   *
   * Positions without a liquidation price are skipped: when the exchange
   * doesn't provide it we can't judge distance, and guessing one is worse
   * than not alerting.
   */
  private async reload(): Promise<void> {
    if (!this.running) return;
    const rows = await db
      .select({
        userId: perpPositions.userId,
        exchange: perpPositions.exchange,
        symbol: perpPositions.symbol,
        side: perpPositions.side,
        marginMode: perpPositions.marginMode,
        exchangeAccountId: perpPositions.exchangeAccountId,
        data: perpPositions.data,
        // Three-state column: `[...]` has legs / `[]` truly none / NULL not
        // read (see the column comment)
        tpsl: perpPositions.tpsl,
        apiKeyMasked: exchangeAccounts.apiKeyMasked,
        // The position snapshot is fully rebuilt every sync, so rows can only
        // come from the account's **current** environment; the current value
        // is accurate
        simulated: exchangeAccounts.simulated,
      })
      .from(perpPositions)
      .innerJoin(
        exchangeAccounts,
        eq(perpPositions.exchangeAccountId, exchangeAccounts.id),
      )
      // No alerts from leftover snapshots of unbound accounts: the user no
      // longer has that account
      .where(isNull(exchangeAccounts.unboundAt));

    const next: Watched[] = [];
    for (const row of rows) {
      const liquidationPrice = Number(row.data.liquidationPrice ?? '');
      const snapshotMark = Number(row.data.markPrice ?? '');
      const entryPrice = Number(row.data.entryPrice ?? '');
      const quantity = Number(row.data.quantity ?? '');
      if (!Number.isFinite(liquidationPrice) || liquidationPrice <= 0) continue;
      if (!Number.isFinite(snapshotMark) || snapshotMark <= 0) continue;
      next.push({
        // Same constructor as api's claim / reap threads: the three must land
        // in one position thread (see @hoko/notifications thread-key.ts)
        positionKey: perpPositionKey(
          row.exchangeAccountId,
          row.symbol,
          row.side,
          row.marginMode,
        ),
        userId: row.userId,
        exchangeAccountId: row.exchangeAccountId,
        symbol: row.symbol,
        ref: row.data.ref,
        marketEnv: marketEnvFor(row.exchange, row.simulated),
        side: row.side,
        liquidationPrice,
        // The entry price is only a denominator on this path; missing it
        // doesn't affect other judgements, so no continue for it
        entryPrice:
          Number.isFinite(entryPrice) && entryPrice > 0
            ? entryPrice
            : undefined,
        snapshotMark,
        // Leave undefined when coverage can't be computed; the criterion
        // then falls back to "not read" → reports every bucket as usual
        quantity:
          Number.isFinite(quantity) && quantity > 0 ? quantity : undefined,
        tpsl: row.tpsl,
        account: {
          exchange: row.exchange,
          apiKeyMasked: row.apiKeyMasked,
          simulated: row.simulated,
        },
      });
    }
    this.watched = next;
    this.syncSubscriptions(next);
  }

  /**
   * Align subscriptions with the watch set: subscribe new ones, unsubscribe
   * departed ones (don't keep holding connections after a position closes)
   */
  private syncSubscriptions(watched: Watched[]): void {
    const wanted = new Map<string, Watched>();
    for (const w of watched) {
      wanted.set(`${w.ref.exchange}:${w.marketEnv}:${w.ref.symbol}`, w);
    }
    for (const [key, release] of this.subscriptions) {
      if (!wanted.has(key)) {
        release();
        this.subscriptions.delete(key);
      }
    }
    for (const [key, w] of wanted) {
      if (this.subscriptions.has(key)) continue;
      try {
        this.subscriptions.set(
          key,
          this.bus.subscribeTicker(w.marketEnv, w.ref),
        );
      } catch (e) {
        // One contract failing to subscribe doesn't affect the rest: this one
        // falls back to judging on the snapshot price
        console.warn(`[liq] subscribe failed ${key}: ${errMsg(e)}`);
      }
    }
  }

  private async evaluate(): Promise<void> {
    if (!this.running) return;
    // Every 15s; only aggregated into the heartbeat
    return measureTask('liq_alerts', 'liq_alert_evaluate', () =>
      this.evaluateInner(),
    );
  }

  private async evaluateInner(): Promise<void> {
    for (const w of this.watched) {
      const live = this.bus.lastTicker(w.marketEnv, w.ref, PRICE_MAX_AGE_MS);
      const mark = Number(live?.markPrice ?? live?.last ?? w.snapshotMark);
      if (!Number.isFinite(mark) || mark <= 0) continue;

      /**
       * Wrong side is **judged first and not gated by buckets**: it's
       * orthogonal to "danger went up a bucket", and the two notifications
       * have their own dedupe keys. Making it an inner branch of `if
       * (decision) { ... }` would demote it back to "a mention in the
       * liquidation alert body", exactly what #281 set out to change.
       */
      const wrongSide = wrongSideStopLossDecision({
        side: w.side,
        markPrice: mark,
        liquidationPrice: w.liquidationPrice,
        tpsl: w.tpsl,
      });
      const decision = liquidationAlertDecision({ ...w, markPrice: mark });
      if (!wrongSide && !decision) continue;

      // Enter the account's reporting context (#418) only when actually
      // notifying: judgement is pure computation and reports nothing, and
      // there's no need to create a context per position every 15s
      await inAccountContext(
        { id: w.exchangeAccountId, userId: w.userId },
        () => this.notifyPosition(w, wrongSide, decision),
      );
    }
  }

  /**
   * The two notifications are sent in judgement order: wrong side first
   */

  private async notifyPosition(
    w: Watched,
    wrongSide: ReturnType<typeof wrongSideStopLossDecision>,
    decision: ReturnType<typeof liquidationAlertDecision>,
  ): Promise<void> {
    if (wrongSide) {
      await notifyStopLossWrongSide({
        userId: w.userId,
        positionKey: w.positionKey,
        symbol: w.symbol,
        side: w.side,
        triggerPrices: wrongSide.triggerPrices.map((p) => decStr(p)),
        liquidationPrice: decStr(w.liquidationPrice),
        fingerprint: wrongSide.fingerprint,
        account: w.account,
      });
    }
    if (!decision) return;
    await notifyLiquidationRisk({
      userId: w.userId,
      positionKey: w.positionKey,
      symbol: w.symbol,
      ...decision,
      liquidationPrice: decStr(w.liquidationPrice),
      account: w.account,
    });
  }
}
