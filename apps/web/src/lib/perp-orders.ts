import type {
  AccountModeBlocker,
  AdjustPerpMarginRequest,
  AmendPerpOrderRequest,
  AmendPerpOrderTpslRequest,
  AmendPerpPlanOrderRequest,
  AmendPerpPlanOrderTpslRequest,
  AmendPerpPositionTpslRequest,
  CancelPerpOrderRequest,
  CancelPerpPlanOrderRequest,
  CancelPerpPositionTpslRequest,
  ChasePerpOrderRequest,
  ChasePerpOrderResult,
  ClosePerpPositionRequest,
  ExchangeId,
  FillAttribution,
  PerpInflightProtectionSetReceipt,
  PerpInflightProtectionSetRequestInput,
  PerpMarginMode,
  PerpMaxOpenInfo,
  PerpMaxOpenRequest,
  PerpOrderRequest,
  PerpOrderResult,
  PerpPanelPosition,
  PerpPlanOrder,
  PerpPlanOrderRequest,
  PerpPlanOrderResult,
  PerpPlanTriggerSource,
  PerpProtectionSetReceipt,
  PerpProtectionSetRequestInput,
  PerpReverseResult,
  PerpRulesLowerReason,
  PerpTpslLeg,
  ReversePerpPositionRequest,
  SetPerpLeverageRequest,
  SwitchPerpAccountModeRequest,
  TpslTemplate,
} from '@hoko/schemas';
import { canAmendPlanAttachedTpsl, perpTpslCarrier } from '@hoko/schemas';
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { t } from '@/i18n';
import {
  type ActivityFill,
  type ActivityOrder,
  invalidateActivity,
  useActivityFills,
  useActivityOpenOrders,
  useActivityOrderHistory,
  useActivityTriggerOrders,
} from '@/lib/activity';
import {
  invalidateActivityData,
  syncActivityAfterMutation,
} from '@/lib/activity-sync';
import { api, queryInit, requestTraceId } from '@/lib/api';
import {
  useExchangeAccounts,
  useExchangeSimulated,
} from '@/lib/exchange-accounts';
import {
  ackShowsFill,
  playFillSound,
  reverseShowsFill,
} from '@/lib/fill-sound';
import { snapToStep } from '@/lib/grid';
import { modeScopedKey } from '@/lib/paper-mode';
import { maxOpenAtPrice } from '@/lib/perp-max-open';
import { positionsBeat, positionsPoll } from '@/lib/perp-positions-poll';
import { decimalsOf } from '@/lib/price-format';
import {
  patchExchangeTpslCache,
  patchPlanOrderCache,
  type TpslLegCachePatch,
} from '@/lib/tpsl-cache-patch';
import { perpTemplateShape } from '@/lib/tpsl-templates';
import { type AccountScoped, useTradeAccountId } from '@/lib/trade-account';
import {
  pickTradeAccountId,
  useTradeAccountStore,
} from '@/lib/trade-account-store';
import { REPLAY_LEDGER_ENABLED } from '@/lib/vela/replay-history';

/**
 * Frontend shared layer of the perp order path (queries + mutations + error
 * copy).
 *
 * Maps one to one onto the server's lib/perp-order.ts: the account follows the
 * bound exchange, positions and orders are read from the exchange live, and
 * TP/SL is placed along with the main order. For every shape the server would
 * reject, this tries to explain the reason before submitting, rather than
 * waiting for a code and translating it.
 */

/**
 * Exchanges with private perp trading wired up (same basis as the server's
 * PERP_TRADE_EXCHANGES). Bitget supports only the unified account (UTA):
 * orders from classic accounts are rejected by the server with
 * ACCOUNT_MODE_UNSUPPORTED (copy in the error table below).
 */
export const PERP_TRADE_EXCHANGES: ExchangeId[] = ['okx', 'bitget'];

/**
 * The order exchange picked by the user (remembered across sessions); null =
 * automatic (follows the bound account)
 */
interface PerpExchangeChoice {
  chosen: ExchangeId | null;
  setChosen: (e: ExchangeId | null) => void;
}

const usePerpExchangeStore = create<PerpExchangeChoice>()(
  persist(
    (set) => ({
      chosen: null,
      setChosen: (chosen) => set({ chosen }),
    }),
    // Mode-scoped (epic #2346): the pick follows the bound accounts, and the
    // two modes have different accounts — a live pick of an exchange the
    // paper side lacks (or the reverse) shouldn't steer the other mode
    { name: modeScopedKey('hoko-perp-exchange') },
  ),
);

/**
 * Order exchange: the user's manual pick first (persisted), otherwise
 * auto-selected from the bound accounts. Returns undefined while the account
 * list hasn't loaded — don't send any account-level request then, otherwise
 * a round goes out for the default exchange first and then gets corrected,
 * and users see the numbers jump.
 */
export function usePerpExchange(): ExchangeId | undefined {
  const { data, isPending } = useExchangeAccounts();
  const chosen = usePerpExchangeStore((s) => s.chosen);
  if (isPending) return undefined;
  if (chosen && PERP_TRADE_EXCHANGES.includes(chosen)) return chosen;
  const bound = (data ?? []).find(
    (a) => a.status === 'active' && PERP_TRADE_EXCHANGES.includes(a.exchange),
  );
  // With no exchange bound that can trade perps, still return the preferred
  // exchange: market data and panels stay viewable, and an actual order gets
  // no_exchange_account from the server, with copy guiding the user to bind
  return bound?.exchange ?? PERP_TRADE_EXCHANGES[0];
}

/** Write entry point of the exchange switcher */
export function usePerpExchangeChoice(): (e: ExchangeId) => void {
  const setChosen = usePerpExchangeStore((s) => s.setChosen);
  return (e) => setChosen(e);
}

/**
 * Bound exchanges that support perps (the fetch scope of the orders /
 * positions / conditional-orders panels). The order is fixed by
 * PERP_TRADE_EXCHANGES, not the account table's return order — once the order
 * changes, the useQueries query array reorders with it and the table flickers
 * for nothing.
 */
export function usePerpBoundExchanges(): ExchangeId[] {
  const { data } = useExchangeAccounts();
  const bound = new Set(
    (data ?? []).filter((a) => a.status === 'active').map((a) => a.exchange),
  );
  return PERP_TRADE_EXCHANGES.filter((e) => bound.has(e));
}

/**
 * Market environment of this exchange's order account (demo ⇄ live; OKX
 * Demo's order book is separate)
 */
export function usePerpSimulated(exchange: ExchangeId | undefined) {
  return useExchangeSimulated(exchange ?? 'okx');
}

// ---------- Read-only ----------

/**
 * Account summary (available margin → denominator of max openable size); the
 * account is the exchange's currently selected order account
 */
export function usePerpAccount(exchange: ExchangeId | undefined) {
  const accountId = useTradeAccountId(exchange);
  return useQuery({
    // accountId in the key: switching accounts doesn't mix caches (#830)
    queryKey: ['perp-account', exchange, accountId],
    queryFn: async ({ signal }) => {
      const res = await api.perps.account.$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            ...(accountId ? { accountId } : {}),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('perp-failed-load-account-info'));
      return res.json();
    },
    enabled: exchange !== undefined,
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: false,
  });
}

/**
 * The query config of the three read-only endpoints as a factory: single-
 * exchange hooks and the cross-exchange aggregate (usePerpActivity) share the
 * same queryKey, so invalidation after place/cancel hits both.
 */
const READ_QUERY = {
  staleTime: 5_000,
  refetchInterval: 10_000,
  retry: false,
} as const;

/**
 * Query tier for history tabs: **no polling**. History rows are terminal and
 * never change except when the user makes a new fill, in which case the
 * mutation hooks already invalidate them. A 10s poll would only refetch the
 * first five pages together when the user reaches page five.
 */
const _HISTORY_QUERY = {
  staleTime: 30_000,
  retry: false,
} as const;

/**
 * The panel's four list endpoints **take no exchange parameter**: the server
 * reads local snapshots and the cross-exchange merge is already done in SQL,
 * so one request returns the rows of all bound accounts (each row carries its
 * source exchange).
 *
 * That's exactly what makes pagination possible. Before the rework, one
 * request per exchange was fired and flatMapped together in the browser — in
 * that shape there was no global order and no mergeable cursor; page two
 * would re-hit every exchange's endpoint, so pagination was simply
 * impossible.
 */

/**
 * Current positions (reads local snapshots): positions are naturally bounded,
 * no pagination.
 *
 * `fast`: raised to 3s while the panel sits on the "当前仓位" (Current
 * positions) tab (see lib/perp-positions-poll). Multiple observers on the
 * same queryKey each report their own refetchInterval, and the shortest wins
 * — the order panel's position card still reports 10s, neither slowing the
 * panel down nor hitting the fast tier itself.
 */
export function usePerpPositionsAll(opts?: { fast?: boolean }) {
  return useQuery({
    queryKey: ['perp-positions'],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      // The cadence is anchored at send time (#357, see positionsBeat); the
      // return time is only a backstop
      positionsBeat.markSent();
      try {
        const res = await api.perps.positions.$get({}, queryInit(signal));
        if (!res.ok) throw new Error(t('exchange-failed-load-positions'));
        return await res.json();
      } finally {
        positionsBeat.markSettled();
      }
    },
    ...READ_QUERY,
    ...positionsPoll(opts?.fast === true),
  });
}

/**
 * Positions from a single exchange's view (chart overlays, the order panel's
 * position card). Reuses the same cross-exchange query and filters by
 * exchange — **not** another per-exchange request: two data sources would
 * show inconsistent positions on the same screen.
 *
 * Also filtered by the currently selected order account (#830): when two
 * accounts on the same exchange each hold a BTC position, the order panel's
 * position card and the base for "平仓 / 只减仓" (close / reduce-only) can
 * only be the selected account's.
 */
export function usePerpPositions(exchange: ExchangeId | undefined) {
  const q = usePerpPositionsAll();
  const accountId = useTradeAccountId(exchange);
  // Memoized: a new `data` every render made every memo downstream keyed on
  // it (the chart's lines, groups, settle effects) recompute on any render
  // of the page (2026-10-21 review)
  const data = useMemo(
    () =>
      q.data
        ? {
            ...q.data,
            positions: q.data.positions.filter(
              (p) =>
                p.ref.exchange === exchange &&
                (!accountId || p.accountId === accountId),
            ),
          }
        : undefined,
    [q.data, exchange, accountId],
  );
  return { ...q, data };
}

/**
 * Current open orders: the cross-product fetch layer filtered by
 * `marketType='perp'`.
 *
 * No queryFn of its own here anymore — `/perps/open-orders` and
 * `/options/open-orders` have been consolidated into `/positions/orders`; the
 * perp page and the position management page read the same SQL, so they can
 * no longer show different states for the same order (see lib/activity.ts).
 */
export function usePerpOpenOrdersAll() {
  return useActivityOpenOrders('perp');
}

/**
 * Open orders from a single exchange's view (the dashed resting-order price
 * lines on the chart). Filtered the same way as usePerpPositions
 */
export function usePerpOpenOrders(exchange: ExchangeId | undefined) {
  const q = usePerpOpenOrdersAll();
  const accountId = useTradeAccountId(exchange);
  // Memoized for the same reason as usePerpPositions
  const data = useMemo(() => {
    const first = q.data?.pages[0];
    if (!first) return undefined;
    const orders = (q.data?.pages ?? [])
      .flatMap((p) => p.orders)
      .filter(
        (o) =>
          o.ref.exchange === exchange &&
          (!accountId || o.accountId === accountId),
      );
    return { ...first, orders };
  }, [q.data, exchange, accountId]);
  return { ...q, data };
}

/**
 * Fill lookback window: buy/sell markers on the chart cover the last 24h by
 * default (server cap 3 days)
 */
const FILLS_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Fills change only when an order fills, and what this window does to an
 * order refreshes them at once (activity-sync.ts). The poll is for the rest
 * (a trigger firing, another device), and every chart runs its own: the
 * 「行情」 page has a dozen and more (#2595).
 */
const FILLS_POLL_MS = 30_000;

/**
 * Recent fills (buy/sell markers on the chart).
 *
 * The window start is worked out per request and is **not in the key**. It
 * was, floored to 5 minutes, so every 5 minutes the key was a new query with
 * no data: the markers went until it answered, and stayed gone when it
 * failed (#2595). Under one key, react-query keeps the last fills through a
 * refetch and through a failed one.
 */
export function usePerpFills(
  exchange: ExchangeId | undefined,
  symbol: string,
  enabled = true,
) {
  const accountId = useTradeAccountId(exchange);
  return useQuery({
    queryKey: ['perp-fills', exchange, accountId, symbol],
    queryFn: async ({ signal }) => {
      const res = await api.perps.fills.$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            ...(accountId ? { accountId } : {}),
            symbol,
            sinceTs: String(Date.now() - FILLS_WINDOW_MS),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('perp-failed-load-fills'));
      return res.json();
    },
    enabled: enabled && exchange !== undefined,
    ...READ_QUERY,
    refetchInterval: FILLS_POLL_MS,
  });
}

/**
 * Replay history (#1252): fills and lot ledger rows from the replay's oldest
 * bar on, for the chart's past-only layer. `sinceTs` undefined (not
 * replaying) = both off.
 *
 * Fetched once per window and **not polled**: the past doesn't change while
 * it's replayed (a fill landing now is after every replayable bar). The
 * window start is floored to the day, so Vela merging older history into the
 * tape mid-replay refetches at most once a day's worth.
 */
const REPLAY_QUERY = { staleTime: 5 * 60_000, retry: false } as const;
const REPLAY_SINCE_BUCKET = 24 * 60 * 60_000;

