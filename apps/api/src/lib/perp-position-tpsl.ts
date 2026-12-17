import { schema } from '@hoko/db';
import {
  AuthError,
  getAdapter,
  InvalidOrderError,
  OrderGoneError,
  PermissionError,
  type PrivateTradingClient,
  UnsupportedError,
} from '@hoko/exchange-adapters';
import type {
  AmendPerpPositionTpslRequest,
  CancelAllPerpPositionTpslRequest,
  CancelPerpPositionTpslRequest,
  ConditionalSpec,
  PerpPlanTriggerSource,
  PerpPositionTpslCancelItem,
  Position,
  PositionTpsl,
  PositionTpslLeg,
  Ticker,
} from '@hoko/schemas';
import {
  canCancelAttachedPositionTpsl,
  limitOnFillSide,
  perpLegTriggerSource,
  slBeyondLiquidation,
} from '@hoko/schemas';
import { and, eq } from 'drizzle-orm';
import { authFailureCode } from './auth-failure';
import { cancelConditionalOrder } from './conditional-orders';
import { db } from './db';
import { gridDecimalString } from './decimal';
import {
  closeLockKey,
  LockUnavailableError,
  lockRenewer,
  lockRenewFailureStatus,
  tpslOrderLockKey,
  withRequiredLock,
} from './lock';
import { cached, getPublicClient, marketEnvTag } from './market';
import {
  optionAdapterConfig,
  resolveOptionAccount,
  upstreamMsg,
  withTimeout,
} from './option-order';
import {
  planTpslByPosition,
  platformTpslByPosition,
  platformTpslKey,
} from './perp-activity';
import { cancelOrphanedBackstops } from './perp-backstop';
import {
  isPerpTradeExchange,
  type PerpTradeExchange,
  perpInstrumentMeta,
} from './perp-order';
import {
  alignTriggerAway,
  cancelPlanOrderWithClient,
  refPriceOf,
  sameStep,
} from './perp-plan';
import { legCrossLevel } from './perp-tpsl';
import {
  amendFailureOutcome,
  positionAmendAuditRows,
  recordPerpTpslAmendments,
} from './perp-tpsl-amendments';
import { markMirrorPatched } from './snapshot-watermark';

const { perpPositions } = schema;

/**
 * Position-level TP/SL on the exchange (`p.tpsl`: OKX position oco / Bitget
 * position TP/SL and the attached presets): amend, cancel one, cancel all,
 * the snapshot mirror patch after each, and the price / liquidation reads
 * the protection set and the order paths share.
 *
 * The per-lot attach that used to open this file (`POST /perps/positions/
 * tpsl`, "按批补挂") was removed in #1489: its UI entry had been hidden since
 * 2026-10-15 (#994), and position protection is written by the protection
 * set (`PUT /perps/positions/protection`, lib/perp-protection-set.ts). Legs
 * it placed before that stay ordinary plan orders / conditional orders:
 * listed by `planTpslByPosition` / `platformTpslByPosition` and cancelled
 * through `/perps/plan-orders/cancel`, `/positions/trigger-orders/{id}/
 * cancel` or cancel-all below — none of which depended on the attach code.
 */

// ---------- Amend: the protection order resting on the exchange ----------

export type PerpPositionTpslAmendResult = { ok: true } | TpslAmendFail;
/**
 * 409 / 503 come from the per-order amend lock (`lock:tpsl-order:{orderId}`,
 * the same key format as amending attached legs of resting orders): this path
 * once went without a lock on the grounds of "doesn't change position size,
 * doesn't conflict with closes", but it conflicts with itself — read the
 * exchange's current legs → send new values; two concurrent amends each read
 * the same old values, and the later one reverts the earlier (see the "send
 * only changed legs" comment inside the function).
 */
type TpslAmendFail = {
  ok: false;
  status: 422 | 409 | 502 | 503;
  error: string;
  /**
   * The amend call itself timed out / dropped: the exchange may already have
   * applied it (see amendAckUnknown in perp-tpsl-amendments)
   */
  ackUnknown?: true;
};

const amendFail = (
  status: TpslAmendFail['status'],
  error: string,
): TpslAmendFail => ({ ok: false, status, error });

/**
 * Whether a native position leg's limit ends on the side of its trigger that
 * cannot fill after this amend (`limitOnFillSide`, #2041). True = reject.
 *
 * Judged on the values the leg will carry: the new trigger with the order
 * price kept, or the other way round. Moving only the trigger is the common
 * case — that's how a TP ended up at 37.65 with a 39.33 sell limit. Legs this
 * request doesn't touch aren't judged (they aren't sent), and neither is
 * anything when the position side couldn't be read.
 *
 * Module-level and pure so the four combinations (trigger only, price only,
 * execution switch, untouched) are pinned by unit tests rather than only
 * reachable through a live amend.
 */
export function amendLimitBeyondTrigger(
  side: 'long' | 'short' | undefined,
  leg:
    | Pick<PositionTpslLeg, 'execution' | 'orderPrice' | 'triggerPrice'>
    | undefined,
  triggerNext: string | undefined,
  target: { execution?: 'market' | 'limit'; price?: string; changed: boolean },
): boolean {
  if (!leg || !side) return false;
  if (triggerNext === undefined && !target.changed) return false;
  if ((target.execution ?? leg.execution) !== 'limit') return false;
  const price = target.price ?? leg.orderPrice;
  const trig = triggerNext ?? leg.triggerPrice;
  if (price === undefined || trig === undefined) return false;
  return !limitOnFillSide(side, Number(trig), Number(price));
}

/**
 * Amends an in-flight **position-level protection order** (OKX
 * oco/conditional, Bitget tpsl rows).
 *
 * ## This and "attach" are two completely different paths
 * Attach (attachPerpPositionTpsl) places **new** reduceOnly plan orders,
 * dispatched per entry batch; this amends **the one already resting** — most
 * likely declared with the main order at order time (attachAlgoOrds / Bitget
 * preset tpsl), or possibly placed by the user in the exchange app. The two
 * are different order types on the exchange side and can't be amended
 * together.
 *
 * ## Why read the exchange instead of the local snapshot
 * The target state must be complete (Bitget rewrites by the fields sent, qty
 * required), while the local `perp_positions.tpsl` is a per-sync mirror that
 * may lag. Sending a stale stop price back as "the unchanged leg" would
 * **quietly revert** a stop the user just changed in the exchange app to the
 * old value — what they changed is the stop price, not something we may roll
 * back for them. One extra read request for this certainty is worth it.
 *
 * ## Amend only, never add or remove
 * New prices are sent only for legs that **really exist right now**: naming
 * a nonexistent leg in the request is rejected (`tpsl_leg_not_found`). The
 * reason is that OKX `conditional` orders have only one leg, and sending
 * newXxx for the other leg would **grow** a protection leg that wasn't there;
 * while omitting an existing leg, whether Bitget would clear it we have no
 * measured sample. Both directions could change the number of protections
 * without the user knowing, so neither is done.
 */
