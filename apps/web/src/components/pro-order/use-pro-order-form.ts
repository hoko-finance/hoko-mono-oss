import type {
  EntryTriggerSource,
  Order,
  ProOrderRequest,
  ProTimeInForce,
} from '@hoko/schemas';
import {
  CONDITIONAL_LIMIT_TTL_MINUTES,
  MARKET_LIMIT_DEFAULT_TTL_MINUTES,
} from '@hoko/schemas';
import { useMemo, useState } from 'react';
import { useZonedInputValue } from '@/hooks/use-zoned-input-value';
import type { MessageKey } from '@/i18n';
import { defaultPlanTriggerSource } from '@/lib/trigger-source-labels';
import { type TtlUnit, ttlToMinutes } from '@/lib/ttl';
import type { ProOrderTab } from './order-type-tabs';

/**
 * Order price mode; the value is the request-level priceOption (ask / bid /
 * mark price / custom).
 *
 * These four values are **criteria**, not copy: the request body carries
 * them directly and they're also the dropdown's value. UI names are looked
 * up via PRICE_MODE_LABEL. They used to store the Chinese original text
 * (doubling as the dictionary key); the #213 slug migration changed them to
 * the request-level values, eliminating a Chinese → code mapping table.
 */
export const PRICE_MODES = [
  'ask',
  'bid',
  'mark',
  'custom',
] as const satisfies readonly NonNullable<ProOrderRequest['priceOption']>[];
export type PriceMode = (typeof PRICE_MODES)[number];
export const PRICE_MODE_LABEL = {
  ask: 'order-best-ask',
  bid: 'order-best-bid',
  mark: 'order-mark-price',
  custom: 'order-custom',
} as const satisfies Record<PriceMode, MessageKey>;

/**
 * A plan order's "执行价格" (Execution price) has only these three tiers, no
 * custom (#793): a plan order's price is only taken **at the moment it
 * fires**, so at submit the user isn't facing a price but "which tier to
 * take it from then". Previously two dropdowns were stacked, "execution
 * (limit/market) × price mode (four tiers)"; market execution and "limit +
 * ask" take the price identically in the engine (both place GTC at the ask
 * on fire), differing only in a default expiry — once #792 unified the
 * expiry for plan orders, the two dropdowns had only one real decision point
 * left.
 *
 * The request layer still accepts `execution:'market'` and `customPrice`
 * (old PWA-cached bundles, idempotent replays); this form just no longer
 * sends them.
 */
export const PLAN_PRICE_MODES = [
  'ask',
  'bid',
  'mark',
] as const satisfies readonly PriceMode[];
export type PlanPriceMode = (typeof PLAN_PRICE_MODES)[number];

/**
 * Is this order's order price taken **at the moment it fires** — rather
 * than now, or at submit?
 *
 * A plan order freezes only the **mode** into its snapshot at creation
 * (`conditional-orders.ts` persists `priceOption: 'ask'`, no price number);
 * on fire the engine fetches the book live for the price at that time
 * (`executor.ts`'s `case 'bid'/'ask'` → `bookTop`). The trigger may fire
 * days later, and the ask then has nothing to do with the number now.
 *
 * Of the four modes **only `custom` is a truly frozen price** (`customPrice`
 * in the snapshot); the other three (ask/bid/mark price) follow the market.
 * Since #793 plan orders only offer those three (PLAN_PRICE_MODES); the
 * `custom` branch stays because priceMode is state shared across tabs, and
 * the criterion shouldn't hold only because "the UI can't select it".
 * Regular (non-plan) paths aren't included: they also take the price at
 * submit, but only seconds after the user clicks confirm, not worth a hint.
 *
 * **Single source**: the confirm dialog's four places (order price,
 * "≈$/张" (≈$ per contract), the fill-semantics note line, required premium)
 * and the ⓘ on the order form's order-price field all read it. Scattered
 * into five `isPlan && …` checks, missing one when adding a sixth display
 * point wouldn't error; it would just quietly add a non-binding promise.
 *
 * Lives in the form logic layer rather than `confirm-pricing`: it answers
 * "will this form's current price be re-taken"; the form itself and the
 * confirm dialog are two display points of the same question, so the
 * criterion shouldn't belong to either.
 */