export function usePerpReplayHistory(
  exchange: ExchangeId | undefined,
  symbol: string,
  sinceTs: number | undefined,
) {
  const accountId = useTradeAccountId(exchange);
  const since =
    sinceTs === undefined
      ? undefined
      : Math.floor(sinceTs / REPLAY_SINCE_BUCKET) * REPLAY_SINCE_BUCKET;
  const enabled = exchange !== undefined && since !== undefined;
  const fillsQ = useQuery({
    queryKey: ['perp-replay-fills', exchange, accountId, symbol, since],
    queryFn: async ({ signal }) => {
      const res = await api.perps.fills.$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            ...(accountId ? { accountId } : {}),
            symbol,
            sinceTs: String(since),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('perp-failed-load-fills'));
      return res.json();
    },
    enabled,
    ...REPLAY_QUERY,
  });
  const lotsQ = useQuery({
    queryKey: ['perp-replay-lots', exchange, accountId, symbol, since],
    queryFn: async ({ signal }) => {
      const res = await api.perps.lots.$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            ...(accountId ? { accountId } : {}),
            symbol,
            sinceTs: String(since),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('perp-failed-load-replay-lots'));
      return res.json();
    },
    // Ledger half switched off (REPLAY_LEDGER_ENABLED): not fetched at all
    enabled: enabled && REPLAY_LEDGER_ENABLED,
    ...REPLAY_QUERY,
  });
  return { fillsQ, lotsQ };
}

/**
 * Symbol count cap for batch contract rules (same basis as MAX_SYMBOLS in the
 * server's routes/perps.ts)
 */
const MAX_INSTRUMENT_SYMBOLS = 20;

/**
 * Contract trading rules (price step / size step / minimum order size / max
 * leverage). Guessing the step wrong means the exchange silently adjusts the
 * price or rejects outright, so it's queried per symbol; rules are static
 * data, cached for 5 minutes.
 */
export function usePerpInstrument(
  exchange: ExchangeId | undefined,
  symbol: string,
) {
  const simulated = useExchangeSimulated(exchange ?? 'okx');
  return useQuery({
    queryKey: ['perp-instrument', exchange, symbol, simulated],
    queryFn: async ({ signal }) => {
      const res = await api.perps.instrument.$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            symbol,
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: exchange !== undefined && simulated !== undefined,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/**
 * A contract's price/size grid (shared by the three 4c dialogs).
 *
 * The three places each copied "tickSize ← instrument or the row's tick,
 * decimals ← decimalsOf, snapPx/snapQty ← snapToStep", and the copies had
 * started drifting. These values decide **the price and size sent to the
 * exchange**; drift means one place aligns to 0.1 and another to 0.01 —
 * hence consolidated in one place.
 *
 * `tick` is the fallback already on the row (used before the instrument
 * arrives); with neither, returns 0, which callers treat as "don't align"
 * (the server and the adapter each round to the contract grid anyway).
 */
export function usePerpPriceGrid(
  exchange: ExchangeId | undefined,
  symbol: string,
  tick: string | undefined,
) {
  const instQ = usePerpInstrument(exchange, symbol);
  const tickSize = Number(instQ.data?.tickSize) || Number(tick) || 0;
  const priceDp = decimalsOf(instQ.data?.tickSize ?? tick);
  const lotSize = Number(instQ.data?.lotSize) || 0;
  const qtyDp = decimalsOf(instQ.data?.lotSize);
  return {
    tickSize,
    priceDp,
    lotSize,
    qtyDp,
    /**
     * The raw tick text for display (the "最小变动价位 x" (min price
     * increment x) line)
     */
    tickText: instQ.data?.tickSize ?? tick,
    snapPx: (v: string) => {
      const n = Number(v);
      return n > 0 && tickSize > 0 ? snapToStep(n, tickSize, priceDp) : n;
    },
    snapQty: (v: string) => {
      const n = Number(v);
      return n > 0 && lotSize > 0 ? snapToStep(n, lotSize, qtyDp) : n;
    },
  };
}

/**
 * tickSize query function for a set of contracts (the sole basis for how many
 * decimals a price shows; see lib/price-format).
 *
 * Why batch: the market list shows 5 contracts a screen, the cross-exchange
 * positions table may have a dozen rows, and hitting /perps/instrument one by
 * one turns one render into a dozen requests; the server's /perps/instruments
 * pulls the whole table once and filters anyway, so batching is cheaper.
 *
 * When unavailable, return undefined rather than guessing — the caller
 * (fmtPrice) has a magnitude fallback for "no rules", and a wrong tick would
 * drop a digit from the price, worse than the fallback.
 */
export function usePerpTickSizes(
  pairs: { exchange: ExchangeId; symbol: string }[],
): (exchange: ExchangeId | undefined, symbol: string) => string | undefined {
  const { data: accounts } = useExchangeAccounts();
  const chosenAccounts = useTradeAccountStore((st) => st.byExchange);

  const byExchange = new Map<ExchangeId, string[]>();
  for (const { exchange, symbol } of pairs) {
    const list = byExchange.get(exchange) ?? [];
    if (!list.includes(symbol)) list.push(symbol);
    byExchange.set(exchange, list);
  }
  const groups = [...byExchange].map(([exchange, symbols]) => ({
    exchange,
    // Drop the part beyond the server's count cap rather than failing the
    // whole group: those rows fall back to the magnitude ladder and still show
    // prices (a 400 for the whole group would degrade a screen of prices at
    // once)
    symbols: [...symbols].sort().slice(0, MAX_INSTRUMENT_SYMBOLS),
    // Environment follows the exchange's currently selected order account
    // (#830, same as useExchangeSimulated)
    simulated:
      accounts === undefined
        ? undefined
        : (accounts.find(
            (a) =>
              a.id ===
              pickTradeAccountId(accounts, exchange, chosenAccounts[exchange]),
          )?.simulated ?? false),
  }));

  const queries = useQueries({
    queries: groups.map((g) => ({
      queryKey: [
        'perp-instruments',
        g.exchange,
        g.symbols.join(','),
        g.simulated,
      ],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const res = await api.perps.instruments.$get(
          {
            query: {
              exchange: g.exchange,
              symbols: g.symbols.join(','),
              simulated: g.simulated ? 'true' : 'false',
            },
          },
          queryInit(signal),
        );
        if (!res.ok) throw new Error((await res.json()).error);
        return res.json();
      },
      enabled: g.simulated !== undefined && g.symbols.length > 0,
      staleTime: 5 * 60_000,
      retry: false,
    })),
  });

  const ticks = new Map<string, string>();
  groups.forEach((g, i) => {
    for (const inst of queries[i]?.data ?? []) {
      ticks.set(`${g.exchange}:${inst.ref.symbol}`, inst.tickSize);
    }
  });
  return (exchange, symbol) =>
    exchange === undefined ? undefined : ticks.get(`${exchange}:${symbol}`);
}

/**
 * Current conditional orders: exchange-side triggered plan orders
 * (`exchangeSide`).
 *
 * The unified endpoint also returns platform-side strategy legs
 * (`platformSide`); this perp panel tab only wants the former — the two have
 * different cancel paths, and mixed in one tab the cancel button couldn't
 * tell users what it cancels. Platform-side legs have their own outlet in the
 * "止盈止损" (TP/SL) entry.
 */
function usePerpPlanOrdersAll() {
  return useActivityTriggerOrders('perp');
}

/**
 * Order history (terminal rows, cursor pagination). No polling while paging —
 * history doesn't change, and refreshing it is just waste
 */
export function usePerpOrderHistory() {
  return useActivityOrderHistory('perp');
}

/**
 * Fill history (cursor pagination).
 *
 * Attribution **defaults** to `hoko` (we only answer for orders we sent; the
 * product basis is unchanged), but is passed in by the caller — previously
 * `'hoko'` was hard-coded here and the toggle lived only on the position
 * management page. So when a user closed a position manually in the exchange
 * App, that fill had long been synced into the DB (`source='external'`), yet
 * refreshing "历史成交" (Fill history) in the perp panel over and over showed
 * not a single row, and they could only conclude "you didn't sync". See the
 * header comment of components/fill-attribution-toggle.tsx.
 */
export function usePerpFillHistory(attribution: FillAttribution = 'hoko') {
  return useActivityFills('perp', attribution);
}

// ---------- Fetch aggregation for the bottom panel ----------

/**
 * Data for one panel tab.
 *
 * Rows still carry `exchange` (each row carries its source exchange; the panel
 * badges and routes cancel/amend by exchange), but it now comes from **the
 * row itself** rather than "which request this row came back from" — the
 * cross-exchange merge is already done in the server's SQL.
 *
 * `stale` replaces the pre-rework `failed` (a per-exchange "status can't be
 * confirmed" list). The semantics changed because the data source changed:
 * local snapshots can **always** be tens of seconds behind, and turning "may
 * not be fresh" into disabled buttons would leave every button half-disabled
 * all the time. The real guardrail is on the server — close/reverse checks
 * the position live before placing a reduceOnly order, returning
 * `no_position` if it's gone. This only tells the user honestly how fresh the
 * data is and why the last reconciliation failed.
 */
export interface PerpActivitySlice<T> {
  rows: { exchange: ExchangeId; item: T }[];
  /**
   * Reason codes of read failures (request layer or server business code);
   * empty array = read succeeded
   */
  errors: { code: string }[];
  /**
   * Last successful reconciliation with the exchange (ms); absent if never
   * synced
   */
  syncedAt?: number;
  /** Data may be stale: the last reconciliation failed, or never synced */
  stale: boolean;
  isPending: boolean;
  /** There's a next page (cursor not exhausted) */
  hasMore: boolean;
  loadMore: () => void;
  isLoadingMore: boolean;
}

/**
 * Placeholder code for request-layer failures (network / timeout / non-2xx),
 * shown through the same channel as server business codes
 */
const READ_FAILED = 'read_failed';

/**
 * Read failure codes. Two sources: a queryFn throw (retry:false, straight to
 * the error state) and a business error carried in the server's 200. Looking
 * only at the latter misses a whole class of network failures — then data is
 * undefined, and the UI has neither rows nor a notice, looking like
 * "everything's fine, there's just no data".
 *
 * `no_exchange_account` is deliberately dropped: no bound account is for the
 * empty state to explain (the panel has its own guidance); reporting it as a
 * read error only adds noise.
 */
function readErrors(q: {
  isError?: boolean;
  data?: { error?: string };
}): { code: string }[] {
  if (q.isError) return [{ code: READ_FAILED }];
  const code = q.data?.error;
  return code && code !== 'no_exchange_account' ? [{ code }] : [];
}

/**
 * Snapshots older than this show "数据可能不新" (data may be stale) (server
 * staleness threshold 20s + margin for one sync round)
 */
const STALE_AFTER_MS = 60_000;

function isStale(meta: { syncedAt?: number; syncError?: string } | undefined) {
  if (!meta) return false;
  if (meta.syncError) return true;
  // Never synced (syncedAt absent) doesn't count as stale: that's "not
  // started yet", not "already old"; the panel shows the empty state then,
  // and a staleness notice would only make people think orders were lost
  if (meta.syncedAt === undefined) return false;
  return Date.now() - meta.syncedAt > STALE_AFTER_MS;
}

interface InfiniteLike<P> {
  data?: { pages: P[] };
  isError?: boolean;
  isPending?: boolean;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  fetchNextPage: () => void;
}

/**
 * Paged query → panel slice. A row's source exchange always comes from the
 * row itself
 */
function toSlice<
  P extends { syncedAt?: number; syncError?: string; error?: string },
  T,
>(
  q: InfiniteLike<P>,
  rowsOf: (page: P) => T[],
  exchangeOf: (item: T) => ExchangeId,
): PerpActivitySlice<T> {
  const pages = q.data?.pages ?? [];
  const first = pages[0];
  return {
    rows: pages
      .flatMap(rowsOf)
      .map((item) => ({ exchange: exchangeOf(item), item })),
    errors: readErrors({ isError: q.isError, data: first }),
    ...(first?.syncedAt !== undefined ? { syncedAt: first.syncedAt } : {}),
    stale: isStale(first),
    isPending: q.isPending === true,
    hasMore: q.hasNextPage === true,
    loadMore: q.fetchNextPage,
    isLoadingMore: q.isFetchingNextPage === true,
  };
}

/**
 * Fetch aggregation for orders / positions / conditional orders / history.
 *
 * This is **account-level** data and doesn't belong to the "下单交易所" (order
 * exchange) picked at the top of the page — the switcher changes where the
 * next order goes, and orders already placed are shown regardless (same
 * basis as the options page's bottom panel).
 */
export function usePerpActivity(opts?: {
  /**
   * Attribution basis for fill history (the panel toggle); default = only this
   * platform's orders
   */
  fillAttribution?: FillAttribution;
  /**
   * The panel is on the "当前仓位" (Current positions) tab: position snapshots
   * use the 3s fast tier (#352)
   */
  positionsFast?: boolean;
}): {
  positions: PerpActivitySlice<PerpPanelPosition>;
  orders: PerpActivitySlice<ActivityOrder>;
  planOrders: PerpActivitySlice<
    PerpPlanOrder & { simulated: boolean; accountId: string }
  >;
  orderHistory: PerpActivitySlice<ActivityOrder>;
  fillHistory: PerpActivitySlice<ActivityFill>;
} {
  const positionsQ = usePerpPositionsAll({
    fast: opts?.positionsFast === true,
  });
  const ordersQ = usePerpOpenOrdersAll();
  const planQ = usePerpPlanOrdersAll();
  const orderHistoryQ = usePerpOrderHistory();
  const fillHistoryQ = usePerpFillHistory(opts?.fillAttribution);

  return {
    // Positions aren't paged (naturally bounded); wrapped in the same slice
    // shape only so the panel renders everything uniformly
    positions: toSlice(
      {
        data: positionsQ.data ? { pages: [positionsQ.data] } : undefined,
        isError: positionsQ.isError,
        isPending: positionsQ.isPending,
        fetchNextPage: () => {},
      },
      (p) => p.positions,
      (p) => p.ref.exchange,
    ),
    orders: toSlice(
      ordersQ,
      (p) => p.orders,
      (o) => o.ref.exchange,
    ),
    // Conditional orders aren't paged (both server sides are bounded); wrapped
    // in the same slice shape as positions
    planOrders: toSlice(
      {
        data: planQ.data ? { pages: [planQ.data] } : undefined,
        isError: planQ.isError,
        isPending: planQ.isPending,
        fetchNextPage: () => {},
      },
      (p) => p.exchangeSide,
      (o) => o.exchange,
    ),
    orderHistory: toSlice(
      orderHistoryQ,
      (p) => p.orders,
      (o) => o.ref.exchange,
    ),
    fillHistory: toSlice(
      fillHistoryQ,
      (p) => p.fills,
      (f) => f.ref.exchange,
    ),
  };
}

/**
 * The panel's "同步" (Sync) button / refresh after mutations / automatic
 * reconciliation when stale (see usePerpAutoSync): reconcile all syncable
 * accounts with the exchange in one go, then invalidate the local list
 * caches.
 *
 * Why sync explicitly after a successful mutation instead of only
 * invalidating: invalidation refetches **local snapshots**, which only change
 * after the background reconciliation round finishes. Without a push, a just
 * filled position would only show up after the staleness threshold + panel
 * polling, half a minute later.
 */
export function usePerpSync() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await api.perps.sync.$post();
      if (!res.ok) {
        /**
         * Throw with the status code and trace id (#861): a bare
         * `Error('同步失败')` left 300+ sync failures a day in production
         * impossible to tell apart as gateway 502/504, rate limit 429 or
         * something else — the server side had zero 5xx, and the only clue is
         * this status code. Copy unchanged; business failures (invalid Key
         * etc.) still come back with 200 and never get here.
         */
        const body = (await res.json().catch(() => undefined)) as
          | { error?: unknown }
          | undefined;
        throw new PerpRequestError(t('perp-sync-failed'), {
          status: res.status,
          ...(typeof body?.error === 'string' ? { code: body.error } : {}),
          ackUnknown: false,
          traceId: requestTraceId(res as unknown as Response),
        });
      }
      return res.json();
    },
    onSettled: () => {
      invalidateActivityData(queryClient, 'perp');
    },
  });
}

