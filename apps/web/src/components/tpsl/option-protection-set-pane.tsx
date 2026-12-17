import {
  type ConditionalOrderView,
  isPremiumAxisSource,
  OPTION_LIMIT_OFFSET_PREFILL,
  type OptionPanelPosition,
  type OptionUnderlying,
  PERP_RULES_MAX_STAGES,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import { ExchangeTag } from '@/components/activity-layout';
import { MODAL_HEAD, ModalSheet } from '@/components/modal-sheet';
import { BackstopName } from '@/components/tpsl/breakeven-backstop';
import { OptionPositionPriceSummary } from '@/components/tpsl/option-position-price-summary';
import {
  type ProtectionSetAdapter,
  ProtectionSetPane,
} from '@/components/tpsl/protection-set-pane';
import { useOptionCloseQtyField } from '@/hooks/use-option-close-qty-field';
import { useLiveOptionMark } from '@/hooks/use-option-market';
import { t } from '@/i18n';
import { useActivityOpenOrders, useOptionTriggerOrders } from '@/lib/activity';
import {
  backstopArmedPrice,
  backstopStateText,
} from '@/lib/breakeven-backstop';
import { BREAKEVEN_BLOCKER_TEXT } from '@/lib/breakeven-blocker-text';
import { breakevenFloorHint } from '@/lib/breakeven-floor-hint';
import { optionNewRuleInit, premiumSideRef } from '@/lib/option-custom-rules';
import { decStr, fmtPnlNum, parseOptionSymbol } from '@/lib/option-format';
import {
  crossCtx,
  type OptionExistingLeg,
  type OptionReadOnlyLeg,
  type OptionReadOnlyReason,
  optionBackstopPlanned,
  optionBreakevenBlocker,
  optionPreviewChanges,
  optionProtectionRequest,
  optionSetCtxOf,
  optionSetProblem,
  optionTakesOverOrderLegs,
  premiumCtx,
  seedOptionProtection,
  templateBoundOrders,
  withLegsRemoved,
} from '@/lib/option-protection-set';
import { useOptionRefPrices } from '@/lib/option-ref-prices';
import { OPTION_RULES_LOWER_REASON_TEXT } from '@/lib/option-rule-gate';
import type {
  PositionCtx,
  PositionRuleDraft,
  RuleSource,
} from '@/lib/position-tpsl-rules';
import { fmtPriceExact } from '@/lib/price-format';
import {
  optionProtectionErrorText,
  optionProtectionItemText,
  TpslError,
  useSetOptionProtection,
} from '@/lib/tpsl-orders';
import {
  optionSourceLabel,
  optionSourceOfTrigger,
  tpslTriggerSources,
} from '@/lib/trigger-source-labels';
import { BreakevenFloorNote } from './breakeven-floor-note';

/**
 * The option position's TP / SL dialog (#1492 phase 5): the **position-level
 * protection set editor**, opened from the position row's TP/SL cell.
 *
 * It replaces the two-tab dialog that edited per opening order (decision d:
 * no per-order editing here). Every live leg on the position — the ones its
 * opening orders created and the position-level ones — is one list; submit
 * makes the list reality in one request (`PUT /options/positions/protection`).
 *
 * Since #1492 phase 6 the conditional-order rows open it too (their amend,
 * and their cancel with `removeLegIds`) whenever the legs are this long
 * position's — see `optionRowTpslEditTarget`. An order still open has no
 * settled fill to protect as part of the position, so the open-order row
 * has no TP/SL entry at all since #1492 stage 7 (its entry legs stay
 * amendable per leg in the TP/SL tab).
 */
export function OptionProtectionSetDialog({
  position: p,
  removeLegIds,
  onClose,
}: {
  position: OptionPanelPosition;
  /**
   * Opened by a row's cancel: these legs (conditional order ids) start out
   * deleted from the list, pending the user's confirm (`withLegsRemoved`)
   */
  removeLegIds?: readonly string[] | undefined;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const s = parseOptionSymbol(p.ref.symbol);
  return (
    <ModalSheet onClose={onClose} closable={!busy} className='md:w-115'>
      <div className={MODAL_HEAD}>
        <div className='mb-1 font-bold text-base'>{t('tpsl-tp-sl')}</div>
        {/* The contract code gets its own line: option codes are three times
            as long as perp pairs (same as the position card) */}
        <div className='flex min-w-0 flex-col gap-0.5'>
          <span className='truncate font-mono font-semibold text-[13px]'>
            {p.ref.symbol}
          </span>
          {/* Exchange + demo badge: the user must see which environment the
              set is written to */}
          <span className='flex min-w-0 items-center gap-1.5'>
            <ExchangeTag
              exchange={p.ref.exchange}
              simulated={p.simulated}
              className=''
            />
            <span className='font-sans text-[10px] text-muted-foreground'>
              {s.kind}
            </span>
          </span>
        </div>
        {/* Size / entry / mark: the user sizes legs and picks prices against
            them */}
        <OptionPositionPriceSummary position={p} />
      </div>
      <OptionProtectionSetPane
        position={p}
        removeLegIds={removeLegIds}
        onClose={onClose}
        onBusy={setBusy}
      />
    </ModalSheet>
  );
}

type OptionReq = ReturnType<typeof optionProtectionRequest>;

export function OptionProtectionSetPane({
  position: p,
  removeLegIds,
  onClose,
  onBusy,
}: {
  position: OptionPanelPosition;
  removeLegIds?: readonly string[] | undefined;
  onClose: () => void;
  /** Submitting: the shell keeps ✕ closed while the outcome is undecided */
  onBusy?: ((busy: boolean) => void) | undefined;
}) {
  const { adapter, frozen } = useOptionProtectionAdapter(p, removeLegIds);
  const pending = adapter.submit.isPending;
  useEffect(() => {
    onBusy?.(pending);
  }, [pending, onBusy]);
  return (
    <ProtectionSetPane
      adapter={adapter}
      onClose={onClose}
      below={
        frozen ? (
          <ReadOnlyLegs legs={frozen.readOnly} backstops={frozen.backstops} />
        ) : null
      }
    />
  );
}

/** What the seed freezes beside the editable list */
interface Frozen {
  readOnly: OptionReadOnlyLeg[];
  backstops: ConditionalOrderView[];
  /** A TP of the position already filled (#1539; the breakeven blocker) */
  tpFilled: boolean;
}

/**
 * The option side of the protection set editor: one carrier (Hoko
 * monitoring), both scopes of leg, per-leg trigger sources on two kinds of
 * axis, and the close size in 张 / coin. The editor itself is the
 * market-neutral `ProtectionSetPane`.
 */
function useOptionProtectionAdapter(
  p: OptionPanelPosition,
  removeLegIds?: readonly string[],
): {
  adapter: ProtectionSetAdapter<OptionExistingLeg, OptionReq>;
  frozen: Frozen | undefined;
} {
  const exchange = p.ref.exchange;
  const symbol = p.ref.symbol;
  const s = parseOptionSymbol(symbol);
  const ctx = optionSetCtxOf(p);
  const triggers = useOptionTriggerOrders();
  /**
   * The open-order list answers "is this leg's opening order still
   * filling?" (the view carries no order status). Every page is needed: an
   * order missing from the list would read as finished, so a list still
   * paging counts as unknown (see notAdoptableReason)
   */
  const open = useActivityOpenOrders('option');
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = open;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const openIds =
    open.data && !hasNextPage
      ? new Set(
          open.data.pages.flatMap((pg) => pg.orders.map((o) => o.localOrderId)),
        )
      : undefined;
  const refPricesQ = useOptionRefPrices(exchange, s.asset as OptionUnderlying);
  const liveRefOf = (src: RuleSource): number | undefined =>
    src === 'underlying'
      ? refPricesQ.data?.underlying
      : src === 'perp'
        ? refPricesQ.data?.perp
        : src === 'perp_mark'
          ? refPricesQ.data?.perp_mark
          : undefined;
  // The position is filled: premium legs go active on write and are judged
  // against the live premium, as the server does
  const liveMark = useLiveOptionMark(exchange, symbol, true);
  // Premium decimals by the anchor's magnitude (option ticks are tiered)
  const priceDp = Math.max(4, (p.entryPrice.split('.')[1] ?? '').length);
  /**
   * Close size in 张 / coin; this editor stores a coin amount of the live
   * position (the server writes `qty / position` as the leg's ratio)
   */
  const closeQty = useOptionCloseQtyField({
    exchange,
    symbol,
    orders: [ctx.qty],
    store: 'base',
  });
  const submit = useSetOptionProtection();
  const queryClient = useQueryClient();
  const [frozen, setFrozen] = useState<Frozen>();

  /**
   * Per-rule ctx: premium legs anchor on the position's average premium;
   * existing cross-contract legs on their source's price when created (the
   * anchor their % was derived from), new ones on the live price (the
   * server anchors there after submit)
   */
  const ctxOfIn =
    (existing: Readonly<Record<string, OptionExistingLeg>>) =>
    (r: PositionRuleDraft): PositionCtx => {
      if (isPremiumAxisSource(r.src)) return premiumCtx(ctx);
      const ex = existing[r.id];
      return crossCtx(ctx, ex ? ex.refPrice : liveRefOf(r.src));
    };
  /**
   * "Fires as soon as placed" reference: the live premium for premium legs
   * (last-price legs aren't judged here; the server checks its own ticker),
   * the source's live price for cross-contract legs
   */
  const refPriceOf = (r: PositionRuleDraft): number | undefined =>
    isPremiumAxisSource(r.src)
      ? premiumSideRef(r.src, ctx.entry, true, liveMark)
      : liveRefOf(r.src);

  const adapter: ProtectionSetAdapter<OptionExistingLeg, OptionReq> = {
    // Wait for every page of open orders (or its failure): seeding with a
    // partial list would freeze order legs as "can't tell" until a reseed
    ready:
      triggers.data !== undefined &&
      (open.isError || (open.data !== undefined && !hasNextPage)),
    loadError: triggers.isError,
    loadErrorText: t('order-failed-load-conditional-orders'),
    seed: () => {
      if (!triggers.data) return undefined;
      const seeded = seedOptionProtection({
        views: triggers.data.platformSide,
        position: p,
        ctx,
        openOrderIds: openIds,
      });
      setFrozen({
        readOnly: seeded.readOnly,
        backstops: seeded.backstops,
        tpFilled: seeded.tpFilled,
      });
      return {
        drafts: seeded.drafts,
        existing: seeded.existing,
        breakeven: seeded.breakeven,
      };
    },
    // A row's cancel: only the first seeding starts with its legs deleted;
    // a reseed after 409 / partial failure shows the state as it now is
    firstSeed: removeLegIds?.length
      ? (seeded) => withLegsRemoved(seeded, removeLegIds)
      : undefined,
    reload: async () => {
      await Promise.allSettled([
        queryClient.refetchQueries({ queryKey: ['option-positions'] }),
        triggers.refetch(),
        open.refetch(),
      ]);
    },
    carrierOf: () => 'platform',
    locksOf: (r, st) => {
      const ex = st.existing[r.id];
      if (!ex) {
        // Options have % change only (no leverage: ROE = change); trailing
        // legs execute at market
        return r.kind === 'trailing'
          ? { basis: true, exec: true, limit: true }
          : { basis: true };
      }
      // Kind and source are what a leg is: changing either is a different
      // leg (the server refuses `leg_kind_not_amendable` /
      // `trigger_source_not_amendable`) — delete it and add another
      const base = { kind: true, src: true, basis: true };
      return r.kind === 'trailing'
        ? // The activation price is an established fact, carried back as is
          { ...base, trigger: true, exec: true, limit: true }
        : base;
    },
    noteOf: (r, st) => {
      const ex = st.existing[r.id];
      const notes: ReactNode[] = [];
      // #1511: as the perp editor — the fixed stop's floor on its own line,
      // the user's price and the why behind its ⓘ (#1536); trailing legs
      // keep theirs inline
      const floorNote = ex?.breakevenFloor ? (
        <BreakevenFloorNote
          floor={fmtPriceExact(ex.breakevenFloor.price)}
          user={
            ex.floorUserPrice ? fmtPriceExact(ex.floorUserPrice) : undefined
          }
        />
      ) : null;
      if (!ex?.breakevenFloor && ex?.effectiveTriggerPrice) {
        notes.push(
          t('tpsl-break-even-floor-v0', {
            v0: fmtPriceExact(ex.effectiveTriggerPrice),
          }),
        );
      }
      if (ex?.clamped) notes.push(t('tpsl-option-protection-qty-clamped'));
      if (ex?.sourceOrderId) {
        notes.push(t('tpsl-option-protection-order-leg-note'));
      }
      // Cross-contract legs: the source's price, so the absolute level the
      // user types has something to be read against
      if (!isPremiumAxisSource(r.src)) {
        const ref = ex ? ex.refPrice : liveRefOf(r.src);
        notes.push(
          ref === undefined
            ? t('tpsl-reference-price-unavailable')
            : t('tpsl-label-reference-price', {
                label: optionSourceLabel(r.src),
                price: decStr(ref, 2),
              }),
        );
      }
      const held =
        r.kind === 'fixed'
          ? breakevenFloorHint(ex?.breakevenFloor, r.trigger, (v) =>
              fmtPriceExact(v),
            )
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
      optionPreviewChanges({
        ...st,
        backstops: frozen?.backstops ?? [],
        positionQty: ctx.qty,
        tpFilled: frozen?.tpFilled ?? false,
      }),
    // Only while the submit still carries order-scoped legs (#1580): once
    // they were taken over (position-level, no opening order), "they become
    // part of the position" is already true and the note misleads
    previewNote: (_preview, st) =>
      optionTakesOverOrderLegs(st)
        ? t('tpsl-option-protection-preview-note')
        : undefined,
    problem: (st) => {
      const code = optionSetProblem({
        tpFilled: frozen?.tpFilled ?? false,
        drafts: st.drafts,
        existing: st.existing,
        breakeven: st.breakeven,
        positionQty: ctx.qty,
        ctxOf: ctxOfIn(st.existing),
        refPriceOf,
      });
      if (code === undefined) return undefined;
      if (code === 'incomplete') return t('tpsl-incomplete');
      if (code === 'wrong_side') return t('tpsl-trigger-price-wrong-side');
      if (code === 'reference_unavailable') {
        return t('tpsl-reference-price-unavailable');
      }
      return optionProtectionErrorText(code);
    },
    breakevenReason: (drafts) => {
      const blocker = optionBreakevenBlocker(
        drafts,
        ctx.qty,
        frozen?.tpFilled ?? false,
      );
      if (blocker === undefined) return undefined;
      return blocker === 'breakeven_requires_premium'
        ? OPTION_RULES_LOWER_REASON_TEXT.breakeven_requires_premium
        : BREAKEVEN_BLOCKER_TEXT[blocker];
    },
    backstopPlanned: (drafts, breakeven) =>
      optionBackstopPlanned(drafts, ctx.qty, breakeven),
    request: (st, idempotencyKey) =>
      optionProtectionRequest({
        p,
        drafts: st.drafts,
        existing: st.existing,
        removed: st.removed,
        breakeven: st.breakeven,
        idempotencyKey,
        ctxOf: ctxOfIn(st.existing),
        priceDp,
      }),
    idempotencyPrefix: 'ops',
    submit,
    isStale: (e) => e instanceof TpslError && e.code === 'protection_stale',
    itemText: optionProtectionItemText,
    // Trailing legs execute at market after firing: switching a card to
    // trailing resets its execution
    normalize: (next) =>
      next.map((r) =>
        r.kind === 'trailing' && r.exec !== 'market'
          ? { ...r, exec: 'market' }
          : r,
      ),
    editor: (st) => ({
      ctx: premiumCtx(ctx),
      base: s.asset,
      quote: s.unit,
      priceDp,
      exactSummaryPrice: true,
      fmtPnl: fmtPnlNum,
      refPrice: liveMark,
      // The reference differs per axis (live premium / the source's price):
      // the red text mustn't call it "现价" (Current price)
      refLabel: t('tpsl-reference-price'),
      ctxOf: ctxOfIn(st.existing),
      refPriceOf,
      // A cross-contract leg's expected PnL would be the underlying's, not
      // this option's (#260)
      hidePnlOf: (r) => !isPremiumAxisSource(r.src),
      factsOf: (r) => {
        const ex = st.existing[r.id];
        if (!ex) return {};
        return {
          anchored: isPremiumAxisSource(ex.src) || ex.refPrice !== undefined,
          triggerDirection: ex.triggerDirection,
          activationPrice: ex.shownActivation,
        };
      },
      kinds: ['fixed', 'trailing'],
      addKinds: ['fixed', 'trailing'],
      // Several fixed on one side = staged; the cap is the schema's
      maxPerSide: PERP_RULES_MAX_STAGES,
      // Trailing stops track from the anchor (#734)
      slTrailsFromEntry: true,
      overAllocation: 'firstCome',
      // Platform legs: the limit cell is a concession %, not an order price
      limitMode: 'offsetPct',
      sources: tpslTriggerSources(),
      // A new card follows the list's source; execution at the option
      // side × kind default (#1631: TP limit + 2%, SL market), and a switch
      // to limit prefills 2%
      newRuleInit: optionNewRuleInit([...st.drafts]),
      limitPrefill: OPTION_LIMIT_OFFSET_PREFILL,
      sideHelp: SIDE_HELP,
      qtyField: closeQty.field,
      qtyAlloc: closeQty.alloc,
      footnote: t('tpsl-option-protection-footnote'),
    }),
    header: (st) => {
      // Opened by a row's cancel: the user tapped "撤销" (Cancel) and got an
      // editor — say what happened to the list and that nothing is sent yet
      const prefilled = Boolean(removeLegIds?.length) && st.removed.length > 0;
      // Decision a of #1492: editing the position's protection takes these
      // legs out of their strategy's propagation — say so before submit
      const detaches = templateBoundOrders(p, st.existing).length > 0;
      if (!prefilled && !detaches) return null;
      return (
        <div className='mb-3 flex flex-col gap-1.5 rounded-md border border-input p-3 text-[11px] text-muted-foreground leading-relaxed'>
          {prefilled ? (
            <span>{t('tpsl-option-protection-removal-prefilled')}</span>
          ) : null}
          {detaches ? (
            <span>{t('tpsl-option-protection-detaches-template')}</span>
          ) : null}
        </div>
      );
    },
    tick: undefined,
  };
  return { adapter, frozen };
}

/** Per-side rule constraints, behind the ? after each side's rule count */
const SIDE_HELP = {
  tp: t('tpsl-tp-side-rules-help'),
  sl: t('tpsl-sl-side-rules-help'),
};

const READ_ONLY_REASON_TEXT: Record<OptionReadOnlyReason, string> = {
  pending: t('tpsl-option-protection-ro-pending'),
  triggered: t('tpsl-option-protection-ro-triggered'),
  plan_pending: t('tpsl-option-protection-ro-plan-pending'),
  source_open: t('tpsl-option-protection-ro-source-open'),
  source_unknown: t('tpsl-option-protection-ro-source-unknown'),
  qty_unknown: t('tpsl-option-protection-ro-qty-unknown'),
  shape_unsupported: t('tpsl-option-protection-ro-shape-unsupported'),
  unreadable: t('tpsl-option-protection-ro-unreadable'),
};

/** "止盈 · 期权标记价 0.065" — what a read-only leg is, in one line */
function legLine(v: ConditionalOrderView): string {
  const side = v.kind === 'tp' ? t('perp-take-profit') : t('perp-stop-loss');
  const kind = v.trailing ? `（${t('tpsl-trailing')}）` : '';
  const src = optionSourceOfTrigger(v.trigger);
  const where = v.trigger
    ? `${src ? optionSourceLabel(src) : v.trigger.source} ${fmtPriceExact(v.trigger.price)}`
    : '—';
  return `${side}${kind} · ${where}`;
}

/**
 * Legs on the position the editor can't take right now, each with why, and
 * the breakeven backstop (#1488, server-managed: it follows whatever the
 * submit leaves). Neither is in the request, so neither is touched.
 */
function ReadOnlyLegs({
  legs,
  backstops,
}: {
  legs: readonly OptionReadOnlyLeg[];
  backstops: readonly ConditionalOrderView[];
}) {
  if (!legs.length && !backstops.length) return null;
  return (
    <div className='mt-3 rounded-md border border-input'>
      <div className='px-2.5 pt-2 text-[11px] text-muted-foreground'>
        {t('tpsl-option-protection-read-only-title')}
      </div>
      {legs.map((l, i) => (
        <div
          key={l.id}
          className={cn(
            'flex flex-col gap-0.5 p-2.5 text-xs',
            i ? 'border-border border-t' : '',
          )}
        >
          <span className='font-mono text-[11px]'>{legLine(l.view)}</span>
          <span className='text-[10.5px] text-faint'>
            {READ_ONLY_REASON_TEXT[l.reason]}
          </span>
        </div>
      ))}
      {backstops.map((b, i) => {
        const armed = backstopArmedPrice(b.trigger?.price);
        return (
          <div
            key={b.id}
            className={cn(
              'flex items-baseline justify-between gap-2 p-2.5 text-xs',
              i || legs.length ? 'border-border border-t' : '',
            )}
          >
            <BackstopName className='font-semibold text-down' />
            <span
              className={cn(
                'text-[11px]',
                armed === undefined ? 'text-faint' : 'font-mono',
              )}
            >
              {backstopStateText(
                armed === undefined
                  ? undefined
                  : t('tpsl-trigger-triggerprice', {
                      triggerPrice: fmtPriceExact(armed),
                    }),
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}
