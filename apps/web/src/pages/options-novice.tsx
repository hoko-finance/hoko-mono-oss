import {
  DEFAULT_TIER_BY_EXPIRY,
  DELTA_RANGE_BY_TIER,
  type ExpiryChoice,
  type MatchRejectionReason,
  type NoviceMatchRequest,
  type NoviceMatchResult,
  type OptionSettle,
  type OptionUnderlying,
  optionUnderlyingsOf,
  type StyleTier,
  type TpslRulesUpsert,
  type TpslTemplate,
} from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@hoko/ui';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Info } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  OptionActivityPanel,
  scrollToOptionActivity,
} from '@/components/option-activity-panel';
import { breadcrumbState } from '@/components/page-breadcrumb';
import { ScrollTopButton } from '@/components/scroll-top-button';
import { OptionAdhocTpslDialog } from '@/components/tpsl/option-adhoc-tpsl-dialog';
import { TemplateSelectBody } from '@/components/tpsl/template-select-body';
import { TpslTemplateDetailSheet } from '@/components/tpsl-template-detail';
import {
  TradeNoteOrderEntry,
  tradeNoteOneLine,
  useOrderNoteDraft,
} from '@/components/trade-note/order-entry';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { api, queryInit } from '@/lib/api';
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
import { livePollInterval } from '@/lib/market-live';
import { useTickers } from '@/lib/markets';
import {
  OptionEligibilityGate,
  OrderConfirmShell,
  OrderErrorNotice,
  OrderPlacedView,
  useOptionEligibility,
  usePlaceNoviceOrder,
} from '@/lib/option-orders';
import { settleCcyOf, usdSettleCcy } from '@/lib/option-settle-ccy';
import { fmtPrice } from '@/lib/price-format';
import { useScrollEdges } from '@/lib/scroll-edges';
import {
  premiumDecayWarning,
  rulesUsePremiumSource,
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
  type AccountScoped,
  decodeTradeTarget,
  encodeTradeTarget,
  useSetTradeAccount,
  useTradeAccount,
  useTradeTargetLabel,
  useTradeTargetOptions,
} from '@/lib/trade-account';
import { truncFixed, truncTo } from '@/lib/truncate';
import type { ProCarryState } from '@/pages/options-pro';
import { tradeNoteDraftKey } from '@/stores/trade-note-drafts';
import { useUiStore } from '@/stores/ui';

/**
 * Novice options: underlying → direction → expiry → style tier → amount;
 * the right side calls POST /options/novice-match to auto-match candidate
 * contracts — the pipeline and scoring are on the server
 * (lib/option-match.ts), and every match is stored for audit along with the
 * candidate set and scoring basis; the frontend polls every 5s to keep
 * quotes fresh and only renders the result cards.
 */

type Direction = 'call' | 'put';

/**
 * Initial state carried in from elsewhere (the dashboard's
 * "期权 · 买 Call / 买 Put" (Options · Buy Call / Buy Put) entries, today's
 * opportunity cards): the user already expressed direction/underlying at the
 * entry and shouldn't have to click again on arrival.
 */
export interface NoviceCarryState {
  direction?: Direction;
  asset?: OptionUnderlying;
}

/**
 * Order exchanges that support option trading; sign-up guidance always goes
 * through /register/:exchange (the single source of links and perks is
 * lib/exchange-signup.ts)
 */
const OPTION_EXCHANGES = [
  { id: 'okx', name: 'OKX' },
  { id: 'deribit', name: 'Deribit' },
] as const;
type OptionExchangeId = (typeof OPTION_EXCHANGES)[number]['id'];

const TIERS: {
  tier: StyleTier;
  name: string;
  desc: string;
  descClass: string;
}[] = [
  {
    tier: 'steady',
    name: t('option-steady'),
    desc: t('option-higher-win-rate'),
    descClass: 'text-muted-foreground',
  },
  {
    tier: 'balanced',
    name: t('option-balanced'),
    desc: t('option-even-trade-off'),
    descClass: 'text-faint',
  },
  {
    tier: 'aggressive',
    name: t('option-aggressive'),
    desc: t('option-high-leverage-high-risk'),
    descClass: 'text-destructive',
  },
];
const TIER_NAME: Record<StyleTier, string> = {
  steady: t('option-steady'),
  balanced: t('option-balanced'),
  aggressive: t('option-aggressive'),
};

/**
 * The unit of the amount to invest — the three options map to only two
 * contract families (settlement types); USDT and the underlying coin are the
 * same one:
 * USDT     → coin-margined, just a different input method: type a dollar
 *            amount, the required BTC/ETH is derived at the current price,
 *            and what's paid and validated is still the coin;
 * BTC/ETH  → coin-margined (OKX BTC-USD inverse / Deribit BTC), type the coin
 *            amount directly;
 * usdc tier → USD-margined (OKX BTC-USD_UM linear / Deribit BTC_USDC).
 * Default USDT: beginners have a sense of scale for "200 USDT", not for
 * "0.002 BTC".
 *
 * **`'usdc'` is just this dropdown's value name, not a currency name**: the
 * USD-margined settlement currency differs per exchange (OKX reports USD,
 * Deribit USDC, see lib/option-settle-ccy), and display always goes through
 * `usdSettleCcy(exchange)`. The budgetCcy sent upstream is 'usd' | 'coin',
 * unrelated to this, so renaming the display affects no request.
 */
type BudgetUnit = 'usdt' | 'coin' | 'usdc';
const SETTLE_BY_UNIT: Record<BudgetUnit, OptionSettle> = {
  usdt: 'coin',
  coin: 'coin',
  usdc: 'usd',
};
const STABLE_PRESETS = [10, 50, 100, 200, 500, 1000] as const;
/**
 * Coin-margined quick presets: like USD-margined, these are "premium spend"
 * magnitudes (roughly $10–$1000 converted), not notional positions — the
 * 0.01 BTC in the OKX app's size field is the notional minimum order size,
 * and buying it costs only "premium price × 0.01 BTC" in premium; the two
 * differ by a hundredfold.
 * The lowest preset is the typical magnitude of "the premium of one minimum
 * lot" (minimum order size × ATM premium ratio); Deribit's minimum order size
 * is 10× OKX's, so its starting preset is one tier higher; any lower would
 * routinely trigger budget_low (whose hint gives the exact minimum lot
 * amount).
 */
const COIN_PRESETS: Record<
  OptionExchangeId,
  Partial<Record<OptionUnderlying, readonly number[]>>
> = {
  okx: {
    BTC: [0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01],
    ETH: [0.002, 0.005, 0.01, 0.02, 0.05, 0.1],
  },
  deribit: {
    BTC: [0.001, 0.002, 0.005, 0.01, 0.02],
    ETH: [0.01, 0.02, 0.05, 0.1, 0.2],
  },
};
/**
 * Coin amount quick presets. Only underlyings with coin-margined contracts
 * reach the "type in coins" tier (see unitsOf); for underlyings without them
 * (SOL/XRP/HYPE) this is an empty list and never used.
 */
const coinPresetsOf = (exchange: OptionExchangeId, asset: OptionUnderlying) =>
  COIN_PRESETS[exchange][asset] ?? [];
/**
 * After switching unit, the old value's magnitude no longer applies; reset to
 * that unit's smallest preset
 */
const defaultBudget = (
  unit: BudgetUnit,
  exchange: OptionExchangeId,
  asset: OptionUnderlying,
) =>
  unit === 'coin' ? String(coinPresetsOf(exchange, asset)[0] ?? '200') : '200';
/**
 * Investment units available for this exchange and underlying. USDT and
 * "type in coins" both map to the **coin-margined** chain; underlyings
 * without coin-margined contracts (Deribit's SOL/XRP/HYPE have only `*_USDC`
 * linear contracts) are left with just the USD-margined tier — keeping USDT
 * would quietly fetch a nonexistent coin-margined chain, and the page would
 * only show "没有可交易的到期日" (No tradable expiries) (#755).
 */
const unitsOf = (
  exchange: OptionExchangeId,
  asset: OptionUnderlying,
): readonly BudgetUnit[] =>
  !hostOptionSettles(exchange, asset).includes('coin')
    ? ['usdc']
    : // The paper host has no USD-margined chain (lib/host-options.ts)
      hostOptionSettles(exchange, asset).includes('usd')
      ? ['usdt', 'coin', 'usdc']
      : ['usdt', 'coin'];
/**
 * The underlying actually shown on the page for this exchange: the one in the
 * global store may exist only on another exchange (SOL selected on Deribit in
 * the pro page, then switched to OKX); if not in the list, use the list's
 * first. Rendering and both switch handlers go through this, so switching
 * exchange can compute the underlying and unit "after switching".
 */
const assetOn = (
  exchange: OptionExchangeId,
  stored: OptionUnderlying,
): OptionUnderlying => {
  const underlyings = hostOptionUnderlyings(exchange);
  return underlyings.includes(stored) ? stored : (underlyings[0] ?? 'BTC');
};
/** Investment amount: digits only + at most 4 decimals */
const BUDGET_INPUT_RE = /^\d*(\.\d{0,4})?$/;
/**
 * USD → coin amount: rounded down to 4 decimals (the input's precision
 * limit); better to buy slightly less than exceed the budget
 */
const usdToCoinInput = (usd: number, coinPrice: number) =>
  String(Math.floor((usd / coinPrice) * 1e4) / 1e4);

/**
 * Quote source for the underlying dropdown: OKX's USDT perps (every
 * underlying in the exchange's list is needed; unselected ones must also
 * show price and change). All underlyings rather than per exchange:
 * SOL/XRP/HYPE all have USDT perps on OKX, so switching exchange doesn't
 * resubscribe a set of channels.
 */
const ASSET_TICKER_SYMBOLS = optionUnderlyingsOf('deribit').map(
  (u) => `${u}-USDT-PERP`,
);

/**
 * Expiry quick picks: the nearest N real expiries (same basis as the pro
 * page)
 */
const QUICK_EXPIRY_COUNT = 8;
/** Hide "今天" (Today) when less than 4 hours remain before expiry */
const TODAY_MIN_LEAD_MS = 4 * 3_600_000;
const DAY_MS = 86_400_000;

// ---------- Data fetching ----------

/**
 * Expiries follow the order account's environment (demo trading accounts
 * read the demo trading contract list); suspended while the environment is
 * unknown (account list not back yet), so we don't fetch a live round first
 * and then switch.
 * Matching (POST /novice-match) is authenticated and the server resolves the
 * environment from the same account, so no parameter is needed.
 */
