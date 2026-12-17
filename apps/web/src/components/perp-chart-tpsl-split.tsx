import type { ExchangeId } from '@hoko/schemas';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { PerpPositionTpslDialog } from '@/components/tpsl/perp-position-tpsl-dialog';
import { useSettleWhileBusy } from '@/hooks/use-settle-while-busy';
import { t } from '@/i18n';
import { useActivityTriggerOrders } from '@/lib/activity';
import { type PriceLevel, positionIdentity } from '@/lib/chart-overlays';
import { needsConfirmNow } from '@/lib/confirm-prefs';
import { positionCtxOf } from '@/lib/perp-leg-drafts';
import {
  PerpRequestError,
  usePerpInstrument,
  usePerpPriceGrid,
  useSetPerpProtection,
} from '@/lib/perp-orders';
import {
  breakevenOnOf,
  ladderOnOf,
  type ProtectionSeed,
  protectionRequest,
  seedProtection,
  tpFilledOf,
} from '@/lib/perp-protection-set';
import type { PositionCtx } from '@/lib/position-tpsl-rules';
import { decimalsOf } from '@/lib/price-format';
import { createSnapFeedback } from '@/lib/snap-feedback';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import { snapPriceToTick } from '@/lib/vela/order-lines';
import type { LineActionCallbacks } from '@/lib/vela/perp-vela-chart';
import {
  type ChartPosition,
  dropRefusal,
  positionDragZone,
} from '@/lib/vela/tpsl-drag';
import {
  canSplit,
  planSplit,
  planSplitInto,
  type SplitGrid,
  type SplitPlan,
  tpSplitRatioOf,
} from '@/lib/vela/tpsl-split';
import {
  DRAG_SPLIT_BUTTON,
  decorateSplitButtons,
  decorateSplitsInFlight,
  type SplitDrop,
  type SplitInFlight,
  settleSplits,
  splitBlockedText,
  splitDropTarget,
  splitNeedsEditor,
  splitPreview,
  splitSnapTolerance,
  splitSource,
} from '@/lib/vela/tpsl-split-drag';
import { haptic } from '@/platform';
import { type TpSplitPct, usePerpTpSplitPct } from '@/stores/ui';

type Seed = Pick<ProtectionSeed, 'drafts' | 'existing'>;

/**
 * The plan for a release: a new tier at `trigger`, or the forked share merged
 * into the tier it was dropped on. One function for both the direct submit
 * and the editor's first seeding, so the two can't plan differently
 */
export function planForDrop(args: {
  from: PriceLevel;
  drop: Exclude<SplitDrop, { kind: 'self' }>;
  trigger: string;
  seed: Seed;
  ctx: PositionCtx;
  grid: SplitGrid;
  exchange: string;
  breakevenOn: boolean;
  /** `tpFilledOf` (#1539) */
  tpFilled?: boolean;
  /** Share forked off (the chart setting, `tpSplitRatioOf`) */
  ratio: number;
}): SplitPlan {
  const { from, drop, ...rest } = args;
  return drop.kind === 'merge'
    ? planSplitInto({ ...rest, from, into: drop.into })
    : planSplit({ ...rest, level: from, price: args.trigger });
}

export interface PlanSeed {
  seed: Seed;
  ctx: PositionCtx;
  breakevenOn: boolean;
  /** The breakeven ladder (#2232), sent back like `breakevenOn` */
  ladderOn: boolean;
  /** `tpFilledOf` (#1539) */
  tpFilled: boolean;
}

/**
 * What the chart's TP split / merge hosts (#1431, #1433) plan against: the
 * current protection set per position, seeded from the same conditional-order
 * query the editor reads (absent while that read is incomplete — never plan
 * from a partial state), the lot grid, and the direct submit — the editor's
 * own request (`protectionRequest` + `useSetPerpProtection().mutateAsync`),
 * called from a pointer callback, so StrictMode's remount can't drop it
 * (#1049)
 */
