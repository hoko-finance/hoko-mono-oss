import { randomBytes, randomUUID } from 'node:crypto';
import { schema } from '@hoko/db';
import { generateClientOrderId } from '@hoko/exchange-adapters';
import type {
  ConditionalSpec,
  InstrumentRef,
  OptionUnderlying,
} from '@hoko/schemas';
import {
  isPremiumAxisSource,
  isRetiredSingleLegStrategy,
  type OptionRefSource,
  optionPerpRefSymbol,
  optionStrategyLegSources,
  planStoredOptionStrategy,
  warnRetiredStrategy,
} from '@hoko/schemas';
import {
  applyPropagationItem,
  type ItemOutcome,
  type PropagationRules,
  trailingHardStopCrossed,
} from '@hoko/tpsl-domain';
import { and, asc, eq, lt, or, sql } from 'drizzle-orm';
import { getPublicClient, marketEnvFor } from '../lib/clients';
import { db } from '../lib/db';
import {
  closeLockKey,
  LockUnavailableError,
  tpslOrderLockKey,
  withRequiredLock,
} from '../lib/lock';
import { measureTask } from '../lib/metrics';
import { inAccountIdContext, inUserContext } from '../lib/telemetry-context';
import { TtlCache } from '../lib/ttl-cache';
import { decStr, errMsg, withTimeout } from '../lib/util';
import { premiumLastPrice, premiumPrice } from './monitor';
import { finalizeRun, persistItemOutcome } from './propagation-writeback';

const {
  exchangeAccounts,
  orders,
  templatePropagationItems,
  templatePropagations,
} = schema;

/**
 * The **durable worker** for template edit propagation.
 *
 * Why the executor lives in engine rather than an api request: dozens to
 * hundreds of orders × two Redis locks + a transaction each would hit the
 * reverse-proxy timeout inside a stateless api request lifecycle; engine is
 * already a long-running polling process, and leg writes / CAS /
 * `lock:close` share a process with the executor, so they serialize
 * naturally.
 *
 * Claiming uses **lease + epoch fencing**: comparing only timestamps, with no
 * owner and no token, two processes would claim the same run at once and the
 * old owner would keep writing when it woke up. Here, before every item, the
 * lease is renewed with `WHERE lease_token = ? AND epoch = ?`, exiting
 * immediately if renewal fails — the old owner's epoch has changed, so its
 * renewal is bound to fail.
 */

/**
 * Polling interval: propagation isn't latency-sensitive, a bit slow is fine
 */
const POLL_MS = 5_000;
/** Lease duration; renewed every 1/3 of it while executing */
const LEASE_TTL_MS = 60_000;
/**
 * Throttle between items (5 per second by default): avoids saturating the
 * exchange / DB in bursts
 */
const ITEM_INTERVAL_MS = 200;
/**
 * Consecutive-failure breaker threshold: stop this run's remaining items and
 * alert; the rest rely on retry
 */
const BREAKER_THRESHOLD = 5;
/** Lock TTL per process (same as api's tpsl orchestration) */
const TPSL_LOCK_TTL_MS = 30_000;
/**
 * Time limit for fetching reference prices during planning: same as api's
 * fetchRefPrices
 */
const REF_PRICE_TIMEOUT_MS = 8_000;
/**
 * Cap on automatic takeovers after lease expiry (explicit user retries
 * aren't limited; see claim)
 */
const MAX_TAKEOVERS = 5;
/**
 * Option ticker cache for the crossed-line check (Issue #745): one template
 * often has several orders on the same contract, and fetching public REST
 * serially per item means each order waits the full REF_PRICE_TIMEOUT_MS
 * when the exchange is slow. 3s (same as `cached` for api's option market
 * data): the crossed-line criterion needs the price "now", and a longer TTL
 * would wave through a possibly crossed line on a stale price; with 200ms
 * between items, 3s is enough for neighboring orders on one contract to share
 * a frame.
 */
const OPTION_TICKER_TTL_MS = 3_000;
/**
 * Account → market environment (simulated) cache. It only changes when "the
 * same row switches environment", which is the rebind flow and wipes that
 * row's data; the worst case of a 60s lag is one order fetching a reference
 * price from the old environment once — read failures take their existing
 * fallbacks (missing reference price → skipped / crossed-line check →
 * unverified), never a silent pass.
 */
