import type {
  ActivityOrder,
  ExchangeId,
  PerpPanelPosition,
  PerpPlanOrder,
} from '@hoko/schemas';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { ModalSheet } from '@/components/modal-sheet';
import { PerpPositionTpslDialog } from '@/components/tpsl/perp-position-tpsl-dialog';
import { useSettleWhileBusy } from '@/hooks/use-settle-while-busy';
import { t } from '@/i18n';
import { useActivityTriggerOrders } from '@/lib/activity';
import { fmtRatioPct } from '@/lib/chart-overlays';
import { needsConfirmNow } from '@/lib/confirm-prefs';
import {
  newInflightIdempotencyKey,
  PerpRequestError,
  usePerpInstrument,
  usePerpPriceGrid,
  useSetPerpInflightProtection,
} from '@/lib/perp-orders';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import { createSnapFeedback } from '@/lib/snap-feedback';
import {
  INFLIGHT_SL_BUTTON,
  INFLIGHT_SPLIT_BUTTON,
  INFLIGHT_TP_BUTTON,
  type InflightBlock,
  type InflightPlan,
  type InflightPlanBlock,
  type InflightSeed,
  type InflightSet,
  type InflightSide,
  inflightButtonSide,
  inflightOwnerOfKey,
  inflightSignature,
  inflightSplitSizes,
  isInflightButton,
  planInflightAdd,
  planInflightMerge,
  planInflightMove,
  planInflightRemove,
  planInflightSplit,
  ratioOfSteps,
  seedOrderInflight,
  seedPlanInflight,
  tierSteps,
  totalSteps,
} from '@/lib/vela/inflight-tpsl';
import type { OrderDragCallbacks } from '@/lib/vela/order-interaction';
import type { OrderLineDraw } from '@/lib/vela/order-layer';
import { snapPriceToTick } from '@/lib/vela/order-lines';
import {
  orderTpslLegText,
  orderTpslRefusal,
  orderTpslZone,
} from '@/lib/vela/order-tpsl';
import {
  planOfLineKey,
  planTpslLegText,
  planTpslRefusal,
  planTpslZone,
} from '@/lib/vela/plan-lines';
import type { DragZone } from '@/lib/vela/tpsl-drag';
import type { SplitGrid } from '@/lib/vela/tpsl-split';
import { tpSplitRatioOf } from '@/lib/vela/tpsl-split';
import {
  splitDropTarget,
  splitSnapTolerance,
} from '@/lib/vela/tpsl-split-drag';
import { haptic } from '@/platform';
import { usePerpTpSplitPct } from '@/stores/ui';

type ChartPlan = PerpPlanOrder & { accountId: string };

/** One line's state while a change of its set is pending / in flight */
interface FlightLine {
  phase: 'confirming' | 'amending' | 'canceling' | 'placing';
  price: number;
  /** Text while `confirming` (the drag's own) */
  label?: string;
  side: InflightSide;
}

/**
 * A change to one source's set: waiting in the confirm (`pending`) or
 * submitted. Submitted ones end once the source's set reads back different
 * from `sig` (accepted ≠ applied: only the list says so), the source is gone
 * (filled / canceled), or 20s
 */
interface Flight {
  src: string;
  sig: string;
  since: number;
  pending: boolean;
  /** By line key; new legs under `inflight-placing:` keys */
  lines: Map<string, FlightLine>;
}

type FlightIn = Omit<Flight, 'pending' | 'since'>;

const SETTLE_MS = 20_000;
const PLACING_PREFIX = 'inflight-placing:';

type Drag =
  | { mode: 'line'; key: string; price: number; perPx?: number | undefined }
  | { mode: 'split'; key: string; price: number; perPx?: number | undefined }
  | { mode: 'add'; key: string; side: InflightSide; price: number };

interface Ask {
  title: string;
  rows: string[];
  hint?: string;
  plan: Extract<InflightPlan, { kind: 'ok' }>;
  flight: Flight;
  /** The merge's "只改价到 X" (re-price to where it was released instead) */
  alt?: {
    text: string;
    plan: Extract<InflightPlan, { kind: 'ok' }>;
    flight: Flight;
  };
}

function blockText(r: InflightBlock | InflightPlanBlock): string {
  switch (r) {
    case 'loading':
      return t('perp-inflight-loading');
    case 'partially_filled':
      return t('perp-inflight-partially-filled-hint');
    case 'trailing':
      return t('perp-inflight-blocked-trailing');
    case 'missing_leg':
      return t('perp-inflight-blocked-missing');
    case 'paused':
      return t('perp-inflight-blocked-paused');
    case 'below_min_size':
      return t('perp-inflight-below-min');
    case 'too_many_tiers':
      return t('perp-inflight-too-many-tiers');
    case 'breakeven_lost':
      return t('perp-inflight-breakeven-lost');
    default:
      return t('perp-chart-order-tpsl-readonly');
  }
}

/**
 * Host of the chart's edits to TP/SL **in flight** on resting limit orders
 * and untriggered plan orders (#1667, epic #1660): `+TP` split / merge on
 * their TP lines, drag-to-merge, re-price and × of their platform legs, and
 * `TP` `SL` on plan lines whose legs land on the platform (Bitget, or a plan
 * already carried there). Every change is one request to
 * `PUT /perps/orders/protection` built from the whole current set (see
 * lib/vela/inflight-tpsl.ts) — the platform leg's per-leg PATCH isn't used,
 * so the carrier rules, the full-coverage CAS and the merge all live in one
 * place on the server.
 *
 * Native legs keep their hosts (#1664 `useOrderTpslLegs`, #1665
 * `useChartPlanOrders`): only their `+TP` comes here. A native set split
 * into tiers moves to Hoko monitoring (the server migrates it): that always
 * asks first, as does any merge (PR #1444's rule: the snap is a few pixels).
 * Other confirms follow #1039 (`drag-tpsl` / `drag-amend` /
 * `cancel-take-profit`; removing a stop always asks).
 *
 * A partly filled order (or a plan whose legs are already on duty) is the
 * position's: no buttons, no drag, no ×, and the hover / tap says so — before
 * the server's `source_partially_filled` would.
 *
 * Routing: `order-tpsl:` keys reach the chart's order host first, so the
 * panel wraps that host with `wrapOrderDrag`; `plan-tpsl:` / `plan:` keys
 * and the buttons (by id) come through the panel's line actions.
 */
