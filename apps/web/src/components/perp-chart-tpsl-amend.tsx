import type { ExchangeId, PerpPanelPosition } from '@hoko/schemas';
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
  usePerpPriceGrid,
  useSetPerpProtection,
} from '@/lib/perp-orders';
import {
  breakevenOnOf,
  ladderOnOf,
  protectionRequest,
  seedProtection,
  tpFilledOf,
} from '@/lib/perp-protection-set';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import { createSnapFeedback } from '@/lib/snap-feedback';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import { snapPriceToTick } from '@/lib/vela/order-lines';
import {
  amendedLinePrice,
  amendMergeTarget,
  decorateMergesInFlight,
  decorateTpslDrag,
  dragLockReason,
  floorHeldDropText,
  planLegAmend,
  sentTriggerOf,
  settleTpslAmends,
  type TpslLineUi,
  tpslDraggable,
} from '@/lib/vela/tpsl-amend';
import { type ChartPosition, dropRefusal } from '@/lib/vela/tpsl-drag';
import { planMerge } from '@/lib/vela/tpsl-split';
import {
  mergeIntoText,
  type SplitInFlight,
  settleSplits,
  splitBlockedText,
  splitNeedsEditor,
} from '@/lib/vela/tpsl-split-drag';
import { haptic } from '@/platform';
import { ModalSheet } from './modal-sheet';
import { useTpslPlanSeeds } from './perp-chart-tpsl-split';

/**
 * Host side of dragging an existing TP/SL line to change its trigger price
 * (#1049, epic #1041). Criteria in lib/vela/tpsl-amend.ts.
 *
 * Releasing opens the position's TP/SL dialog (protection-set editor) with
 * the leg's new trigger price filled in (`amend`); all three carriers are
 * amended in this one dialog, and the server dispatches by carrier — no new
 * amend path. When #1039's "拖动后直接改" (Amend directly after drag)
 * (`drag-amend`, the same setting as order lines) is off, no dialog is
 * shown and the same request is submitted directly. Accepted ≠ effective:
 * after submit the line reads "改单中…" (Amending…) and stays at the new
 * price until the original line disappears or 20s times out. Desktop only.
 *
 * Merge (#1433, epic #1435): a TP line released on another TP tier of the
 * same position (within the `+TP` drop's snap range) merges into it —
 * `planMerge` (from = the dragged tier, into = the target). Always asked
 * first (`ChartTpslMergeAsk`: merge / re-price only / discard, PR #1444
 * review); a merge then opens the editor only when the plan forces it
 * (exchange leg replaced, Bitget pair, breakeven lost), otherwise it's
 * submitted directly. In flight: the dragged tier "撤单中…"
 * (Canceling…), the target "改单中…" (Amending…), settled like a split.
 */