/**
 * Minimum interval between two automatic reconciliations (the server has its
 * own 10s per-account throttle as a backstop)
 */
const AUTO_SYNC_COOLDOWN_MS = 15_000;
/**
 * After this many consecutive automatic reconciliation rounds with data still
 * stale, stop and hand "立即同步" (Sync now) back to the user
 */
const AUTO_SYNC_MAX_ATTEMPTS = 2;

/**
 * Auto-reconcile when stale.
 *
 * In the "数据可能不新 · 立即同步" (data may be stale · sync now) notice, all
 * the user can do is click that one button — so they shouldn't have to. As
 * soon as stale holds, push a sync round automatically; the notice bar is
 * kept for when automatic sync couldn't rescue it, when the user really needs
 * to know they're looking at old data, and can still try again themselves.
 *
 * Three gates against spinning: no re-entry while a sync is in flight; at
 * least AUTO_SYNC_COOLDOWN_MS between automatic syncs; stop after
 * AUTO_SYNC_MAX_ATTEMPTS consecutive rounds still stale — when sync keeps
 * failing, more retries only replay the same error every 15 seconds.
 *
 * setTimeout rather than "check the cooldown in the effect and return if not
 * due": when the latter is held back by the cooldown nothing ever wakes it up
 * (on the syncError path stale is always true and the effect dependencies stop
 * changing), and the UI gets stuck in the worst state: "stale, not syncing,
 * and no notice".
 */
export function usePerpAutoSync(stale: boolean): {
  sync: ReturnType<typeof usePerpSync>;
  /**
   * Automatic reconciliation couldn't rescue the data: only then does the
   * notice bar need to be put in front of the user
   */
  exhausted: boolean;
} {
  const sync = usePerpSync();
  const { mutate, isPending } = sync;
  const lastAttemptAt = useRef(0);
  const [attempts, setAttempts] = useState(0);

  useEffect(() => {
    if (!stale) {
      // The data caught up: reset the quota, so the next staleness gets the
      // full number of automatic retries again
      setAttempts((n) => (n === 0 ? n : 0));
      return;
    }
    if (isPending || attempts >= AUTO_SYNC_MAX_ATTEMPTS) return;
    const wait = Math.max(
      0,
      AUTO_SYNC_COOLDOWN_MS - (Date.now() - lastAttemptAt.current),
    );
    const timer = setTimeout(() => {
      lastAttemptAt.current = Date.now();
      setAttempts((n) => n + 1);
      mutate();
    }, wait);
    return () => clearTimeout(timer);
  }, [stale, isPending, attempts, mutate]);

  return { sync, exhausted: stale && attempts >= AUTO_SYNC_MAX_ATTEMPTS };
}

// ---------- Error copy ----------

/**
 * Server reject codes → user-readable copy.
 * The strategy-shape ones (staged/trailing/breakeven) all point to the same
 * thing: these shapes can't be placed on the exchange, and platform-side
 * proxy execution doesn't support perps yet — better to say so on the spot
 * than to place a fake protection.
 */
/**
 * The one sentence for when the OKX account mode blocks perps. Shared by the
 * panel notice bar and the reject copy — saying it two ways would make users
 * think it's two problems.
 */
export const PERP_ACCOUNT_MODE_TEXT = t(
  'perp-okx-account-spot-mode-which-does',
);

/**
 * The same sentence for Bitget's gate: shared by the gate card and the reject
 * copy (#217), same reason as above
 */
export const PERP_BITGET_ACCOUNT_MODE_TEXT = t(
  'perp-bitget-classic-accounts-not-supported-yet',
);

/**
 * The two lines of the account-mode gate card: `hint` says what the problem
 * is, `guide` says where to change it (when we can't switch on the user's
 * behalf).
 *
 * Must be split by exchange: OKX needs to switch to "合约模式" (futures mode),
 * Bitget needs to upgrade to "统一账户" (unified account); wrong guidance is
 * worse than none (users follow it and find it doesn't work). Bitget's hint
 * already says where to change it, so no extra guide line — we don't have the
 * exact menu path in the Bitget App, and making one up might be wrong.
 */
export function accountModeGateText(
  exchange: ExchangeId | undefined,
  mode: string | undefined,
): { hint: string; guide?: string } {
  if (exchange === 'okx') {
    return {
      hint: PERP_ACCOUNT_MODE_TEXT,
      guide: t('perp-okx-app-website-account-settings-account'),
    };
  }
  if (exchange === 'bitget') return { hint: PERP_BITGET_ACCOUNT_MODE_TEXT };
  return {
    hint: t('perp-current-account-mode-v0-does-not', {
      v0: mode ? t('perp-mode', { mode }) : '',
    }),
    guide: t('perp-switch-account-mode-exchange-apps-account'),
  };
}

/**
 * When we can't switch the account mode on the user's behalf, each reason
 * category maps to "what the user must do first" (#218). Categories are
 * normalized by the adapter from the exchange's structured pre-check results
 * (not paraphrasing the raw text), so they can be specific; `other` has no
 * matching action, and the gate card falls back to giving only the exchange
 * path.
 */
const ACCOUNT_MODE_BLOCKER_TEXT: Partial<Record<AccountModeBlocker, string>> = {
  open_orders: t('perp-cancel-all-open-orders-account-including'),
  option_positions: t('perp-close-option-positions'),
  positions: t('perp-close-all-positions-account'),
  borrowings: t('perp-repay-all-borrowings'),
  copy_trading: t('perp-stop-lead-trading-copy-trading'),
  not_eligible: t('perp-complete-exchanges-requirements-futures-mode-app'),
};

/**
 * The "切换前需先" (before switching, first) checklist on the gate card;
 * compliance gets its own sentence (that's not an action the user can take)
 */
export function accountModeBlockerLines(
  codes: readonly AccountModeBlocker[] | undefined,
): { actions: string[]; compliance: boolean } {
  const actions: string[] = [];
  for (const c of codes ?? []) {
    const text = ACCOUNT_MODE_BLOCKER_TEXT[c];
    if (text) actions.push(text);
  }
  return { actions, compliance: codes?.includes('compliance') ?? false };
}