const ACCOUNT_ENV_TTL_MS = 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type OptionTicker = Awaited<
  ReturnType<ReturnType<typeof getPublicClient>['getTicker']>
>;

export class PropagationWorker {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopping = false;
  private readonly owner =
    `engine-${process.pid}-${randomBytes(3).toString('hex')}`;
  private readonly accountSimulated = new TtlCache<boolean>(ACCOUNT_ENV_TTL_MS);
  private readonly optionTickers = new TtlCache<OptionTicker>(
    OPTION_TICKER_TTL_MS,
  );

  async start(): Promise<void> {
    this.timer = setInterval(() => {
      void this.tick().catch((e) => {
        console.warn(`[propagation] tick failed: ${errMsg(e)}`);
      });
    }, POLL_MS);
    console.log(`[propagation] worker started owner=${this.owner}`);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    // In-flight items are taken over by another process once the lease
    // expires (fencing guarantees no duplicate changes)
    console.log('[propagation] worker stopped');
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopping) return;
    this.running = true;
    try {
      const run = await this.claim();
      if (!run) return;
      await this.processRun(run);
    } finally {
      this.running = false;
    }
  }

  /**
   * Atomic claim: runs with `status='pending'` or running runs **with an
   * expired lease** can be claimed (the latter is the reaper semantics — no
   * separate reclaimer needed), and epoch + 1 invalidates all further writes
   * by the old owner. Failing to grab it means someone else is running it.
   */
  private async claim(): Promise<
    typeof templatePropagations.$inferSelect | undefined
  > {
    const candidate = await db.query.templatePropagations.findFirst({
      where: or(
        eq(templatePropagations.status, 'pending'),
        and(
          eq(templatePropagations.status, 'running'),
          lt(templatePropagations.leaseExpiresAt, new Date()),
        ),
      ),
      orderBy: asc(templatePropagations.createdAt),
    });
    if (!candidate) return undefined;
    /**
     * **Takeover cap**: a running run with an expired lease gets claimed again
     * every 60s, and `attempt` used to only increment without being checked —
     * a run that crashes the worker every time (or stalls past the lease
     * every time) would be taken over automatically forever, leaving only the
     * same failure spamming the log.
     *
     * Over the cap, set `partial` + ALERT: **not a final state** (giving up
     * automatically would silently drop the propagation the user asked for);
     * the slot stays held, and the user can explicitly retry or abandon. A
     * user retry resets the run to `pending`, an **explicit** go-again, so the
     * cap applies only to the "takeover after lease expiry" path.
     */
    if (
      candidate.status === 'running' &&
      (candidate.attempt ?? 0) >= MAX_TAKEOVERS
    ) {
      const [gaveUp] = await db
        .update(templatePropagations)
        .set({
          status: 'partial',
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(templatePropagations.id, candidate.id),
            eq(templatePropagations.epoch, candidate.epoch),
            eq(templatePropagations.status, 'running'),
          ),
        )
        .returning({ id: templatePropagations.id });
      if (gaveUp) {
        console.error(
          `[ALERT][propagation] run takeover limit reached run=${candidate.id} attempts=${candidate.attempt} → partial (retry/abandon 交给用户)`,
        );
      }
      return undefined;
    }
    const token = randomUUID();
    const [claimed] = await db
      .update(templatePropagations)
      .set({
        status: 'running',
        leaseOwner: this.owner,
        leaseToken: token,
        leaseExpiresAt: new Date(Date.now() + LEASE_TTL_MS),
        epoch: sql`${templatePropagations.epoch} + 1`,
        // **Only a takeover** (a running run with an expired lease) counts as
        // an attempt (review item 10): a pending run is new or an explicit
        // user retry (api already did +1), and another +1 here would double
        // count — after two retries attempt=5, and the next genuine lease
        // expiry would trip the cap alert.
        // Over the cap it stays partial + alert, **never auto-final** (giving
        // up automatically would silently drop the propagation the user asked
        // for; freeing the slot is only via an explicit user abandon)
        ...(candidate.status === 'running'
          ? { attempt: sql`${templatePropagations.attempt} + 1` }
          : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(templatePropagations.id, candidate.id),
          eq(templatePropagations.epoch, candidate.epoch),
          // **The expiry condition must be part of the UPDATE**: the candidate
          // was "lease expired a moment ago", and the old owner's renewal only
          // changes lease_expires_at, not epoch — comparing only id/epoch, a
          // perfectly alive owner that just renewed would have its lease
          // stolen from behind, and only discover it's out at its next
          // renewal point (up to TTL/3)
          or(
            eq(templatePropagations.status, 'pending'),
            and(
              eq(templatePropagations.status, 'running'),
              lt(templatePropagations.leaseExpiresAt, sql`now()`),
            ),
          ),
        ),
      )
      .returning();
    return claimed;
  }

  /**
   * Renewal = fencing checkpoint: a token/epoch mismatch means it was taken
   * over; exit immediately
   */
  private async renewLease(
    runId: string,
    token: string,
    epoch: number,
  ): Promise<boolean> {
    const [ok] = await db
      .update(templatePropagations)
      .set({ leaseExpiresAt: new Date(Date.now() + LEASE_TTL_MS) })
      .where(
        and(
          eq(templatePropagations.id, runId),
          eq(templatePropagations.leaseToken, token),
          eq(templatePropagations.epoch, epoch),
          // The status condition can't be dropped: after a user abandon the
          // run is final and renewal must fail, or the worker keeps changing
          // the remaining orders (which the user explicitly said not to)
          eq(templatePropagations.status, 'running'),
        ),
      )
      .returning({ id: templatePropagations.id });
    return Boolean(ok);
  }

  /**
   * Template propagation run: a discrete task with clear start/end
   * boundaries; one event each for success/failure and duration
   */
  private async processRun(
    run: typeof templatePropagations.$inferSelect,
  ): Promise<void> {
    // A run belongs to one user (#418): run-level reporting carries the user
    // identity, and each order nests the account on top (see withLocks)
    return inUserContext(run.userId, () =>
      measureTask(
        'propagation',
        'propagation_run',
        () => this.processRunInner(run),
        { discrete: true, props: () => ({ run_id: run.id }) },
      ),
    );
  }

  private async processRunInner(
    run: typeof templatePropagations.$inferSelect,
  ): Promise<void> {
    const token = run.leaseToken as string;
    const items = await db.query.templatePropagationItems.findMany({
      where: and(
        eq(templatePropagationItems.runId, run.id),
        eq(templatePropagationItems.status, 'pending'),
      ),
      orderBy: asc(templatePropagationItems.id),
    });
    console.log(
      `[propagation] run=${run.id} claimed items=${items.length} epoch=${run.epoch} owner=${this.owner}`,
    );
    let consecutiveFailures = 0;
    let lastRenew = Date.now();
    for (const item of items) {
      /**
       * Graceful shutdown: **don't finalize** (Issue #502). Previously, after
       * `break` it went on to finalizeRun below, pending>0 was closed as
       * `partial` and the lease cleared — but claim only takes pending or
       * "running with an expired lease", so partial isn't a candidate: a run
       * half done during a release restart left its remaining items stuck in
       * pending forever, until the user retried manually; the "taken over by
       * another process once the lease expires" promised in stop()'s comment
       * never happened. Return directly; once the lease expires the next
       * process claims it (epoch+1; fencing guarantees this process can't
       * write even if it wakes up).
       */
      if (this.stopping) {
        console.log(
          `[propagation] stopping mid-run run=${run.id} owner=${this.owner}: 留给租约到期后接管`,
        );
        return;
      }
      // Renew by **elapsed time**, not item count: a single item may be stuck
      // on an exchange call for tens of seconds, and counting items would let
      // the lease expire unnoticed and be taken over by another process while
      // this side keeps writing
      if (Date.now() - lastRenew > LEASE_TTL_MS / 3) {
        if (!(await this.renewLease(run.id, token, run.epoch))) {
          console.warn(
            `[propagation] lease lost run=${run.id} owner=${this.owner}, aborting`,
          );
          return; // taken over: exit at once, never keep writing
        }
        lastRenew = Date.now();
      }
      const outcome = await applyPropagationItem(
        db,
        {
          withLocks: (a, fn) => this.withLocks(a, fn),
          planLegs: (a) => this.planLegs(a),
          newClientOrderId: generateClientOrderId,
        },
        {
          runId: run.id,
          localOrderId: item.localOrderId,
          itemId: item.id, // the final state persists in the same transaction
          toVersion: run.toVersion,
          targetRules: run.targetRules as PropagationRules,
          frozenMode: item.frozenMode === 'rebind' ? 'rebind' : 'amend',
          sourceSpecHash: item.sourceSpecHash,
          // Fencing: when the lease is taken over / the run is abandoned, the
          // whole write is blocked by the EXISTS inside the transaction
          fence: { leaseToken: token, epoch: run.epoch },
        },
      ).catch(
        (e): ItemOutcome => ({
          status: 'failed',
          error: errMsg(e).slice(0, 200),
        }),
      );

      // **Every final state must be persisted** (succeeded / skipped / failed
      // alike). Judgement and writing live in propagation-writeback.ts
      // (real-DB integration tests call it directly to assert, without
      // running the whole polling loop and claiming other people's runs).
      //
      // Not persisting a pre-validation skipped is a blocker: the item stays
      // pending forever → finalize always computes partial → the template's
      // propagation slot (unique index) is stuck, the user can't create a new
      // run, and retry only skips the same orders again, never converging.
      await persistItemOutcome(db, {
        itemId: item.id,
        leaseToken: token,
        epoch: run.epoch,
        outcome,
      });
      const leaseLost = outcome.error === 'lease_lost';
      if (leaseLost) {
        console.warn(
          `[propagation] lease lost mid-item run=${run.id}, aborting`,
        );
        return;
      }

      if (outcome.status === 'failed') {
        consecutiveFailures += 1;
        console.warn(
          `[propagation] item failed run=${run.id} order=${item.localOrderId} reason=${outcome.error}`,
        );
        if (consecutiveFailures >= BREAKER_THRESHOLD) {
          // Breaker: the remaining items **stay pending** (not failed) — retry
          // means "hand this run back to the worker to finish", including
          // those not yet reached
          console.error(
            `[ALERT][propagation] breaker tripped run=${run.id} consecutiveFailures=${consecutiveFailures}`,
          );
          break;
        }
      } else {
        consecutiveFailures = 0;
      }
      await sleep(ITEM_INTERVAL_MS);
    }
    const final = await finalizeRun(db, {
      runId: run.id,
      leaseToken: token,
      epoch: run.epoch,
    });
    if (!final) {
      console.warn(`[propagation] finalize fenced out run=${run.id}`);
      return;
    }
    const by = final.counts;
    console.log(
      `[propagation] run=${run.id} → ${final.status} succeeded=${by.succeeded ?? 0} skipped=${by.skipped ?? 0} failed=${by.failed ?? 0} pending=${by.pending ?? 0}`,
    );
  }

  /**
   * Lock order close → tpsl-order, **fail-closed** (Redis unavailable counts
   * as failing to get the lock)
   */
  private async withLocks<T>(
    args: { accountId: string; symbol: string; localOrderId: string },
    fn: () => Promise<T>,
  ): Promise<{ acquired: boolean; value?: T }> {
    // The domain layer yields "which account this order belongs to" only
    // here, and the exchange calls that amend / cancel legs all run inside
    // the lock: the per-account reporting context hangs at this layer (#418)
    return inAccountIdContext(args.accountId, () => this.withLocksIn(args, fn));
  }

  private async withLocksIn<T>(
    args: { accountId: string; symbol: string; localOrderId: string },
    fn: () => Promise<T>,
  ): Promise<{ acquired: boolean; value?: T }> {
    try {
      const outer = await withRequiredLock(
        closeLockKey(args.accountId, args.symbol),
        TPSL_LOCK_TTL_MS,
        async () => {
          const inner = await withRequiredLock(
            tpslOrderLockKey(args.localOrderId),
            TPSL_LOCK_TTL_MS,
            fn,
          );
          return inner;
        },
      );
      if (!outer.acquired) return { acquired: false };
      const inner = outer.value;
      return inner.acquired
        ? { acquired: true, value: inner.value }
        : { acquired: false };
    } catch (e) {
      if (e instanceof LockUnavailableError) {
        // Never execute without the lock: the item is recorded as
        // failed(close_locked) and left to retry
        return { acquired: false };
      }
      throw e;
    }
  }

  /**
   * Rules → new leg specs (same as the executor's entry leg creation:
   * cross-contract trigger sources need reference prices).
   * Injected into the domain layer because api and engine have different
   * market-data clients.
   */
  private async planLegs(args: {
    order: typeof orders.$inferSelect;
    rules: PropagationRules;
    anchorPremium: string;
  }): Promise<{
    specs: ConditionalSpec[];
    skipped: { leg: 'takeProfit' | 'stopLoss'; reason: string }[];
    keepExisting?: { kind: 'tp' | 'sl'; stageIndex?: number; reason: string }[];
  }> {
    const { order, rules } = args;
    // The legs the stored rule list has (#1491: a rule-list run has no
    // takeProfit / stopLoss fields; reading those plans nothing and every
    // item fails as template_invalid)
    const legSources = optionStrategyLegSources(rules);
    const deferred = (['takeProfit', 'stopLoss'] as const)
      .filter((leg) => legSources[leg] !== undefined)
      .map((leg) => ({ leg }));
    if (!deferred.length) {
      // A run in the retired single-leg format plans as empty (#1491 phase
      // ④; the phase ③ backfill converted the stored runs): say so
      if (isRetiredSingleLegStrategy(rules))
        warnRetiredStrategy(`propagation order ${order.id}`);
      return { specs: [], skipped: [] };
    }

    // The two premium-axis sources anchor on anchorPremium and don't fetch a
    // cross-contract reference price (same as in the executor)
    const needs = new Set<OptionRefSource>();
    for (const d of deferred) {
      const source = legSources[d.leg] ?? 'premium';
      if (!isPremiumAxisSource(source)) needs.add(source);
    }
    const refPrices: Partial<Record<OptionRefSource, string>> = {};
    if (needs.size) {
      const marketEnv = marketEnvFor(
        order.exchange,
        await this.simulatedOf(order.exchangeAccountId),
      );
      const underlying = (order.symbol.split('-')[0]?.split('_')[0] ??
        'BTC') as OptionUnderlying;
      if (needs.has('underlying') || needs.has('spot')) {
        try {
          // With a timeout (review item 19): the worker is single-threaded with
          // single-flight ticks, so one hung public REST call would stall the
          // whole process's propagation forever (with a single engine deployed,
          // no other process can take over)
          const idx = await withTimeout(
            getPublicClient(order.exchange, marketEnv).getIndexPrice(
              underlying,
            ),
            REF_PRICE_TIMEOUT_MS,
          );
          if (needs.has('underlying')) refPrices.underlying = idx;
          if (needs.has('spot')) refPrices.spot = idx;
        } catch (e) {
          console.warn(`[propagation] index ref price failed: ${errMsg(e)}`);
        }
      }
      if (needs.has('perp') || needs.has('perp_mark')) {
        try {
          const perpRef: InstrumentRef = {
            exchange: order.exchange,
            marketType: 'perp',
            symbol: optionPerpRefSymbol(order.exchange, underlying),
          };
          const perpTicker = await withTimeout(
            getPublicClient(order.exchange, marketEnv).getTicker(perpRef),
            REF_PRICE_TIMEOUT_MS,
          );
          if (needs.has('perp')) refPrices.perp = perpTicker.last;
          // A missing mark price doesn't fall back to last (same as api
          // fetchRefPrices)
          if (needs.has('perp_mark') && perpTicker.markPrice)
            refPrices.perp_mark = perpTicker.markPrice;
        } catch (e) {
          console.warn(`[propagation] perp ref price failed: ${errMsg(e)}`);
        }
      }
    }
    const { specs, skipped } = planStoredOptionStrategy(
      rules,
      {
        anchorPremium: decStr(Number(args.anchorPremium)),
        optionType: order.symbol.endsWith('-P') ? 'put' : 'call',
        refPrices,
      },
      { legs: deferred.map((d) => d.leg) },
    );
    const keepExisting = await this.crossedHardStops(order, specs);
    // **skipped must be returned upward**: if legs that can't be converted
    // (reference price unavailable, magnitude out of range) were swallowed,
    // rebind would cancel all old legs and create only the successful ones =
    // silently deleting the user's SL
    return {
      specs,
      skipped,
      ...(keepExisting.length ? { keepExisting } : {}),
    };
  }

  /**
   * Whether the account is demo trading (determines the market environment;
   * TTL-cached, see ACCOUNT_ENV_TTL_MS)
   */
  private simulatedOf(accountId: string): Promise<boolean> {
    return this.accountSimulated.get(accountId, async () => {
      const account = await db.query.exchangeAccounts.findFirst({
        where: eq(exchangeAccounts.id, accountId),
        columns: { simulated: true },
      });
      return account?.simulated ?? false;
    });
  }

  /**
   * A trailing stop tracking from entry (Issue #734) recomputes its hard stop
   * line from **this order's average fill price**; for an existing leg whose
   * premium has long since fallen below "avg price × (1 − drawdown%)",
   * switching to the new spec means engine closes it on the spot next round.
   * User decision: such legs **keep the original spec without switching** +
   * alert (the domain layer skips them via keepExisting).
   *
   * Only the premium axis is checked: a cross-contract source's anchor is the
   * reference price just fetched above (= current price), so the new line
   * can't already be crossed.
   * Only filled orders are checked: legs of unfilled orders are pending, and
   * rescaleSpecByFill re-anchors them on the real average price at fill.
   * An unreadable current price **also doesn't switch** (reason
   * `hard_stop_unverified`): if we can't confirm it's not crossed, don't risk
   * "switch and get closed" — the leg keeps the old semantics; try again on
   * the next template edit.
   */
  private async crossedHardStops(
    order: typeof orders.$inferSelect,
    specs: ConditionalSpec[],
  ): Promise<{ kind: 'tp' | 'sl'; stageIndex?: number; reason: string }[]> {
    if (!(Number(order.filledQuantity) > 0)) return [];
    const candidates = specs.filter(
      (s): s is Extract<ConditionalSpec, { kind: 'tp' | 'sl' }> =>
        (s.kind === 'tp' || s.kind === 'sl') &&
        s.trailing?.hardStopPrice !== undefined &&
        isPremiumAxisSource(s.trigger?.source),
    );
    if (!candidates.length) return [];
    let ticker: OptionTicker | undefined;
    try {
      const marketEnv = marketEnvFor(
        order.exchange,
        await this.simulatedOf(order.exchangeAccountId),
      );
      // Same contract + environment share one frame within 3s (#745);
      // failures aren't cached, the next order fetches again as usual

      ticker = await this.optionTickers.get(
        `${order.exchange}|${marketEnv}|${order.symbol}`,
        () =>
          withTimeout(
            getPublicClient(order.exchange, marketEnv).getTicker({
              exchange: order.exchange,
              marketType: 'option',
              symbol: order.symbol,
            }),
            REF_PRICE_TIMEOUT_MS,
          ),
      );
    } catch (e) {
      console.warn(
        `[propagation] option ticker failed order=${order.id}: ${errMsg(e)}`,
      );
    }
    const out: { kind: 'tp' | 'sl'; stageIndex?: number; reason: string }[] =
      [];
    for (const s of candidates) {
      const current = !ticker
        ? undefined
        : s.trigger?.source === 'premium_last'
          ? premiumLastPrice(ticker)
          : premiumPrice(ticker);
      const reason =
        current === undefined
          ? 'hard_stop_unverified'
          : trailingHardStopCrossed(s, current)
            ? 'hard_stop_crossed'
            : undefined;
      if (!reason) continue;
      console.error(
        `[ALERT][propagation] trailing sl kept on old spec order=${order.id} symbol=${order.symbol} reason=${reason} hardStop=${s.trailing?.hardStopPrice} current=${current ?? 'unknown'}`,
      );
      out.push({
        kind: s.kind,
        ...(s.stageIndex !== undefined ? { stageIndex: s.stageIndex } : {}),
        reason,
      });
    }
    return out;
  }
}