export async function amendPerpPositionTpsl(
  userId: string,
  args: AmendPerpPositionTpslRequest,
): Promise<PerpPositionTpslAmendResult> {
  const { exchange, symbol } = args;
  if (!isPerpTradeExchange(exchange)) {
    return amendFail(422, 'exchange_not_supported');
  }
  if (!getAdapter(exchange).capabilities.conditional.amend) {
    return amendFail(422, 'amend_not_supported');
  }
  const resolved = await resolveOptionAccount(userId, exchange, args.accountId);
  if ('ok' in resolved) return amendFail(422, resolved.error);
  const account = resolved.row;

  /**
   * Per-order lock (same handling as amendPerpOrderTpsl's 4c #3): the whole
   * "read the exchange's current legs → validate → send new values → patch the
   * mirror" runs inside the lock; contention returns 409 amend_in_progress,
   * Redis unavailable returns 503 lock_unavailable (orchestration is
   * fail-closed). No lock:close stacked: this doesn't change position size,
   * and the only consequence of a concurrent close is "amending an order that
   * already triggered" → order_gone, which the exchange rejects on its own.
   *
   * Renewed by elapsed time inside the lock (#522): the worst case of read
   * legs 8s + fallback position read 8s + price/contract metadata + amend 10s
   * exceeds the TTL, and it used to be a fixed 25s never renewed — after the
   * lock expired a second amend took it, both read the same old legs, and
   * the "later one reverts the earlier to the old value" above recurred.
   * Renew once after each slow read, and if renewal fails abort **before**
   * sending the amend (409 lock_lost, nothing touched on the exchange). No
   * renewal after the amend is sent: the outcome is settled, and what's left
   * is just writing the audit and the mirror.
   */
  let locked:
    | { acquired: true; value: PerpPositionTpslAmendResult }
    | { acquired: false };
  try {
    locked = await withRequiredLock(
      tpslOrderLockKey(args.orderId),
      AMEND_LOCK_TTL_MS,
      async (token): Promise<PerpPositionTpslAmendResult> => {
        const renew = lockRenewer(
          [[tpslOrderLockKey(args.orderId), token]],
          AMEND_LOCK_TTL_MS,
        );
        const lockRenewFailed = () =>
          amendFail(lockRenewFailureStatus(renew.failure), renew.failure);
        // Tick alignment of the trigger price is left to the adapter
        // (roundToStep / roundToBitgetStep): no contract rules are looked up
        // here; the direction check only needs the current price
        const client = getAdapter(exchange).createPrivateClient(
          resolved.credentials,
          optionAdapterConfig(exchange),
        );
        try {
          // — The order really resting on the exchange right now —
          const groups = await withTimeout(
            client.getPositionTpsl?.('perp') ?? Promise.resolve([]),
            READ_TIMEOUT_MS,
          );
          const legs = groups
            .filter((g) => g.symbol === symbol)
            .flatMap((g) => g.legs)
            .filter((l) => l.orderId === args.orderId);
          // Other orders readable but not this one = it has already triggered
          // or been canceled (same basis as plan orders' order_gone)
          if (legs.length === 0) return amendFail(422, 'order_gone');
          if (!(await renew())) return lockRenewFailed();

          const tp = legs.find((l) => l.leg === 'takeProfit');
          const sl = legs.find((l) => l.leg === 'stopLoss');
          // "Named this leg" must count source changes too: without it, a
          // source-only change on a leg that doesn't exist returns no_changes
          // (equivalent to "you changed nothing"), when the truth is "the leg
          // you named isn't there"
          const tpNamed =
            args.takeProfitTriggerPrice !== undefined ||
            args.takeProfitExecution !== undefined ||
            args.takeProfitOrderPrice !== undefined ||
            args.takeProfitTriggerSource !== undefined;
          const slNamed =
            args.stopLossTriggerPrice !== undefined ||
            args.stopLossExecution !== undefined ||
            args.stopLossOrderPrice !== undefined ||
            args.stopLossTriggerSource !== undefined;
          if (tpNamed && !tp) return amendFail(422, 'tpsl_leg_not_found');
          if (slNamed && !sl) return amendFail(422, 'tpsl_leg_not_found');

          // — Direction check: TP on the profit side, SL on the loss side —
          // This isn't nitpicking: set a long's SL above the current price and
          // the exchange **triggers it immediately** after accepting, turning
          // what was meant as a price change into a market close. Position side
          // comes from the local snapshot (which position this protection order
          // belongs to isn't stated by the exchange in net mode).
          /**
           * The live position is read at most once: shared by the direction
           * fallback and size clamping (#566)
           */
          let livePositionsRead:
            | ReturnType<typeof client.getPositions>
            | undefined;
          const livePositions = () => {
            livePositionsRead ??= withTimeout(
              client.getPositions('perp'),
              READ_TIMEOUT_MS,
            );
            return livePositionsRead;
          };
          const sideCheck = await positionSideFor(
            account.id,
            symbol,
            groups,
            args,
            // When the local snapshot can't answer, ask the exchange live
            // (audit T2): in net mode this is the only source of direction;
            // without it the whole check would be silently skipped
            () =>
              livePositions().then((list) =>
                list.map((p) => ({ symbol: p.ref.symbol, side: p.side })),
              ),
          );
          if (!(await renew())) return lockRenewFailed();
          /**
           * **Directionally** align to the tick first, then do the direction
           * check and the no_changes decision (audit N-L2). Both checks used
           * to come before alignment while the adapter rounds to nearest: a
           * value half a tick off got rounded onto the current price (exchange
           * rejects, baffling copy), or a change smaller than half a tick was
           * judged "changed" locally while the exchange returned "same as the
           * original order". Alignment rules are the same set as plan orders
           * (alignTriggerAway: only ever farther from the current price, never
           * crossing). Without tick metadata, falls back to sending as is.
           */
          const meta = await perpInstrumentMeta(
            exchange,
            symbol,
            account.simulated,
          ).catch(() => undefined);
          const tick = meta?.tickSize ?? 0;
          let tpNext = args.takeProfitTriggerPrice;
          let slNext = args.stopLossTriggerPrice;
          /**
           * Change of trigger price source (last / mark / index). Both
           * exchanges' native amends accept it (OKX `newTpTriggerPxType`,
           * Bitget `tpTriggerBy`), with all three sources measured to work.
           * Same as current = unchanged, not sent — always sending would count
           * a "changed nothing" submission as a change.
           *
           * Computed **before** the direction check: a source change must
           * re-judge "triggers as soon as placed" against the new source, and
           * that gate is below (see tpCheck/slCheck).
           */
          const legSrc = (
            leg: PositionTpslLeg | undefined,
            want: 'last' | 'mark' | 'index' | undefined,
          ): 'last' | 'mark' | 'index' | undefined =>
            leg && want !== undefined && want !== leg.source ? want : undefined;
          const tpSrc = legSrc(tp, args.takeProfitTriggerSource);
          const slSrc = legSrc(sl, args.stopLossTriggerSource);
          /**
           * Reference price and tick alignment **don't depend on position
           * side**, so they sit outside `if (sideCheck)` (2026-09-25 review
           * item 17): previously the whole section was wrapped in it, so when
           * direction couldn't be determined (hedge mode without posSide from
           * the exchange, or a failed live position read), not only the
           * direction check but also the directional alignment was skipped,
           * tpNext/slNext went out as is, and the adapter's nearest rounding
           * pushed values within half a tick of the current price to the other
           * side — exactly what the N-L2 comment guards against.
           *
           * **Each leg takes its reference price from its own side's source**,
           * rather than both legs sharing one.
           *
           * The two legs can switch to **different sources** in the same
           * submission (`PerpRowTpslAmendDialog` submits tp + sl at once);
           * sharing one reference price means measuring the SL with the TP's
           * ruler — mark and last differ by dozens of points in fast markets,
           * enough to judge a valid trigger "triggers as soon as placed", or
           * conversely let through one that really triggers immediately.
           *
           * On a source change take the **post-change** source: judging a leg
           * that has switched source by the old source's current price is a
           * wrong check by construction.
           *
           * Fetching is cheap: `currentRefPrice` caches per symbol for 1.5s
           * with a key that excludes source, so two calls make one HTTP
           * request.
           */
          const refFor = (
            leg: PositionTpslLeg | undefined,
            want: PerpPlanTriggerSource | undefined,
          ) =>
            currentRefPrice(
              exchange,
              symbol,
              account.simulated,
              want ?? leg?.source ?? 'mark',
            );
          const [tpRefRaw, slRefRaw] = await Promise.all([
            refFor(tp, args.takeProfitTriggerSource),
            refFor(sl, args.stopLossTriggerSource),
          ]);
          // If unavailable, don't block that leg (fail-open, the existing
          // basis: a broken market data read shouldn't also close the price
          // amend entry), but the other leg is still blocked if it should be
          const tpRef =
            tpRefRaw !== undefined && tpRefRaw > 0 ? tpRefRaw : undefined;
          const slRef =
            slRefRaw !== undefined && slRefRaw > 0 ? slRefRaw : undefined;
          /**
           * Aligned values are stringified at **the tick's decimal places**
           * (gridDecimalString), not 12-digit fixed point: grid values are
           * binary floats, and 12 digits print `94944.559999999998` (#394,
           * measured on OKX demo trading). Harmless to the exchange (the
           * adapter rounds by tick again before sending), but the string goes
           * as is into the amend audit (perp_tpsl_amendments.after) and the
           * position mirror.
           */
          if (tick > 0) {
            if (tpNext !== undefined && tpRef !== undefined) {
              const a = alignTriggerAway(Number(tpNext), tpRef, tick);
              if (a === undefined)
                return amendFail(422, 'tp_trigger_side_invalid');
              tpNext = gridDecimalString(a, tick);
            }
            if (slNext !== undefined && slRef !== undefined) {
              const a = alignTriggerAway(Number(slNext), slRef, tick);
              if (a === undefined)
                return amendFail(422, 'sl_trigger_side_invalid');
              slNext = gridDecimalString(a, tick);
            }
          }
          if (sideCheck) {
            const long = sideCheck === 'long';
            /**
             * The price to judge "triggers as soon as placed": the new price
             * amended to, and **if the price isn't changed, the one already on
             * the leg** — only on a source change.
             *
             * A source change without a price change can't skip a single step
             * of the check: the existing trigger price was let through on the
             * **old** track, and the two tracks differ by basis and stablecoin
             * premium (dozens of points in fast markets). A long SL resting at
             * 2380 on the last track with current at 2385: switch to index
             * price and if the index is 2378 at that moment, the exchange
             * triggers on acceptance — the user only wanted to change the
             * judging basis and got a market close. That's exactly the
             * consequence described at the start of this section; previously
             * only the "source-only" path bypassed it.
             *
             * Here we **judge only, never change**: the user didn't ask to move
             * the price, and silently moving it is harder to trace than
             * rejecting. The alignment section still only handles new prices
             * the user actually gave this time (tpNext/slNext).
             *
             * The platform monitoring leg path has long had this gate
             * (tpsl-amend's legRefPrice takes nextSource); only now are all
             * three carriers aligned.
             */
            const tpCheck =
              tpNext ?? (tpSrc !== undefined ? tp?.triggerPrice : undefined);
            const slCheck =
              slNext ?? (slSrc !== undefined ? sl?.triggerPrice : undefined);
            if (
              tpCheck !== undefined &&
              tpRef !== undefined &&
              Number(tpCheck) > tpRef !== long
            ) {
              return amendFail(422, 'tp_trigger_side_invalid');
            }
            if (
              slCheck !== undefined &&
              slRef !== undefined &&
              Number(slCheck) < slRef !== long
            ) {
              return amendFail(422, 'sl_trigger_side_invalid');
            }
            /**
             * An SL amended beyond the liquidation line is rejected too (the
             * amend side of audit M3): both attach carriers have this gate and
             * amend didn't, which left a way around it. Liquidation price comes
             * from the local snapshot (most conservative across modes, same
             * basis as attach); without it in the snapshot, no block.
             */
            if (slNext !== undefined) {
              const liquidationPrice = await snapshotLiquidationPrice(
                account.id,
                symbol,
                sideCheck,
              );
              if (
                slBeyondLiquidation({
                  triggerPrice: Number(slNext),
                  liquidationPrice,
                  side: sideCheck,
                })
              ) {
                return amendFail(422, 'sl_beyond_liquidation');
              }
            }
          }

          // Matching the existing value after alignment means unchanged
          // (half-tick basis same as plan order amend)
          const unchanged = (
            next: string | undefined,
            cur: string | undefined,
          ) =>
            next !== undefined &&
            (tick > 0
              ? sameStep(Number(next), Number(cur), tick)
              : Number(next) === Number(cur));
          const tpTrigChanged =
            tpNext !== undefined && !unchanged(tpNext, tp?.triggerPrice);
          const slTrigChanged =
            slNext !== undefined && !unchanged(slNext, sl?.triggerPrice);

          /**
           * — Execution mode (market ↔ limit) and post-trigger order price —
           *
           * Both exchanges' native amends accept it (OKX encodes it as `-1` in
           * `newTpOrdPx`, Bitget has separate `tpOrderType`/`slOrderType`), so
           * there's no more falling back to "cancel and re-place".
           *
           * Three rules:
           * - A limit target **must have a price** — if the user gave none and
           *   the leg was market, there's nothing to make one from (a made-up
           *   price would become an exit price they never saw), so reject
           *   honestly;
           * - Same as the current value isn't a change (half-tick basis same as
           *   trigger price);
           * - For a market target the order price is dropped entirely (the
           *   adapter won't send it either).
           */
          type LegTarget = {
            execution?: 'market' | 'limit';
            price?: string;
            changed: boolean;
          };
          const legExec = (
            leg: PositionTpslLeg | undefined,
            wantExec: 'market' | 'limit' | undefined,
            wantPrice: string | undefined,
            which: 'tp' | 'sl',
          ): LegTarget | { error: string } => {
            if (!leg) return { changed: false };
            /**
             * **If the request didn't name this leg, judge nothing** (review
             * #1). The "limit must have a price" gate below speaks to the
             * user's target this time, yet it used to land on the unnamed
             * sibling leg too: a leg read back as limit without a usable order
             * price (`PositionTpslLeg.orderPrice` is optional anyway; Bitget's
             * `slOrderType=limit` + empty `slLimitPrice` is exactly this shape)
             * would make a "change TP only" submission 422 wholesale on
             * `sl_order_price_required` — the error pointing at a leg the user
             * never touched.
             *
             * Not named = unchanged; `legPayload` echoes its current values as
             * is (omitting the order price when it can't be read, same basis as
             * before execution mode was opened up).
             */
            if (wantExec === undefined && wantPrice === undefined) {
              return { changed: false };
            }
            const target = wantExec ?? leg.execution;
            if (target === 'market') {
              /**
               * A market leg receiving an order price: silently dropping it is
               * the hardest to trace (the ack says amended, that price never
               * landed). The schema already blocks "switch to market while
               * carrying a price"; this covers the other case — not changing
               * execution mode and sending a price to a market leg alone,
               * which is a stale value from a draft.
               */
              if (wantPrice !== undefined) {
                return { error: `${which}_execution_not_amendable` };
              }
              return {
                ...(wantExec !== undefined
                  ? { execution: 'market' as const }
                  : {}),
                changed: wantExec !== undefined && leg.execution !== 'market',
              };
            }
            const price =
              wantPrice ??
              (leg.execution === 'limit' ? leg.orderPrice : undefined);
            if (price === undefined || !(Number(price) > 0)) {
              return { error: `${which}_order_price_required` };
            }
            const execChanged =
              wantExec !== undefined && leg.execution !== 'limit';
            /**
             * When switching to limit **always send the price** (the
             * execChanged branch doesn't compare): this leg is currently
             * market, so `leg.orderPrice` is either absent or leftover, and
             * comparing against it would judge the one required field as
             * missing.
             */
            const priceChanged =
              execChanged ||
              (wantPrice !== undefined &&
                !unchanged(wantPrice, leg.orderPrice));
            return {
              ...(wantExec !== undefined
                ? { execution: 'limit' as const }
                : {}),
              ...(execChanged || priceChanged ? { price } : {}),
              changed: execChanged || priceChanged,
            };
          };
          const tpExec = legExec(
            tp,
            args.takeProfitExecution,
            args.takeProfitOrderPrice,
            'tp',
          );
          if ('error' in tpExec) return amendFail(422, tpExec.error);
          const slExec = legExec(
            sl,
            args.stopLossExecution,
            args.stopLossOrderPrice,
            'sl',
          );
          if ('error' in slExec) return amendFail(422, slExec.error);

          if (
            amendLimitBeyondTrigger(sideCheck, tp, tpNext, tpExec) ||
            amendLimitBeyondTrigger(sideCheck, sl, slNext, slExec)
          ) {
            return amendFail(422, 'limit_price_beyond_trigger');
          }

          // tpSrc / slSrc were computed before the direction check (a source
          // change must re-judge crossing against the new source)
          const tpChanged =
            tpTrigChanged || tpExec.changed || tpSrc !== undefined;
          const slChanged =
            slTrigChanged || slExec.changed || slSrc !== undefined;
          if (!tpChanged && !slChanged) return amendFail(422, 'no_changes');

          /**
           * **Send only the legs that really changed**. Previously both legs
           * were sent (the unchanged one echoing the exchange's current value),
           * on the grounds that "whether omitting a leg would clear it on
           * Bitget has no measured sample" — that reasoning was overturned by
           * the adapter's own probe: Bitget `modify-strategy-order` measured on
           * 2026-09-09 that **omitted means unchanged** (see the
           * amendPositionTpsl comment in bitget rest-private), and the docs for
           * OKX `amend-algos` list newTpTriggerPx, newSlTriggerPx and the other
           * fields as all optional, changing only fields sent. Echoing the
           * unchanged leg thus went from "insurance" to "writing back a
           * possibly stale value": with two concurrent amends (an in-platform
           * "amend tp" colliding with "amend sl", or with a stop the user
           * changed in the exchange app), the later one reverts the earlier to
           * the old value, while the ack and audit table both say success. The
           * per-order lock above stops in-platform concurrency; sending only
           * changed legs stops the kind with the exchange app.
           */
          const legPayload = (
            leg: PositionTpslLeg | undefined,
            next: string | undefined,
            target: LegTarget,
            nextSource: 'last' | 'mark' | 'index' | undefined,
          ) => {
            if (!leg) return undefined;
            const execTarget = target.execution ?? leg.execution;
            return {
              triggerPrice: next ?? leg.triggerPrice,
              ...(nextSource !== undefined
                ? { triggerSource: nextSource }
                : {}),
              ...(target.execution !== undefined
                ? { execution: target.execution }
                : {}),
              // For a market target carry no price at all (Bitget's
              // xxLimitPrice docs say it's amendable only for limit; OKX
              // expresses market as -1, and sending a price would only clash)
              ...(execTarget === 'limit'
                ? (target.price ?? leg.orderPrice)
                  ? { price: (target.price ?? leg.orderPrice) as string }
                  : {}
                : {}),
            };
          };

          const tpPayload = tpChanged
            ? legPayload(tp, tpNext, tpExec, tpSrc)
            : undefined;
          const slPayload = slChanged
            ? legPayload(sl, slNext, slExec, slSrc)
            : undefined;
          // Both legs share one row's size; clamped to the live position size
          // when it exceeds it (#566; see amendQuantityFor)
          const qty = await amendQuantityFor({
            legQuantity: tp?.quantity ?? sl?.quantity,
            side: sideCheck,
            symbol,
            livePositions,
          });
          if (!(await renew())) return lockRenewFailed();
          /**
           * Amend audit (#390): this is the **only** place the effective
           * parameters survive. The mirror (patchPositionTpslMirror below) is
           * rebuilt every round, and a leg vanishes from it as soon as it
           * triggers; the main order's `raw.tpsl` is deliberately untouched
           * (reasoning in the perp_tpsl_amendments table comment).
           */
          const auditRows = (outcome: 'accepted' | 'ack_unknown') =>
            positionAmendAuditRows({
              userId,
              exchangeAccountId: account.id,
              exchange,
              simulated: account.simulated,
              symbol,
              positionSide: sideCheck,
              orderId: args.orderId,
              // If the size was clamped, the amended leg has the clamped size —
              // the audit records it faithfully
              changes: [
                ...(tp && tpPayload && tpChanged
                  ? [
                      {
                        before: tp,
                        payload: { ...tpPayload, quantity: qty.quantity },
                      },
                    ]
                  : []),
                ...(sl && slPayload && slChanged
                  ? [
                      {
                        before: sl,
                        payload: { ...slPayload, quantity: qty.quantity },
                      },
                    ]
                  : []),
              ],
              outcome,
            });
          // Last renewal point: price / contract metadata / liquidation price
          // are all above; before sending the amend, confirm the lock is still
          // ours (the amend itself takes 10s; after it no lock is needed to
          // stop concurrency)
          if (!(await renew())) return lockRenewFailed();
          try {
            await withTimeout(
              client.amendPositionTpsl?.({
                ref: { exchange, marketType: 'perp', symbol },
                orderId: args.orderId,
                ...(tpPayload ? { takeProfit: tpPayload } : {}),
                ...(slPayload ? { stopLoss: slPayload } : {}),
                // Echo it if readable (already clamped if it exceeds the
                // position). When unreadable the adapter **omits** qty (Bitget
                // strategy order amend is "omitted means unchanged"; T-B7
                // measured on 2026-09-09 that full mode without qty is still
                // accepted), rather than amending a real resting protection
                // order with a guessed size
                ...(qty.quantity ? { quantity: qty.quantity } : {}),
              }) ??
                // UnsupportedError rather than a bare Error: nothing went out,
                // so it shouldn't be recorded as an "outcome unknown"
                // ack_unknown (amendFailureOutcome skips it)
                Promise.reject(
                  new UnsupportedError(
                    exchange,
                    'amendPositionTpsl',
                    'amendPositionTpsl unavailable',
                  ),
                ),
              AMEND_TIMEOUT_MS,
            );
          } catch (e) {
            // "Don't know if it took" cases like timeout/network get a row too:
            // the price amend may have taken effect, and that's exactly the row
            // reconciliation needs most afterwards. Explicit rejections aren't
            // recorded (nothing changed on the exchange)
            const outcome = amendFailureOutcome(e);
            if (outcome) {
              await recordPerpTpslAmendments(auditRows(outcome));
              // Answer here, not in the outer catch: that one also sees
              // timeouts of the reads before this call (nothing was sent)
              return {
                ...amendFail(502, upstreamMsg(e)),
                ackUnknown: true as const,
              };
            }
            throw e;
          }
          await recordPerpTpslAmendments(auditRows('accepted'));
          console.log(
            `[audit] perp position tpsl amended user=${userId} exchange=${exchange} symbol=${symbol} orderId=${args.orderId} tp=${args.takeProfitTriggerPrice ?? '-'} sl=${args.stopLossTriggerPrice ?? '-'} tpExec=${args.takeProfitExecution ?? '-'} slExec=${args.stopLossExecution ?? '-'} tpSrc=${tpSrc ?? '-'} slSrc=${slSrc ?? '-'}${qty.cappedFrom ? ` qty=${qty.quantity}(capped from ${qty.cappedFrom})` : ''}`,
          );
          await patchPositionTpslMirror(account.id, args.orderId, {
            ...(tpPayload ? { takeProfit: tpPayload } : {}),
            ...(slPayload ? { stopLoss: slPayload } : {}),
          });
          return { ok: true };
        } catch (e) {
          if (e instanceof OrderGoneError) return amendFail(422, 'order_gone');
          if (e instanceof InvalidOrderError) return amendFail(422, e.reason);
          if (e instanceof PermissionError) {
            return amendFail(422, 'trade_permission_missing');
          }
          if (e instanceof AuthError) return amendFail(422, authFailureCode(e));
          return amendFail(502, upstreamMsg(e));
        } finally {
          await client.close().catch(() => {});
        }
      },
    );
  } catch (e) {
    if (e instanceof LockUnavailableError) {
      return amendFail(503, 'lock_unavailable');
    }
    throw e;
  }
  if (!locked.acquired) return amendFail(409, 'amend_in_progress');
  return locked.value;
}

