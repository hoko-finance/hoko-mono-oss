import type {
  ExchangeId,
  PerpPanelPosition,
  PerpProtectionSetRequest,
} from '@hoko/schemas';
import { canCancelAttachedPositionTpsl } from '@hoko/schemas';
import { useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  type ProtectionSetAdapter,
  ProtectionSetPane,
  type ProtectionSetState,
} from '@/components/tpsl/protection-set-pane';
import { t } from '@/i18n';
import { useActivityTriggerOrders } from '@/lib/activity';
import { LADDER_BLOCKER_TEXT } from '@/lib/breakeven-blocker-text';
import { breakevenFloorHint } from '@/lib/breakeven-floor-hint';
import type { ProtectionLegRef } from '@/lib/chart-overlays';
import { parsePerpSymbol } from '@/lib/perp-format';
import { positionCtxOf } from '@/lib/perp-leg-drafts';
import { trackRefPrice, usePerpTrackPrices } from '@/lib/perp-market';
import {
  PerpRequestError,
  protectionRejectText,
  useNativePlanUnavailable,
  usePerpPriceGrid,
  useSetPerpProtection,
} from '@/lib/perp-orders';
import {
  attachedPartnerOf,
  breakevenBlockerOf,
  breakevenOnOf,
  draftChanged,
  type ExistingLeg,
  ladderBlockerOf,
  ladderOnOf,
  liveBackstopsOf,
  type ProtectionSeed,
  previewChanges,
  protectionBackstopPlanned,
  protectionRequest,
  seedProtection,
  targetCarrierOf,
  tpFilledOf,
} from '@/lib/perp-protection-set';
import {
  limitSideProblem,
  type PositionRuleDraft,
  perpRuleSource,
  ruleComplete,
  triggerSideError,
} from '@/lib/position-tpsl-rules';
import { fmtPrice } from '@/lib/price-format';
import { labelOf } from '@/lib/trigger-source-labels';
import { planLegAmend } from '@/lib/vela/tpsl-amend';
import { BreakevenFloorNote } from './breakeven-floor-note';

/**
 * "修改止盈止损 › 清单" (Modify TP/SL › List) — this position's
 * **protection set editor** (#958, epic #954).
 *
 * Placed legs on all three carriers and newly added rules share one list,
 * uniformly in absolute trigger price, coin size and absolute order price;
 * submit = make the list reality (`PUT /perps/positions/protection`):
 * amend what changed, cancel what was removed, add what was added; legs
 * that need a carrier switch get a Hoko-monitored stand-in placed by the
 * server first, then the original leg is canceled.
 *
 * Replaces #715's "自定义规则" (Custom rules) (one-off strategy + per-lot
 * attach): that screen borrowed the strategy template's input shape
 * (relative magnitudes, per-lot anchoring), which for an **already
 * existing** position was both unnecessary and made a user entering 68 000
 * get 67 980 / 68 020 placed; placed legs were invisible, and ticking
 * breakeven got rejected by the server as a carrier conflict (plan §0).
 *
 * The editor itself (seeding, CAS baseline, preview, receipt, layout) is
 * the market-neutral `ProtectionSetPane` (#1492 phase 5, shared with the
 * option editor); this file is the perp adapter: carriers, migration,
 * Bitget's attached pair and the chart's first-seed changes.
 */
export function PerpProtectionSetPane({
  position: p,
  exchange,
  tick,
  onClose,
  below,
  prefill,
  amend,
  plan,
  onApplied,
}: {
  position: PerpPanelPosition;
  exchange: ExchangeId;
  tick: string | undefined;
  onClose: () => void;
  /**
   * Extra content after the list, still inside the scroll area (the
   * "等上岗" (Pending activation) platform legs)
   */
  below?: ReactNode;
  /**
   * A new leg added to the list on open (a TP/SL dragged out of the entry
   * line on the chart, #1046): merged in only at the first seeding, as "a
   * newly added tier", without touching placed legs
   */
  prefill?: PositionRuleDraft | undefined;
  /**
   * On open, change a placed leg's trigger price to `trigger` (dragging an
   * existing TP/SL line on the chart, #1049): applied only at the first
   * seeding, like prefill; if that leg can't be found (already gone), open
   * as is
   */
  amend?: { leg: ProtectionLegRef; trigger: string } | undefined;
  /**
   * On open, apply a whole-set change computed from the seeded current state
   * (splitting / merging TP tiers on the chart, #1430: `planSplit` /
   * `planMerge` in lib/vela/tpsl-split): its drafts replace the seeded ones
   * and its `removed` go into the cancel list, so the preview reads e.g.
   * "改量 1 · 新增 1" or "撤销 2 · 新增 3". Applied only at the first seeding,
   * like prefill / amend; `undefined` from the function (the leg is gone,
   * can't be split any more) = open as is
   */
  plan?:
    | ((
        seed: Pick<ProtectionSeed, 'drafts' | 'existing'>,
      ) => { drafts: PositionRuleDraft[]; removed: string[] } | undefined)
    | undefined;
  /**
   * Called when the whole submit succeeds (`r.ok`), before onClose: the
   * chart uses it to draw the new leg as "挂单中" (Placing) until it appears
   */
  /** Accepted; `req` is what was sent (the chart reads its dragged leg) */
  onApplied?:
    | ((req: Pick<PerpProtectionSetRequest, 'legs'>) => void)
    | undefined;
}) {
  const adapter = usePerpProtectionAdapter({
    p,
    exchange,
    tick,
    prefill,
    amend,
    plan,
  });
  return (
    <ProtectionSetPane
      adapter={adapter}
      onClose={onClose}
      below={below}
      onApplied={onApplied}
    />
  );
}