export function priceTakenAtTrigger(form: {
  isPlan: boolean;
  priceMode: PriceMode;
}): boolean {
  return form.isPlan && form.priceMode !== 'custom';
}

/**
 * Order price input: digits only + at most 6 decimals (coin-margined
 * premiums start at the 0.0001 magnitude; USDT-margined is an absolute USD
 * price, also enough). Lives in the form logic layer rather than the
 * component — plan-order trigger prices use it too.
 */
export const PRICE_INPUT_RE = /^\d*(\.\d{0,6})?$/;

/**
 * Strips trailing zeros and a dangling decimal point ('0.0100' → '0.01',
 * '1.' → '1')
 */
export const normDecimal = (s: string) => {
  const trimmed = s.trim();
  if (!trimmed.includes('.')) return trimmed;
  return trimmed.replace(/0+$/, '').replace(/\.$/, '');
};

/**
 * Initial values for each field: everything returns here on tab switch
 * (first mount and post-switch have the same shape)
 */
const DEFAULT_PRICE_MODE: PriceMode = 'ask';
const DEFAULT_TIF: Exclude<ProTimeInForce, 'gtc'> = 'postOnly';
/**
 * The underlying index first, except in paper mode, which offers the
 * option's own mark / last only (trigger-source-labels.ts, epic #1997;
 * mode rather than host since epic #2346)
 */
const DEFAULT_TRIGGER_SOURCE: EntryTriggerSource = defaultPlanTriggerSource();

/**
 * **Order-type-related** state and request construction for the pro order
 * form.
 *
 * Why one hook: the four tabs' visibility matrix, field exclusions (market
 * forbids sending a price mode, plan orders forbid timeInForce…) and
 * request construction are three faces of the same thing; scattered across
 * the page they'd inevitably drift — the server answers these combinations
 * with an **explicit 422**, not a silent ignore.
 */