/**
 * Patches the just-amended trigger price **into the position snapshot's
 * mirror in place** (`perp_positions.tpsl`).
 *
 * ## Why this step can't be skipped
 * This table is a mirror rebuilt wholesale every sync round, so "it'll be
 * right next round" would normally do. But it's also the claim path's
 * **second trigger price fingerprint source** (see claim-orders'
 * liveLegsByPosition) — and a protection leg may trigger any time after
 * being amended: a fill in the up-to-60-second window between the amend and
 * the next sync still has the pre-amend price in the mirror, so the
 * fingerprint doesn't match, and the order row, fill attribution and
 * notification all vanish together (the failure shape of Issue #344, just
 * with a narrower window). Patching right after the amend is what actually
 * closes the window.
 *
 * As a bonus the panel shows the new price immediately, without waiting for
 * that sync round.
 *
 * ## Three boundaries
 * 1. **Rows with NULL `tpsl` are left completely untouched**: NULL means
 *    "protection legs weren't read this round" (unknown), and patching it to
 *    `[the amended leg]` would claim "read, and there's only this one" — the
 *    sibling leg would vanish out of nowhere, the panel would show "无止盈"
 *    (No TP), and the user's next step is to place another one. The cost of
 *    the three states is written in the column comment.
 * 2. **Only the leg whose orderId matches is changed**: both legs of one
 *    protection order share an orderId; each leg takes its own new value,
 *    and the one not sent stays untouched.
 * 3. **`syncedAt` isn't touched**: the snapshot as a whole isn't any newer,
 *    and touching it would make the "sync when stale" check think a round
 *    just synced.
 *
 * Failures only warn: the amend has already taken effect on the exchange,
 * and failing to patch the local mirror at worst falls back to "wait for the
 * next round"; it must never report a successful amend as failed.
 *
 * Exported **only for testability**: breaking any of the three boundaries
 * raises no error anywhere — NULL patched into one leg just shows as one
 * fewer TP on the panel; a sibling leg changed along the way just shows as
 * its price changing.
 */