const PERP_ERROR_TEXT: Record<string, string> = {
  no_exchange_account: t('perp-connect-exchange-api-key-continue'),
  trade_permission_missing: t('perp-connected-api-key-lacks-trade-permission'),
  invalid_key: t('perp-api-key-no-longer-valid-connect'),
  // The Key is fine and rebinding won't help (Issue #410); same copy as the
  // options panel, with the egress IP in the workbench's top notice
  ip_rejected: t('option-exchange-rejected-hokos-server-ip-add'),
  exchange_not_supported: t('perp-perp-orders-not-supported-exchange-yet'),
  // The same normalized code means different actions on the two exchanges —
  // copy is taken per exchange (see perpErrorText)
  ACCOUNT_MODE_UNSUPPORTED: t(
    'perp-current-exchange-account-mode-does-not-support',
  ),
  account_mode_switch_blocked: t(
    'perp-exchange-does-not-allow-switching-account',
  ),
  // Two business rejections the exchange gives at the switching step: the
  // actions are entirely different, so they don't share one sentence
  ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP: t(
    'perp-exchange-requires-clear-positions-new-mode',
  ),
  ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE: t(
    'perp-account-does-not-meet-switch-requirements',
  ),
  account_mode_switch_not_supported: t(
    'perp-exchange-does-not-support-switching-account',
  ),
  trigger_price_required: t('perp-trigger-order-needs-trigger-price'),
  trigger_price_at_market: t('perp-trigger-price-equals-current-price-so'),
  trigger_ref_price_unavailable: t(
    'perp-contracts-current-price-unavailable-so-trigger',
  ),
  trigger_source_not_supported: t(
    'perp-exchange-does-not-support-selected-trigger',
  ),
  plan_tpsl_not_supported: t('perp-trigger-orders-exchange-cannot-carry-tp'),
  exchange_unavailable: t(
    'perp-exchange-temporarily-unreachable-please-try-again',
  ),
  exchange_market_unavailable: t(
    'perp-exchange-market-data-connection-unhealthy-so',
  ),
  contract_not_found: t('perp-contract-has-delisted-not-tradable-pick'),
  inverse_contract_not_supported: t(
    'perp-coin-margined-inverse-contracts-not-supported',
  ),
  margin_adjust_not_supported: t(
    'perp-exchange-has-no-isolated-margin-balance',
  ),
  POSITION_NOT_FOUND: t('perp-no-matching-position-found-may-already'),
  MARGIN_ADJUST_EXCEEDED: t(
    'perp-exceeds-maximum-adjustable-amount-allowed-exchange',
  ),
  MARGIN_ADJUST_BLOCKED_BY_ORDERS: t(
    'perp-position-has-open-closing-orders-exchange',
  ),
  per_side_leverage_unsupported: t(
    'perp-margin-mode-account-shares-one-multiplier',
  ),
  // Per-side setting written halfway (#572): long already applied on the
  // exchange, short not written. Can't say "didn't take effect" — that would
  // make the user click again with the original values; the panel has
  // already re-read the exchange's current state (onSettled of
  // useSetPerpLeverage), so they check it and only fill in the short side
  leverage_partially_applied: t(
    'perp-long-leverage-already-applied-exchange-but',
  ),
  INVERSE_NOT_SUPPORTED: t(
    'perp-coin-margined-inverse-contracts-not-supported',
  ),
  invalid_quantity: t('perp-invalid-order-size-please-enter'),
  limit_price_required: t('perp-limit-order-needs-price'),
  read_failed: t('perp-data-unavailable-so-state-cannot-confirmed'),
  no_position: t('perp-no-matching-position-found-may-already'),
  position_side_required: t('perp-contract-holds-both-long-short-say'),
  margin_mode_required: t('perp-contract-holds-both-cross-isolated-position'),
  close_in_progress: t('perp-previous-close-contract-still-processing-wait'),
  order_gone: t('perp-order-already-filled-canceled-list-has'),
  // Chase: only accepts this platform's open limit orders (orders from other
  // clients have no local row, and the engine can't patrol them)
  order_not_local: t('perp-order-not-placed-hoko-so-cannot'),
  order_not_chaseable: t('perp-only-open-limit-orders-can-chased'),
  book_unavailable: t('perp-order-book-price-unavailable-right-now'),
  order_not_found: t('tpsl-order-not-placed-through-hoko-so'),
  // Protection orders placed with the main order can't be canceled on this
  // exchange (measured on OKX). Only appears in the per-item acks of batch
  // cancel — the per-item entry, by the same criterion, doesn't offer a cancel
  // button at all (see canCancelAttachedPositionTpsl)
  cancel_not_supported: t('perp-exchange-cannot-cancel-protective-order-own'),
  // The platform-side conditional order is no longer cancelable (triggered
  // in flight / terminal)
  not_cancelable: t('order-conditional-order-has-already-triggered-has'),
  amend_attached_not_supported: t(
    'tpsl-exchange-does-not-support-editing-attached',
  ),
  tpsl_carrier_platform: t('tpsl-orders-tp-sl-monitored-hoko-edit'),
  amend_not_supported: t('perp-exchange-does-not-support-amending-cancel'),
  // Another amend of the same order is still running. Local frozen legs are
  // overwritten as a whole group; letting a second one through would make it
  // diverge from the exchange (the panel would lie from then on), hence
  // serialized
  amend_in_progress: t('perp-orders-tp-sl-being-amended-right'),
  lock_unavailable: t('tpsl-service-busy-lock-service-unavailable-please'),
  // Amend path: same as the original value after tick alignment. Mostly true —
  // the tier the user wanted to change was swallowed by the contract's
  // minimum price increment; saying so is more useful than "exchange
  // rejected"
  no_changes: t('perp-new-values-match-current-order-prices'),
  plan_execution_not_amendable: t('perp-market-executed-trigger-order-has-no'),
  plan_limit_price_required: t(
    'perp-switching-limit-execution-needs-order-price',
  ),
  tp_order_price_required: t(
    'perp-switching-take-profit-limit-execution-needs',
  ),
  sl_order_price_required: t('perp-switching-stop-loss-limit-execution-needs'),
  tp_execution_not_amendable: t('perp-market-executed-take-profit-has-no'),
  sl_execution_not_amendable: t('perp-market-executed-stop-loss-has-no'),
  tpsl_leg_not_found: t('perp-there-no-protective-leg-side-right'),
  tp_trigger_side_invalid: t('perp-take-profit-trigger-sits-side-would'),
  sl_trigger_side_invalid: t('perp-stop-loss-trigger-sits-side-would'),
  /**
   * Audit H2: the protection line converted from lot cost prices has already
   * been crossed by the current price. The copy must spell out "already
   * crossed" — the user sees a familiar template, and without explanation
   * they'll just think it's a system error and retry the same action over
   * and over.
   */
  trigger_price_crossed: t('perp-tp-sl-levels-derived-from-lots'),
  /**
   * Audit M3: a stop line beyond the liquidation line = never reached. The
   * copy must point out "liquidated first", otherwise users just think the
   * validation is too strict and retry with an even farther stop — which is
   * worse.
   */
  sl_beyond_liquidation: t('perp-stop-sits-beyond-liquidation-price-so'),
  callback_abs_too_large: t('perp-trailing-offset-cannot-greater-than-equal'),
  /**
   * #225: the hard stop price lies on the wrong side of the current price. Its
   * own code and its own sentence: a trailing leg's "触发价" (trigger price) is
   * the activation price, and saying "trigger price crossed" would send users
   * to edit the wrong field.
   */
  hard_stop_crossed: t('tpsl-hard-stop-side-would-trigger-immediately'),
  /**
   * Audit M1: the position already has protection on the same carrier. The
   * copy must say "already exists" rather than "failed", otherwise users just
   * retry with another template — which is exactly the path to stacking a
   * second full set of stop-losses.
   */
  tpsl_already_active: t('perp-position-already-has-tp-sl-so'),
  limit_offset_abs_too_large: t('perp-limit-offset-cannot-greater-than-equal'),
  TRIGGER_PRICE_INVALID: t('perp-trigger-price-sits-side-would-fire'),
  leverage_not_applied: t('perp-leverage-change-did-not-take-effect'),
  tpsl_anchor_unavailable: t('perp-mark-price-unavailable-so-tp-sl'),
  // Same kind as tpsl_anchor_unavailable: no placing when the conversion
  // inputs are incomplete (the contract's minimum price increment)
  instrument_meta_unavailable: t('perp-contracts-tick-size-unavailable-so-tp'),
  tpsl_reduce_only_unsupported: t('perp-reduce-only-order-cannot-carry-tp'),
  order_persist_failed: t('perp-order-could-not-persisted-please-try'),
  internal_error: t('perp-service-error-please-try-again-shortly'),
  // Carrier mutual exclusion (plan §2): one position can't have both an
  // exchange-side and a platform-side protection set
  // Protection set editor (#957 / #958)
  protection_stale: t('perp-protection-changed-elsewhere-reloaded'),
  breakeven_without_tp: t('perp-breakeven-needs-take-profit'),
  breakeven_tp_closes_all: t('perp-breakeven-tp-closes-all'),
  breakeven_ladder_tp_not_fixed: t('perp-breakeven-ladder-tp-not-fixed'),
  breakeven_ladder_too_few_rungs: t('perp-breakeven-ladder-too-few-rungs'),
  qty_exceeds_position: t('perp-leg-size-exceeds-position'),
  exchange_leg_qty_not_amendable: t('perp-exchange-leg-size-not-amendable'),
  // Sizes off the contract grid / below its minimum (#1427)
  qty_off_grid: t('perp-leg-size-off-lot-grid'),
  qty_below_min_size: t('perp-leg-size-below-min-size'),
  // Two legs on one side at one price (2026-11-13): the server refuses the
  // second copy; merge them or move one
  duplicate_leg_price: t('perp-leg-duplicate-price'),
  attached_pair_split_unsupported: t('perp-attached-pair-split-unsupported'),
  limit_price_beyond_trigger: t('perp-limit-price-beyond-trigger'),
  limit_offset_beyond_zero: t('perp-limit-offset-beyond-activation'),
  migrate_failed: t('perp-migrate-failed-original-kept'),
  migrate_failed_replacement_live: t('perp-migrate-failed-replacement-live'),
  // The original's cancel timed out and couldn't be read back (#1553): the
  // replacement is kept, so there may be two
  migrate_unknown: t('perp-migrate-unknown-replacement-kept'),
  // In-flight protection set (#1666 / #1667): the source order filled /
  // triggered between the read and the submit — its legs guard the position
  // now, and are changed there
  source_partially_filled: t('perp-inflight-source-partially-filled'),
  source_triggered: t('perp-inflight-source-triggered'),
  plan_order_unverifiable: t('perp-inflight-plan-unverifiable'),
  plan_tpsl_amend_not_supported: t('perp-inflight-plan-tpsl-not-supported'),
  skipped_after_failure: t('perp-skipped-after-failure'),
  platform_write_rolled_back: t('perp-platform-write-rolled-back'),
  protection_read_unavailable: t('perp-protection-read-unavailable'),
  breakeven_line_crossed: t('perp-breakeven-line-crossed'),
  breakeven_floor_crossed: t('perp-breakeven-floor-crossed'),
  carrier_conflict_native: t(
    'perp-contract-already-has-exchange-side-protection',
  ),
  carrier_conflict_platform: t(
    'perp-contract-already-has-hoko-monitored-protection',
  ),
  carrier_check_unavailable: t(
    'perp-exchange-side-protection-flight-cannot-read',
  ),
  tpsl_carrier_conflict: t('perp-conflicting-tp-sl-carriers-so-order'),
  // When plan-order protection is carried by this platform, changing it goes
  // through the platform-leg path (the frontend routes by carrier); these two
  // are fallback copy for direct API calls / broken routing, unreachable from
  // the normal UI
  tpsl_carrier_mismatch: t('perp-trigger-orders-tp-sl-carried-hoko'),
  plan_amend_with_platform_tpsl: t('perp-trigger-order-carries-hoko-side-tp'),
  platform_create_failed: t('perp-hoko-side-protective-leg-could-not'),
  invalid_callback: t('perp-trailing-offset-must-greater-than-0'),
  invalid_idempotency_key: t(
    'perp-invalid-request-identifier-refresh-page-try',
  ),
  idempotency_conflict: t('perp-order-contents-changed-within-same-submission'),
  plan_order_ack_unknown: t(
    'perp-previous-submission-had-unknown-outcome-trigger',
  ),
  order_rejected: t('perp-exchange-rejected-order-adjust-parameters-try'),
  // The exchange returned an explicit rejection but the code isn't in the
  // normalization table (definitely not filled, not "outcome unknown")
  UNKNOWN: t('perp-exchange-rejected-order-unknown-reason-adjust'),
  // Strategy shapes
  template_not_found: t('perp-tp-sl-strategy-no-longer-exists'),
  template_scope_mismatch: t(
    'perp-selected-strategy-does-not-apply-perpetuals',
  ),
  template_invalid: t('perp-selected-strategys-rules-unavailable-pick-another'),
  template_rules_unsupported: t('tpsl-rule-list-strategies-cannot-used-orders'),
  tpsl_leverage_unavailable: t('perp-leverage-unavailable-roi-tpsl'),
  template_mode_mismatch: t('perp-selected-strategy-does-not-apply-pro'),
  // The next three only come from the position attach path
  // (POST /perps/positions/tpsl): trigger prices convert from **entry lot
  // cost prices**, and when the ledger can't account for the lots it would
  // rather reject than paste a set based on the position average price
  position_ledger_unavailable: t('perp-accounts-entry-lot-ledger-still-being'),
  position_lots_ambiguous: t('perp-entry-lots-hoko-recorded-do-not'),
  // The just-filled one isn't booked yet (the exchange's fills endpoint lags
  // positions by a beat); retry in a few seconds
  position_lots_pending: t('perp-just-filled-entry-lot-still-being'),
  // The next three come from attach's live position check inside lock:close:
  // the snapshot/ledger read before taking the lock may have been changed by
  // a concurrent close, so inside the lock the exchange is authoritative
  position_gone: t('tpsl-there-no-position-contract-any-more'),
  lot_below_min_size: t('tpsl-lots-remaining-size-below-contracts-minimum'),
  position_changed: t('tpsl-position-contract-just-changed-part-may'),
  position_check_unavailable: t('tpsl-exchange-side-position-could-not-read'),
  // "Which lots have unknown origin" can only be shown on the position
  // management page (that page has ledger.lots); pointing there beats making
  // users guess
  position_partially_foreign: t('perp-part-position-not-opened-through-hoko'),
  /**
   * The copy deliberately doesn't mention "批次" (lots): this code now comes
   * back on two paths — attach (remaining lots not placed) and batch cancel
   * (remaining legs not canceled). Saying "已挂出的批次保持不变" (placed lots
   * stay unchanged) would make users read, in a cancel ack, a sentence
   * unrelated to what they just did. Same copy as the options side, sharing
   * one message key.
   */
  lock_lost: t('tpsl-operation-took-too-long-lock-released'),
  // These two reject reasons now only come back in the plan-order-attached
  // case (regular orders and attach are already carried platform-side)
  /**
   * These three are `planPerpTpsl`'s fail-closed rejects: that conversion only
   * attaches natively and can't place staged/trailing/breakeven.
   *
   * The copy **no longer says "计划委托不支持" (plan orders don't support
   * it)** — plan orders now support these three shapes (carried by Hoko
   * platform legs, see the internal plan "Perp Plan Order Platform Tpsl
   * Plan"), so that sentence is now false. The message keys weren't deleted
   * as the plan originally said either: these three codes still exist on the
   * server (unreachable on the normal path after carrier routing, but they're
   * defensive branches), and deleting the keys would show users a raw code if
   * one ever fires. Changed to a sentence that holds at any trigger point.
   */
  staged_execution: t('perp-staged-tp-sl-cannot-placed-exchange'),
  trailing_execution: t('perp-trailing-tp-sl-cannot-placed-exchange'),
  breakeven_requires_platform: t(
    'perp-break-even-stops-cannot-placed-exchange',
  ),
  sl_beyond_max_loss: t('perp-stop-distance-must-under-100-adjust'),
  // Exchange normalized reject codes
  INSUFFICIENT_BALANCE: t('perp-insufficient-available-margin'),
  MIN_SIZE_NOT_MET: t('perp-size-below-contracts-minimum-order-size-minimum'),
  MAX_SIZE_EXCEEDED: t('perp-size-exceeds-contracts-per-order-cap'),
  QTY_NOT_REPRESENTABLE: t('perp-size-does-not-match-contracts-step'),
  PRICE_OUT_OF_RANGE: t('perp-order-price-outside-exchanges-price-band'),
  LEVERAGE_EXCEEDED: t('perp-leverage-exceeds-contracts-cap'),
  REDUCE_ONLY_CONFLICT: t('perp-close-size-exceeds-what-closable-cancel'),
  REDUCE_ONLY_UNSUPPORTED: t('perp-account-uses-one-way-net-position'),
  INSTRUMENT_SUSPENDED: t('perp-contract-halted'),
  INSTRUMENT_NOT_FOUND: t(
    'perp-contract-doesnt-exist-current-trading-environment',
  ),
  // Mostly the price wasn't on the tickSize grid and the exchange aligned it
  // back to the original value (the frontend already blocks this before
  // submit; this covers stale list data)
  AMEND_NO_CHANGE: t('perp-new-price-size-matches-current-order'),
  DUPLICATE_CLIENT_ORDER_ID: t('perp-order-may-already-have-submitted-do'),
  /**
   * Pre-write read timeout (#560): the exchange received nothing, **definitely
   * not placed / amended / canceled**. The server returns 409 (place, attach)
   * or 502 (paths that don't write the ledger, like cancel and amend); both
   * can be retried directly — the 409 on the order path makes
   * isDeterministicPerpReject switch to a new idempotency key.
   */
  pre_write_timeout: t('tpsl-exchange-timed-out-nothing-sent-safe'),
};

/**
 * Exchange-specific reject copy: the same normalized code needs different
 * wording on different exchanges. ACCOUNT_MODE_UNSUPPORTED is the typical
 * case — OKX needs to switch to "合约模式" (futures mode), Bitget to upgrade
 * to "统一账户" (unified account); wrong guidance is worse than none (users
 * follow it and find it doesn't work).
 */
const PERP_ERROR_TEXT_BY_EXCHANGE: Partial<
  Record<ExchangeId, Record<string, string>>
> = {
  okx: {
    ACCOUNT_MODE_UNSUPPORTED: PERP_ACCOUNT_MODE_TEXT,
  },
  bitget: {
    ACCOUNT_MODE_UNSUPPORTED: PERP_BITGET_ACCOUNT_MODE_TEXT,
  },
};

/**
 * Reason copy when a read query fails (the notice bar at the top of the
 * positions / orders / account panels)
 */
export function perpReadErrorText(
  code: string | undefined,
): string | undefined {
  if (!code) return undefined;
  return PERP_ERROR_TEXT[code] ?? t('perp-failed-fetch-data-code', { code });
}

/**
 * The generic copy of a server error code (undefined = none, the raw code
 * would show). For the in-flight protection set's codes (#1666) the chart
 * relies on: its test keeps them from going bare
 */
export function perpErrorTextOf(code: string): string | undefined {
  return PERP_ERROR_TEXT[code];
}

function perpErrorMessage(
  status: number,
  code: string | undefined,
  exchange: ExchangeId | undefined,
  /**
   * Field-level explanation the server sends with `validation_failed` (see
   * api's lib/validation-error)
   */
  detail?: string,
): string {
  /**
   * Request body validation failed (#317): this failure **never left our
   * site**, and must never fall through to "交易所暂时不可用，请稍后重试"
   * (exchange temporarily unavailable, retry later) below — following that
   * would just mean retrying forever. The server's message names the field
   * that failed; show it as is.
   */
  if (code === 'validation_failed') {
    return detail
      ? t('option-invalid-request-v0', { v0: detail })
      : t('option-invalid-request-check-form-try-again');
  }
  // Exchange-specific copy first: the same code needs different wording on
  // the two exchanges
  const byExchange =
    exchange && code
      ? PERP_ERROR_TEXT_BY_EXCHANGE[exchange]?.[code]
      : undefined;
  if (byExchange) return byExchange;
  if (code && PERP_ERROR_TEXT[code]) return PERP_ERROR_TEXT[code];
  if (status === 429) return t('perp-too-many-requests-please-try-again');
  if (status === 422) return t('perp-rejected-v0', { v0: code ?? 'unknown' });
  return t('perp-exchange-temporarily-unavailable-v0-please-try', {
    v0: code ? t('option-code', { code }) : '',
  });
}

