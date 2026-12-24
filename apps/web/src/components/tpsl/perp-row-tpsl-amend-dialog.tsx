import type {
  ExchangeId,
  PerpPanelPosition,
  PositionTpslLeg,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { useState } from 'react';
import { DisabledHint } from '@/components/hint';
import {
  MODAL_FOOT,
  MODAL_HEAD,
  MODAL_SCROLL,
  ModalSheet,
} from '@/components/modal-sheet';
import { PositionTpslSummary } from '@/components/tpsl/perp-position-tpsl-dialog';
import {
  PositionTpslRuleCard,
  type RuleCarrier,
  type RuleLocks,
} from '@/components/tpsl/position-tpsl-rule-card';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { useActivityTriggerOrders } from '@/lib/activity';
import {
  breakevenFloorHint,
  breakevenFloorOf,
  userPriceUnderFloor,
} from '@/lib/breakeven-floor-hint';
import { parsePerpSymbol } from '@/lib/perp-format';
import {
  draftOf,
  exchangeLegPatch,
  hardStopPatch,
  type LegGrid,
  legChanged,
  nativeLimitMissing,
  type PerpLegAmendTarget,
  planLegPatch,
  platformLegPatch,
  positionCtxOf,
} from '@/lib/perp-leg-drafts';
import {
  amendGroupOutcomeLine,
  isAmendOutcomeUnknown,
  PerpRequestError,
  protectionRejectText,
  useAmendPerpPlanOrderGroup,
  useAmendPerpPositionTpsl,
  usePerpPriceGrid,
  useSetPerpProtection,
} from '@/lib/perp-orders';
import {
  nativeRowLeg,
  rowAmendViaProtectionSet,
  rowProtectionRequest,
} from '@/lib/perp-protection-set';
import {
  callbackValid,
  execAmendable as execIsAmendable,
  hardStopCrossed,
  limitAbsBound,
  limitBound,
  limitOffsetValid,
  type PositionCtx,
  type PositionRuleDraft,
  patchRuleDraft,
  type RuleSource,
  triggerSideError,
} from '@/lib/position-tpsl-rules';
import { fmtPrice } from '@/lib/price-format';
import { useAmendConditional } from '@/lib/tpsl-orders';
import { LIMIT_EXEC_TTL_NOTE } from '@/lib/tpsl-templates';
import { BreakevenFloorNote } from './breakeven-floor-note';

export type { PerpLegAmendTarget } from '@/lib/perp-leg-drafts';

/**
 * Switchable trigger price sources: last / mark / index price on all three
 * carriers.
 *
 * Not split by exchange — both exchanges' native amends accept all three
 * (Bitget's docs listing only market/mark are incomplete; see the adapter's
 * bitgetTriggerBy); and no longer split by carrier: platform-monitored legs
 * used to offer only two, because the engine's perp evaluation branch had no
 * index-price branch. Once index-tickers was subscribed and monitor gained
 * index (perpIndexPrice), that reason no longer holds. **Don't lock this cell
 * again based on the old conclusion** (changing source was once blocked as
 * "a different leg", later overturned).
 */
const SOURCES: RuleSource[] = ['last', 'mark', 'index'];

/**
 * Everything one leg's card and the confirm button need, derived from the
 * frozen seed target and the current draft. Pure, so the group dialog runs
 * it per leg (hooks can't run in a loop).
 */
function legState(
  seedTarget: PerpLegAmendTarget,
  rule: PositionRuleDraft,
  env: {
    ctx: PositionCtx;
    seedCtx: PositionCtx;
    mark: number;
    /** Prints the breakeven floor (#1511) on the contract's tick */
    tick: string | undefined;
    grid: Omit<LegGrid, 'ctx' | 'seedCtx'> & {
      priceDp: number;
      qtyDp: number;
    };
  },
) {
  const { ctx, seedCtx, mark } = env;
  const seedItem =
    seedTarget.carrier === 'platform' ? seedTarget.item : undefined;
  /**
   * The upper-bound reference price for an absolute concession is **the
   * leg's activation price** (fixed legs: the card takes the trigger price in
   * the draft). Taken from the seed, same as the other baselines.
   */
  const activationPrice = seedItem?.trailing?.activationPrice;
  /**
   * The hard stop (#225) can be amended only on **standalone tracking legs**
   * (no groupId): the server returns field_not_amendable for in-group legs —
   * template edit propagation replaces the spec wholesale, so a line the user
   * added would silently vanish on the next template edit.
   */
  const hardStopAmendable =
    seedItem?.trailing !== undefined && seedItem.groupId === undefined;
  /**
   * Platform legs' execution mode is amendable only when it **is readable**:
   * legacy rows (from before the field shipped) can't be read, and the
   * `market` in the draft is a placeholder, not a fact — letting the user
   * edit a placeholder would be deciding for them. The two native carriers
   * take it since #175 (OKX `-1` order price / Bitget order-type fields).
   */
  const execAmendable =
    seedTarget.carrier === 'platform' && execIsAmendable(seedItem?.execution);
  /**
   * Locks follow each carrier's native amend rules. **Size is coin-only and
   * never on the percent track here** (`allowQtyPct` is not passed): the
   * amend patches read coin amounts, and `planLegPatch` throws on a
   * percent-track size — "50" sent as 50 coins would be a real order dozens
   * of times the position (2026-11-13 review).
   */
  const locks: RuleLocks =
    seedTarget.carrier === 'exchange'
      ? { kind: true, qty: true, remove: true }
      : seedTarget.carrier === 'plan'
        ? { kind: true, remove: true }
        : rule.kind === 'trailing'
          ? {
              kind: true,
              qty: true,
              trigger: true,
              remove: true,
              ...(execAmendable ? {} : { exec: true, limit: true }),
            }
          : {
              kind: true,
              qty: true,
              remove: true,
              ...(execAmendable ? {} : { exec: true, limit: true }),
            };
  /**
   * `ctx` goes into the grid only when the hard stop is amendable: absent,
   * both the change check and the patch treat it as "not changing it", so a
   * seeded value on an in-group leg isn't mistaken for a change.
   */
  const grid: LegGrid = {
    ...env.grid,
    ...(hardStopAmendable ? { ctx, seedCtx } : {}),
  };
  /** A change only if it differs from the original after tick snapping */
  const changed = legChanged(seedTarget, rule, grid);
  /**
   * The "fires immediately once placed" direction check applies only to
   * exchange legs and platform legs (they carry their side). Plan orders'
   * TP/SL is a label derived from the average entry price; their real
   * constraint ("mustn't cross the current price") is judged by the server
   * from the ledger's intent (trigger_price_crossed) — the frontend doesn't
   * have it and shouldn't guess.
   */
  const refPrice =
    seedTarget.carrier === 'plan' ? undefined : mark > 0 ? mark : undefined;
  const sideErr =
    rule.kind === 'fixed' ? triggerSideError(ctx, rule, refPrice) : undefined;
  /**
   * The order-price gate. Released when switched back to market: that cell
   * is hidden but the old value is still in the draft ("red text pointing
   * at an invisible field, confirm button stuck gray", #174). Platform legs
   * hold a concession, so their bound is by track (percentage < 100,
   * absolute < reference price, same as the server); the native carriers'
   * cell is an absolute order price
   */
  const limitBad =
    locks.limit || rule.exec !== 'limit'
      ? false
      : execAmendable
        ? !limitOffsetValid(
            rule,
            limitAbsBound(rule, ctx.long, activationPrice),
          )
        : (limitBound(ctx, rule)?.bad ?? false);
  /**
   * The native carriers switched to limit without an order price: neither
   * exchange accepts it. Platform legs are excluded — empty = no concession,
   * a valid choice. Same function as patch construction (a half-tick price
   * would make two copies diverge)
   */
  const limitMissing =
    !locks.limit && !execAmendable && nativeLimitMissing(rule, grid);
  const cbBad = rule.kind === 'trailing' && !callbackValid(rule);
  /**
   * Hard stop moved past the current price (#225): judged only when this
   * submit actually sets / changes it, and only on mark-price legs (the only
   * price available here)
   */
  const hardStopEdit =
    hardStopAmendable && seedItem
      ? hardStopPatch(seedItem, rule, {
          snapPx: env.grid.snapPx,
          priceDp: env.grid.priceDp,
          ctx,
          seedCtx,
        })
      : undefined;
  const hardStopBad =
    typeof hardStopEdit?.hardStopPrice === 'string' &&
    rule.src === 'mark' &&
    hardStopCrossed(ctx, rule, refPrice);
  /** A platform leg without a revision can't send the optimistic lock */
  const noRevision =
    seedTarget.carrier === 'platform' && seedItem?.revision === undefined;
  /**
   * The per-leg note under the card (what an amend on this carrier does /
   * can't do)
   */
  const noteText =
    seedTarget.carrier === 'exchange'
      ? null
      : seedTarget.carrier === 'plan'
        ? t('tpsl-amends-same-plan-order-order-id')
        : rule.kind === 'trailing'
          ? hardStopAmendable
            ? seedItem?.trailingExtreme
              ? t('tpsl-activated-activation-price-fixed-can-still')
              : t('tpsl-trailing-legs-can-change-pullback-hard')
            : seedItem?.trailingExtreme
              ? t('tpsl-activated-activation-price-locked-only-callback')
              : t('tpsl-trailing-legs-can-only-change-callback')
          : t('tpsl-ladder-step-ratios-cannot-changed-here');
  /**
   * Breakeven floor under a fixed platform stop (#1511): the card's trigger
   * is the line in effect (the floor once it governs), so say whose number
   * is whose, and warn when the typed stop is on the worse side of the floor
   * — it saves, but the floor keeps firing
   */
  const floor =
    seedItem && rule.kind === 'fixed' ? breakevenFloorOf(seedItem) : undefined;
  const fmtFloor = (v: string) => fmtPrice(v, env.tick);
  const floorUser = seedItem ? userPriceUnderFloor(seedItem) : undefined;
  const floorHint = breakevenFloorHint(floor, rule.trigger, fmtFloor);
  const note =
    seedTarget.carrier === 'exchange' ? (
      <div className='text-[10.5px] text-faint leading-relaxed'>
        {tNodes('tpsl-amends-v0-exchange-place-no-cancel', {
          v0: <b>{t('tpsl-protective-order-resting-right-now')}</b>,
        })}
      </div>
    ) : (
      <>
        {floor ? (
          <BreakevenFloorNote
            floor={fmtFloor(floor.price)}
            user={floorUser ? fmtFloor(floorUser) : undefined}
          />
        ) : null}
        {floorHint ? (
          <div className='text-[11px] text-warning leading-relaxed'>
            {floorHint}
          </div>
        ) : null}
        <div className='text-[10.5px] text-faint leading-relaxed'>
          {noteText}
        </div>
      </>
    );
  return {
    seedItem,
    activationPrice,
    hardStopAmendable,
    execAmendable,
    locks,
    grid,
    changed,
    refPrice,
    sideErr,
    limitBad,
    limitMissing,
    cbBad,
    hardStopBad,
    noRevision,
    note,
    /**
     * The limit-execution TTL (engine cancels after 30 minutes) exists only
     * for platform-monitored legs; the native carriers' limit order after
     * firing is the exchange's own
     */
    limitExecNote:
      seedTarget.carrier === 'platform' && execAmendable
        ? LIMIT_EXEC_TTL_NOTE
        : undefined,
    /**
     * A platform leg's limit cell holds a concession, not an order price;
     * **the track follows the leg** (no switching) — standalone tracking
     * orders use the absolute offset track, so that cell prints quote
     * currency, not %
     */
    limitMode: execAmendable
      ? rule.limitAbs
        ? ('offsetAbs' as const)
        : ('offsetPct' as const)
      : ('price' as const),
  };
}

/**
 * Row-level amend dialog of the order tab's "止盈止损" (TP/SL) list
 * (2026-11-13): one row = one exchange protection order, one OCO pair of
 * reduce-only plan orders, or one order's Hoko-monitored legs — **all the
 * legs of that row**, one carrier.
 *
 * **Laid out like the position's TP/SL editor** (`PerpPositionTpslDialog`):
 * same width, fixed head (title + the same position line), scrolling middle
 * with the same TP / SL sections and rule cards, fixed footer. The user
 * asked for one look across the two entry points; before this the row
 * dialogs were three different forms (two of them bare inputs).
 *
 * **Scope stays the row**, not the position: no add / remove, no breakeven;
 * a line says so and points to the position's editor. Submit is always an
 * amend in place, never cancel and re-place, sending only changed legs and
 * within them only changed fields:
 * - exchange / plan (native, #1489): one protection-set request
 *   (`PUT /perps/positions/protection`) naming only this row's changed legs,
 *   so the amend runs under the close lock with the set's CAS, like the
 *   editor and the chart. Legs it doesn't name are left alone by contract,
 *   and with breakeven off nothing new is written, so the legs stay native.
 *   When the position's breakeven is on (or not read yet) the row keeps its
 *   own native amend — exchange: one request for the whole order; plan: one
 *   per changed order — because the set would migrate the leg to Hoko
 *   monitoring instead (why in `rowAmendViaProtectionSet`);
 * - platform: one CAS amend per changed leg, serially
 *   (`PATCH /positions/trigger-orders/{id}`) — each leg's revision is
 *   independent, one 409 doesn't undo the others. Not via the set: it can't
 *   say a standalone trailing stop's hard stop (#225) or a percentage limit
 *   offset, and it rewrites platform legs (regroup) rather than amending
 *   them.
 * Partial failures keep the dialog open with a count; a timed-out amend
 * (outcome unknown) is never counted as "not updated".
 *
 * Every baseline (draft seed, comparison, CAS revision) is **frozen at
 * mount**: the panel polls every 10s, and comparing against refreshed
 * values would treat changes made elsewhere as the user's own (a leg just
 * switched to limit elsewhere would be "changed back to market"); a
 * platform leg's revision rising along would defeat the optimistic lock.
 * Exchange orders have no lock, so a fingerprint of the live legs against
 * the seed asks the user to close and reopen instead.
 *
 * Grew out of the per-leg `PerpLegAmendDialog` (no callers since #958); the
 * per-leg validation is the same, applied only to legs that changed — the
 * untouched one is already resting, and judging it against a market that ran
 * past it would lock the form for the leg the user does want to change.
 */
export function PerpRowTpslAmendDialog({
  position: p,
  exchange,
  tick,
  targets,
  onClose,
}: {
  position: PerpPanelPosition;
  exchange: ExchangeId;
  tick: string | undefined;
  /**
   * This row's legs, all on one carrier (TP first, SL after). Re-derived by
   * the caller on every render; only the exchange fingerprint reads the
   * live value
   */
  targets: PerpLegAmendTarget[];
  onClose: () => void;
}) {
  const symbol = p.ref.symbol;
  const { base, quote } = parsePerpSymbol(symbol);
  const { tickSize, priceDp, qtyDp, tickText, snapPx, snapQty } =
    usePerpPriceGrid(exchange, symbol, tick);
  const ctx = positionCtxOf(p);
  const mark = Number(p.markPrice);
  const [seedCtx] = useState(() => ctx);
  const [seed] = useState(() => targets);
  const carrier: RuleCarrier = seed[0]?.carrier ?? 'exchange';
  const [rules, setRules] = useState<PositionRuleDraft[]>(() =>
    seed.map((tg, i) => ({ ...draftOf(tg, ctx), id: `leg:${i}` })),
  );
  const [failed, setFailed] = useState<string | undefined>();
  /** Per-leg reasons of a protection-set receipt's misses */
  const [reasons, setReasons] = useState<string[]>([]);

  /**
   * Read only to know the position's breakeven (native rows); the panel
   * polls the same key, so this adds no request
   */
  const triggers = useActivityTriggerOrders('perp');
  const amendViaSet = useSetPerpProtection();
  const amendExchange = useAmendPerpPositionTpsl();
  const amendPlan = useAmendPerpPlanOrderGroup();
  const amendPlatform = useAmendConditional();
  const [platformPending, setPlatformPending] = useState(false);
  const pending =
    amendViaSet.isPending ||
    amendExchange.isPending ||
    amendPlan.isPending ||
    platformPending;

  const env = {
    ctx,
    seedCtx,
    mark,
    tick,
    grid: { snapPx, snapQty, priceDp, qtyDp },
  };
  const states = seed.map((tg, i) =>
    legState(tg, rules[i] as PositionRuleDraft, env),
  );
  const changedIdx = states.flatMap((s, i) => (s.changed ? [i] : []));
  const changedStates = changedIdx.map((i) => states[i] as (typeof states)[0]);

  /**
   * Exchange orders were changed elsewhere after opening (sync, the exchange
   * app): close and reopen rather than overwrite new values with stale ones.
   * The fingerprint covers every amendable field.
   */
  const fingerprint = (ts: PerpLegAmendTarget[]) =>
    JSON.stringify(
      ts.map((tg) =>
        tg.carrier === 'exchange'
          ? [
              tg.leg.leg,
              tg.leg.triggerPrice,
              tg.leg.source,
              tg.leg.orderPrice,
              tg.leg.execution,
            ]
          : null,
      ),
    );
  const stale =
    carrier === 'exchange' && fingerprint(targets) !== fingerprint(seed);

  const sideErr = changedStates.find((s) => s.sideErr)?.sideErr;
  const limitMissing = changedStates.some((s) => s.limitMissing);
  const limitBad = changedStates.some((s) => s.limitBad);
  const cbBad = changedStates.some((s) => s.cbBad);
  const hardStopBad = changedStates.some((s) => s.hardStopBad);
  const noRevision = changedStates.some((s) => s.noRevision);
  const blocked =
    Boolean(sideErr) ||
    limitMissing ||
    limitBad ||
    cbBad ||
    hardStopBad ||
    noRevision ||
    stale;
  /**
   * The hover hint shares `blocked`'s truth table — the button copy only
   * covers a few branches, and a gray button whose copy still reads
   * "确认改单" (Confirm amend) leaves the user guessing
   */
  const disabledReason =
    changedIdx.length === 0
      ? t('perp-nothing-changed')
      : sideErr
        ? t('tpsl-trigger-price-wrong-side')
        : limitMissing
          ? t('perp-fill-in-order-price')
          : limitBad
            ? t('tpsl-order-price-out-allowed-range-most')
            : cbBad
              ? t('tpsl-callback-invalid-must-greater-than-0')
              : hardStopBad
                ? t('tpsl-hard-stop-past-current-price')
                : noRevision || stale
                  ? t('tpsl-close-reopen')
                  : undefined;

  const reportFailed = (n: number) =>
    setFailed(t('tpsl-failed-leg-not-updated-see-message', { failed: n }));

  const submit = () => {
    if (changedIdx.length === 0 || blocked || pending) return;
    setFailed(undefined);
    setReasons([]);
    if (carrier !== 'platform' && rowAmendViaProtectionSet(p, triggers.data)) {
      const legs = changedIdx.flatMap((i) => {
        const tg = seed[i];
        const st = states[i];
        const rule = rules[i];
        if (!tg || tg.carrier === 'platform' || !st || !rule) return [];
        return [
          nativeRowLeg({
            ref: rule.id,
            target: tg,
            rule,
            grid: st.grid,
            positionQty: p.quantity,
          }),
        ];
      });
      amendViaSet.mutate(
        rowProtectionRequest({
          p,
          legs,
          // A new key per submit, as the editor: a retry is the user's
          // call after reading the refreshed list, never a replay
          idempotencyKey: `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        }),
        {
          onSuccess: (r) => {
            if (r.ok) {
              onClose();
              return;
            }
            const missed = r.items.filter((it) => !it.ok);
            // Timed out at the exchange: may already be amended, so it gets
            // the "refreshed, check it" line and is never a "not updated"
            const unknown = missed.filter((it) => it.ackUnknown).length;
            setFailed(amendGroupOutcomeLine(missed.length - unknown, unknown));
            setReasons(
              missed
                .filter((it) => !it.ackUnknown)
                .map((it) => {
                  const side = rules.find((rl) => rl.id === it.ref)?.side;
                  const label =
                    side === 'tp'
                      ? t('perp-take-profit')
                      : side === 'sl'
                        ? t('perp-stop-loss')
                        : undefined;
                  const why = protectionRejectText(it.error, exchange);
                  return label ? `${label} · ${why}` : why;
                }),
            );
          },
          onError: (e) => {
            // The hook stays quiet on this one (the editor reseeds in place);
            // a row has nothing to reseed into, so it says what to do
            if (
              e instanceof PerpRequestError &&
              e.code === 'protection_stale'
            ) {
              setFailed(
                t('perp-protective-order-just-changed-elsewhere-close'),
              );
            }
          },
        },
      );
      return;
    }
    // Native rows of a breakeven-on position (or one whose platform legs
    // aren't read yet) from here: the set would migrate them, see
    // rowAmendViaProtectionSet
    if (carrier === 'exchange') {
      /**
       * One request for the whole order: the endpoint leaves an omitted side
       * "as is", and unsent fields are filled by the server from live
       * exchange reads — always sending would overwrite a value just changed
       * elsewhere with a read from ten seconds ago (#174)
       */
      const patchOf = (which: PositionTpslLeg['leg']) => {
        const i = changedIdx.find((j) => {
          const tg = seed[j];
          return tg?.carrier === 'exchange' && tg.leg.leg === which;
        });
        const tg = i === undefined ? undefined : seed[i];
        const st = i === undefined ? undefined : states[i];
        const rule = i === undefined ? undefined : rules[i];
        return tg?.carrier === 'exchange' && st && rule
          ? exchangeLegPatch(tg.leg, rule, st.grid)
          : undefined;
      };
      const head = seed[0];
      if (head?.carrier !== 'exchange') return;
      const tp = patchOf('takeProfit');
      const sl = patchOf('stopLoss');
      amendExchange.mutate(
        {
          exchange,
          accountId: p.accountId,
          symbol,
          orderId: head.leg.orderId,
          ...(tp?.triggerPrice
            ? { takeProfitTriggerPrice: tp.triggerPrice }
            : {}),
          ...(tp?.execution ? { takeProfitExecution: tp.execution } : {}),
          ...(tp?.orderPrice ? { takeProfitOrderPrice: tp.orderPrice } : {}),
          ...(tp?.triggerSource
            ? { takeProfitTriggerSource: tp.triggerSource }
            : {}),
          ...(sl?.triggerPrice
            ? { stopLossTriggerPrice: sl.triggerPrice }
            : {}),
          ...(sl?.execution ? { stopLossExecution: sl.execution } : {}),
          ...(sl?.orderPrice ? { stopLossOrderPrice: sl.orderPrice } : {}),
          ...(sl?.triggerSource
            ? { stopLossTriggerSource: sl.triggerSource }
            : {}),
        },
        {
          onSuccess: onClose,
          // Timed out at the exchange: may already be amended. Stays open
          // with a "refreshed, check it" line like the plan carrier; other
          // failures keep the hook's toast only
          onError: (e) => {
            if (isAmendOutcomeUnknown(e)) {
              // One order may carry both legs: no count here
              setFailed(t('perp-amend-outcome-unknown-refreshed'));
            }
          },
        },
      );
      return;
    }
    if (carrier === 'plan') {
      const reqs = changedIdx.flatMap((i) => {
        const tg = seed[i];
        const st = states[i];
        const rule = rules[i];
        if (tg?.carrier !== 'plan' || !st || !rule) return [];
        return [
          {
            exchange,
            accountId: p.accountId,
            symbol,
            planOrderId: tg.order.planOrderId,
            ...planLegPatch(tg.order, rule, st.grid),
          },
        ];
      });
      amendPlan.mutate(reqs, {
        onSuccess: ({ failed: stuck, unknown }) => {
          const line = amendGroupOutcomeLine(stuck.length, unknown.length);
          if (line === undefined) onClose();
          else setFailed(line);
        },
      });
      return;
    }
    setPlatformPending(true);
    void (async () => {
      let stuck = 0;
      for (const i of changedIdx) {
        const tg = seed[i];
        const rule = rules[i];
        const st = states[i];
        if (tg?.carrier !== 'platform' || !rule || !st) continue;
        const c = tg.item;
        if (c.revision === undefined) continue;
        try {
          await amendPlatform.mutateAsync({
            conditionalOrderId: c.id,
            patch: {
              expectedRevision: c.revision,
              /**
               * Only fields actually changed: echoing untouched values back
               * records them as an explicit edit (`manualOverrideFields`
               * then blocks fill-driven re-anchoring of that field)
               */
              ...platformLegPatch(c, rule, {
                snapPx,
                priceDp,
                ...(st.hardStopAmendable ? { ctx, seedCtx } : {}),
              }),
            },
          });
        } catch {
          stuck++;
        }
      }
      setPlatformPending(false);
      if (stuck === 0) onClose();
      else reportFailed(stuck);
    })();
  };

  const set = (i: number, patch: Partial<PositionRuleDraft>) =>
    setRules((rs) =>
      rs.map((r, j) => (j === i ? patchRuleDraft(r, patch) : r)),
    );

  return (
    <ModalSheet onClose={onClose} closable={!pending} className='md:w-115'>
      <div className={MODAL_HEAD}>
        <div className='mb-1 font-bold text-base'>{t('tpsl-edit-tp-sl')}</div>
        <PositionTpslSummary position={p} tick={tick} />
      </div>
      <div className={cn(MODAL_SCROLL, 'pb-3')}>
        <div className='mb-3 rounded-md border border-input px-3 py-2 text-[11px] text-muted-foreground leading-relaxed'>
          {t('tpsl-row-amend-scope', { n: seed.length })}
        </div>
        <div className='flex flex-col gap-4'>
          {(['tp', 'sl'] as const).map((side) => {
            const idx = rules.flatMap((r, i) => (r.side === side ? [i] : []));
            if (idx.length === 0) return null;
            const isTp = side === 'tp';
            return (
              <section key={side} className='flex flex-col gap-2.5'>
                <div className='flex items-center gap-2'>
                  <span
                    className={cn(
                      'rounded px-1.75 py-0.75 font-semibold text-[10.5px]',
                      isTp ? 'bg-up-muted text-up' : 'bg-down-muted text-down',
                    )}
                  >
                    {isTp ? t('perp-take-profit') : t('perp-stop-loss')}
                  </span>
                  <span className='font-mono text-[11px] text-faint'>
                    {t('tpsl-n-rule', { n: idx.length })}
                  </span>
                </div>
                {idx.map((i, k) => {
                  const rule = rules[i] as PositionRuleDraft;
                  const st = states[i] as (typeof states)[0];
                  return (
                    <PositionTpslRuleCard
                      key={rule.id}
                      rule={rule}
                      index={k + 1}
                      ctx={ctx}
                      base={base}
                      quote={quote}
                      priceDp={priceDp}
                      refPrice={st.refPrice}
                      carrier={carrier}
                      locks={st.locks}
                      sources={SOURCES}
                      limitMode={st.limitMode}
                      activationPrice={st.activationPrice}
                      {...(st.hardStopAmendable ? { allowHardStop: true } : {})}
                      limitExecNote={st.limitExecNote}
                      note={st.note}
                      onChange={(patch) => set(i, patch)}
                      onToggle={() => set(i, { open: !rule.open })}
                    />
                  );
                })}
              </section>
            );
          })}
        </div>
        {tickSize > 0 ? (
          <div className='mt-3 text-[10.5px] text-faint'>
            {tNodes('tpsl-tick-size-v0-change-smaller-than', {
              v0: tickText,
            })}
          </div>
        ) : null}
        {stale ? (
          <div className='mt-2 text-[10.5px] text-warning leading-relaxed'>
            {t('perp-protective-order-just-changed-elsewhere-close')}
          </div>
        ) : null}
        {failed ? (
          <div className='mt-2 text-[11px] text-warning leading-relaxed'>
            {failed}
          </div>
        ) : null}
        {reasons.map((why, i) => (
          <div
            // Reasons repeat (two legs, one code) and never reorder
            // biome-ignore lint/suspicious/noArrayIndexKey: see above
            key={i}
            className='mt-1 text-[11px] text-warning leading-relaxed'
          >
            {why}
          </div>
        ))}
      </div>
      <div className={MODAL_FOOT}>
        <div className='flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={pending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-cancel')}
          </button>
          <DisabledHint
            text={
              !pending && (changedIdx.length === 0 || blocked)
                ? disabledReason
                : undefined
            }
            className='flex flex-1'
          >
            <button
              type='button'
              onClick={submit}
              disabled={pending || changedIdx.length === 0 || blocked}
              className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
            >
              {pending
                ? t('auth-submitting')
                : sideErr
                  ? t('tpsl-trigger-price-wrong-side')
                  : limitMissing
                    ? t('perp-fill-in-order-price')
                    : noRevision || stale
                      ? t('tpsl-close-reopen')
                      : changedIdx.length > 0
                        ? t('tpsl-amend')
                        : t('perp-nothing-changed')}
            </button>
          </DisabledHint>
        </div>
      </div>
    </ModalSheet>
  );
}