export function useChartInflightTpsl({
  exchange,
  symbol,
  tick,
  openOrders,
  plans,
  positions,
  readOnly,
  ordersStale,
  always,
}: {
  exchange: ExchangeId | undefined;
  symbol: string;
  tick: string | undefined;
  openOrders: readonly ActivityOrder[];
  plans: readonly ChartPlan[];
  /** For the "去仓位止盈止损" action on a just-filled source */
  positions: readonly PerpPanelPosition[];
  readOnly: boolean;
  ordersStale: boolean;
  always: boolean;
}) {
  const triggers = useActivityTriggerOrders('perp');
  const views = triggers.data?.platformSide;
  const { qtyDp, lotSize } = usePerpPriceGrid(exchange, symbol, tick);
  const minTrade = Number(
    usePerpInstrument(exchange, symbol).data?.minTradeSize,
  );
  const grid: SplitGrid = useMemo(
    () => ({ qtyDp, lotSize, minSize: minTrade > 0 ? minTrade : 0 }),
    [qtyDp, lotSize, minTrade],
  );
  const ratio = tpSplitRatioOf(usePerpTpSplitPct());
  /**
   * #1674: what each key was sent for, so a "retry" re-sends exactly that
   * body (same key) and puts the same lines back in flight. Kept until the
   * key gets a receipt; a retry is only ever the user's press on the toast
   * (trading mutations never re-send by themselves)
   */
  const sentByKey = useRef(new Map<string, { plan: OkPlan; flight: Flight }>());
  const goRef = useRef<(plan: OkPlan, flight: Flight) => void>(() => {});
  const submit = useSetPerpInflightProtection({
    onOutcomeUnknown: (req) => {
      const sent = sentByKey.current.get(req.idempotencyKey);
      const toastId = `inflight-unknown:${req.idempotencyKey}`;
      if (!sent) {
        toast.warning(t('perp-inflight-outcome-unknown'), { toastId });
        return;
      }
      toast.warning(
        <InflightUnknownToast
          onRetry={() => {
            toast.dismiss(toastId);
            goRef.current(sent.plan, sent.flight);
          }}
        />,
        { toastId, autoClose: false },
      );
    },
  });

  const seeds = useMemo(() => {
    const out = new Map<string, InflightSeed>();
    if (!exchange) return out;
    for (const o of openOrders)
      out.set(`order:${o.orderId}`, seedOrderInflight(o, views));
    for (const p of plans)
      out.set(`plan:${p.planOrderId}`, seedPlanInflight(p, views, exchange));
    return out;
  }, [openOrders, plans, views, exchange]);
  const seedsRef = useRef(seeds);
  seedsRef.current = seeds;
  const ordersRef = useRef(openOrders);
  ordersRef.current = openOrders;
  const plansRef = useRef(plans);
  plansRef.current = plans;
  const tickRef = useRef(tick);
  tickRef.current = tick;

  // Kept apart by who reports it: the chart calls the order host and the
  // line actions on the same move (one with the key, the other with
  // undefined), and one shared state would be cleared by the second
  const [hoverBy, setHoverBy] = useState<{
    order?: string | undefined;
    other?: string | undefined;
  }>({});
  const [buttonBy, setButtonBy] = useState<{
    order?: { key: string; id: string } | undefined;
    other?: { key: string; id: string } | undefined;
  }>({});
  const isHovered = (key: string) =>
    hoverBy.order === key || hoverBy.other === key;
  const hoveredButton = buttonBy.order ?? buttonBy.other;
  const [drag, setDrag] = useState<Drag | null>(null);
  const [flights, setFlights] = useState<readonly Flight[]>([]);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [positionEditor, setPositionEditor] =
    useState<PerpPanelPosition | null>(null);

  const srcOf = (key: string) => {
    const o = inflightOwnerOfKey(key);
    return o ? `${o.kind}:${o.id}` : undefined;
  };
  const seedOf = (key: string) => {
    const src = srcOf(key);
    return src ? seedsRef.current.get(src) : undefined;
  };
  const setOf = (key: string): InflightSet | undefined => {
    const s = seedOf(key);
    return s?.ok ? s.set : undefined;
  };
  const legOf = (key: string) => setOf(key)?.legs.find((l) => l.key === key);
  const busy = (src: string | undefined) =>
    src !== undefined && flights.some((f) => f.src === src);

  // — Settling (the list is the truth) —
  const settle = () =>
    setFlights((prev) => {
      const now = Date.now();
      const next = prev.filter((f) => {
        if (f.pending) return true;
        const s = seedsRef.current.get(f.src);
        if (!s) return false;
        if (now - f.since > SETTLE_MS) return false;
        return !s.ok || inflightSignature(s.set) === f.sig;
      });
      return next.length === prev.length ? prev : next;
    });
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads refs; settle whenever the lists change
  useEffect(settle, [seeds]);
  useSettleWhileBusy(
    flights.some((f) => !f.pending),
    settle,
  );

  // — Per-kind wording / judging (the hosts' own, so the lines read alike) —
  const sourceRow = (set: InflightSet) =>
    set.kind === 'order'
      ? { o: ordersRef.current.find((x) => x.orderId === set.id) }
      : { p: plansRef.current.find((x) => x.planOrderId === set.id) };
  const legText = (
    set: InflightSet,
    side: InflightSide,
    price: number,
    ratioPct?: string,
  ) => {
    const r = sourceRow(set);
    const share =
      ratioPct !== undefined && Number(ratioPct) < 100 ? ratioPct : undefined;
    if ('o' in r && r.o)
      return orderTpslLegText(r.o, side, price, tickRef.current, share);
    if ('p' in r && r.p)
      return planTpslLegText(
        r.p,
        {
          side,
          price,
          carrier: 'platform',
          ...(share ? { ratioPct: share } : {}),
        },
        tickRef.current,
      );
    return `${fmtPrice(price, tickRef.current)}`;
  };
  const refusal = (set: InflightSet, side: InflightSide, price: number) => {
    const r = sourceRow(set);
    if ('o' in r && r.o) return orderTpslRefusal(r.o, side, price);
    if ('p' in r && r.p)
      return planTpslRefusal(r.p, side, price, tickRef.current);
    return undefined;
  };
  const zoneOf = (
    set: InflightSet,
    side: InflightSide,
  ): DragZone | undefined => {
    const r = sourceRow(set);
    if ('o' in r && r.o) return orderTpslZone(r.o, side);
    if ('p' in r && r.p) return planTpslZone(r.p, side);
    return undefined;
  };
  const heldText = (set: InflightSet, side: InflightSide, price: number) => {
    const why = refusal(set, side, price);
    const name = t(side === 'tp' ? 'perp-chart-tp' : 'perp-chart-sl');
    return why
      ? `${name} ${fmtPrice(price, tickRef.current)}  ${why}`
      : legText(set, side, price);
  };
  const mergeText = (into: { trigger: string }, pct: string) =>
    t('perp-chart-inflight-merge-into', {
      px: fmtPrice(Number(into.trigger), tickRef.current),
      pct: fmtRatioPct(pct),
    });
  const dropLevels = (set: InflightSet, src: string) =>
    set.legs.flatMap((l) =>
      l.key
        ? [{ key: l.key, kind: l.side, who: src, price: Number(l.trigger) }]
        : [],
    );
  const dropOf = (
    set: InflightSet,
    src: string,
    key: string,
    price: number,
    perPx: number | undefined,
  ) =>
    splitDropTarget(
      dropLevels(set, src),
      { key, who: src },
      price,
      splitSnapTolerance(tickRef.current, perPx),
    );

  const canAct = !readOnly && exchange !== undefined && tick !== undefined;
  /** A platform leg this host drags / ×'s */
  const ownsLeg = (key: string) => legOf(key)?.carrier === 'platform';
  /** Any leg line of a source that's the position's now */
  const partlyFilled = (key: string) => {
    const s = seedOf(key);
    return s?.ok === false && s.reason === 'partially_filled';
  };
  const legIdle = (key: string) =>
    canAct && drag === null && ask === null && !busy(srcOf(key));

  /** `+TP` on this TP leg line now */
  const canSplit = (key: string) => {
    const set = setOf(key);
    if (!set || !legIdle(key)) return false;
    // A stale order list would seed the request from an old snapshot
    if (set.kind === 'order' && ordersStale) return false;
    return inflightSplitSizes(set, key, ratio, grid).ok;
  };
  /** `TP` `SL` on a plan line whose legs land on the platform */
  const addSides = (planKey: string): InflightSide[] => {
    const set = setOf(planKey);
    if (set?.kind !== 'plan' || !legIdle(planKey)) return [];
    const p = plansRef.current.find((x) => x.planOrderId === set.id);
    // Native-carried plans (OKX) keep #1665's `TP` `SL`
    if (set.nativeAvailable && p?.tpsl?.carrier !== 'platform') return [];
    return (['tp', 'sl'] as const).filter(
      (s) => !set.legs.some((l) => l.side === s),
    );
  };

  // — Submitting —
  const drop = (src: string) =>
    setFlights((prev) => prev.filter((f) => f.src !== src));
  const go = (plan: OkPlan, flight: Flight) => {
    setFlights((prev) => [
      ...prev.filter((f) => f.src !== flight.src),
      { ...flight, pending: false, since: Date.now() },
    ]);
    const set = seedsRef.current.get(flight.src);
    const long = set?.ok ? set.set.long : undefined;
    // A new confirmation gets a new key; a retry comes back with its own
    const req = {
      ...plan.req,
      idempotencyKey: plan.req.idempotencyKey ?? newInflightIdempotencyKey(),
    };
    sentByKey.current.set(req.idempotencyKey, {
      plan: { ...plan, req },
      flight,
    });
    submit
      .mutateAsync(req)
      .then((r) => {
        sentByKey.current.delete(req.idempotencyKey);
        // Nothing to wait for unless the stand-ins were kept
        if (!r.ok && !r.items.some((i) => i.error === 'migrate_unknown'))
          drop(flight.src);
      })
      .catch((e: unknown) => {
        drop(flight.src);
        const code = e instanceof PerpRequestError ? e.code : undefined;
        if (code === 'source_partially_filled' || code === 'source_triggered')
          toastFilled(code, long);
      });
  };
  goRef.current = go;
  const toastFilled = (code: string, long: boolean | undefined) => {
    const text = t(
      code === 'source_triggered'
        ? 'perp-inflight-source-triggered'
        : 'perp-inflight-source-partially-filled',
    );
    const position =
      long === undefined
        ? undefined
        : positions.find((p) => p.side === (long ? 'long' : 'short'));
    if (!position || !exchange) {
      toast.warning(text);
      return;
    }
    toast.warning(
      <div className='flex flex-col gap-1.5'>
        <span>{text}</span>
        <button
          type='button'
          className='self-start rounded border border-input px-2 py-0.5 text-xs hover:bg-accent'
          onClick={() => setPositionEditor(position)}
        >
          {t('perp-inflight-open-position-tpsl')}
        </button>
      </div>,
    );
  };
  /** Confirm first (`pending` lines wait at their prices) or send now */
  const askOrGo = (
    confirm: boolean,
    a: Omit<Ask, 'flight' | 'alt'> & {
      flight: FlightIn;
      alt?: { text: string; plan: Ask['plan']; flight: FlightIn };
    },
  ) => {
    const flight: Flight = { ...a.flight, pending: confirm, since: Date.now() };
    if (!confirm) {
      go(a.plan, flight);
      return;
    }
    setFlights((prev) => [...prev.filter((f) => f.src !== flight.src), flight]);
    const { alt: _alt, ...rest } = a;
    setAsk({
      ...rest,
      flight,
      ...(a.alt
        ? {
            alt: {
              ...a.alt,
              flight: { ...a.alt.flight, pending: false, since: Date.now() },
            },
          }
        : {}),
    });
  };
  const discardAsk = () => {
    if (ask) drop(ask.flight.src);
    setAsk(null);
  };

  const snap = (raw: number) =>
    Number.isFinite(raw) ? snapPriceToTick(raw, tickRef.current) : undefined;
  const priceStr = (px: number) =>
    px.toFixed(Math.max(decimalsOf(tickRef.current), 0));
  /** A tap as a dragged TP leg / `+TP` snaps onto another tier (#2340) */
  const snapTap = useMemo(() => createSnapFeedback(() => haptic('snap')), []);
  /** The tier a TP drag from `key` at `px` would merge into, if any */
  const mergeKeyOf = (key: string, px: number, perPx?: number) => {
    const set = setOf(key);
    const src = srcOf(key);
    if (!set || !src || legOf(key)?.side !== 'tp') return undefined;
    const target = dropOf(set, src, key, px, perPx);
    return target.kind === 'merge' ? target.into.key : undefined;
  };

  // — Line drag (platform legs) —
  const lineEnd = (key: string, raw: number, perPx?: number) => {
    snapTap.reset();
    setDrag(null);
    const set = setOf(key);
    const leg = legOf(key);
    const src = srcOf(key);
    const px = snap(raw);
    if (!set || !leg || !src || !exchange || px === undefined) return;
    if (px === Number(leg.trigger)) return;
    if (leg.side === 'tp') {
      const target = dropOf(set, src, key, px, perPx);
      if (target.kind === 'merge') {
        const into = set.legs.find((l) => l.key === target.into.key);
        const plan = planInflightMerge({
          exchange,
          set,
          from: key,
          into: target.into.key,
          grid,
        });
        if (plan.kind === 'blocked' || !into) {
          toast.warning(
            blockText(plan.kind === 'blocked' ? plan.reason : 'not_found'),
          );
          return;
        }
        const sum = plan.req.legs.find(
          (l) =>
            l.origin.type === 'existing' &&
            l.origin.carrier === 'platform' &&
            l.origin.conditionalId === into.conditionalId,
        )?.ratioPct;
        const lines = new Map<string, FlightLine>([
          [key, { phase: 'canceling', price: Number(leg.trigger), side: 'tp' }],
          [
            target.into.key,
            { phase: 'amending', price: Number(into.trigger), side: 'tp' },
          ],
        ]);
        const why = refusal(set, 'tp', px);
        const reprice =
          px !== Number(into.trigger) && !why
            ? planInflightMove({ exchange, set, key, price: priceStr(px) })
            : undefined;
        askOrGo(true, {
          title: t('perp-chart-merge-ask-title'),
          rows: [
            legText(set, 'tp', Number(leg.trigger), leg.ratioPct),
            mergeText(into, sum ?? '100'),
          ],
          hint: t('perp-chart-merge-ask-hint'),
          plan,
          flight: { src, sig: inflightSignature(set), lines },
          ...(reprice?.kind === 'ok'
            ? {
                alt: {
                  text: t('perp-chart-merge-ask-reprice', {
                    v0: fmtPrice(px, tickRef.current),
                  }),
                  plan: reprice,
                  flight: {
                    src,
                    sig: inflightSignature(set),
                    lines: new Map<string, FlightLine>([
                      [key, { phase: 'amending', price: px, side: 'tp' }],
                    ]),
                  },
                },
              }
            : {}),
        });
        return;
      }
    }
    const why = refusal(set, leg.side, px);
    if (why) {
      toast.warning(why);
      return;
    }
    const plan = planInflightMove({ exchange, set, key, price: priceStr(px) });
    if (plan.kind === 'blocked') {
      toast.warning(blockText(plan.reason));
      return;
    }
    askOrGo(needsConfirmNow('drag-amend'), {
      title: t('perp-inflight-move-ask-title'),
      rows: [
        `${legText(set, leg.side, Number(leg.trigger), leg.ratioPct)}  →  ${fmtPrice(px, tickRef.current)}`,
      ],
      hint: t('perp-inflight-platform-hint'),
      plan,
      flight: {
        src,
        sig: inflightSignature(set),
        lines: new Map<string, FlightLine>([
          [
            key,
            {
              phase: 'amending',
              price: px,
              side: leg.side,
              label: legText(set, leg.side, px, leg.ratioPct),
            },
          ],
        ]),
      },
    });
  };

  // — × (platform legs) —
  const close = (key: string) => {
    const set = setOf(key);
    const leg = legOf(key);
    const src = srcOf(key);
    if (!set || !leg || !src || !exchange || !legIdle(key)) return;
    const plan = planInflightRemove({ exchange, set, key });
    if (plan.kind === 'blocked') {
      toast.warning(blockText(plan.reason));
      return;
    }
    const lastStop =
      leg.side === 'sl' && !set.legs.some((l) => l !== leg && l.side === 'sl');
    askOrGo(leg.side === 'sl' ? true : needsConfirmNow('cancel-take-profit'), {
      title: t(
        leg.side === 'tp'
          ? 'perp-inflight-cancel-tp-title'
          : 'perp-inflight-cancel-sl-title',
      ),
      rows: [legText(set, leg.side, Number(leg.trigger), leg.ratioPct)],
      ...(lastStop ? { hint: t('perp-inflight-cancel-sl-last') } : {}),
      plan,
      flight: {
        src,
        sig: inflightSignature(set),
        lines: new Map<string, FlightLine>([
          [
            key,
            {
              phase: 'canceling',
              price: Number(leg.trigger),
              side: leg.side,
            },
          ],
        ]),
      },
    });
  };

  // — `+TP` released —
  const splitEnd = (key: string, raw: number, perPx?: number) => {
    snapTap.reset();
    setDrag(null);
    if (Number.isNaN(raw)) {
      toast.info(
        t('perp-chart-split-title', { v0: `${Math.round(ratio * 100)}%` }),
      );
      return;
    }
    const set = setOf(key);
    const leg = legOf(key);
    const src = srcOf(key);
    const px = snap(raw);
    if (!set || !leg || !src || !exchange || px === undefined) return;
    const why = refusal(set, 'tp', px);
    if (why) {
      toast.warning(why);
      return;
    }
    const target = dropOf(set, src, key, px, perPx);
    if (target.kind === 'self') return;
    const plan = planInflightSplit({
      exchange,
      set,
      from: key,
      ratio,
      grid,
      to:
        target.kind === 'merge'
          ? { into: target.into.key }
          : { price: priceStr(px) },
    });
    if (plan.kind === 'blocked') {
      toast.warning(blockText(plan.reason));
      return;
    }
    const sizes = inflightSplitSizes(set, key, ratio, grid);
    const total = sizes.ok ? sizes.total : 0;
    const restPct = sizes.ok ? ratioOfSteps(sizes.rest, total) : leg.ratioPct;
    const forkPct = sizes.ok ? ratioOfSteps(sizes.forked, total) : '0';
    const lines = new Map<string, FlightLine>([
      [key, { phase: 'amending', price: Number(leg.trigger), side: 'tp' }],
    ]);
    let newRow: string;
    if (target.kind === 'merge') {
      const into = set.legs.find((l) => l.key === target.into.key);
      lines.set(target.into.key, {
        phase: 'amending',
        price: target.into.price,
        side: 'tp',
      });
      const sum =
        into && total > 0 && sizes.ok
          ? ratioOfSteps(
              Math.min(total, tierSteps(into.ratioPct, total) + sizes.forked),
              total,
            )
          : '100';
      newRow = mergeText(into ?? { trigger: String(target.into.price) }, sum);
    } else {
      lines.set(`${PLACING_PREFIX}${src}:${px}`, {
        phase: 'placing',
        price: px,
        side: 'tp',
      });
      newRow = legText(set, 'tp', px, forkPct);
    }
    askOrGo(plan.migrates || needsConfirmNow('drag-tpsl'), {
      title: t('perp-inflight-split-ask-title'),
      rows: [legText(set, 'tp', Number(leg.trigger), restPct), newRow],
      hint: t(
        plan.migrates
          ? 'perp-inflight-migrate-hint'
          : 'perp-inflight-platform-hint',
      ),
      plan,
      flight: { src, sig: inflightSignature(set), lines },
    });
  };

  // — A plan line's `TP` / `SL` released —
  const addEnd = (key: string, side: InflightSide, raw: number) => {
    setDrag(null);
    if (Number.isNaN(raw)) {
      toast.info(
        t(
          side === 'tp'
            ? 'perp-chart-inflight-tp-add'
            : 'perp-chart-inflight-sl-add',
        ),
      );
      return;
    }
    const set = setOf(key);
    const src = srcOf(key);
    const px = snap(raw);
    if (!set || !src || !exchange || px === undefined) return;
    const why = refusal(set, side, px);
    if (why) {
      toast.warning(why);
      return;
    }
    const plan = planInflightAdd({ exchange, set, side, price: priceStr(px) });
    if (plan.kind === 'blocked') {
      toast.warning(blockText(plan.reason));
      return;
    }
    askOrGo(needsConfirmNow('drag-tpsl'), {
      title: t(
        side === 'tp'
          ? 'perp-inflight-add-tp-title'
          : 'perp-inflight-add-sl-title',
      ),
      rows: [legText(set, side, px)],
      hint: t('perp-inflight-platform-hint'),
      plan,
      flight: {
        src,
        sig: inflightSignature(set),
        lines: new Map<string, FlightLine>([
          [
            `${PLACING_PREFIX}${src}:${px}`,
            { phase: 'placing', price: px, side },
          ],
        ]),
      },
    });
  };

  // — Drawing —
  // biome-ignore lint/correctness/useExhaustiveDependencies: the helpers read the deps listed
  const decorate = useMemo(
    () =>
      (lines: readonly OrderLineDraw[]): OrderLineDraw[] => {
        const out: OrderLineDraw[] = [];
        let dragSet: InflightSet | undefined;
        let dragSrc: string | undefined;
        let target: string | undefined;
        let preview: OrderLineDraw | undefined;
        let fromLabel: string | undefined;
        if (drag) {
          dragSrc = srcOf(drag.key);
          dragSet = setOf(drag.key);
        }
        if (drag && dragSet && dragSrc && drag.mode !== 'add') {
          const leg = dragSet.legs.find((l) => l.key === drag.key);
          const d =
            leg?.side === 'tp'
              ? dropOf(dragSet, dragSrc, drag.key, drag.price, drag.perPx)
              : ({ kind: 'new' } as const);
          if (d.kind === 'merge') target = d.into.key;
          if (drag.mode === 'split' && leg) {
            const sizes = inflightSplitSizes(dragSet, drag.key, ratio, grid);
            if (sizes.ok) {
              fromLabel = legText(
                dragSet,
                'tp',
                Number(leg.trigger),
                ratioOfSteps(sizes.rest, sizes.total),
              );
              const forkPct = ratioOfSteps(sizes.forked, sizes.total);
              const into =
                d.kind === 'merge'
                  ? dragSet.legs.find((l) => l.key === d.into.key)
                  : undefined;
              if (d.kind !== 'self') {
                const zone = zoneOf(dragSet, 'tp');
                preview = {
                  key: 'inflight-split-drag',
                  kind: 'tp',
                  price: into ? Number(into.trigger) : drag.price,
                  tone: 'up',
                  phase: 'dragging',
                  label: into
                    ? mergeText(
                        into,
                        ratioOfSteps(
                          Math.min(
                            sizes.total,
                            tierSteps(into.ratioPct, sizes.total) +
                              sizes.forked,
                          ),
                          sizes.total,
                        ),
                      )
                    : refusal(dragSet, 'tp', drag.price)
                      ? heldText(dragSet, 'tp', drag.price)
                      : legText(dragSet, 'tp', drag.price, forkPct),
                  interactive: false,
                  draggable: false,
                  highlighted: false,
                  ...(zone ? { zone } : {}),
                };
              }
            }
          }
        } else if (drag?.mode === 'add' && dragSet) {
          const zone = zoneOf(dragSet, drag.side);
          preview = {
            key: 'inflight-add-drag',
            kind: drag.side,
            price: drag.price,
            tone: drag.side === 'tp' ? 'up' : 'down',
            phase: 'dragging',
            label: heldText(dragSet, drag.side, drag.price),
            interactive: false,
            draggable: false,
            highlighted: false,
            ...(zone ? { zone } : {}),
          };
        }
        const total = (set: InflightSet) => totalSteps(set.quantity, grid);
        for (const l of lines) {
          const src = srcOf(l.key);
          const seed = src ? seeds.get(src) : undefined;
          if (!src || !seed) {
            out.push(l);
            continue;
          }
          const isPlanLine = l.kind === 'plan';
          // The position's now: nothing on its legs or its plan line acts
          if (!seed.ok && seed.reason === 'partially_filled') {
            out.push(
              isPlanLine
                ? { ...l, buttons: undefined }
                : {
                    ...l,
                    draggable: false,
                    interactive: false,
                    buttons: undefined,
                  },
            );
            continue;
          }
          const flight = flights.find((f) => f.src === src);
          const set = seed.ok ? seed.set : undefined;
          if (isPlanLine) {
            // The set is changing (a split / move to the platform in
            // flight): the trigger isn't dragged meanwhile — once it lands on
            // the platform the server refuses the amend anyway (#1678)
            if (flight) {
              out.push({ ...l, draggable: false });
              continue;
            }
            // `TP` `SL` for platform-landing plans
            const sides =
              set && (always || isHovered(l.key)) && l.phase === 'idle'
                ? addSides(l.key)
                : [];
            const zoneSide =
              hoveredButton?.key === l.key
                ? inflightButtonSide(hoveredButton.id)
                : undefined;
            const zone =
              set && zoneSide && sides.includes(zoneSide)
                ? zoneOf(set, zoneSide)
                : undefined;
            out.push({
              ...l,
              ...(sides.length
                ? {
                    buttons: [
                      ...(l.buttons ?? []),
                      ...sides.map((s) => ({
                        id:
                          s === 'tp' ? INFLIGHT_TP_BUTTON : INFLIGHT_SL_BUTTON,
                        text: s === 'tp' ? 'TP' : 'SL',
                        tone: s === 'tp' ? ('up' as const) : ('down' as const),
                      })),
                    ],
                  }
                : {}),
              ...(zone ? { zone } : {}),
            });
            continue;
          }
          const leg = set?.legs.find((x) => x.key === l.key);
          const fl = flight?.lines.get(l.key);
          if (flight) {
            // The set is changing: its lines wait, the changed ones say how
            out.push(
              fl
                ? {
                    ...l,
                    price: fl.price,
                    phase: flight.pending ? 'confirming' : fl.phase,
                    label:
                      fl.phase === 'amending' && !flight.pending
                        ? `${t('perp-chart-amending')} ${fmtPrice(fl.price, tick)}`
                        : fl.phase === 'canceling' && !flight.pending
                          ? `${t('perp-chart-canceling')} ${fmtPrice(fl.price, tick)}`
                          : (fl.label ?? l.label),
                    draggable: false,
                    interactive: false,
                    buttons: undefined,
                  }
                : {
                    ...l,
                    draggable: false,
                    interactive: false,
                    buttons: undefined,
                  },
            );
            continue;
          }
          if (!set || !leg) {
            out.push(l);
            continue;
          }
          if (drag && drag.key === l.key && drag.mode === 'line') {
            const zone = zoneOf(set, leg.side);
            const into = target
              ? set.legs.find((x) => x.key === target)
              : undefined;
            out.push({
              ...l,
              price: into ? Number(into.trigger) : drag.price,
              phase: 'dragging',
              label: into
                ? mergeText(
                    into,
                    ratioOfSteps(
                      Math.min(
                        total(set),
                        tierSteps(leg.ratioPct, total(set)) +
                          tierSteps(into.ratioPct, total(set)),
                      ),
                      total(set),
                    ),
                  )
                : heldText(set, leg.side, drag.price),
              buttons: undefined,
              ...(zone ? { zone } : {}),
            });
            continue;
          }
          const platform = leg.carrier === 'platform' && canAct;
          const split =
            leg.side === 'tp' &&
            l.phase === 'idle' &&
            (always || isHovered(l.key)) &&
            canSplit(l.key);
          const splitZone =
            split && hoveredButton?.key === l.key
              ? zoneOf(set, 'tp')
              : undefined;
          out.push({
            ...l,
            ...(drag?.mode === 'split' && drag.key === l.key && fromLabel
              ? { label: fromLabel }
              : {}),
            ...(target === l.key ? { highlighted: true } : {}),
            ...(platform && l.phase === 'idle' && !busy(src)
              ? { draggable: true, interactive: true }
              : {}),
            ...(split
              ? {
                  buttons: [
                    ...(l.buttons ?? []),
                    {
                      id: INFLIGHT_SPLIT_BUTTON,
                      text: '+TP',
                      tone: 'up' as const,
                    },
                  ],
                }
              : {}),
            ...(splitZone ? { zone: splitZone } : {}),
          });
        }
        // New legs waiting / being placed: nothing to draw them from yet
        for (const f of flights) {
          for (const [key, fl] of f.lines) {
            if (!key.startsWith(PLACING_PREFIX)) continue;
            out.push({
              key,
              kind: fl.side,
              price: fl.price,
              tone: fl.side === 'tp' ? 'up' : 'down',
              phase: f.pending ? 'confirming' : 'placing',
              label: f.pending
                ? (fl.label ?? `${fmtPrice(fl.price, tick)}`)
                : `${t('perp-chart-placing')} ${fmtPrice(fl.price, tick)}`,
              interactive: false,
              draggable: false,
              highlighted: false,
            });
          }
        }
        if (preview) out.push(preview);
        return out;
      },
    [
      seeds,
      flights,
      drag,
      hoverBy,
      buttonBy,
      always,
      ratio,
      grid,
      tick,
      canAct,
      ask,
      ordersStale,
    ],
  );

  // — Callbacks —
  const buttonOf = (key: string | undefined, id: string | undefined) =>
    key !== undefined && id !== undefined && isInflightButton(id)
      ? { key, id }
      : undefined;
  // A partly filled source: its leg lines (not the plan line itself)
  const owns = (key: string) =>
    ownsLeg(key) || (partlyFilled(key) && planOfLineKey(key) === undefined);
  const lineActions = {
    owns,
    /** This line's order / plan has a TP/SL change in flight */
    busy: (key: string) => busy(srcOf(key)),
    canGrab: (key: string) =>
      ownsLeg(key) &&
      legIdle(key) &&
      !(setOf(key)?.kind === 'order' && ordersStale),
    drag: {
      start: (key: string) => {
        const leg = legOf(key);
        if (leg) setDrag({ mode: 'line', key, price: Number(leg.trigger) });
      },
      move: (key: string, raw: number, perPx?: number) => {
        const px = snap(raw);
        if (px === undefined) return;
        setDrag((d) =>
          d?.mode === 'line' && d.key === key
            ? d.price === px && d.perPx === perPx
              ? d
              : { ...d, price: px, perPx }
            : d,
        );
        snapTap.at(mergeKeyOf(key, px, perPx));
      },
      end: lineEnd,
    },
    close: (key: string) => {
      if (partlyFilled(key)) {
        toast.info(t('perp-inflight-partially-filled-hint'));
        return;
      }
      close(key);
    },
    lineTitle: (key: string) =>
      partlyFilled(key)
        ? t('perp-inflight-partially-filled-hint')
        : ownsLeg(key)
          ? t('perp-chart-inflight-leg-title')
          : undefined,
    buttonDrag: {
      can: (key: string, id: string) =>
        id === INFLIGHT_SPLIT_BUTTON
          ? canSplit(key)
          : inflightButtonSide(id) !== undefined &&
            addSides(key).includes(inflightButtonSide(id) as InflightSide),
      move: (key: string, id: string, raw: number, perPx?: number) => {
        const px = snap(raw);
        if (px === undefined) return;
        const side = inflightButtonSide(id);
        setDrag(
          id === INFLIGHT_SPLIT_BUTTON
            ? { mode: 'split', key, price: px, perPx }
            : side
              ? { mode: 'add', key, side, price: px }
              : null,
        );
        if (id === INFLIGHT_SPLIT_BUTTON)
          snapTap.at(mergeKeyOf(key, px, perPx));
      },
      end: (key: string, id: string, raw: number, perPx?: number) => {
        const side = inflightButtonSide(id);
        if (id === INFLIGHT_SPLIT_BUTTON) splitEnd(key, raw, perPx);
        else if (side) addEnd(key, side, raw);
      },
      cancel: () => {
        snapTap.reset();
        setDrag(null);
      },
    },
    buttonTitle: (_key: string, id: string) =>
      id === INFLIGHT_SPLIT_BUTTON
        ? t('perp-chart-split-title', { v0: `${Math.round(ratio * 100)}%` })
        : id === INFLIGHT_TP_BUTTON
          ? t('perp-chart-inflight-tp-add')
          : id === INFLIGHT_SL_BUTTON
            ? t('perp-chart-inflight-sl-add')
            : undefined,
    buttonHover: (key: string | undefined, id: string | undefined) =>
      setButtonBy((b) => ({ ...b, other: buttonOf(key, id) })),
    hover: (key: string | undefined) =>
      setHoverBy((h) => (h.other === key ? h : { ...h, other: key })),
  };

  /**
   * The order host wrapped: `order-tpsl:` platform legs, `+TP` and the
   * partly-filled guards come here first, the rest goes on as before
   */
  const wrapOrderDrag = (od: OrderDragCallbacks): OrderDragCallbacks => ({
    ...od,
    canGrab: (k) =>
      ownsLeg(k)
        ? lineActions.canGrab(k)
        : partlyFilled(k)
          ? false
          : od.canGrab(k),
    start: (k) => (ownsLeg(k) ? lineActions.drag.start(k) : od.start(k)),
    move: (k, p, perPx) =>
      ownsLeg(k) ? lineActions.drag.move(k, p, perPx) : od.move(k, p, perPx),
    end: (k, p, perPx) =>
      ownsLeg(k) ? lineActions.drag.end(k, p, perPx) : od.end(k, p, perPx),
    close: (k) => (owns(k) ? lineActions.close(k) : od.close(k)),
    tap: (k, ref) => {
      if (partlyFilled(k)) toast.info(t('perp-inflight-partially-filled-hint'));
      else od.tap?.(k, ref);
    },
    ...(od.amend
      ? {
          amend: {
            can: (k: string) => !owns(k) && od.amend?.can(k) === true,
            open: (k: string) => od.amend?.open(k),
          },
        }
      : {}),
    lineTitle: (k) => (owns(k) ? lineActions.lineTitle(k) : od.lineTitle?.(k)),
    hover: (k) => {
      setHoverBy((h) => (h.order === k ? h : { ...h, order: k }));
      od.hover?.(k);
    },
    buttonDrag: {
      ...od.buttonDrag,
      can: (k, id) =>
        isInflightButton(id)
          ? lineActions.buttonDrag.can(k, id)
          : od.buttonDrag?.can(k, id) === true,
      move: (k, id, p, perPx) =>
        isInflightButton(id)
          ? lineActions.buttonDrag.move(k, id, p, perPx)
          : od.buttonDrag?.move(k, id, p, perPx),
      end: (k, id, p, perPx) =>
        isInflightButton(id)
          ? lineActions.buttonDrag.end(k, id, p, perPx)
          : od.buttonDrag?.end(k, id, p, perPx),
      cancel: (k, id) =>
        isInflightButton(id)
          ? lineActions.buttonDrag.cancel()
          : od.buttonDrag?.cancel?.(k, id),
    },
    buttonTitle: (k, id) =>
      isInflightButton(id)
        ? lineActions.buttonTitle(k, id)
        : od.buttonTitle?.(k, id),
    buttonHover: (k, id) => {
      setButtonBy((b) => ({ ...b, order: buttonOf(k, id) }));
      od.buttonHover?.(k, id);
    },
  });

  // The source went away while the confirm is open: close it
  const askGone = ask !== null && !seeds.get(ask.flight.src)?.ok;
  useEffect(() => {
    if (!askGone) return;
    setAsk(null);
    setFlights((prev) => prev.filter((f) => !f.pending));
    toast.info(t('perp-chart-order-gone'));
  }, [askGone]);

  const dialogs: ReactNode = (
    <>
      {ask ? (
        <InflightAsk
          ask={ask}
          onConfirm={() => {
            setAsk(null);
            go(ask.plan, ask.flight);
          }}
          onAlt={() => {
            setAsk(null);
            if (ask.alt) go(ask.alt.plan, ask.alt.flight);
          }}
          onDiscard={discardAsk}
        />
      ) : null}
      {positionEditor && exchange ? (
        <PerpPositionTpslDialog
          position={positionEditor}
          exchange={exchange}
          tick={tick}
          onClose={() => setPositionEditor(null)}
        />
      ) : null}
    </>
  );

  return { decorate, lineActions, wrapOrderDrag, dialogs };
}