type PerpReq = ReturnType<typeof protectionRequest>;

/**
 * The perp side of the protection set editor (#958): three carriers
 * (exchange-attached, plan order, Hoko platform), migration to the platform
 * when the set needs it, Bitget's order-attached pair, and the chart's
 * first-seed changes (prefill / amend / plan). Everything the editor does
 * with these is in the market-neutral core (`ProtectionSetPane`).
 */
function usePerpProtectionAdapter({
  p,
  exchange,
  tick,
  prefill,
  amend,
  plan,
}: {
  p: PerpPanelPosition;
  exchange: ExchangeId;
  tick: string | undefined;
  prefill: PositionRuleDraft | undefined;
  amend: { leg: ProtectionLegRef; trigger: string } | undefined;
  plan:
    | ((
        seed: Pick<ProtectionSeed, 'drafts' | 'existing'>,
      ) => { drafts: PositionRuleDraft[]; removed: string[] } | undefined)
    | undefined;
}): ProtectionSetAdapter<ExistingLeg, PerpReq> {
  const symbol = p.ref.symbol;
  const { base, quote } = parsePerpSymbol(symbol);
  const { priceDp, qtyDp, lotSize } = usePerpPriceGrid(exchange, symbol, tick);
  const qtyGrid = { qtyDp, lotSize };
  const ctx = positionCtxOf(p);
  const mark = Number(p.markPrice);
  /**
   * Each leg is judged against **its own** trigger track (#1628): a new TP
   * defaults to last, the SL to mark, and on a long whose last is above mark
   * a TP between the two would pass a mark check yet fire on placement.
   */
  const trackPrices = usePerpTrackPrices({
    exchange,
    simulated: p.simulated,
    symbol,
    fallbackMark: mark,
  });
  const refOf = (d: PositionRuleDraft) =>
    trackRefPrice(trackPrices, perpRuleSource(d.src));
  const triggers = useActivityTriggerOrders('perp');
  const nativeUnavailable = useNativePlanUnavailable(
    exchange,
    symbol,
    p.marginMode,
    p.accountId,
  );
  const submit = useSetPerpProtection();
  const queryClient = useQueryClient();
  const cancelBlocked = !canCancelAttachedPositionTpsl(exchange);

  // A backstop with a job keeps the set on the platform (#1539 re-review A;
  // same input the server decides with)
  const backstops = liveBackstopsOf(p, triggers.data);
  // A TP of this position already filled: the server's answer (#1539)
  const tpFilled = tpFilledOf(p, triggers.data);
  const backstopLive = backstops.length > 0;
  const target = (st: ProtectionSetState<ExistingLeg>) =>
    targetCarrierOf({
      drafts: st.drafts,
      existing: st.existing,
      breakeven: st.breakeven,
      nativeUnavailable,
      backstopLive,
    });

  return {
    ready: triggers.data !== undefined,
    loadError: triggers.isError,
    loadErrorText: t('tpsl-couldnt-read-protection-legs-from-exchange'),
    seed: () => {
      const s = seedProtection(p, triggers.data, ctx);
      // If the read is incomplete, ask another round rather than opening the
      // editor with a partial draft (that draft would be submitted as the
      // target)
      if (s.missing.length) {
        void triggers.refetch();
        return undefined;
      }
      // "保本" (Breakeven) is seeded from the placed platform SL — or, once
      // the user's own stop filled, from the backstop still guarding the
      // rest (#1539 re-review B): without it, opening and resubmitting as
      // is would turn off an active breakeven
      return {
        drafts: s.drafts,
        existing: s.existing,
        breakeven: breakevenOnOf(p, triggers.data),
        // #2232: seeded like breakeven — resubmitting as is keeps the ladder
        ladder: ladderOnOf(p, triggers.data),
      };
    },
    // prefill / amend / plan merge only into the first seeding
    ...(prefill !== undefined || amend !== undefined || plan !== undefined
      ? {
          firstSeed: (s: Pick<ProtectionSeed, 'drafts' | 'existing'>) => {
            let first = s.drafts;
            if (amend) {
              const amended = planLegAmend({
                seed: s,
                leg: amend.leg,
                trigger: amend.trigger,
                ctx,
              });
              if (amended.kind === 'ok') first = amended.drafts;
            }
            let gone: string[] = [];
            const planned = plan ? plan(s) : undefined;
            if (planned) {
              first = planned.drafts;
              gone = planned.removed;
            }
            return {
              drafts: prefill ? [...first, prefill] : first,
              removed: gone,
            };
          },
        }
      : {}),
    /**
     * Reseed after the current state changed (409 / partial failure): first
     * refresh both read sources, positions and conditional orders — reseeding
     * from a stale position row would treat just-placed legs as
     * "nonexistent".
     */
    reload: async () => {
      await Promise.allSettled([
        queryClient.refetchQueries({ queryKey: ['perp-positions'] }),
        triggers.refetch(),
      ]);
    },
    /**
     * Bitget's order-preset TP/SL is two legs on one order: canceling one
     * makes the exchange cancel the other too, so the server rejects it with
     * `attached_pair_split_unsupported`. The user decided against "cancel the
     * whole order and re-place the other leg with its original parameters"
     * (#970); instead deleting one asks first.
     */
    partnerOf: (existing, id) => attachedPartnerOf(existing, id, exchange),
    carrierOf: (r, st) => {
      const ex = st.existing[r.id];
      if (ex) return ex.carrier;
      return target(st) === 'platform' ? 'platform' : 'plan';
    },
    /**
     * Field locks follow the carrier's amend rules (same as
     * PerpRowTpslAmendDialog); locked fields are still shown, grayed
     */
    locksOf: (r, st) => {
      const ex = st.existing[r.id];
      if (!ex) {
        // New trailing legs are market only: the trigger follows the market,
        // so an absolute order price is meaningless
        return r.kind === 'trailing' ? { exec: true, limit: true } : {};
      }
      if (ex.carrier === 'exchange') {
        return {
          kind: true,
          // The exchange can't change the size of exchange order-attached
          // legs (amend only, no increase/decrease); migrating to Hoko
          // monitoring uses the original size
          qty: true,
          ...(cancelBlocked ? { remove: true } : {}),
        };
      }
      if (ex.carrier === 'plan') return { kind: true };
      return r.kind === 'trailing'
        ? { kind: true, trigger: true, exec: true, limit: true }
        : { kind: true };
    },
    noteOf: (r, st) => {
      const ex = st.existing[r.id];
      if (!ex) return null;
      const notes: string[] = [];
      const fmt = (v: string) => fmtPrice(v, tick);
      // #1511: a fixed stop's floor is named on its own line, with the
      // user's price (and the why) behind its ⓘ when the floor (the seeded
      // trigger) is what fires (#1536); trailing legs keep their floor line
      // (effectiveTriggerPrice) inline
      const floorNote = ex.breakevenFloor ? (
        <BreakevenFloorNote
          floor={fmt(ex.breakevenFloor.price)}
          user={ex.floorUserPrice ? fmt(ex.floorUserPrice) : undefined}
        />
      ) : null;
      if (!ex.breakevenFloor && ex.effectiveTriggerPrice) {
        notes.push(
          t('tpsl-break-even-floor-v0', {
            v0: fmt(ex.effectiveTriggerPrice),
          }),
        );
      }
      // Bitget's order-attached pair is two legs on one order: deleting one
      // pops a confirm and cancels both (#970); forewarn here
      if (attachedPartnerOf(st.existing, r.id, exchange)) {
        notes.push(t('tpsl-attached-pair-goes-together'));
      }
      const held =
        r.kind === 'fixed'
          ? breakevenFloorHint(ex.breakevenFloor, r.trigger, fmt)
          : undefined;
      if (!notes.length && !held && !floorNote) return null;
      // The card renders the note bare, inside its 16px body: size it here,
      // the same as the amend dialogs' notes (the held warning showed at
      // body size before #1536)
      return (
        <>
          {notes.length ? (
            <div className='text-[10.5px] text-faint leading-relaxed'>
              {notes.join(' · ')}
            </div>
          ) : null}
          {floorNote}
          {held ? (
            <div className='text-[11px] text-warning leading-relaxed'>
              {held}
            </div>
          ) : null}
        </>
      );
    },
    preview: (st) =>
      previewChanges({
        drafts: st.drafts,
        existing: st.existing,
        removed: st.removed,
        breakeven: st.breakeven,
        ladder: st.ladder,
        nativeUnavailable,
        backstops,
        tpFilled,
        ctx,
        grid: qtyGrid,
        refPrice: mark > 0 ? mark : undefined,
        priceTick: Number(tick) > 0 ? Number(tick) : undefined,
      }),
    previewNote: (preview) =>
      preview.migrated.length || preview.target === 'platform'
        ? t('tpsl-preview-platform-note')
        : undefined,
    /**
     * Preconditions for submit: new and amended legs are complete, and fixed
     * legs' trigger prices aren't on the wrong side of the current price (a
     * long TP below the current price = fires immediately once placed).
     * Untouched placed legs aren't checked — they're the exchange / engine's
     * current facts, and judging a long-placed leg against the current price
     * would only lock the whole screen.
     */
    problem: (st) => {
      const touched = st.drafts.filter((d) => {
        const ex = st.existing[d.id];
        return !ex || draftChanged(ex.seed, d, ctx, qtyGrid);
      });
      const incomplete = touched.some(
        (d) =>
          !ruleComplete(
            // Trailing stops track from entry (#698), with no activation-value
            // cell
            d.kind === 'trailing' && d.side === 'sl' ? { ...d, pct: '0' } : d,
          ),
      );
      if (incomplete) return t('tpsl-incomplete');
      const wrongSide = touched.some((d) =>
        Boolean(triggerSideError(ctx, d, refOf(d))),
      );
      if (wrongSide) return t('tpsl-trigger-price-wrong-side');
      /**
       * A limit on the hard-to-fill side of its own trigger is judged on
       * **every** draft, untouched ones too (#2041): unlike the trigger vs the
       * current price above, it doesn't drift — the leg itself is broken, the
       * whole set is sent, and the server refuses it
       * (`limit_price_beyond_trigger`). Naming the leg and both prices here
       * beats that generic refusal
       */
      for (const d of st.drafts) {
        const limit = limitSideProblem(ctx, d);
        if (limit) return limit;
      }
      return undefined;
    },
    // #2232: the ladder, perps only (the shared criterion, as the server)
    ladderReason: (drafts) => {
      const blocker = ladderBlockerOf(drafts, ctx, qtyGrid, tpFilled);
      return blocker ? LADDER_BLOCKER_TEXT[blocker] : undefined;
    },
    breakevenReason: (drafts) => {
      const blocker = breakevenBlockerOf(drafts, ctx, qtyGrid, tpFilled);
      return blocker === 'no_take_profit'
        ? t('tpsl-breakeven-needs-take-profit')
        : blocker === 'tp_closes_all'
          ? t('tpsl-breakeven-tp-closes-all')
          : undefined;
    },
    backstopPlanned: (drafts, breakeven) =>
      protectionBackstopPlanned(drafts, ctx, qtyGrid, breakeven),
    request: (st, idempotencyKey) =>
      protectionRequest({
        p,
        drafts: st.drafts,
        existing: st.existing,
        removed: st.removed,
        breakeven: st.breakeven,
        ladder: st.ladder === true,
        tpFilled,
        idempotencyKey,
        ctx,
        grid: { qtyDp, lotSize, priceDp },
      }),
    idempotencyPrefix: 'ps',
    submit,
    isStale: (e) =>
      e instanceof PerpRequestError && e.code === 'protection_stale',
    itemText: (i) => protectionRejectText(i.error, exchange),
    editor: () => ({
      ctx,
      base,
      quote,
      priceDp,
      refPrice: mark > 0 ? mark : undefined,
      refPriceOf: refOf,
      refLabelOf: (d: PositionRuleDraft) =>
        labelOf({ source: perpRuleSource(d.src) }),
      sources: ['last', 'mark', 'index'],
      execs: ['market', 'limit'],
      allowQtyPct: true,
      slTrailsFromEntry: true,
      overAllocation: 'firstCome',
      footnote: t('tpsl-protection-set-footnote'),
    }),
    header: () =>
      p.tpsl === undefined ? (
        <div className='mb-3 rounded-md border border-input p-3 text-[11px] text-faint leading-relaxed'>
          {t('tpsl-exchange-legs-unreadable-list-incomplete')}
        </div>
      ) : null,
    tick,
  };
}
