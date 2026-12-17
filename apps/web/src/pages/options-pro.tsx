import type {
  OptionChain,
  OptionQuote,
  OptionSettle,
  OptionUnderlying,
  TpslRulesUpsert,
  TpslTemplate,
} from '@hoko/schemas';
import { isPremiumAxisSource } from '@hoko/schemas';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  DateTimePicker,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Info } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ActionHint, Hint } from '@/components/hint';
import { ModalSheet } from '@/components/modal-sheet';
import {
  OptionActivityPanel,
  scrollToOptionActivity,
  useOptionOpenOrders,
} from '@/components/option-activity-panel';
import {
  effectiveOptionPriceType,
  OptionCandlePriceSelect,
  OptionChartPanel,
  OptionChartTab,
} from '@/components/option-chart-panel';
import { OptionChartSheet } from '@/components/option-chart-sheet';
import {
  markLeverage,
  OptionMarketSummary,
} from '@/components/option-market-summary';
import {
  OptionStatScroller,
  OptionStatStrip,
} from '@/components/option-stat-strip';
import { breadcrumbState } from '@/components/page-breadcrumb';
import {
  ConfirmCostCaveat,
  ConfirmExecutionNote,
  ConfirmPriceValue,
  type ConfirmPricingForm,
} from '@/components/pro-order/confirm-pricing';
import { FieldLabel } from '@/components/pro-order/field-label';
import { OrderTypeTabs } from '@/components/pro-order/order-type-tabs';
import {
  PlanTriggerFields,
  planPriceLabel,
} from '@/components/pro-order/plan-trigger-fields';
import { PriceFields } from '@/components/pro-order/price-fields';
import { TifSelect } from '@/components/pro-order/tif-select';
import {
  PRICE_INPUT_RE,
  priceTakenAtTrigger,
  useProOrderForm,
  useSelfCrossOrders,
} from '@/components/pro-order/use-pro-order-form';
import { ScrollTopButton } from '@/components/scroll-top-button';
import { OptionAdhocTpslDialog } from '@/components/tpsl/option-adhoc-tpsl-dialog';
import { TemplateSelectBody } from '@/components/tpsl/template-select-body';
import { TpslTemplateDetailSheet } from '@/components/tpsl-template-detail';
import {
  TradeNoteOrderEntry,
  tradeNoteOneLine,
  useOrderNoteDraft,
} from '@/components/trade-note/order-entry';
import { useMarketChannel } from '@/hooks/use-market-ws';
import { useMediaQuery } from '@/hooks/use-media-query';
import { useOption24hStats } from '@/hooks/use-option-market';
import { useStaleTick } from '@/hooks/use-stale-tick';
import { type MessageKey, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { api, queryInit } from '@/lib/api';
import {
  displayTzLabel,
  fmtDate,
  fmtHourMinute,
  fmtInputValue,
  fmtMonthDay,
  parseInputValue,
} from '@/lib/display-time';
import {
  useExchangeAccounts,
  useExchangeSimulated,
  useMarketEnvError,
  usePortfolio,
} from '@/lib/exchange-accounts';
import { EXCHANGE_SIGNUPS } from '@/lib/exchange-signup';
import { optionSignupCtaLabel } from '@/lib/exchange-signup-copy';
import { hostOptionSettles, hostOptionUnderlyings } from '@/lib/host-options';
import {
  LoadErrorLine,
  PageLoadAlert,
  useReportLoadError,
} from '@/lib/load-errors';
import {
  livePollInterval,
  marketEnvOf,
  optionChannel,
  optionQuotesLive,
  restInterval,
  shouldBlankLiveTable,
} from '@/lib/market-live';
import {
  OptionEligibilityGate,
  OrderConfirmShell,
  OrderErrorNotice,
  OrderPlacedView,
  OrderScheduledView,
  useOptionEligibility,
  useOptionMaxAvail,
  usePlaceProOrder,
  useProOrderIdempotencyKey,
} from '@/lib/option-orders';
import { settleCcyOf, usdSettleCcy } from '@/lib/option-settle-ccy';
import { fallbackPriceStep } from '@/lib/option-tick';
import { fmtPrice } from '@/lib/price-format';
import {
  premiumDecayWarning,
  TEMPLATE_ADHOC_ID,
  TEMPLATE_MANAGE_ID,
  TEMPLATE_NONE_ID,
  TEMPLATE_NONE_OPTION,
  type TpslPreviewCtx,
  toTemplateOptions,
  useTpslTemplates,
  withAdhocOption,
} from '@/lib/tpsl-templates';
import {
  decodeTradeTarget,
  encodeTradeTarget,
  useSetTradeAccount,
  useTradeAccount,
  useTradeTargetLabel,
  useTradeTargetOptions,
} from '@/lib/trade-account';
import type { TradePanelTab } from '@/lib/trade-page-carry';
import { entrySourceLabel } from '@/lib/trigger-source-labels';
import { truncFixed, truncTo } from '@/lib/truncate';
import { TTL_INPUT_RE } from '@/lib/ttl';
import {
  FRESH_MS,
  isFresh,
  type LiveEntry,
  liveKey,
  useMarketStore,
} from '@/stores/market';
import { tradeNoteDraftKey } from '@/stores/trade-note-drafts';
import { useUiStore } from '@/stores/ui';

/**
 * Pro options: single-leg order form.
 * Underlying (searchable dropdown) + settlement type → expiry (searchable
 * dropdown + quick picks)
 * → strike · direction (Call / strike / Put selection table, split at the
 *   forward price)
 * → order book (the 10 bid/ask levels nearest the last price + mark price) →
 *   order price / size → Greeks → advanced options.
 * Data path: WS fanout first (/api/ws ← Redis ← engine public WS),
 * slowed-down REST polling as fallback (Deribit demo trading uses Test's
 * separate market data and stays on REST). The quote basis follows the
 * settlement type: coin-margined quotes are "a fraction of the index price"
 * (× index price to get USD), USD-margined are already absolute USD prices.
 */

/**
 * Order exchanges that support option trading; sign-up guidance always goes
 * through /register/:exchange (the single source of links and perks is
 * lib/exchange-signup.ts)
 */
const OPTION_EXCHANGES = [
  { id: 'okx', name: 'OKX' },
  { id: 'deribit', name: 'Deribit' },
] as const;
export type OptionExchangeId = (typeof OPTION_EXCHANGES)[number]['id'];

/**
 * Tradable underlyings are **per exchange**: the list and each underlying's
 * settlement types come from OPTION_SETTLES_BY_EXCHANGE in schemas (#754);
 * only display names are added here. Deribit's SOL / XRP / HYPE are
 * USD-margined only, so the settlement toggle degrades to a single static
 * label; OKX still has only BTC / ETH.
 */
const UNDERLYING_NAMES: Record<OptionUnderlying, string> = {
  BTC: 'Bitcoin',
  ETH: 'Ethereum',
  SOL: 'Solana',
  XRP: 'XRP',
  HYPE: 'Hyperliquid',
};
interface UnderlyingMeta {
  symbol: OptionUnderlying;
  name: string;
  settles: readonly OptionSettle[];
}
// Through the host's lists: the paper host offers coin-margined BTC / ETH
// only (lib/host-options.ts, epic #1997)
const underlyingsOf = (exchange: OptionExchangeId): UnderlyingMeta[] =>
  hostOptionUnderlyings(exchange).map((symbol) => ({
    symbol,
    name: UNDERLYING_NAMES[symbol],
    settles: hostOptionSettles(exchange, symbol),
  }));

/**
 * Labels of the settlement toggle. The USD-margined cell uses **the
 * exchange's own settlement currency name** (OKX reports USD, Deribit USDC,
 * see lib/option-settle-ccy) rather than a hard-coded USDC — hard-coding it
 * would show OKX users a currency OKX itself never mentions.
 */
const settleLabel = (exchange: string, settle: OptionSettle): string =>
  // msgctxt: the other cell is a bare currency name (USD / USDC); translated
  // as "Coin-margined" this cell would differ wildly in length and not look
  // like a toggle pair. The switcher needs only "Coin"; the full wording is
  // for explanatory text
  settle === 'coin' ? t('option-settle-toggle-coin') : usdSettleCcy(exchange);

/**
 * The order context carried over from the novice page's "在专业版中查看"
 * (View in pro) (passed via router state, used only as mount-time initial
 * values).
 * Every field is optional and each receiver has its own fallback; with
 * settle absent, the underlying's first supported settlement type is used.
 */
export interface ProCarryState {
  exchange?: OptionExchangeId;
  settle?: OptionSettle;
  expiryTs?: number;
  strike?: number;
  side?: Side;
  /** Size (contracts): the purchasable count the novice match found */
  lots?: number;
  templateId?: string;
  /**
   * The one-off strategy created on the novice page (Issue #455): such rows
   * aren't in the strategy list, so carrying only the id, the pro page
   * couldn't find it in the list and would silently fall back to the default
   * strategy — while the user thinks the custom one came along
   */
  adhoc?: { template: TpslTemplate; rules: TpslRulesUpsert };
  /**
   * The bottom panel's landing tab (stays on "当前仓位" (Current positions)
   * when arriving from a position row); absent = the panel's own default
   */
  panel?: TradePanelTab;
}

const DAY_MS = 86_400_000;

// ---------- Data fetching ----------

/**
 * The market environment follows the order account: if the selected
 * exchange's binding is demo trading, read demo trading's public data.
 * While the environment is unknown (account list not back yet) all three
 * queries are suspended — fetching a live round first and then switching
 * would flash live quotes at the user.
 */
function useExpiries(
  exchange: OptionExchangeId,
  underlying: OptionUnderlying,
  settle: OptionSettle,
) {
  const simulated = useExchangeSimulated(exchange);
  return useQuery({
    // Same key shape as the novice page, so the two pages share the cache
    // for identical params
    queryKey: ['opt-expiries', exchange, underlying, settle, simulated],
    queryFn: async ({ signal }) => {
      const res = await api.options.expiries.$get(
        {
          query: {
            exchange,
            underlying,
            settle,
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: simulated !== undefined,
    staleTime: 60_000,
  });
}

function useChain(
  exchange: OptionExchangeId,
  underlying: OptionUnderlying,
  settle: OptionSettle,
  expiryTs: number | undefined,
) {
  const simulated = useExchangeSimulated(exchange);
  // The WS fanout (md:option:*) covers both settlement families (consumers
  // distinguish by symbol);
  // channels carry the environment dimension, so demo trading accounts
  // subscribe to demo trading quotes
  const env = marketEnvOf(simulated);
  const wsChannel = optionChannel(exchange, env, underlying, expiryTs);
  useMarketChannel(wsChannel);

  const query = useQuery({
    queryKey: ['opt-chain', exchange, underlying, settle, expiryTs, simulated],
    // The option chain is the heaviest market data endpoint (the server
    // caches per expiry), so the timeout is relaxed to 15s
    queryFn: async ({ signal }) => {
      const res = await api.options.chain.$get(
        {
          query: {
            exchange,
            underlying,
            settle,
            expiryTs: String(expiryTs),
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal, 15_000),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: expiryTs !== undefined && simulated !== undefined,
    // Market data keeps refreshing (including when the window is in the
    // background / unfocused), and failures retry on the same cadence;
    // when WS pushes are fresh it slows to fallback polling (slow-changing
    // fields and disconnect fallback still rely on the REST snapshot)
    refetchInterval: restInterval([wsChannel], FRESH_MS.option, 5_000),
    refetchIntervalInBackground: true,
    retry: false,
  });

  // Merged at render time: the REST chain snapshot as base, overlaid per
  // contract with fresh WS quotes
  const liveQuotes = useMarketStore((s) => s.optionQuotes);
  const data = useMemo(
    () =>
      query.data
        ? {
            ...query.data,
            quotes: query.data.quotes.map((q) => {
              const entry = liveQuotes[liveKey(exchange, env, q.ref.symbol)];
              return quoteIsLive(entry, q) ? entry.data : q;
            }),
          }
        : undefined,
    [query.data, liveQuotes, exchange, env],
  );

  /**
   * Whether this chain is "live" right now — whether to keep it when REST
   * is down; criterion in shouldBlankLiveTable / optionQuotesLive in
   * lib/market-live.
   *
   * **Must be computed during render, not stuffed into the useMemo above**:
   * `isFresh` reads `Date.now()`, and time isn't a dependency. Once the WS
   * stalls, the `liveQuotes` reference stops changing, the memo never
   * recomputes, and this value gets stuck at its last high — so when both
   * WS and REST die, the UI keeps a chain where **every number has already
   * expired**, with only a generic "暂时取不到" (Temporarily unavailable)
   * line: exactly the "silently holding stale data" this path aims to
   * eradicate. Measured: injected quotes left for 29s (threshold 15s) still
   * didn't flip; that's how this came about.
   * The perps side's `bookFromWs` is also computed during render — don't
   * copy the shape without copying this.
   *
   * **The recompute driver has to be made ourselves**: #336 originally said
   * here "the poll hitting every 5s re-renders a round", and that was wrong —
   * react-query doesn't notify observers of repeated failures with
   * "structurally identical results", and zustand gets no new frames when
   * the WS stalls, so both drivers vanish together in the failure case. This
   * page happening to flip was only because it has many queries and
   * something else drove renders — coincidence. useStaleTick drives it
   * explicitly (measured in #337; rationale in that hook).
   */
  useStaleTick(query.isError, FRESH_MS.option);
  const liveCount = data
    ? data.quotes.reduce(
        (n, q) =>
          quoteIsLive(liveQuotes[liveKey(exchange, env, q.ref.symbol)], q)
            ? n + 1
            : n,
        0,
      )
    : 0;
  const quotesLive = optionQuotesLive(liveCount, data?.quotes.length ?? 0);
  return { ...query, data, quotesLive };
}

/**
 * "Should this quote use WS or REST right now" — a **single definition**
 * shared by merging and counting.
 * Writing it in two places would diverge sooner or later (the
 * `quoteTs >= q.quoteTs` condition is easy to miss in the second place), and
 * divergence shows up as the UI keeping a chain that has actually stopped
 * moving.
 *
 * Written as a type guard so call sites can narrow `entry` to non-null.
 */
function quoteIsLive(
  entry: LiveEntry<OptionQuote> | undefined,
  q: { quoteTs: number },
): entry is LiveEntry<OptionQuote> {
  return (
    entry !== undefined &&
    isFresh(entry, FRESH_MS.option) &&
    entry.data.quoteTs >= q.quoteTs
  );
}

/**
 * The selected contract's order book: BOOK_DEPTH levels per side (a fixed
 * depth on the API side), fetched only once a contract is selected.
 *
 * This **deliberately doesn't subscribe to `md:book`** (the same trade-off as
 * the perps page): for OKX the fanned-out book channel has only 5 levels (the
 * free public WS tier only gives books5, see engine's BOOK_DEPTH); following
 * the usual "use WS when fresh", depth would flip back and forth between 10
 * and 5, while REST is slowed to 30s — the depth shown would be both shallow
 * and stale. Instead it's fixed 2s REST polling (the server's 1.5s cache
 * collapses concurrency into one upstream request).
 */
function useBook(exchange: OptionExchangeId, symbol: string | undefined) {
  const simulated = useExchangeSimulated(exchange);

  const query = useQuery({
    queryKey: ['opt-book', exchange, symbol, simulated],
    queryFn: async ({ signal }) => {
      const res = await api.options.book.$get(
        {
          query: {
            exchange,
            symbol: symbol!,
            simulated: simulated ? 'true' : 'false',
          },
        },
        queryInit(signal),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: symbol !== undefined && simulated !== undefined,
    // The book doesn't slow down for fresh WS, for the reason above; the
    // hidden-tab slowdown tier still applies
    refetchInterval: livePollInterval(2_000),
    refetchIntervalInBackground: true,
    retry: false,
  });

  return query;
}

// ---------- Chain data → strike rows ----------

type Side = 'call' | 'put';

interface StrikeRow {
  strike: number;
  call?: OptionQuote;
  put?: OptionQuote;
}

function toStrikeRows(chain: OptionChain): { rows: StrikeRow[]; spot: number } {
  const spot = Number(chain.quotes[0]?.underlyingPrice ?? 0);
  const byStrike = new Map<number, StrikeRow>();
  for (const q of chain.quotes) {
    // Unified symbol: BTC-27MAR26-70000-C
    const [, , strikeStr, cp] = q.ref.symbol.split('-');
    const strike = Number(strikeStr);
    if (!Number.isFinite(strike)) continue;
    const row =
      byStrike.get(strike) ?? byStrike.set(strike, { strike }).get(strike)!;
    if (cp === 'C') row.call = q;
    else row.put = q;
  }
  return {
    rows: [...byStrike.values()].sort((a, b) => a.strike - b.strike),
    spot,
  };
}

/**
 * Forward price: take the strike nearest the current price with mark prices
 * on both the call and put side, by put-call parity F = K + (C − P).
 * premiumToUsd is the quote → USD conversion factor: coin-margined mark
 * prices are "a fraction of the current price", so pass the current price;
 * USD-margined are already USD, so pass 1.
 */
function forwardPrice(
  rows: StrikeRow[],
  spot: number,
  premiumToUsd: number,
): number | undefined {
  let best: { dist: number; f: number } | undefined;
  for (const r of rows) {
    if (!r.call || !r.put) continue;
    const dist = Math.abs(r.strike - spot);
    if (!best || dist < best.dist) {
      best = {
        dist,
        f:
          r.strike +
          (Number(r.call.markPrice) - Number(r.put.markPrice)) * premiumToUsd,
      };
    }
  }
  return best?.f ?? (spot > 0 ? spot : undefined);
}

type Moneyness = 'ITM' | 'ATM' | 'OTM';

/** What the abbreviation stands for, by the same rule as `moneyness` below */
const MONEYNESS_TIP = {
  ITM: 'option-moneyness-itm-tip',
  ATM: 'option-moneyness-atm-tip',
  OTM: 'option-moneyness-otm-tip',
} as const satisfies Record<Moneyness, MessageKey>;

/**
 * The two strikes right above and below the forward price are ATM; the rest
 * are ITM/OTM from the call's view (reversed for puts)
 */
function moneyness(
  strike: number,
  side: Side,
  fwd: number,
  atmStrikes: Set<number>,
): Moneyness {
  if (atmStrikes.has(strike)) return 'ATM';
  const callItm = strike < fwd;
  return (side === 'call' ? callItm : !callItm) ? 'ITM' : 'OTM';
}

/**
 * Colors for in/at/out of the money: ITM follows the direction color, ATM
 * the primary color, OTM is muted.
 * In the selection table OTM uses text-faint to keep noise down; the selected
 * contract's summary passes a brighter otmClass.
 */
const moneynessClass = (
  m: Moneyness | undefined,
  side: Side,
  otmClass = 'text-faint',
) =>
  m === 'ITM'
    ? side === 'call'
      ? 'text-up font-semibold'
      : 'text-down font-semibold'
    : m === 'ATM'
      ? 'text-primary'
      : otmClass;

/**
 * Sweet spot: |Δ| 25~40, where premium and win rate are relatively balanced —
 * the best value range for buyers
 */
const SWEET_DELTA = [25, 40] as const;
const isSweetDelta = (q: OptionQuote | undefined) => {
  const d = deltaPct(q);
  return d !== undefined && d >= SWEET_DELTA[0] && d <= SWEET_DELTA[1];
};

// ---------- Display formatting ----------

const fmtInt = (n: number) => n.toLocaleString('en-US');
/**
 * USD amount: padded to dp decimals. With minimumFractionDigits: 0, one
 * column would alternate between 1,234 / 1,234.2 / 1,234.25, with decimal
 * points misaligned and magnitudes easy to misread.
 */
const fmtUsd = (n: number, dp = 2) =>
  truncTo(n, dp).toLocaleString('en-US', {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  });
/** Compact contract count (834 / 2K / 10K) */
const fmtLots = (n: number) =>
  n >= 1000
    ? `${truncFixed(n / 1000, n >= 10_000 ? 0 : 1).replace(/\.0$/, '')}K`
    : String(truncTo(n, 0));
/**
 * |Δ| rounded to a whole percent (Δ39); the sweet spot check and display use
 * the same basis, avoiding "shows 25 but not highlighted"
 */
const deltaPct = (q: OptionQuote | undefined) =>
  q?.greeks ? truncTo(Math.abs(Number(q.greeks.delta)) * 100, 0) : undefined;
const fmtDelta = (q: OptionQuote | undefined) => {
  const d = deltaPct(q);
  return d === undefined ? 'Δ—' : `Δ${d}`;
};
/**
 * Coin-margined premium (around 0.0035): at most 6 decimals with trailing
 * zeros removed, preventing long floating-point tails
 */
const fmtCoin = (n: number) =>
  Number.isFinite(n) ? String(truncTo(n, 6)) : '—';

/**
 * Calendar day in Beijing time (OKX options expire at 16:00 Beijing time)
 */
const bjDate = (ts: number) =>
  new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
const daysAfter = (ts: number) =>
  Math.round(
    (new Date(bjDate(ts)).getTime() - new Date(bjDate(Date.now())).getTime()) /
      DAY_MS,
  );
/**
 * "今天 / 3天后" (Today / in 3 days): same-day expiry doesn't show "0天后"
 * (in 0 days)
 */
const fmtDaysAfter = (ts: number) => {
  const d = daysAfter(ts);
  return d <= 0 ? t('option-today') : t('option-in-d-d', { d });
};

/**
 * When the expiry happens on the user's clock (#1875): `16:00 UTC+8`, or
 * with the date when the display zone's day differs from the exchange date
 * the expiry is named by (`12-25 22:00 UTC-10` for the 12-26 expiry). The
 * expiry itself stays named by the exchange date — it's the contract's
 * identity (OKX `BTC-USD-251226`)
 */
const fmtExpiryMoment = (ts: number) => {
  const time = `${fmtHourMinute(ts)} ${displayTzLabel(ts)}`;
  return fmtDate(ts) === bjDate(ts) ? time : `${fmtMonthDay(ts)} ${time}`;
};

/**
 * Time remaining until exercise → "1日 05小时 32分" (1d 05h 32m); fallback
 * copy when time's up / no contract
 */
const fmtCountdown = (ms: number | undefined) => {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms <= 0) return t('option-expired');
  const mins = Math.floor(ms / 60_000);
  const days = Math.floor(mins / 1440);
  const p = (n: number) => String(n).padStart(2, '0');
  // Same-day expiry doesn't show a "0日" (0d) placeholder
  return t('option-v0-v1-h-v2-m', {
    v0: days > 0 ? t('option-days-short', { days }) : '',
    v1: p(Math.floor(mins / 60) % 24),
    v2: p(mins % 60),
  });
};

/**
 * Expiry quick picks: the nearest N real expiries, labeled by days remaining
 */
const QUICK_EXPIRY_COUNT = 8;

/**
 * A prefix dropdown embedded in an input: the container draws the outer
 * frame, and the dropdown itself has no border in any state; otherwise
 * hover/focus would add another border-primary ring inside the frame.
 */
const PREFIX_SELECT_CLS =
  'border-transparent bg-transparent hover:border-transparent focus-visible:border-transparent';

/**
 * The entry trigger price / timed close / TP/SL inputs share one row height,
 * so a row never has uneven heights.
 * Hover/focus borders match SelectTrigger and DateTimePicker: the container
 * draws the frame and the inner input has no border, so state is attached to
 * the container (focus-within rather than focus-visible).
 */
const FIELD_BOX_CLS =
  'flex h-12 items-center gap-2 rounded-md border border-input bg-card px-2 hover:border-primary focus-within:border-primary';

/** Size input: digits only + at most 4 decimals */
const QTY_INPUT_RE = /^\d*(\.\d{0,4})?$/;

// ---------- Widgets ----------

/**
 * Skeleton bar: replaces that bit of text while data is in flight; the call
 * site sizes it to match the content it replaces.
 * span + inline-block, so it can go straight into a line of text.
 */
function Skel({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={`inline-block animate-pulse rounded bg-secondary align-middle ${className ?? ''}`}
    />
  );
}

/**
 * Order book depth: same as the server's OPTION_BOOK_DEPTH. Large screens
 * show 10 levels per side, narrow screens only NARROW_DEPTH — excess levels
 * are hidden by CSS without changing the request, so switching width costs
 * no extra upstream call.
 */
const BOOK_DEPTH = 10;
const NARROW_DEPTH = 5;
/**
 * From level NARROW_DEPTH on, collapsed on narrow screens (rows are flex
 * themselves, so hiding uses hidden lg:flex)
 */
const deepRowClass = (i: number) => (i < NARROW_DEPTH ? '' : 'hidden lg:flex');

/**
 * Order book skeleton: price/size placeholders for BOOK_DEPTH levels per
 * side, with row height matching BookSide so nothing jumps after loading
 */
function BookSideSkeleton() {
  return (
    <div className='flex flex-col gap-0.5'>
      {Array.from({ length: BOOK_DEPTH }, (_, i) => i).map((i) => (
        <div
          key={i}
          className={`flex h-3.5 items-center justify-between gap-1.5 px-1 sm:h-4 ${deepRowClass(i)}`}
        >
          <Skel className='h-2.5 w-11' />
          <Skel className='h-2.5 w-5' />
        </div>
      ))}
    </div>
  );
}

/**
 * One side of the order book: BOOK_DEPTH levels of price/size + depth bars
 * (bids green, asks red)
 */
function BookSide({
  levels,
  lotOf,
  side,
  onPick,
}: {
  levels: [string, string][];
  lotOf: (baseSize: string) => number;
  side: 'bid' | 'ask';
  /**
   * Clicking a level brings its price into the order price; index 0 is the
   * best bid/ask
   */
  onPick: (price: string, index: number) => void;
}) {
  const max = Math.max(...levels.map(([, sz]) => Number(sz)), 0);
  if (!levels.length)
    return <div className='py-1 font-mono text-faint text-xs'>—</div>;
  return (
    // On ~320px small screens the font drops one size, with a minimum gap
    // between price and size so the numbers don't run together
    <div className='flex flex-col gap-0.5 font-mono text-[10px] sm:text-[11px]'>
      {levels.map(([px, sz], i) => (
        <ActionHint
          // biome-ignore lint/suspicious/noArrayIndexKey: book levels are located by index; there's no more stable identifier
          key={`${px}-${i}`}
          // Twenty book levels, so the hint pops to the left without covering
          // adjacent levels above and below; on touch screens a tap means "use
          // this price", self-evident immediately, and ActionHint doesn't pop
          // on touch anyway
          side='left'
          text={
            i === 0
              ? t('option-used-order-price-v0', {
                  v0:
                    side === 'bid' ? t('order-best-bid') : t('order-best-ask'),
                })
              : t('option-used-order-price-custom')
          }
        >
          <button
            type='button'
            onClick={() => onPick(px, i)}
            className={`relative flex justify-between gap-1.5 px-1 hover:bg-secondary/60 ${deepRowClass(i)}`}
          >
            <span
              className={`absolute inset-y-0 right-0 ${side === 'bid' ? 'bg-up-muted/40' : 'bg-down-muted/40'}`}
              style={{ width: max > 0 ? `${(Number(sz) / max) * 100}%` : 0 }}
              aria-hidden
            />
            <span
              className={`relative ${side === 'bid' ? 'text-up' : 'text-down'}`}
            >
              {px}
            </span>
            <span className='relative text-muted-foreground'>
              {fmtLots(lotOf(sz))}
            </span>
          </button>
        </ActionHint>
      ))}
    </div>
  );
}

/**
 * Fallback default order size (in coins): used when no contract is selected
 * yet and the chain gives no minimum order size.
 * Once a contract is selected, the default follows that contract's minimum
 * order size (see qtyText in the page) — a fixed 0.01 is three to five
 * orders of magnitude off for SOL (min 10) / XRP (min 1000), and not even
 * enough for Deribit coin-margined BTC (min 0.1), discovered only when the
 * exchange rejects the order (#754).
 */
const FALLBACK_QTY_INPUT = '0.01';

// ---------- Page ----------

export function OptionsProPage() {
  // Remembered so the 期权 nav entry reopens this mode (stores/ui optionMode)
  const setOptionMode = useUiStore((s) => s.setOptionMode);
  useEffect(() => setOptionMode('pro'), [setOptionMode]);
  const navigate = useNavigate();
  const location = useLocation();
  // The selected contract context carried over from the novice page: read
  // once as initial state values; later interactions don't replay it
  const carry = (location.state ?? undefined) as ProCarryState | undefined;
  const { asset: storedAsset, setAsset } = useUiStore();
  const [exchangeChoice, setExchangeChoice] = useState<OptionExchangeId | null>(
    OPTION_EXCHANGES.some((e) => e.id === carry?.exchange)
      ? carry!.exchange!
      : null,
  );
  /**
   * Settlement type: null = not chosen manually, follows the underlying's
   * first supported settlement type (coins default to coin-margined)
   */
  const [settleChoice, setSettleChoice] = useState<OptionSettle | null>(
    carry?.settle ?? null,
  );
  const [underlyingOpen, setUnderlyingOpen] = useState(false);
  const [expiryChoice, setExpiryChoice] = useState<number | null>(
    carry?.expiryTs ?? null,
  );
  const [expiryOpen, setExpiryOpen] = useState(false);
  const [strikeOpen, setStrikeOpen] = useState(false);
  const [selection, setSelection] = useState<{
    strike: number;
    side: Side;
  } | null>(
    carry?.strike !== undefined && carry.side
      ? { strike: carry.strike, side: carry.side }
      : null,
  );
  /**
   * null = the user hasn't entered anything; follows the selected contract's
   * minimum order size (see qtyText below)
   */
  const [qtyInput, setQtyInput] = useState<string | null>(
    carry?.lots ? String(carry.lots) : null,
  );
  const [qtyUnit, setQtyUnit] = useState<'coin' | 'lot'>(
    carry?.lots ? 'lot' : 'coin',
  );
  /**
   * TP/SL strategy: null = not chosen manually, follows the list's default
   * strategy; a choice carried from the novice page counts as manual
   */
  const [templateChoice, setTemplateChoice] = useState<string | null>(
    carry?.templateId ?? null,
  );
  /**
   * The one-off strategy created after confirming "自定义…" (Custom…) and its
   * rules at the time (refilled when the dialog reopens, Issue #455).
   * The whole row is stored, not just the id: such rows aren't in the
   * strategy list (the server's mine() excludes adhoc), and the panel's
   * preview and decay warning both read its rules. Not cleared on contract
   * change: the rules are magnitudes + ratios, valid for any contract.
   */
  const [adhoc, setAdhoc] = useState<{
    template: TpslTemplate;
    rules: TpslRulesUpsert;
  } | null>(carry?.adhoc ?? null);
  const [adhocOpen, setAdhocOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  /**
   * The per-leg preview Sheet opened by the ⓘ next to the strategy name (no
   * longer permanently on the panel)
   */
  const [tpslDetailOpen, setTpslDetailOpen] = useState(false);
  /**
   * Order-type-related form state (the four tabs' visibility matrix and
   * request building kept in one place): the server enforces field mutual
   * exclusion with **explicit 422s** (market forbids price mode, plan orders
   * forbid TIF…), and scattering this across the page would inevitably
   * drift.
   */
  const form = useProOrderForm({
    // Switching order type = clearing the whole form, and these page-side
    // fields return to initial values too (the button's "买入 N 张" (Buy N
    // contracts) follows qtyInput directly; without a reset the previous
    // tab's size would carry over).
    // carry is deliberately not replayed: the novice page's context is only a
    // mount-time initial value, and switching tabs is a fresh entry.
    // The one-off strategy row must be cleared too (Issue #481): clearing only
    // the selection would leave "自定义（本单）" (Custom (this order)) in the
    // dropdown with the last item reading "修改自定义…" (Edit custom…),
    // looking as if custom were still selected while the order actually
    // carries the default strategy.
    onSwitchTab: () => {
      setQtyInput(null);
      setQtyUnit('coin');
      setTemplateChoice(null);
      setAdhoc(null);
    },
  });
  const {
    priceMode,
    setPriceMode,
    customPrice,
    setCustomPrice,
    triggerPrice,
    closeAt,
    setCloseAt,
    ttlInput,
    setTtlInput,
    ttlUnit,
    setTtlUnit,
  } = form;

  // —— Binding state and exchange (same logic as the novice page: default to
  // the first bound option exchange, OKX if none is bound) ——
  const { data: accounts } = useExchangeAccounts();
  const boundIds = useMemo(
    () => new Set((accounts ?? []).map((a) => a.exchange)),
    [accounts],
  );
  const exchange: OptionExchangeId =
    exchangeChoice ??
    OPTION_EXCHANGES.find((e) => boundIds.has(e.id))?.id ??
    'okx';
  const exMeta = OPTION_EXCHANGES.find((e) => e.id === exchange)!;
  const isBound = boundIds.has(exchange);
  const targetLabel = useTradeTargetLabel();
  /**
   * The order account currently selected for this exchange (#830); the
   * dropdown lists accounts one by one (word for word as before with a single
   * account)
   */
  const tradeAccount = useTradeAccount(exchange);
  const accountId = tradeAccount?.id;
  const setTradeAccount = useSetTradeAccount();
  const tradeTargets = useTradeTargetOptions(OPTION_EXCHANGES);
  // If the exchange's bound account is demo trading, mark it next to the
  // switcher (the same badge as the perps page): demo trading and live quotes
  // and positions are fully isolated, and without the badge users would think
  // they're ordering with real money
  const simulated = useExchangeSimulated(exchange);
  const switchTarget = (value: string) => {
    const target = decodeTradeTarget(value);
    const id = target.exchange as OptionExchangeId;
    if (target.accountId) setTradeAccount(id, target.accountId);
    if (id === exchange) {
      // Switching account within the same exchange: the contract list stays,
      // but the book environment may change (demo trading ⇄ live), so the
      // selected quote is discarded
      if (target.accountId !== accountId) setSelection(null);
      return;
    }
    switchExchange(id);
  };
  const switchExchange = (id: OptionExchangeId) => {
    if (id === exchange) return;
    // Switching exchange means a different set of contracts and expiries, so
    // all selections reset
    setExchangeChoice(id);
    setExpiryChoice(null);
    setSelection(null);
  };

  // —— Underlying × settlement type: the underlying narrows from the
  // exchange's list, the settlement type from the selected underlying's
  // supported list ——
  // The underlying in the global store may exist only on another exchange
  // (SOL selected on Deribit, then switched to OKX): the page shows the
  // exchange list's first, but **doesn't write back to the store** —
  // switching back to Deribit is still SOL
  const underlyings = underlyingsOf(exchange);
  const underMeta =
    underlyings.find((u) => u.symbol === storedAsset) ?? underlyings[0]!;
  const asset = underMeta.symbol;
  const settle: OptionSettle =
    settleChoice && underMeta.settles.includes(settleChoice)
      ? settleChoice
      : underMeta.settles[0]!;
  /**
   * The currency this order actually deducts / checks balance in:
   * coin-margined is the underlying coin, USD-margined uses the exchange's
   * settlement currency name
   */
  const settleCcy = settleCcyOf(exchange, settle, asset);
  const switchSettle = (s: OptionSettle) => {
    if (s === settle) return;
    // Switching settlement type means a separate contract family, so expiry
    // and contract selection all reset
    setSettleChoice(s);
    setExpiryChoice(null);
    setSelection(null);
  };
  /**
   * Display of settlement currency amounts: coin-margined uses the coin
   * format without trailing zeros, USD-margined uses thousands separators
   */
  const fmtSettleAmt = (n: number) =>
    settle === 'coin' ? fmtCoin(n) : fmtUsd(n);

  // —— Expiry ——
  const expiriesQ = useExpiries(exchange, asset, settle);
  // Account list failed → market environment unknown → expiries/chain/book
  // all disabled (isPending stays true). The skeleton must give way to the
  // error notice; otherwise the page is "加载中" (Loading) forever and the
  // failure branch is never reached.
  const envError = useMarketEnvError();
  /**
   * Expiries really in flight (not counted when upstream failed — then it's
   * an error notice, not a skeleton)
   */
  const expiriesPending = envError === undefined && expiriesQ.isPending;
  const expiries = expiriesQ.data ?? [];
  const expiryTs =
    expiryChoice !== null && expiries.includes(expiryChoice)
      ? expiryChoice
      : expiries[0];
  /**
   * Countdown clock: stores only whole "minute" ticks, so per-second ticks
   * with the same value don't re-render; the page refreshes only when the
   * minute changes.
   */
  const [nowMin, setNowMin] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const id = setInterval(
      () => setNowMin(Math.floor(Date.now() / 60_000)),
      1000,
    );
    return () => clearInterval(id);
  }, []);
  const toExpiryMs =
    expiryTs !== undefined ? expiryTs - nowMin * 60_000 : undefined;
  const pickExpiry = (ts: number) => {
    setExpiryChoice(ts);
    setSelection(null);
    setExpiryOpen(false);
    // After switching to a nearer expiry, the existing close time may be
    // past the new expiry, so it's discarded
    if (closeAt && closeAt > fmtInputValue(ts)) setCloseAt('');
  };

  // —— Option chain → strike rows ——
  const chainQ = useChain(exchange, asset, settle, expiryTs);
  const parsed = useMemo(
    () => (chainQ.data ? toStrikeRows(chainQ.data) : undefined),
    [chainQ.data],
  );
  const rows = parsed?.rows ?? [];
  const spot = parsed?.spot ?? 0;
  /**
   * Quote → USD conversion factor: coin-margined quotes are "a fraction of
   * the index price" × current price; USD-margined are already USD
   */
  const quoteUsdFactor = settle === 'coin' ? spot : 1;
  /**
   * Expiry → option chain → order book is one serial chain, so downstream can
   * only show a skeleton while upstream isn't ready: during that time the
   * downstream query is disabled (also isPending in react-query), so the
   * downstream's own isPending alone isn't enough. Failure states each have
   * their own copy and don't show the skeleton.
   */
  const strikePending =
    envError === undefined &&
    (expiriesQ.isPending || (expiryTs !== undefined && chainQ.isPending));
  /**
   * When fetching the chain fails: replace the whole table with a line
   * "期权链暂时取不到" (Option chain temporarily unavailable), or keep the
   * table and just add a line on top. Criterion and rationale in
   * shouldBlankLiveTable in lib/market-live (shared with the perps book; the
   * option side's `quotesLive` basis is in optionQuotesLive).
   *
   * Extracted into a variable because render uses it in **two places**, as
   * two mutually exclusive branches: the replace-the-block branch carries its
   * own error line, while the keep-the-table branch adds a separate line.
   * Computing each separately would sooner or later diverge into "both lines
   * shown" or "neither".
   */
  const chainBlank = shouldBlankLiveTable({
    failed: chainQ.isError,
    liveFromWs: chainQ.quotesLive,
    hasSnapshot: chainQ.data !== undefined,
  });
  const fwd = useMemo(
    () =>
      parsed
        ? forwardPrice(
            parsed.rows,
            parsed.spot,
            settle === 'coin' ? parsed.spot : 1,
          )
        : undefined,
    [parsed, settle],
  );
  // The two strikes right above and below the forward price = ATM
  const atmStrikes = useMemo(() => {
    const s = new Set<number>();
    if (fwd !== undefined && rows.length) {
      const below = rows.filter((r) => r.strike <= fwd).at(-1);
      const above = rows.find((r) => r.strike > fwd);
      if (below) s.add(below.strike);
      if (above) s.add(above.strike);
    }
    return s;
  }, [rows, fwd]);

  const selectedRow = selection
    ? rows.find((r) => r.strike === selection.strike)
    : undefined;
  // The selected (or novice-carried) strike may no longer exist after a
  // chain refresh; if not found, clear it, so the button doesn't show a strike
  // that can't be priced. Changing own state during render is guarded by
  // !selectedRow, costing just one extra render pass, no loop.
  if (selection && parsed && !selectedRow) setSelection(null);

  // —— Strike selection table: on open, scroll "the selected strike (or the
  // forward price if none)" to the middle of the list ——
  const strikeAnchor = selectedRow?.strike;
  const strikeCentered = useRef(false);
  /**
   * Centers only once per open. The ref callback reruns on every render and
   * the option chain refreshes every 5s; without this gate it would keep
   * dragging the user's scroll position back to the middle.
   * Only changes the container's own scrollTop (not scrollIntoView, which
   * would also scroll the whole page), and uses offsetTop rather than
   * getBoundingClientRect — the popover opens with a zoom animation, so the
   * latter measures scaled distances.
   */
  const centerStrikeList = (list: HTMLDivElement | null) => {
    if (!list || strikeCentered.current) return;
    const el = list.querySelector<HTMLElement>('[data-strike-anchor]');
    if (!el) return; // option chain not here yet; wait for the next render
    strikeCentered.current = true;
    // The header is sticky and always covers the top strip, so centering is
    // computed on the visible area below it
    const headH =
      list.querySelector<HTMLElement>('[data-strike-head]')?.offsetHeight ?? 0;
    list.scrollTop =
      el.offsetTop - headH - (list.clientHeight - headH - el.offsetHeight) / 2;
  };
  const quote = selection
    ? selection.side === 'call'
      ? selectedRow?.call
      : selectedRow?.put
    : undefined;
  // With no contract selected, likewise take the chain's first entry (the
  // multiplier is the same within a contract family); see minTradeCoin
  const multiplier =
    Number(
      quote?.contractMultiplier ??
        chainQ.data?.quotes[0]?.contractMultiplier ??
        '0',
    ) || 0.01;
  /**
   * Minimum order size (in coins); 0 when the chain doesn't provide it, not
   * checked. With no contract selected, take the chain's first entry — the
   * minimum within one chain is set per underlying (Deribit SOL is all 10,
   * XRP all 1000), so it provides the default size, rather than showing a
   * 0.01 that's orders of magnitude off before a strike is chosen.
   */
  const minTradeCoin =
    Number(
      quote?.minTradeSize ?? chainQ.data?.quotes[0]?.minTradeSize ?? '0',
    ) || 0;
  const selectedMoneyness =
    selection && fwd !== undefined
      ? moneyness(selection.strike, selection.side, fwd, atmStrikes)
      : undefined;

  // —— Order book (selected contract) ——
  const bookQ = useBook(exchange, quote?.ref.symbol);
  const bookTab = useUiStore((s) => s.optionBookTab);
  /** Below md the greeks move from the tab row into the market summary */
  const narrow = useMediaQuery('(max-width: 767px)');
  /** Phones never show the chart inline: it opens as a full-screen sheet */
  const inlineTab = narrow ? 'book' : bookTab;
  const [chartSheet, setChartSheet] = useState(false);
  const orderFormRef = useRef<HTMLDivElement>(null);
  /**
   * The chart sheet's "交易" (Trade): close it and bring the order form up.
   * Closing pops the history entry the sheet pushed (useCloseOnBack), and
   * the browser's scroll restoration on that popstate would undo a scroll
   * done right away — so scroll after the popstate, with a timer in case
   * it never comes.
   */
  const tradeFromChart = () => {
    setChartSheet(false);
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      window.removeEventListener('popstate', onPop);
      requestAnimationFrame(() =>
        orderFormRef.current?.scrollIntoView({
          block: 'start',
          behavior: 'smooth',
        }),
      );
    };
    const onPop = () => go();
    window.addEventListener('popstate', onPop);
    setTimeout(go, 400);
  };
  /** The chart sheet's headline follows the chart's price basis */
  const candleBasis = effectiveOptionPriceType(
    exchange,
    useUiStore((s) => s.optionCandlePriceType),
  );
  const setBookTab = useUiStore((s) => s.setOptionBookTab);
  const book = bookQ.data;
  const bids = (book?.bids ?? []).slice(0, BOOK_DEPTH) as [string, string][];
  const asks = (book?.asks ?? []).slice(0, BOOK_DEPTH) as [string, string][];
  const lotOf = (baseSize: string) => Number(baseSize) / multiplier;
  /**
   * Size available at the best ask (contracts). Taken from **the book's first
   * level**, not `quote.ask.size` in the option chain quote: Deribit's REST
   * chain has no best_ask_amount (it used "0" as a placeholder; left empty
   * since #215), and computing depth from it would falsely warn "将部分成交"
   * (Will partially fill) on every order — while the book clearly shows 25
   * contracts.
   * A size of 0 is always treated as "depth unknown" (undefined), not "zero
   * depth": better to say nothing than give a false warning that scares the
   * user off.
   */
  const askTopLots =
    asks[0] && Number(asks[0][1]) > 0 ? lotOf(asks[0][1]) : undefined;
  /**
   * The book skeleton shows only with "contract selected + data in flight":
   * with no contract selected it should honestly show "—"; otherwise the
   * skeleton settling back to "—" is a wait for nothing. With the symbol
   * undetermined bookQ is disabled (also isPending), so "selected but the
   * chain hasn't arrived" lands in this branch too.
   */
  const bookPending = selection !== null && bookQ.isPending;
  /**
   * Mark price comes from the option chain, not the book: a placeholder only
   * while a contract is selected but the chain is still loading; shown as
   * soon as the chain arrives
   */
  const markPending = selection !== null && strikePending;

  // —— Order price: best ask / best bid / mark price follow the market;
  // custom is editable ——
  // The market tab has no price mode (the server prices at the best ask at
  // the moment of ordering), so the display also uses the best ask
  const derivedPrice = !form.usesPriceOption
    ? quote?.ask?.price
    : priceMode === 'ask'
      ? quote?.ask?.price
      : priceMode === 'bid'
        ? quote?.bid?.price
        : priceMode === 'mark'
          ? // The raw mark price has a floating-point tail
            // (0.0013279909999923); trimmed on the same basis as the book
            // display
            quote && fmtCoin(Number(quote.markPrice))
          : undefined;
  const priceStr =
    form.usesPriceOption && priceMode === 'custom'
      ? customPrice
      : (derivedPrice ?? '');
  const priceNum = Number(priceStr) || 0;
  /**
   * Inputs for the criteria of the confirmation dialog's three price
   * fragments. Field names match useProOrderForm's return values; **don't
   * convert here** — all criteria live in confirm-pricing, this just passes
   * them along.
   */
  const pricingForm: ConfirmPricingForm = {
    isMarket: form.isMarket,
    isAdvanced: form.isAdvanced,
    isPlan: form.isPlan,
    usesPriceOption: form.usesPriceOption,
    priceMode,
    timeInForce: form.timeInForce,
    effectiveTtlForDisplay: form.effectiveTtlForDisplay,
  };
  /**
   * The base of the premium estimate = the order price. A plan order's order
   * price is the following price taken **right now** at the selected tier,
   * and it's taken again at trigger time (possibly days later), so estimates
   * always carry the suffix "按当前行情估算" (Estimated at current market).
   *
   * Note the submit gate (priceNum > 0) reads it too: that's the "market data
   * is in" criterion.
   */
  const estPrice = priceNum;
  /** Premium per contract in USD: quote × conversion factor × multiplier */
  const perLotUsd = estPrice * quoteUsdFactor * multiplier;
  /**
   * Premium per contract (in settlement currency): quote × multiplier under
   * both settlement types
   */
  const perLotSettle = estPrice * multiplier;

  /**
   * Picking from the book fills the order price: the first level is the best
   * bid/ask, switching to the matching following mode (it then follows the
   * market); other levels are one-time prices that become a custom limit.
   */
  const pickBookPrice = (px: string, index: number, side: 'bid' | 'ask') => {
    // Plan orders have no custom price (#793): clicking any level only
    // switches to the matching following tier — a level's price right now is
    // unrelated to the book at trigger time, and freezing it as a custom
    // price would place an old number days later
    if (index === 0 || form.isPlan) {
      setPriceMode(side === 'bid' ? 'bid' : 'ask');
      return;
    }
    setCustomPrice(px);
    setPriceMode('custom');
  };

  // —— Size (coins ⇄ contracts) ——
  // When the user hasn't entered one, follow the selected contract's minimum
  // order size (in the current unit), changing along with the contract
  const qtyText =
    qtyInput ??
    (minTradeCoin > 0
      ? qtyUnit === 'lot'
        ? String(Math.round((minTradeCoin / multiplier) * 1e4) / 1e4)
        : String(minTradeCoin)
      : FALLBACK_QTY_INPUT);
  const qtyNum = Number(qtyText) || 0;
  const coinQty = qtyUnit === 'coin' ? qtyNum : qtyNum * multiplier;
  const lots = multiplier > 0 ? coinQty / multiplier : 0;
  // Premium required (in settlement currency)
  const costSettle = coinQty * estPrice;
  const costUsd = costSettle * quoteUsdFactor;

  /**
   * Available limit (in settlement currency). Two sources, **the exchange's
   * basis first**:
   *
   * ① `/options/max-avail` — the exchange's own "how much is available for
   *    this contract", accounting for cross-currency collateral, account mode
   *    restrictions and margin in use. OKX's USD-margined options accept only
   *    USDC, so 4983 USDT in the account is 0 for them — only the exchange
   *    can answer that.
   * ② The settlement currency balance row — an approximation when the
   *    exchange lacks this capability (Deribit) or didn't answer this time.
   *
   * The fallback **can't** be dropped: treating "couldn't ask" as 0 would
   * lock the whole order panel (purchasable limit always 0 → every size
   * reports "超出可买上限" (Exceeds purchasable limit)).
   */
  const { data: portfolio } = usePortfolio();
  const maxAvailQ = useOptionMaxAvail(exchange, quote?.ref.symbol);
  // Account-level gate (OKX: the account never enabled option trading).
  // Fail-open — true only when the exchange explicitly says it's not
  // enabled; anything unreadable is let through, see useOptionEligibility
  const { blocked: optionBlocked } = useOptionEligibility(exchange);
  const balanceAvailable = useMemo(() => {
    // Only the selected order account counts (#830, same reason as the
    // novice page)
    const accts = (portfolio?.accounts ?? []).filter(
      (a) =>
        a.exchange === exchange &&
        a.coinBalances &&
        (!accountId || a.accountId === accountId),
    );
    if (!accts.length) return undefined;
    return accts.reduce(
      (sum, a) =>
        sum +
        (a.coinBalances ?? [])
          .filter((b) => b.currency === settleCcy)
          .reduce((s, b) => s + Number(b.available), 0),
      0,
    );
  }, [portfolio, exchange, accountId, settleCcy]);
  const exchangeAvailable = maxAvailQ.data?.available;
  const available =
    exchangeAvailable !== undefined
      ? Number(exchangeAvailable)
      : balanceAvailable;
  const maxLots =
    available !== undefined && perLotSettle > 0
      ? Math.floor(available / perLotSettle)
      : 0;
  const setMax = () => {
    if (maxLots <= 0) return;
    setQtyInput(
      qtyUnit === 'lot'
        ? String(maxLots)
        : String(truncTo(maxLots * multiplier, 4)),
    );
  };
  /**
   * Over-limit check: only when the balance is known (bound) and a quote
   * exists; otherwise maxLots is always 0 and "not bound / no contract
   * selected" would be misreported as insufficient balance.
   */
  const qtyOverMax =
    available !== undefined && perLotSettle > 0 && lots > 0 && lots > maxLots;
  /**
   * Below the contract's minimum order size: stop it locally first rather
   * than waiting for the exchange to return MIN_SIZE_NOT_MET
   */
  const qtyBelowMin =
    minTradeCoin > 0 && coinQty > 0 && coinQty < minTradeCoin * (1 - 1e-9);
  /**
   * The purchasable limit is shown in the current size unit, matching the
   * input's basis
   */
  const maxBuyText =
    available === undefined || perLotSettle <= 0
      ? '—'
      : qtyUnit === 'lot'
        ? t('option-maxlots-contract', { maxLots })
        : `${fmtCoin(maxLots * multiplier)} ${asset}`;

  // —— Timed close selectable range [now, contract expiry]; out-of-range
  // values are clamped by DateTimePicker itself ——
  const closeAtMin = fmtInputValue(Date.now());
  const closeAtMax =
    expiryTs !== undefined ? fmtInputValue(expiryTs) : undefined;

  const dirWord = selection?.side === 'put' ? t('order-put') : t('order-call');
  // —— TP/SL strategies (GET /templates): pro takes mode ∈ {pro, all} ——
  const templatesQ = useTpslTemplates();

  // Data on this page that can fail independently is registered in the page
  // summary table: each keeps an in-place line + retry, and only when two or
  // more fail at once does a summary appear at the top (rules in
  // lib/load-errors.tsx)
  useReportLoadError('pro-account', t('option-account-info'), {
    isError: envError !== undefined,
    refetch: () => envError?.retry(),
  });
  useReportLoadError('pro-expiries', t('option-expiry'), expiriesQ);
  useReportLoadError('pro-chain', t('option-option-chain'), chainQ);
  useReportLoadError('pro-book', t('option-order-book'), bookQ);
  useReportLoadError('pro-tpsl', t('shell-tp-sl-strategies'), templatesQ);
  /**
   * On phones this block is just over 300 wide, and the detailed view's
   * per-leg execution details would wrap to two or three lines; from md up
   * both option panels return to wide columns (novice 520px column, pro 435px
   * cell), where the detailed view fits and isn't collapsed.
   * The breakpoint differs from the perps order column's (lg) for a reason:
   * there the narrowness comes from layout (small screens put "order panel +
   * book" side by side, leaving only 187px), here it comes purely from the
   * phone screen itself.
   */
  const baseTemplateOptions = useMemo(
    () => toTemplateOptions(templatesQ.data, 'option', 'pro'),
    [templatesQ.data],
  );
  const templateOptions = useMemo(
    () => withAdhocOption(baseTemplateOptions, adhoc?.template),
    [baseTemplateOptions, adhoc],
  );
  // Use the choice if it's still in the list (the strategy may have been
  // deleted / had its scope changed; a novice-only strategy carried from the
  // novice page doesn't apply here either), otherwise fall back to the
  // default
  const templateId =
    templateChoice && templateOptions.some((o) => o.id === templateChoice)
      ? templateChoice
      : (templateOptions.find((o) => o.isDefault)?.id ?? TEMPLATE_NONE_ID);
  const activeTemplate =
    templateOptions.find((o) => o.id === templateId) ?? TEMPLATE_NONE_OPTION;
  /**
   * Inputs for the trigger price preview (audit A9). The anchor is the
   * current order price (following best ask / best bid / mark price, or
   * custom), in the same unit as the price input — a coin fraction for
   * coin-margined, USD for USD-margined.
   * underlying/spot take the underlying index price returned with the option
   * chain (same basis as the server's fetchRefPrices); the panel doesn't
   * subscribe to perp, so legs with that source are honestly labeled
   * "下单时按实时行情计算" (Computed from live market data at order time)
   * rather than making up a number.
   */
  const tpslPreviewCtx: TpslPreviewCtx = {
    anchorPremium: priceNum || undefined,
    optionType: selection?.side === 'put' ? 'put' : 'call',
    refPrices: { underlying: spot || undefined, spot: spot || undefined },
    fmtPremium: (n) =>
      settle === 'coin' ? `${fmtCoin(n)} ${asset}` : `$${fmtUsd(n)}`,
    fmtUsd: (n) => `$${fmtUsd(n)}`,
    /**
     * The pro page's premium is the settlement currency price **per 1 unit
     * of the underlying** (costSettle = coinQty × estPrice, see above), so the
     * size on the same basis is the equivalent underlying coin amount, not
     * the contract count.
     */
    ...(coinQty > 0 ? { premiumSize: coinQty } : {}),
    fmtPnl: (n) => {
      const sign = n >= 0 ? '+' : '-';
      const abs = Math.abs(n);
      return settle === 'coin'
        ? `${sign}${fmtCoin(abs)} ${asset}`
        : `${sign}$${fmtUsd(abs)}`;
    },
  };
  /**
   * Near-expiry premium decay warning: not permanently on the panel and not
   * in the TP/SL form (at three-plus lines it would push the order area
   * down); instead it pops once, clearly, the moment **strike · direction is
   * chosen**.
   * The criterion looks only at contract expiry, not the chosen strategy: the
   * dialog fires before a strategy is chosen (the default is "不设" (None),
   * and "自定义…" (Custom…) opens a separate dialog after the contract is
   * chosen), so judging by strategy would make it either never pop or pop
   * halfway through the user filling in rules; the copy itself says "what
   * happens with a premium-triggered stop-loss", which is just in time for
   * someone who hasn't chosen a strategy yet.
   * Before that there's no specific contract on the page, and a popup would
   * be a warning with nowhere to land. It pops only once per expiry —
   * switching strikes within the same expiry doesn't re-pop, since decay
   * speed is determined by expiry, not strike.
   */
  const decayWarn = premiumDecayWarning(expiryTs);
  const [decayAlert, setDecayAlert] = useState<string | null>(null);
  const decayAlerted = useRef(new Set<string>());
  const hasSelection = selection !== null;
  useEffect(() => {
    if (!decayWarn || !hasSelection) return;
    const key = String(expiryTs ?? '');
    if (decayAlerted.current.has(key)) return;
    decayAlerted.current.add(key);
    setDecayAlert(decayWarn);
  }, [decayWarn, hasSelection, expiryTs]);

  // Order TTL has three states: a number entered = explicit value; checking
  // "不设" (None) on a path with a default = explicit null; otherwise left
  // empty = omitted (the server fills 3 minutes for market-limit orders, 30
  // minutes for plan orders)
  const ttlNum = Number(ttlInput) || 0;
  const ttlDesc =
    ttlNum > 0
      ? t('option-canceled-automatically-if-unfilled-after-ttlnum', {
          ttlNum,
          v1: ttlUnit === 'hour' ? t('option-hours') : t('option-minutes'),
        })
      : form.explicitNoTtl
        ? t('option-no-expiry-selected-remainder-rests-until')
        : form.effectiveTtlForDisplay !== undefined
          ? // When empty the server fills a default: the resting window must
            // be written as a visible number, otherwise users assume
            // "market = filled immediately or gone" / "a triggered plan order
            // rests forever"
            t(
              'option-leave-blank-default-effectivettlfordisplay-minutes-after',
              {
                effectiveTtlForDisplay: form.effectiveTtlForDisplay,
              },
            )
          : // The default state has no number to report, and a permanent line
            // "不填则不设有效期" (Leave empty for no TTL) under the input would
            // only repeat the title's meaning; moved into the label's ⓘ, to
            // open when needed
            undefined;
  const iv = quote ? `${truncFixed(Number(quote.markIv) * 100, 1)}%` : '—';
  /** Delta with its sweet-spot highlight and moneyness tag: tab row and small-screen summary */
  const deltaCell = quote?.greeks ? (
    <>
      <span className={isSweetDelta(quote) ? 'font-bold text-warning' : ''}>
        {truncFixed(Number(quote.greeks.delta), 2)}
      </span>
      {selectedMoneyness && selection && (
        // Hover on desktop, tap on touch (Hint): ITM / ATM / OTM are jargon
        // a first-time options user can't decode
        <Hint
          text={t(MONEYNESS_TIP[selectedMoneyness])}
          className={`ml-1 text-[11px] underline decoration-dotted underline-offset-2 ${moneynessClass(
            selectedMoneyness,
            selection.side,
            'text-muted-foreground',
          )}`}
        >
          {selectedMoneyness}
        </Hint>
      )}
    </>
  ) : (
    '—'
  );
  // —— Market strip (OptionStatStrip on phones, OptionStatScroller beside the
  // desktop tabs): order is the trader's glance
  // order — where the underlying is, what this contract costs, how it moved,
  // then the risk numbers ——
  const stats24h = useOption24hStats(
    exchange,
    quote?.ref.symbol ?? '',
    quote !== undefined,
  ).data;
  const fmtBaseQty = (v: string | undefined) => {
    const n = Number(v);
    return v !== undefined && Number.isFinite(n) ? truncFixed(n, 2) : '—';
  };
  const markNum = quote ? Number(quote.markPrice) : Number.NaN;
  const markLev = markLeverage(markNum, settle, spot);
  const change24h = stats24h?.change;
  const g = quote?.greeks;
  const phoneStats = [
    {
      key: 'index',
      label: t('option-summary-index'),
      value: spot > 0 ? fmtPrice(spot) : '—',
    },
    {
      key: 'mark',
      label: t('option-summary-mark-price'),
      value: Number.isFinite(markNum) ? fmtSettleAmt(markNum) : '—',
    },
    {
      key: 'change',
      label: t('option-stat-change-24h'),
      value:
        change24h === undefined ? (
          '—'
        ) : (
          <span className={change24h >= 0 ? 'text-up' : 'text-down'}>
            {change24h >= 0 ? '+' : ''}
            {truncFixed(change24h * 100, 2)}%
          </span>
        ),
    },
    { key: 'iv', label: t('option-stat-iv'), value: iv },
    {
      key: 'expiry',
      label: t('option-stat-expiry'),
      value: fmtCountdown(toExpiryMs),
    },
    {
      key: 'forward',
      label: t('option-stat-forward'),
      value: fwd !== undefined ? fmtPrice(fwd) : '—',
    },
    {
      key: 'oi',
      label: t('option-stat-oi', { ccy: asset }),
      value: fmtBaseQty(quote?.openInterest),
    },
    {
      key: 'vol',
      label: t('option-summary-volume-24h', { ccy: asset }),
      value: fmtBaseQty(quote?.volume24h),
    },
    { key: 'delta', label: 'Delta', value: deltaCell },
    {
      key: 'gamma',
      label: 'Gamma',
      value: g ? truncFixed(Number(g.gamma), 4) : '—',
    },
    {
      key: 'vega',
      label: 'Vega',
      value: g ? truncFixed(Number(g.vega), 1) : '—',
    },
    {
      key: 'theta',
      label: 'Theta',
      value: g ? truncFixed(Number(g.theta), 0) : '—',
    },
    {
      key: 'leverage',
      label: t('option-summary-leverage'),
      value: markLev !== undefined ? `${truncFixed(markLev, 2)}x` : '—',
    },
  ];
  /**
   * Leverage ≈ notional / premium: a coin-margined quote is "premium as a
   * fraction of notional"; USD-margined converts with the index price
   */
  // Based on priceNum rather than estPrice: this line sits next to "已选合约"
  // (Selected contract) in the left column and states a **contract
  // property** (notional/premium ratio at the current quote), independent of
  // which order type this order uses — following estPrice would needlessly
  // turn it into "—" under plan-market
  const leverage =
    priceNum > 0
      ? settle === 'coin'
        ? 1 / priceNum
        : spot > 0
          ? spot / priceNum
          : undefined
      : undefined;

  // —— Ordering (POST /options/pro-orders): submitted after confirmation ——
  // Plan orders: not placed immediately once set; the server stores a
  // conditional order and the engine places it when the price is reached;
  // Timed close: a conditional order stored with the order; the engine
  // closes at the set time
  const entryTriggerOn = form.isPlan && Number(triggerPrice) > 0;
  /**
   * Plan order tab selected but no trigger price entered → block submission:
   * with priceOption present and entryTrigger absent, the server **accepts it
   * as is** and it becomes a plain limit order placed immediately. The user
   * thinks they set a plan order while it's actually already on the book —
   * far more dangerous than an error.
   */
  const planTriggerMissing = form.isPlan && !entryTriggerOn;
  /**
   * The read-back line under the plan order button (#794): combines the
   * trigger condition, execution price and TTL into one sentence, so the
   * user can check "what order exactly is being placed" before clicking. This
   * line used to say only "确认后不会立即下单" (Won't be placed immediately
   * after confirming), correcting the button's "买入 N 张" (Buy N contracts)
   * in small print; once the button uses the plan order wording, this line
   * should read back the parameters instead of explaining the button again.
   *
   * "触及" (Reaches) isn't written as ≥ / ≤: the direction is set by the
   * server from the reference price at creation (risesTo/fallsTo in
   * conditional-orders), and the market the frontend reads right now may
   * differ from the server's tick, so a hard-coded direction could say the
   * opposite to the user's face. The TTL reads the **effective value**
   * (reporting the server default of 30 minutes when left empty).
   */
  const planReadback = entryTriggerOn
    ? t('option-when-source-reaches-v1-triggerprice-buy', {
        source: entrySourceLabel(form.triggerSource),
        v1: isPremiumAxisSource(form.triggerSource) ? '' : '$',
        triggerPrice,
        execPrice: planPriceLabel(priceMode === 'custom' ? 'ask' : priceMode),
        ttl:
          form.explicitTtl !== undefined && ttlUnit === 'hour'
            ? t('positions-hr-h', { hr: form.explicitTtl / 60 })
            : form.effectiveTtlForDisplay !== undefined
              ? t('positions-min-min', { min: form.effectiveTtlForDisplay })
              : t('tpsl-none'),
      })
    : undefined;
  const closeAtTs =
    form.usesCloseAt && closeAt ? parseInputValue(closeAt) : undefined;
  const ttlMinutes = form.explicitTtl;
  const maskedKey = tradeAccount?.apiKeyMasked;
  /**
   * Contracts sent upstream: the coin input converted by the multiplier,
   * trimmed to 4 decimals to prevent floating-point tails
   */
  const lotsStr = String(Math.round(lots * 1e4) / 1e4);
  const orderM = usePlaceProOrder();
  /**
   * Trade note draft (#1983), per account + underlying — the same slot as
   * the novice page (see tradeNoteDraftKey).
   *
   * Not sent with an entry-trigger plan order: that one is only scheduled,
   * there's no order row to hang the note on until it fires, and the server
   * answers `noteSaved: false` every time. Rather than let the user write a
   * reason that is certain to be dropped, the entry row says so up front and
   * the draft stays for the next immediate order (once the plan fires, the
   * note is added on the order in the orders table)
   */
  const noteDraft = useOrderNoteDraft(
    tradeNoteDraftKey('option', accountId ?? exchange, asset),
  );
  const noteSent = form.isPlan ? undefined : noteDraft.doc;
  /**
   * Idempotency key: **a new one is generated each time the confirmation
   * dialog opens**, and network retries of the same submission reuse it; it's
   * also renewed after a deterministic rejection (#582, see
   * useProOrderIdempotencyKey). Without renewing, "change parameters and
   * place another order" would get the previous order's ack (the server
   * returns 409 "冲突" (Conflict) by request digest).
   */
  const idem = useProOrderIdempotencyKey();
  const openConfirm = () => {
    idem.renew();
    form.setCancelConflicts(false);
    setConfirmOpen(true);
  };
  // The order the panel highlights after "查看当前委托" (View current
  // orders) navigates; closeConfirm resets orderM.data, so the exchange
  // order ID is saved at the moment of navigation
  const [highlightOrderId, setHighlightOrderId] = useState<string>();
  const closeConfirm = () => {
    // After success the size returns to default (#388, the same rule as the
    // perps page clearing size after success): size is the riskiest field,
    // and leaving it means "one more click" repeats the order at the same
    // size. Only the size is cleared — contract, price mode, limit price and
    // strategy stay, so consecutive batch orders don't need re-entry. Not
    // cleared on failure/cancel, so the user can edit and retry directly.
    if (orderM.isSuccess) {
      setQtyInput(null);
      setQtyUnit('coin');
    }
    setConfirmOpen(false);
    orderM.reset();
  };
  // —— STP cross pre-check (hint layer): only a sell on the same contract
  // priced ≤ this order's buy price would match and trigger self-trade
  // prevention; a far-priced TP sell order shouldn't be flagged. The local
  // panel doesn't include orders placed from other clients, so this is only a
  // hint; actual clearing and per-order acks follow the server.
  const openOrdersQ = useOptionOpenOrders();
  const crossingOrders = useSelfCrossOrders(
    openOrdersQ.data?.orders,
    quote?.ref.symbol,
    priceNum,
  );
  const viewPlacedOrder = () => {
    const data = orderM.data;
    setHighlightOrderId(
      data && !('scheduled' in data) ? data.exchangeOrderId : undefined,
    );
    closeConfirm();
    scrollToOptionActivity();
  };
  const submitOrder = () => {
    // planTriggerMissing is also checked here: the disabled button is the
    // hint layer, and the real fallback is at this submit step
    if (
      !quote ||
      expiryTs === undefined ||
      orderM.isPending ||
      planTriggerMissing
    )
      return;
    // form.isPlan without a trigger never gets here (planTriggerMissing)
    const note = form.isPlan ? undefined : noteDraft.take();
    orderM.mutate(
      {
        req: {
          ...form.buildRequest({
            exchange,
            underlying: asset,
            settle,
            expiryTs,
            symbol: quote.ref.symbol,
            quantity: lotsStr,
            ...(templateId !== TEMPLATE_NONE_ID ? { templateId } : {}),
            ...(closeAtTs !== undefined ? { closeAtTs } : {}),
          }),
          // Sent to the exchange's currently selected order account (#830)
          accountId,
          // Not part of the idempotency digest (the server takes it off
          // first), so editing the note between a timeout and its retry
          // can't turn the retry into a second order
          ...note?.fields,
        },
        idempotencyKey: idem.key,
      },
      {
        onError: idem.onSubmitError,
        ...(note ? { onSuccess: note.accepted } : {}),
      },
    );
  };

  const switchAsset = (a: OptionUnderlying) => {
    if (a === asset) return;
    setAsset(a);
    setExpiryChoice(null);
    setSelection(null);
    // Size goes back to following the minimum order size: BTC's 0.1 carried
    // over to XRP (min 1000) is meaningless
    setQtyInput(null);
  };

  // A selectable side's display cell in the strike selection table
  const sideCell = (r: StrikeRow, side: Side) => {
    const q = side === 'call' ? r.call : r.put;
    const m =
      fwd !== undefined
        ? moneyness(r.strike, side, fwd, atmStrikes)
        : undefined;
    const mClass = moneynessClass(m, side);
    const sweet = isSweetDelta(q);
    const deltaClass = sweet
      ? 'text-warning font-semibold'
      : 'text-muted-foreground';
    const active = selection?.strike === r.strike && selection.side === side;
    return (
      <button
        type='button'
        disabled={!q}
        onClick={() => {
          setSelection({ strike: r.strike, side });
          setStrikeOpen(false);
        }}
        // The selected state uses bg-border to override the ITM background
        // (both are background colors and class order can't decide between
        // them, so they must be mutually exclusive)
        className={`flex items-center gap-2 px-3 py-2 disabled:opacity-30 ${
          side === 'call' ? 'justify-end' : 'justify-start'
        } ${
          active
            ? 'bg-border'
            : m === 'ITM'
              ? side === 'call'
                ? 'bg-up-muted/20 hover:bg-secondary/50'
                : 'bg-down-muted/20 hover:bg-secondary/50'
              : 'hover:bg-secondary/50'
        }`}
      >
        {side === 'call' ? (
          <>
            <span className={deltaClass}>{fmtDelta(q)}</span>
            <span className={mClass}>{m ?? '—'}</span>
          </>
        ) : (
          <>
            <span className={mClass}>{m ?? '—'}</span>
            <span className={deltaClass}>{fmtDelta(q)}</span>
          </>
        )}
      </button>
    );
  };

  return (
    <div>
      {/* Sub-header: novice/pro segments + market data + exchange */}
      <div className='border-input border-b'>
        <div className='mx-auto flex max-w-360 items-center gap-2 px-4 py-3 md:gap-4 md:px-6'>
          <div className='flex rounded-lg border border-input bg-card p-0.75'>
            <button
              type='button'
              onClick={() => navigate('/options')}
              className='tap-h whitespace-nowrap rounded-md px-3.5 py-1.75 text-[13px] text-muted-foreground hover:text-foreground md:px-4.5'
            >
              {t('option-quick')}
            </button>
            <button
              type='button'
              className='tap-h whitespace-nowrap rounded-md bg-primary px-3.5 py-1.75 font-bold text-[13px] text-primary-foreground md:px-4.5'
            >
              {t('option-pro')}
            </button>
          </div>
          <div className='ml-auto flex shrink-0 items-center gap-1.5 text-xs md:gap-2'>
            <span className='hidden text-muted-foreground md:inline'>
              {t('perp-trading-venue')}
            </span>
            <Select
              value={encodeTradeTarget(exchange, accountId)}
              onValueChange={switchTarget}
            >
              <SelectTrigger className='gap-1 px-2 py-1 font-semibold text-[11px] md:gap-2 md:px-3 md:py-1.5 md:text-[13px]'>
                {/* Self-rendered rather than <SelectValue />: small screens
                    show only the exchange name (with the account name or masked
                    key it would squeeze with the novice/pro segments onto two
                    lines), while the dropdown list still has the full item text */}
                <span className='md:hidden'>{exMeta.name}</span>
                <span className='hidden md:inline'>
                  {targetLabel(exMeta.id, exMeta.name)}
                </span>
              </SelectTrigger>
              <SelectContent align='end'>
                {tradeTargets.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {simulated ? (
              <span className='shrink-0 rounded-md border border-warning/40 px-1.5 py-0.75 font-semibold text-[10px] text-warning md:px-2'>
                {t('shell-demo')}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className='mx-auto max-w-360 px-4 py-4 md:px-6 md:py-5'>
        {/* Summary bar when multiple sections fail at once (not shown for a
            single failure; just the in-place line) */}
        <PageLoadAlert className='mb-3 md:mb-4' />
        {/* Large-screen columns: a 6-column grid, the left 4 columns for
            contract selection and market data (underlying / expiry / strike /
            book / Greeks), the right 2 for the order form (order type / order
            price / size / advanced / buy). Below lg it stays a single-column
            flow — market data with market data, form with form, no longer
            interleaved (Greeks sit on the book / chart tab row). */}
        <div className='lg:grid lg:grid-cols-6 lg:items-start lg:gap-6'>
          <div className='lg:col-span-4'>
            {/* Underlying (searchable dropdown) + settlement type */}
            <div className='mb-4 flex flex-wrap items-end gap-x-4 gap-y-3'>
              <div>
                <FieldLabel>{t('option-underlying')}</FieldLabel>
                <Popover open={underlyingOpen} onOpenChange={setUnderlyingOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type='button'
                      className='flex h-9 w-44 items-center justify-between rounded-md border border-input bg-card px-3.5 text-left hover:border-primary'
                    >
                      <span className='font-bold font-mono text-[13px]'>
                        {asset}
                      </span>
                      <span className='flex items-center gap-2 text-[11px] text-muted-foreground'>
                        {underMeta.name}
                        <ChevronDown size={14} className='text-faint' />
                      </span>
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align='start'
                    className='w-(--radix-popover-trigger-width) p-0'
                  >
                    <Command>
                      <CommandInput
                        placeholder={t('option-search-underlyings')}
                      />
                      <CommandList>
                        <CommandEmpty>
                          {t('option-no-matching-underlying')}
                        </CommandEmpty>
                        {underlyings.map((u) => (
                          <CommandItem
                            key={u.symbol}
                            value={`${u.symbol} ${u.name}`}
                            onSelect={() => {
                              switchAsset(u.symbol);
                              setUnderlyingOpen(false);
                            }}
                            className={`justify-between font-mono ${
                              u.symbol === asset
                                ? 'font-semibold text-primary'
                                : ''
                            }`}
                          >
                            <span>{u.symbol}</span>
                            <span className='font-sans text-[11px] text-muted-foreground'>
                              {u.name}
                            </span>
                          </CommandItem>
                        ))}
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
              </div>
              <div>
                <FieldLabel
                  tip={
                    <>
                      {t(
                        'option-same-underlying-expiry-two-separate-contract',
                        { v0: usdSettleCcy(exchange) },
                      )}
                      {!underMeta.settles.includes('coin') && (
                        <span className='mt-1.5 block'>
                          {t(
                            'option-asset-options-exchange-usd-margined-usdccy',
                            {
                              asset,
                              exchange: exMeta.name,
                              usdCcy: usdSettleCcy(exchange),
                            },
                          )}
                        </span>
                      )}
                    </>
                  }
                >
                  {t('option-margin-basis')}
                </FieldLabel>
                {/*
                 * Both cells are always present: a settlement type the
                 * underlying doesn't support is **grayed out and unclickable**
                 * rather than hidden. Deribit's SOL / XRP / HYPE are
                 * USD-margined only, and with just one static label left users
                 * can't tell "this underlying has no coin-margined" from "the
                 * page didn't implement it"; graying out + a sentence in the ⓘ
                 * above explains why. The selected item is set by settle's
                 * narrowing logic (USDC when only USD-margined remains).
                 */}
                {/* Fixed h-9 like the underlying picker beside it: tap-h on the
                    cells used to stretch them to 40px on touch screens,
                    making this 48px against the picker's 36 on iPad /
                    iPhone. The whole 36px pill is the target; the cells
                    split it, so no per-cell floor is needed. */}
                <div className='flex h-9 w-fit rounded-lg border border-input bg-card p-0.75'>
                  {(['coin', 'usd'] as const).map((s) => {
                    const listed = underMeta.settles.includes(s);
                    return (
                      <button
                        key={s}
                        type='button'
                        disabled={!listed}
                        onClick={() => switchSettle(s)}
                        className={`flex items-center rounded-md px-4 text-[13px] disabled:cursor-not-allowed disabled:opacity-40 ${
                          settle === s
                            ? 'bg-accent font-bold text-primary'
                            : 'text-muted-foreground enabled:hover:text-foreground'
                        }`}
                      >
                        {settleLabel(exchange, s)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Expiry + strike · direction */}
            <div className='grid gap-4 md:grid-cols-2'>
              <div>
                <div className='flex items-center justify-between'>
                  <FieldLabel
                    required
                    tip={t('option-options-expire-08-00-utc')}
                  >
                    {t('option-expiry')}
                  </FieldLabel>
                  <span className='mb-1.5 text-muted-foreground text-xs'>
                    {tNodes('option-v0-until-exercise', {
                      v0: expiriesPending ? (
                        <Skel className='h-3 w-24' />
                      ) : (
                        <span className='font-mono font-semibold'>
                          {fmtCountdown(toExpiryMs)}
                        </span>
                      ),
                    })}
                  </span>
                </div>
                <Popover open={expiryOpen} onOpenChange={setExpiryOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type='button'
                      className='flex w-full items-center justify-between rounded-md border border-input bg-card px-3.5 py-2.75 text-left hover:border-primary'
                    >
                      {expiriesPending ? (
                        <Skel className='h-4 w-24' />
                      ) : (
                        <span className='font-mono font-semibold text-sm'>
                          {expiryTs !== undefined
                            ? bjDate(expiryTs)
                            : t('option-pick-expiry')}
                        </span>
                      )}
                      <span className='flex items-center gap-2 text-[11px] text-muted-foreground'>
                        {expiriesPending ? (
                          <Skel className='h-3 w-10' />
                        ) : (
                          expiryTs !== undefined &&
                          `${fmtDaysAfter(expiryTs)} · ${fmtExpiryMoment(expiryTs)}`
                        )}
                        <ChevronDown size={14} className='text-faint' />
                      </span>
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align='start'
                    className='w-(--radix-popover-trigger-width) p-0'
                  >
                    <Command>
                      <CommandInput placeholder={t('option-search-expiries')} />
                      <CommandList>
                        <CommandEmpty>
                          {envError || expiriesQ.isError
                            ? t('shell-unavailable-right-now')
                            : expiriesQ.isPending
                              ? t('option-loading-expiries')
                              : t('option-no-matching-expiry')}
                        </CommandEmpty>
                        {expiries.map((ts) => {
                          const dLabel = fmtDaysAfter(ts);
                          return (
                            <CommandItem
                              key={ts}
                              value={`${bjDate(ts)} ${dLabel}`}
                              onSelect={() => pickExpiry(ts)}
                              className={`justify-between font-mono ${
                                ts === expiryTs
                                  ? 'font-semibold text-primary'
                                  : ''
                              }`}
                            >
                              <span>{bjDate(ts)}</span>
                              <span className='text-[11px] text-muted-foreground'>
                                {dLabel}
                              </span>
                            </CommandItem>
                          );
                        })}
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
                <div className='mt-2 flex flex-wrap gap-1.5 font-mono text-xs'>
                  {envError && (
                    <LoadErrorLine className='py-1' onRetry={envError.retry} />
                  )}
                  {!envError && expiriesQ.isError && (
                    <LoadErrorLine
                      className='py-1'
                      onRetry={() => void expiriesQ.refetch()}
                    />
                  )}
                  {/* Quick pick placeholders: rendered at the full count, so
                      this row doesn't push the content below down after
                      loading */}
                  {expiriesPending &&
                    Array.from({ length: QUICK_EXPIRY_COUNT }, (_, i) => (
                      <Skel
                        // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length skeleton placeholders, replaced wholesale by the real list once rendered
                        key={i}
                        className='h-6.5 w-12'
                      />
                    ))}
                  {expiries.slice(0, QUICK_EXPIRY_COUNT).map((ts) => {
                    const d = daysAfter(ts);
                    return (
                      <button
                        key={ts}
                        type='button'
                        onClick={() => pickExpiry(ts)}
                        className={`tap-h rounded-[5px] border px-2.5 py-1 ${
                          ts === expiryTs
                            ? 'border-primary bg-accent text-primary'
                            : 'border-input text-muted-foreground hover:border-primary'
                        }`}
                      >
                        {d <= 0 ? t('option-today') : t('option-d-d', { d })}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className='flex items-center justify-between'>
                  <FieldLabel
                    required
                    tip={t('option-v0-v1-sweet-spot-highlighted-premium', {
                      v0: SWEET_DELTA[0],
                      v1: SWEET_DELTA[1],
                    })}
                  >
                    {t('option-strike-side')}
                  </FieldLabel>
                  <span className='mb-1.5 text-muted-foreground text-xs'>
                    {tNodes('option-forward-v0', {
                      v0: strikePending ? (
                        <Skel className='h-3 w-16' />
                      ) : (
                        <span className='font-mono font-semibold text-down'>
                          {fwd !== undefined ? fmtPrice(fwd) : '—'}
                        </span>
                      ),
                    })}
                  </span>
                </div>
                <Popover
                  open={strikeOpen}
                  // modal: locks background scrolling while open, so the
                  // popover doesn't scroll with the trigger under the sticky
                  // header
                  modal
                  onOpenChange={(open) => {
                    // Recompute the centered position on every reopen
                    if (open) strikeCentered.current = false;
                    setStrikeOpen(open);
                  }}
                >
                  <PopoverTrigger asChild>
                    <button
                      type='button'
                      className='flex w-full items-center justify-between rounded-md border border-input bg-card px-3.5 py-2.75 text-left hover:border-primary'
                    >
                      {strikePending ? (
                        <Skel className='h-4 w-40' />
                      ) : selection ? (
                        <span className='font-mono font-semibold text-sm'>
                          {fmtInt(selection.strike)}
                          <span
                            className={`ml-2 ${selection.side === 'call' ? 'text-up' : 'text-down'}`}
                          >
                            {tNodes('option-buy-v0', {
                              v0: selection.side === 'call' ? 'Call' : 'Put',
                            })}
                          </span>
                          <span
                            className={`ml-2 font-normal text-[11px] ${
                              isSweetDelta(quote)
                                ? 'font-semibold text-warning'
                                : 'text-muted-foreground'
                            }`}
                          >
                            {fmtDelta(quote)}
                          </span>
                          <span
                            className={`ml-1.5 text-[11px] ${moneynessClass(
                              selectedMoneyness,
                              selection.side,
                              'text-muted-foreground',
                            )}`}
                          >
                            {selectedMoneyness ?? '—'}
                          </span>
                        </span>
                      ) : (
                        <span className='text-faint text-sm'>
                          {t('option-pick-strike-side')}
                        </span>
                      )}
                      <ChevronDown size={14} className='text-faint' />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align='start'
                    className='w-(--radix-popover-trigger-width) p-0'
                  >
                    <div
                      ref={centerStrikeList}
                      // relative: makes rows' offsetTop relative to this
                      // scroll container
                      className='relative max-h-80 overflow-y-auto font-mono text-xs'
                    >
                      {/* The header scrolls along (sticky at the top): left
                      outside the container, the scrollbar width would offset
                      it a few pixels from the columns below.
                      Alignment matches the cells below: Call right-aligned,
                      Put left-aligned, both toward the strike column */}
                      <div
                        data-strike-head
                        className='sticky top-0 z-10 grid grid-cols-[1fr_110px_1fr] border-border border-b bg-popover py-2 font-sans text-xs'
                      >
                        <span className='px-3 text-right font-semibold text-up'>
                          {t('option-buy-call-arrow')}
                        </span>
                        <span className='text-center text-muted-foreground'>
                          {t('option-strike')}
                        </span>
                        <span className='px-3 text-left font-semibold text-down'>
                          {t('option-buy-put-arrow')}
                        </span>
                      </div>
                      {/* The keep-the-chain branch: a failure must still be
                          stated **in place**, just without taking over the
                          whole table. Mutually exclusive with the
                          replace-the-block branch above (which carries its
                          own line) */}
                      {chainQ.isError && !chainBlank ? (
                        <div className='border-border/50 border-b py-1.5 text-center'>
                          <LoadErrorLine
                            label={t(
                              'option-option-chain-unavailable-right-now',
                            )}
                            onRetry={() => void chainQ.refetch()}
                          />
                        </div>
                      ) : null}
                      {/*
                        REST being down **doesn't necessarily** mean replacing
                        the whole chain: quotes come over WS, an already
                        established connection unaffected by whether the REST
                        path is alive. Measured on both exchanges: they push
                        nearly constantly like a heartbeat (#335), so wiping it
                        would erase a chain of 100% live quotes. Criterion in
                        lib/market-live.
                        The keep branch adds an in-place error line at the top
                        of the table (chainErrorLine below); the "there's
                        always an in-place line" rule isn't waived just because
                        the chain is still there.
                      */}
                      {chainBlank ? (
                        <div className='py-6 text-center'>
                          <LoadErrorLine
                            label={t(
                              'option-option-chain-unavailable-right-now',
                            )}
                            onRetry={() => void chainQ.refetch()}
                          />
                        </div>
                      ) : strikePending ? (
                        /* Skeleton rows: same grid and row height as real rows,
                           so the list doesn't jump when the chain arrives and
                           the centering anchor still works */
                        Array.from({ length: 8 }, (_, i) => (
                          <div
                            // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length skeleton placeholders, replaced wholesale by the real list once rendered
                            key={i}
                            className='grid grid-cols-[1fr_110px_1fr] items-center border-border/50 border-b px-3 py-2.5 last:border-b-0'
                          >
                            <Skel className='h-3 w-14 justify-self-end' />
                            <Skel className='h-3 w-12 justify-self-center' />
                            <Skel className='h-3 w-14 justify-self-start' />
                          </div>
                        ))
                      ) : rows.length === 0 ? (
                        <div className='py-6 text-center font-sans text-muted-foreground text-xs'>
                          {t('option-no-tradable-strike-expiry')}
                        </div>
                      ) : (
                        rows.map((r, i) => {
                          // The forward price divider row goes before the
                          // first strike above the forward price
                          const showFwd =
                            fwd !== undefined &&
                            r.strike > fwd &&
                            (i === 0 || rows[i - 1]!.strike <= fwd);
                          return (
                            <div
                              key={r.strike}
                              // Centering anchor: the chosen strike if any,
                              // otherwise the forward price row
                              data-strike-anchor={
                                (
                                  strikeAnchor !== undefined
                                    ? r.strike === strikeAnchor
                                    : showFwd
                                )
                                  ? ''
                                  : undefined
                              }
                            >
                              {showFwd && (
                                <div className='flex items-center gap-2 px-3 py-1 text-[11px] text-muted-foreground'>
                                  {tNodes('option-v0-forward-v1-v2', {
                                    v0: (
                                      <span className='h-px flex-1 bg-border' />
                                    ),
                                    v1: fmtPrice(fwd),
                                    v2: (
                                      <span className='h-px flex-1 bg-border' />
                                    ),
                                  })}
                                </div>
                              )}
                              <div className='grid grid-cols-[1fr_110px_1fr] border-border/50 border-b last:border-b-0'>
                                {sideCell(r, 'call')}
                                <span
                                  className={`self-center text-center font-semibold ${
                                    atmStrikes.has(r.strike)
                                      ? 'text-primary'
                                      : 'text-foreground'
                                  }`}
                                >
                                  {fmtInt(r.strike)}
                                </span>
                                {sideCell(r, 'put')}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
                <div className='mt-2 text-muted-foreground text-xs'>
                  {tNodes('option-leverage-v0-v1-selected-v2', {
                    v0: strikePending ? (
                      <Skel className='h-3 w-10' />
                    ) : (
                      <span className='font-mono'>
                        {leverage !== undefined && quote
                          ? `~${truncTo(leverage, 0)}x`
                          : '—'}
                      </span>
                    ),
                    v1: <span className='mx-1.5 text-faint'>·</span>,
                    v2: strikePending ? (
                      <Skel className='h-3 w-36' />
                    ) : (
                      <span className='font-mono'>
                        {quote ? quote.ref.symbol : '—'}
                      </span>
                    ),
                  })}
                </div>
              </div>
            </div>

            {/* Order book / chart tabs (#1369): the chart shares the book's
                card instead of getting its own block — a block under the
                strike table pushed the book (where order prices are picked)
                below the fold on a 1440×900 screen. Defaults to the book and
                remembers the last tab; picking a contract never flips it.
                Book / chart (Greeks inline on its tab row) only shows once strike · direction is
                picked: before that they were a card of "—" placeholders that
                pushed the order form's context further down for nothing */}
            {selection && (
              <div className='mt-4 overflow-hidden rounded-lg border border-input bg-card'>
                {narrow && chartSheet && quote && (
                  <OptionChartSheet
                    title={quote.ref.symbol}
                    onClose={() => setChartSheet(false)}
                    onTrade={tradeFromChart}
                  >
                    <OptionMarketSummary
                      exchange={exchange}
                      quote={quote}
                      asset={asset}
                      settle={settle}
                      spot={spot}
                      iv={iv}
                      delta={deltaCell}
                      fmtSettle={fmtSettleAmt}
                      basis={candleBasis}
                      priceSelect={
                        <OptionCandlePriceSelect
                          exchange={exchange}
                          className='-ml-1 h-auto border-0 bg-transparent px-1 py-0.5 text-[11px] [&_svg]:size-3'
                        />
                      }
                    />
                    <OptionChartPanel
                      priceSelectOutside
                      exchange={exchange}
                      simulated={simulated}
                      symbol={quote.ref.symbol}
                      fallbackTick={fallbackPriceStep(
                        settle === 'usd' ? 'USD' : 'coin',
                      )}
                      // Fills the sheet down to its Trade footer; 300px floor
                      // so an unfolded summary on a short phone can't crush
                      // it (the sheet body scrolls instead)
                      className='flex min-h-0 flex-1 flex-col'
                      heightClass='min-h-[300px] flex-1'
                    />
                  </OptionChartSheet>
                )}
                {/* Phones: a sideways-scrolling strip of market data in
                    place of the tabs, the candlestick at its end opening the
                    full-screen chart (which carries the full summary) */}
                {narrow ? (
                  <OptionStatStrip
                    stats={phoneStats}
                    onOpenChart={() => setChartSheet(true)}
                  />
                ) : (
                  /* Tabs on the left, Greeks inline on the right of the same
                      row: a separate Greeks block under the card cost a whole
                      section of height for five numbers */
                  <div className='flex items-center border-border border-b pr-1.5'>
                    <div
                      role='tablist'
                      aria-label={t('option-book-chart-tabs')}
                      className='flex shrink-0 items-center gap-1 px-1.5'
                    >
                      {(
                        [
                          ['book', t('option-order-book')],
                          ['chart', t('option-basic-chart')],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type='button'
                          role='tab'
                          aria-selected={inlineTab === id}
                          onClick={() =>
                            // Phones: the chart opens full screen, the card
                            // keeps the book (where order prices are picked)
                            narrow && id === 'chart'
                              ? setChartSheet(true)
                              : setBookTab(id)
                          }
                          className={`-mb-px border-b-2 px-3 py-2 text-[13px] transition-colors ${
                            inlineTab === id
                              ? 'border-primary font-semibold text-primary'
                              : 'border-transparent text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {/* The phone strip's numbers, a gap after the tabs,
                        scrolling sideways with ‹ › */}
                    <OptionStatScroller
                      stats={phoneStats}
                      className='ml-6 flex-1'
                    />
                  </div>
                )}
                {/* Kept mounted once opened (OptionChartTab): switching to
                    the book used to destroy the chart's indicators and
                    drawings */}
                <OptionChartTab active={inlineTab === 'chart'}>
                  <OptionChartPanel
                    exchange={exchange}
                    simulated={simulated}
                    symbol={quote?.ref.symbol}
                    fallbackTick={fallbackPriceStep(
                      settle === 'usd' ? 'USD' : 'coin',
                    )}
                  />
                </OptionChartTab>
                {inlineTab !== 'chart' && (
                  /* Order book: the BOOK_DEPTH bid/ask levels nearest the last
                price + mark price */
                  <div className='grid grid-cols-[1fr_auto_1fr] gap-3 px-3.5 py-3 md:gap-6 md:px-5'>
                    <div className='border-up border-l-2 pl-2.5'>
                      {/* ~320px small screens can't fit the parenthetical note, so
                    it's hidden until sm */}
                      <div className='mb-1 whitespace-nowrap text-[11px] text-muted-foreground'>
                        {tNodes('option-bids-v0', {
                          v0: (
                            <span className='hidden sm:inline'>
                              {t('option-price-size-contracts')}
                            </span>
                          ),
                        })}
                      </div>
                      {bookPending ? (
                        <BookSideSkeleton />
                      ) : quote ? (
                        <BookSide
                          levels={bids}
                          lotOf={lotOf}
                          side='bid'
                          onPick={(px, i) => pickBookPrice(px, i, 'bid')}
                        />
                      ) : (
                        <div className='font-mono text-faint text-xs'>—</div>
                      )}
                    </div>
                    <div className='border-border border-l-2 pl-2.5 text-center'>
                      <div className='mb-1 text-[11px] text-muted-foreground'>
                        {tNodes('option-mark-price-settleccy', { settleCcy })}
                      </div>
                      <ActionHint text={t('option-used-order-price-mark')}>
                        <button
                          type='button'
                          disabled={!quote}
                          onClick={() => setPriceMode('mark')}
                          className='tap-h w-full rounded-sm px-1 py-0.5 enabled:hover:bg-secondary/60'
                        >
                          <div className='font-mono font-semibold text-sm'>
                            {markPending ? (
                              <Skel className='h-4 w-16' />
                            ) : quote ? (
                              fmtCoin(Number(quote.markPrice))
                            ) : (
                              '—'
                            )}
                          </div>
                          <div className='font-mono text-[11px] text-faint'>
                            {markPending ? (
                              <Skel className='h-3 w-14' />
                            ) : quote && settle === 'coin' && spot > 0 ? (
                              // A USD-margined mark price is already USD; converting
                              // again gives the same number, so it's not shown twice
                              `≈ $${fmtUsd(Number(quote.markPrice) * spot)}`
                            ) : (
                              ''
                            )}
                          </div>
                        </button>
                      </ActionHint>
                      {bookQ.isError && (
                        <LoadErrorLine
                          className='mt-1 text-[10px]'
                          onRetry={() => void bookQ.refetch()}
                        />
                      )}
                    </div>
                    <div className='border-down border-l-2 pl-2.5'>
                      <div className='mb-1 whitespace-nowrap text-[11px] text-muted-foreground'>
                        {tNodes('option-asks-v0', {
                          v0: (
                            <span className='hidden sm:inline'>
                              {t('option-price-size-contracts')}
                            </span>
                          ),
                        })}
                      </div>
                      {bookPending ? (
                        <BookSideSkeleton />
                      ) : quote ? (
                        <BookSide
                          levels={asks}
                          lotOf={lotOf}
                          side='ask'
                          onPick={(px, i) => pickBookPrice(px, i, 'ask')}
                        />
                      ) : (
                        <div className='font-mono text-faint text-xs'>—</div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Right column (from lg): the whole order form */}
          <div ref={orderFormRef} className='mt-4 lg:col-span-2 lg:mt-0'>
            {/* Order type: four separate tabs (advanced limit = limit + time
                in force, not a separate orderType) */}
            <OrderTypeTabs value={form.tab} onChange={form.switchTab} />

            {/* Plan order: four trigger sources + trigger price + execution
                price ("入场触发价" (Entry trigger price) promoted from the
                shared grid to a tab) */}
            {form.isPlan && (
              <div className='mt-4'>
                <PlanTriggerFields
                  source={form.triggerSource}
                  onSourceChange={form.setTriggerSource}
                  price={triggerPrice}
                  onPriceChange={(v) => {
                    if (PRICE_INPUT_RE.test(v) || QTY_INPUT_RE.test(v))
                      form.setTriggerPrice(v);
                  }}
                  // "自定义" (Custom) can only be a leftover from another tab
                  // (switching tabs resets, and picking from the book only
                  // switches tiers); falling back to the best ask is just for
                  // type narrowing, not a business branch
                  priceMode={priceMode === 'custom' ? 'ask' : priceMode}
                  onPriceModeChange={setPriceMode}
                  priceUnitLabel={
                    isPremiumAxisSource(form.triggerSource) ? settleCcy : 'USD'
                  }
                  placeholder={
                    isPremiumAxisSource(form.triggerSource)
                      ? t('option-buy-when-premium-reaches-price')
                      : t('option-buy-when-asset-reaches-price', { asset })
                  }
                  boxClassName={FIELD_BOX_CLS}
                  selectClassName={PREFIX_SELECT_CLS}
                  inputClassName='w-full bg-transparent font-mono text-sm outline-none placeholder:font-sans placeholder:text-xs placeholder:text-faint'
                />
              </div>
            )}

            {/* Order price + order size (the lg right column's width goes back
            to single-column layout; the paired layout appears only in the md
            single-column flow).
            Market forms have no order price field, just a reference card +
            size: then they're not side by side, otherwise the size would be
            squeezed to half width with the right half empty. Plan orders don't
            show the order price cell (#793): the price tier is chosen in
            "执行价格" (Execution price) above, and the number is taken only at
            trigger time; showing the current price in an editable box would
            only be read as "I'll buy at this price", so only the size cell
            remains */}
            <div
              className={`mt-4 grid gap-4 lg:grid-cols-1 ${
                form.usesPriceOption && !form.isPlan ? 'md:grid-cols-2' : ''
              }`}
            >
              {!form.isPlan && (
                <PriceFields
                  usesPriceOption={form.usesPriceOption}
                  settleCcy={settleCcy}
                  priceMode={priceMode}
                  onPriceModeChange={setPriceMode}
                  priceStr={priceStr}
                  onCustomPriceChange={setCustomPrice}
                  placeholder={quote ? '' : t('option-pick-strike-first')}
                  perLotUsdText={`$${perLotUsd > 0 ? fmtUsd(perLotUsd) : '—'}`}
                  ivText={iv}
                  marketTtlMinutes={form.effectiveTtlForDisplay}
                  askDepth={
                    // Only provided on the market tab
                    form.isMarket && askTopLots !== undefined
                      ? {
                          availableLots: fmtLots(askTopLots),
                          orderLots: lotsStr,
                          short: askTopLots < lots,
                        }
                      : undefined
                  }
                  takenAtTrigger={priceTakenAtTrigger(pricingForm)}
                  selectClassName={PREFIX_SELECT_CLS}
                />
              )}

              <div>
                <div className='flex items-center justify-between'>
                  <FieldLabel
                    required
                    tip={t('option-1-contract-multiplier-asset-name', {
                      multiplier,
                      asset,
                      name: exMeta.name,
                    })}
                  >
                    {t('perp-order-size-col')}
                  </FieldLabel>
                  <span className='mb-1.5 text-muted-foreground text-xs'>
                    {tNodes('option-available-v0-settleccy', {
                      v0: (
                        <span className='font-mono font-semibold'>
                          {available !== undefined
                            ? fmtSettleAmt(available)
                            : '—'}
                        </span>
                      ),
                      settleCcy,
                    })}
                  </span>
                </div>
                <div
                  className={`flex items-center gap-2 rounded-md border bg-card px-2 py-1.5 ${
                    // Keep the red border when over the limit, so the
                    // hover/focus primary color doesn't cover the error
                    qtyOverMax || qtyBelowMin
                      ? 'border-destructive'
                      : 'border-input focus-within:border-primary hover:border-primary'
                  }`}
                >
                  <Select
                    value={qtyUnit}
                    onValueChange={(v) => {
                      const unit = v as 'coin' | 'lot';
                      if (unit === qtyUnit) return;
                      // When switching unit, convert the current size's raw
                      // value over, keeping the notional unchanged; if never
                      // entered, keep following the minimum order size
                      // (qtyText expresses it in the new unit)
                      setQtyUnit(unit);
                      if (qtyInput !== null && qtyNum > 0) {
                        setQtyInput(
                          unit === 'lot'
                            ? String(
                                Math.round((qtyNum / multiplier) * 100) / 100,
                              )
                            : String(
                                Math.round(qtyNum * multiplier * 1e4) / 1e4,
                              ),
                        );
                      }
                    }}
                  >
                    <SelectTrigger
                      className={`${PREFIX_SELECT_CLS} font-mono font-semibold text-primary`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='coin'>{asset}</SelectItem>
                      <SelectItem value='lot'>
                        {t('order-contracts-unit')}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <input
                    type='text'
                    inputMode='decimal'
                    value={qtyText}
                    onChange={(e) => {
                      if (QTY_INPUT_RE.test(e.target.value))
                        setQtyInput(e.target.value);
                    }}
                    className='w-full bg-transparent text-right font-mono font-semibold text-sm outline-none'
                  />
                  <button
                    type='button'
                    onClick={setMax}
                    className='tap-h rounded border border-input px-2 py-1 font-bold text-[10px] text-muted-foreground hover:border-primary hover:text-primary'
                  >
                    MAX
                  </button>
                </div>
                {/* On ~320px small screens the copy at both ends would squeeze
                    each other and wrap, so it becomes two stacked lines */}
                <div
                  className={`mt-1.5 flex flex-col gap-0.5 font-mono text-[11px] sm:flex-row sm:items-center sm:justify-between sm:gap-3 ${
                    qtyOverMax || qtyBelowMin
                      ? 'text-destructive'
                      : 'text-faint'
                  }`}
                >
                  <span>
                    {qtyBelowMin ? (
                      t('option-below-minimum-order-size-min-asset', {
                        min: fmtCoin(minTradeCoin),
                        asset,
                      })
                    ) : qtyOverMax ? (
                      t('option-above-maximum-can-buy')
                    ) : (
                      <>
                        {t('option-premium-needed-amount-settleccy', {
                          amount:
                            costSettle > 0 ? fmtSettleAmt(costSettle) : '0',
                          settleCcy,
                        })}
                        {/* USD-margined premium is already USD; no need to
                            convert again */}
                        {settle === 'coin' &&
                          ` ≈ $${costUsd > 0 ? fmtUsd(costUsd) : '0'}`}
                        {/* Plan order: the base is the current following
                          price, taken again at trigger time; it must be
                          labeled, otherwise users would think this is a fixed
                          amount */}
                        {form.isPlan && (
                          <span className='ml-1 font-sans'>
                            {t('option-estimated-from-current-market')}
                          </span>
                        )}
                      </>
                    )}
                  </span>
                  <span>
                    {tNodes('option-can-buy-maxbuytext', { maxBuyText })}
                  </span>
                </div>
              </div>
            </div>

            {/* Time in force (advanced limit only) + order TTL + TP/SL + timed
            close: all four fields are "label above the box + h-12 control +
            note below the box", with box tops aligned within a row — mixing
            labels inside and outside the box would differ by one label's
            height, which is exactly where the previous version's misalignment
            came from.
            The first half is "how this order enters and how long it rests",
            the second half "how it exits"; the two columns follow DOM order,
            and only advanced limit moves timed close after TP/SL (order-1):
              Limit/market:          order TTL | timed close / TP/SL
              Advanced limit:        time in force | order TTL / TP/SL |
                                     timed close
              Advanced limit IOC/FOK: time in force | timed close / TP/SL (no
                                     TTL)
              Plan order:            order TTL / TP/SL (no timed close, see
                                     useProOrderForm)
            lg right column, single column: the same DOM order laid out
            vertically, with the order-1 reordering rule still in effect */}
            <div className='mt-4 grid items-start gap-4 md:grid-cols-2 lg:grid-cols-1'>
              {form.isAdvanced && (
                <div>
                  <FieldLabel
                    tip={t('option-three-behave-very-differently-failure-post')}
                  >
                    {t('option-time-force')}
                  </FieldLabel>
                  <TifSelect
                    value={form.timeInForce}
                    onChange={form.setTimeInForce}
                  />
                </div>
              )}

              {/* Order TTL: number + unit suffix dropdown.
              IOC/FOK terminate immediately, so TTL is meaningless (the server
              also returns 422), and the whole cell isn't rendered.
              The label says "委托订单" (placed order) rather than "订单"
              (order) (#792): in a plan order it governs the order placed after
              triggering, not the plan order itself — "订单有效期" (Order TTL)
              would read as "how long until this plan order expires untriggered".
              The perps panel still says "订单有效期"; the message keys are
              separate. */}
              {form.usesTtl && (
                <div>
                  <FieldLabel
                    tip={
                      form.isPlan
                        ? t('option-how-long-buy-order-placed-trigger')
                        : t('option-how-long-order-may-rest-book', {
                            v0:
                              ttlDesc === undefined
                                ? t('option-leave-blank-no-expiry-rests-until')
                                : '',
                          })
                    }
                  >
                    {t('option-order-lifetime-label')}
                  </FieldLabel>
                  {/* The whole box is a label: the blank space in the middle
                      also lands on the input, so you don't have to hit the
                      digits exactly */}
                  <label className={`${FIELD_BOX_CLS} text-xs`}>
                    <input
                      type='text'
                      inputMode='numeric'
                      value={ttlInput}
                      placeholder={
                        form.defaultTtlMinutes !== undefined && !form.noTtl
                          ? t('option-default-defaultttlminutes', {
                              defaultTtlMinutes: form.defaultTtlMinutes,
                            })
                          : t('option-unlimited')
                      }
                      onChange={(e) => {
                        if (!TTL_INPUT_RE.test(e.target.value)) return;
                        setTtlInput(e.target.value);
                        // Entering a number means it's no longer "不设"
                        // (None) — the two states are mutually exclusive and
                        // mustn't both appear in the request
                        if (e.target.value) form.setNoTtl(false);
                      }}
                      className='min-w-0 flex-1 bg-transparent text-right font-mono font-semibold text-sm outline-none placeholder:font-normal placeholder:font-sans placeholder:text-faint placeholder:text-xs'
                    />
                    <Select
                      value={ttlUnit}
                      onValueChange={(v) => setTtlUnit(v as 'min' | 'hour')}
                    >
                      <SelectTrigger
                        className={`${PREFIX_SELECT_CLS} px-1 py-0.5 font-medium text-primary text-xs hover:brightness-108`}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent align='end'>
                        <SelectItem value='min'>
                          {t('option-minutes')}
                        </SelectItem>
                        <SelectItem value='hour'>
                          {t('option-hours')}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </label>
                  {/* Market left empty = the server fills 3 minutes, plan order
                  left empty = 30 minutes, so "explicitly no TTL" needs its own
                  entry — otherwise the frontend can't express
                  `ttlMinutes: null` at all, and a user wanting the remainder to
                  rest long-term would have to switch to the limit tab.
                  The limit path doesn't show this toggle: there, empty already
                  means none. */}
                  {form.defaultTtlMinutes !== undefined && (
                    <label className='mt-1.5 flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground'>
                      <input
                        type='checkbox'
                        checked={form.noTtl}
                        onChange={(e) => {
                          form.setNoTtl(e.target.checked);
                          if (e.target.checked) setTtlInput('');
                        }}
                      />
                      <span>
                        {form.isPlan
                          ? t('option-no-expiry-rests-until-fills-cancel')
                          : t('option-no-expiry-remainder-rests-indefinitely')}
                      </span>
                    </label>
                  )}
                  {ttlDesc && (
                    <div className='mt-1.5 px-1 text-[11px] text-faint'>
                      {ttlDesc}
                    </div>
                  )}
                </div>
              )}

              {form.usesCloseAt && (
                <div
                  className={form.isAdvanced && form.usesTtl ? 'order-1' : ''}
                >
                  <div className='flex items-center justify-between'>
                    <FieldLabel
                      tip={t(
                        'option-closes-automatically-time-local-time-zone',
                        { v0: displayTzLabel() },
                      )}
                    >
                      {t('option-scheduled-close-optional')}
                    </FieldLabel>
                    {closeAt && (
                      <button
                        type='button'
                        onClick={() => setCloseAt('')}
                        className='mb-1.5 text-[11px] text-muted-foreground hover:text-foreground'
                      >
                        {t('option-clear')}
                      </button>
                    )}
                  </div>
                  <DateTimePicker
                    value={closeAt}
                    onChange={setCloseAt}
                    min={closeAtMin}
                    max={closeAtMax}
                    placeholder={t('option-pick-close-time')}
                    className='h-12'
                  />
                </div>
              )}

              {/* TP/SL: pick a strategy + how it applies to this order
              (trigger price preview).
              The limit execution cost and the near-expiry decay warning aren't
              shown here permanently — they're in the ⓘ tooltip on the last
              line of the breakdown, and the decay warning is also stated once
              by the dialog below at the moment of selection */}
              <div>
                <FieldLabel
                  tip={t('option-tp-sl-placed-automatically-under-selected')}
                >
                  {t('tpsl-tp-sl')}
                </FieldLabel>
                {templatesQ.isPending ? (
                  <div className={`${FIELD_BOX_CLS} text-faint text-xs`}>
                    {t('option-loading-strategies')}
                  </div>
                ) : (
                  <Select
                    value={templateId}
                    onValueChange={(v) => {
                      // "止盈止损策略管理" (Manage TP/SL strategies) isn't a
                      // strategy: go to the strategy management page, keeping
                      // the current selection unchanged
                      if (v === TEMPLATE_MANAGE_ID)
                        void navigate('/sl-tp-templates', {
                          state: breadcrumbState({
                            label: t('option-options-pro'),
                            to: '/options/pro',
                          }),
                        });
                      // "自定义…" (Custom…) isn't a strategy either: the
                      // created one is selected only after the dialog is
                      // confirmed; canceling keeps the current selection
                      // unchanged
                      else if (v === TEMPLATE_ADHOC_ID) setAdhocOpen(true);
                      else setTemplateChoice(v);
                    }}
                  >
                    <SelectTrigger className='h-12 w-full font-medium text-primary'>
                      {/* The strategy name and ⓘ are grouped so the ⓘ sits
                          right next to the name (the trigger is
                          justify-between).
                          It lives inside the trigger (a <button>), so: ① it's a
                          span, not a button — a button inside a button is
                          invalid HTML; ② Radix's dropdown opens on
                          pointerdown, which must be stopped at this layer; ③ no
                          tap-area — a 44px pseudo-element would cover a large
                          part of the trigger and steal "open the dropdown" */}
                      <span className='flex min-w-0 items-center gap-2'>
                        <SelectValue />
                        {activeTemplate.template ? (
                          // biome-ignore lint/a11y/useSemanticElements: the outside is already a <button> (the Radix trigger); a second one can't be nested
                          // biome-ignore lint/a11y/useKeyWithClickEvents: an extra entry; keyboard users needn't go through it
                          <span
                            role='button'
                            tabIndex={-1}
                            aria-label={t('tpsl-tp-sl-details')}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              e.preventDefault();
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setTpslDetailOpen(true);
                            }}
                            className='shrink-0 cursor-pointer px-1 py-1.5 text-faint hover:text-foreground'
                          >
                            <Info size={14} />
                          </span>
                        ) : null}
                      </span>
                    </SelectTrigger>
                    <SelectContent>
                      {/* Layout (fixed head and tail, scrolling middle): see
                          TemplateSelectBody, shared by the three order
                          panels */}
                      <TemplateSelectBody
                        head={
                          <SelectItem value={TEMPLATE_NONE_ID}>
                            {TEMPLATE_NONE_OPTION.name}
                          </SelectItem>
                        }
                        adhocId={adhoc?.template.id}
                        adhocDisabledReason={
                          quote ? undefined : t('tpsl-pick-contract-first')
                        }
                      >
                        {baseTemplateOptions
                          .filter((tpl) => tpl.id !== TEMPLATE_NONE_ID)
                          .map((tpl) => (
                            <SelectItem key={tpl.id} value={tpl.id}>
                              {tpl.isDefault
                                ? t('option-name-default', { name: tpl.name })
                                : tpl.name}
                            </SelectItem>
                          ))}
                      </TemplateSelectBody>
                    </SelectContent>
                  </Select>
                )}
                <div className='mt-1.5 px-1'>
                  {templatesQ.isError ? (
                    <LoadErrorLine
                      label={t(
                        'option-strategies-unavailable-right-now-so-order',
                      )}
                      className='whitespace-normal text-[11px]'
                      onRetry={() => void templatesQ.refetch()}
                    />
                  ) : templatesQ.isSuccess &&
                    baseTemplateOptions.length === 1 ? (
                    <div className='text-[11px] text-faint'>
                      {t('option-no-applicable-strategy-yet-create-one')}
                    </div>
                  ) : null}
                </div>
                {adhocOpen ? (
                  <OptionAdhocTpslDialog
                    exchange={exchange}
                    symbol={quote?.ref.symbol ?? ''}
                    // Anchor = this order's price and the contracts sent (not
                    // filled yet, so no average fill price; after placing, the
                    // server re-anchors on the actual average fill price —
                    // this is just a preview)
                    anchor={
                      priceNum > 0 && lots > 0
                        ? { entry: String(priceNum), qty: lotsStr }
                        : undefined
                    }
                    initial={adhoc?.rules}
                    onConfirm={(tpl, rules) => {
                      setAdhoc({ template: tpl, rules });
                      setTemplateChoice(tpl.id);
                      setAdhocOpen(false);
                    }}
                    onClose={() => setAdhocOpen(false)}
                  />
                ) : null}
                {tpslDetailOpen && activeTemplate.template ? (
                  <TpslTemplateDetailSheet
                    option={activeTemplate}
                    ctx={tpslPreviewCtx}
                    {...(expiryTs !== undefined ? { expiryTs } : {})}
                    onClose={() => setTpslDetailOpen(false)}
                  />
                ) : null}
              </div>
            </div>

            {/* Near-expiry decay warning: stated once, up front, the moment a
            strike is chosen (popping only once per expiry); the full text is
            no longer permanently in the panel or the TP/SL form */}
            {decayAlert !== null && (
              <ModalSheet
                onClose={() => setDecayAlert(null)}
                className='md:w-100'
              >
                <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
                  <div className='font-semibold text-sm'>
                    {t('option-near-expiry-stop-may-fire-early')}
                  </div>
                  <div className='text-[11px] text-muted-foreground leading-relaxed'>
                    {decayAlert}
                  </div>
                  <button
                    type='button'
                    onClick={() => setDecayAlert(null)}
                    className='rounded-md bg-primary py-2.5 font-bold text-[13px] text-primary-foreground transition-[filter] hover:brightness-110'
                  >
                    {t('exchange-got')}
                  </button>
                </div>
              </ModalSheet>
            )}

            {/* Submit: bound → buy button (POST /options/pro-orders after
            confirmation); not bound → binding guidance + sign-up cashback
            guidance (the same way forward as the novice page) */}
            {isBound ? (
              <>
                <button
                  type='button'
                  onClick={openConfirm}
                  disabled={
                    !quote ||
                    lots <= 0 ||
                    priceNum <= 0 ||
                    qtyOverMax ||
                    qtyBelowMin ||
                    planTriggerMissing ||
                    optionBlocked
                  }
                  className={`mt-5 w-full rounded-lg py-3.5 text-center font-bold text-sm hover:brightness-108 disabled:cursor-not-allowed disabled:opacity-50 ${
                    selection?.side === 'put'
                      ? 'bg-down text-down-foreground'
                      : 'bg-up text-up-foreground'
                  }`}
                >
                  {selection
                    ? form.isPlan
                      ? // Plan order: the subject becomes "下计划委托" (Place
                        // plan order); otherwise the button says "立即买入"
                        // (Buy now), relying on a line of small print below
                        // to correct it (#794). The exchange name is no longer
                        // on the button: "下单交易所" (Trading venue) at the
                        // top right already says it, freeing room here for
                        // "到价" (at price)
                        tNodes('option-v0-place-trigger-order-buy-v2', {
                          v0: selection.side === 'put' ? '▼' : '▲',
                          v2: lots > 0 ? truncTo(lots, 2) : 0,
                          asset,
                          dirWord,
                        })
                      : tNodes('option-v0-buy-v2-asset-dirword-option', {
                          v0: selection.side === 'put' ? '▼' : '▲',
                          v1: exMeta.name,
                          v2: lots > 0 ? truncTo(lots, 2) : 0,
                          asset,
                          dirWord,
                        })
                    : // With no contract selected the button is necessarily
                      // disabled; rather than showing "买入 0 张看涨期权" (Buy
                      // 0 call contracts), point the way directly
                      t('option-pick-strike-side-prompt')}
                </button>
                <TradeNoteOrderEntry
                  doc={noteDraft.doc}
                  onChange={noteDraft.set}
                  subtitle={asset}
                  className='mt-2'
                  {...(form.isPlan
                    ? { unavailable: t('trade-note-order-plan-later') }
                    : {})}
                />
                {optionBlocked && <OptionEligibilityGate />}
                {planTriggerMissing && (
                  <div className='mt-2 text-center text-[11px] text-warning'>
                    {t('option-enter-trigger-price-first-what-tells')}
                  </div>
                )}
                {planReadback && (
                  <div className='mt-2 text-center text-[11px] text-muted-foreground'>
                    {planReadback}
                  </div>
                )}
              </>
            ) : (
              <div className='mt-5 flex flex-col gap-2 md:flex-row lg:flex-col'>
                <button
                  type='button'
                  onClick={() =>
                    navigate(`/api-binding?exchange=${exMeta.name}`)
                  }
                  className='flex-1 rounded-lg bg-primary py-3.5 font-bold text-primary-foreground text-sm hover:brightness-108'
                >
                  {tNodes('option-connect-v0-api-key-order', {
                    v0: exMeta.name,
                  })}
                </button>
                <a
                  href={`/register/${exMeta.id}`}
                  target='_blank'
                  rel='noreferrer'
                  className='flex-1 rounded-lg border border-input py-3.5 text-center text-[13px] text-muted-foreground hover:border-primary'
                >
                  {optionSignupCtaLabel(
                    exMeta.name,
                    EXCHANGE_SIGNUPS[exMeta.id].benefit,
                  )}
                </a>
              </div>
            )}
          </div>
        </div>

        {/* Current orders / current positions: account-level,
            cross-exchange data (doesn't change with the order exchange
            above), sharing the same panel with the novice page; full width on
            large screens too, outside the column grid */}
        <OptionActivityPanel
          highlightOrderId={highlightOrderId}
          initialTab={carry?.panel}
        />
      </div>

      {/* Order confirmation: bottom Sheet on mobile / centered dialog on
          desktop (the shell is shared with the novice page) */}
      {confirmOpen && selection && quote && (
        <OrderConfirmShell onClose={closeConfirm} closable={!orderM.isPending}>
          {orderM.isSuccess ? (
            'scheduled' in orderM.data ? (
              <OrderScheduledView
                scheduled={orderM.data}
                onClose={closeConfirm}
                onViewConditionals={viewPlacedOrder}
              />
            ) : (
              <OrderPlacedView
                placed={orderM.data}
                asset={asset}
                settle={settle}
                coinPrice={spot}
                onClose={closeConfirm}
                onViewOrders={viewPlacedOrder}
              />
            )
          ) : (
            <>
              <div className='mb-1 font-bold text-base'>
                {form.isPlan
                  ? tNodes('option-confirm-trigger-order-buy-v0', {
                      v0: selection.side === 'put' ? 'Put' : 'Call',
                      dirWord,
                    })
                  : tNodes('option-confirm-buy-v0', {
                      v0: selection.side === 'put' ? 'Put' : 'Call',
                      dirWord,
                    })}
              </div>
              <div className='mb-3.5 text-[11px] text-warning'>
                {t('option-option-can-expire-worthless-maximum-loss')}
              </div>
              <div className='flex flex-col gap-2 rounded-[10px] border border-input bg-background p-3.5 text-[13px]'>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('perp-exchange')}
                  </span>
                  <span className='font-semibold'>
                    {exMeta.name}
                    {maskedKey && (
                      <span className='font-mono text-xs'> ({maskedKey})</span>
                    )}
                  </span>
                </div>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('order-contract')}
                  </span>
                  <span className='font-mono font-semibold text-xs'>
                    {quote.ref.symbol}
                  </span>
                </div>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('order-order-price')}
                  </span>
                  <span className='font-mono text-xs'>
                    {/* None of the three market-following modes (best ask /
                    best bid / mark price) is a promise: the regular path uses
                    the market at the moment of submission, and plan orders take
                    it only **at trigger time** — seconds and days respectively
                    after the user clicks confirm; the latter must be stated up
                    front, see priceTakenAtTrigger in confirm-pricing */}
                    <ConfirmPriceValue
                      form={pricingForm}
                      priceStr={priceStr}
                      settleCcy={settleCcy}
                      perLotUsdText={
                        perLotUsd > 0 ? fmtUsd(perLotUsd) : undefined
                      }
                    />
                  </span>
                </div>
                <ConfirmExecutionNote
                  form={pricingForm}
                  priceStr={priceStr}
                  settleCcy={settleCcy}
                />
                {/* Market-limit order: when the size exceeds what's available
                at the best ask, it partially fills + the remainder rests.
                This line stays in the dialog only when "something will go
                wrong" — when depth suffices, the reference card in the form
                already says so, and the confirmation needn't repeat a number
                that doesn't affect the decision */}
                {form.isMarket &&
                  askTopLots !== undefined &&
                  askTopLots < lots && (
                    <div className='flex justify-between'>
                      <span className='text-muted-foreground'>
                        {t('order-size-best-ask')}
                      </span>
                      <span className='font-mono text-xs'>
                        {tNodes('option-v0-lotsstr-contract-ordered-v2', {
                          v0: fmtLots(askTopLots),
                          lotsStr,
                          v2: (
                            <span className='ml-1 text-warning'>
                              {t('order-partially-fill-remainder-rests')}
                            </span>
                          ),
                        })}
                      </span>
                    </div>
                  )}
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('order-quantity')}
                  </span>
                  <span className='font-mono'>
                    {tNodes('option-lotsstr-contract-v1-asset', {
                      lotsStr,
                      v1: fmtCoin(coinQty),
                      asset,
                    })}
                  </span>
                </div>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('option-premium-needed-max-loss')}
                  </span>
                  {/* For forms that can't be estimated (plan market +
                  underlying price trigger), honestly say it depends on the
                  market at that time; don't present the "0" computed from
                  estPrice=0 as an amount on the max loss line */}
                  {costSettle > 0 ? (
                    <span className='font-mono font-semibold text-[13px] text-down'>
                      {fmtSettleAmt(costSettle)} {settleCcy}
                      {settle === 'coin' && ` ≈ $${fmtUsd(costUsd)}`}
                      <ConfirmCostCaveat form={pricingForm} />
                    </span>
                  ) : (
                    <span className='text-right text-muted-foreground text-xs'>
                      {t('option-settled-ask-when-fires')}
                    </span>
                  )}
                </div>
                {entryTriggerOn && (
                  <div className='flex justify-between'>
                    <span className='text-muted-foreground'>
                      {t('positions-entry-trigger')}
                    </span>
                    <span className='font-mono text-primary text-xs'>
                      {tNodes('option-buys-only-once-v0-v1-triggerprice', {
                        v0: entrySourceLabel(form.triggerSource),
                        v1: isPremiumAxisSource(form.triggerSource) ? '' : '$',
                        triggerPrice,
                        v3: planPriceLabel(
                          priceMode === 'custom' ? 'ask' : priceMode,
                        ),
                      })}
                    </span>
                  </div>
                )}
                {form.usesCloseAt && closeAt && (
                  <div className='flex justify-between'>
                    <span className='text-muted-foreground'>
                      {t('positions-scheduled-close')}
                    </span>
                    <span className='font-mono text-xs'>
                      {tNodes('option-closes-automatically-v0', {
                        v0: closeAt.replace('T', ' '),
                      })}
                    </span>
                  </div>
                )}
                {/* TTL: **reads effectiveTtlForDisplay, not explicitTtl** —
                    when market / plan orders are left empty the server fills a
                    default, and writing "不设有效期" (No TTL) here would tell
                    the user the opposite to their face (the remainder actually
                    rests only 3 / 30 minutes before being canceled).
                    Only an explicit "不设" (None) takes the null branch, with
                    a second warning about the consequence. */}
                {form.usesTtl && (
                  <div className='flex justify-between'>
                    <span className='text-muted-foreground'>
                      {t('option-order-lifetime-label')}
                    </span>
                    <span className='text-right'>
                      {ttlMinutes !== undefined
                        ? t(
                            'option-canceled-automatically-if-unfilled-after-ttlnum-v1',
                            {
                              ttlNum,
                              v1:
                                ttlUnit === 'hour'
                                  ? t('option-hours')
                                  : t('option-minutes'),
                            },
                          )
                        : form.effectiveTtlForDisplay !== undefined
                          ? t(
                              'option-default-effectivettlfordisplay-minutes-then-canceled-automatically',
                              {
                                effectiveTtlForDisplay:
                                  form.effectiveTtlForDisplay,
                              },
                            )
                          : form.explicitNoTtl
                            ? t(
                                'option-no-expiry-remainder-rests-indefinitely-cancel',
                              )
                            : t('option-no-expiry-until-fill-or-cancel')}
                    </span>
                  </div>
                )}
                {form.isMarketLimitPath && (
                  <div className='text-[11px] text-faint leading-relaxed'>
                    {form.effectiveTtlForDisplay !== undefined
                      ? t('option-whatever-does-not-fill-immediately-rests', {
                          effectiveTtlForDisplay: form.effectiveTtlForDisplay,
                        })
                      : t(
                          'option-whatever-does-not-fill-immediately-rests-ask',
                        )}
                  </div>
                )}
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('tpsl-tp-sl')}
                  </span>
                  <span
                    className={
                      activeTemplate.id === TEMPLATE_NONE_ID
                        ? 'text-muted-foreground'
                        : 'text-primary'
                    }
                  >
                    {activeTemplate.id === TEMPLATE_NONE_ID
                      ? t('tpsl-not-set')
                      : t('option-strategy-name-applied', {
                          name: activeTemplate.name,
                        })}
                  </span>
                </div>
                {noteSent && (
                  <div className='flex justify-between gap-3'>
                    <span className='shrink-0 text-muted-foreground'>
                      {t('trade-note-title')}
                    </span>
                    <span className='truncate'>
                      {tradeNoteOneLine(noteSent)}
                    </span>
                  </div>
                )}
              </div>
              {/* —— Self-trade prevention (STP) pre-check: only a sell priced
                  ≤ this order's buy price would match and trigger it ——
                  Detection is based on **resting orders known to this
                  platform** (excluding orders placed from other clients), so
                  it's only a hint.
                  Only choosing "先撤平仓单" (Cancel close orders first) sends
                  cancelConflicts=true: the server, using the exchange's live
                  in-flight orders, cancels sells that would match this order
                  (including ones not placed via this platform), and keeps TP
                  orders this platform has already triggered. */}
              {crossingOrders.length > 0 && (
                <div className='mt-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[11px] leading-relaxed'>
                  <div className='font-semibold text-warning'>
                    {tNodes('option-v0-sell-order-same-contract-may', {
                      v0: crossingOrders.length,
                    })}
                  </div>
                  <div className='mt-1 text-muted-foreground'>
                    {t('option-check-uses-orders-hoko-knows-about')}
                  </div>
                  <div className='mt-2 flex flex-col gap-1.5'>
                    <label className='flex items-center gap-2'>
                      <input
                        type='radio'
                        name='stp'
                        checked={!form.cancelConflicts}
                        onChange={() => form.setCancelConflicts(false)}
                      />
                      <span>{t('option-keep-those-orders-one-may-fill')}</span>
                    </label>
                    <label className='flex items-center gap-2'>
                      <input
                        type='radio'
                        name='stp'
                        checked={form.cancelConflicts}
                        onChange={() => form.setCancelConflicts(true)}
                      />
                      <span>
                        {t('option-cancel-sell-orders-would-fill-against')}
                      </span>
                    </label>
                  </div>
                  {form.isMarket && form.cancelConflicts && (
                    <div className='mt-1.5 text-faint'>
                      {t('option-price-read-after-canceling-final-order')}
                    </div>
                  )}
                </div>
              )}
              {orderM.isError && <OrderErrorNotice error={orderM.error} />}
              <div className='mt-3.5 flex gap-2.5'>
                <button
                  type='button'
                  onClick={closeConfirm}
                  disabled={orderM.isPending}
                  className='basis-24 rounded-lg border border-input py-3 text-muted-foreground text-sm hover:border-primary disabled:cursor-not-allowed disabled:opacity-60'
                >
                  {t('order-cancel')}
                </button>
                <button
                  type='button'
                  onClick={submitOrder}
                  disabled={
                    orderM.isPending || priceNum <= 0 || planTriggerMissing
                  }
                  className={`flex-1 rounded-lg py-3 font-bold text-[15px] hover:brightness-108 disabled:cursor-not-allowed disabled:opacity-60 ${
                    selection.side === 'put'
                      ? 'bg-down text-down-foreground'
                      : 'bg-up text-up-foreground'
                  }`}
                >
                  {orderM.isPending
                    ? t('auth-submitting')
                    : t('option-place-order')}
                </button>
              </div>
            </>
          )}
        </OrderConfirmShell>
      )}

      {/* A long page: by the time you reach the bottom panel, the top is
          several screens away (see the component's comment) */}
      <ScrollTopButton />
    </div>
  );
}