/**
 * The confirm of an in-flight change (merge / split / re-price / remove /
 * add): what changes, and — for a split that moves the set — that it goes to
 * Hoko monitoring. Same sheet as the position merge's (`ChartTpslMergeAsk`):
 * a modal on large screens, a bottom sheet on small ones; the backdrop / Esc
 * discard it
 */
type OkPlan = Extract<InflightPlan, { kind: 'ok' }>;

/**
 * #1674: the outcome-unknown toast with the user's "retry" — the only way the
 * same submission goes out again (same body, same key; a first run that did
 * go through answers with its stored receipt)
 */
export function InflightUnknownToast({ onRetry }: { onRetry: () => void }) {
  return (
    <div className='flex flex-col gap-1.5'>
      <span>{t('perp-inflight-outcome-unknown-retry')}</span>
      <button
        type='button'
        className='self-start rounded border border-input px-2 py-0.5 text-xs hover:bg-accent'
        onClick={onRetry}
      >
        {t('perp-inflight-retry')}
      </button>
    </div>
  );
}

function InflightAsk({
  ask,
  onConfirm,
  onAlt,
  onDiscard,
}: {
  ask: Ask;
  onConfirm: () => void;
  onAlt: () => void;
  onDiscard: () => void;
}) {
  return (
    <ModalSheet onClose={onDiscard} dismissible className='md:w-105'>
      <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
        <div className='font-semibold text-sm'>{ask.title}</div>
        <div className='flex flex-col gap-1 rounded-md border border-border px-3 py-2 font-mono text-xs'>
          {ask.rows.map((r) => (
            <div key={r}>{r}</div>
          ))}
        </div>
        {ask.hint ? (
          <div className='text-[11px] text-muted-foreground'>{ask.hint}</div>
        ) : null}
        <div className='flex flex-wrap gap-2.5'>
          <button
            type='button'
            onClick={onDiscard}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm'
          >
            {t('perp-inflight-discard')}
          </button>
          {ask.alt ? (
            <button
              type='button'
              onClick={onAlt}
              className='flex-1 rounded-lg border border-input py-2.5 text-sm hover:bg-accent'
            >
              {ask.alt.text}
            </button>
          ) : null}
          <button
            type='button'
            onClick={onConfirm}
            className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-110'
          >
            {t('perp-inflight-confirm')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