export function useProOrderForm(opts?: {
  /**
   * **Page-side** fields reset together on tab switch (order quantity, TP/SL
   * strategy…). Called once, only when the tab actually changes; this state
   * isn't owned by this hook, but "switching order type = clearing the form"
   * has to be one thing — split into two halves in two places, it would
   * inevitably drift.
   */
  onSwitchTab?: () => void;
}) {
  const [tab, setTab] = useState<ProOrderTab>('limit');
  const [priceMode, setPriceMode] = useState<PriceMode>(DEFAULT_PRICE_MODE);
  const [customPrice, setCustomPrice] = useState('');
  const [timeInForce, setTimeInForce] =
    useState<Exclude<ProTimeInForce, 'gtc'>>(DEFAULT_TIF);
  const [triggerSource, setTriggerSource] = useState<EntryTriggerSource>(
    DEFAULT_TRIGGER_SOURCE,
  );
  const [triggerPrice, setTriggerPrice] = useState('');
  // Wall time in the display time zone; a zone switch keeps the instant
  const [closeAt, setCloseAt] = useZonedInputValue();
  const [ttlInput, setTtlInput] = useState('');
  const [ttlUnit, setTtlUnit] = useState<TtlUnit>('min');
  /**
   * "Explicitly no expiry" — **only meaningful on paths where the server
   * fills in a default** (market-limit orders, plan orders), and distinct
   * from "left empty": empty = don't send ttlMinutes, the server fills the
   * default; ticked = send an explicit `null`, which the server keeps as is
   * (`effectiveTtlMinutes` treats the two differently, and the idempotency
   * digest counts them as two). Limit/advanced-limit paths never fill a
   * default — empty already means none — so this toggle has no effect there.
   */
  const [noTtl, setNoTtl] = useState(false);
  /**
   * The user chose "先撤平仓单再下单" (Cancel close orders first, then place)
   * in the STP prompt; reset every time the confirm dialog opens
   */
  const [cancelConflicts, setCancelConflicts] = useState(false);

  const isMarket = tab === 'market';
  const isPlan = tab === 'plan';
  const isAdvanced = tab === 'advanced';
  /**
   * Price mode/custom price: **forbidden** on the market tab. Plan orders
   * always carry a price mode (since #793 this form only sends
   * `execution:'limit'`; market execution is the "卖一价" (Ask price) tier).
   */
  const usesPriceOption = !isMarket;
  /**
   * IOC/FOK terminate immediately, so the expiry field is meaningless (the
   * server also returns 422). **Hiding must come with not sending** —
   * ttlInput/noTtl are state shared by all four tabs; hiding only the UI
   * would quietly carry the previous tab's value into the request.
   *
   * Plan orders **do show** this field (#792): it governs how long the buy
   * order the engine places after firing rests, counted from placement — not
   * the lifetime of the trigger condition itself (which still lasts until
   * contract expiry). It used to be hidden on the grounds that "the fire time
   * is unknown, so the resting duration can't be set" — but a resting
   * duration is relative to placement anyway, unrelated to when it fires;
   * hiding it meant the limit-execution order placed on fire rested GTC until
   * contract expiry.
   */
  const usesTtl = !(isAdvanced && timeInForce !== 'postOnly');
  /**
   * Timed close is likewise hidden for plan orders: closeAt is an **absolute
   * time** with no constraint relative to the unknown entry time — if the
   * trigger fires just before closeAt, it opens and immediately closes,
   * paying the spread both ways. Expressing "hold for how long" needs a
   * duration relative to the fill time, which is a different thing (see
   * TODO). Same as above: hidden in the UI and not sent, since closeAt is
   * also state shared across tabs.
   */
  const usesCloseAt = !isPlan;

  /**
   * Forms where the field is unavailable (IOC/FOK, plan orders) count as
   * "not filled": display and request share one source
   */
  const explicitTtl = usesTtl ? ttlToMinutes(ttlInput, ttlUnit) : undefined;
  /**
   * Market-limit order (criterion shares its source with schemas'
   * effectiveMarketLimit). That side still recognizes "plan order + market
   * execution"; this form no longer sends that shape since #793, leaving
   * only the market tab.
   */
  const isMarketLimitPath = isMarket;
  /**
   * Default expiry the server fills in when left empty (same source as
   * schemas' effectiveTtlMinutes): 3 minutes for market-limit orders, 30
   * minutes for plan-order limit execution, none for the rest (undefined).
   */
  const defaultTtlMinutes = isMarketLimitPath
    ? MARKET_LIMIT_DEFAULT_TTL_MINUTES
    : isPlan
      ? CONDITIONAL_LIMIT_TTL_MINUTES
      : undefined;
  /**
   * The user **explicitly** chose no expiry on a path with a default → the
   * request carries `ttlMinutes: null`
   */
  const explicitNoTtl =
    usesTtl &&
    defaultTtlMinutes !== undefined &&
    noTtl &&
    explicitTtl === undefined;
  /**
   * Expiry **for display**: when empty the server fills in a default, and
   * the UI must show it as a visible number
   * ("余量将以 X 价挂 N 分钟，到期自动撤单" (Remainder rests at price X for N
   * minutes, auto-canceled on expiry)) rather than leave the user guessing.
   * Returns undefined when "不设有效期" (No expiry) was explicitly chosen —
   * that's the user's own choice, so the default shouldn't be shown.
   */
  const effectiveTtlForDisplay = explicitNoTtl
    ? undefined
    : (explicitTtl ?? defaultTtlMinutes);

  /**
   * Switching tab = switching order form, so **the whole form resets to
   * initial values** (including page-side order quantity and TP/SL). Not just
   * the ones that "no longer apply": price mode, time-in-force, expiry and
   * timed close still "apply" in most combinations, and carrying them across
   * forms means the user thinks they're filling a new order while actually
   * submitting the previous tab's leftovers — quantity is especially fatal,
   * since the button's "买入 N 张" (Buy N contracts) follows the old value.
   */
  const switchTab = (next: ProOrderTab) => {
    if (next === tab) return;
    setPriceMode(DEFAULT_PRICE_MODE);
    setCustomPrice('');
    setTimeInForce(DEFAULT_TIF);
    setTriggerSource(DEFAULT_TRIGGER_SOURCE);
    setTriggerPrice('');
    setCloseAt('');
    setTtlInput('');
    setTtlUnit('min');
    setNoTtl(false);
    setCancelConflicts(false);
    setTab(next);
    opts?.onSwitchTab?.();
  };

  /**
   * Request construction: the four tabs' differences are expressed **only
   * here**, once.
   * - Market = orderType:'market' (no price mode/TIF);
   * - Advanced limit = orderType:'limit' + timeInForce;
   * - Plan order = orderType:'limit' + entryTrigger (execution always limit;
   *   the price goes through the price mode).
   */
  const buildRequest = (ctx: {
    exchange: ProOrderRequest['exchange'];
    underlying: ProOrderRequest['underlying'];
    settle: ProOrderRequest['settle'];
    expiryTs: number;
    symbol: string;
    quantity: string;
    templateId?: string;
    closeAtTs?: number;
  }): ProOrderRequest => {
    return {
      exchange: ctx.exchange,
      underlying: ctx.underlying,
      settle: ctx.settle,
      expiryTs: ctx.expiryTs,
      symbol: ctx.symbol,
      quantity: ctx.quantity,
      orderType: isMarket ? 'market' : 'limit',
      ...(usesPriceOption
        ? {
            priceOption: priceMode,
            ...(priceMode === 'custom'
              ? { customPrice: normDecimal(customPrice) }
              : {}),
          }
        : {}),
      ...(isAdvanced ? { timeInForce } : {}),
      // The three states must stay distinct: a number = explicit value;
      // "不设" (None) ticked on a path with a default = explicit null; otherwise
      // empty = **omit** the field (the server fills the default). Sending
      // empty as the default would make "user didn't choose" and "user chose
      // 3" collide as the same order in the idempotency digest.
      ...(usesTtl
        ? explicitTtl !== undefined
          ? { ttlMinutes: explicitTtl }
          : explicitNoTtl
            ? { ttlMinutes: null }
            : {}
        : {}),
      ...(ctx.templateId ? { templateId: ctx.templateId } : {}),
      ...(isPlan && Number(triggerPrice) > 0
        ? {
            entryTrigger: {
              source: triggerSource,
              price: normDecimal(triggerPrice),
              execution: 'limit' as const,
            },
          }
        : {}),
      ...(usesCloseAt && ctx.closeAtTs !== undefined
        ? { closeAt: ctx.closeAtTs }
        : {}),
      ...(cancelConflicts ? { cancelConflicts: true } : {}),
    };
  };

  return {
    tab,
    switchTab,
    isMarket,
    isPlan,
    isAdvanced,
    usesPriceOption,
    usesTtl,
    usesCloseAt,
    priceMode,
    setPriceMode,
    customPrice,
    setCustomPrice,
    timeInForce,
    setTimeInForce,
    triggerSource,
    setTriggerSource,
    triggerPrice,
    setTriggerPrice,
    closeAt,
    setCloseAt,
    ttlInput,
    setTtlInput,
    ttlUnit,
    setTtlUnit,
    noTtl,
    setNoTtl,
    isMarketLimitPath,
    defaultTtlMinutes,
    explicitTtl,
    explicitNoTtl,
    effectiveTtlForDisplay,
    cancelConflicts,
    setCancelConflicts,
    buildRequest,
  };
}

/**
 * STP (self-trade prevention) cross pre-check: **only a sell price ≤ this
 * order's buy price would match**, so far-away TP sell orders shouldn't
 * false-alarm. On a hit, the user chooses between "保留平仓单" (Keep close
 * orders) and "先撤再下单" (Cancel first, then place).
 *
 * This is only the **hint layer**: the local panel excludes orders placed
 * elsewhere (deliberately not backfilled), so misses are possible; the
 * actual clearing and per-order acks are authoritative on the server (it
 * cancels by the exchange's live in-flight orders and skips TP orders this
 * platform has already triggered).
 */
export function useSelfCrossOrders(
  openOrders: Order[] | undefined,
  symbol: string | undefined,
  buyPrice: number,
): Order[] {
  return useMemo(() => {
    if (!openOrders || !symbol || !(buyPrice > 0)) return [];
    return openOrders.filter(
      (o) =>
        o.ref.symbol === symbol &&
        o.side === 'sell' &&
        o.price !== undefined &&
        Number(o.price) <= buyPrice,
    );
  }, [openOrders, symbol, buyPrice]);
}