export async function patchPositionTpslMirror(
  exchangeAccountId: string,
  legOrderId: string,
  next: Partial<
    Record<
      PositionTpslLeg['leg'],
      {
        triggerPrice: string;
        triggerSource?: PositionTpslLeg['source'];
        execution?: PositionTpslLeg['execution'];
        price?: string;
      }
    >
  >,
): Promise<void> {
  try {
    // Raise the watermark before patching: the in-flight reconciliation
    // round's reading predates this amend, and its tail may not write tpsl back
    // wholesale from the old reading (see snapshot-watermark; leftover of #369)
    markMirrorPatched('tpsl', exchangeAccountId);
    const rows = await db.query.perpPositions.findMany({
      where: eq(perpPositions.exchangeAccountId, exchangeAccountId),
      columns: { id: true, tpsl: true },
    });
    for (const r of rows) {
      if (!r.tpsl) continue; // NULL = unknown; see item 1 above
      let touched = false;
      const legs = r.tpsl.map((l) => {
        if (l.orderId !== legOrderId) return l;
        const n = next[l.leg];
        if (!n) return l;
        touched = true;
        // For a market target also clear the leftover order price (same basis
        // as the audit row's positionLegAfter, review item 4): left in place,
        // the panel would show "market + an order price" until the next sync
        const execution = n.execution ?? l.execution;
        const { orderPrice: _stale, ...rest } = l;
        const orderPrice =
          execution === 'limit' ? (n.price ?? l.orderPrice) : undefined;
        return {
          ...rest,
          triggerPrice: n.triggerPrice,
          ...(n.triggerSource ? { source: n.triggerSource } : {}),
          execution,
          ...(orderPrice ? { orderPrice } : {}),
        };
      });
      if (!touched) continue;
      await db
        .update(perpPositions)
        .set({ tpsl: legs })
        .where(eq(perpPositions.id, r.id));
    }
  } catch (e) {
    console.warn(
      `[perp-position-tpsl] mirror patch failed account=${exchangeAccountId} leg=${legOrderId}: ${e instanceof Error ? e.message : e}`,
    );
  }
}

const AMEND_TIMEOUT_MS = 10_000;
/**
 * Position amend lock TTL. It alone can't cover the worst case (read legs 8s
 * + fallback position read 8s + price + amend 10s > 25s); it's meant to be
 * used **with renewal**: `renew()` after each slow read inside the lock, so
 * the longest gap between two renewals is TTL/3 + one slow operation (≈ 8s +
 * 10s) < 25s. Changing this means re-checking that inequality too (#522; the
 * comment used to say "leaves room for renewal", while the implementation had
 * no renewal at all).
 */
const AMEND_LOCK_TTL_MS = 25_000;
const READ_TIMEOUT_MS = 8_000;

export type PerpPositionTpslCancelResult =
  | { ok: true; canceledLegs: ('takeProfit' | 'stopLoss')[] }
  | { ok: false; status: 422 | 501 | 502; error: string };