/**
 * **Per-item** reject copy in batch acks. Batch entry failures don't use HTTP
 * status codes (the whole thing is still 200), but per-item error codes are
 * the same set as order rejects, so the same table is looked up with the
 * business-reject basis.
 */
export function perpRejectText(
  code: string | undefined,
  exchange?: ExchangeId,
): string {
  return perpErrorMessage(422, code, exchange);
}

/**
 * Reject copy for a position's protection set (`PUT
 * /perps/positions/protection`: the editor, and every TP/SL drag / tap on the
 * chart), the whole request or one item. `trigger_price_crossed` here is about
 * the trigger price the user gave: price went past it between the check on
 * screen and the server's. The generic table's copy is about levels derived
 * from a lot's cost by a template ("use a different strategy") and answered
 * the wrong question, e.g. for "保本止损" (Break-even stop, #2527)
 */
export function protectionRejectText(
  code: string | undefined,
  exchange?: ExchangeId,
): string {
  return code === 'trigger_price_crossed'
    ? t('perp-protection-trigger-crossed')
    : perpRejectText(code, exchange);
}

/**
 * Only takes ok/status/json: hono RPC's response type is "a union per status
 * code", and writing the success body into the signature makes TS try, and
 * fail, to narrow the union at every call site. The success body's type is
 * given explicitly by the call site via a generic.
 */
type PerpResponse = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
};

/**
 * Structured error for mutation requests: call sites use it to tell
 * "deterministic reject" from "outcome unknown". A bare Error can't carry that
 * distinction, and when to reset the idempotency key depends exactly on it
 * (see isDeterministicPerpReject).
 */
export class PerpRequestError extends Error {
  /** HTTP status code */
  readonly status: number;
  /**
   * Server error code (body.error); absent for unstructured error bodies (e.g.
   * a gateway 502 page)
   */
  readonly code?: string;
  /**
   * The server explicitly says "submitted but outcome unknown" — the order
   * may already have filled on the exchange
   */
  readonly ackUnknown: boolean;
  /**
   * Trace id (`X-Request-Id`; for order requests it's the idempotency key).
   * Only for error reporting: with it, this frontend event matches the server
   * one (see lib/telemetry-policy.ts).
   */
  readonly traceId?: string;
  constructor(
    message: string,
    opts: {
      status: number;
      code?: string;
      ackUnknown: boolean;
      traceId?: string;
    },
  ) {
    super(message);
    this.name = 'PerpRequestError';
    this.status = opts.status;
    this.code = opts.code;
    this.ackUnknown = opts.ackUnknown;
    this.traceId = opts.traceId;
  }
}

/**
 * Deterministic reject = the server answers in structured form "this one
 * definitely wasn't sent / was rejected", so retrying with a new idempotency
 * key is safe. The judgment must be conservative — better to miss (one more
 * retry blocked by replay) than misjudge:
 * - ackUnknown → the order may have filled, never reset (the core guardrail
 *   against double orders);
 * - not a PerpRequestError (a network error thrown by fetch, the response
 *   never came back) → don't reset;
 * - code absent (an unstructured error body not from our API, like a reverse
 *   proxy 502 page) → don't reset;
 * - 5xx (server/upstream fault, processing progress unknown) → don't reset.
 *   For codes like leverage_not_applied that are "502 but actually
 *   terminal", the retry converges via replay into a 422 reject, and the next
 *   attempt can reset.
 */
export function isDeterministicPerpReject(e: unknown): boolean {
  return (
    e instanceof PerpRequestError &&
    !e.ackUnknown &&
    e.code !== undefined &&
    e.status < 500
  );
}

/**
 * Unified error semantics. ackUnknown (whether the exchange accepted it is
 * unknown) gets its own wording: such failures must **not** suggest "you can
 * re-place" — the order may already have filled on the exchange, and
 * re-placing would double the position.
 */
async function unwrap<T>(
  res: PerpResponse,
  /**
   * The request's exchange: reject copy is taken per exchange (see
   * perpErrorMessage); absent falls back to generic copy
   */
  exchange?: ExchangeId,
): Promise<T> {
  const body = (await res.json().catch(() => undefined)) as
    | Record<string, unknown>
    | undefined;
  if (!res.ok || !body || 'error' in body) {
    const code = typeof body?.error === 'string' ? body.error : undefined;
    const ackUnknown = body?.ackUnknown === true;
    const message = ackUnknown
      ? t('perp-submitted-unknown-outcome-network-exchange-timeout')
      : perpErrorMessage(
          res.status,
          code,
          exchange,
          typeof body?.message === 'string' ? body.message : undefined,
        );
    /**
     * The key number of `position_partially_foreign` is in the body, not the
     * code: without saying "how much size has unknown origin", the rejection
     * is an abstract sentence with nothing to act on — the user neither knows
     * how much to close nor can tell whether it's the one they added in the
     * exchange App.
     */
    const foreign =
      typeof body?.foreignBaseQty === 'string'
        ? body.foreignBaseQty
        : undefined;
    throw new PerpRequestError(
      foreign
        ? t('perp-message-about-foreign-unknown-origin', { message, foreign })
        : message,
      {
        status: res.status,
        code,
        ackUnknown,
        // PerpResponse is a structural type (declaring only ok/status/json);
        // at runtime it's the Response fetch returned, which is exactly what
        // the WeakMap keys on
        traceId: requestTraceId(res as unknown as Response),
      },
    );
  }
  return body as T;
}

/**
 * What to refresh after any mutation: the panel's five lists, account
 * balance, workbench total assets — refresh locally once, then push a
 * reconciliation round with the exchange (lists read local snapshots, and
 * invalidation alone refetches the same old snapshot). Implementation in
 * lib/activity-sync.ts, shared by perps and options.
 *
 * **No need to call it explicitly on the success path**: after any trading
 * action with a mutationKey succeeds, providers.tsx's MutationCache-level
 * onSuccess has already pushed a round uniformly (criteria in
 * lib/post-mutation-sync.ts), and both happening in the same beat still fire
 * only one sync request. What remains here is the **failure path** — rejects
 * like "order already filled/canceled" mean that panel row should vanish
 * anyway, and failures don't go through that unified exit.
 */
function usePerpInvalidate() {
  const queryClient = useQueryClient();
  return () => syncActivityAfterMutation(queryClient, ['perp']);
}

// ---------- Mutations ----------

/**
 * Request body + idempotency key: the key goes in a request header, not the
 * body
 */
type WithIdem<T> = T & { idempotencyKey?: string };

/**
 * Move the idempotency key from the request object into the request header.
 * hono RPC's header argument is an optional second parameter, so when the key
 * is absent the whole object is omitted.
 */
function splitIdem<T extends object>(
  v: WithIdem<T>,
): [{ json: T }, { headers: Record<string, string> }?] {
  const { idempotencyKey, ...json } = v;
  return [
    { json: json as T },
    idempotencyKey
      ? { headers: { 'Idempotency-Key': idempotencyKey } }
      : undefined,
  ];
}

/**
 * The idempotency key of one "submit intent".
 *
 * Just two rules, and neither can be dropped:
 * 1. **Same request content → same key**. When the user clicks again after a
 *    timeout (or the network layer resends), the server uses it to converge
 *    the two into one order — "close 0.1 clicked twice actually closed 0.2"
 *    is exactly what missing this rule does.
 * 2. **Request content changes → switch key immediately**. The same key with
 *    a different payload is rejected by the server with 409 (protection
 *    against "thought the parameters changed but got the old order's ack
 *    back"), so resubmitting with a changed size must be a new order.
 *
 * Call `reset()` after success to get a new key: a user deliberately placing
 * an identical order again shouldn't be blocked by their previous one.
 */
export function usePerpIdempotencyKey(payload: unknown): {
  key: string;
  reset: () => void;
} {
  const signature = JSON.stringify(payload ?? null);
  const ref = useRef<{ signature: string; key: string } | null>(null);
  if (!ref.current || ref.current.signature !== signature) {
    ref.current = { signature, key: crypto.randomUUID().replace(/-/g, '') };
  }
  const reset = useCallback(() => {
    ref.current = null;
  }, []);
  return { key: ref.current.key, reset };
}

/**
 * The placement routes extend their ack with `noteSaved` (#1981,
 * `tradeNoteAckField`) at the route, not in the shared result schemas, so the
 * explicit `unwrap<…>` types below add it back. Present only when the request
 * carried a non-empty `note`; callers that send none (chart quick trade)
 * never see it
 */
type WithNoteAck<T> = T & { noteSaved?: boolean };

export function usePlacePerpOrder() {
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_order'],
    mutationFn: async (req: AccountScoped<WithIdem<PerpOrderRequest>>) =>
      unwrap<WithNoteAck<PerpOrderResult>>(
        await api.perps.orders.$post(...splitIdem(req)),
        req.exchange,
      ),
    onSuccess: (r) => {
      invalidate();
      if (ackShowsFill(r)) playFillSound();
    },
  });
}