export function useChartTpslAmend({
  exchange,
  symbol,
  tick,
  positions,
  protection,
  stale,
  readOnly,
  othersBusy,
}: {
  exchange: ExchangeId | undefined;
  symbol: string;
  tick: string | undefined;
  positions: readonly ChartPosition[];
  /** TP/SL lines drawn on the chart (with leg / who / dragLock) */
  protection: readonly PriceLevel[];
  stale: boolean;
  readOnly: boolean;
  /**
   * Whether the `+TP` host (#1431) has a split of this position pending / in
   * flight: a drag of its lines does nothing until it settles (PR #1444
   * review). Read at event time; the split host itself withholds
   * `draggable` on those lines in the same render
   */
  othersBusy?: (who: string) => boolean;
}): {
  decorate: (lines: readonly OrderLineDraw[]) => OrderLineDraw[];
  drag: {
    start: (key: string) => void;
    move: (key: string, price: number, perPx?: number) => void;
    end: (key: string, price: number, perPx?: number) => void;
  };
  lineTitle: (key: string) => string | undefined;
  /**
   * Double-clicking a price tag opens this position's protection-set editor
   * (2026-10-17; the editor has no parameter to focus a single leg, so it
   * opens the whole set)
   */
  openEditor: { can: (key: string) => boolean; open: (key: string) => void };
  /**
   * The tap-label menu's "修改" (Edit) on a TP/SL line (2026-11-13): the
   * same editor as the double-click, for touch (phones and iPad). Doesn't
   * look at `readOnly` — that is exactly the small screen — but does wait
   * while a re-price / merge / split of the position is pending or in
   * flight: the editor would seed from the state before it lands and end in
   * `protection_stale` (one protection change per position, PR #1444 review)
   */
  tapEdit: { can: (key: string) => boolean; open: (key: string) => void };
  /**
   * Move a leg to `price` as if dragged there ("保本止损" (Break-even stop),
   * #2527), whatever `drag-amend` says: `direct` = the caller's own dialog
   * was the confirmation, `editor` = open the editor with the trigger filled
   * in. Like `tapEdit`, doesn't look at `readOnly`. Returns false when not
   * taken (another change is open here, the line is gone): the caller's
   * dialog has to say so, nothing here will
   */
  moveTo: (key: string, price: number, how: 'direct' | 'editor') => boolean;
  /** Positions this host has a change pending / in flight for */
  busyWhos: ReadonlySet<string>;
  dialogs: ReactNode;
} {
  const [ui, setUi] = useState<ReadonlyMap<string, TpslLineUi>>(
    () => new Map(),
  );
  /**
   * The line awaiting user confirmation after release / being submitted
   * confirm-free (the line stays at the new price)
   */
  const [opening, setOpening] = useState<{
    key: string;
    price: number;
    trigger: string;
    direct: boolean;
    /**
     * Already submitted: the line then disappearing from the list means the
     * amend landed (the key includes the price), not "leg gone". The
     * protection list refresh (cache invalidated on mutation success) can
     * arrive before the mutation callback; without this bit, success would
     * pop an extra "这条止盈止损已经不在了" (This TP/SL no longer exists)
     * (observed)
     */
    submitted?: boolean;
    /**
     * Snapshot of the leg and position at release: once the list refreshes
     * after submit, the original line (key includes the price) can't be
     * found; if the dialog / submit component rendered from a live lookup,
     * it would unmount while the request is in flight, and the mutation
     * callbacks (failure snap-back, stale notice, onClose) would be lost
     */
    level: PriceLevel;
    position: ChartPosition;
  } | null>(null);
  /** A tap as the dragged TP line snaps onto another tier (#2340) */
  const snapTap = useMemo(() => createSnapFeedback(() => haptic('snap')), []);
  const protectionRef = useRef(protection);
  protectionRef.current = protection;
  const levelOf = (key: string) =>
    protectionRef.current.find((l) => l.key === key);
  const positionOf = (lv: PriceLevel | undefined) =>
    lv?.who === undefined
      ? undefined
      : positions.find((p) => positionIdentity(p) === lv.who);

  // ---- Merge onto another tier (#1433) ----
  const { triggers, seeds, grid, submitPlan } = useTpslPlanSeeds({
    exchange,
    symbol,
    tick,
    positions,
  });
  const [merges, setMerges] = useState<readonly SplitInFlight[]>([]);
  /** Merge awaiting the editor (the dragged line waits on the target) */
  const [merging, setMerging] = useState<{
    from: PriceLevel;
    into: PriceLevel;
    position: ChartPosition;
    flight: Omit<SplitInFlight, 'since'>;
  } | null>(null);
  /**
   * Released on another tier, asking merge / re-price only / discard (PR
   * #1444 review); `price` is where it was released (snapped to the tick)
   */
  const [mergeAsk, setMergeAsk] = useState<{
    key: string;
    from: PriceLevel;
    into: PriceLevel;
    position: ChartPosition;
    price: number;
  } | null>(null);
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const settleMerges = () =>
    setMerges((prev) =>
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
  useEffect(settleMerges, [protection, positions]);
  useSettleWhileBusy(merges.length > 0, settleMerges);
  const landMerge = (f: Omit<SplitInFlight, 'since'>) =>
    setMerges((prev) => [
      ...prev.filter((m) => m.from.key !== f.from.key),
      { ...f, since: Date.now() },
    ]);
  const forgetMerge = (f: Omit<SplitInFlight, 'since'>) =>
    setMerges((prev) => prev.filter((m) => m.from.key !== f.from.key));

  useEffect(() => {
    setUi((prev) => settleTpslAmends(prev, protection, Date.now()));
  }, [protection]);
  const busy = [...ui.values()].some((u) => u.phase === 'amending');
  useSettleWhileBusy(busy, () =>
    setUi((prev) => settleTpslAmends(prev, protectionRef.current, Date.now())),
  );

  /**
   * Positions with a re-price / merge from this host awaiting the editor or
   * in flight: the `+TP` split host hides its button for them (PR #1444
   * review — planning a split on the state before this lands only ends in
   * `protection_stale`)
   */
  const busyWhos = useMemo(() => {
    const out = new Set<string>();
    for (const m of merges) out.add(m.who);
    if (merging?.from.who) out.add(merging.from.who);
    if (mergeAsk?.from.who) out.add(mergeAsk.from.who);
    if (opening?.level.who) out.add(opening.level.who);
    for (const [key, u] of ui) {
      if (u.phase !== 'amending') continue;
      const who = protection.find((l) => l.key === key)?.who;
      if (who) out.add(who);
    }
    return out;
  }, [merges, merging, mergeAsk, opening, ui, protection]);

  const canAct = !readOnly && !stale && exchange !== undefined;
  const decorate = useMemo(
    () => (lines: readonly OrderLineDraw[]) =>
      decorateMergesInFlight(
        decorateTpslDrag(lines, {
          levels: protection,
          ui,
          canAct:
            canAct && opening === null && merging === null && mergeAsk === null,
          tick,
        }).map((l) =>
          // A re-price / merge of this position in flight: its other lines
          // wait too — one protection change per position at a time; a
          // second one planned on the state before the first lands only
          // ends in `protection_stale` (PR #1444 review, as for splits)
          l.draggable &&
          busyWhos.size > 0 &&
          busyWhos.has(protection.find((x) => x.key === l.key)?.who ?? '')
            ? { ...l, draggable: false }
            : l,
        ),
        merges,
        tick,
      ),
    [
      protection,
      ui,
      canAct,
      opening,
      merging,
      mergeAsk,
      merges,
      tick,
      busyWhos,
    ],
  );

  const set = (key: string, u: TpslLineUi | undefined) =>
    setUi((prev) => {
      const next = new Map(prev);
      if (u) next.set(key, u);
      else next.delete(key);
      return next;
    });

  /** The merge planned from the current seed, or undefined (toasted why) */
  const planMergeNow = (from: PriceLevel, into: PriceLevel) => {
    const s = from.who === undefined ? undefined : seeds.get(from.who);
    if (!s || !exchange || !from.who) {
      toast.warning(t('perp-chart-tpsl-loading'));
      return undefined;
    }
    const plan = planMerge({
      from,
      into,
      seed: s.seed,
      ctx: s.ctx,
      grid,
      exchange,
      breakevenOn: s.breakevenOn,
      tpFilled: s.tpFilled,
    });
    if (plan.kind === 'blocked') {
      toast.warning(splitBlockedText(plan.reason));
      return undefined;
    }
    return { s, plan, who: from.who, exchange };
  };

  /**
   * Released on another tier (#1433): **always ask first** (PR #1444
   * review, user decision 2026-11-10). The snap range is 6px, so on a
   * zoomed-out chart a plain re-price lands on a neighbouring tier easily;
   * a merge cancels an order, so it never goes out on the drag alone,
   * whatever `drag-amend` says. The dialog offers merge / re-price only /
   * discard (`ChartTpslMergeAsk`). A plan that can't merge says why and
   * snaps back without asking
   */
  const askMerge = (
    key: string,
    from: PriceLevel,
    into: PriceLevel,
    held: ChartPosition,
    price: number,
    perPx: number | undefined,
  ) => {
    if (!planMergeNow(from, into)) {
      set(key, undefined);
      return;
    }
    // The dragged line keeps showing the merge while the dialog is open
    set(key, { phase: 'dragging', price: into.price, perPx });
    setMergeAsk({ key, from, into, position: held, price });
  };

  /**
   * Merge chosen in the dialog: re-planned from the current seed; the editor
   * only when the plan forces it (exchange leg replaced, Bitget pair,
   * breakeven lost) — the dialog was the confirmation
   */
  const mergeOnto = (
    key: string,
    from: PriceLevel,
    into: PriceLevel,
    held: ChartPosition,
  ) => {
    const planned = planMergeNow(from, into);
    if (!planned) {
      set(key, undefined);
      return;
    }
    const { s, plan } = planned;
    const posQty = into.estBasis?.positionQuantity ?? s.ctx.qty;
    const intoQty = into.estBasis?.quantity;
    const flight: Omit<SplitInFlight, 'since'> = {
      who: planned.who,
      from: { key: from.key, qty: from.estBasis?.quantity, price: from.price },
      // A whole-position tier absorbing it doesn't change size: nothing to
      // wait for on it (same as the `+TP` drop)
      ...(intoQty !== undefined && intoQty >= posQty - 1e-12
        ? {}
        : { into: { key: into.key, qty: intoQty, price: into.price } }),
      before: [],
    };
    if (splitNeedsEditor(plan, false)) {
      // The dragged line keeps showing the merge while the editor is open
      setMerging({ from, into, position: held, flight });
      return;
    }
    set(key, undefined);
    landMerge(flight);
    submitPlan(held, s, plan, () => forgetMerge(flight));
  };

  /**
   * Plain re-price of `lv` to `px` (#1049): the editor when `drag-amend`
   * confirms, else submitted directly. `how` overrides that setting:
   * `direct` = the user already chose it in a dialog (merge, break-even
   * stop), no second confirmation; `editor` = always the editor
   */
  const reprice = (
    key: string,
    lv: PriceLevel,
    held: ChartPosition,
    px: number,
    how?: 'direct' | 'editor',
  ) => {
    if (!lv.leg) {
      set(key, undefined);
      return;
    }
    // Judged on this leg's own trigger track (#1630); mark when the line
    // doesn't say, the reference before
    const why = dropRefusal(held, lv.leg.side, px, lv.source ?? 'mark');
    if (why) {
      toast.warning(why);
      set(key, undefined);
      return;
    }
    set(key, { phase: 'dragging', price: px });
    setOpening({
      key,
      level: lv,
      position: held,
      price: px,
      trigger: px.toFixed(decimalsOf(tick)),
      // Read at the moment of release (in the callback, not during render)
      direct: how ? how === 'direct' : !needsConfirmNow('drag-amend'),
    });
  };

  /**
   * A split of this line's position in flight in the `+TP` host: decorate
   * already withholds `draggable`; this covers a grab racing the split's
   * start — the drag does nothing and the line snaps back
   */
  const splitBusy = (key: string) => {
    const who = levelOf(key)?.who;
    return (
      who !== undefined && (othersBusy?.(who) === true || busyWhos.has(who))
    );
  };
  const drag = {
    start: (key: string) => {
      snapTap.reset();
      if (splitBusy(key)) return;
      const lv = levelOf(key);
      if (lv) set(key, { phase: 'dragging', price: lv.price });
    },
    move: (key: string, raw: number, perPx?: number) => {
      if (splitBusy(key)) return;
      const px = snapPriceToTick(raw, tick);
      if (px === undefined) return;
      set(key, { phase: 'dragging', price: px, perPx });
      const lv = levelOf(key);
      snapTap.at(
        lv
          ? amendMergeTarget(protectionRef.current, lv, px, tick, perPx)?.key
          : undefined,
      );
    },
    end: (key: string, raw: number, perPx?: number) => {
      snapTap.reset();
      if (splitBusy(key)) {
        set(key, undefined);
        return;
      }
      const lv = levelOf(key);
      const px = Number.isFinite(raw) ? snapPriceToTick(raw, tick) : undefined;
      const position = positionOf(lv);
      const into =
        lv && position && px !== undefined
          ? amendMergeTarget(protectionRef.current, lv, px, tick, perPx)
          : undefined;
      if (lv && position && into && px !== undefined) {
        askMerge(key, lv, into, position, px, perPx);
        return;
      }
      // Barely moved / same price after snapping / line or position gone:
      // snap back
      if (!lv?.leg || !position || px === undefined || px === lv.price) {
        set(key, undefined);
        return;
      }
      reprice(key, lv, position, px);
    },
  };

  /**
   * Editor opened by double-clicking a price tag: view only, no repricing
   * (no `amend`); submit goes through the editor's own path
   */
  const [editing, setEditing] = useState<PerpPanelPosition | null>(null);
  const openEditor = {
    can: (key: string) =>
      canAct &&
      opening === null &&
      merging === null &&
      mergeAsk === null &&
      editing === null &&
      positionOf(levelOf(key)) !== undefined,
    open: (key: string) => {
      const position = positionOf(levelOf(key));
      if (position && canAct) setEditing(position);
    },
  };
  const canTapEdit = (key: string) => {
    const lv = levelOf(key);
    return (
      !stale &&
      exchange !== undefined &&
      opening === null &&
      merging === null &&
      mergeAsk === null &&
      editing === null &&
      lv?.who !== undefined &&
      !busyWhos.has(lv.who) &&
      othersBusy?.(lv.who) !== true &&
      positionOf(lv) !== undefined
    );
  };
  const tapEdit = {
    can: canTapEdit,
    open: (key: string) => {
      const position = positionOf(levelOf(key));
      if (position && canTapEdit(key)) setEditing(position);
    },
  };
  const moveTo = (key: string, price: number, how: 'direct' | 'editor') => {
    const lv = levelOf(key);
    const held = positionOf(lv);
    // The same gate as the menu's "修改" (Edit): one change at a time
    if (!lv?.leg || !held || !canTapEdit(key)) return false;
    reprice(key, lv, held, price, how);
    return true;
  };
  // The position vanished while the editor is open: close it (same as the
  // drag branch)
  const editingGone =
    editing !== null &&
    !positions.some((p) => positionIdentity(p) === positionIdentity(editing));
  useEffect(() => {
    if (editingGone) setEditing(null);
  }, [editingGone]);

  const lineTitle = (key: string) => {
    const lv = levelOf(key);
    return lv && !tpslDraggable(lv) ? dragLockReason(lv) : undefined;
  };

  const level = opening ? levelOf(opening.key) : undefined;
  const position = positionOf(level);
  // The leg / position vanished while awaiting confirmation: close, snap the
  // line back
  useEffect(() => {
    if (!opening || opening.submitted || (level && position)) return;
    const gone = opening.key;
    setUi((prev) => {
      if (!prev.has(gone)) return prev;
      const next = new Map(prev);
      next.delete(gone);
      return next;
    });
    setOpening(null);
    toast.info(t('perp-chart-tpsl-gone'));
  }, [opening, level, position]);

  /**
   * `price` = where the line will sit once the amend lands
   * (`amendedLinePrice`, #1511): a stop dropped past the breakeven floor
   * stays on the floor, and when that is where the line already is there's
   * nothing to wait for — the line stays put (the hint said why)
   */
  const markAmending = (key: string, price: number, from: number) => {
    if (price === from) set(key, undefined);
    else set(key, { phase: 'amending', price, since: Date.now() });
    setOpening((o) => (o && o.key === key ? { ...o, submitted: true } : o));
  };
  /**
   * Closed without submitting (or submit failed): snap back the line still
   * in "dragging"
   */
  const closeOpening = (key: string) => {
    setUi((prev) => {
      if (prev.get(key)?.phase !== 'dragging') return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    setOpening(null);
  };

  // The position vanished while the merge editor / merge question is open:
  // close it, say so
  const mergingGone =
    merging !== null &&
    !positions.some((p) => positionIdentity(p) === merging.from.who);
  const askGone =
    mergeAsk !== null &&
    !positions.some((p) => positionIdentity(p) === mergeAsk.from.who);
  useEffect(() => {
    if (mergingGone && merging) {
      set(merging.from.key, undefined);
      setMerging(null);
      toast.info(t('perp-chart-position-gone'));
    }
    if (askGone && mergeAsk) {
      set(mergeAsk.key, undefined);
      setMergeAsk(null);
      toast.info(t('perp-chart-position-gone'));
    }
  });

  let dialogs: ReactNode = null;
  // After submit, render from the snapshot (see the comment on
  // opening.level); before submit, from the live lookup — if that line is
  // gone, the effect above closes it
  const shownLevel = opening?.submitted ? opening.level : level;
  const shownPosition = opening?.submitted ? opening.position : position;
  const shownLeg = shownLevel?.leg;
  if (opening && shownLevel && shownLeg && shownPosition && exchange) {
    const { key, price, trigger } = opening;
    dialogs = opening.direct ? (
      <ChartTpslAmend
        key={`${key}:${trigger}`}
        level={shownLevel}
        position={shownPosition}
        exchange={exchange}
        tick={tick}
        trigger={trigger}
        onSubmitted={() => {
          // No dialog on this path: the floor hint (#1511) goes in a toast
          const held = floorHeldDropText(shownLevel, price, tick);
          if (held) toast.info(held);
          markAmending(
            key,
            amendedLinePrice(shownLevel, price),
            shownLevel.price,
          );
        }}
        onFailed={() => set(key, undefined)}
        onClose={() => closeOpening(key)}
      />
    ) : (
      <PerpPositionTpslDialog
        key={`${key}:${trigger}`}
        position={shownPosition}
        exchange={exchange}
        tick={tick}
        amend={{ leg: shownLeg, trigger }}
        // Wait at what the editor sent for this leg: the user may have put
        // the trigger back or removed the leg there
        onApplied={(req) => {
          const sent = sentTriggerOf(req, shownLeg);
          if (sent !== undefined && Number(sent) !== shownLevel.price)
            markAmending(
              key,
              amendedLinePrice(shownLevel, Number(sent)),
              shownLevel.price,
            );
          else set(key, undefined);
        }}
        onClose={() => closeOpening(key)}
      />
    );
  }

  if (!dialogs && mergeAsk) {
    const { key, from, into, position: held, price } = mergeAsk;
    dialogs = (
      <ChartTpslMergeAsk
        from={from}
        into={into}
        price={price}
        tick={tick}
        onMerge={() => {
          setMergeAsk(null);
          mergeOnto(key, from, into, held);
        }}
        onReprice={() => {
          setMergeAsk(null);
          reprice(key, from, held, price, 'direct');
        }}
        onDiscard={() => {
          setMergeAsk(null);
          set(key, undefined);
        }}
      />
    );
  }

  if (!dialogs && merging && exchange) {
    const { from, into, position: was, flight } = merging;
    const current =
      positions.find((p) => positionIdentity(p) === from.who) ?? was;
    const closeMerge = () => {
      set(from.key, undefined);
      setMerging(null);
    };
    dialogs = (
      <PerpPositionTpslDialog
        key={`merge:${from.key}:${into.key}`}
        position={current}
        exchange={exchange}
        tick={tick}
        // Re-planned from the editor's own seed; `undefined` (a tier gone /
        // can't merge any more) opens it as is
        plan={(seed) => {
          const plan = planMerge({
            from,
            into,
            seed,
            ctx: positionCtxOf(current),
            grid,
            exchange,
            breakevenOn: breakevenOnOf(current, triggers.data),
            tpFilled: tpFilledOf(current, triggers.data),
          });
          return plan.kind === 'ok'
            ? { drafts: plan.drafts, removed: plan.removed }
            : undefined;
        }}
        onApplied={() => {
          set(from.key, undefined);
          landMerge(flight);
        }}
        onClose={closeMerge}
      />
    );
  }

  if (!dialogs && editing && exchange) {
    const current =
      positions.find(
        (p) => positionIdentity(p) === positionIdentity(editing),
      ) ?? editing;
    dialogs = (
      <PerpPositionTpslDialog
        position={current}
        exchange={exchange}
        tick={tick}
        onClose={() => setEditing(null)}
      />
    );
  }

  return {
    decorate,
    drag,
    lineTitle,
    openEditor,
    tapEdit,
    moveTo,
    busyWhos,
    dialogs,
  };
}

/**
 * Confirm-free (#1039 "拖动后直接改" (Amend directly after drag) off): read
 * the current protection set, change this leg's trigger price, submit —
 * the same request the editor sends on "确认" (Confirm). Renders nothing;
 * if the read is incomplete, refresh once (same as the editor), and give
 * up and snap back if still incomplete after 10s.
 */
function ChartTpslAmend({
  level,
  position,
  exchange,
  tick,
  trigger,
  onSubmitted,
  onFailed,
  onClose,
}: {
  level: PriceLevel;
  position: ChartPosition;
  exchange: ExchangeId;
  tick: string | undefined;
  trigger: string;
  onSubmitted: () => void;
  onFailed: () => void;
  onClose: () => void;
}) {
  const triggers = useActivityTriggerOrders('perp');
  const { priceDp, qtyDp, lotSize } = usePerpPriceGrid(
    exchange,
    position.ref.symbol,
    tick,
  );
  const submit = useSetPerpProtection();
  const ctx = useMemo(() => positionCtxOf(position), [position]);
  const seed = useMemo(
    () =>
      triggers.data ? seedProtection(position, triggers.data, ctx) : undefined,
    [triggers.data, position, ctx],
  );
  const missing = seed !== undefined && seed.missing.length > 0;
  const refetched = useRef(false);
  useEffect(() => {
    if (!missing || refetched.current) return;
    refetched.current = true;
    void triggers.refetch();
  }, [missing, triggers]);

  const fired = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const id = setTimeout(() => {
      if (fired.current) return;
      fired.current = true;
      toast.warning(t('perp-chart-tpsl-loading'));
      closeRef.current();
    }, 10_000);
    return () => clearTimeout(id);
  }, []);

  useEffect(() => {
    if (fired.current || !seed || missing || !level.leg) return;
    fired.current = true;
    const plan = planLegAmend({ seed, leg: level.leg, trigger, ctx });
    if (plan.kind !== 'ok') {
      if (plan.kind === 'not_found') toast.info(t('perp-chart-tpsl-gone'));
      onClose();
      return;
    }
    // Seed "保本" (Breakeven) from the platform stop-loss in place (same as
    // the editor): leaving it out would turn off active breakeven
    const breakevenOn = breakevenOnOf(position, triggers.data);
    const req = protectionRequest({
      p: position,
      drafts: plan.drafts,
      existing: seed.existing,
      removed: [],
      breakeven: breakevenOn,
      ladder: ladderOnOf(position, triggers.data),
      tpFilled: tpFilledOf(position, triggers.data),
      // A new key each time: same as the editor, retries rely on the
      // server's CAS against current state, not on key convergence
      idempotencyKey: `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      ctx,
      grid: { qtyDp, lotSize, priceDp },
    });
    onSubmitted();
    // mutateAsync rather than mutate's callbacks: this component submits on
    // mount, and dev StrictMode simulates an unmount / remount after the
    // first effect; `mutate(req, { onSuccess })` callbacks are dropped by
    // react-query with that unmount — observed: the line was amended but the
    // host kept thinking it was submitting, and afterwards no TP/SL line
    // could be dragged. A promise doesn't follow the component lifecycle
    submit
      .mutateAsync(req)
      .then((r) => {
        // Partial failure: the mutation already notified; the line reverts,
        // the list is the source of truth
        if (!r.ok) onFailed();
      })
      .catch((e: unknown) => {
        onFailed();
        if (e instanceof PerpRequestError && e.code === 'protection_stale') {
          toast.warning(t('perp-chart-tpsl-stale'));
          void triggers.refetch();
        }
      })
      .finally(() => closeRef.current());
  });
  return null;
}

/**
 * A TP line released on another tier (#1433): merge, re-price only, or
 * discard (PR #1444 review, user decision 2026-11-10). Always asked — the
 * snap range is a few pixels and a merge cancels an order. "Re-price only"
 * moves the dragged tier to where it was released (not the target's price
 * the preview snapped to); it's hidden when that is the target's price (two
 * tiers at one price is no re-price) or the line's own. Discard (also Esc /
 * backdrop / ✕) snaps the line back and sends nothing. A modal on wide
 * screens, a bottom sheet on small ones (`ModalSheet`; tablets drag with the
 * desktop layout)
 */
export function ChartTpslMergeAsk({
  from,
  into,
  price,
  tick,
  onMerge,
  onReprice,
  onDiscard,
}: {
  from: PriceLevel;
  into: PriceLevel;
  /** Where it was released, snapped to the tick */
  price: number;
  tick: string | undefined;
  onMerge: () => void;
  onReprice: () => void;
  onDiscard: () => void;
}) {
  const canReprice = price !== into.price && price !== from.price;
  return (
    <ModalSheet onClose={onDiscard} dismissible className='md:w-105'>
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>
          {t('perp-chart-merge-ask-title')}
        </div>
        <div className='flex flex-col gap-1 rounded-md border border-border px-3 py-2 font-mono text-xs'>
          <div className='text-muted-foreground'>
            {from.label} {fmtPrice(from.price, tick)}
          </div>
          <div>{mergeIntoText(into, from.estBasis?.quantity, tick)}</div>
        </div>
        <div className='text-[11px] text-muted-foreground'>
          {t('perp-chart-merge-ask-hint')}
        </div>
        <div className='flex flex-wrap gap-2.5'>
          <button
            type='button'
            onClick={onDiscard}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm'
          >
            {t('perp-chart-merge-ask-discard')}
          </button>
          {canReprice ? (
            <button
              type='button'
              onClick={onReprice}
              className='flex-1 rounded-lg border border-input py-2.5 text-sm hover:bg-accent'
            >
              {t('perp-chart-merge-ask-reprice', {
                v0: fmtPrice(price, tick),
              })}
            </button>
          ) : null}
          <button
            type='button'
            onClick={onMerge}
            className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-110'
          >
            {t('perp-chart-merge-ask-merge')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