function useExpiries(
  exchange: OptionExchangeId,
  underlying: OptionUnderlying,
  settle: OptionSettle,
) {
  const simulated = useExchangeSimulated(exchange);
  return useQuery({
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

/**
 * Server-side matching (pipeline + audit storage); polling cadence matches
 * the original option chain query
 */
function useNoviceMatch(req: NoviceMatchRequest | undefined) {
  return useQuery({
    queryKey: ['novice-match', req],
    // A POST but semantically a query (the server only computes the match +
    // leaves an audit trail; replayable), so it gets a timeout as usual;
    // the pipeline hits exchange market data, so the limit is relaxed to 15s
    queryFn: async ({ signal }) => {
      const res = await api.options['novice-match'].$post(
        { json: req! },
        queryInit(signal, 15_000),
      );
      if (!res.ok) throw new Error((await res.json()).error);
      return res.json();
    },
    enabled: req !== undefined,
    // Market data keeps refreshing (including when the window is in the
    // background / unfocused), and failures retry on the same cadence; hidden
    // tabs slow down
    refetchInterval: livePollInterval(5_000),
    refetchIntervalInBackground: true,
    retry: false,
    // While parameters change / polling, keep rendering the previous result,
    // so the right column doesn't keep flashing the skeleton
    placeholderData: keepPreviousData,
  });
}

/**
 * Budget input debounce: typing digits doesn't fire a match request per
 * keystroke
 */
function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

// ---------- Ordering (POST /options/orders; shared layer in
// lib/option-orders.tsx) ----------

/**
 * The input allows transient "123." / ".5" / empty strings; normalized into
 * a valid decimal string before sending
 */
function normBudget(s: string): string {
  let v = s.replace(/\.$/, '');
  if (v.startsWith('.')) v = `0${v}`;
  return v === '' ? '0' : v;
}

// ---------- Match result mapping (response → display model) ----------

interface Candidate {
  symbol: string;
  riskLabel: string;
  labelClass: string;
  delta: number; // absolute value
  spreadPct: number;
  oi: number;
  qty: number; // contracts
  // Equivalent underlying coin amount (qty × contractMultiplier)
  coinQty: number;
  // Order price (per contract, USD, at best ask for immediate fill)
  askUsd: number;
  premium: number; // total premium (USD)
  /**
   * Leverage = notional value ÷ premium (same basis as the OKX app, but
   * computed at the best ask actually paid rather than the mark price)
   */
  leverage: number;
  /**
   * Lambda (Ω) = |delta| × leverage: the instantaneous % change in option
   * value per 1% move in the underlying.
   * Exchanges don't return it (OKX opt-summary has only lever, and the
   * Deribit app computes it itself), so it's derived locally.
   * Stored as an absolute value, worded by the buy direction when displayed
   * (call up / put down), changing live with the market.
   */
  lambda: number;
  fee: number;
  breakevenPrice: number;
  // Signed: positive for call, negative for put
  breakevenMovePct: number;
}

type NoMatchReason =
  | 'no_liquidity'
  | 'no_tier_match'
  | 'budget_low'
  | 'no_expiry';

/** Server rejection reason → local copy category */
const REASON_BY_REJECTION: Record<MatchRejectionReason, NoMatchReason> = {
  LIQUIDITY_FILTER_FAILED: 'no_liquidity',
  TIER_FILTER_FAILED: 'no_tier_match',
  BUDGET_BELOW_MIN_SIZE: 'budget_low',
  // The pipeline implements this as a "strong hint"; it normally never
  // returns this reason
  BREAKEVEN_CHECK_FAILED: 'no_liquidity',
  NO_EXPIRY_AVAILABLE: 'no_expiry',
};

interface MatchOutcome {
  spot: number;
  /**
   * Implied expected move % (ATM straddle approximation), shown against the
   * breakeven move
   */
  expectedMovePct?: number;
  cards: Candidate[];
  reason?: NoMatchReason;
  // For budget_low: USD needed for one minimum lot
  minBudget?: number;
  /**
   * Audit record id: sent with the order when placing, for replay /
   * complaint attribution
   */
  auditId: string;
}

/**
 * Response cards → display model (decimal strings restored to numbers;
 * alternative labels are set by delta relative to the best)
 */
function toCandidates(
  r: Extract<NoviceMatchResult, { matched: true }>,
): Candidate[] {
  const bestDelta = Number(r.cards[0]?.delta ?? 0);
  return r.cards.map((c, i) => {
    const delta = Number(c.delta);
    const tag =
      i === 0
        ? { riskLabel: t('misc-low-risk'), labelClass: 'text-primary' }
        : delta >= bestDelta
          ? {
              riskLabel: t('option-steadier'),
              labelClass: 'text-muted-foreground',
            }
          : {
              riskLabel: t('option-more-aggressive'),
              labelClass: 'text-warning',
            };
    return {
      symbol: c.ref.symbol,
      ...tag,
      delta,
      spreadPct: Number(c.spreadPct),
      oi: Number(c.openInterest),
      qty: Number(c.quantity),
      coinQty: Number(c.baseQty),
      askUsd: Number(c.unitPremium),
      premium: Number(c.estPremium),
      leverage: Number(c.leverage),
      lambda: Number(c.lambda),
      fee: Number(c.feeEst),
      breakevenPrice: Number(c.breakevenPrice),
      breakevenMovePct: Number(c.breakevenMovePct),
    };
  });
}

function toMatchOutcome(r: NoviceMatchResult): MatchOutcome {
  const shared = {
    spot: Number(r.spot ?? 0),
    expectedMovePct:
      r.impliedExpectedMovePct !== undefined
        ? Number(r.impliedExpectedMovePct)
        : undefined,
    auditId: r.auditId,
  };
  return r.matched
    ? { ...shared, cards: toCandidates(r) }
    : {
        ...shared,
        cards: [],
        reason: REASON_BY_REJECTION[r.reason],
        minBudget: r.minBudget !== undefined ? Number(r.minBudget) : undefined,
      };
}

// ---------- Display formatting ----------

/**
 * USD amount: padded to dp decimals (same basis as the pro page). With
 * minimumFractionDigits: 0, one column would alternate between 1,234 /
 * 1,234.2 / 1,234.25 and decimal points wouldn't line up.
 * Underlying prices don't go through here — that's a price, not an amount,
 * and its decimals should follow the underlying's tick size (fmtPrice).
 */
const fmtUsd = (n: number, dp = 2) =>
  truncTo(n, dp).toLocaleString('en-US', {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  });
const fmtSignedPct = (pct: number) =>
  `${pct >= 0 ? '+' : '-'}${truncFixed(Math.abs(pct), 2)}%`;
/** Leverage: ≥10 as an integer (118x), <10 with 1 decimal (8.5x) */
const fmtLeverage = (x: number) =>
  x >= 10 ? `${truncTo(x, 0)}x` : `${truncFixed(x, 1)}x`;
/**
 * Lambda shown as a percentage (85%), with the same precision rule as
 * leverage
 */
const fmtLambdaPct = (x: number) =>
  x >= 10 ? `${truncTo(x, 0)}%` : `${truncFixed(x, 1)}%`;
/**
 * Compact amount ($63.5k): preset buttons are only ~50px, and the full
 * $63,501 would fill them edge to edge
 */
const fmtUsdCompact = (n: number) =>
  n >= 1000
    ? `${truncFixed(n / 1000, 1).replace(/\.0$/, '')}k`
    : String(truncTo(n, 0));

/**
 * Fixed width of a candidate card (16rem). Desktop used to be
 * `md:grid-cols-3`: once the right column got narrow (in a ~950px-wide window
 * it's only ~330px), the three cards were crammed to a few dozen px each, the
 * contract code broke into three lines, and labels like "权利金 / 可买"
 * (Premium / Can buy) stacked one character per line. Now every width uses
 * the same fixed-width horizontal track (CandidateStrip): what doesn't fit
 * scrolls, never squeezed.
 *
 * 16rem is set by the longest English line: "Can buy" + "24 contract(s)
 * (0.24 BTC)" is about 225px in 11px monospace, which just fits after p-3.5
 * padding; at 1440 wide the right column's content area is ~820px, so three
 * cards (3×256 + 2×10) still fit on one screen without arrows.
 */
const CANDIDATE_CARD_W = 'w-64';

/**
 * The candidate cards' horizontal track + switch arrows at each end (same
 * criterion as StatStrip / TabScrollX, see useScrollEdges: an arrow appears
 * on a side only if there's more content there; if everything fits, none).
 *
 * Arrows only for fine pointers (`pointer-fine`): mouse users have no
 * horizontal scroll gesture and the wheel doesn't move a horizontal track,
 * so arrows are their only way to reach later cards; touch screens /
 * trackpads just swipe, and arrows over the cards would only cover text.
 * Moves one card at a time (card width + gap), with snap-x for neat landing —
 * StatStrip's "page by 80%" would skip a whole card at once in a narrow
 * column that fits only one and a half.
 */
function CandidateStrip({
  listRef,
  children,
}: {
  /**
   * Hands the track's node back to the caller: clicking a card scrolls it
   * into view
   */
  listRef: (node: HTMLDivElement | null) => void;
  children: ReactNode;
}) {
  const { setEl, edge, dragClass } = useScrollEdges({ drag: true });
  const [el, setNode] = useState<HTMLDivElement | null>(null);
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      setEl(node);
      setNode(node);
      listRef(node);
    },
    [setEl, listRef],
  );
  const step = (dir: 1 | -1) => {
    const [a, b] = el ? [...el.children] : [];
    if (!el || !(a instanceof HTMLElement)) return;
    const w =
      b instanceof HTMLElement ? b.offsetLeft - a.offsetLeft : a.offsetWidth;
    el.scrollBy({ left: dir * w, behavior: 'smooth' });
  };
  const arrow =
    'absolute top-2.5 bottom-0 z-10 hidden items-center text-muted-foreground transition-colors hover:text-foreground pointer-fine:flex';
  return (
    <div className='relative mb-3.5'>
      <div
        ref={ref}
        className={cn(
          'scroll-x-only scrollbar-none flex snap-x snap-mandatory gap-2.5 pt-2.5',
          dragClass,
        )}
      >
        {children}
      </div>
      {/* The fade overlays the cards: it says "there's more" once more, and
          keeps half a card covered by an arrow from looking truncated;
          top-2.5 leaves the top strip of the track reserved for the "最优推荐"
          (Top pick) badge */}
      {edge.left ? (
        <button
          type='button'
          aria-label={t('option-candidates-scroll-left')}
          onClick={() => step(-1)}
          className={`${arrow} left-0 bg-gradient-to-r from-50% from-card to-transparent pr-5 pl-0.5`}
        >
          <ChevronLeft className='size-5' />
        </button>
      ) : null}
      {edge.right ? (
        <button
          type='button'
          aria-label={t('option-candidates-scroll-right')}
          onClick={() => step(1)}
          className={`${arrow} right-0 bg-gradient-to-l from-50% from-card to-transparent pr-0.5 pl-5`}
        >
          <ChevronRight className='size-5' />
        </button>
      ) : null}
    </div>
  );
}

/**
 * Scrolls the i-th card in the track into view (no-op if already fully
 * visible); moves only the track itself, without scrolling the page
 * vertically
 */
function revealCandidate(list: HTMLElement, i: number, smooth: boolean) {
  const card = list.children[i];
  if (!card) return;
  const box = list.getBoundingClientRect();
  const r = card.getBoundingClientRect();
  const dx =
    r.left < box.left
      ? r.left - box.left
      : r.right > box.right
        ? r.right - box.right
        : 0;
  if (dx !== 0)
    list.scrollBy({ left: dx, behavior: smooth ? 'smooth' : 'instant' });
}

/**
 * Skeleton for the right-hand match result: a placeholder while the left
 * side's conditions (expiries → option chain) are still loading.
 * Shaped like the real result card (title row + 3 candidates + description +
 * button), so the right column's height doesn't jump when data arrives.
 */
function MatchSkeleton({ label }: { label: string }) {
  return (
    <div
      aria-busy='true'
      className='rounded-lg border border-input bg-card p-4 md:p-4.5'
    >
      {/* The title placeholder is one size narrower (w-28): the loading copy
          is longer than the real "报价 5s 内更新" (Quotes update within 5s),
          and w-40 would push the copy to a second line on narrow screens,
          making the card height jump */}
      <div className='mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1'>
        <div className='h-3.5 w-28 animate-pulse rounded bg-secondary md:w-40' />
        <span className='text-[11px] text-faint'>{label}</span>
      </div>
      {/* Candidate card placeholders: same width as real cards
          (CANDIDATE_CARD_W), laid out horizontally; whatever doesn't fit is
          clipped */}
      <div className='mb-3.5 flex gap-2.5 overflow-hidden pt-2.5'>
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className={`${CANDIDATE_CARD_W} shrink-0 rounded-lg border border-input p-3.5`}
          >
            <div className='mt-1 h-3 w-32 animate-pulse rounded bg-secondary' />
            <div className='mt-1.5 mb-2.5 h-2.5 w-36 animate-pulse rounded bg-secondary/60' />
            <div className='flex flex-col gap-1.5'>
              {[0, 1, 2, 3, 4].map((r) => (
                <div
                  key={r}
                  className='flex items-center justify-between gap-4'
                >
                  <div className='h-2.5 w-12 animate-pulse rounded bg-secondary/60' />
                  <div className='h-2.5 w-16 animate-pulse rounded bg-secondary' />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      {/* Selected description placeholder */}
      <div className='mb-3.5 rounded-md border border-input bg-background px-3.5 py-3'>
        <div className='h-2.5 w-full animate-pulse rounded bg-secondary/60' />
        <div className='mt-2 h-2.5 w-4/5 animate-pulse rounded bg-secondary/60' />
      </div>
      {/* Order button placeholder (same height as the real py-3 button) */}
      <div className='h-11 w-full animate-pulse rounded-md bg-secondary' />
    </div>
  );
}

// ---------- Page ----------

export function OptionsNovicePage() {
  // Remembered so the 期权 nav entry reopens this mode (stores/ui optionMode)
  const setOptionMode = useUiStore((s) => s.setOptionMode);
  useEffect(() => setOptionMode('novice'), [setOptionMode]);
  const navigate = useNavigate();
  const location = useLocation();
  const carry = (location.state ?? undefined) as NoviceCarryState | undefined;
  const { asset: storedAsset, setAsset } = useUiStore();
  const [direction, setDirection] = useState<Direction>(
    carry?.direction ?? 'call',
  );
  // Arriving with an underlying (today's opportunity cards): the underlying
  // is a persisted global choice (UI store), so it can't be consumed as a
  // useState initial value like direction; it's synced into the store after
  // mount. The first frame still renders with the old underlying for one
  // beat; the extra round of expiries fetched is absorbed by the react-query
  // cache, unnoticeable.
  // Depends only on carry: the user manually switching underlying afterwards
  // won't be reverted by this.
  useEffect(() => {
    if (carry?.asset) setAsset(carry.asset);
  }, [carry?.asset, setAsset]);
  const [exchangeChoice, setExchangeChoice] = useState<OptionExchangeId | null>(
    null,
  );
  const [expiryChoice, setExpiryChoice] = useState<number | null>(null); // expiryTs
  const [tierChoice, setTierChoice] = useState<StyleTier | null>(null);
  /**
   * The input unit for the investment amount (the user's choice), default
   * USDT (coin-margined + USD input).
   * What actually takes effect is budgetUnit below: when the underlying has
   * no coin-margined contracts it narrows to the USD-margined tier.
   */
  const [budgetUnitChoice, setBudgetUnit] = useState<BudgetUnit>('usdt');
  const [budgetInput, setBudgetInput] = useState('200');
  /**
   * TP/SL strategy: null = not chosen manually, follows the list's default
   * strategy
   */
  const [templateChoice, setTemplateChoice] = useState<string | null>(null);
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
  } | null>(null);
  const [adhocOpen, setAdhocOpen] = useState(false);
  /**
   * The per-leg preview Sheet opened by the ⓘ next to the strategy name (no
   * longer permanently on the panel, see the comment below)
   */
  const [tpslDetailOpen, setTpslDetailOpen] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // —— Binding state and balance (no balance check for unbound exchanges) ——
  const { data: accounts } = useExchangeAccounts();
  const { data: portfolio } = usePortfolio();
  const boundIds = useMemo(
    () => new Set((accounts ?? []).map((a) => a.exchange)),
    [accounts],
  );
  // Default to the first bound option exchange; OKX if none is bound
  const exchange: OptionExchangeId =
    exchangeChoice ??
    OPTION_EXCHANGES.find((e) => boundIds.has(e.id))?.id ??
    'okx';
  const exMeta = OPTION_EXCHANGES.find((e) => e.id === exchange)!;
  const isBound = boundIds.has(exchange);
  // —— Underlying: narrowed from the exchange's list ——
  // The global underlying is shared by both pages (the pro page can pick SOL
  // on Deribit); if not in this exchange's list, show the list's first
  // without writing back to the store — switching back to Deribit keeps the
  // original
  const underlyings = hostOptionUnderlyings(exchange);
  const asset = assetOn(exchange, storedAsset);
  const units = unitsOf(exchange, asset);
  const budgetUnit: BudgetUnit = units.includes(budgetUnitChoice)
    ? budgetUnitChoice
    : 'usdc';
  /**
   * Option settlement type is derived from the unit: USDT / the underlying
   * coin both belong to the coin-margined chain, USDC uses the USD-margined
   * chain
   */
  const settle = SETTLE_BY_UNIT[budgetUnit];
  /**
   * After switching exchange / underlying, narrow the unit for the new
   * combination and **write the narrowed result back as the user's choice**.
   * Narrowing only at render time without writing back lets "by coin" lurk in
   * budgetUnitChoice: type 0.001 by coin on OKX/BTC → pick SOL on Deribit
   * (unit narrows to USDC, amount resets to 200) → switch back to OKX, the
   * underlying returns to BTC, the unit reverts to "by coin", and the input
   * shows 200 **BTC**.
   * Amount: once the unit changes, the old magnitude no longer applies; even
   * when both are by coin the magnitude varies with underlying/exchange
   * (0.001 BTC ≠ 0.001 ETH), so both cases reset to the new combination's
   * default preset.
   */
  const settleBudgetUnit = (
    nextExchange: OptionExchangeId,
    nextAsset: OptionUnderlying,
  ) => {
    const nextUnit: BudgetUnit = unitsOf(nextExchange, nextAsset).includes(
      budgetUnitChoice,
    )
      ? budgetUnitChoice
      : 'usdc';
    if (nextUnit !== budgetUnitChoice) setBudgetUnit(nextUnit);
    if (nextUnit !== budgetUnit || nextUnit === 'coin') {
      setBudgetInput(defaultBudget(nextUnit, nextExchange, nextAsset));
    }
  };
  /**
   * The order account currently selected for this exchange (#830): matching
   * and ordering both use it, and the masked key in the confirmation dialog is
   * its key too
   */
  const tradeAccount = useTradeAccount(exchange);
  const accountId = tradeAccount?.id;
  const setTradeAccount = useSetTradeAccount();
  const tradeTargets = useTradeTargetOptions(OPTION_EXCHANGES);
  const maskedKey = tradeAccount?.apiKeyMasked;
  const targetLabel = useTradeTargetLabel();
  // If the exchange's bound account is demo trading, mark it next to the
  // switcher (the same badge as the perps page): demo trading and live quotes
  // and positions are fully isolated, and without the badge users would think
  // they're ordering with real money
  const simulated = useExchangeSimulated(exchange);
  // —— Expiry: real expiries for the selected exchange × settlement type →
  // today/1D…7D (up to 7D) ——
  // Coin-margined and USD-margined list different expiries (e.g. OKX BTC has
  // 12 coin-margined, 9 USD-margined), so they must be fetched separately
  const expiriesQ = useExpiries(exchange, asset, settle);
  // Account list failed → market environment unknown → expiries/matching all
  // disabled (isPending stays true).
  // Without saying so, the page would be "加载中" (Loading) forever, and
  // expiriesQ's own failure branch would never be reached.
  const envError = useMarketEnvError();
  const expiryOptions = useMemo(() => {
    const now = Date.now();
    const startOfDay = (ts: number) => {
      const d = new Date(ts);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    };
    const today0 = startOfDay(now);
    const seen = new Set<number>();
    const opts: { ts: number; days: number; label: string }[] = [];
    // Upstream is already deduped in ascending time order; take the first N
    // after filtering (no longer cut at "within 7 days" — weekly/monthly
    // contracts beyond the daily expiries often have better liquidity, and a
    // 7-day cutoff would block them all)
    for (const ts of expiriesQ.data ?? []) {
      const days = Math.round((startOfDay(ts) - today0) / DAY_MS);
      if (days < 0 || seen.has(days)) continue;
      // Hide "今天" (Today) with less than 4 hours to expiry
      if (days === 0 && ts - now < TODAY_MIN_LEAD_MS) continue;
      seen.add(days);
      opts.push({
        ts,
        days,
        label: days === 0 ? t('option-today') : t('option-days', { days }),
      });
      if (opts.length >= QUICK_EXPIRY_COUNT) break;
    }
    return opts;
  }, [expiriesQ.data]);
  const activeExpiry =
    expiryOptions.find((o) => o.ts === expiryChoice) ??
    expiryOptions.find((o) => o.days >= 1) ??
    expiryOptions[0];
  // The default tier floats with expiry (today/1d → conservative, others →
  // balanced); once the user clicks a tier, their choice wins
  const defaultTier: StyleTier =
    (activeExpiry &&
      DEFAULT_TIER_BY_EXPIRY[
        (activeExpiry.days === 0
          ? 'today'
          : `${activeExpiry.days}d`) as ExpiryChoice
      ]) ??
    'balanced';
  const tier = tierChoice ?? defaultTier;

  // Market data: the underlying's perp price (quotes for the underlying
  // dropdown + converting coin-margined budgets to USD).
  // Both underlyings are needed — the unselected one in the dropdown also
  // shows price and change
  const perpTickers = useTickers('okx', ASSET_TICKER_SYMBOLS).data;
  const perpTickerOf = (a: OptionUnderlying) =>
    perpTickers?.find((tk) => tk.symbol === `${a}-USDT-PERP`)?.ticker;
  const perpTicker = perpTickerOf(asset);

  // —— Server-side matching: the budget is sent as is (budget + budgetCcy;
  // the server converts to USD at the chain's current price).
  // Converting isn't done on the frontend, so request params don't jitter
  // with quote ticks (polling cache and audit dedupe both rely on stable
  // params) ——
  const budget = Number.parseFloat(budgetInput) || 0;
  // Amount + unit are debounced as one: switching unit resets the amount at
  // the same time, and debouncing them separately would produce transient
  // "new unit × old value" requests (e.g. 4 USDT switched to BTC becomes
  // 4 BTC for one beat), firing an extra match and storing an extra audit
  // record. Switching across settlement types is naturally held back by the
  // expiry refetch, so there's no similar transient.
  const budgetReq = useMemo(
    () => ({
      budget: normBudget(budgetInput),
      budgetCcy: budgetUnit === 'coin' ? ('coin' as const) : ('usd' as const),
    }),
    [budgetInput, budgetUnit],
  );
  const debouncedBudgetReq = useDebounced(budgetReq, 350);
  const matchReq: AccountScoped<NoviceMatchRequest> | undefined = activeExpiry
    ? {
        exchange,
        // Which order book matching uses follows the account environment;
        // the server checks it again when ordering (#829)
        accountId,
        underlying: asset,
        settle,
        direction: direction === 'call' ? 'up' : 'down',
        expiryTs: activeExpiry.ts,
        tier,
        ...debouncedBudgetReq,
      }
    : undefined;
  const matchQ = useNoviceMatch(matchReq);
  const match = useMemo(
    () => (matchQ.data ? toMatchOutcome(matchQ.data) : undefined),
    [matchQ.data],
  );
  // Current price: prefer the chain's index price used by this match
  // (follows the selected exchange); fall back to the perp price when not
  // ready
  const coinPrice = match?.spot || Number(perpTicker?.last ?? 0);
  // USDT / USDC input is already a dollar magnitude; only a direct coin
  // amount needs multiplying by the current price (display/validation only)
  const budgetUsd = budgetUnit === 'coin' ? budget * coinPrice : budget;

  // —— Loading/failed states of the right-hand result area: expiries and
  // matching are one serial chain; while any segment is loading (including
  // expiries loading, so matchQ isn't enabled yet) the right side shows the
  // skeleton, and if any segment fails it shows retry ——
  const matchPending =
    envError === undefined &&
    (expiriesQ.isPending || (activeExpiry !== undefined && matchQ.isPending));
  // Only the single decision "should the right side show an error state" —
  // which segment failed and why is registered by each useReportLoadError
  // and told by the top summary bar; the error text isn't repeated here
  const matchError =
    envError !== undefined || expiriesQ.isError || matchQ.isError;
  const retryMatch = () => {
    if (envError) return envError.retry();
    if (expiriesQ.isError) expiriesQ.refetch();
    if (matchQ.isError) matchQ.refetch();
  };

  const candidates = match?.cards ?? [];
  const selected =
    candidates[Math.min(selectedIdx, Math.max(0, candidates.length - 1))];

  // When the candidate set changes (conditions changed and rematched,
  // selection reset to 0), the track's scrollLeft is still at the previous
  // set's position: the selected card may be out of view. Keyed on the
  // candidate set (not the 5s quote refresh), jump it back into view
  const [candidateList, setCandidateList] = useState<HTMLDivElement | null>(
    null,
  );
  const candidateKey = candidates.map((c) => c.symbol).join('|');
  const selectedCandidateIdx = Math.min(
    selectedIdx,
    Math.max(0, candidates.length - 1),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: align once only when the candidate set changes; if this followed selectedIdx, clicking a card (already smoothly scrolled in by revealCandidate) would get interrupted by a jump here
  useEffect(() => {
    if (candidateList)
      revealCandidate(candidateList, selectedCandidateIdx, false);
  }, [candidateList, candidateKey]);

  // Current price display: prefer the chain's index price (follows the
  // selected exchange); the change takes OKX perp 24h (display only)
  const spotDisplay = match?.spot || Number(perpTicker?.last ?? 0);
  /**
   * Each item's quote in the underlying dropdown: the selected one uses the
   * page's basis (chain index price), the others have only the perp price
   */
  const assetQuote = (a: OptionUnderlying) => {
    const tk = perpTickerOf(a);
    return {
      price: a === asset ? spotDisplay : Number(tk?.last ?? 0),
      changePct: tk ? Number(tk.change24hPct) : undefined,
    };
  };

  /**
   * USD-margined settlement currency name (per exchange: OKX = USD, Deribit =
   * USDC)
   */
  const usdCcy = usdSettleCcy(exchange);
  /**
   * The currency premium is actually paid in for this settlement type:
   * coin-margined pays in the underlying coin (the USDT tier too)
   */
  const settleCcy = settleCcyOf(exchange, settle, asset);
  /** Display name of the input unit */
  const unitLabel = budgetUnit === 'coin' ? asset : budgetUnit.toUpperCase();
  /**
   * The amount this order will actually deduct, in settleCcy — what the
   * balance check looks at: the USDT tier is typed in dollars, but what's
   * deducted is the coin amount derived at the current price, so it's
   * converted before comparing.
   * Without a current price it can't be converted: returns undefined (no
   * check, no conversion shown).
   */
  const budgetInSettleCcy =
    settle === 'usd'
      ? budget
      : budgetUnit === 'coin'
        ? budget
        : coinPrice > 0
          ? budgetUsd / coinPrice
          : undefined;
  /**
   * The conversion line under the input: coin amount ↔ dollars give each
   * other a sense of scale; USDC is already dollars, so not needed.
   * The USDT tier shows budgetInSettleCcy itself (not the rounded-down value
   * written back when switching unit), so it's the same number as the balance
   * line's "本单约需 x BTC" (This order needs about x BTC).
   */
  const equivNote =
    coinPrice <= 0
      ? undefined
      : budgetUnit === 'coin'
        ? `≈ $${fmtUsd(budgetUsd, 0)}`
        : budgetUnit === 'usdt' && budgetInSettleCcy !== undefined
          ? `≈ ${truncFixed(budgetInSettleCcy, 4)} ${asset}`
          : undefined;
  /** Displays a USD amount in the current input unit */
  const fmtBudgetAmount = (usd: number) =>
    budgetUnit === 'coin'
      ? coinPrice > 0
        ? `${truncFixed(usd / coinPrice, 4)} ${asset}`
        : '—'
      : `${fmtUsd(usd)} ${unitLabel}`;

  /**
   * Available balance takes the actual holding in the settlement currency
   * (not converted total equity): coin-margined looks at BTC/ETH,
   * USD-margined at the exchange's settlement currency (settleCcy) — this row
   * is what actually gets deducted when ordering.
   *
   * This **deliberately** doesn't use the pro page's "exchange basis"
   * (`useOptionMaxAvail`): that endpoint needs a specific contract to answer
   * the limit, while the novice budget check happens **before a contract is
   * chosen** (budget first, then novice-match picks the contract). The
   * balance row is the only basis available at this point, and slightly less
   * precision is acceptable — if it really can't be afforded, the order path
   * is still rejected by the exchange with the reason reported as is.
   */
  const settleAvailable = useMemo(() => {
    // Only the selected order account counts (#830): with multiple accounts
    // on one exchange, adding other accounts' balances means "looks
    // affordable, order rejected"; when the exchange has no usable account,
    // fall back to the per-exchange total (dev hosted, etc.)
    const rows = (portfolio?.accounts ?? []).filter(
      (a) =>
        a.exchange === exchange &&
        a.coinBalances &&
        (!accountId || a.accountId === accountId),
    );
    if (!rows.length) return undefined;
    return rows.reduce(
      (sum, a) =>
        sum +
        (a.coinBalances ?? [])
          .filter((b) => b.currency === settleCcy)
          .reduce((s, b) => s + Number(b.available), 0),
      0,
    );
  }, [portfolio, exchange, accountId, settleCcy]);

  const insufficient =
    isBound &&
    settleAvailable !== undefined &&
    budgetInSettleCcy !== undefined &&
    budgetInSettleCcy > settleAvailable;
  const dirWord = direction === 'call' ? 'Call' : 'Put';
  const moveWord = direction === 'call' ? t('misc-up') : t('misc-down');
  // —— TP/SL strategies (GET /templates): novice takes mode ∈ {novice, all}
  // ——
  const templatesQ = useTpslTemplates();

  // The four sections of this page that can fail independently are
  // registered in the page summary table: each keeps an in-place line +
  // retry, and only when two or more fail at once does a summary appear at
  // the top (rules in lib/load-errors.tsx)
  useReportLoadError('novice-account', t('option-account-info'), {
    isError: envError !== undefined,
    refetch: () => envError?.retry(),
  });
  useReportLoadError('novice-expiries', t('option-expiry'), expiriesQ);
  useReportLoadError('novice-chain', t('option-option-chain'), matchQ);
  useReportLoadError('novice-tpsl', t('shell-tp-sl-strategies'), templatesQ);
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
    () => toTemplateOptions(templatesQ.data, 'option', 'novice'),
    [templatesQ.data],
  );
  const templateOptions = useMemo(
    () => withAdhocOption(baseTemplateOptions, adhoc?.template),
    [baseTemplateOptions, adhoc],
  );
  // Use the manual choice if it's still in the list (the strategy may have
  // been deleted / had its scope changed), otherwise fall back to the default
  const templateId =
    templateChoice && templateOptions.some((o) => o.id === templateChoice)
      ? templateChoice
      : (templateOptions.find((o) => o.isDefault)?.id ?? TEMPLATE_NONE_ID);
  const activeTemplate =
    templateOptions.find((o) => o.id === templateId) ?? TEMPLATE_NONE_OPTION;
  /**
   * Near-expiry premium decay warning: the per-leg preview moved entirely
   * into the ⓘ Sheet, but this one line stays on the panel. It's a risk
   * notice, not a parameter description — novice has no fallback dialog like
   * the pro page's "pop once on selection" (see decayAlert in options-pro),
   * so tucking it into the Sheet would be as good as not saying it
   */
  const tpslDecayWarn =
    activeTemplate.template && rulesUsePremiumSource(activeTemplate.template)
      ? premiumDecayWarning(activeExpiry?.ts)
      : undefined;
  /**
   * Inputs for the trigger price preview (audit A9). The anchor is the
   * selected card's best ask — this order is placed as a limit at that price,
   * the same number and unit (USD/contract) as the "卖一价" (Best ask) shown
   * in the confirmation dialog.
   * underlying/spot both take the underlying's index price (same basis as
   * the server's fetchRefPrices); perp uses the OKX perp (the only stream the
   * panel subscribes to), which differs very slightly from Deribit's
   * reference price at order time, so the whole breakdown notes
   * "以下单成交时的实际参照价为准" (the actual reference price at fill time
   * prevails).
   */
  const tpslPreviewCtx: TpslPreviewCtx = {
    anchorPremium: selected?.askUsd,
    optionType: direction,
    refPrices: {
      underlying: match?.spot,
      spot: match?.spot,
      perp: Number(perpTicker?.last) || undefined,
    },
    fmtPremium: (n) => t('option-usd-v0-per-contract', { v0: fmtUsd(n) }),
    fmtUsd: (n) => `$${fmtUsd(n)}`,
    // Novice premium is "USD per contract", so the size on the same basis is
    // the contract count
    ...(selected ? { premiumSize: selected.qty } : {}),
    fmtPnl: (n) => `${n >= 0 ? '+$' : '-$'}${fmtUsd(Math.abs(n))}`,
  };
  const breakevenOk =
    selected && match?.expectedMovePct !== undefined
      ? Math.abs(selected.breakevenMovePct) <= match.expectedMovePct * 1.5
      : undefined;

  const resetMatch = () => setSelectedIdx(0);

  // —— Ordering: POST /options/orders after confirmation in the dialog.
  // match and auditId must share a source (both from the current matchQ
  // result); the server checks against the audit and rejects mistaken buys;
  // isPlaceholderData = parameters changed and the new result hasn't
  // returned, so the right column still renders old cards; ordering is
  // blocked in this window ——
  const orderM = usePlaceNoviceOrder();
  /**
   * Trade note draft (#1983), per account + underlying (shared with the
   * pro page, see tradeNoteDraftKey): the matched contract changes with
   * every budget / tier tweak, the reason doesn't
   */
  const noteDraft = useOrderNoteDraft(
    tradeNoteDraftKey('option', accountId ?? exchange, asset),
  );
  const matchStale = matchQ.isPlaceholderData;
  // Account-level gate (OKX: the account never enabled option trading).
  // Fail-open — true only when the exchange explicitly says it's not
  // enabled; anything unreadable is let through, see useOptionEligibility
  const { blocked: optionBlocked } = useOptionEligibility(exchange);
  // The order the panel highlights after "查看当前委托" (View current
  // orders) navigates; closeConfirm resets orderM.data, so the exchange
  // order ID is saved at the moment of navigation
  const [highlightOrderId, setHighlightOrderId] = useState<string>();
  const closeConfirm = () => {
    setConfirmOpen(false);
    orderM.reset();
  };
  const viewPlacedOrder = () => {
    setHighlightOrderId(orderM.data?.exchangeOrderId);
    closeConfirm();
    scrollToOptionActivity();
  };
  const submitOrder = () => {
    if (!matchReq || !match || !selected || orderM.isPending || matchStale)
      return;
    const note = noteDraft.take();
    orderM.mutate(
      {
        match: matchReq,
        auditId: match.auditId,
        symbol: selected.symbol,
        // Limit order at the best ask: matches the "卖一价" (Best ask) shown in
        // the confirmation dialog, so what you see is what you pay;
        // no TTL is sent, using the server default of 30 minutes (the dialog
        // copy says the same)
        priceOption: 'best',
        templateId:
          activeTemplate.id === TEMPLATE_NONE_ID
            ? undefined
            : activeTemplate.id,
        ...note.fields,
      },
      // Success shows OrderPlacedView in the dialog; the note warning (if
      // any) is a toast on top of it
      { onSuccess: note.accepted },
    );
  };

  // No-match copy and clickable adjustment suggestions (the system never
  // changes parameters silently; they apply only when the user clicks)
  const noMatch = match?.reason
    ? (() => {
        const suggestions: { label: string; onClick: () => void }[] = [];
        const nextExpiry = activeExpiry
          ? expiryOptions.find((o) => o.days > activeExpiry.days)
          : undefined;
        if (match.reason === 'budget_low' && match.minBudget) {
          const minBudget = match.minBudget;
          // The suggested value is converted to the selected input unit (coin
          // amounts rounded up to 4 decimals, so it still covers one minimum
          // lot after conversion)
          const minInUnit =
            budgetUnit === 'coin'
              ? coinPrice > 0
                ? Math.ceil((minBudget / coinPrice) * 1e4) / 1e4
                : undefined
              : minBudget;
          if (minInUnit !== undefined) {
            suggestions.push({
              label: t('option-raise-amount-amount-smallest-lot', {
                amount:
                  budgetUnit === 'coin'
                    ? `${minInUnit} ${asset}`
                    : `${fmtUsd(minInUnit)} ${unitLabel}`,
              }),
              onClick: () => setBudgetInput(String(minInUnit)),
            });
          }
        }
        if (tier !== 'steady') {
          suggestions.push({
            label: t('option-switch-steady-tier-money-spreads-tighter'),
            onClick: () => {
              setTierChoice('steady');
              resetMatch();
            },
          });
        }
        if (nextExpiry) {
          suggestions.push({
            label: t('option-try-label-expiry-instead-better-liquidity', {
              label: nextExpiry.label,
            }),
            onClick: () => {
              setExpiryChoice(nextExpiry.ts);
              resetMatch();
            },
          });
        }
        // suggestions.push({
        //   label: '改用永续合约表达这个观点 →',
        //   onClick: () => navigate('/perps'),
        // });
        const desc: Record<NoMatchReason, string> = {
          no_liquidity: t('option-v0-v1-every-spread-expiry-over', {
            v0: activeExpiry?.label ?? '—',
            v1: TIER_NAME[tier],
          }),
          no_tier_match: t('option-no-contract-near-delta-range-v0', {
            v0: activeExpiry?.label ?? '—',
            v1: TIER_NAME[tier],
            min: DELTA_RANGE_BY_TIER[tier].min,
            max: DELTA_RANGE_BY_TIER[tier].max,
          }),
          budget_low: t('option-budget-unitlabel-not-enough-buy-smallest', {
            budget,
            unitLabel,
            v2: match.minBudget
              ? t('option-about-v0-needed', {
                  v0: fmtBudgetAmount(match.minBudget),
                })
              : '',
          }),
          no_expiry: t('option-v1-expiry-name-has-no-tradable', {
            name: exMeta.name,
            v1: activeExpiry?.label ?? '—',
          }),
        };
        return { desc: desc[match.reason], suggestions };
      })()
    : undefined;

  return (
    <div>
      {/* Sub-header: novice/pro segmented switch + order exchange */}
      <div className='border-input border-b'>
        <div className='mx-auto flex max-w-360 items-center gap-2 px-4 py-3 md:gap-4 md:px-6'>
          <div className='flex rounded-lg border border-input bg-card p-0.75'>
            <button
              type='button'
              className='tap-h whitespace-nowrap rounded-md bg-primary px-3.5 py-1.75 font-bold text-[13px] text-primary-foreground md:px-4.5'
            >
              {t('option-quick')}
            </button>
            <button
              type='button'
              className='tap-h whitespace-nowrap rounded-md px-3.5 py-1.75 text-[13px] text-muted-foreground hover:text-foreground md:px-4.5'
              onClick={() => navigate('/options/pro')}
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
              onValueChange={(v) => {
                const target = decodeTradeTarget(v);
                const next = target.exchange as OptionExchangeId;
                if (target.accountId) setTradeAccount(next, target.accountId);
                // Switching account within the same exchange: the book
                // environment may change too (demo trading ⇄ live), so the
                // match is discarded and redone
                if (next === exchange) {
                  if (target.accountId !== accountId) resetMatch();
                  return;
                }
                setExchangeChoice(next);
                setExpiryChoice(null);
                // After switching exchange the underlying may narrow to
                // another one (different list); unit and amount follow the
                // post-switch combination
                settleBudgetUnit(next, assetOn(next, storedAsset));
                resetMatch();
              }}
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

      <div className='mx-auto max-w-360 px-4 py-4 md:px-6 md:py-6'>
        {/* Summary bar when multiple sections fail at once (not shown for a
            single failure; just the in-place line) */}
        <PageLoadAlert className='mb-3 md:mb-4' />
        {/* Two columns from 56rem rather than md: the left column is fixed at
            520px, so at md (768) the right column has only ~170px, which
            can't fit even one fixed-width candidate card (CANDIDATE_CARD_W +
            padding ≈ 292px), and the order button gets squeezed to one
            character per line. 56rem is the narrowest width where "the right
            column fits at least one whole card"; narrower than that, they
            stack */}
        <div className='grid gap-4 min-[56rem]:grid-cols-[520px_1fr]'>
          {/* Left: filter card (min-w-0 keeps the right column's horizontally
              scrolling content from widening the grid column) */}
          <div className='min-w-0 rounded-lg border border-input bg-card p-4 md:p-5.5'>
            {/* Underlying: the same row layout as TP/SL (label left, dropdown
                right).
                Dropdown items carry their own quotes, and when collapsed the
                trigger reuses the same JSX, so the current price needs no
                separate line. */}
            <div className='mb-4 flex items-center justify-between rounded-md border border-input bg-background px-3.5 py-2 text-xs'>
              <span className='text-muted-foreground'>
                {t('option-underlying')}
              </span>
              <Select
                value={asset}
                onValueChange={(v) => {
                  const a = v as OptionUnderlying;
                  setAsset(a);
                  setExpiryChoice(null);
                  settleBudgetUnit(exchange, a);
                  resetMatch();
                }}
              >
                <SelectTrigger className='border-transparent bg-transparent px-1 py-0.5 hover:border-transparent'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align='end'>
                  {underlyings.map((a) => {
                    const { price, changePct } = assetQuote(a);
                    return (
                      <SelectItem key={a} value={a}>
                        <span className='flex items-center gap-2'>
                          <span className='font-semibold'>{a}</span>
                          <span className='font-medium font-mono text-xs'>
                            {price > 0 ? `$${fmtPrice(price)}` : '—'}
                          </span>
                          {changePct !== undefined && (
                            <span
                              className={`font-mono text-xs ${changePct >= 0 ? 'text-up' : 'text-down'}`}
                            >
                              {fmtSignedPct(changePct)}
                            </span>
                          )}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>

            {/* Direction */}
            <div className='mb-4 grid grid-cols-2 gap-2'>
              <button
                type='button'
                onClick={() => {
                  setDirection('call');
                  resetMatch();
                }}
                className={`rounded-md border py-3 text-[15px] ${
                  direction === 'call'
                    ? 'border-up bg-up-muted font-semibold text-up'
                    : 'border-transparent bg-secondary text-muted-foreground hover:border-primary'
                }`}
              >
                {tNodes('option-call', {
                  v0: (
                    <span className='hidden md:inline'>
                      {t('option-buy-call')}
                    </span>
                  ),
                })}
              </button>
              <button
                type='button'
                onClick={() => {
                  setDirection('put');
                  resetMatch();
                }}
                className={`rounded-md border py-3 text-[15px] ${
                  direction === 'put'
                    ? 'border-down bg-down-muted font-semibold text-down'
                    : 'border-transparent bg-secondary text-muted-foreground hover:border-primary'
                }`}
              >
                {tNodes('option-put', {
                  v0: (
                    <span className='hidden md:inline'>
                      {t('option-buy-put')}
                    </span>
                  ),
                })}
              </button>
            </div>

            {/* Investment amount: digits only + at most 4 decimals (a text
                input avoids number's up/down stepper buttons).
                Placed before expiry — the unit decides the option settlement
                type, and the two settlement types don't share the same set of
                tradable expiries. */}
            <div className='relative mb-2 flex items-center justify-between rounded-md border border-input bg-background px-3.5 py-3'>
              {/* The label has a dashed underline + explanation: three units
                  map to only two settlement types, and that mapping must be
                  easy to look up */}
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type='button'
                    className='tap-area text-muted-foreground text-xs underline decoration-dotted underline-offset-2 hover:text-foreground'
                  >
                    {t('option-amount')}
                  </button>
                </TooltipTrigger>
                {/* The trigger hugs the card's left edge, so a 288px-wide
                    bubble without margin would butt against the viewport
                    edge */}
                <TooltipContent
                  collisionPadding={12}
                  className='max-w-72 leading-relaxed'
                >
                  {units.includes('coin') ? (
                    <p>
                      {tNodes(
                        'option-v0-coin-margined-both-pricing-settlement',
                        {
                          v0: <b>USDT / {asset}</b>,
                          asset,
                          v2: asset,
                          v3: asset,
                        },
                      )}
                    </p>
                  ) : (
                    <p>
                      {t('option-asset-options-exchange-usd-margined-only', {
                        asset,
                        exchange: exMeta.name,
                      })}
                    </p>
                  )}
                  <p className='mt-1.5'>
                    {tNodes('option-v0-usd-margined-both-pricing-settlement', {
                      v0: <b>{usdCcy}</b>,
                      usdCcy,
                    })}
                  </p>
                </TooltipContent>
              </Tooltip>
              <span className='flex items-center gap-1 font-mono font-semibold text-lg'>
                <input
                  type='text'
                  inputMode='decimal'
                  value={budgetInput}
                  onChange={(e) => {
                    if (BUDGET_INPUT_RE.test(e.target.value)) {
                      setBudgetInput(e.target.value);
                      resetMatch();
                    }
                  }}
                  className='w-24 bg-transparent text-right outline-none'
                />
                {units.length === 1 ? (
                  /* Only one unit (underlying without coin-margined
                     contracts): no single-option dropdown, just label it */
                  <span className='px-1 py-0.5 font-normal font-sans text-[11px] text-faint'>
                    {usdCcy}
                  </span>
                ) : (
                  <Select
                    value={budgetUnit}
                    onValueChange={(v) => {
                      const next = v as BudgetUnit;
                      const crossSettle =
                        SETTLE_BY_UNIT[next] !== SETTLE_BY_UNIT[budgetUnit];
                      setBudgetUnit(next);
                      // Within one settlement type (USDT ↔ underlying coin)
                      // only the unit changes: convert at the current price to
                      // keep the amount the user typed;
                      // across settlement types it's another contract family,
                      // the old magnitude no longer applies, so reset to the
                      // default preset.
                      const converted =
                        !crossSettle && coinPrice > 0
                          ? next === 'coin'
                            ? usdToCoinInput(budgetUsd, coinPrice)
                            : String(truncTo(budgetUsd, 0))
                          : undefined;
                      setBudgetInput(
                        converted && Number(converted) > 0
                          ? converted
                          : defaultBudget(next, exchange, asset),
                      );
                      // Switching settlement type changes the expiry set, so
                      // hand back to the default for reselection
                      if (crossSettle) setExpiryChoice(null);
                      resetMatch();
                    }}
                  >
                    <SelectTrigger className='gap-1 border-transparent bg-transparent px-1 py-0.5 font-normal font-sans text-[11px] text-faint hover:border-transparent hover:text-foreground'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align='end'>
                      <SelectItem value='usdt'>USDT</SelectItem>
                      <SelectItem value='coin'>{asset}</SelectItem>
                      <SelectItem value='usdc'>{usdCcy}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </span>
              {/* The line at the bottom right of the box: current settlement
                  type + conversion, both on the unit dropdown's side.
                  Settlement type — in the unit dropdown USDT and the
                  underlying coin are both coin-margined, so the unit alone
                  doesn't tell which contract family is used;
                  conversion — typing a coin amount adds a dollar sense of
                  scale, typing USDT conversely shows how many coins will be
                  deducted.
                  Absolutely positioned so it doesn't crowd the input row; the
                  box height is the same for all three units. */}
              <span className='absolute right-3.5 bottom-0.5 flex items-center gap-1.5 text-[11px] text-faint leading-none'>
                <span>
                  {settle === 'usd'
                    ? t('option-usd-margined-settled-usdccy', { usdCcy })
                    : t('option-coin-margined-settled-asset', { asset })}
                </span>
                {equivNote && <span className='font-mono'>{equivNote}</span>}
              </span>
            </div>
            <div className='mb-2 flex gap-1.5 font-medium font-mono text-xs'>
              {(budgetUnit === 'coin'
                ? coinPresetsOf(exchange, asset)
                : STABLE_PRESETS
              ).map((b) => (
                <button
                  type='button'
                  key={b}
                  onClick={() => {
                    setBudgetInput(String(b));
                    resetMatch();
                  }}
                  className={`tap-h flex-1 rounded-[5px] border px-0.5 py-2 text-center leading-tight ${
                    budget === b
                      ? 'border-primary bg-accent text-accent-foreground'
                      : 'border-input text-muted-foreground hover:border-primary'
                  }`}
                >
                  {budgetUnit === 'coin' ? b : `$${b}`}
                  {budgetUnit === 'coin' && coinPrice > 0 && (
                    <span className='block font-normal text-[10px] text-faint'>
                      ≈${fmtUsdCompact(b * coinPrice)}
                    </span>
                  )}
                </button>
              ))}
            </div>
            {/* Balance check: only for bound exchanges, and against the
                balance of the currency this settlement type actually deducts */}
            {isBound && settleAvailable !== undefined && (
              <div
                className={`mb-3 text-[11px] ${insufficient ? 'text-destructive' : 'text-faint'}`}
              >
                {t('option-exchange-available-balance-about-amount', {
                  exchange: exMeta.name,
                  amount:
                    settle === 'coin'
                      ? `${truncFixed(settleAvailable, 4)} ${asset}`
                      : `${fmtUsd(settleAvailable)} ${settleCcy}`,
                })}
                {/* The USDT tier is typed in dollars but compared against a
                    coin balance, so the coin amount this order actually needs
                    is written out too; otherwise "200 USDT 超出 0.0015 BTC 余额"
                    (200 USDT exceeds the 0.0015 BTC balance) looks like two
                    unrelated numbers */}
                {budgetUnit === 'usdt' &&
                  budgetInSettleCcy !== undefined &&
                  t('option-about-v0-asset-needed', {
                    v0: truncFixed(budgetInSettleCcy, 4),
                    asset,
                  })}
                {insufficient && t('option-amount-exceeds-balance')}
              </div>
            )}

            {/* Expiry: the real expiries for the selected exchange ×
                settlement type, the nearest 8 (same as the pro page's quick
                picks) */}
            <div className='mb-1.5 flex items-center gap-1 text-muted-foreground text-xs'>
              {tNodes('option-expiry-v0', {
                v0: (
                  <Tooltip>
                    {/* button trigger: both hover and click (focus) show the
                        explanation */}
                    <TooltipTrigger asChild>
                      <button
                        type='button'
                        aria-label={t('option-about-expiries')}
                        className='tap-area text-faint hover:text-foreground'
                      >
                        <Info size={12} />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {t('option-today-hidden-when-expiry-less-than')}
                    </TooltipContent>
                  </Tooltip>
                ),
              })}
            </div>
            {/* When 8 picks don't fit one line they scroll horizontally (no
                wrapping): the card height stays stable, so the style tiers /
                TP/SL below don't jump up and down when the underlying or
                exchange changes the number of picks.
                The scrollbar is hidden (like the candidate card row below) —
                8 picks routinely overflow, and a scrollbar would add a gray
                strip on narrow screens; the half-clipped pick on the right is
                itself the "you can swipe" hint. */}
            <div className='scroll-x-only scrollbar-none mb-4 flex gap-1.5 font-medium font-mono text-xs'>
              {/* This row is a horizontally scrolling flex, so anything put in
                  must be shrink-0 and nowrap — the two long error messages
                  used to lack that and got squeezed into a vertical strip over
                  the picks (LoadErrorLine has it built in) */}
              {envError && (
                <LoadErrorLine className='py-2' onRetry={envError.retry} />
              )}
              {!envError && expiriesQ.isPending && (
                <span className='py-2 font-sans text-muted-foreground'>
                  {t('option-loading-expiries')}
                </span>
              )}
              {!envError && expiriesQ.isError && (
                <LoadErrorLine
                  className='py-2'
                  onRetry={() => void expiriesQ.refetch()}
                />
              )}
              {expiriesQ.isSuccess && !expiryOptions.length && (
                <span className='py-2 font-sans text-muted-foreground'>
                  {tNodes('option-v0-has-no-tradable-expiry-right', {
                    v0: exMeta.name,
                  })}
                </span>
              )}
              {expiryOptions.map((o) => (
                <button
                  type='button'
                  key={o.ts}
                  onClick={() => {
                    setExpiryChoice(o.ts);
                    resetMatch();
                  }}
                  className={`tap-h shrink-0 rounded-[5px] border px-3 py-2 ${
                    activeExpiry?.ts === o.ts
                      ? 'border-primary bg-accent text-accent-foreground'
                      : 'border-input text-muted-foreground hover:border-primary'
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>

            {/* Style tier */}
            <div className='mb-1.5 text-muted-foreground text-xs'>
              {t('option-style')}
            </div>
            <div className='mb-4 grid grid-cols-3 gap-2 text-center'>
              {TIERS.map((opt) => (
                <button
                  type='button'
                  key={opt.tier}
                  onClick={() => {
                    setTierChoice(opt.tier);
                    resetMatch();
                  }}
                  className={`rounded-md border py-2.5 ${
                    tier === opt.tier
                      ? 'border-primary bg-accent'
                      : 'border-input hover:border-primary'
                  }`}
                >
                  <div
                    className={`text-[13px] ${tier === opt.tier ? 'font-semibold' : 'text-muted-foreground'}`}
                  >
                    {opt.name}
                  </div>
                  <div className={`text-[11px] ${opt.descClass}`}>
                    {opt.desc}
                  </div>
                </button>
              ))}
            </div>

            {/* TP/SL strategy: dropdown selection, the default strategy by
                default */}
            <div className='mb-1.5 flex items-center justify-between rounded-md border border-input bg-background px-3.5 py-2 text-xs'>
              <span className='text-muted-foreground'>{t('tpsl-tp-sl')}</span>
              {templatesQ.isPending ? (
                <span className='px-1 py-0.5 text-faint'>
                  {t('option-loading-strategies')}
                </span>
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
                          label: t('shell-options'),
                          to: '/options',
                        }),
                      });
                    // "自定义…" (Custom…) isn't a strategy either: the created
                    // one is selected only after the dialog is confirmed;
                    // canceling keeps the current selection unchanged
                    else if (v === TEMPLATE_ADHOC_ID) setAdhocOpen(true);
                    else setTemplateChoice(v);
                  }}
                >
                  <SelectTrigger className='border-transparent bg-transparent px-1 py-0.5 font-medium text-primary text-xs hover:border-transparent hover:brightness-108'>
                    {/* The strategy name and ⓘ are grouped so the ⓘ sits right
                        next to the name (the trigger is justify-between).
                        It lives inside the trigger (a <button>), so: ① it's a
                        span, not a button — a button inside a button is
                        invalid HTML; ② Radix's dropdown opens on pointerdown,
                        which must be stopped at this layer; ③ no tap-area — a
                        44px pseudo-element would cover a large part of the
                        trigger and steal "open the dropdown" */}
                    <span className='flex min-w-0 items-center gap-2'>
                      <SelectValue />
                      {activeTemplate.template ? (
                        // biome-ignore lint/a11y/useSemanticElements: the outside is already a <button> (the Radix trigger); a second one can't be nested
                        // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard users can still select via the dropdown and exit with the Sheet's own close key; this is just an optional extra entry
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
                          className='-my-1.5 shrink-0 cursor-pointer px-1 py-1.5 text-faint hover:text-foreground'
                        >
                          <Info size={14} />
                        </span>
                      ) : null}
                    </span>
                  </SelectTrigger>
                  <SelectContent align='end'>
                    {/* Layout (fixed head and tail, scrolling middle): see
                        TemplateSelectBody, shared by the three order panels */}
                    <TemplateSelectBody
                      head={
                        <SelectItem value={TEMPLATE_NONE_ID}>
                          {TEMPLATE_NONE_OPTION.name}
                        </SelectItem>
                      }
                      adhocId={adhoc?.template.id}
                      adhocDisabledReason={
                        selected ? undefined : t('tpsl-match-contract-first')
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
            </div>
            {/* The per-leg preview (trigger prices, execution type, breakeven
                sentence) is no longer permanently on the panel; it moved
                entirely into the Sheet behind the ⓘ next to the strategy name.
                Only three things that must be said up front stay here:
                strategies unavailable, no usable strategy, and the near-expiry
                premium decay warning */}
            <div className='mb-4 px-1'>
              {templatesQ.isError ? (
                <LoadErrorLine
                  label={t('option-strategies-unavailable-right-now-so-order')}
                  className='whitespace-normal text-[11px]'
                  onRetry={() => void templatesQ.refetch()}
                />
              ) : templatesQ.isSuccess && baseTemplateOptions.length === 1 ? (
                <div className='text-[11px] text-faint'>
                  {t('option-no-applicable-strategy-yet-create-one')}
                </div>
              ) : tpslDecayWarn ? (
                <div className='text-[11px] text-warning leading-relaxed'>
                  {tpslDecayWarn}
                </div>
              ) : null}
            </div>
            {adhocOpen ? (
              <OptionAdhocTpslDialog
                exchange={exchange}
                symbol={selected?.symbol ?? ''}
                // Anchor = the selected card's best ask (USD per contract)
                // and contract count: novice places a limit at the best ask
                // (see submitOrder). Used here only to print the preview; the
                // server re-anchors on the actual average fill price
                anchor={
                  selected
                    ? {
                        entry: String(selected.askUsd),
                        qty: String(selected.qty),
                      }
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
                {...(activeExpiry ? { expiryTs: activeExpiry.ts } : {})}
                onClose={() => setTpslDetailOpen(false)}
              />
            ) : null}
          </div>

          {/* Right: auto-match results */}
          <div className='flex min-w-0 flex-col gap-4'>
            {matchPending ? (
              /* While expiries aren't ready, chainQ is still disabled (also
                 isPending), so chainQ alone isn't enough — otherwise this gap
                 would wrongly show "未匹配到合适的期权" (No suitable option
                 matched) */
              <MatchSkeleton
                label={
                  expiriesQ.isPending
                    ? t('option-fetching-name-expiries', { name: exMeta.name })
                    : t('option-fetching-live-name-quotes', {
                        name: exMeta.name,
                      })
                }
              />
            ) : matchError ? (
              <div className='rounded-lg border border-input bg-card px-6 py-8 text-center'>
                <LoadErrorLine
                  label={t('option-no-match-available-right-now')}
                  onRetry={retryMatch}
                />
              </div>
            ) : selected ? (
              <div className='rounded-lg border border-input bg-card p-4 md:p-4.5'>
                <div className='mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1'>
                  <span className='font-semibold text-[13px]'>
                    {tNodes('option-auto-match-v0-candidate', {
                      v0: candidates.length,
                    })}
                  </span>
                  <span className='text-[11px] text-faint'>
                    {tNodes('option-quotes-refresh-within-5s-v0', {
                      v0: exMeta.name,
                    })}
                  </span>
                </div>

                {/* Candidate cards: fixed-width horizontal scroll (see
                    CANDIDATE_CARD_W / CandidateStrip).
                    Selection follows clicks only; swiping and arrows are just
                    "looking": small screens used to "select whichever card it
                    snaps to", and after unifying all widths onto one track,
                    clicking an arrow to view the next card would also change
                    the selection — the user didn't click a card, yet the one
                    to be ordered changed (user feedback on 10-16). The
                    description and order button below always match the
                    highlighted card, not the viewport */}
                <CandidateStrip listRef={setCandidateList}>
                  {candidates.map((c, i) => {
                    const isSelected =
                      i === Math.min(selectedIdx, candidates.length - 1);
                    return (
                      <button
                        type='button'
                        key={c.symbol}
                        onClick={(e) => {
                          setSelectedIdx(i);
                          const list = e.currentTarget.parentElement;
                          if (list) revealCandidate(list, i, true);
                        }}
                        className={`${CANDIDATE_CARD_W} relative shrink-0 snap-start rounded-lg border p-3.5 text-left ${
                          isSelected
                            ? 'border-primary bg-accent'
                            : 'border-input hover:border-primary'
                        }`}
                      >
                        {i === 0 && (
                          <span className='absolute -top-2 left-3 rounded bg-primary px-2 py-0.5 font-bold text-[10px] text-primary-foreground'>
                            {t('option-best-match')}
                          </span>
                        )}
                        <div className='mt-1 whitespace-nowrap font-mono font-semibold text-xs'>
                          {c.symbol}
                        </div>
                        <div
                          className={`mt-1 mb-2.5 text-[10px] ${c.labelClass}`}
                        >
                          {tNodes('option-v0-v1-spread-v2-oi-v3', {
                            v0: c.riskLabel,
                            v1: truncFixed(c.delta, 2),
                            v2: truncFixed(c.spreadPct, 1),
                            v3: fmtUsd(c.oi, 0),
                          })}
                        </div>
                        <div className='flex flex-col gap-1 whitespace-nowrap font-mono text-[11px] text-muted-foreground [&>div]:gap-3'>
                          <div className='flex justify-between'>
                            <span>{t('option-premium')}</span>
                            <span className='font-semibold text-foreground'>
                              ${fmtUsd(c.premium)}
                            </span>
                          </div>
                          <div className='flex justify-between'>
                            <span>{t('option-can-buy')}</span>
                            <span className='text-foreground'>
                              {tNodes('option-v0-contract-v1-asset', {
                                v0: c.qty,
                                v1: c.coinQty,
                                asset,
                              })}
                            </span>
                          </div>
                          <div className='flex justify-between'>
                            <span>{t('positions-leverage')}</span>
                            <span className='text-foreground'>
                              ~{fmtLeverage(c.leverage)}
                            </span>
                          </div>
                          <div className='flex justify-between'>
                            <span>{t('option-max-loss')}</span>
                            <span className='text-down'>
                              -${fmtUsd(c.premium)}
                            </span>
                          </div>
                          <div className='flex justify-between'>
                            <span>
                              {tNodes('option-needs-moveword-break-even', {
                                moveWord,
                              })}
                            </span>
                            <span className='font-semibold text-foreground'>
                              {fmtSignedPct(c.breakevenMovePct)}
                            </span>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </CandidateStrip>

                {/* Selected description: computed from live data (mind the
                    sign of the up/down direction) */}
                <div className='mb-3.5 rounded-md border border-input bg-background px-3.5 py-3 text-muted-foreground text-xs'>
                  {tNodes('option-selected-v0-expiry-asset-must-v2', {
                    v0:
                      selectedIdx === 0
                        ? t('option-best-match')
                        : selected.riskLabel,
                    asset,
                    v2:
                      direction === 'call' ? t('tpsl-rises') : t('tpsl-falls'),
                    v3: (
                      <b className='font-mono text-foreground'>
                        {fmtSignedPct(selected.breakevenMovePct)}
                      </b>
                    ),
                    v4: fmtPrice(selected.breakevenPrice),
                    v5: asset,
                    moveWord,
                    v7: (
                      <b className='font-mono text-foreground'>
                        +{fmtLambdaPct(selected.lambda)}
                      </b>
                    ),
                    v8:
                      match?.expectedMovePct !== undefined &&
                      tNodes('option-implied-move-expiry-v0-estimated-from', {
                        v0: (
                          <b className='font-mono text-up'>
                            {truncFixed(match.expectedMovePct, 2)}%
                          </b>
                        ),
                        v1: breakevenOk ? (
                          t('option-within-reasonable-range')
                        ) : (
                          <span className='text-warning'>
                            {t('option-move-needed-over-1-5-expected')}
                          </span>
                        ),
                      }),
                  })}
                </div>

                <div className='mb-2 text-center text-[10px] text-faint md:hidden'>
                  {tNodes('option-needs-v1-move-break-even-v3', {
                    moveWord,
                    v1: fmtSignedPct(selected.breakevenMovePct),
                    v2: moveWord,
                    v3: fmtLambdaPct(selected.lambda),
                    v4:
                      match?.expectedMovePct !== undefined &&
                      t('option-implied-move-v0-v1', {
                        v0: truncFixed(match.expectedMovePct, 2),
                        v1: breakevenOk ? ' ✓' : ' ⚠',
                      }),
                    v5:
                      activeTemplate.id !== TEMPLATE_NONE_ID &&
                      t('option-strategy-name-enabled', {
                        name: activeTemplate.name,
                      }),
                  })}
                </div>

                {isBound ? (
                  <>
                    <div className='flex gap-2.5'>
                      <button
                        type='button'
                        onClick={() => setConfirmOpen(true)}
                        disabled={insufficient || matchStale || optionBlocked}
                        // Neutral gray when ordering isn't possible, so a
                        // semi-transparent up/down color doesn't still look
                        // clickable
                        className={`flex-1 rounded-md py-3 font-bold text-sm hover:brightness-108 disabled:cursor-not-allowed ${
                          insufficient
                            ? 'bg-secondary text-muted-foreground'
                            : direction === 'call'
                              ? 'bg-up text-up-foreground'
                              : 'bg-down text-down-foreground'
                        }`}
                      >
                        {insufficient
                          ? t('option-insufficient-balance')
                          : t('option-buy-dirword', { dirWord })}
                      </button>
                      <button
                        type='button'
                        onClick={() =>
                          // Carry the currently matched and selected context
                          // to the pro page (including the selected order
                          // exchange and settlement type).
                          // The pro page supports both settlement types, so
                          // the contract fields (expiry / strike / contracts)
                          // are carried too; the unified symbol's
                          // split('-') indexes are the same under both
                          // settlement types (USD-margined just has an
                          // underscore in the first segment).
                          navigate('/options/pro', {
                            state: {
                              exchange,
                              templateId,
                              ...(adhoc ? { adhoc } : {}),
                              settle,
                              expiryTs: activeExpiry?.ts,
                              strike: Number(selected.symbol.split('-')[2]),
                              side: direction,
                              lots: selected.qty,
                            } satisfies ProCarryState,
                          })
                        }
                        className='rounded-md border border-input px-4 py-3 text-[13px] text-muted-foreground hover:border-primary'
                      >
                        {t('option-open-pro-view')}
                      </button>
                    </div>
                    <TradeNoteOrderEntry
                      doc={noteDraft.doc}
                      onChange={noteDraft.set}
                      subtitle={asset}
                      className='mt-2'
                    />
                    {optionBlocked && <OptionEligibilityGate />}
                  </>
                ) : (
                  /* Selected exchange not bound: the order entry is replaced
                     by binding guidance + sign-up cashback guidance;
                     "在专业版中查看" (View in pro) is hidden as well, so the
                     way forward converges on bind/sign up (the top segments
                     still lead to the pro page) */
                  <div className='flex flex-col gap-2 md:flex-row'>
                    <button
                      type='button'
                      onClick={() =>
                        navigate(`/api-binding?exchange=${exMeta.name}`)
                      }
                      className='flex-1 rounded-md bg-primary py-3 font-bold text-primary-foreground text-sm hover:brightness-108'
                    >
                      {tNodes('option-connect-v0-api-key-order', {
                        v0: exMeta.name,
                      })}
                    </button>
                    <a
                      href={`/register/${exMeta.id}`}
                      target='_blank'
                      rel='noreferrer'
                      className='flex-1 rounded-md border border-input py-3 text-center text-[13px] text-muted-foreground hover:border-primary'
                    >
                      {optionSignupCtaLabel(
                        exMeta.name,
                        EXCHANGE_SIGNUPS[exMeta.id].benefit,
                      )}
                    </a>
                  </div>
                )}
              </div>
            ) : (
              /* No match: reason + clickable adjustment suggestions */
              <div className='rounded-lg border border-input bg-card px-6 py-6 text-center'>
                <div className='mb-2.5 text-[26px]'>🔍</div>
                <div className='mb-2 font-bold text-[15px]'>
                  {t('option-no-suitable-option-found')}
                </div>
                <div className='mb-4 text-muted-foreground text-xs leading-relaxed'>
                  {noMatch?.desc ??
                    t('option-no-tradable-contract-under-these-settings')}
                </div>
                <div className='flex flex-col gap-2 text-[13px]'>
                  {(noMatch?.suggestions ?? []).map((s) => (
                    <button
                      type='button'
                      key={s.label}
                      onClick={s.onClick}
                      className='rounded-lg border border-input bg-background py-3 hover:border-primary'
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Current orders / current positions: account-level,
            cross-exchange data (doesn't change with the order exchange
            above), sharing the same panel with the pro page */}
        <OptionActivityPanel highlightOrderId={highlightOrderId} />
      </div>

      {/* Order confirmation: bottom Sheet on mobile / centered dialog on
          desktop (the shell is shared with the pro page) */}
      {confirmOpen && selected && (
        <OrderConfirmShell onClose={closeConfirm} closable={!orderM.isPending}>
          {orderM.isSuccess ? (
            <OrderPlacedView
              placed={orderM.data}
              asset={asset}
              settle={settle}
              coinPrice={coinPrice}
              onClose={closeConfirm}
              onViewOrders={viewPlacedOrder}
            />
          ) : (
            <>
              <div className='mb-1 font-bold text-base'>
                {tNodes('option-confirm-buy-dirword', { dirWord })}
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
                    {selected.symbol}
                  </span>
                </div>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('option-order-type')}
                  </span>
                  <span>
                    {tNodes('option-limit-ask-v0-contract-valid-30', {
                      v0: fmtUsd(selected.askUsd),
                    })}
                  </span>
                </div>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('option-size-premium')}
                  </span>
                  <span className='font-mono'>
                    {tNodes('option-v0-contract-v1-asset-v3', {
                      v0: selected.qty,
                      v1: selected.coinQty,
                      asset,
                      v3: fmtUsd(selected.premium),
                    })}
                  </span>
                </div>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('option-leverage-notional-premium')}
                  </span>
                  <span className='font-mono'>
                    ~{fmtLeverage(selected.leverage)}
                  </span>
                </div>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('option-fee-est')}
                  </span>
                  <span className='font-mono'>${fmtUsd(selected.fee)}</span>
                </div>
                <div className='flex justify-between'>
                  <span className='text-muted-foreground'>
                    {t('option-max-loss')}
                  </span>
                  <span className='font-mono font-semibold text-[13px] text-down'>
                    -${fmtUsd(selected.premium + selected.fee)}
                  </span>
                </div>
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
                {noteDraft.doc && (
                  <div className='flex justify-between gap-3'>
                    <span className='shrink-0 text-muted-foreground'>
                      {t('trade-note-title')}
                    </span>
                    <span className='truncate'>
                      {tradeNoteOneLine(noteDraft.doc)}
                    </span>
                  </div>
                )}
              </div>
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
                  disabled={orderM.isPending || matchStale}
                  className={`flex-1 rounded-lg py-3 font-bold text-[15px] hover:brightness-108 disabled:cursor-not-allowed disabled:opacity-60 ${
                    direction === 'call'
                      ? 'bg-up text-up-foreground'
                      : 'bg-down text-down-foreground'
                  }`}
                >
                  {orderM.isPending ? (
                    t('auth-submitting')
                  ) : (
                    <>
                      <span className='md:hidden'>
                        {t('option-slide-confirm')}
                      </span>
                      <span className='hidden md:inline'>
                        {t('option-place-order')}
                      </span>
                    </>
                  )}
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