export function useTpslPlanSeeds({
  exchange,
  symbol,
  tick,
  positions,
}: {
  exchange: ExchangeId | undefined;
  symbol: string;
  tick: string | undefined;
  positions: readonly ChartPosition[];
}) {
  const triggers = useActivityTriggerOrders('perp');
  const { priceDp, qtyDp, lotSize } = usePerpPriceGrid(exchange, symbol, tick);
  const minTrade = Number(
    usePerpInstrument(exchange, symbol).data?.minTradeSize,
  );
  const grid: SplitGrid = useMemo(
    () => ({ qtyDp, lotSize, minSize: minTrade > 0 ? minTrade : 0 }),
    [qtyDp, lotSize, minTrade],
  );
  const submit = useSetPerpProtection();

  const seeds = useMemo(() => {
    const out = new Map<string, PlanSeed>();
    if (!triggers.data) return out;
    for (const p of positions) {
      const ctx = positionCtxOf(p);
      const s = seedProtection(p, triggers.data, ctx);
      if (s.missing.length > 0) continue;
      out.set(positionIdentity(p), {
        seed: s,
        ctx,
        breakevenOn: breakevenOnOf(p, triggers.data),
        ladderOn: ladderOnOf(p, triggers.data),
        tpFilled: tpFilledOf(p, triggers.data),
      });
    }
    return out;
  }, [triggers.data, positions]);

  /** Submits a planned set; `failed` on a partial failure / rejection */
  const submitPlan = (
    position: ChartPosition,
    s: PlanSeed,
    plan: Extract<SplitPlan, { kind: 'ok' }>,
    failed: () => void,
  ) => {
    const req = protectionRequest({
      p: position,
      drafts: plan.drafts,
      existing: s.seed.existing,
      removed: plan.removed,
      breakeven: s.breakevenOn,
      ladder: s.ladderOn,
      tpFilled: s.tpFilled,
      // A new key each time: same as the editor, retries rely on the
      // server's CAS against current state, not on key convergence
      idempotencyKey: `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      ctx: s.ctx,
      grid: { qtyDp, lotSize, priceDp },
    });
    submit
      .mutateAsync(req)
      .then((r) => {
        // Partial failure: the mutation already said so; the list is the
        // source of truth
        if (!r.ok) failed();
      })
      .catch((e: unknown) => {
        failed();
        if (e instanceof PerpRequestError && e.code === 'protection_stale') {
          toast.warning(t('perp-chart-tpsl-stale'));
          void triggers.refetch();
        }
      });
  };

  return { triggers, seeds, grid, submitPlan };
}

/**
 * Host side of the TP line's `+TP` drag-out split (#1431, epic #1435).
 * Criteria and copy in lib/vela/tpsl-split-drag.ts; the plan in
 * lib/vela/tpsl-split.ts.
 *
 * The current protection set is seeded here from the same conditional-order
 * query the editor reads (`seedProtection`): the button only shows on a tier
 * `canSplit` accepts against it, and an incomplete read shows no button
 * (never plan from a partial state). Release either submits the planned set
 * directly (`protectionRequest` + `useSetPerpProtection`, the editor's own
 * request) or opens the editor with the plan as its first seeding — the
 * editor re-plans from its own fresh seed, so a refresh in between can't
 * make it submit the stale one. Submitting from the pointer callback (not a
 * submit-on-mount component) keeps it clear of the StrictMode remount that
 * drops `mutate` callbacks (#1049). The drag is desktop only; touch taps get
 * `tapSplit` for the tap-label menu (#1434).
 */
export function useChartTpslSplit({
  exchange,
  symbol,
  tick,
  positions,
  protection,
  stale,
  readOnly,
  always,
  othersBusy,
}: {
  exchange: ExchangeId | undefined;
  symbol: string;
  tick: string | undefined;
  positions: readonly ChartPosition[];
  /** TP/SL lines drawn on the chart (with leg / who / estBasis) */
  protection: readonly PriceLevel[];
  stale: boolean;
  readOnly: boolean;
  /** Line buttons always visible (chart settings, follows the account) */
  always: boolean;
  /**
   * Positions (`positionIdentity`) with a protection change in flight in
   * another host — the drag-amend / drag-merge host (#1049 / #1433). A split
   * planned on top of it would be planned from the state before that change
   * and refused by the server's CAS as `protection_stale`; hide `+TP` (and
   * the tap menu's split) until it settles instead (PR #1444 review)
   */
  othersBusy?: ReadonlySet<string>;
}): {
  decorate: (lines: readonly OrderLineDraw[]) => OrderLineDraw[];
  lineActions: Pick<
    LineActionCallbacks,
    'buttonDrag' | 'buttonTitle' | 'buttonHover' | 'hover'
  >;
  /**
   * The touch tap-label menu's 「拆分止盈」 (#1434): small screens don't drag
   * lines, so the split goes through the editor with the new tier's trigger
   * left empty to type. Not gated on `readOnly` — that flag is the small
   * screen itself, the one place this is for
   */
  tapSplit: { can: (key: string) => boolean; open: (key: string) => void };
  /**
   * Positions this host has a split for — awaiting the editor or in flight:
   * the re-price / merge host withholds dragging their lines (PR #1444
   * review)
   */
  busyWhos: ReadonlySet<string>;
  dialogs: ReactNode;
} {
  const [hovered, setHovered] = useState<string | undefined>();
  const [hoveredButton, setHoveredButton] = useState<string | undefined>();
  const [drag, setDrag] = useState<{
    key: string;
    price: number;
    perPx: number | undefined;
  } | null>(null);
  const [inFlight, setInFlight] = useState<readonly SplitInFlight[]>([]);
  const [opening, setOpening] = useState<{
    from: PriceLevel;
    drop: Exclude<SplitDrop, { kind: 'self' }>;
    trigger: string;
    position: ChartPosition;
    flight: Omit<SplitInFlight, 'since'>;
    /**
     * The ratio at release: the editor re-plans from its own seed later,
     * and must fork the share the preview showed even if the setting is
     * changed meanwhile (another device, via the account sync)
     */
    ratio: number;
  } | null>(null);
  // Split ratio from chart settings (#1432), follows the account
  const splitPct = usePerpTpSplitPct();
  const ratio = tpSplitRatioOf(splitPct);

  const { triggers, seeds, grid, submitPlan } = useTpslPlanSeeds({
    exchange,
    symbol,
    tick,
    positions,
  });

  const protectionRef = useRef(protection);
  protectionRef.current = protection;
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const levelOf = (key: string) =>
    protectionRef.current.find((l) => l.key === key);
  const positionOf = (lv: PriceLevel | undefined) =>
    lv?.who === undefined
      ? undefined
      : positionsRef.current.find((p) => positionIdentity(p) === lv.who);

  const settle = () =>
    setInFlight((prev) =>
      prev.length === 0
        ? prev
        : settleSplits(
            prev,
            protectionRef.current,
            new Set(positionsRef.current.map(positionIdentity)),
            tick,
            Date.now(),
          ),
    );
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads refs; settle whenever the lists change
  useEffect(settle, [protection, positions]);
  useSettleWhileBusy(inFlight.length > 0, settle);

  const canAct = !readOnly && !stale && exchange !== undefined;
  const idle = drag === null && opening === null;
  /** The two sizes of a split of this line, or why not */
  const splitOf = (lv: PriceLevel | undefined) => {
    if (!lv?.who || !exchange) return undefined;
    const s = seeds.get(lv.who);
    if (!s) return undefined;
    const r = canSplit({
      level: lv,
      seed: s.seed,
      ctx: s.ctx,
      grid,
      exchange,
      ratio,
    });
    return r.ok ? r : undefined;
  };
  const busyWho = (who: string | undefined) =>
    inFlight.some((s) => s.who === who) ||
    (who !== undefined && othersBusy?.has(who) === true);
  /** Splittable now, readOnly aside (the drag adds `canAct` on top) */
  const canNow = (key: string) => {
    const lv = protection.find((l) => l.key === key);
    return (
      !stale &&
      idle &&
      !busyWho(lv?.who) &&
      positionOf(lv) !== undefined &&
      splitOf(lv) !== undefined
    );
  };
  const can = (key: string) => canAct && canNow(key);

  /**
   * Positions with a split pending (editor open) or in flight: their TP / SL
   * lines lose `draggable` below, in this same render (the re-price / merge
   * host is decorated before this one), and the panel hands the set to that
   * host for its drag guards — a re-price / merge planned on the state
   * before the split only ends in `protection_stale` (PR #1444 review)
   */
  const busyWhos = useMemo(() => {
    const out = new Set<string>(inFlight.map((s) => s.who));
    if (opening?.from.who) out.add(opening.from.who);
    return out;
  }, [inFlight, opening]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `can` / `splitOf` read the deps listed
  const decorate = useMemo(
    () => (lines: readonly OrderLineDraw[]) => {
      let out = decorateSplitButtons(lines, { hovered, always, can });
      const from = drag
        ? protection.find((l) => l.key === drag.key)
        : undefined;
      const held = positionOf(from);
      const sizes = splitOf(from);
      if (drag && from && held && sizes) {
        const drop = splitDropTarget(
          protection,
          from,
          drag.price,
          splitSnapTolerance(tick, drag.perPx),
        );
        const { preview, fromLabel } = splitPreview({
          from,
          price: drag.price,
          forked: Number(sizes.forked),
          rest: Number(sizes.rest),
          drop: drop.kind === 'self' ? { kind: 'new' } : drop,
          position: held,
          tick,
        });
        const zone = positionDragZone(held, 'tp', splitSource(from));
        out = out.map((l) =>
          l.key === from.key ? { ...l, label: fromLabel } : l,
        );
        if (drop.kind !== 'self')
          out.push({ ...preview, ...(zone ? { zone } : {}) });
      } else if (hoveredButton && idle) {
        // Hovering `+TP`: shade where a new tier may go on its line
        const lv = protection.find((l) => l.key === hoveredButton);
        const p = positionOf(lv);
        const zone =
          p && lv ? positionDragZone(p, 'tp', splitSource(lv)) : undefined;
        if (zone)
          out = out.map((l) => (l.key === hoveredButton ? { ...l, zone } : l));
      }
      if (busyWhos.size > 0) {
        out = out.map((l) => {
          if (!l.draggable || (l.kind !== 'tp' && l.kind !== 'sl')) return l;
          const who = protection.find((x) => x.key === l.key)?.who;
          return who !== undefined && busyWhos.has(who)
            ? { ...l, draggable: false }
            : l;
        });
      }
      return decorateSplitsInFlight(out, inFlight, tick);
    },
    [
      hovered,
      hoveredButton,
      always,
      drag,
      protection,
      seeds,
      grid,
      inFlight,
      tick,
      canAct,
      idle,
      exchange,
      ratio,
      othersBusy,
      busyWhos,
    ],
  );

  const forget = (f: Omit<SplitInFlight, 'since'>) =>
    setInFlight((prev) => prev.filter((s) => s.from.key !== f.from.key));
  const land = (f: Omit<SplitInFlight, 'since'>) =>
    setInFlight((prev) => [
      ...prev.filter((s) => s.from.key !== f.from.key),
      { ...f, since: Date.now() },
    ]);

  const submitDirect = (
    position: ChartPosition,
    s: PlanSeed,
    plan: Extract<SplitPlan, { kind: 'ok' }>,
    flight: Omit<SplitInFlight, 'since'>,
  ) => {
    land(flight);
    submitPlan(position, s, plan, () => forget(flight));
  };

  const snap = (price: number) =>
    Number.isFinite(price) ? snapPriceToTick(price, tick) : undefined;
  /** A tap as the `+TP` drag snaps onto another tier (#2340) */
  const snapTap = useMemo(() => createSnapFeedback(() => haptic('snap')), []);
  /** The tier a `+TP` drag from `key` at `px` would merge into */
  const mergeTargetOf = (key: string, px: number, perPx?: number) => {
    const from = levelOf(key);
    if (!from) return undefined;
    const drop = splitDropTarget(
      protectionRef.current,
      from,
      px,
      splitSnapTolerance(tick, perPx),
    );
    return drop.kind === 'merge' ? drop.into.key : undefined;
  };

  const lineActions = {
    buttonDrag: {
      can: (key: string, id: string) => id === DRAG_SPLIT_BUTTON && can(key),
      move: (key: string, id: string, price: number, perPx?: number) => {
        if (id !== DRAG_SPLIT_BUTTON) return;
        const px = snap(price);
        if (px === undefined) return;
        setDrag({ key, price: px, perPx });
        snapTap.at(mergeTargetOf(key, px, perPx));
      },
      /** Esc mid-drag: the preview goes, nothing opens, no hint */
      cancel: () => {
        snapTap.reset();
        setDrag(null);
      },
      end: (key: string, id: string, price: number, perPx?: number) => {
        snapTap.reset();
        setDrag(null);
        if (id !== DRAG_SPLIT_BUTTON) return;
        if (Number.isNaN(price)) {
          toast.info(splitTitle(splitPct));
          return;
        }
        const from = levelOf(key);
        const position = positionOf(from);
        const px = snap(price);
        if (!from?.who || !position || px === undefined || !exchange) return;
        const s = seeds.get(from.who);
        if (!s) {
          toast.warning(t('perp-chart-tpsl-loading'));
          return;
        }
        const why = dropRefusal(position, 'tp', px, splitSource(from));
        if (why) {
          toast.warning(why);
          return;
        }
        const drop = splitDropTarget(
          protectionRef.current,
          from,
          px,
          splitSnapTolerance(tick, perPx),
        );
        // Dropped back on its own line: nothing to do
        if (drop.kind === 'self') return;
        const trigger = px.toFixed(decimalsOf(tick));
        const plan = planForDrop({
          from,
          drop,
          trigger,
          seed: s.seed,
          ctx: s.ctx,
          grid,
          exchange,
          breakevenOn: s.breakevenOn,
          tpFilled: s.tpFilled,
          ratio,
        });
        if (plan.kind === 'blocked') {
          toast.warning(splitBlockedText(plan.reason));
          return;
        }
        const posQty = from.estBasis?.positionQuantity ?? s.ctx.qty;
        const intoQty =
          drop.kind === 'merge' ? drop.into.estBasis?.quantity : undefined;
        const flight: Omit<SplitInFlight, 'since'> = {
          who: from.who,
          from: {
            key: from.key,
            qty: from.estBasis?.quantity,
            price: from.price,
          },
          // A whole-position tier absorbing the share doesn't change size:
          // nothing to wait for on it
          ...(drop.kind === 'merge' &&
          !(intoQty !== undefined && intoQty >= posQty - 1e-12)
            ? {
                into: {
                  key: drop.into.key,
                  qty: intoQty,
                  price: drop.into.price,
                },
              }
            : {}),
          ...(drop.kind === 'new' ? { price: px } : {}),
          before: protectionRef.current
            .filter((l) => l.who === from.who && l.kind === 'tp')
            .map((l) => l.key),
        };
        // Read at the moment of release (in the callback, not during render)
        if (splitNeedsEditor(plan, needsConfirmNow('drag-tpsl'))) {
          setOpening({ from, drop, trigger, position, flight, ratio });
          return;
        }
        submitDirect(position, s, plan, flight);
      },
    },
    buttonTitle: (_key: string, id: string) =>
      id === DRAG_SPLIT_BUTTON ? splitTitle(splitPct) : undefined,
    buttonHover: (key: string | undefined, id: string | undefined) =>
      setHoveredButton(
        key !== undefined && id === DRAG_SPLIT_BUTTON ? key : undefined,
      ),
    hover: (key: string | undefined) =>
      setHovered(key?.startsWith('tp:') ? key : undefined),
  } satisfies Pick<
    LineActionCallbacks,
    'buttonDrag' | 'buttonTitle' | 'buttonHover' | 'hover'
  >;

  const tapSplit = {
    can: canNow,
    open: (key: string) => {
      const from = levelOf(key);
      const position = positionOf(from);
      if (!from?.who || !position || !exchange) return;
      const s = seeds.get(from.who);
      if (!s) {
        toast.warning(t('perp-chart-tpsl-loading'));
        return;
      }
      // Checked against the same seed the editor will re-plan from: a tier
      // that can't be split any more says why instead of opening the editor
      // unchanged
      const plan = planSplit({
        level: from,
        seed: s.seed,
        price: '',
        ratio,
        ctx: s.ctx,
        grid,
        exchange,
        breakevenOn: s.breakevenOn,
        tpFilled: s.tpFilled,
      });
      if (plan.kind === 'blocked') {
        toast.warning(splitBlockedText(plan.reason));
        return;
      }
      setOpening({
        from,
        drop: { kind: 'new' },
        // Typed by the user in the editor; the editor's completeness check
        // blocks submitting it empty
        trigger: '',
        position,
        // No new price to look for: settles once the original tier's size
        // changes (or 20s)
        flight: {
          who: from.who,
          from: {
            key: from.key,
            qty: from.estBasis?.quantity,
            price: from.price,
          },
          before: protectionRef.current
            .filter((l) => l.who === from.who && l.kind === 'tp')
            .map((l) => l.key),
        },
        ratio,
      });
    },
  };

  // The position vanished while the editor is open: close it and say so
  const openingGone =
    opening !== null &&
    !positions.some((p) => positionIdentity(p) === opening.from.who);
  useEffect(() => {
    if (!openingGone) return;
    setOpening(null);
    toast.info(t('perp-chart-position-gone'));
  }, [openingGone]);

  let dialogs: ReactNode = null;
  if (opening && exchange) {
    const { from, drop, trigger, position, flight } = opening;
    const openedRatio = opening.ratio;
    const current =
      positions.find((p) => positionIdentity(p) === from.who) ?? position;
    dialogs = (
      <PerpPositionTpslDialog
        key={`split:${from.key}:${trigger}`}
        position={current}
        exchange={exchange}
        tick={tick}
        // Re-planned from the editor's own seed; `undefined` (the tier is
        // gone / can't be split any more) opens it as is
        plan={(seed) => {
          const ctx = positionCtxOf(current);
          const plan = planForDrop({
            from,
            drop,
            trigger,
            seed,
            ctx,
            grid,
            exchange,
            breakevenOn: breakevenOnOf(current, triggers.data),
            tpFilled: tpFilledOf(current, triggers.data),
            ratio: openedRatio,
          });
          return plan.kind === 'ok'
            ? { drafts: plan.drafts, removed: plan.removed }
            : undefined;
        }}
        onApplied={() => land(flight)}
        onClose={() => setOpening(null)}
      />
    );
  }

  return { decorate, lineActions, tapSplit, busyWhos, dialogs };
}

/** The percent as chosen (33 reads `33%`, though the math uses a third) */
function splitTitle(pct: TpSplitPct): string {
  return t('perp-chart-split-title', { v0: `${pct}%` });
}