/**
 * Cancels **one** position-level protection order resting on the exchange
 * side right now (OKX oco/conditional, Bitget preset-style tpsl rows).
 *
 * ## Why a separate path instead of reusing plan order cancel
 * The two are different order types on the exchange side: plan orders are
 * `ordType=trigger` / `type=trigger`, protection legs are `oco|conditional` /
 * `type=tpsl`. The cancel endpoint happens to be the same (cancel-algos /
 * cancel-strategy-order), but **the read path differs**, and this path must
 * read first:
 *
 * - Before canceling, confirm the order is still there (if not, it's
 *   order_gone, not a fault);
 * - More importantly, know **which legs this cancel takes with it**. An oco
 *   order carries a TP and an SL, the user clicks one row in the list, and
 *   the ack must honestly say "both were canceled together". Omitting that
 *   isn't a cosmetic issue: the user thinks they only removed the TP, while
 *   the position is now completely naked.
 *
 * Nothing local is stored after canceling: `perp_positions.tpsl` is a mirror
 * rebuilt wholesale every sync round, wrapped up by the next round (the
 * frontend pushes a sync after a successful cancel).
 */
export async function cancelPerpPositionTpsl(
  userId: string,
  args: CancelPerpPositionTpslRequest,
): Promise<PerpPositionTpslCancelResult> {
  const { exchange, symbol } = args;
  if (!isPerpTradeExchange(exchange)) {
    return { ok: false, status: 501, error: 'exchange_not_supported' };
  }
  /**
   * When the exchange doesn't support canceling this kind of order on its own
   * at all, **reject before hitting the exchange** (as measured on OKX;
   * criterion in schemas' canCancelAttachedPositionTpsl). Letting it through,
   * the user would get 51412 "Cancellation request timed out. Try again
   * later." — a lie that makes people retry forever, while this order can't
   * be canceled in a hundred tries.
   */
  if (!canCancelAttachedPositionTpsl(exchange)) {
    return { ok: false, status: 422, error: 'cancel_not_supported' };
  }
  const resolved = await resolveOptionAccount(userId, exchange, args.accountId);
  if ('ok' in resolved) {
    return { ok: false, status: 422, error: resolved.error };
  }
  const client = getAdapter(exchange).createPrivateClient(
    resolved.credentials,
    optionAdapterConfig(exchange),
  );
  try {
    const groups = await withTimeout(
      client.getPositionTpsl?.('perp') ?? Promise.resolve([]),
      READ_TIMEOUT_MS,
    );
    return await cancelAttachedTpslWithClient({
      exchangeAccountId: resolved.row.id,
      client,
      userId,
      exchange,
      symbol,
      orderId: args.orderId,
      legs: groups
        .filter((g) => g.symbol === symbol)
        .flatMap((g) => g.legs)
        .filter((l) => l.orderId === args.orderId),
    });
  } catch (e) {
    // Reading the exchange itself failed (timeout/auth/permission): the cancel
    // hasn't gone out yet; attributed the same as a cancel failure
    return cancelTpslFailFrom(e);
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Cancels **specific legs** of a position-level protection order (protection
 * set editor #957: migration cancels original legs / cancel one).
 *
 * Same cancel method as `cancelPerpPositionTpsl`
 * (`cancelAttachedTpslWithClient`), just with legs named by the caller: OKX
 * amends with `0` and can cancel a single leg; exchanges without a dedicated
 * method (Bitget) cancel the whole order, taking both legs — the caller must
 * first confirm the other leg is also among those to cancel (P1 rejects
 * combinations that split a pair). Named legs absent from those read =
 * `order_gone`.
 */
export async function cancelPositionTpslLegs(
  userId: string,
  args: CancelPerpPositionTpslRequest & {
    legs: readonly ('takeProfit' | 'stopLoss')[];
  },
): Promise<PerpPositionTpslCancelResult> {
  const { exchange, symbol } = args;
  if (!isPerpTradeExchange(exchange)) {
    return { ok: false, status: 501, error: 'exchange_not_supported' };
  }
  if (!canCancelAttachedPositionTpsl(exchange)) {
    return { ok: false, status: 422, error: 'cancel_not_supported' };
  }
  const resolved = await resolveOptionAccount(userId, exchange, args.accountId);
  if ('ok' in resolved) {
    return { ok: false, status: 422, error: resolved.error };
  }
  const client = getAdapter(exchange).createPrivateClient(
    resolved.credentials,
    optionAdapterConfig(exchange),
  );
  try {
    const groups = await withTimeout(
      client.getPositionTpsl?.('perp') ?? Promise.resolve([]),
      READ_TIMEOUT_MS,
    );
    const onOrder = groups
      .filter((g) => g.symbol === symbol)
      .flatMap((g) => g.legs)
      .filter((l) => l.orderId === args.orderId);
    const named = onOrder.filter((l) => args.legs.includes(l.leg));
    if (named.length === 0) {
      return { ok: false, status: 422, error: 'order_gone' };
    }
    return await cancelAttachedTpslWithClient({
      exchangeAccountId: resolved.row.id,
      client,
      userId,
      exchange,
      symbol,
      orderId: args.orderId,
      // Exchanges with a dedicated method send only the named legs; those
      // canceling the whole order pass all legs (the ack honestly says both
      // are gone)
      legs: client.cancelPositionTpsl ? named : onOrder,
    });
  } catch (e) {
    return cancelTpslFailFrom(e);
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Error attribution for the protection order cancel path (one copy shared by
 * read and cancel).
 *
 * `order_gone` isn't a fault: the order has already triggered or been
 * canceled, and the user needs to do nothing right now — it must be kept
 * apart from "upstream unavailable, clicking again might work", and bulk
 * cancel's per-item acks rely on exactly this distinction to decide whether
 * to urge the user to retry. Insufficient permission and invalid Key are kept
 * apart likewise: rebinding a Key with the same permissions does nothing.
 */
function cancelTpslFailFrom(e: unknown): PerpPositionTpslCancelResult {
  if (e instanceof OrderGoneError) {
    return { ok: false, status: 422, error: 'order_gone' };
  }
  if (e instanceof InvalidOrderError) {
    return { ok: false, status: 422, error: e.reason };
  }
  if (e instanceof PermissionError) {
    return { ok: false, status: 422, error: 'trade_permission_missing' };
  }
  if (e instanceof AuthError) {
    return { ok: false, status: 422, error: authFailureCode(e) };
  }
  return { ok: false, status: 502, error: upstreamMsg(e) };
}

/**
 * Cancels one exchange-side position-level protection order, **with the
 * client and the order's current legs given by the caller**.
 *
 * Extracted for bulk cancel to reuse: that path cancels all protection on a
 * position at once, reading `getPositionTpsl` only once (it returns the whole
 * account's protection orders, so re-reading per order is pure waste), with
 * one client running the whole batch.
 *
 * Empty `legs` means `order_gone`: other orders readable but not this one
 * means it has already triggered or been canceled (same basis as plan
 * orders). The check stays here rather than at the caller, so the two paths
 * can't have one blocking and the other letting through.
 */
/**
 * After canceling legs successfully, deletes this order's legs from the
 * mirror (#509). Same boundaries as patchPositionTpslMirror: NULL rows
 * (unknown) untouched; deleting to empty stores `[]` (read before, definitely
 * none now). Without deleting, legs stay in the list after the dialog closes
 * until a force full round, and the user clicks cancel again.
 * Raise the watermark before deleting: the in-flight reconciliation round's
 * reading predates this cancel, and its tail may not write the legs back.
 * Failures only warn: the cancel already took effect on the exchange.
 * Exported only for the real-DB test.
 */
export async function dropPositionTpslMirrorLegs(
  exchangeAccountId: string,
  legOrderId: string,
  /**
   * Delete only these legs; absent = delete all legs of this order. OKX can
   * cancel one leg of an oco (#957), and deleting the other from the mirror
   * too would make the panel print a still-resting protection as "none" until
   * the next sync — the worst direction (unreadable ≠ none).
   */
  onlyLegs?: readonly ('takeProfit' | 'stopLoss')[],
): Promise<void> {
  try {
    markMirrorPatched('tpsl', exchangeAccountId);
    const rows = await db.query.perpPositions.findMany({
      where: eq(perpPositions.exchangeAccountId, exchangeAccountId),
      columns: { id: true, tpsl: true },
    });
    for (const r of rows) {
      if (!r.tpsl) continue;
      const legs = r.tpsl.filter(
        (l) =>
          l.orderId !== legOrderId ||
          (onlyLegs !== undefined && !onlyLegs.includes(l.leg)),
      );
      if (legs.length === r.tpsl.length) continue;
      await db
        .update(perpPositions)
        .set({ tpsl: legs })
        .where(eq(perpPositions.id, r.id));
    }
  } catch (e) {
    console.warn(
      `[perp-position-tpsl] mirror leg drop failed account=${exchangeAccountId} leg=${legOrderId}: ${e instanceof Error ? e.message : e}`,
    );
  }
}

async function cancelAttachedTpslWithClient(args: {
  exchangeAccountId: string;
  client: PrivateTradingClient;
  userId: string;
  exchange: PerpTradeExchange;
  symbol: string;
  orderId: string;
  legs: PositionTpslLeg[];
}): Promise<PerpPositionTpslCancelResult> {
  const { client, userId, exchange, symbol, orderId, legs } = args;
  if (legs.length === 0) {
    return { ok: false, status: 422, error: 'order_gone' };
  }
  const ref = { exchange, marketType: 'perp' as const, symbol };
  try {
    /**
     * Exchanges with a dedicated method take that one (OKX: amend with `0` to
     * delete a leg; see the adapter's `cancelPositionTpsl`); others fall back
     * to the cancel endpoint (Bitget: protection legs and plan orders share
     * cancel-strategy-order, which is correct today).
     *
     * The OKX path isn't stuffed into `cancelConditionalOrder`: that method
     * **is also used by plan orders**, which should be canceled via
     * cancel-algos — the two are different order types on the exchange side,
     * and merging their cancel methods into one would sooner or later break
     * one of them.
     */
    // Name only the legs **really resting** (review item 18): an OKX
    // single-leg conditional order has only one leg, and without legs the
    // adapter defaults to sending 0 for both; sending 0 to the nonexistent one
    // gets 51527 / 51000 → cancel fails, order still there. The caller has the
    // leg list read back from the exchange in hand, so pass it down
    const canceledLegs = [...new Set(legs.map((l) => l.leg))];
    await withTimeout(
      client.cancelPositionTpsl
        ? client.cancelPositionTpsl({ ref, orderId, legs: canceledLegs })
        : client.cancelConditionalOrder(ref, orderId),
      AMEND_TIMEOUT_MS,
    );
    console.log(
      `[audit] perp position tpsl canceled user=${userId} exchange=${exchange} symbol=${symbol} orderId=${orderId} legs=${canceledLegs.join('+')}`,
    );
    await dropPositionTpslMirrorLegs(
      args.exchangeAccountId,
      orderId,
      canceledLegs,
    );
    return { ok: true, canceledLegs };
  } catch (e) {
    return cancelTpslFailFrom(e);
  }
}

/**
 * The **size** echoed when amending a position-level protection order: the
 * size read on the leg, **clamped to the live position size when it exceeds
 * it** (#566).
 *
 * ## Why clamp
 * Bitget's attached TP/SL is a **partial-position** tpsl strategy order whose
 * size is frozen at opening; after the user manually closes part, the
 * exchange **doesn't** shrink it along (measured on demo trading 2026-09-27:
 * open 3, manually close 2, the leg still reads back qty=3). Yet on amend the
 * exchange validates "this leg's size ≤ current position", and when over it
 * always returns `40725 service return an error` — a catch-all code with no
 * official mapped copy — **with or without qty, or qty echoed as is, same
 * result**; only qty = position size is accepted. So after a manual partial
 * close, this stop could no longer be amended on the panel.
 *
 * Validation compares **each leg** against the position size, not the legs'
 * total (measured the same day: two partial stops of 2 each, position closed
 * down to 1; clamping the first to 1 gives a total of 1+2=3 > 1, still
 * accepted), so only this leg itself is considered.
 *
 * Clamping loses no protection: legs are reduce-only, and the part exceeding
 * the position couldn't close anything anyway. The cost only shows when
 * "adding to the position later" — the clamped leg no longer covers the newly
 * added part. That's the leg's real state on the exchange after the amend,
 * recorded faithfully by the audit (see the call site); without clamping this
 * amend couldn't happen at all.
 *
 * ## Cases that still echo the leg's size (= pre-fix behavior)
 * - The leg has no size (whole-position type; the exchange follows the
 *   position);
 * - Which side's position this leg protects can't be determined;
 * - The live position can't be read (**no fallback to the local snapshot**:
 *   if the snapshot is smaller than the real position — added to in the
 *   meantime — clamping would silently shrink protection, the worst
 *   direction; if unreadable, better keep the as-is value that gets
 *   rejected);
 * - More than one row for the same contract and side (one cross, one
 *   isolated), so which row this leg belongs to can't be told;
 * - Position size is 0 (the leg is about to vanish with the position;
 *   sending qty=0 on Bitget gives 40020).
 *
 * OKX amends don't send a size (`amend-algos` has no such field), so clamping
 * has no effect there.
 */
export async function amendQuantityFor(args: {
  legQuantity: string | undefined;
  side: 'long' | 'short' | undefined;
  symbol: string;
  livePositions: () => Promise<
    { ref: { symbol: string }; side: 'long' | 'short'; quantity: string }[]
  >;
}): Promise<{ quantity: string | undefined; cappedFrom?: string }> {
  const { legQuantity, side, symbol } = args;
  if (legQuantity === undefined || side === undefined) {
    return { quantity: legQuantity };
  }
  let rows: { quantity: string }[];
  try {
    rows = (await args.livePositions()).filter(
      (p) =>
        p.ref.symbol === symbol && p.side === side && Number(p.quantity) > 0,
    );
  } catch {
    return { quantity: legQuantity };
  }
  const held = rows.length === 1 ? rows[0]?.quantity : undefined;
  if (held === undefined) return { quantity: legQuantity };
  // Relative tolerance of 1e-9 (same as sameDecimal): different string formats
  // on the two sides ("3" / "3.0") don't count as exceeding
  return Number(legQuantity) > Number(held) * (1 + 1e-9)
    ? { quantity: held, cappedFrom: legQuantity }
    : { quantity: legQuantity };
}

/**
 * Which side's position this protection order protects.
 *
 * In net mode the exchange gives no side (`positionSide` absent); then claim
 * **the contract's only position** in the snapshot; if the snapshot has both
 * sides (hedge mode) and the exchange didn't say, return undefined — claiming
 * the wrong side would apply a long's rules to a short position, worse than
 * not validating.
 *
 * ## Why read live once (audit T2, 2026-09-02)
 * Reading only the local `perp_positions`, a snapshot not yet synced is empty
 * → sides.size = 0 → undefined → **the whole direction check is silently
 * skipped**. This path is taken most in OKX net mode (it never gives
 * positionSide anyway); in measurement a long SL amended above the current
 * price wasn't stopped locally, the exchange returned 51280, and the
 * frontend got a 502 "上游不可用" (Upstream unavailable), which still looked
 * retryable. Bitget never gets here because holdSide carries the direction,
 * so this hole only shows on OKX.
 *
 * So when the local snapshot can't answer, **ask the exchange live once
 * more**. A read failure still returns undefined (skip the check, don't block
 * the user) — the same tier as "read but direction unclear"; neither should
 * turn a price amend into a rejection.
 */
async function positionSideFor(
  exchangeAccountId: string,
  symbol: string,
  groups: PositionTpsl[],
  args: AmendPerpPositionTpslRequest,
  livePositions?: () => Promise<{ symbol: string; side: 'long' | 'short' }[]>,
): Promise<'long' | 'short' | undefined> {
  const declared = groups.find(
    (g) =>
      g.symbol === symbol && g.legs.some((l) => l.orderId === args.orderId),
  )?.positionSide;
  if (declared) return declared;
  const rows = await db.query.perpPositions.findMany({
    where: and(
      eq(perpPositions.exchangeAccountId, exchangeAccountId),
      eq(perpPositions.symbol, symbol),
    ),
  });
  const sides = new Set(rows.map((r) => r.side));
  if (sides.size === 1) return rows[0]?.side;
  if (sides.size > 1 || !livePositions) return undefined;
  try {
    const live = (await livePositions()).filter((p) => p.symbol === symbol);
    const liveSides = new Set(live.map((p) => p.side));
    return liveSides.size === 1 ? live[0]?.side : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the SL trigger price lies beyond the liquidation line (audit M3) —
 * beyond it, it's a stop that never gets its turn.
 *
 * A long's liquidation is below, so the SL must be **above** it; shorts the
 * reverse. Exactly equal counts as out of bounds too: at the same price the
 * exchange's liquidation engine acts first.
 * When the liquidation price is unavailable (not given by the exchange)
 * returns false — doesn't block, consistent with the other "pass when
 * unreadable" bases (same as currentRefPrice / firstCrossedLeg).
 */
// slBeyondLiquidation has moved into @hoko/schemas' perp-leg-math (one copy
// shared by five sites)

/**
 * The first leg in platform-side conditional orders whose "trigger price was
 * already crossed by the current price" (audit H2).
 *
 * Returns kind for logging/troubleshooting; returns undefined when nothing is
 * crossed or the current price is unavailable — **an unavailable current
 * price doesn't block**: the same basis as currentRefPrice; a broken market
 * data read shouldn't also close the attach entry (the native side is covered
 * by the plan order's trigger_ref_price_unavailable; the two failure
 * directions differ by design: there the current price is needed for
 * directional rounding, and without it the order can't be placed).
 *
 * A trailing leg's trigger is the activation price, and crossing it only
 * starts trailing, so it's excluded; its **hard stop line** is included
 * (opposite to activation: a long's line is below, crossed when current ≤
 * line); see legCrossLevel.
 */
export async function firstCrossedLeg(
  exchange: PerpTradeExchange,
  symbol: string,
  simulated: boolean,
  specs: readonly ConditionalSpec[],
): Promise<string | undefined> {
  /**
   * The ticker is fetched **only once** per batch of legs (#555). The three
   * sources (last / mark / index) read different fields of the same ticker,
   * and the cache key excludes source; but `cached()` doesn't cache on
   * failure, so previously per-leg `currentRefPrice` waited 8s per leg when
   * the market data endpoint hung — a staged template with 3 TP tiers + 1 SL
   * tier is 32s, past the 20s minimum left after renewal, and active legs
   * still got stored (the #522 shape). Fetching once, failing only once, caps
   * this slow call at one PUBLIC_REST_TIMEOUT_MS.
   * Lazy: when no leg has a comparable line (all trailing legs without a hard
   * stop line), this call isn't made.
   */
  let ticker: Promise<Ticker | undefined> | undefined;
  for (const spec of specs) {
    if (!('trigger' in spec) || !spec.trigger) continue;
    const cross = legCrossLevel(spec);
    if (!cross) continue;
    const { level, direction } = cross;
    ticker ??= currentTicker(exchange, symbol, simulated);
    /**
     * The platform-side `ConditionalTriggerSource` is much wider than the plan
     * order set (premium / underlying / spot / perp / four book sources);
     * here it's **narrowed** to the three perp sources
     * (perpLegTriggerSource): other values have no matching reference price
     * on this path. index isn't narrowed away — both engine and the exchange
     * really judge by index price, so the reference here must be index too,
     * or the "triggers as soon as placed" check and the real trigger check
     * aren't the same line.
     */
    const ref = refFromTicker(
      await ticker,
      perpLegTriggerSource(spec.trigger.source),
    );
    if (ref === undefined) continue;
    const crossed = direction === 'risesTo' ? ref >= level : ref <= level;
    if (crossed) return `${spec.kind}@${direction}${level}`;
  }
  return undefined;
}

/**
 * Liquidation price from the local position snapshot (the **most
 * conservative** across margin modes: with cross/isolated coexisting, the one
 * liquidated first determines the SL's usable range; same basis as attach).
 * Returns undefined when the snapshot lacks it = no block. Shared by the four
 * amend/attach paths.
 */
export async function snapshotLiquidationPrice(
  exchangeAccountId: string,
  symbol: string,
  side: 'long' | 'short',
): Promise<number | undefined> {
  const snaps = await db.query.perpPositions.findMany({
    where: and(
      eq(perpPositions.exchangeAccountId, exchangeAccountId),
      eq(perpPositions.symbol, symbol),
      eq(perpPositions.side, side),
    ),
  });
  const liqs = snaps
    .map((m) => Number((m.data as Position).liquidationPrice))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!liqs.length) return undefined;
  return side === 'long' ? Math.max(...liqs) : Math.min(...liqs);
}

/**
 * Current price (same basis as the protection leg's trigger source); if
 * unavailable the direction check is skipped without blocking the user.
 *
 * Prices always come from `refPriceOf`, with no separate fallback here: the
 * homemade ternary lumped `index` into the mark branch, while `refPriceOf`
 * **deliberately doesn't fall back** for index price (index and last often
 * differ by dozens of points, and substituting another price would invert
 * "which side of the current price the trigger is on").
 */
export async function currentRefPrice(
  exchange: PerpTradeExchange,
  symbol: string,
  simulated: boolean,
  source: PerpPlanTriggerSource,
): Promise<number | undefined> {
  return refFromTicker(
    await currentTicker(exchange, symbol, simulated),
    source,
  );
}

/**
 * Perp ticker (1.5s process cache, key excludes source); returns undefined
 * when unavailable, same basis as above
 */
async function currentTicker(
  exchange: PerpTradeExchange,
  symbol: string,
  simulated: boolean,
): Promise<Ticker | undefined> {
  try {
    return await cached(
      `perp:mark:${exchange}${marketEnvTag(exchange, simulated)}:${symbol}`,
      1_500,
      () =>
        getPublicClient(exchange, { simulated }).getTicker({
          exchange,
          marketType: 'perp',
          symbol,
        }),
    );
  } catch {
    return undefined;
  }
}

function refFromTicker(
  ticker: Ticker | undefined,
  source: PerpPlanTriggerSource,
): number | undefined {
  if (!ticker) return undefined;
  const n = refPriceOf(ticker, source);
  return n > 0 ? n : undefined;
}

// ---------- Cancel: all protection on this side of a position ----------

/**
 * Max legs per bulk cancel.
 *
 * The cap isn't an optimization but **a precondition of the lock** (same as
 * perp-order's CONFLICT_CANCEL_MAX): the whole batch runs inside the
 * `lock:close:{accountId}:{symbol}` critical section, each cancel with its
 * own upstream timeout; unbounded, the critical section's duration grows
 * linearly with leg count — meanwhile a user clicking "平仓" (Close) gets 409
 * `close_in_progress`.
 *
 * 40 is based on the real worst shape: a market open eating 10 levels of the
 * book = 10 batches, staged template (3 TP tiers + 1 SL tier) = 40 legs,
 * cleared in exactly one go.
 */
const CANCEL_ALL_MAX_LEGS = 40;

/**
 * Critical section time budget. The leg cap only limits the count, not **how
 * slow each one is**: with upstream jitter, 40 legs at 8 seconds each is a
 * five-minute close lock. Past the budget, stop and honestly report
 * truncated; the user clicks again to continue clearing (same truncation
 * basis as CONFLICT_CANCEL_MAX: truncation isn't a silent downgrade).
 */
const CANCEL_ALL_BUDGET_MS = 60_000;

/**
 * Close-lock TTL of cancel-all: one lock must cover the whole loop (same TTL
 * as option bulk attach; it served the per-lot attach too until #1489)
 */
const TPSL_LOCK_TTL_MS = 30_000;

export type PerpPositionTpslCancelAllOutcome =
  | { ok: true; items: PerpPositionTpslCancelItem[]; truncated?: boolean }
  | { ok: false; status: 409 | 422 | 501 | 503; error: string };

/**
 * Cancels **all protection legs on this side** of a position (all three
 * carriers together).
 *
 * ## Why it must be one server request rather than a frontend loop
 * Attach places per entry batch (see the top of this file): a 0.01 BTC market
 * long eating 10 levels of the book is 10 batches, and a single-tier TP + SL
 * strategy places 20 reduceOnly plan orders at once; a staged template (3 TP
 * tiers + 1 SL tier) is 40. A frontend calling `/perps/plan-orders/cancel`
 * one by one hits the 20-per-60s rate limit at the 21st (measured on OKX demo
 * trading 2026-09-12: 429 on items 21–23, finished only after waiting 30
 * seconds) — and during those 30 seconds this position's protection is
 * **half canceled**: TPs canceled while SLs still rest, or the reverse. One
 * request = one rate-limit count, with the whole batch run under the same
 * lock.
 *
 * ## Scope narrowed to (account, contract, side)
 * The server enumerates on its own and **doesn't accept an id list from the
 * frontend**. It enumerates from exactly the three read sources of the
 * position row's "placed protection" list (planTpslByPosition /
 * platformTpslByPosition / getPositionTpsl), so "what's canceled" matches
 * "what the user sees" item by item. Never widen to "cancel all in-flight
 * orders on the account" — that kind of cleanup has mistakenly canceled
 * orders the user placed themselves in the exchange app.
 *
 * ## Per-item acks; failures don't interrupt
 * If one happens to be triggered by the market midway, it returns
 * `order_gone`: not a fault and no longer cancelable, and the rest are still
 * canceled. Summarized as one "partial failure", the user couldn't tell "one
 * already triggered" from "one wasn't canceled due to upstream jitter, and
 * the position now has a lone TP".
 *
 * ## Exchange legs that can't be canceled individually are out of scope
 * Whether exchange-side position-level protection legs can be canceled is
 * judged by the capability flag `canCancelAttachedPositionTpsl`
 * (schemas/perp.ts; OKX measured **cancelable** on 2026-09-09, via
 * amend-algos passing 0 to delete legs; see the adapter's
 * cancelPositionTpsl). For exchanges declared non-cancelable,
 * `getPositionTpsl` isn't even read — reading would only return
 * `cancel_not_supported` per item, a wasted upstream call. The UI side
 * explains via the list rows themselves (which already hold those legs), not
 * via this ack.
 */
export async function cancelAllPerpPositionTpsl(
  userId: string,
  args: CancelAllPerpPositionTpslRequest,
): Promise<PerpPositionTpslCancelAllOutcome> {
  if (!isPerpTradeExchange(args.exchange)) {
    return { ok: false, status: 501, error: 'exchange_not_supported' };
  }
  const perpExchange: PerpTradeExchange = args.exchange;
  const resolved = await resolveOptionAccount(
    userId,
    perpExchange,
    args.accountId,
  );
  if ('ok' in resolved) {
    return { ok: false, status: 422, error: resolved.error };
  }
  const account = resolved.row;

  /**
   * Side. **Doesn't require the position to still exist**: protection legs
   * outlive positions (lone reduceOnly orders keep resting after an
   * other-client close or a liquidation), and that's exactly when one-click
   * clearing is needed most. When absent, claim the only side in the
   * contract's snapshot; if that can't be determined, honestly require
   * designation — guessing the side for the caller would cancel a long's
   * protection as a short's (same basis as attach and close).
   */
  const side = await resolveCancelSide(account.id, args);
  if (!side) {
    return { ok: false, status: 422, error: 'position_side_required' };
  }

  const lockKey = closeLockKey(account.id, args.symbol);
  try {
    const outcome = await withRequiredLock(
      lockKey,
      TPSL_LOCK_TTL_MS,
      async (token) => {
        // The renewer is created as soon as the lock is taken (#522, same as
        // attach): the enumeration below includes an 8s exchange read, and if
        // built after the read the first renew() would undercount that stretch
        // and not renew
        const renew = lockRenewer([[lockKey, token]], TPSL_LOCK_TTL_MS);
        const client = getAdapter(perpExchange).createPrivateClient(
          resolved.credentials,
          optionAdapterConfig(perpExchange),
        );
        try {
          /**
           * Enumerate the three carriers. **Enumerate inside the lock**:
           * reading outside would leave a window with a concurrent attach where
           * "legs just placed by the attach weren't enumerated, yet the user
           * gets an ack saying '已全部撤销' (All canceled)".
           */
          const planLegs =
            (await planTpslByPosition(userId, [account.id])).get(
              `${account.id}:${args.symbol}:${side}`,
            ) ?? [];
          // Only **on-duty** platform legs (#440): legs on other unfilled
          // orders protect those orders' future fills, and canceling them
          // would leave those orders naked once filled
          const platformLegs =
            (await platformTpslByPosition(userId, [account.id])).get(
              platformTpslKey(account.id, args.symbol, side, args.marginMode),
            ) ?? [];
          /**
           * The exchange-side attached protection orders: **one entry per
           * order** (one oco carries two legs, canceled as a whole). For
           * exchanges that can't cancel, skip the whole read; reasoning in the
           * function header comment.
           */
          const attachedOrders: { orderId: string; legs: PositionTpslLeg[] }[] =
            [];
          /**
           * A failed read here **doesn't fail the whole request**: the other
           * two carriers' legs (precisely the most numerous ones) are still
           * canceled, just recorded as `truncated` overall — the UI then says
           * "some protection isn't canceled yet, please click again". Failing
           * the whole request with 502 on an unreadable section would leave a
           * position with 20 plan orders uncancelable over one unrelated
           * getPositionTpsl blip; conversely, returning an all-green ack on a
           * read failure would make the user think the position is cleared.
           */
          let attachedReadFailed = false;
          if (canCancelAttachedPositionTpsl(perpExchange)) {
            const groups = await withTimeout(
              client.getPositionTpsl?.('perp') ?? Promise.resolve([]),
              READ_TIMEOUT_MS,
            ).catch((e: unknown) => {
              console.warn(
                `[perp-position-tpsl] cancel-all attached read failed account=${account.id} symbol=${args.symbol}: ${e instanceof Error ? e.message : e}`,
              );
              attachedReadFailed = true;
              return [];
            });
            const byOrder = new Map<string, PositionTpslLeg[]>();
            for (const g of groups) {
              if (g.symbol !== args.symbol) continue;
              // Net-mode exchanges don't return the side (positionSide absent):
              // then this order protects the contract's only position, so take
              // it — missing it means "cancel all" didn't cancel everything
              if (g.positionSide !== undefined && g.positionSide !== side) {
                continue;
              }
              for (const leg of g.legs) {
                const cur = byOrder.get(leg.orderId);
                if (cur) cur.push(leg);
                else byOrder.set(leg.orderId, [leg]);
              }
            }
            for (const [orderId, legs] of byOrder) {
              attachedOrders.push({ orderId, legs });
            }
          }

          type Task =
            | { carrier: 'exchange'; id: string; legs: PositionTpslLeg[] }
            | { carrier: 'plan'; id: string }
            | { carrier: 'platform'; id: string };
          const tasks: Task[] = [
            ...attachedOrders.map((o) => ({
              carrier: 'exchange' as const,
              id: o.orderId,
              legs: o.legs,
            })),
            ...planLegs.map((l) => ({
              carrier: 'plan' as const,
              id: l.planOrderId,
            })),
            ...platformLegs.map((l) => ({
              carrier: 'platform' as const,
              id: l.conditionalId,
            })),
          ];
          const truncated = tasks.length > CANCEL_ALL_MAX_LEGS;
          const batch = tasks.slice(0, CANCEL_ALL_MAX_LEGS);

          // Renew by **elapsed time**, not by item count (same reasoning as the
          // attach loop: a single cancel can take as long as the upstream
          // timeout, and "renew every N items" passes the TTL after a few slow
          // ones)
          const startedAt = Date.now();
          const items: PerpPositionTpslCancelItem[] = [];
          let budgetExceeded = false;
          for (const [i, task] of batch.entries()) {
            if (!(await renew())) {
              items.push(
                ...batch.slice(i).map((rest) => ({
                  carrier: rest.carrier,
                  id: rest.id,
                  ok: false,
                  error: renew.failure,
                })),
              );
              break;
            }
            if (Date.now() - startedAt > CANCEL_ALL_BUDGET_MS) {
              // Budget used up: the rest are **not reported as failures**
              // (none was even tried); truncated overall, leaving the UI to say
              // "N left, please click again"
              budgetExceeded = true;
              break;
            }
            items.push(
              await cancelOneProtectionLeg({
                task,
                client,
                userId,
                exchangeAccountId: account.id,
                exchange: perpExchange,
                symbol: args.symbol,
              }),
            );
          }
          // The breakeven backstops of the groups just emptied (#1488): not
          // in the list the user sees (and cancels from), but "cancel all
          // protection" must not leave a stop behind — armed ones included
          // (`all`; an edit that only removes a TP keeps an armed one)
          await cancelOrphanedBackstops(
            {
              userId,
              accountId: account.id,
              symbol: args.symbol,
              side,
              ...(args.marginMode ? { marginMode: args.marginMode } : {}),
            },
            { all: true },
          );
          return {
            items,
            truncated:
              truncated ||
              budgetExceeded ||
              attachedReadFailed ||
              items.length < batch.length,
          };
        } finally {
          await client.close?.().catch(() => {});
        }
      },
    );
    if (!outcome.acquired) {
      return { ok: false, status: 409, error: 'close_in_progress' };
    }
    const { items, truncated } = outcome.value;
    console.log(
      `[audit] perp position tpsl cancel-all user=${userId} exchange=${perpExchange} symbol=${args.symbol} side=${side} legs=${items.length} ok=${items.filter((i) => i.ok).length} truncated=${truncated}`,
    );
    return {
      ok: true,
      items,
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (e) {
    if (e instanceof LockUnavailableError) {
      return { ok: false, status: 503, error: 'lock_unavailable' };
    }
    throw e;
  }
}

/**
 * Cancels one leg, routed by carrier. The three paths fail in completely
 * different ways, but the ack shape is unified: callers only care "was this
 * one canceled, and if not, why".
 */
async function cancelOneProtectionLeg(args: {
  task:
    | { carrier: 'exchange'; id: string; legs: PositionTpslLeg[] }
    | { carrier: 'plan'; id: string }
    | { carrier: 'platform'; id: string };
  client: PrivateTradingClient;
  userId: string;
  exchangeAccountId: string;
  exchange: PerpTradeExchange;
  symbol: string;
}): Promise<PerpPositionTpslCancelItem> {
  const { task, client, userId, exchangeAccountId, exchange, symbol } = args;
  if (task.carrier === 'exchange') {
    const r = await cancelAttachedTpslWithClient({
      exchangeAccountId,
      client,
      userId,
      exchange,
      symbol,
      orderId: task.id,
      legs: task.legs,
    });
    return r.ok
      ? {
          carrier: 'exchange',
          id: task.id,
          ok: true,
          canceledLegs: r.canceledLegs,
        }
      : { carrier: 'exchange', id: task.id, ok: false, error: r.error };
  }
  if (task.carrier === 'plan') {
    const r = await cancelPlanOrderWithClient({
      client,
      userId,
      exchangeAccountId,
      exchange,
      symbol,
      planOrderId: task.id,
    });
    return r.ok
      ? { carrier: 'plan', id: task.id, ok: true }
      : { carrier: 'plan', id: task.id, ok: false, error: r.error };
  }
  const r = await cancelConditionalOrder(userId, task.id);
  return r.ok
    ? { carrier: 'platform', id: task.id, ok: true }
    : { carrier: 'platform', id: task.id, ok: false, error: r.error };
}

/**
 * Which side's protection bulk cancel should cancel.
 *
 * If designated, follow it (the frontend's position row naturally knows its
 * side). If not, read the local snapshot: the only side is the answer; hedge
 * mode returns undefined so the caller rejects — guessing wrong would cancel a
 * long position's protection as a short's, while the button the user clicked
 * says "cancel this position's protection".
 *
 * An **empty** snapshot isn't an error either: the position has already been
 * closed (other-client close, liquidation) while protection legs still rest,
 * exactly when this button should work best; then the side can't be inferred,
 * and explicit designation is still required.
 */
async function resolveCancelSide(
  exchangeAccountId: string,
  args: CancelAllPerpPositionTpslRequest,
): Promise<'long' | 'short' | undefined> {
  if (args.positionSide) return args.positionSide;
  const rows = await db.query.perpPositions.findMany({
    where: and(
      eq(perpPositions.exchangeAccountId, exchangeAccountId),
      eq(perpPositions.symbol, args.symbol),
    ),
    columns: { side: true },
  });
  const sides = new Set(rows.map((r) => r.side));
  return sides.size === 1 ? rows[0]?.side : undefined;
}