export function useCancelPerpOrder() {
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_order_cancel'],
    mutationFn: async (req: AccountScoped<CancelPerpOrderRequest>) =>
      unwrap<{ canceled: true }>(
        await api.perps.orders.cancel.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: () => {
      invalidate();
      toast.success(t('perp-order-canceled'));
    },
    // Already filled/canceled must refresh too: that row should vanish anyway
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

export function useAmendPerpOrder() {
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_order_amend'],
    mutationFn: async (req: AccountScoped<AmendPerpOrderRequest>) =>
      unwrap<{ amended: true }>(
        await api.perps.orders.amend.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: () => {
      invalidate();
      toast.success(t('perp-amendment-submitted'));
    },
    onError: (e: Error) => {
      invalidate();
      toastAmendError(e, e.message);
    },
  });
}

/**
 * Chase: the order price is aligned on the spot to the top level of the
 * same-side book (buy → best bid / sell → best ask), then followed
 * continuously by the engine (`activityOrder.chasing`). The ack carries the
 * aligned price, printed directly in the toast — what the user confirmed is
 * "chase the order book price", so they must see where it got to.
 */
export function useChasePerpOrder() {
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_order_chase'],
    mutationFn: async (req: AccountScoped<ChasePerpOrderRequest>) =>
      unwrap<ChasePerpOrderResult>(
        await api.perps.orders.chase.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: (r) => {
      invalidate();
      toast.success(
        t('perp-chasing-started-order-price-set-v0', { v0: r.price }),
      );
    },
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

/**
 * Stop chasing: only removes the flag; the order stays at the last chased
 * price (not a cancel)
 */
export function useStopChasePerpOrder() {
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_order_chase_stop'],
    mutationFn: async (req: AccountScoped<ChasePerpOrderRequest>) =>
      unwrap<{ chasing: false }>(
        await api.perps.orders.chase.stop.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: () => {
      invalidate();
      toast.success(t('perp-chasing-stopped-order-stays-current-price'));
    },
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

/**
 * Amend the TP/SL declared with an open order (add / change / delete). The
 * server **amends the main order** (OKX amend-order attachAlgoOrds / Bitget
 * modify-order presets), not cancel-and-replace. The ack carries the amended
 * declared legs (including the read-back-verified registered tri-state), and
 * the panel row catches up on the spot.
 */
export function useAmendPerpOrderTpsl() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['perp_order_tpsl_amend'],
    mutationFn: async (req: AccountScoped<AmendPerpOrderTpslRequest>) =>
      unwrap<{ amended: true; legs: PerpTpslLeg[] }>(
        await api.perps.orders.tpsl.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: (r) => {
      invalidateActivity(queryClient);
      const missing = r.legs.filter((l) => l.registered === false);
      if (missing.length) {
        toast.warning(
          t('tpsl-exchange-accepted-amend-but-v0-could', {
            v0: missing
              .map((l) =>
                l.leg === 'takeProfit'
                  ? t('perp-take-profit')
                  : t('perp-stop-loss'),
              )
              .join(' / '),
          }),
        );
      } else {
        toast.success(t('tpsl-order-tp-sl-updated'));
      }
    },
    onError: (e: Error) => {
      invalidateActivity(queryClient);
      toastAmendError(e, e.message);
    },
  });
}

export function useClosePerpPosition() {
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_position_close'],
    mutationFn: async (
      req: AccountScoped<WithIdem<ClosePerpPositionRequest>>,
    ) =>
      unwrap<PerpOrderResult>(
        await api.perps.positions.close.$post(...splitIdem(req)),
        req.exchange,
      ),
    onSuccess: (r, req) => {
      invalidate();
      if (ackShowsFill(r)) playFillSound();
      if (req.execution !== 'market') {
        toast.success(t('perp-limit-close-order-placed'));
        return;
      }
      // Market close uses IOC and the server already checked the terminal
      // state: if we can say "how much filled", don't say "已提交" (submitted).
      // Especially with zero fill it must not be reported as success — users
      // would think the position is gone
      const filled = r.filledQuantity;
      if (filled === undefined) {
        toast.success(t('perp-close-submitted-confirm-fill-positions-list'));
      } else if (!(Number(filled) > 0)) {
        toast.warning(CLOSE_NOT_FILLED_TEXT);
      } else if (Number(filled) < Number(r.quantity) * (1 - 1e-9)) {
        toast.warning(
          t('perp-partially-filled-closed-filled-quantity-rest', {
            filled,
            quantity: r.quantity,
          }),
        );
      } else {
        toast.success(t('perp-position-closed'));
      }
    },
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

/**
 * Reverse (close + open the opposite side with the same size). The server
 * does it within one request; the frontend **no longer** sends two itself:
 * the close ack only means accepted, and on zero/partial fill, reversing the
 * full snapshot size would leave a residual position + a new opposite one.
 *
 * 200 doesn't mean "reversed": when there's no open leg, skipped gives the
 * reason, and the user must be told truthfully what position they hold right
 * now — such intermediate states need the user's confirmation more than an
 * outright failure.
 */
export function useReversePerpPosition() {
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_position_reverse'],
    mutationFn: async (req: AccountScoped<ReversePerpPositionRequest>) =>
      unwrap<PerpReverseResult>(
        await api.perps.positions.reverse.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: (r) => {
      invalidate();
      if (reverseShowsFill(r)) playFillSound();
      if (r.open) {
        toast.success(t('perp-reversed'));
        return;
      }
      toast.warning(reverseSkipText(r));
    },
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

/**
 * Explanation for an IOC close order with zero fill. The most common cause is
 * hitting one's own opposite resting order on the same contract, triggering
 * the exchange's self-trade prevention (both sides voided), so the copy must
 * give an actionable next step rather than just "failed".
 */
const CLOSE_NOT_FILLED_TEXT = t('perp-close-order-did-not-fill-all');

/**
 * Copy when the reverse leg didn't open: each one must say "what you hold
 * now" and "can you retry"
 */
function reverseSkipText(r: PerpReverseResult): string {
  switch (r.skipped) {
    case 'close_not_filled':
      return t('perp-reverse-not-executed-close-not-filled', {
        CLOSE_NOT_FILLED_TEXT,
      });
    case 'close_partially_filled':
      return t('perp-reverse-incomplete-only-v0-quantity-closed', {
        v0: r.close.filledQuantity ?? t('perp-part'),
        quantity: r.close.quantity,
      });
    case 'close_outcome_unknown':
      return t('perp-close-submitted-unknown-outcome-no-opposite');
    case 'open_failed':
      return r.openAckUnknown
        ? t('perp-position-closed-opposite-entry-submitted-unknown')
        : t('perp-position-closed-currently-flat-opposite-entry', {
            v0:
              (r.openError && PERP_ERROR_TEXT[r.openError]) ??
              r.openError ??
              t('perp-unknown-reason'),
          });
    default:
      return t('perp-reverse-incomplete-check-current-position-positions');
  }
}

export function usePlacePerpPlanOrder() {
  const invalidate = usePerpInvalidate();
  const _queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['perp_plan_order'],
    mutationFn: async (req: AccountScoped<WithIdem<PerpPlanOrderRequest>>) =>
      unwrap<WithNoteAck<PerpPlanOrderResult>>(
        await api.perps['plan-orders'].$post(...splitIdem(req)),
        req.exchange,
      ),
    // `invalidate` is usePerpInvalidate, which already invalidates all of
    // ['activity'] (orders / conditional orders / history all live under that
    // prefix), so conditional orders needn't be named again
    onSuccess: invalidate,
  });
}

export function useCancelPerpPlanOrder() {
  const queryClient = useQueryClient();
  // Conditional orders are consolidated under the ['activity'] prefix (see
  // lib/activity.ts): canceling a plan order changes both the perp panel's
  // open-orders subtab and the position management page's orders tab, and
  // only invalidating the whole prefix keeps the two from contradicting each
  // other
  const invalidate = () => invalidateActivity(queryClient);
  return useMutation({
    mutationKey: ['perp_plan_order_cancel'],
    mutationFn: async (req: AccountScoped<CancelPerpPlanOrderRequest>) =>
      unwrap<{ canceled: true; ocoSiblingsKept?: number }>(
        await api.perps['plan-orders'].cancel.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: (r) => {
      invalidate();
      /**
       * When canceling one leg of an OCO group, the sibling legs' fate must be
       * stated on the spot (audit H1). After "cancel TP to let profits run"
       * the SL is **still resting** — the server no longer cancels it along,
       * but users can't see that and will assume the protection is gone too,
       * then manually add one, which makes a second stop-loss set (both
       * trigger, each closing once).
       */
      toast.success(
        r.ocoSiblingsKept
          ? t('perp-trigger-order-canceled-ocosiblingskept-other-protective', {
              ocoSiblingsKept: r.ocoSiblingsKept,
            })
          : t('perp-trigger-order-canceled'),
      );
    },
    // Already triggered/canceled must refresh too: that row should vanish
    // anyway
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

/**
 * Cancel **a group** of reduce-only plan orders (one row of the panel's
 * "止盈止损" (TP/SL) column = the TP + SL placed by one position attach, two
 * independent exchange-side orders tied together by the ledger's OCO group
 * id).
 *
 * Serial one by one, one failure doesn't swallow the rest, the ack reports by
 * order count truthfully — the trade-offs match the platform-side
 * `cancelPlatformGroup` (activity-actions.ts) word for word. When the server
 * cancels the first one it ungroups in place (the sibling's oco_group_id is
 * cleared), so the second is canceled as a plain order; the single-order
 * `useCancelPerpPlanOrder` message "同组另 N 条仍挂着" (N others in the group
 * still resting) isn't shown here: the whole group is being canceled, and
 * reporting "still resting" midway describes a state about to stop being true.
 */
export function useCancelPerpPlanOrderGroup() {
  const queryClient = useQueryClient();
  const invalidate = () => invalidateActivity(queryClient);
  return useMutation({
    mutationKey: ['perp_plan_order_cancel_group'],
    mutationFn: async (reqs: AccountScoped<CancelPerpPlanOrderRequest>[]) => {
      let done = 0;
      const failures: string[] = [];
      for (const req of reqs) {
        try {
          await unwrap<{ canceled: true }>(
            await api.perps['plan-orders'].cancel.$post({ json: req }),
            req.exchange,
          );
          done++;
        } catch (e) {
          failures.push(e instanceof Error ? e.message : String(e));
        }
      }
      return { done, failures };
    },
    onSuccess: ({ done, failures }) => {
      // Partial failure must refresh too: the successful ones are gone, and
      // the panel must catch up
      invalidate();
      if (failures.length === 0) {
        toast.success(t('tpsl-done-protective-leg-canceled', { done }));
        return;
      }
      toast.error(
        t('tpsl-done-canceled-failed-could-not-canceled', {
          done,
          failed: failures.length,
        }),
      );
    },
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

/**
 * Display names of plan-order trigger price sources: the order panel's
 * dropdown and ack, and the chart's Buy / Sell Stop (#1154) — one table, so
 * the places don't name them differently
 */
export function perpPlanTriggerSourceLabel(src: PerpPlanTriggerSource): string {
  switch (src) {
    case 'mark':
      return t('order-mark-price');
    case 'last':
      return t('perp-last-price');
    case 'index':
      return t('perp-index-price');
  }
}

/**
 * Reject copy for placing a plan order whose direction the caller stated
 * (#1154: the chart's Buy / Sell Stop). `trigger_price_crossed` there means
 * the price passed the trigger between the click and the request; the
 * generic table's copy is about TP/SL derived from lots and would answer the
 * wrong question.
 */
export function planPlaceErrorText(e: unknown): string {
  if (e instanceof PerpRequestError && e.code === 'trigger_price_crossed') {
    return t('perp-chart-stop-price-crossed');
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * Reject copy for amending plan orders. The code `trigger_price_crossed`
 * means one thing on each of two paths: position attach (the line computed
 * from lot cost prices has been crossed) and plan-order amend (the new
 * trigger price lands on the other side of the current price, and the
 * exchange would back-derive the opposite trigger direction; see the OT-L6
 * gate in perp-plan.ts). The generic table has the former, which answers the
 * wrong question in the amend dialog (#404), so it's overridden here for the
 * amend context.
 */
function planAmendErrorText(e: unknown): string {
  if (e instanceof PerpRequestError && e.code === 'trigger_price_crossed') {
    return t('perp-new-trigger-price-other-side-market');
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * The amend went out but its result is unknown (the server's `ackUnknown`:
 * the exchange call timed out / dropped). Not a failure: on 2026-11-13 a
 * Bitget plan order amend timed out and the dialog said "1 条没改上" while
 * the exchange had already moved the trigger to 96000. Accepted ≠ done —
 * these get their own copy ("refreshed, check it") and a warning tone, and
 * never count as "not updated": the user would retry blindly or think the
 * protection is missing.
 */
export function isAmendOutcomeUnknown(e: unknown): boolean {
  return e instanceof PerpRequestError && e.ackUnknown;
}

/**
 * The line an amend dialog keeps open with after a group amend; undefined =
 * everything went through, close. Unknown outcomes are never folded into
 * "没改上" (see isAmendOutcomeUnknown), and when there are any the failed
 * line drops "the rest were saved" — some of the rest aren't known yet.
 */
export function amendGroupOutcomeLine(
  failed: number,
  unknown: number,
): string | undefined {
  if (failed > 0 && unknown > 0) {
    return t('tpsl-legs-not-updated-and-unknown', { failed, unknown });
  }
  if (unknown > 0) return t('tpsl-legs-outcome-unknown-refreshed', { unknown });
  if (failed > 0)
    return t('tpsl-failed-leg-not-updated-see-message', { failed });
  return undefined;
}

/**
 * Toast for a failed amend: outcome unknown → warning with the "refreshed,
 * check it" copy (every amend hook invalidates the lists on error, so
 * "refreshed" is true); anything else → error with `text`.
 */
function toastAmendError(e: unknown, text: string): void {
  if (isAmendOutcomeUnknown(e)) {
    toast.warning(t('perp-amend-outcome-unknown-refreshed'));
  } else {
    toast.error(text);
  }
}

/**
 * Amend **a group** of reduce-only plan orders (as above: one row = the two
 * orders placed by one attach).
 *
 * One native amend per order, **only for the ones that changed**, serial one
 * by one — amends are per order, and one rejected (usually a trigger price
 * moved to the other side of the current price) shouldn't roll back the one
 * already amended successfully, so the ack reports by order count; the
 * specific reason for each failure is toasted individually, and the dialog
 * decides itself whether to stay open or close.
 */
export function useAmendPerpPlanOrderGroup() {
  const queryClient = useQueryClient();
  const invalidate = () => invalidateActivity(queryClient);
  return useMutation({
    mutationKey: ['perp_plan_order_amend_group'],
    mutationFn: async (reqs: AccountScoped<AmendPerpPlanOrderRequest>[]) => {
      let done = 0;
      const failed: string[] = [];
      /**
       * Outcome unknown (timed out at the exchange): kept apart from `failed`
       * — the exchange may already have applied it (see
       * isAmendOutcomeUnknown). One summary toast below instead of one per
       * order.
       */
      const unknown: string[] = [];
      for (const req of reqs) {
        try {
          await unwrap<{ amended: true }>(
            await api.perps['plan-orders'].amend.$post({ json: req }),
            req.exchange,
          );
          done++;
        } catch (e) {
          if (isAmendOutcomeUnknown(e)) {
            unknown.push(req.planOrderId);
          } else {
            failed.push(req.planOrderId);
            toast.error(planAmendErrorText(e));
          }
        }
      }
      return { done, failed, unknown };
    },
    onSuccess: ({ done, failed, unknown }) => {
      // Refresh if even one was amended (the order_gone one should vanish from
      // the table too); an unknown outcome needs the refresh most of all
      invalidate();
      if (unknown.length > 0) {
        toast.warning(
          t('tpsl-legs-outcome-unknown-refreshed', { unknown: unknown.length }),
        );
      }
      if (failed.length === 0 && unknown.length === 0) {
        toast.success(
          done > 1
            ? t('tpsl-done-protective-leg-amended', { done })
            : t('perp-trigger-order-amended'),
        );
      }
    },
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

// ---------- TP/SL ----------

/**
 * Why this strategy is unusable (same basis as the server's judgment).
 *
 * The order panel, plan orders and the position attach dialog **must share
 * this one**: with each writing its own, one side greys it out while another
 * lets it through, users think they misread — and the side that lets it
 * through ends up getting a server reject back.
 *
 * Only one kind of reason remains here: **the verdict refuses the rule
 * list** (a shape the execution path can't accept). It used to also branch by
 * entry point: plan-order attachments supported only single-tier, greying
 * out staged/trailing/breakeven across the board. All three are **supported
 * now** — shapes that can't be placed natively are carried by Hoko platform
 * legs (plan: the internal plan "Perp Plan Order Platform Tpsl Plan"); the
 * carrier decision is in `perpPlanTemplateCarrier`.
 */
export function perpTemplateUnusableReason(
  tpl: TpslTemplate,
): string | undefined {
  /**
   * The same verdict as the server's resolvePerpTemplate (`perpRulesShape`):
   * lists it refuses are listed in the dropdown but greyed out with the
   * specific reason — hiding them would send users searching the panel for
   * the strategy they just saved.
   */
  // Shape only (#924): the leverage the ROE basis needs only exists at order
  // time, so it doesn't count as "unusable"
  const shape = perpTemplateShape(tpl);
  if (!shape.ok) return PERP_RULES_LOWER_REASON_TEXT[shape.reason];
  return undefined;
}

/**
 * Which carrier the protection lands on when this strategy is attached to a
 * **plan order** (the carrier rules of plan §4).
 *
 * The judgment itself is `perpTpslCarrier` in `@hoko/schemas` — **the
 * single copy for frontend and backend** (#1477). This only does two peripheral
 * things: shaping the template's rule list (`perpTemplateShape`), and
 * translating "can this exchange's plan orders carry native attachments" into a boolean
 * (`canAmendPlanAttachedTpsl`, also the copy in schemas; the server reads
 * the adapter's `caps.conditional.attachedTpSl`, and both give the same
 * answer on the plan-order dimension).
 *
 * Returns `undefined` when the verdict refuses it: such strategies are already
 * greyed out in the dropdown (`perpTemplateUnusableReason`), and should
 * neither show a carrier note nor be treated as native.
 */
export function perpPlanTemplateCarrier(
  tpl: TpslTemplate,
  exchange: ExchangeId | undefined,
): 'native' | 'platform' | undefined {
  const shape = perpTemplateShape(tpl);
  if (!shape.ok) return undefined;
  // Don't judge while the exchange isn't resolved yet: inferring platform as
  // "no native" would make OKX users see a flash of "由 Hoko 承接" (carried by
  // Hoko) before accounts finish loading, which is false for OKX single-tier
  if (exchange === undefined) return undefined;
  return perpTpslCarrier({
    nativeAvailable: canAmendPlanAttachedTpsl(exchange),
    breakeven: shape.breakeven,
    shape,
  });
}

/**
 * The carrier of the "亏损额" (loss) unit's one-off stop + TP on a **plan
 * order** (#1976). Both legs are fixed and whole-order — never a shape that
 * needs the platform by itself — so it comes down to whether this exchange's
 * plan orders can attach TP/SL at all: OKX can (native), Bitget can't (the
 * platform places them once the plan fills). The order form and the chart's
 * stop orders both ask here; the form used to ask `perpPlanTemplateCarrier`
 * about the dropdown's strategy, which is "none" under the loss unit, and
 * said nothing. Undefined while the exchange isn't resolved.
 */
export function perpPlanLossLegsCarrier(
  exchange: ExchangeId | undefined,
): 'native' | 'platform' | undefined {
  if (exchange === undefined) return undefined;
  return perpTpslCarrier({
    nativeAvailable: canAmendPlanAttachedTpsl(exchange),
    breakeven: false,
  });
}

/**
 * The inline note shown in the form (no dialog) when a plan order selects a
 * platform-carried strategy.
 *
 * Three sentences for the three questions users really ask: when it's
 * placed, how much delay, and who's watching. Especially the last one —
 * platform legs don't rest on the exchange side, and they won't trigger while
 * Hoko is unavailable; this must be said up front rather than explained by
 * support after it actually failed to trigger.
 */
export const PERP_PLAN_PLATFORM_TPSL_HINT = t(
  'perp-tp-sl-carried-hoko-placed-once',
);

/**
 * Verdict reason → copy. Reason codes come from @hoko/schemas'
 * perpRulesShape, same as the server: strategies greyed out here are
 * guaranteed 422 on the server, and ones let through here are guaranteed
 * computable there.
 */
export const PERP_RULES_LOWER_REASON_TEXT: Record<
  PerpRulesLowerReason,
  string
> = {
  // ROE / PnL amount can both be converted at order time now (#924 / #927);
  // only unrecognized bases still hit this sentence
  basis_unsupported: t('tpsl-basis-cannot-used-orders-yet'),
  // Perp spread callback is orderable since #928; only options still use this
  // sentence
  spread_callback_unsupported: t(
    'tpsl-spread-retracement-cannot-used-orders-yet',
  ),
  multiple_trailing: t('tpsl-several-trailing-rules-one-side-cannot'),
  // Both side totals < 100 and > 100 are allowed (< 100: the TP side's
  // remainder has no TP, the SL side's remainder no stop line, see
  // slUncoveredNotice in lib/tpsl-templates; > 100: first come first served,
  // #695); the only remaining hit is a lone trailing rule not closing fully
  // (a trailing single leg has no ratio field)
  // A lone perp trailing rule not closing fully is allowed too (#929), so only
  // options still use this sentence (expanded via
  // OPTION_RULES_LOWER_REASON_TEXT)
  partial_ratio: t('tpsl-lone-trailing-rule-must-close-100'),
  // TP tiers can be limit (#696); only the SL side still hits this
  staged_limit_unsupported: t('tpsl-staged-stop-loss-rules-must-execute'),
  too_many_stages: t('tpsl-staged-exits-allow-most-6-fixed'),
  duplicate_trigger: t('tpsl-staged-rules-must-have-distinct-trigger'),
  // Only appears when shaping with real parameters and leverage / size isn't
  // at hand: shape judgment uses placeholder parameters, see
  // perpTemplateShape; unreachable normally
  sizing_required: t('tpsl-roi-pnl-needs-order-sizing'),
};

/**
 * Amend an open plan order (trigger price / post-trigger order price / size).
 *
 * Not the same as "cancel and re-place", and the UI must not present it as
 * the same thing: more than half of these orders are a position's stop-loss,
 * the position is naked between canceling and re-placing, while if an amend
 * fails the original order is still there.
 */
export function useAmendPerpPlanOrder() {
  const queryClient = useQueryClient();
  // Conditional orders are consolidated under the ['activity'] prefix:
  // amending a plan order changes both the perp panel's conditional-orders
  // tab and the position management page's orders tab, and only invalidating
  // the whole prefix keeps the two from contradicting each other
  const invalidate = () => invalidateActivity(queryClient);
  return useMutation({
    mutationKey: ['perp_plan_order_amend'],
    mutationFn: async (req: AccountScoped<AmendPerpPlanOrderRequest>) =>
      unwrap<{ amended: true; triggerPrice?: string }>(
        await api.perps['plan-orders'].amend.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: (r, req) => {
      // Write the new value into both caches before invalidating: for the few
      // hundred ms before the refetch lands, the list rows and the amend form
      // prefill still show the old value, and the form's draft froze the
      // moment it mounted (reasons in the header comment of
      // lib/tpsl-cache-patch.ts)
      // The trigger price takes the server's returned **actually sent value**:
      // the frontend no longer aligns (#404); req holds the raw value the user
      // typed, and writing it into the cache would print an off-grid price
      // until the refetch lands
      const triggerPrice = r.triggerPrice ?? req.triggerPrice;
      void patchPlanOrderCache(queryClient, {
        planOrderId: req.planOrderId,
        ...(triggerPrice !== undefined ? { triggerPrice } : {}),
        ...(req.triggerSource !== undefined
          ? { triggerSource: req.triggerSource }
          : {}),
        ...(req.execution !== undefined ? { execution: req.execution } : {}),
        // Switched to market = the order price cell is gone (the schema
        // guarantees no price then)
        ...(req.execution === 'market'
          ? { price: null }
          : req.price !== undefined
            ? { price: req.price }
            : {}),
        ...(req.quantity !== undefined ? { quantity: req.quantity } : {}),
      });
      invalidate();
      toast.success(t('perp-trigger-order-amended'));
    },
    // order_gone must refresh too: that row should vanish anyway
    onError: (e: Error) => {
      invalidate();
      toastAmendError(e, planAmendErrorText(e));
    },
  });
}

/**
 * Amend the trigger prices of the TP/SL **attached** to an open plan order.
 *
 * The other half of the same order as the one above: that one amends the
 * order's own trigger price / order price / size, this one the two
 * protection legs placed only after it triggers and fills. Only existing legs
 * can be amended — adding or removing needs cancel-and-re-place (the server
 * uses the same criterion; see amendPerpPlanOrderTpsl in
 * api/lib/perp-plan.ts).
 */
export function useAmendPerpPlanOrderTpsl() {
  const queryClient = useQueryClient();
  const invalidate = () => invalidateActivity(queryClient);
  return useMutation({
    mutationKey: ['perp_plan_order_tpsl_amend'],
    mutationFn: async (req: AccountScoped<AmendPerpPlanOrderTpslRequest>) =>
      unwrap<{ amended: true }>(
        await api.perps['plan-orders'].tpsl.amend.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: () => {
      invalidate();
      toast.success(t('perp-tp-sl-amended'));
    },
    onError: (e: Error) => {
      invalidate();
      toastAmendError(e, e.message);
    },
  });
}

/**
 * The fields of a position-level protection order amend input that belong to
 * **one leg** → cache patch.
 *
 * When none of this leg's fields changed, return an **empty object** rather
 * than an empty shell: `patchExchangeTpslCache` decides whether to touch a leg
 * by "is this leg in legs", and an empty shell would claim the leg was
 * amended.
 */
function legCachePatch(
  leg: 'takeProfit' | 'stopLoss',
  v: {
    triggerPrice?: string;
    source?: 'last' | 'mark' | 'index';
    execution?: 'market' | 'limit';
    orderPrice?: string;
  },
): Partial<Record<'takeProfit' | 'stopLoss', TpslLegCachePatch>> {
  const patch: TpslLegCachePatch = {
    ...(v.triggerPrice !== undefined ? { triggerPrice: v.triggerPrice } : {}),
    ...(v.source !== undefined ? { source: v.source } : {}),
    ...(v.execution !== undefined ? { execution: v.execution } : {}),
    // Switched to market = the order price cell is gone (the schema
    // guarantees no orderPrice then)
    ...(v.execution === 'market'
      ? { orderPrice: null }
      : v.orderPrice !== undefined
        ? { orderPrice: v.orderPrice }
        : {}),
  };
  return Object.keys(patch).length > 0 ? { [leg]: patch } : {};
}

/**
 * Amend the position-level protection order currently resting on the
 * exchange (declared with the main order, or placed by the user in the
 * exchange App). Not the same kind of order as the one above — that's a plan
 * order, this is a protection leg.
 */
export function useAmendPerpPositionTpsl() {
  const queryClient = useQueryClient();
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_position_tpsl_amend'],
    mutationFn: async (req: AccountScoped<AmendPerpPositionTpslRequest>) =>
      unwrap<{ amended: true }>(
        await api.perps.positions.tpsl.amend.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: (_r, req) => {
      // Same reason as useAmendPerpPlanOrder: the cache holds the old value
      // until the refetch lands
      void patchExchangeTpslCache(queryClient, {
        orderId: req.orderId,
        legs: {
          ...legCachePatch('takeProfit', {
            triggerPrice: req.takeProfitTriggerPrice,
            source: req.takeProfitTriggerSource,
            execution: req.takeProfitExecution,
            orderPrice: req.takeProfitOrderPrice,
          }),
          ...legCachePatch('stopLoss', {
            triggerPrice: req.stopLossTriggerPrice,
            source: req.stopLossTriggerSource,
            execution: req.stopLossExecution,
            orderPrice: req.stopLossOrderPrice,
          }),
        },
      });
      invalidate();
      toast.success(t('perp-tp-sl-amended'));
    },
    onError: (e: Error) => {
      invalidate();
      toastAmendError(e, e.message);
    },
  });
}

/**
 * Cancel the position-level protection order currently resting on the
 * exchange.
 *
 * The ack carries `canceledLegs`: one oco order holds both TP and SL, the user
 * clicked one row, but the cancel removes the whole order. The toast must
 * name the legs that went with it — otherwise the user thinks they only
 * removed the TP, while the position is now completely naked.
 */
export function useCancelPerpPositionTpsl() {
  const invalidate = usePerpInvalidate();
  return useMutation({
    mutationKey: ['perp_position_tpsl_cancel'],
    mutationFn: async (req: AccountScoped<CancelPerpPositionTpslRequest>) =>
      unwrap<{ canceled: true; canceledLegs: ('takeProfit' | 'stopLoss')[] }>(
        await api.perps.positions.tpsl.cancel.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: (res) => {
      invalidate();
      const labels = res.canceledLegs.map((l) =>
        l === 'takeProfit' ? t('perp-take-profit') : t('perp-stop-loss'),
      );
      toast.success(
        labels.length > 1
          ? t('perp-canceled-v0-they-shared-one-order', {
              v0: labels.join(' + '),
            })
          : t('perp-v0-canceled', {
              v0: labels[0] ?? t('perp-protection-order'),
            }),
      );
    },
    onError: (e: Error) => {
      invalidate();
      toast.error(e.message);
    },
  });
}

/**
 * Submit of the protection set editor (`PUT /perps/positions/protection`,
 * #958).
 *
 * The ack is per item: on full success the dialog closes, otherwise it stays
 * in place and annotates each row — this only refreshes data and gives a
 * one-line summary. 409 `protection_stale` (a named leg changed elsewhere / is
 * gone) gets no toast: the dialog says "已刷新，请重新确认" (refreshed, please
 * confirm again) in place and reseeds, and a toast saying it again would be
 * two sentences clashing.
 */
export function useSetPerpProtection(
  opts: {
    /**
     * Text of the full-success toast instead of the default (#1429: the chart
     * × adds what's left uncovered). Read when the request answers, so a
     * caller can fill it at submit time; read in the mutation-level
     * `onSuccess`, which survives StrictMode's remount (#1049)
     */
    successText?: () => string | undefined;
  } = {},
) {
  const invalidate = usePerpInvalidate();
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['perp_position_protection'],
    mutationFn: async (req: AccountScoped<PerpProtectionSetRequestInput>) =>
      unwrap<PerpProtectionSetReceipt>(
        await api.perps.positions.protection.$put({ json: req }),
        req.exchange,
      ),
    onSuccess: (r) => {
      invalidate();
      // Platform legs live on conditional_orders rows, so the conditional
      // order list must refresh too
      invalidateActivity(queryClient);
      if (r.ok)
        toast.success(opts.successText?.() ?? t('perp-protection-updated'));
      else {
        /**
         * Every miss an amend that timed out at the exchange (`ackUnknown`):
         * the same "may already be applied, check it" copy the per-carrier
         * amends give (isAmendOutcomeUnknown), not "partly updated" — the
         * order tab's row amend comes here since #1489, and one timed-out
         * leg reading as a failure is the retry-blind case that copy exists
         * for. Unknown placements keep the generic line: "amend" would be
         * the wrong word, and the editor lists them per item
         */
        const missed = r.items.filter((i) => !i.ok);
        const unknownAmends = missed.every(
          (i) => i.action === 'amended' && i.ackUnknown === true,
        );
        toast.warning(
          unknownAmends
            ? t('tpsl-legs-outcome-unknown-refreshed', {
                unknown: missed.length,
              })
            : t('perp-protection-partly-updated'),
        );
      }
    },
    onError: (e: Error) => {
      invalidate();
      invalidateActivity(queryClient);
      if (e instanceof PerpRequestError && e.code === 'protection_stale')
        return;
      toast.error(
        e instanceof PerpRequestError && e.code === 'trigger_price_crossed'
          ? protectionRejectText(e.code)
          : e.message,
      );
    },
  });
}

/**
 * `PUT /perps/orders/protection` (#1666): the whole TP/SL set of a resting
 * limit order or an untriggered plan order in one submission — the chart's
 * split / merge / re-price / remove of in-flight legs (#1667,
 * lib/vela/inflight-tpsl.ts builds the body).
 *
 * The open-order and plan-order lists are refreshed whatever the answer:
 * both carry the legs (the rows show their live platform legs), and a
 * request is only ever built from what they say now — so after a 409
 * `protection_stale` the next try is built on the fresh rows, never retried
 * blind.
 *
 * **Idempotency key (#1674)**: the caller gives each confirmation a new key
 * (`newInflightIdempotencyKey`) and the request carries it. One call sends
 * **once** — trading mutations never re-send by themselves (repo rule, no
 * exception here). When the answer doesn't settle the outcome
 * (`inflightOutcomeUnknown`: no response, a gateway page, a 5xx but 501, or
 * `amend_in_progress` right after such an answer for the same key — likely
 * our own first run still holding the order's lock) the caller's
 * `onOutcomeUnknown(req)` gets the request as sent, key included, to offer a
 * "retry" the user has to press; that retry sends the **same body with the
 * same key**, and if the first one did go through the server answers with
 * its stored receipt, which ends as the success it was. Without a handler a
 * plain "outcome unknown, check it" toast.
 *
 * Toasts here: success, a partial receipt (`migrate_unknown` = "result
 * unknown, check it"; `migrate_failed` = the original stays), the stale 409
 * in the order's own words (the position copy says "仓位"), the key's 409
 * (`idempotency_conflict`) in this endpoint's words, and any other
 * rejection's text. `source_partially_filled` / `source_triggered` are left
 * to the caller, which can offer the position's TP/SL with them.
 */
export function useSetPerpInflightProtection(
  opts: {
    /** The outcome of `req` is open: offer the same-key retry */
    onOutcomeUnknown?: (req: InflightProtectionSubmit) => void;
  } = {},
) {
  const invalidate = usePerpInvalidate();
  const queryClient = useQueryClient();
  const refresh = () => {
    invalidate();
    invalidateActivity(queryClient);
  };
  // Read at answer time: the handler may close over newer host state
  const onUnknown = useRef(opts.onOutcomeUnknown);
  onUnknown.current = opts.onOutcomeUnknown;
  return useMutation({
    mutationKey: ['perp_inflight_protection'],
    mutationFn: async (req: InflightProtectionSubmit) =>
      unwrap<PerpInflightProtectionSetReceipt>(
        await api.perps.orders.protection.$put({ json: req }),
        req.exchange,
      ),
    onSuccess: (r, req) => {
      unknownKeys.delete(req.idempotencyKey);
      refresh();
      if (r.ok) {
        toast.success(t('perp-inflight-updated'));
        return;
      }
      const missed = r.items.filter((i) => !i.ok);
      if (missed.some((i) => i.error === 'migrate_unknown')) {
        toast.warning(t('perp-inflight-migrate-unknown'));
      } else if (missed.some((i) => i.error === 'migrate_failed')) {
        toast.error(t('perp-migrate-failed-original-kept'));
      } else {
        toast.warning(t('perp-inflight-partly-updated'));
      }
    },
    onError: (e: Error, req) => {
      refresh();
      if (inflightOutcomeUnknown(e, unknownKeys.has(req.idempotencyKey))) {
        unknownKeys.add(req.idempotencyKey);
        const handler = onUnknown.current;
        if (handler) handler(req);
        else toast.warning(t('perp-inflight-outcome-unknown'));
        return;
      }
      unknownKeys.delete(req.idempotencyKey);
      const code = e instanceof PerpRequestError ? e.code : undefined;
      if (code === 'protection_stale') {
        toast.warning(t('perp-inflight-stale'));
        return;
      }
      if (code === 'idempotency_conflict') {
        toast.warning(t('perp-inflight-idempotency-conflict'));
        return;
      }
      if (code === 'source_partially_filled' || code === 'source_triggered')
        return;
      toast.error(e.message);
    },
  });
}

/** One in-flight protection submission: the request with its key */
export type InflightProtectionSubmit =
  AccountScoped<PerpInflightProtectionSetRequestInput> & {
    idempotencyKey: string;
  };

/**
 * Keys whose last answer left the outcome open: a retry of one that meets
 * `amend_in_progress` is most likely our own first run still holding the
 * order's lock, so it stays "unknown" rather than reading as someone else's
 * edit. Module-level (keys are random per confirmation); dropped once settled
 */
const unknownKeys = new Set<string>();

/** A fresh in-flight protection key (schema: `[A-Za-z0-9_-]{1,64}`) */
export function newInflightIdempotencyKey(): string {
  return `ip-${crypto.randomUUID().replace(/-/g, '')}`;
}

/**
 * Did this failure leave the outcome open (the submission may have gone
 * through)? The network error (no response), a gateway page without a code,
 * a 5xx — except 501, which is "this exchange can't", decided before
 * anything ran — and, when this key's previous answer was already open,
 * `amend_in_progress`. Other structured 4xx answers are settled
 */
export function inflightOutcomeUnknown(
  e: unknown,
  previousUnknown = false,
): boolean {
  if (!(e instanceof PerpRequestError)) return true;
  if (previousUnknown && e.code === 'amend_in_progress') return true;
  return e.status >= 500 && e.status !== 501;
}

/**
 * Switch the exchange account mode to the lowest tier that can trade perps.
 *
 * This is **a settings change to the user's exchange account**, not a
 * parameter of our order — call sites must confirm first. The entry is only
 * offered when the server reports switchable: the exchange has its own
 * thresholds (positions / open orders, contract risk assessment not done,
 * sub-account governed by the master account), and hitting them means the
 * user has to handle it in the App themselves.
 */
export function useSwitchPerpAccountMode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['perp_account_mode'],
    mutationFn: async (req: AccountScoped<SwitchPerpAccountModeRequest>) =>
      unwrap<{ ok: true }>(
        await api.perps.account.mode.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['perp-account'] });
      toast.success(t('perp-account-mode-switched-can-trade-now'));
    },
    onError: (e: Error) => toast.error(e.message),
  });
}

/**
 * The selected trade account's taker fee rate on the contract (#2225): the
 * real tier for the chart's fee estimates (#1044 TP/SL lines, #1826 draft
 * SL) and the fee-inclusive risk sizing (#2226). undefined while loading or
 * when the server couldn't read it — callers pass it to `takerFeeRateOf`,
 * which then falls back to the default tier and flags it; **never 0 in its
 * place**.
 *
 * Fee tiers move daily at most: an hour stale, no polling, no retry (the
 * server already caches an hour per account × contract and doesn't cache a
 * failure, so the next mount asks again). Every chart component calls this
 * on its own; the shared key makes it one request.
 */
export function usePerpTakerFeeRate(
  exchange: ExchangeId | undefined,
  symbol: string,
): number | undefined {
  const accountId = useTradeAccountId(exchange);
  const q = useQuery({
    queryKey: ['perp-fee-rate', exchange, accountId, symbol],
    queryFn: async ({ signal }) => {
      const res = await api.perps['fee-rate'].$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            ...(accountId ? { accountId } : {}),
            symbol,
          },
        },
        queryInit(signal),
      );
      if (!res.ok) return {};
      return res.json();
    },
    enabled: exchange !== undefined && symbol !== '',
    staleTime: 60 * 60_000,
    retry: false,
  });
  return q.data?.takerFeeRate;
}

/**
 * The contract's current leverage multiple on the exchange side (the order
 * panel's default).
 *
 * Fetched only on mount / contract change / margin mode switch, **no
 * polling**: it's a default value, there's no reason to hit private REST every
 * 10 seconds for it; and once the user changes it in the panel it stops
 * following, so polled new values would just be thrown away.
 *
 * Unreadable (error set or leverage absent) isn't an error path: the panel
 * uses its own default multiple as usual. So queryFn doesn't throw; the
 * caller inspects the fields.
 */
export function usePerpLeverageInfo(
  exchange: ExchangeId | undefined,
  symbol: string,
  marginMode: PerpMarginMode,
  /**
   * A specific account (dialogs on position rows use the row's account);
   * absent = the exchange's currently selected order account
   */
  accountOverride?: string,
  /**
   * For a caller with no default to fall back on (a 「行情」 window,
   * lib/markets/window-form.ts): how long until it is asked again while
   * unread. Must return false once read — see "no polling" above
   */
  retryUnread?: (query: {
    state: {
      data: { long?: number; short?: number } | undefined;
      dataUpdateCount: number;
      errorUpdateCount: number;
    };
  }) => number | false,
) {
  const selected = useTradeAccountId(exchange);
  const accountId = accountOverride ?? selected;
  return useQuery({
    ...(retryUnread ? { refetchInterval: retryUnread } : {}),
    queryKey: ['perp-leverage', exchange, accountId, symbol, marginMode],
    queryFn: async ({ signal }) => {
      const res = await api.perps.leverage.$get(
        {
          query: {
            exchange: exchange as ExchangeId,
            ...(accountId ? { accountId } : {}),
            symbol,
            marginMode,
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error(t('perp-failed-load-leverage-settings'));
      return res.json();
    },
    enabled: exchange !== undefined && symbol !== '',
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * This account can't place exchange-side reduce-only plan orders (#718, OKX
 * net mode): the server lands new protection legs on the platform carrier
 * instead of the native one. The protection-set editor uses it to preview the
 * carrier its new legs will land on — otherwise the preview says
 * "交易所侧计划委托" (exchange-side plan order) while the receipt says
 * "由 Hoko 监控" (monitored by Hoko), and users think it was placed wrong.
 * Only `planReduceOnlySupported === false` counts (unreadable previews the
 * original carrier).
 */
export function useNativePlanUnavailable(
  exchange: ExchangeId,
  symbol: string,
  marginMode: PerpMarginMode | undefined,
  /**
   * The position's account (#830); absent = the exchange's currently selected
   * order account
   */
  accountId?: string,
): boolean {
  const q = usePerpLeverageInfo(
    exchange,
    symbol,
    marginMode ?? 'cross',
    accountId,
  );
  return q.data?.planReduceOnlySupported === false;
}

/**
 * Exchange-basis max openable size (GET /perps/max-open, #460). Not queried
 * when `req` is undefined (no account, price not read yet, reduce-only — then
 * the 100% base is position size, not margin).
 *
 * The server is fail-soft throughout and returns an empty object; read
 * failures here are also just "none": the panel falls back to the local
 * estimate, without showing any error for this nice-to-have reading.
 *
 * Polling is on the same order as the account summary (balance only changes
 * through fills / resting orders, and those mutations invalidate it; see
 * MARKET_KEYS in activity-sync); when price/multiple changes the queryKey
 * changes, not relying on polling to follow.
 *
 * `livePrice` is the limit in the price box **right now** ('' = no limit),
 * `req.price` the debounced one. During the 400ms when they differ, data was
 * still asked at the old price and must be converted all the same (#466, see
 * maxOpenAtPrice); not passing it computes only by `req.price`, ignoring the
 * debounce window.
 */
export function usePerpMaxOpen(
  req: PerpMaxOpenRequest | undefined,
  livePrice?: string,
) {
  return useQuery({
    queryKey: ['perp-max-open', req],
    queryFn: async ({ signal }): Promise<PerpMaxOpenInfo> => {
      const q = req as PerpMaxOpenRequest;
      const res = await api.perps['max-open'].$get(
        {
          query: {
            ...q,
            longLeverage: String(q.longLeverage),
            shortLeverage: String(q.shortLeverage),
          },
        },
        queryInit(signal),
      );
      if (!res.ok) return {};
      return res.json();
    },
    enabled: req !== undefined,
    staleTime: 5_000,
    refetchInterval: 30_000,
    // Reuse the previous set's numbers only while the limit price is moving
    // (so the 100% button doesn't fall back to the local estimate and jump
    // back before new numbers arrive). If any other condition changes, don't
    // reuse: reusing after switching contracts fills DOGE's size box with
    // BTC's openable size; reusing after lowering the multiple from 20x to 3x
    // places a 3x order with the 20x size.
    // Reusing can't be as is either: the old price's size used for a higher
    // price order also overshoots (#466), so convert by price first
    placeholderData: (prev, prevQuery) => {
      const p = prevQuery?.queryKey[1] as PerpMaxOpenRequest | undefined;
      if (prev === undefined || p === undefined || req === undefined) {
        return undefined;
      }
      const { price: _a, ...prevRest } = p;
      const { price: _b, ...rest } = req;
      return JSON.stringify(prevRest) === JSON.stringify(rest)
        ? maxOpenAtPrice(prev, p.price, req.price)
        : undefined;
    },
    // select also applies to the placeholder: that one is already converted
    // to req.price, and this converts from req.price to the price box's
    // current price (the debounce window). Both steps only move in the
    // conservative direction, so stacked they're still conservative
    select: (data) =>
      livePrice === undefined || req === undefined
        ? data
        : maxOpenAtPrice(data, req.price, livePrice),
    retry: false,
  });
}

/**
 * Set leverage / margin mode alone (used when the multiple was changed in the
 * panel but no order placed yet). Failure only notifies, doesn't block: the
 * order itself sets the multiple again, and a failure there is the hard
 * failure.
 */
/**
 * Add / reduce margin on an isolated position (POST /perps/margin).
 *
 * After success refresh both positions and account: the position's margin
 * and liquidation price changed, and the account's available balance moved
 * the opposite way. Same as setting leverage: trading mutations **get no
 * timeout** (once accepted they can't be abandoned midway; see AGENTS.md).
 */
export function useAdjustPerpMargin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['perp_margin'],
    mutationFn: async (req: AccountScoped<AdjustPerpMarginRequest>) =>
      unwrap<{ ok: true }>(
        await api.perps.margin.$post({ json: req }),
        req.exchange,
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['perp-positions'] });
      void queryClient.invalidateQueries({ queryKey: ['perp-account'] });
    },
    // The exchange rejected with "position doesn't exist": this row is
    // stale; refresh once so the panel removes it itself
    onError: (e) => {
      if (e instanceof PerpRequestError && e.code === 'POSITION_NOT_FOUND') {
        void queryClient.invalidateQueries({ queryKey: ['perp-positions'] });
      }
    },
  });
}

export function useSetPerpLeverage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['perp_leverage'],
    mutationFn: async (req: AccountScoped<SetPerpLeverageRequest>) =>
      unwrap<{ ok: true }>(
        await api.perps.leverage.$post({ json: req }),
        req.exchange,
      ),
    /**
     * Re-read on **both** success and failure (#572): writing leverage is an
     * exchange-side action, and failure doesn't mean "unchanged". Per-side
     * setting is two independent writes; long succeeding and short failing
     * returns `leverage_partially_applied`; a single-write POST timing out may
     * also have taken effect. This used to re-read only in onSuccess, so on
     * failure the dialog stayed on the draft and the panel on the old
     * multiple, and the next order computed margin and liquidation price with
     * the wrong multiple. The exchange's current state is the fact; all three
     * queries are invalidated together to bring the panel back to it.
     */
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['perp-positions'] });
      void queryClient.invalidateQueries({ queryKey: ['perp-account'] });
      void queryClient.invalidateQueries({ queryKey: ['perp-leverage'] });
    },
  });
}
