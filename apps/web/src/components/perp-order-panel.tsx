import type {
  ExchangeId,
  OrderBook,
  PerpMarginMode,
  PerpPlanTriggerSource,
  PerpTimeInForce,
  Position,
} from '@hoko/schemas';
import {
  displaySymbol,
  estimatePerpRisk,
  PERP_MAX_TTL_MINUTES,
} from '@hoko/schemas';
import {
  cn,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@hoko/ui';
import { Info, SlidersHorizontal } from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'react-toastify';
import { ConfirmDetail } from '@/components/confirm-detail';
import { DisabledHint, HoverHint } from '@/components/hint';
import { ModalSheet } from '@/components/modal-sheet';
import { breadcrumbState } from '@/components/page-breadcrumb';
import { AccountModeGate } from '@/components/perp-account-mode-gate';
import {
  PerpLeverageDialog,
  type PerpLeverageSides,
} from '@/components/perp-leverage-dialog';
import {
  PerpTradeSettingsButton,
  PerpTradeSettingsDialog,
} from '@/components/perp-trade-settings';
import { PlanOrderNoticeDialog } from '@/components/plan-order-notice-dialog';
import { InfoTip, Row } from '@/components/stat-row';
import {
  type PerpAdhocState,
  PerpAdhocTpslDialog,
} from '@/components/tpsl/perp-adhoc-tpsl-dialog';
import { TemplateSelectBody } from '@/components/tpsl/template-select-body';
import { TpslTemplateDetailSheet } from '@/components/tpsl-template-detail';
import {
  orderNoteConfirmRow,
  TradeNoteOrderEntry,
  useOrderNoteDraft,
} from '@/components/trade-note/order-entry';
import { useDebounced } from '@/hooks/use-debounced';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { useStopPct } from '@/lib/atr-stop';
import { useNeedsConfirm } from '@/lib/confirm-prefs';
import { useExchangeAccounts } from '@/lib/exchange-accounts';
import { exchangeName } from '@/lib/exchanges';
import { floorToStep, snapToStep } from '@/lib/grid';
import { useLossFeeRate } from '@/lib/loss-fee-rate';
import {
  PERP_BBO_REFS,
  type PerpBboRef,
  resolveBboPrice,
} from '@/lib/perp-bbo';
import {
  decStr,
  fmtCcyAmount,
  fmtSignedUsd,
  fmtSize,
  parsePerpSymbol,
  planTriggerPriceStr,
} from '@/lib/perp-format';
import {
  atrLiqWarning,
  lossLegsBlockText,
  lossMoveText,
  lossSideOutline,
  lossTpslRows,
  orderStopPlan,
  stopPctKey,
  stopPctText,
} from '@/lib/perp-loss-sizing';
import {
  perpAvailableMargin,
  perpMaxOpenQty,
  planMaxOpen,
} from '@/lib/perp-max-open';
import {
  perpOrderBaseQty,
  perpOrderQty,
  perpOrderQtyDiffersBySide,
  perpOrderQtyShared,
  perpOrderQtyTruncated,
  sharedPerpLeverage,
} from '@/lib/perp-order-qty';
import {
  isDeterministicPerpReject,
  PERP_PLAN_PLATFORM_TPSL_HINT,
  perpPlanLossLegsCarrier,
  perpPlanTemplateCarrier,
  perpPlanTriggerSourceLabel,
  perpReadErrorText,
  perpTemplateUnusableReason,
  useClosePerpPosition,
  usePerpAccount,
  usePerpIdempotencyKey,
  usePerpInstrument,
  usePerpLeverageInfo,
  usePerpMaxOpen,
  usePerpPositions,
  usePlacePerpOrder,
  usePlacePerpPlanOrder,
} from '@/lib/perp-orders';
import { toastPerpPlaced } from '@/lib/perp-place-toast';
import {
  perpPreviewAnchor,
  perpTpslPreviewAnchor,
} from '@/lib/perp-preview-anchor';
import {
  availablePerpQtyUnits,
  fromPerpBaseQty,
  isPerpMoneyUnit,
  isTradFiUnderlying,
  type PerpQtyUnit,
  perpCloseQtyForPercent,
  perpQtyInputRe,
  perpQtyUnitDecimals,
  perpQtyUnitHint,
  perpQtyUnitLabel,
  perpQtyUnitValue,
  toPerpBaseQty,
} from '@/lib/perp-qty-unit';
import { positionRowKey } from '@/lib/position-row-key';
import { decimalsOf, fmtPrice } from '@/lib/price-format';
import { confirmTpslRows, describeTemplate } from '@/lib/tpsl-summary';
import {
  perpSubLotStages,
  TEMPLATE_ADHOC_ID,
  TEMPLATE_MANAGE_ID,
  useCreatePerpAdhocTemplate,
  useTpslTemplates,
} from '@/lib/tpsl-templates';
import { useTradeAccountId } from '@/lib/trade-account';
import { tradeEnvSuffix } from '@/lib/trade-env-label';
import { useDraftRisk } from '@/lib/trade-prefs';
import { TTL_INPUT_RE, type TtlUnit, ttlToMinutes } from '@/lib/ttl';
import { usePublishQuickTradeForm } from '@/lib/vela/quick-trade-bridge';
import { tradeNoteDraftKey } from '@/stores/trade-note-drafts';

/**
 * Read-failure notice. `no_exchange_account` gets its own layout: the user can
 * fix this error on the spot, and making "绑定交易所 API" (Bind exchange API) a
 * link straight to that exchange's binding wizard (?exchange= skips the
 * exchange-picking step) is much faster than leaving a sentence for them to
 * go hunt through the menu. Other codes merely state facts; plain text is
 * enough.
 */
function ReadError({
  code,
  exchange,
}: {
  code: string;
  exchange: ExchangeId | undefined;
}) {
  if (code !== 'no_exchange_account' || exchange === undefined)
    return <>{perpReadErrorText(code)}</>;
  return (
    <>
      {tNodes('perp-please-v0-continue', {
        v0: (
          <Link
            to={`/api-binding?exchange=${encodeURIComponent(exchangeName(exchange))}`}
            className='underline underline-offset-2 hover:brightness-115'
          >
            {t('shell-connect-exchange-api')}
          </Link>
        ),
      })}
    </>
  );
}

/**
 * Read-only Key gate: when the bound Key lacks trade permission, pinned at the
 * **very top** of the panel (visible in both open and close modes).
 *
 * Why not reuse the accountError bar below: it's squeezed above "可用"
 * (Available) as one line of 10px text, and users only go looking for a
 * reason after filling price and qty and finding the button grayed out — at
 * which point the button still says "未绑定可交易账户" (No tradable account
 * bound) (the server returns no accountId on this path, so `hasAccount` is
 * false), and the two messages contradict each other. This gate must be seen
 * **before filling the order**.
 *
 * Two ways out need stating: re-binding such a Key with the same permissions
 * is useless — trade permission must first be enabled on the exchange; and
 * the permission snapshot refreshes on binding / workbench fetches (see
 * fetchAccountEquity), so after changing it you have to go back there once to
 * unlock — without saying so, users fix it on the exchange, come back, and
 * find it still grayed out.
 */
function TradePermissionGate({
  exchange,
}: {
  exchange: ExchangeId | undefined;
}) {
  return (
    <div className='mx-2 mt-2 flex flex-col gap-1.5 rounded-md border border-warning/40 bg-warning/8 p-2.5'>
      <div className='text-[11px] text-warning leading-snug'>
        {t('perp-connected-api-key-has-no-trade')}
      </div>
      <div className='text-[10px] text-muted-foreground leading-snug'>
        {tNodes('perp-turn-trade-permission-key-exchange-come', {
          v0: (
            <Link
              to='/'
              className='underline underline-offset-2 hover:brightness-115'
            >
              {t('shell-dashboard')}
            </Link>
          ),
          v1:
            exchange === undefined ? (
              t('exchange-reconnect-action')
            ) : (
              <Link
                to={`/api-binding?exchange=${encodeURIComponent(exchangeName(exchange))}`}
                className='underline underline-offset-2 hover:brightness-115'
              >
                {t('exchange-reconnect-action')}
              </Link>
            ),
        })}
      </div>
    </div>
  );
}

/**
 * Perp order panel (open / close modes).
 *
 * Opening has no "buy/sell" radio; instead it **lists both open-long and
 * open-short buttons at once**, each with its own max open qty, cost and
 * estimated liquidation price. The long and short liquidation prices, one
 * high and one low, are the two numbers most worth comparing side by side
 * before ordering; with a radio toggle users would need two taps back and
 * forth to see both, and might change the qty in between. Mainstream
 * derivatives terminals (OKX / Bitget mobile) use this shape too.
 *
 * All risk numbers on the panel come from estimatePerpRisk / maxPerpQuantity
 * in @hoko/schemas — frontend and backend share one algorithm, otherwise
 * users would bet on the numbers they see and be liquidated by another set of
 * rules.
 *
 * The three things that "must hold before ordering" are all made clear before
 * submitting, rather than waiting for an exchange error code:
 * 1. a tradable account exists; 2. the qty is on the step and not below the
 * minimum order size;
 * 3. the selected strategy can be attached natively at the exchange (staged /
 * trailing / breakeven can't be placed for perps and are grayed out in the
 * dropdown).
 */

/**
 * Fallback leverage when the exchange-side setting can't be read (see
 * usePerpLeverageInfo). Only a fallback: normally the panel shows the
 * contract's current leverage on the exchange.
 */
const DEFAULT_LEVERAGE = 10;
const QTY_PERCENTS = [25, 50, 75, 100];

/**
 * Four order-type categories (same decision as the option four categories:
 * advanced limit is not a separate orderType — at the request layer it's
 * limit + timeInForce; plan orders go through the separate /plan-orders
 * endpoint).
 */
type OrderKind = 'limit' | 'market' | 'advanced' | 'plan';

const ORDER_KINDS: { value: OrderKind; label: string; hint: string }[] = [
  {
    value: 'limit',
    label: t('perp-limit-order'),
    hint: t('perp-order-which-executed-when-price-reaches'),
  },
  {
    value: 'market',
    label: t('perp-market-order'),
    hint: t('perp-after-placing-order-through-flash-open'),
  },
  {
    value: 'advanced',
    label: t('order-advanced-limit'),
    hint: t('perp-set-rules-limit-orders-three-advanced'),
  },
  {
    value: 'plan',
    label: t('order-trigger-order'),
    hint: t('perp-trigger-orders-activated-when-market-price'),
  },
];

/** The three execution constraints of advanced limit and their hints */
const TIF_OPTIONS: {
  value: Exclude<PerpTimeInForce, 'gtc'>;
  label: string;
  hint: string;
}[] = [
  {
    value: 'postOnly',
    label: t('perp-post-only'),
    hint: t('perp-ensures-limit-order-not-match-pre'),
  },
  {
    value: 'ioc',
    label: t('perp-immediate-cancel-ioc'),
    hint: t('perp-ioc-immediate-cancel-orders-which-all'),
  },
  {
    value: 'fok',
    label: t('perp-fill-kill-fok'),
    hint: t('perp-fok-fill-kill-orders-must-executed'),
  },
];

/**
 * An ⓘ that lives **inside another clickable element**: explains what the
 * currently selected item means (order-type dropdown, TIF dropdown, the plan
 * order's two execution-mode tabs).
 *
 * Three ways it can't just copy InfoTip (the stat-row one):
 * ① it's a span, not a button — the host is itself a <button> (dropdown
 *    trigger / tab), and button-in-button is invalid HTML;
 * ② pointerdown must stopPropagation — Radix's Select opens on pointerdown,
 *    so without stopping it tapping ⓘ pops the dropdown too; on the tabs it
 *    would switch the tab along the way;
 * ③ the icon needs its own padding — the dropdown trigger carries
 *    `[&_svg]:pointer-events-none`, so only this span can receive events,
 *    and a 12px icon without padding can't be hit.
 * Keyboard users go through the host itself (ⓘ isn't in the tab order): the
 * dropdown copy is readable in the expanded list, and the tabs' two
 * execution modes are visible by switching to them.
 */
function InlineInfo({ text }: { text: string }) {
  /**
   * Collapsed shows only three lines. These explanations vary threefold in
   * length (IOC is one sentence, limit order a whole paragraph); fully
   * expanded, next to the short ones a big dark block would suddenly cover
   * what's below — which is exactly the price and qty inputs. Three lines is
   * the compromise between "scannable at a glance" and "visibly has more".
   */
  const [expanded, setExpanded] = useState(false);
  /**
   * Whether it fits in three lines can only be measured (font size, line
   * breaks and language all vary); if it fits, no "了解更多" (Learn more)
   */
  const [clipped, setClipped] = useState(false);
  // useCallback pins the identity: a non-memoized ref callback reruns on every
  // render, and it calls setState
  const measure = useCallback((el: HTMLParagraphElement | null) => {
    if (el) setClipped(el.scrollHeight - el.clientHeight > 1);
  }, []);
  // Collapse back to three lines when the selection changes (not "on every
  // close"): on the tick a pointer goes down on the popover, Radix first
  // closes the tooltip once, so resetting on close would reset the state the
  // instant "了解更多" (Learn more) is pressed and expansion could never
  // happen — verified in practice
  // biome-ignore lint/correctness/useExhaustiveDependencies: the dependency is text itself; its value isn't read
  useEffect(() => setExpanded(false), [text]);
  if (!text) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* biome-ignore lint/a11y/useSemanticElements: the outside is already a <button> (Radix trigger); a second can't nest */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path is the dropdown itself, see above */}
        <span
          role='button'
          tabIndex={-1}
          aria-label={t('order-about-field')}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className='-my-1.5 shrink-0 cursor-help px-0.5 py-1.5 text-faint hover:text-foreground'
        >
          <Info size={12} />
        </span>
      </TooltipTrigger>
      <TooltipContent
        side='bottom'
        align='start'
        // pointer-events-auto: Radix gives tooltip popovers pointer-events:none
        // by default (a hint shouldn't block what's beneath), so tapping
        // "了解更多" (Learn more) would **click through** to what's under the
        // popover — verified to open the dropdown itself. This popover has
        // clickable content and must take events back; after that Radix's
        // grace area still handles "moving the mouse into the popover doesn't
        // close it"
        className='pointer-events-auto max-w-72 leading-relaxed'
      >
        <p ref={measure} className={cn(!expanded && 'line-clamp-3')}>
          {text}
        </p>
        {clipped && !expanded ? (
          <button
            type='button'
            // Expand on pointerdown: Radix closes the popover in the same tick,
            // so by click time this button is no longer in the document (the
            // keyboard goes through onClick)
            onPointerDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setExpanded(true);
            }}
            onClick={() => setExpanded(true)}
            className='mt-1 text-primary hover:underline'
          >
            {t('perp-read-more')}
          </button>
        ) : null}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Exchanges where plan orders support **index price** triggers (same
 * definition as the server capability table
 * conditional.triggerPriceSources). Both exchanges verified to support it
 * (for Bitget see the bitgetTriggerBy comment: an invalid-value probe proved
 * triggerBy is really parsed and read-back echoes it unchanged).
 * The list isn't redundant: when a new exchange is added, not registering it
 * here grays it out automatically, rather than letting users pick an option
 * the server will reject with 422.
 */
const PLAN_INDEX_TRIGGER_EXCHANGES: ExchangeId[] = ['okx', 'bitget'];

/**
 * How the order price is taken.
 *
 * - `last` last price: the box follows the last price and the user can edit
 *   it (what the old "最新价" (Last price) button did, now handled by this
 *   dropdown's default item);
 * - `bbo` best price: no number entered; the price is taken from a level of
 *   the **current order book**, see lib/perp-bbo.
 *
 * Only appears for the limit family (limit / advanced limit). A plan order's
 * price field is the order price placed "after triggering", and the book at
 * that moment has nothing to do with now — filling in the current best price
 * makes users think they get the best price at trigger time, when it's
 * actually a stale number from minutes ago.
 */
type PerpPriceMode = 'last' | 'bbo';

/**
 * Display names of the four levels (shared by the dropdown and the
 * explanation line below)
 */
const BBO_REF_LABEL: Record<PerpBboRef, string> = {
  opponent1: t('perp-counterparty-1'),
  opponent5: t('perp-counterparty-5'),
  queue1: t('perp-queue-1'),
  queue5: t('perp-queue-5'),
};

/**
 * Explanations of the two price modes (in the ⓘ on the dropdown trigger).
 *
 * The "价格" (Price) one is about **following vs. taking over**: the number in
 * the box follows the last price by default, and once edited manually it
 * belongs to the user and the market stops writing into it (see the
 * priceTouched effect below). Nothing else on screen can tell users this —
 * the old "最新价" (Last price) button hinted at it through its highlighted
 * state, and with the switch to a dropdown even that hint is gone, so this
 * sentence must fill in, especially "how to resume following".
 *
 * The way to resume following is **the last price in the middle of the order
 * book** (that's what Issue #451 is about): one tap hands the box back to the
 * market. #452 once squeezed a line "点击最新价恢复跟随" (Tap last price to
 * resume following) under the box after a price edit, adding an entry that
 * duplicated the order book; #490 removed it. The ⓘ just points the way to
 * the order book.
 */
const PRICE_MODE_HINT: Record<PerpPriceMode, string> = {
  last: t('perp-box-prefilled-last-traded-price-keeps'),
  bbo: t('perp-bbo-best-bid-offer-fills-limit'),
};

/**
 * The "no account bound" block reason isn't repeated under the button: the
 * notice above already says it all, with a link straight to the binding
 * wizard — saying the same thing twice on one screen draws attention away
 * from the clickable one. The reason itself still disables the button and is
 * still set as the title.
 */
const NO_ACCOUNT_REASON = t('perp-no-tradable-account-connected');

/**
 * Block reason for a read-only Key. The open and close buttons share this one
 * sentence; never write separate ones
 */
const NO_TRADE_PERMISSION_REASON = t('perp-api-key-has-no-trade-permission');

/**
 * Input box. Two shapes:
 * ① Default: title row (label + unit) on top, value below. A plain-text label
 *    isn't made into a one-line "label left · input right" — in the small-
 *    screen side-by-side layout that line is only a hundred-odd pixels, and
 *    the label, a six-digit price and the unit get jammed together (observed
 *    "价格108,214.! USDT").
 * ② With prefix/suffix/control it takes the one-line form (see the branch
 *    below): the "label" on the left is then a dropdown (the qty box's unit
 *    basis, the price box's price mode) that must sit on the value's row
 *    anyway, and a separate label row would say the same thing twice.
 */
function Field({
  label,
  value,
  onChange,
  unit,
  placeholder,
  action,
  prefix,
  suffix,
  control,
  hint,
  error,
  inputRef,
  inputClassName,
  cursorToEndOnFocus,
  inputTip,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  unit?: string;
  placeholder?: string;
  /**
   * Explanation when validation fails: the box is outlined red + the text
   * goes under **this box itself**
   */
  error?: string;
  /**
   * The gray line under the box when there's no error (e.g. the price best
   * price would place at right now, the "最新价" (Last price) restore entry
   * after a price edit); error takes precedence
   */
  hint?: React.ReactNode;
  /** Small button at the right of the value row */
  action?: React.ReactNode;
  /**
   * Control left of the value (the qty box's unit-basis dropdown, the price
   * box's price-mode dropdown)
   */
  prefix?: React.ReactNode;
  /** Unit suffix right of the value */
  suffix?: string;
  /**
   * A control replacing the input: best price has no number to type, so the
   * right side is replaced wholesale by the level dropdown.
   * Kept in the same component rather than a separate "price box" — both
   * shapes share the frame, error state and explanation line below, and
   * splitting them guarantees some restyle will only touch half.
   */
  control?: React.ReactNode;
  /**
   * Exposes the native input's ref: for callers that need programmatic focus
   * (e.g. the TTL box's prefix label)
   */
  inputRef?: React.Ref<HTMLInputElement>;
  /**
   * Appended to the input's own className (e.g. the TTL box right-aligns and
   * shrinks the placeholder font)
   */
  inputClassName?: string;
  /**
   * On focus, place the cursor at the end of the value instead of where the
   * browser computes from the click coordinates.
   * Enabled only on a few boxes (currently TTL) — in most numeric boxes users
   * want to edit a digit in the middle, and jumping to the end gets in the
   * way.
   */
  cursorToEndOnFocus?: boolean;
  /**
   * Explanation shown while the mouse rests on the input itself (#1974: the
   * Loss unit's size box); never on focus — see HoverHint
   */
  inputTip?: React.ReactNode;
}) {
  const id = useId();
  const box = (
    <input
      id={id}
      ref={inputRef}
      inputMode='decimal'
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onFocus={
        cursorToEndOnFocus
          ? (e) => {
              const el = e.currentTarget;
              // rAF: for click-triggered focus, the browser places the cursor
              // by click coordinates after focus, so setting it synchronously
              // here gets overwritten — see when setSelectionRange is called
              requestAnimationFrame(() => {
                const len = el.value.length;
                el.setSelectionRange(len, len);
              });
            }
          : undefined
      }
      placeholder={placeholder}
      aria-label={label}
      aria-invalid={error ? true : undefined}
      className={cn(
        'w-full min-w-0 bg-transparent font-mono text-[13px] outline-none placeholder:text-faint',
        inputClassName,
      )}
    />
  );
  const input = <HoverHint text={inputTip}>{box}</HoverHint>;
  const message = error ? (
    <div className='text-[10px] text-destructive leading-snug'>{error}</div>
  ) : hint ? (
    <div className='text-[10px] text-faint leading-snug'>{hint}</div>
  ) : null;
  const frame = error
    ? 'border-destructive'
    : 'border-input focus-within:border-primary';
  /**
   * Value row: left control → value (or the control replacing it) → unit →
   * right button
   */
  const row = (
    <>
      {prefix}
      {control ?? input}
      {suffix ? (
        <span className='shrink-0 text-[11px] text-muted-foreground'>
          {suffix}
        </span>
      ) : null}
      {action}
    </>
  );

  /**
   * One-line version (qty box, price box): neither label nor unit gets its
   * own line — the label is spoken by the dropdown on the left ("数量 ⌄" /
   * "成本 ⌄" / "价格 ⌄" / "最优价 ⌄" (Qty / Cost / Price / Best price)), and
   * the unit follows the value as a suffix, so the row reads "数量 0.05 BTC"
   * (Qty 0.05 BTC), "价格 108,214.5 USDT" (Price 108,214.5 USDT), consistent
   * with mainstream derivatives terminals.
   *
   * The root is a div, not a label: this row contains a button (the dropdown
   * trigger), and a label would forward clicks on it to the input, stealing
   * the dropdown's focus.
   */
  if (prefix !== undefined || suffix !== undefined || control !== undefined) {
    return (
      <div className='flex flex-col gap-1'>
        <div
          className={cn(
            'flex items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5',
            frame,
          )}
        >
          {row}
        </div>
        {message}
      </div>
    );
  }

  return (
    <div className='flex flex-col gap-1'>
      <label
        htmlFor={id}
        className={cn(
          'block rounded-md border bg-background px-2.5 py-1.5',
          frame,
        )}
      >
        <span className='flex items-center justify-between text-[10px] text-faint'>
          <span>{label}</span>
          {unit ? <span>{unit}</span> : null}
        </span>
        <span className='flex items-center gap-1'>
          {input}
          {action}
        </span>
      </label>
      {message}
    </div>
  );
}

// ---------- Close mode ----------

/**
 * Close pane: handles only positions of the **current contract** (cross-
 * contract closing is done in the positions table at the bottom of the
 * page). The open/close toggle at the top of the panel is for "already
 * watching this order book and wanting to exit now", so users needn't scroll
 * to the bottom to find that row.
 */
function ClosePane({
  exchange,
  symbol,
  base,
  markPrice,
  blockedReason,
}: {
  exchange: ExchangeId | undefined;
  symbol: string;
  base: string;
  markPrice: number;
  /**
   * Account-level gate (e.g. read-only Key): closing can't be sent any more
   * than opening, so the buttons are disabled too
   */
  blockedReason?: string;
}) {
  const positionsQ = usePerpPositions(exchange);
  const held = (positionsQ.data?.positions ?? []).filter(
    (p) => p.ref.symbol === symbol,
  );

  if (positionsQ.isPending) {
    return (
      <div className='px-3 py-8 text-center text-muted-foreground text-xs'>
        {t('perp-loading-positions')}
      </div>
    );
  }
  if (positionsQ.data?.error) {
    return (
      <div className='px-3 py-8 text-center text-warning text-xs'>
        <ReadError code={positionsQ.data.error} exchange={exchange} />
      </div>
    );
  }
  if (held.length === 0) {
    return (
      <div className='px-3 py-8 text-center text-muted-foreground text-xs'>
        {tNodes('perp-no-open-base-perp-position', { base })}
      </div>
    );
  }
  return (
    <div className='flex flex-col gap-3 p-3'>
      {held.map((p) => (
        <ClosePositionForm
          // The close form has its own state (the entered qty): if the key
          // lacks the margin-mode dimension, cross/isolated rows on the same
          // side collide on key and the entered qty leaks onto the other row
          // (Issue #458)
          key={positionRowKey(exchange ?? '', p)}
          position={p}
          exchange={exchange as ExchangeId}
          base={base}
          markPrice={markPrice}
          blockedReason={blockedReason}
        />
      ))}
    </div>
  );
}

function ClosePositionForm({
  position: p,
  exchange,
  base,
  markPrice,
  blockedReason,
}: {
  /**
   * Carries its owning account (#830): close is sent with this row's account
   */
  position: Position & { accountId: string };
  exchange: ExchangeId;
  base: string;
  markPrice: number;
  /**
   * Account-level gate (e.g. read-only Key): any value disables close; the
   * reason is already in the banner at the top of the panel
   */
  blockedReason?: string;
}) {
  const close = useClosePerpPosition();
  // The quote currency isn't hard-coded to USDT: on OKX the same coin has both
  // USDT- and USDC-margined perps, both selectable in the contract list (see
  // the perps page dropdown), and a wrong unit means wrong money
  const { quote } = parsePerpSymbol(p.ref.symbol);
  const instQ = usePerpInstrument(exchange, p.ref.symbol);
  const tickSize = Number(instQ.data?.tickSize) || 0;
  const lotSize = Number(instQ.data?.lotSize) || 0;
  const priceDp = decimalsOf(instQ.data?.tickSize);
  // Decimals typable in the qty box, decimals snapped to the grid on submit,
  // and decimals of the sent string share one definition: 0 when the step is
  // an integer (not "default"), 8 only when the step is unavailable (#465)
  const qtyDp = perpQtyUnitDecimals('base', { lotSize, contractMultiplier: 0 });
  const closeQtyRe = perpQtyInputRe(qtyDp);

  const heldQty = Number(p.quantity);
  const [type, setType] = useState<'market' | 'limit'>('market');
  const [price, setPrice] = useState('');
  const [qty, setQty] = useState('');

  // Only **empty input** means "close all". Non-empty invalid values (0 /
  // negative / garbage) must block submission: degrading to close-all is
  // irreversible — a user meaning to close 0.1 fat-fingers "0." and the whole
  // position is gone.
  const qtyRaw = qty.trim();
  const qtyValid = qtyRaw === '' || Number(qtyRaw) > 0;
  const qtyNum = qtyRaw === '' ? heldQty : Number(qtyRaw);
  const long = p.side === 'long';
  /**
   * Idempotency key. Including `p.quantity` (position size) in the signature is
   * the key point: after a partial close the size changes → new key, and the
   * user can close the next chunk; while when it's uncertain "whether this one
   * actually went out", the size hasn't changed → same key, and the retry is
   * collapsed by the server into the same order instead of closing twice the
   * amount.
   */
  const idem = usePerpIdempotencyKey([
    exchange,
    p.ref.symbol,
    p.side,
    p.marginMode ?? '',
    p.quantity,
    type,
    price,
    qtyRaw,
  ]);
  const pnl = Number(p.unrealizedPnlUsd ?? p.unrealizedPnl);
  /**
   * Reference price for the input placeholder (**not** used on submit, see the
   * limit-price-required check in submit)
   */
  const refPrice = Number(p.markPrice) > 0 ? Number(p.markPrice) : markPrice;
  /**
   * Limit close without a price = submit button disabled outright, never
   * falling back to a "place at the current price" default
   */
  const priceMissing = type === 'limit' && !(Number(price) > 0);

  const submit = () => {
    if (!qtyValid) {
      toast.error(t('perp-invalid-close-size-leave-empty-close'));
      return;
    }
    // A limit close must have an explicit price: falling back to the mark
    // price silently turns "limit" into "place at the current price" — the
    // user thinks they haven't priced it yet while the order already rests
    // right at the current price and fills the next second
    if (type === 'limit' && !(Number(price) > 0)) {
      toast.error(t('perp-enter-order-price-limit-close'));
      return;
    }
    const q = lotSize > 0 ? floorToStep(qtyNum, lotSize, qtyDp) : qtyNum;
    if (!(q > 0)) {
      toast.error(t('perp-invalid-close-size'));
      return;
    }
    close.mutate(
      {
        idempotencyKey: idem.key,
        exchange,
        accountId: p.accountId,
        symbol: p.ref.symbol,
        positionSide: p.side,
        // Identify the bucket: on OKX the same contract and side can hold both
        // a cross and an isolated position; with only side the server can't
        // know which to close (omitted, it's rejected with
        // margin_mode_required)
        ...(p.marginMode ? { marginMode: p.marginMode } : {}),
        execution: type,
        // Close-all sends no qty: the server computes it from the live
        // position, so a position change at this moment can't make the sent
        // qty slightly exceed the actual position and get the whole order
        // rejected by reduceOnly
        ...(q >= heldQty ? {} : { quantity: decStr(q, qtyDp) }),
        ...(type === 'limit'
          ? {
              price: decStr(
                tickSize > 0
                  ? snapToStep(Number(price), tickSize, priceDp)
                  : Number(price),
                priceDp || 8,
              ),
            }
          : {}),
      },
      {
        onSuccess: () => {
          idem.reset();
          setQty('');
        },
        // Definite rejections also rotate the key: once the user fixes the
        // external cause (e.g. cancels an opposing resting order) and retries
        // with the same params, the old key would be replayed by the server
        // back to the same old rejection. ackUnknown/network failures don't
        // rotate — that's the guard against "timeout retry becomes a double
        // order"
        onError: (e) => {
          if (isDeterministicPerpReject(e)) idem.reset();
        },
      },
    );
  };

  return (
    <div className='flex flex-col gap-2 rounded-md border border-input p-2.5'>
      <div className='flex items-baseline justify-between text-xs'>
        <span className='flex items-baseline gap-1.5'>
          <span className={cn('font-semibold', long ? 'text-up' : 'text-down')}>
            {long ? t('perp-long') : t('perp-short')}
          </span>
          <span className='font-mono'>
            {fmtSize(heldQty)} {base}
          </span>
        </span>
        <span
          className={cn(
            'font-mono text-[11px]',
            pnl >= 0 ? 'text-up' : 'text-down',
          )}
        >
          {fmtSignedUsd(pnl)}
        </span>
      </div>

      <div className='flex rounded-md border border-input bg-background p-0.5 text-[11px]'>
        {(['market', 'limit'] as const).map((ty) => (
          <button
            key={ty}
            type='button'
            onClick={() => setType(ty)}
            className={cn(
              'flex-1 rounded px-2 py-1',
              type === ty
                ? 'bg-secondary font-semibold text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {ty === 'market' ? t('order-market') : t('order-limit')}
          </button>
        ))}
      </div>

      {type === 'limit' ? (
        <Field
          label={t('perp-price')}
          value={price}
          onChange={setPrice}
          unit={quote}
          placeholder={fmtPrice(refPrice, instQ.data?.tickSize)}
        />
      ) : null}
      <Field
        label={t('order-quantity')}
        value={qty}
        // Same rule as the open-side box: no more decimals than the step has
        // (reasons in perpQtyInputRe)
        onChange={(v) => {
          if (closeQtyRe.test(v)) setQty(v);
        }}
        unit={base}
        placeholder={fmtSize(heldQty)}
      />
      <div className='grid grid-cols-4 gap-1'>
        {QTY_PERCENTS.map((pct) => (
          <button
            key={pct}
            type='button'
            // The filled-in value must match the input regex above, otherwise
            // the number in the box can't be edited (#465)
            onClick={() =>
              setQty(perpCloseQtyForPercent(heldQty, pct, lotSize))
            }
            className='pointer-coarse:min-h-7 rounded border border-input py-0.75 text-[10px] text-muted-foreground hover:border-primary hover:text-primary'
          >
            {pct}%
          </button>
        ))}
      </div>

      {/* flex flex-col: this span is the trigger wrapper DisabledHint adds
          for disabled buttons; unless stretched to block level the button
          shrinks to content width */}
      <DisabledHint text={blockedReason} className='flex flex-col'>
        <button
          type='button'
          onClick={submit}
          disabled={
            Boolean(blockedReason) ||
            close.isPending ||
            !qtyValid ||
            priceMissing
          }
          className={cn(
            'disabled:disabled-skin rounded-md py-2 font-bold text-white text-xs transition-[filter] hover:brightness-110',
            long ? 'bg-down' : 'bg-up',
          )}
        >
          {close.isPending
            ? t('auth-submitting')
            : long
              ? t('perp-close-long')
              : t('perp-close-short')}
        </button>
      </DisabledHint>
    </div>
  );
}

// ---------- Open mode ----------

export function PerpOrderPanel({
  exchange,
  symbol,
  base,
  lastPrice,
  markPrice,
  book,
  pricePick,
  qtyUnit,
  onQtyUnitChange,
  padBottom = 0,
}: {
  exchange: ExchangeId | undefined;
  symbol: string;
  base: string;
  lastPrice: number;
  markPrice: number;
  /**
   * The current order book (same data as the book on the right of the page).
   * Only "最优价" (Best price) uses it; absent = not read yet, in which case
   * best price blocks submission rather than guessing a price (see blocked).
   */
  book?: OrderBook;
  /**
   * Price filled in by picking a level in the order book; seq increments so
   * repeated taps on the same level still apply. `follow` = the tap was on the
   * last price in the middle: rather than filling that number, hand the price
   * box back to the market to keep following (Issue #490).
   * (The chart's right-click "在此价买入 / 卖出" (Buy / Sell at this price)
   * used to prefill through here too; since 2026-10-17 it opens the limit
   * popup on the chart instead)
   */
  pricePick?: {
    price: string;
    seq: number;
    follow?: boolean;
  };
  /**
   * Qty unit basis. **Owned by the page**, not here: the order book's qty
   * column follows the same unit (see perps.tsx), and storing it in two places
   * inevitably produces "contracts typed on the left, coins shown on the
   * right".
   */
  qtyUnit: PerpQtyUnit;
  onQtyUnitChange: (unit: PerpQtyUnit) => void;
  /**
   * Bottom padding added to the card to match the height of the order book on
   * the right (see useEqualHeight in perps.tsx)
   */
  padBottom?: number;
}) {
  const [mode, setMode] = useState<'open' | 'close'>('open');
  /**
   * Details Sheet opened by the ⓘ next to the strategy name (same content as
   * "详情" (Details) on the preview block's last line)
   */
  const [tpslDetailOpen, setTpslDetailOpen] = useState(false);
  /** The "自定义…" (Custom…) dialog (Issue #444) */
  const [adhocOpen, setAdhocOpen] = useState(false);
  /**
   * The one-off strategy built after confirming "自定义…" (Custom…), plus the
   * draft at that time (refilled when the dialog reopens).
   *
   * Stores the whole row rather than only the id: such rows aren't in the
   * strategy list (the server's mine() excludes them), and the panel's
   * preview / availability / carrier decisions all need to read its rules,
   * which the list can't provide. Not cleared on contract switch: rules are
   * relative moves + ratios, valid for any contract — on reopen the draft is
   * rebuilt from the rules against the new contract's anchor (Issue #464),
   * no longer refilling the previous contract's absolute prices.
   */
  const [adhoc, setAdhoc] = useState<PerpAdhocState | null>(null);
  /** The "调整杠杆" (Adjust leverage) dialog */
  const [leverageOpen, setLeverageOpen] = useState(false);
  /**
   * Risk notice dialog shown when switching to "计划委托" (Plan order)
   */
  const [planNoticeOpen, setPlanNoticeOpen] = useState(false);
  /**
   * Margin mode is a **product default**, not read back from the exchange
   * (unlike leverage: leverage is a contract-level setting that can be read
   * back and so is followed, see leverageQ; margin mode on OKX is a per-order
   * param tdMode, Bitget's settings have no notion of "which one the panel
   * should default to", and the marginMode in the leverage-info ack merely
   * echoes the input back). Defaults to isolated: losses are capped at this
   * order's margin, whereas cross uses the entire account balance to absorb
   * them, and a novice pressing open long shouldn't take on the latter by
   * default.
   */
  const [marginMode, setMarginMode] = useState<PerpMarginMode>('isolated');
  /**
   * Separate leverage for long / short positions. The exchange stores them as
   * two settings only under "isolated + hedge mode" (see
   * leverageQ.data.perSide); in other modes the two values are always equal —
   * then every `levFor(side)` branch below degenerates to the same number,
   * same as before.
   */
  const [leverage, setLeverage] = useState<PerpLeverageSides>({
    long: DEFAULT_LEVERAGE,
    short: DEFAULT_LEVERAGE,
  });
  /**
   * Whether the user has picked a leverage by hand. If not, it follows the
   * contract's current exchange-side setting (see the effect below) — we
   * **always call** setLeverage before ordering, so a hard-coded default would
   * silently change the leverage they set in the exchange app the moment they
   * press open long.
   */
  const [leverageTouched, setLeverageTouched] = useState(false);
  const [kind, setKind] = useState<OrderKind>('limit');
  const [price, setPrice] = useState('');
  /**
   * Price mode: last price (editable) / best price (a level from the order
   * book). See PerpPriceMode
   */
  const [priceMode, setPriceMode] = useState<PerpPriceMode>('last');
  /**
   * Which level best price uses; defaults to opponent 1 (the level most likely
   * to fill, also the default on the exchanges' own panels)
   */
  const [bboRef, setBboRef] = useState<PerpBboRef>('opponent1');
  /**
   * Whether the user has touched the price. If not, the price box follows the
   * last price (see the effect below) — "defaults to the last price" can only
   * be done as following, not a one-time fill on mount: the price moves during
   * the minutes the panel sits open, and with a one-time fill pressing open
   * long would use a price from minutes ago.
   */
  const [priceTouched, setPriceTouched] = useState(false);
  const [qty, setQty] = useState('');
  const [tif, setTif] = useState<Exclude<PerpTimeInForce, 'gtc'>>('postOnly');
  /**
   * Order TTL: whatever is still unfilled at expiry is auto-canceled by
   * engine. Empty = unlimited (perps have no server default, so "empty" is
   * final, unlike the option market path).
   */
  const [ttlInput, setTtlInput] = useState('');
  const [ttlUnit, setTtlUnit] = useState<TtlUnit>('min');
  /**
   * Tapping the "有效期" (TTL) prefix label must also focus the input — it's
   * plain text and naturally can't be tapped into
   */
  const ttlInputRef = useRef<HTMLInputElement>(null);
  const [triggerPrice, setTriggerPrice] = useState('');
  const [triggerSource, setTriggerSource] =
    useState<PerpPlanTriggerSource>('mark');
  const [planExecution, setPlanExecution] = useState<'market' | 'limit'>(
    'market',
  );
  /**
   * The strategy the user **explicitly** picked; null = not picked yet, so it
   * follows the default strategy (see templateId).
   * templateId can't be stored directly as state: the strategy list arrives
   * asynchronously, so the initial value can only be 'none', and "setState
   * after loading" would revert a choice the user already changed by hand to
   * "不挂" (None) back to the default.
   */
  const [templateChoice, setTemplateChoice] = useState<string | null>(null);
  /**
   * Direction of the strategy preview (audit W-L8). Open long / open short
   * share this one form, but strategy trigger prices flip with direction (a
   * long's SL goes down, a short's up), so the preview can only let users
   * toggle to look; it doesn't affect submission — the real direction is
   * decided by which button is pressed.
   */
  const [previewSide, setPreviewSide] = useState<'buy' | 'sell'>('buy');
  /**
   * Reduce-only (see reducing). Stores the checkbox itself; "can this account
   * do reduce-only right now" is computed separately — keeping them apart is
   * what makes the reset effect below possible.
   */
  const [reduceOnly, setReduceOnly] = useState(false);
  const navigate = useNavigate();
  /**
   * Quote currency (the price field's unit): as above, USDT / USDC margin is
   * determined by the symbol
   */
  const { quote } = parsePerpSymbol(symbol);
  const accountQ = usePerpAccount(exchange);
  /**
   * The account this order goes to (#830): the same one the account summary
   * and max-open query above ask about — all take the exchange's currently
   * selected trading account. undefined when there's no usable account (the
   * server treats it as unbound)
   */
  const tradeAccountId = useTradeAccountId(exchange);
  /**
   * The trade note draft (#1983), per account + contract. Sent with
   * whichever order this panel places next (market / limit / plan alike);
   * kept on reject, cleared once accepted
   */
  const noteDraft = useOrderNoteDraft(
    exchange === undefined
      ? undefined
      : tradeNoteDraftKey('perp', tradeAccountId ?? exchange, symbol),
  );
  const instQ = usePerpInstrument(exchange, symbol);
  const leverageQ = usePerpLeverageInfo(exchange, symbol, marginMode);
  /**
   * Positions: the gate for reduce-only (how much can be reduced). Shares the
   * same cross-exchange query as the positions panel at the page bottom,
   * deduped by react-query — not a second data source, so positions in the
   * two places on one screen can't disagree.
   */
  const positionsQ = usePerpPositions(exchange);
  const templatesQ = useTpslTemplates();
  const place = usePlacePerpOrder();
  const placePlan = usePlacePerpPlanOrder();
  /**
   * The "亏损额" (Loss) size unit (#1972): the order carries one stop at the
   * trade settings' stop percent and — since #1974 — one take profit at the
   * stop distance × reward:risk, instead of the strategy dropdown's choice.
   * Both are a one-off strategy built at submit (`lossStopTemplate`)
   */
  const lossUnit = qtyUnit === 'loss';
  const { rewardRisk, lossAmount: defaultLoss } = useDraftRisk();
  /** The stop distance in effect: the stop percent, or the ATR stop (#2514) */
  const stopPct = useStopPct(exchange, symbol);
  /**
   * "止损亏损额含手续费" (#2226): the taker rate the loss unit counts, or
   * undefined while the switch is off
   */
  const lossFeeRate = useLossFeeRate(exchange, symbol);
  const createStop = useCreatePerpAdhocTemplate();
  /**
   * The side whose stop is being built (before the order mutation starts):
   * the buttons show it as submitting, like the order itself
   */
  const [stopBuilding, setStopBuilding] = useState<'buy' | 'sell'>();
  /**
   * 交易设置 › 预设, opened by the loss hint's "修改止损距离与盈亏比" link
   */
  const [stopPctSettingsOpen, setStopPctSettingsOpen] = useState(false);

  /**
   * Advanced limit = limit family; a plan order's price field is "the
   * execution price after triggering"
   */
  const needsPrice =
    kind === 'limit' ||
    kind === 'advanced' ||
    (kind === 'plan' && planExecution === 'limit');
  /**
   * The price-mode dropdown only appears for the limit family (reasons in the
   * PerpPriceMode comment)
   */
  const supportsBbo = kind === 'limit' || kind === 'advanced';
  /**
   * TTL only applies to orders that **rest on the book**, with the same
   * criterion as the server's refine (the one in `perpOrderRequest`): market
   * orders are true market orders, matched immediately with no remainder to
   * cancel; IOC/FOK terminate immediately by definition; a plan order's child
   * order is placed by the exchange and its persist time isn't ours to set,
   * so the TTL clock has no start.
   *
   * This panel **doesn't reset the form** when switching order types
   * (existing design), so "hide" must go together with "don't send" (see
   * submit) — hiding only the UI would silently carry a value entered under
   * advanced limit into the plan order request.
   */
  const usesTtl =
    kind === 'limit' || (kind === 'advanced' && tif === 'postOnly');
  const ttlMinutes = usesTtl ? ttlToMinutes(ttlInput, ttlUnit) : undefined;
  /**
   * The note under the TTL cell. The second sentence is **always appended**:
   * the clock is the persist time at the moment of ordering (which is what
   * engine's TTL scan checks), and amending price/qty or chasing doesn't reset
   * it — an amend keeps the original order id on the exchange side, and
   * restarting the clock would be counterintuitive in another way. Without
   * saying so, "I changed the price, why was it still canceled on the old
   * timer" would only surface through support complaints.
   */
  const ttlHint =
    ttlMinutes === undefined
      ? t('perp-leave-blank-no-expiry-order-rests')
      : t('perp-whatever-still-unfilled-expiry-cancelled-automatically');
  /**
   * The effective price mode. Derived here rather than calling setPriceMode
   * on order-type switches: switching from limit to plan and back, the best
   * price the user last chose should still be there.
   */
  const bboMode = supportsBbo && priceMode === 'bbo';

  const inst = instQ.data;
  const tickSize = Number(inst?.tickSize) > 0 ? Number(inst?.tickSize) : 0;
  const lotSize = Number(inst?.lotSize) > 0 ? Number(inst?.lotSize) : 0;
  const minSize =
    Number(inst?.minTradeSize) > 0 ? Number(inst?.minTradeSize) : 0;
  /**
   * The contract's max leverage (OKX `lever` / Bitget `maxLeverage`; observed
   * on the same day: Bitget BTC 150, OKX BTC 100). **Before the contract rules
   * arrive it's 0 = unknown, not a guessed number**: clamping with a guessed
   * cap would, the instant the panel mounts, push an account already set to
   * 150x on the exchange down to the guess, and the clamp below only lowers,
   * never raises, so it would never come back.
   */
  const maxLeverage = inst?.perp?.maxLeverage ?? 0;
  const priceDp = decimalsOf(inst?.tickSize);
  const qtyDp = decimalsOf(inst?.lotSize);

  // Switching contracts clears hand-entered price and qty: the previous
  // contract's 108000 entered on SOL would be a disaster
  // biome-ignore lint/correctness/useExhaustiveDependencies: symbol is the "reset trigger", not a value that's read
  useEffect(() => {
    setPrice('');
    setPriceTouched(false);
    setQty('');
    setTriggerPrice('');
    setTtlInput('');
    // Leverage is a **contract-level** setting; switching contracts should
    // re-follow the new contract's exchange-side value
    setLeverageTouched(false);
  }, [symbol]);
  /**
   * The Loss unit's default (#1974, user 2026-12-04): an empty size box is
   * filled with the trade settings' 止损金额 (`draftRisk.lossAmount`) when
   * the unit is switched to, the contract changes (the reset above, which
   * runs first: the functional update sees its '') or the default changes.
   * A number already there is never overwritten. Not keyed on the box
   * itself: clearing it to type another number must not refill it under the
   * cursor (an order with the box left empty is blocked "enter a size" as
   * before). After a placed order the box goes back to the default
   * (`clearQty`)
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: symbol is a "fill again" trigger, not a value being read
  useEffect(() => {
    if (!lossUnit || !(defaultLoss > 0)) return;
    setQty((q) => (q === '' ? String(defaultLoss) : q));
  }, [lossUnit, defaultLoss, symbol]);
  /** The box after a placed order: empty, or the Loss unit's default */
  const clearQty = () =>
    setQty(lossUnit && defaultLoss > 0 ? String(defaultLoss) : '');

  // The leverage cap varies by contract: switching to a contract with a lower
  // cap clamps leverage to the new cap instead of leaving a value bound to be
  // rejected. Clamp to the cap itself, not some "tier" — leverage is a
  // continuous integer with no tiers, and whatever the cap is, that's it
  // (differs per exchange and contract: Bitget BTC 150, OKX BTC 100).
  useEffect(() => {
    setLeverage((l) => {
      if (maxLeverage <= 0) return l;
      if (l.long <= maxLeverage && l.short <= maxLeverage) return l;
      return {
        long: Math.min(l.long, maxLeverage),
        short: Math.min(l.short, maxLeverage),
      };
    });
  }, [maxLeverage]);

  /**
   * Default leverage = the contract's current exchange-side setting (OKX via
   * leverage-info, Bitget via symbolConfigList in account/settings).
   * Once the user picks one by hand it stops following — the number they're
   * looking at is then the one they want.
   *
   * Switching margin mode refetches (cross and isolated are two independent
   * settings on the exchange, and it's in the queryKey), but **doesn't reset**
   * leverageTouched: having the leverage the user just chose changed by a mode
   * switch would be worse.
   *
   * When unreadable (the exchange has no readable contract-level leverage,
   * portfolio-margin cross, invalid Key) leverage is absent and this does
   * nothing, keeping DEFAULT_LEVERAGE.
   */
  const exchangeLong = leverageQ.data?.long;
  const exchangeShort = leverageQ.data?.short;
  useEffect(() => {
    if (exchangeLong === undefined && exchangeShort === undefined) return;
    setLeverage((l) =>
      leverageTouched
        ? l
        : { long: exchangeLong ?? l.long, short: exchangeShort ?? l.short },
    );
  }, [exchangeLong, exchangeShort, leverageTouched]);

  /**
   * Whether this account can place reduce-only orders right now. **Decided on
   * the server** (the rules differ per exchange: net mode is common to all,
   * and OKX also requires the account mode to be futures / multi-currency
   * margin); the frontend trusts only this one boolean and doesn't assemble
   * it itself.
   *
   * When absent (unreadable) the checkbox is **not shown**: treating it as
   * usable would offer an option the exchange doesn't honor at all — OKX
   * **silently ignores** it in long/short mode, so users would think they
   * placed a reduce-only order when what went out is an ordinary order that
   * can flip the position.
   */
  const canReduceOnly =
    leverageQ.data?.reduceOnlySupported === true &&
    // Plan orders have an extra gate (#718): in OKX net mode ordinary orders
    // can be reduce-only but plan orders can't (51205). Switching to the plan
    // order tab hides the checkbox, and the effect below clears it along the
    // way
    !(kind === 'plan' && leverageQ.data?.planReduceOnlySupported === false);
  /**
   * Will this order really carry reduceOnly: checked, and this account can
   * actually use it right now
   */
  const reducing = canReduceOnly && reduceOnly;
  /**
   * Uncheck when eligibility is lost (common case: the user switched from net
   * to hedge mode in the exchange app and the panel re-reads it). Otherwise
   * the checkbox goes **invisible** — no longer rendered, yet the state is
   * still true, and every later decision (strategy, max open, button copy)
   * would rely on `reducing` to stay correct; rather than guarding
   * everywhere, keep this one state consistent with the screen.
   */
  useEffect(() => {
    if (!canReduceOnly) setReduceOnly(false);
  }, [canReduceOnly]);

  /**
   * When switching to an exchange **not** in PLAN_INDEX_TRIGGER_EXCHANGES,
   * reset the trigger source to mark price: keeping a grayed-out option as
   * the current value shows something unselectable in the dropdown, and
   * submitting earns a 422 from the server.
   *
   * (This used to say "exchanges that don't support index price triggers
   * (Bitget)" — Bitget was later verified to support all three sources and
   * has long been on the list, so this branch never runs for it. Keeping that
   * sentence would only make people think Bitget doesn't support it. The list
   * is the criterion; don't name exchanges in the comment.)
   */
  useEffect(() => {
    if (exchange === undefined) return;
    if (PLAN_INDEX_TRIGGER_EXCHANGES.includes(exchange)) return;
    setTriggerSource((sourceNow) =>
      sourceNow === 'index' ? 'mark' : sourceNow,
    );
  }, [exchange]);

  /**
   * Price defaults to the last price: while the user hasn't touched the price
   * box, its number follows the last price (snapped to tick).
   *
   * Written only while `priceTouched` is false: once the user has typed, or
   * tapped a level in the order book, the box belongs to them and market ticks
   * must not change their number — that's the source of incidents like "the
   * price I was looking at isn't the price that was sent". To hand control
   * back, tap the last price in the middle of the order book (a pricePick
   * with follow resets priceTouched, so it follows again; for the plan order
   * cell it's the "最新价" (Last price) button in the box).
   */
  useEffect(() => {
    if (priceTouched || !needsPrice || !(lastPrice > 0)) return;
    setPrice(
      decStr(
        tickSize > 0 ? snapToStep(lastPrice, tickSize, priceDp) : lastPrice,
        priceDp || 8,
      ),
    );
  }, [priceTouched, needsPrice, lastPrice, tickSize, priceDp]);

  // Tapping the order book = "I want to place at this level", so also switch
  // the order type back to limit and the mode back to open: filling in a price
  // in market mode yet filling at market is the inconsistency most likely to
  // cost users silently
  // biome-ignore lint/correctness/useExhaustiveDependencies: only seq changes count; refill even when the price string is the same
  useEffect(() => {
    if (pricePick === undefined) return;
    setMode('open');
    // In plan order mode, tapping the book picks the **trigger price**; all
    // other modes go back to an ordinary limit order. In a plan order, price
    // is "the order price placed after triggering"; filling the book price in
    // there would make users think they set a trigger point when nothing
    // triggers at all.
    if (kind === 'plan') {
      setTriggerPrice(pricePick.price);
      return;
    }
    setKind('limit');
    // Tapping a level = the user set the price themselves: the price mode goes
    // back to last price (otherwise the box shows the level just tapped while
    // what's submitted is another number best price currently resolves to),
    // and stops following the market
    setPriceMode('last');
    // The tap was on the last price in the middle: hand back to the market
    // (after clearing touched, the effect above immediately fills in the
    // current last price and keeps following), rather than treating this
    // frame's number as a manual price
    if (pricePick.follow) {
      setPriceTouched(false);
      return;
    }
    setPriceTouched(true);
    setPrice(pricePick.price);
  }, [pricePick?.seq]);

  const perpTemplates = useMemo(
    () => (templatesQ.data ?? []).filter((tpl) => tpl.scope === 'perp'),
    [templatesQ.data],
  );
  /**
   * Selectable strategies = those in the list + the one-off strategy this panel
   * built
   */
  const choosableTemplates = useMemo(
    () => (adhoc ? [...perpTemplates, adhoc.template] : perpTemplates),
    [perpTemplates, adhoc],
  );
  /**
   * The default strategy (the DB guarantees at most one per user). Shapes perps
   * can't place (staged / trailing / breakeven) are **not auto-selected**:
   * auto-selecting a strategy that inevitably grays out the order button would
   * just make users think ordering is broken. Instead, the area below the
   * dropdown says plainly that the default strategy isn't in effect.
   */
  const defaultTemplate = perpTemplates.find(
    (tpl) => tpl.isDefault && !perpTemplateUnusableReason(tpl),
  );
  const unusableDefault = perpTemplates.find(
    (tpl) => tpl.isDefault && perpTemplateUnusableReason(tpl),
  );
  /**
   * Effective strategy id: the picked one if it's still in the list (a strategy
   * may have been deleted or had its scope changed), otherwise fall back to
   * the default strategy — that's the whole meaning of "默认保护策略" (default
   * protection strategy).
   */
  const openTemplateId =
    templateChoice !== null &&
    (templateChoice === 'none' ||
      choosableTemplates.some((tpl) => tpl.id === templateChoice))
      ? templateChoice
      : (defaultTemplate?.id ?? 'none');
  const templateId =
    // The loss unit carries its own stop and nothing else (#1972): neither
    // the picked strategy nor the default one
    lossUnit
      ? 'none'
      : reducing
        ? // Reduce-only may not carry a strategy: strategy conversion only
          // knows side, and a reduce-only buy **closes a short**, exactly
          // reversing long and short (TP would be computed as SL); the server
          // rejects this combination fail-closed (see the refine in
          // perpOrderRequest). Here it's likewise treated as "不挂" (None),
          // rather than quietly sending the user's chosen strategy to earn a
          // 422.
          // The chart quick-trade popup (#1040) only opens, using
          // openTemplateId (ignores this checkbox)
          'none'
        : openTemplateId;
  /**
   * **No ordering** before the strategy list has loaded (unless the user
   * explicitly picked "不挂" (None)).
   *
   * While the list is pending/error perpTemplates is an empty array, so
   * defaultTemplate is undefined and templateId silently falls back to
   * 'none' — a user with a default protection strategy would open a naked
   * position without noticing at all. This isn't a loading-state UX issue,
   * it's a funds-safety issue, so it's fail-closed: if unreadable, block, and
   * let users see it and decide themselves.
   */
  const openTemplatesUnready =
    templateChoice !== 'none' && (templatesQ.isPending || templatesQ.isError);
  const templatesUnready = !reducing && !lossUnit && openTemplatesUnready;

  /**
   * The best price this side would place at right now; 0 = the book has no
   * such level (including the book not read yet).
   *
   * Recomputing every frame is **intentional**: the user picked "that level
   * of the book", not "the number at the moment the panel opened", and
   * pressing open long uses this frame's value — the same mental model as
   * last-price following.
   */
  const bboPriceFor = (side: 'buy' | 'sell') =>
    bboMode ? (resolveBboPrice(book, side, bboRef) ?? 0) : 0;
  const bboBuy = bboPriceFor('buy');
  const bboSell = bboPriceFor('sell');
  /**
   * In best-price mode the price box has no number (the right side is the
   * level dropdown), so the price that would be placed must be shown
   * elsewhere, otherwise users have no idea what price they're offering
   * before pressing open long. Both directions are printed: buys take the
   * asks and sells take the bids, so there are two numbers anyway; printing
   * only one means half the users see the other side's price.
   */
  const bboHint =
    bboMode && bboBuy > 0 && bboSell > 0
      ? t('perp-place-long-v0-short-v1-quote', {
          v0: fmtPrice(bboBuy, inst?.tickSize),
          v1: fmtPrice(bboSell, inst?.tickSize),
          quote,
        })
      : undefined;

  /**
   * Fill price for estimates: the limit family uses the order price input
   * (last price if empty); market uses the last price; plan orders use the
   * post-trigger execution price (for market execution approximated by the
   * trigger price — that's the expected fill area).
   *
   * In best-price mode long and short are **two numbers** (buys take the
   * asks, sells take the bids), while this needs one reference price shared
   * by both sides, so take the higher: the higher the price, the less qty the
   * same margin can open — same definition as elsewhere in this panel where
   * "one number shared by both sides takes the conservative value"
   * (sharedLeverage takes min).
   */
  const { price: effectivePrice } = perpPreviewAnchor({
    plan: kind === 'plan',
    planLimit: planExecution === 'limit',
    bboMode,
    needsPrice,
    price: Number(price),
    triggerPrice: Number(triggerPrice),
    bboBuy,
    bboSell,
    lastPrice,
  });
  /**
   * TP/SL conversion anchor (#977): same definition as the server's
   * `tpslAnchorPrice`, taken per side. Differs from effectivePrice above
   * (used for margin estimates; best price takes the higher of the two
   * sides).
   */
  const tpslAnchorFor = (side: 'buy' | 'sell') =>
    perpTpslPreviewAnchor({
      side,
      plan: kind === 'plan',
      planLimit: planExecution === 'limit',
      bboMode,
      needsPrice,
      price: Number(price),
      triggerPrice: Number(triggerPrice),
      bboBuy,
      bboSell,
      lastPrice,
      markPrice,
    });
  /**
   * Loss unit (#1976): the price each side's size and legs are worked out
   * at — the anchor above, where the server will measure the stop from, not
   * effectivePrice. The two agree for a market order and a limit resting off
   * the book; a marketable limit anchors at the mark instead of its own
   * price (and a plan limit on the far side of its trigger at the trigger).
   * Sized at effectivePrice, a sell limit at 90 000 with the mark at 100 000
   * (20x, stop 50%, loss 10) went out 11% too large, its stop resting at
   * 102 500 while the form said 92 250 (2026-12-04 review of #1971). The
   * chart's orders already size from this anchor (`lossPickPlan`).
   */
  const lossAnchor = {
    buy: tpslAnchorFor('buy').price,
    sell: tpslAnchorFor('sell').price,
  };

  /**
   * Margin this order can use (the denominator for the local max-open
   * estimate; isolated takes the smaller of it and the wallet balance, see
   * perpAvailableMargin)
   */
  const available = perpAvailableMargin(accountQ.data, marginMode);
  const hasAccount = accountQ.data?.accountId !== undefined;
  const accountError = accountQ.data?.error;
  /**
   * Read-only Key: the server already blocks it when resolving the account
   * (the permission gate in resolveOptionAccount), returning no accountId on
   * this path, so `hasAccount` is false too — the block reason must
   * recognize this code, or it falls back to "未绑定可交易账户" (No tradable
   * account bound) and points people to re-bind (while binding never blocked
   * read-only Keys in the first place).
   */
  const noTradePermission = accountError === 'trade_permission_missing';
  /**
   * Account-mode gate (e.g. OKX spot mode can't trade perps): absent = no such
   * gate
   */
  const eligibility = accountQ.data?.eligibility;
  const modeBlocked = eligibility !== undefined && !eligibility.eligible;

  /**
   * This side's leverage: open long uses the long one, open short the short
   * one
   */
  const levFor = (side: 'buy' | 'sell') =>
    side === 'buy' ? leverage.long : leverage.short;
  /**
   * When **one number is shared by both sides**, take the smaller leverage
   * (qty-preserving conversion on unit switch, the preview qty in the leverage
   * dialog; the percentage buttons' base now takes the smaller of the two
   * sides' max open, see maxQty): a qty computed for the smaller side is
   * always valid for the other, while the reverse lets people enter a number
   * that passes for open long but gets rejected for open short. No difference
   * when the two are equal.
   *
   * Note this **no longer includes** the qty box's "成本" (Cost) basis — cost =
   * notional ÷ leverage + fees, so leverage is part of its definition, and
   * sharing one leverage across sides would silently redefine "spend 90" as
   * "90 on the smaller-leverage side", leaving the other side able to spend
   * only a third. That path now computes per side, see lib/perp-order-qty.
   */
  const sharedLeverage = sharedPerpLeverage(leverage);

  /**
   * The reduce-only gate is **position size**, not margin. OKX docs are
   * explicit: if the qty exceeds the position size the whole order is
   * rejected, **not automatically truncated to the position size** — so if
   * this check can be done locally, don't trade it for a rejection code.
   *
   * In net mode this contract has at most one net position (reduce-only only
   * appears in net mode, see canReduceOnly); buy reduces a short, sell
   * reduces a long. reduce rather than taking the first entry, so that "two
   * same-side positions that theoretically shouldn't exist" still get a
   * correct sum rather than half.
   *
   * `undefined` = positions not read yet / read failed, in which case **don't
   * block** (fail-open): on this path the cost of blocking wrongly is "wanting
   * to close but the button won't press", far worse than letting the exchange
   * reject an oversized order.
   */
  const positionsUnready =
    positionsQ.isPending ||
    positionsQ.isError ||
    positionsQ.data?.error !== undefined;
  const heldHere = (positionsQ.data?.positions ?? []).filter(
    (p) => p.ref.symbol === symbol,
  );
  const reducibleFor = (side: 'buy' | 'sell'): number | undefined => {
    if (positionsUnready) return undefined;
    const want = side === 'buy' ? 'short' : 'long';
    return heldHere
      .filter((p) => p.side === want)
      .reduce((sum, p) => sum + Number(p.quantity), 0);
  };

  /**
   * Max open qty per the exchange's definition (#460). Risk-limit tiers missed
   * by the local estimate, the margin market orders tie up based on the limit
   * price band, and the unrealized-loss reserve for adverse-direction limits
   * can only be answered by the exchange itself.
   *
   * The limit price is sent only when **the user typed a price by hand**, and
   * debounced: while the price box is untouched it changes tick by tick with
   * the last price, and a new queryKey per tick means a call to the exchange
   * per tick; without px the exchange computes at the limit band's edge,
   * more conservative than the last price, which is the safe direction for a
   * cap. Best price / plan orders likewise ask at market — a plan order's
   * anchor (trigger price) may be far from market, so the answer is scaled to
   * the anchor afterwards (see planMaxOpen).
   * Under reduce-only the 100% base is the position size; not asked. Also not
   * asked while leverage hasn't caught up with the exchange-side setting:
   * before leverage is read back, and in the frame between read-back and the
   * follow effect taking hold, leverage is still the panel default, and the
   * answer would immediately be superseded by the real-leverage query — a
   * wasted call to the exchange.
   */
  const leverageSynced =
    !leverageQ.isPending &&
    (leverageTouched ||
      ((exchangeLong === undefined || leverage.long === exchangeLong) &&
        (exchangeShort === undefined || leverage.short === exchangeShort)));
  const limitPx =
    needsPrice && kind !== 'plan' && !bboMode && priceTouched
      ? price.trim()
      : '';
  const debouncedLimitPx = useDebounced(limitPx, 400);
  const maxOpenQ = usePerpMaxOpen(
    exchange !== undefined &&
      hasAccount &&
      !reducing &&
      symbol !== '' &&
      leverageSynced
      ? {
          exchange,
          ...(tradeAccountId ? { accountId: tradeAccountId } : {}),
          symbol,
          marginMode,
          ...(Number(debouncedLimitPx) > 0
            ? { orderType: 'limit' as const, price: debouncedLimitPx }
            : { orderType: 'market' as const }),
          longLeverage: leverage.long,
          shortLeverage: leverage.short,
        }
      : undefined,
    // During the 400ms debounce the answer is for the old price; convert at the
    // price box's current price (#466)
    limitPx,
  );
  /**
   * Convert the exchange's answer to this order's anchor: plan orders ask at
   * market but tie up margin at the trigger price (#483); for other shapes the
   * anchor is the price asked at, used as is.
   */
  const exchangeMax =
    kind === 'plan'
      ? planMaxOpen(maxOpenQ.data ?? {}, lastPrice, effectivePrice)
      : maxOpenQ.data;
  /**
   * This order executes at market: the exchange freezes at a raised
   * protection price, so the local estimate raises accordingly (see
   * maxPerpQuantity)
   */
  const marketExecution =
    kind === 'market' || (kind === 'plan' && planExecution === 'market');
  /**
   * Local estimate (fallback when the exchange can't answer; previewing an
   * arbitrary leverage in the leverage dialog can only use it too). Definition
   * in perpLocalMaxOpen in lib/perp-max-open: plan orders carry no mark price
   * (the anchor is the trigger price).
   */
  const maxOpenLocalArgs = (lev: number, side: 'buy' | 'sell') => ({
    available,
    price: effectivePrice,
    leverage: lev,
    side,
    marketOrder: marketExecution,
    ...(kind !== 'plan' ? { markPrice } : {}),
    lotSize,
    qtyDp,
  });
  /**
   * How much this side can open: the exchange's figure if given, otherwise the
   * local estimate (perpMaxOpenQty; the chart quick-trade popup #1040 uses the
   * same function)
   */
  const maxQtyFor = (side: 'buy' | 'sell') =>
    perpMaxOpenQty(exchangeMax, maxOpenLocalArgs(levFor(side), side));
  /**
   * The shared max-open qty (percentage buttons) takes the smaller of the two
   * sides: filling to its 100% can be opened on both sides. Truly out of
   * bounds is "exceeds even the larger side", see blocked.
   *
   * In net mode while long X, the exchange's sell-side max open **includes
   * first closing this X** (#472, verified on both exchanges' demo trading,
   * see the PerpMaxOpenSize comment). **Not deducted**: that's the exchange's
   * definition of "how large this sell order can be at most", and orders at
   * it × 0.99 are accepted by both exchanges; deducting would make it smaller
   * than the number in the exchange app. And since the percentage buttons
   * take the smaller side, the side holding the position (buy) is already
   * smaller due to margin in use, so 100% never lands on the number that
   * includes the closing part.
   */
  const maxQty = reducing
    ? // Under reduce-only the percentage buttons' base is "how much can be
      // reduced", not "how much can be opened": at most one direction holds a
      // position (net mode), so the larger is that one; if neither does it's
      // 0 and the buttons gray out — there's nothing to reduce then anyway
      Math.max(reducibleFor('buy') ?? 0, reducibleFor('sell') ?? 0)
    : Math.min(maxQtyFor('buy'), maxQtyFor('sell'));

  // ---------- Qty unit ----------

  /**
   * 1 contract = how much base; 0 when unavailable (then the dropdown omits
   * "张" (contracts), see lib/perp-qty-unit)
   */
  const contractMultiplier =
    Number(inst?.contractMultiplier) > 0 ? Number(inst?.contractMultiplier) : 0;
  // The underlying's asset class trusts the exchange's own value first (OKX
  // instCategory → assetClass), falling back to the hand-maintained underlying
  // table only when upstream gives none (see lib/perp-qty-unit)
  const tradFi = isTradFiUnderlying({ assetClass: inst?.assetClass, base });
  const unitOpts = { lotSize, contractMultiplier };
  const unitCtx = {
    price: effectivePrice,
    leverage: sharedLeverage,
    contractMultiplier,
    stopPct,
    // One number shared by both sides takes the conservative one (same rule
    // as sharedLeverage): the lower anchor has the shorter stop distance, so
    // a size converted to a loss amount at it comes back no larger on either
    // side (a percentage button's "100%" stays within max-open)
    lossPrice: Math.min(lossAnchor.buy, lossAnchor.sell),
    ...(lossFeeRate !== undefined ? { feeRate: lossFeeRate } : {}),
  };
  // useMemo isn't about saving compute but about stable deps for the effect
  // below: a new array on every render would run the effect every frame
  const qtyUnits = useMemo(
    () => availablePerpQtyUnits({ exchange, contractMultiplier, tradFi }),
    [exchange, contractMultiplier, tradFi],
  );

  // If the selected unit no longer exists on the current contract (switched
  // exchange, switched to a coin underlying, contract rules just arrived),
  // fall back to the coin itself: with a value not in the list, the Select
  // trigger renders blank, and the number in the input would be submitted
  // under a basis the user can no longer see.
  // Handled here rather than in the page: available units are determined by
  // contract rules, and this panel is what reads them.
  useEffect(() => {
    if (!qtyUnits.includes(qtyUnit)) onQtyUnitChange('base');
  }, [qtyUnits, qtyUnit, onQtyUnitChange]);

  const qtyInput = Number(qty);
  /**
   * All inputs for the path "number the user typed → qty this side will
   * actually submit" (see lib/perp-order-qty). Anywhere in the panel needing
   * "how many coins" goes through those two functions; don't convert
   * separately again.
   */
  const qtyParams = {
    value: qtyInput,
    unit: qtyUnit,
    price: effectivePrice,
    contractMultiplier,
    leverage,
    lotSize,
    qtyDp,
    stopPct,
    lossPrice: lossAnchor,
    ...(lossFeeRate !== undefined ? { feeRate: lossFeeRate } : {}),
  };
  /**
   * This side's converted qty (unsnapped) and the **qty actually sent**
   * (snapped to the step).
   *
   * Both are per side: under the cost basis with different long/short
   * leverage they're two numbers (90 spent at 10x opens 3.3× the position of
   * 90 at 3x). The four qty bases are leverage-independent and identical on
   * both sides.
   *
   * Estimates, local validation and submission **always use the snapped
   * one**: on coarse-step contracts the trimmed part is far from small (one
   * OKX DOGE step ≈ 200 USDT notional), and computing margin from the
   * unsnapped qty shows the user an order they can't place.
   */
  const baseQtyFor = (side: 'buy' | 'sell') =>
    perpOrderBaseQty(qtyParams, side);
  const orderQtyFor = (side: 'buy' | 'sell') => perpOrderQty(qtyParams, side);
  /**
   * The one shared by both sides (leverage dialog's preview qty, small-position
   * hint): take the smaller, same reason as sharedLeverage
   */
  const sharedOrderQty = perpOrderQtyShared(qtyParams);
  /**
   * One order qty per side (only under the cost basis + different long/short
   * leverage)
   */
  const qtyPerSide = perpOrderQtyDiffersBySide(qtyParams);
  const riskFor = (side: 'buy' | 'sell') =>
    estimatePerpRisk({
      price: effectivePrice,
      quantity: orderQtyFor(side),
      leverage: levFor(side),
      side,
    });

  /**
   * Loss unit (#1972): where this side's stop — and since #1974 its take
   * profit — sits, at the same anchor the size is converted at (lossAnchor,
   * #1976) and this side's leverage. Still "≈": a market order is measured
   * from the mark at the moment it is placed, and the server aligns the
   * triggers to the tick
   */
  const lossOutlineFor = (side: 'buy' | 'sell') =>
    lossSideOutline({
      side,
      price: lossAnchor[side],
      leverage: levFor(side),
      stopPct,
      rewardRisk,
    });
  /** The stop and TP this side would carry, or why they can't be worked out */
  const lossStopText = (side: 'buy' | 'sell'): string | undefined => {
    const o = lossOutlineFor(side);
    if (
      o.stop === undefined ||
      o.movePct === undefined ||
      o.tp === undefined ||
      o.tpMovePct === undefined
    )
      return undefined;
    return t(
      side === 'buy'
        ? 'perp-loss-long-v0-v1-v2-v3'
        : 'perp-loss-short-v0-v1-v2-v3',
      {
        v0: fmtPrice(o.stop, inst?.tickSize),
        v1: lossMoveText(o.movePct),
        v2: fmtPrice(o.tp, inst?.tickSize),
        v3: lossMoveText(o.tpMovePct),
      },
    );
  };
  /**
   * Why this side can't be ordered by loss, judged **per side** (#1976): a
   * short whose TP would sit at or below zero is the short's problem alone
   * — it used to grey out both buttons under "leverage unavailable"
   */
  const lossSideBlock = (side: 'buy' | 'sell'): string | undefined =>
    !(lossAnchor[side] > 0)
      ? t('perp-loss-no-price')
      : lossLegsBlockText({
          side,
          stopPct,
          leverage: levFor(side),
          rewardRisk,
          marginMode,
        });
  /** An ATR stop past the estimated liquidation price under cross (#2514) */
  const lossLiqWarn = (side: 'buy' | 'sell'): string | undefined =>
    atrLiqWarning({
      side,
      stopPct,
      leverage: levFor(side),
      rewardRisk,
      marginMode,
      price: lossAnchor[side],
      tick: inst?.tickSize,
    });
  /**
   * The hint that replaces the strategy dropdown under the loss unit: the
   * stop and TP each side carries and the size it works out to. Not
   * computable → says why, never a made-up number
   */
  const lossHintLines = ((): string[] => {
    if (!lossUnit) return [];
    const why = { buy: lossSideBlock('buy'), sell: lossSideBlock('sell') };
    // The same reason on both sides (no price / no leverage) is said once
    if (why.buy !== undefined && why.buy === why.sell) return [why.buy];
    const head =
      qtyInput > 0
        ? t('perp-loss-head-v0-v1-v2', {
            v0: `${qty} ${quote}`,
            v1: stopPctText(stopPct),
            v2: rewardRisk,
          })
        : t('perp-loss-head-pct-v0-v1', {
            v0: stopPctText(stopPct),
            v1: rewardRisk,
          });
    const side = (s: 'buy' | 'sell') => {
      const text = why[s] === undefined ? lossStopText(s) : undefined;
      if (text === undefined) return why[s] ?? t('perp-loss-no-price');
      const q = orderQtyFor(s);
      const warn = lossLiqWarn(s);
      return `${text}${
        q > 0 ? t('perp-loss-size-v0', { v0: `${fmtSize(q)} ${base}` }) : ''
      }${warn ? ` · ${warn}` : ''}`;
    };
    return [head, side('buy'), side('sell')];
  })();
  /** The confirm dialog's SL / TP rows under the loss unit (#1974) */
  const lossConfirmRows = (side: 'buy' | 'sell'): [string, string][] => {
    const warn = lossLiqWarn(side);
    return [
      ...(lossTpslRows(lossOutlineFor(side), rewardRisk, inst?.tickSize) ?? [
        [
          t('tpsl-tp-sl'),
          lossSideBlock(side) ?? t('perp-loss-no-price'),
        ] satisfies [string, string],
      ]),
      ...(warn
        ? [[t('perp-loss-row-note'), warn] satisfies [string, string]]
        : []),
    ];
  };
  /** This row's basis word: the dropdown trigger and the field label */
  const qtyBasisLabel =
    qtyUnit === 'cost'
      ? t('perp-cost')
      : lossUnit
        ? t('perp-loss-amount')
        : t('order-quantity');

  /**
   * Qty-preserving conversion on unit switch: 0.5 BTC switched to USDT should
   * become 0.5 × price, not 0.5 taken in place as 0.5 USDT — that's the
   * incident most likely when one input box changes basis.
   * If it can't be converted (price not read yet) clear it: better to make the
   * user re-enter than to leave a number whose meaning has changed.
   */
  const changeQtyUnit = (next: PerpQtyUnit) => {
    const b = toPerpBaseQty(Number(qty), qtyUnit, unitCtx);
    onQtyUnitChange(next);
    if (qty.trim() === '') return;
    setQty(
      b > 0
        ? perpQtyUnitValue(fromPerpBaseQty(b, next, unitCtx), next, unitOpts)
        : '',
    );
  };

  /**
   * For the percentage buttons: base qty → input string in the current unit
   */
  const qtyValueInUnit = (q: number) =>
    perpQtyUnitValue(fromPerpBaseQty(q, qtyUnit, unitCtx), qtyUnit, unitOpts);

  /**
   * How many decimals the qty box accepts: follows this basis's step (see
   * perpQtyUnitDecimals)
   */
  const qtyInputRe = perpQtyInputRe(perpQtyUnitDecimals(qtyUnit, unitOpts));

  /**
   * The ⓘ on the qty-basis dropdown: basis explanation + the converted result
   * (converted to base only, **notional value no longer reported**).
   * Previously a permanent line under the qty box, moved into an ⓘ in the same
   * shape as the price box (notional value doesn't appear here — margin and
   * cost are in the "开仓预估" (Open estimate) below, and those two are the
   * numbers to check against the balance).
   *
   * Conversion uses the qty **snapped to the step**, which is what's really
   * submitted — entering 100 in USDT with a contract step of 0.01 BTC, what
   * actually goes out is the qty trimmed onto the grid.
   *
   * Two places fork by side:
   *  - Under the cost basis + different long/short leverage, the same "90" is
   *    two position sizes on the two sides (up to several times apart).
   *    Printing one number would have users order a qty they never saw, so
   *    both are printed.
   *  - Under the coin / lot basis the number in the input is the qty itself,
   *    so this line isn't needed; but when the step trims some off (enter
   *    0.019, step 0.01 → actually 0.01) that part must be stated too.
   */
  const qtyNotes = ((): string | undefined => {
    const parts: string[] = [];
    if (qtyUnit !== 'base') {
      parts.push(perpQtyUnitHint(qtyUnit, { base, quote }, contractMultiplier));
    }
    const long = orderQtyFor('buy');
    const short = orderQtyFor('sell');
    // "手" (lots) and coins are the same number in qty (1 lot = 1 underlying),
    // so the conversion itself is noise
    const needsConversion = qtyUnit !== 'base' && qtyUnit !== 'lot';
    const truncated =
      perpOrderQtyTruncated(qtyParams, 'buy') ||
      perpOrderQtyTruncated(qtyParams, 'sell');
    const amount = qtyPerSide
      ? t('perp-long-v0-short-v1-base', {
          v0: fmtSize(long),
          v1: fmtSize(short),
          base,
        })
      : `${fmtSize(long)} ${base}`;
    if (long > 0 || short > 0) {
      // If the step trimmed it, say "实际下单" (Actual order) explicitly: then
      // the number typed and the qty sent aren't the same thing, and an
      // approximately-equal sign can't explain why their 0.019 became 0.01
      if (truncated) {
        parts.push(
          t('perp-places-v0-step-v1-base', {
            v0: amount,
            v1: fmtSize(lotSize),
            base,
          }),
        );
      } else if (needsConversion) {
        parts.push(`≈ ${amount}`);
      }
    }
    return parts.length > 0 ? parts.join(' · ') : undefined;
  })();

  const template = choosableTemplates.find((tpl) => tpl.id === templateId);
  /**
   * Idempotency key: form unchanged → same key (clicking again after a timeout
   * doesn't become a second real order); form changed → new key (same key
   * with a different payload gets a 409 from the server). Open long / open
   * short share this form signature, so it's split again by direction on
   * submit — the two directions must be two different orders.
   */
  /**
   * The signature holds **the number the user typed and its unit**, not the
   * converted base qty: when ordering in USDT / cost, the base qty shifts a
   * little with every last-price tick, so signing with it means a new key per
   * tick — and a timeout retry becomes a second real order. Signing the raw
   * input, if the previous one actually landed, the retry gets a 409 from the
   * server for a digest mismatch (no duplicate order), which is exactly the
   * side this path wants.
   */
  const idem = usePerpIdempotencyKey([
    exchange,
    symbol,
    kind,
    tif,
    priceMode,
    bboRef,
    // In best-price mode, the prices actually sent (one each for long and
    // short). It holds **the resolved number**, not the level itself: same
    // level but a moved book is a different order and must get a new key,
    // otherwise the second one would be rejected outright by the server with
    // 409 as "same key, different payload"
    bboBuy,
    bboSell,
    price,
    qty,
    qtyUnit,
    triggerPrice,
    triggerSource,
    planExecution,
    marginMode,
    leverage,
    templateId,
    // The loss unit's stop and TP (#1972 / #1974): another percent or
    // ratio is another order; so is counting fees or not (#2226)
    lossUnit
      ? `${stopPctKey(stopPct)}:${rewardRisk}:${lossFeeRate ?? ''}`
      : undefined,
    reducing,
    /**
     * Holds the **converted minutes**, not the raw ttlInput + ttlUnit: "60
     * minutes" and "1 hour" are the same order (byte-identical payload), and
     * signing the raw input would make them two keys; on a timeout retry the
     * server, finding the digest identical, returns the previous order's ack
     * — while the user thinks they changed params. The "hold the number the
     * user typed" rule above targets converted values that drift with the
     * market (base qty); unit conversion is deterministic, so the converted
     * value is right here.
     */
    ttlMinutes,
  ]);
  /**
   * The exchange doesn't support index price triggers (the reason text; also
   * used to gray out that dropdown item)
   */
  const indexTriggerBlocked =
    exchange !== undefined && !PLAN_INDEX_TRIGGER_EXCHANGES.includes(exchange)
      ? t('perp-not-supported-exchange')
      : undefined;
  const templateBlocked = template
    ? perpTemplateUnusableReason(template)
    : undefined;
  /**
   * The chart quick-trade popup (#1040) takes the panel's current margin mode
   * / leverage / strategy / qty unit: an order placed from the popup is the
   * same order as tapping market open long on the panel, and storing these in
   * two places inevitably yields "popup says isolated 10x, panel is cross 3x"
   */
  const openTemplate = choosableTemplates.find(
    (tpl) => tpl.id === openTemplateId,
  );
  usePublishQuickTradeForm(
    exchange === undefined
      ? undefined
      : {
          exchange,
          symbol,
          base,
          lastPrice,
          markPrice,
          book,
          qtyUnit,
          qtyUnits,
          setQtyUnit: onQtyUnitChange,
          marginMode,
          leverage,
          leverageSynced,
          template: openTemplate,
          templatesUnready: openTemplatesUnready
            ? templatesQ.isError
              ? 'error'
              : 'pending'
            : undefined,
          templateBlocked: openTemplate
            ? perpTemplateUnusableReason(openTemplate)
            : undefined,
        },
  );
  /**
   * Which carrier the selected strategy uses when attached to this plan order
   * (plan §7).
   *
   * Only `platform` shows that note: OKX single-level TP/SL is still attached
   * natively with no platform-side window, and telling it "有约 1 分钟延迟"
   * (about a 1-minute delay) would create needless worry.
   */
  const planTpslCarrier =
    kind !== 'plan'
      ? undefined
      : lossUnit
        ? // The loss unit carries its own stop + TP, not `template` (the
          // dropdown is "none" then), so the carrier was never asked and a
          // Bitget plan order said nothing of the platform gap (#1976)
          reducing
          ? undefined
          : perpPlanLossLegsCarrier(exchange)
        : template
          ? perpPlanTemplateCarrier(template, exchange)
          : undefined;

  /**
   * Hard checks before submitting: whatever can be explained locally isn't
   * traded for an exchange rejection code.
   *
   * Every block carries **the field at fault**: the reason shows under the
   * offending input with the box outlined red, not piled under the button —
   * a qty problem written under the button puts the eye in the wrong place,
   * and users just think the button is broken (that's exactly where "I
   * filled in qty and price, why is it still gray" came from).
   *
   * `soft` = merely not filled yet / still loading; the button is still
   * disabled, but an empty box isn't painted red.
   */
  type BlockField = 'margin' | 'qty' | 'price' | 'trigger' | 'template' | 'ttl';
  type Block = { field?: BlockField; message: string; soft?: boolean };

  /**
   * Qty checks are judged **per side**: under the cost basis long and short
   * order qtys can be two numbers, and one passing while the other fails is
   * normal. The criterion always uses orderQtyFor (the qty snapped to the
   * step) — comparing the unsnapped qty would block a perfectly valid order on
   * coarse-step contracts: entering 0.0129 with step 0.01 and 0.0123
   * reducible, what's actually submitted is 0.01, well within the gate, yet
   * "超出可减数量" (Exceeds reducible qty) would hold the close back.
   *
   * Split into "the qty itself" and "the gate" to keep the original error
   * order: problems with the qty itself come before price/strategy (an
   * unplaceable number is mentioned first), and the gate comes last.
   */
  const qtySizeIssueFor = (side: 'buy' | 'sell'): Block | undefined => {
    // The base qty can't be computed (price not read yet, contract value
    // unknown) — submitting now would send the user's "1000 USDT" as 1000
    // coins, so block instead
    if (!(baseQtyFor(side) > 0))
      return {
        field: 'qty',
        message: t('perp-no-reference-price-available-so-order'),
      };
    // Check the minimum order size with the **snapped** qty: when minSize isn't
    // an integer multiple of lotSize (e.g. minSize 0.001, lotSize 0.002), the
    // raw qty passes this check but after floorToStep still falls below
    // minSize, and the server eventually returns MIN_SIZE_NOT_MET — whatever
    // can be explained locally isn't traded for a rejection code
    if (minSize > 0 && orderQtyFor(side) < minSize)
      return {
        field: 'qty',
        // Mention the step too: what blocks is often not "too small" but "not
        // on the step" (on a contract where 1 contract = 1000 coins, entering
        // 1500 snaps to below 1000)
        message:
          lotSize > 0 && lotSize !== minSize
            ? t('perp-below-minimum-order-size-v0-base', {
                v0: fmtSize(minSize),
                base,
                v2: fmtSize(lotSize),
                base_: base,
              })
            : t('perp-below-min-order-size', { v0: fmtSize(minSize), base }),
      };
    return undefined;
  };

  /**
   * This side's gate: opening checks available margin, reduce-only checks
   * position size.
   *
   * The reduce-only gate is **position size**, not margin. OKX docs are
   * explicit: if the qty exceeds the position size the whole order is
   * rejected, **not automatically truncated to the position size** — so if
   * this check can be done locally, don't trade it for a rejection code.
   * Conversely, the max-open gate doesn't apply to reducing at all: blocking
   * with it, a fully positioned account with available margin exhausted
   * couldn't even place a closing order — exactly when it most needs to. The
   * cap is left to the exchange instead (the part exceeding the position is
   * rejected).
   *
   * When positions can't be read, **don't block** (fail-open): on this path
   * the cost of blocking wrongly is "wanting to close but the button won't
   * press", far worse than letting the exchange reject an oversized order.
   */
  const qtyCapIssueFor = (side: 'buy' | 'sell'): Block | undefined => {
    const q = orderQtyFor(side);
    if (!(q > 0)) return undefined;
    if (reducing) {
      const cap = reducibleFor(side);
      if (cap === undefined) return undefined;
      if (!(cap > 0))
        return {
          field: 'qty',
          message:
            side === 'buy'
              ? t('perp-no-short-position-reduce')
              : t('perp-no-long-position-reduce'),
        };
      return q > cap
        ? {
            field: 'qty',
            message:
              side === 'buy'
                ? t('perp-more-than-position-can-reduce-short', {
                    v0: fmtSize(cap),
                    base,
                  })
                : t('perp-more-than-position-can-reduce-long', {
                    v0: fmtSize(cap),
                    base,
                  }),
          }
        : undefined;
    }
    const cap = maxQtyFor(side);
    if (!(cap > 0) || q <= cap) return undefined;
    /**
     * When entering by **cost**, report the cap in cost too. Otherwise you get
     * "可用 294.90、填成本 290 却被拦，提示最多 36,393 WLD" (Available 294.90,
     * cost 290 blocked, max 36,393 WLD): the user entered USDT but the cap is
     * reported in coins, which doesn't line up; moreover the cost conversion
     * counts a single 0.05% taker fee with no margin, while max open counts
     * open+close at 0.06% each times 0.995 (see the maxPerpQuantity and
     * perpQuantityForCost comments) — deliberately different, so the amount
     * the available balance allows in the cost box is somewhat below the
     * balance itself, and that number can only be reported here.
     *
     * Converted with **this side's** leverage (not the smaller-of-both in
     * unitCtx): it's this side being blocked, so the reported number must be
     * one this side can take. fmtCcyAmount truncates down to two decimals
     * (matching the cost box's decimals), so entering it back lands exactly
     * within the gate; the format shares its source with "可用 15,359.61 USDT"
     * (Available 15,359.61 USDT) above, since the two are read side by side.
     */
    if (qtyUnit === 'cost') {
      const capCost = fromPerpBaseQty(cap, 'cost', {
        ...unitCtx,
        leverage: levFor(side),
      });
      if (capCost > 0)
        return {
          field: 'qty',
          message: t('perp-exceeds-available-margin-most-v0', {
            v0: fmtCcyAmount(capCost, quote),
          }),
        };
    }
    return {
      field: 'qty',
      message: t('perp-exceeds-available-margin-most-v0-base', {
        v0: fmtSize(cap),
        base,
      }),
    };
  };

  /**
   * The loss unit's legs (#1972 / #1974), per side like the qty checks: this
   * side's one-off stop + TP can't be carried (`lossLegsBlock`: leverage not
   * read, or a short's TP at or below zero, #1976)
   */
  const lossLegsIssueFor = (side: 'buy' | 'sell'): Block | undefined => {
    if (!lossUnit || reducing) return undefined;
    const message = lossLegsBlockText({
      side,
      stopPct,
      leverage: levFor(side),
      rewardRisk,
      marginMode,
    });
    return message === undefined
      ? undefined
      : {
          field: 'qty',
          message,
          // Candles on their way (#2514): not something to flash red about
          soft: typeof stopPct !== 'number' && stopPct.unready === 'loading',
        };
  };

  /**
   * Only outline the input red when **both** sides fail; a single failing side
   * lands on that side's button (see sideBlocked in directionBlock).
   * Otherwise an account with "long 10x, short 3x" entering a qty only open
   * long can open would get the open-long button blocked too.
   *
   * Which one to report: under reduce-only, the side that **actually has a
   * position to reduce**; otherwise "当前没有空仓可减" (No short position to
   * reduce) would explain what's really a "too much entered" problem (in net
   * mode the other side never has anything to reduce).
   */
  const bothSides = (
    issue: (side: 'buy' | 'sell') => Block | undefined,
  ): Block | undefined => {
    const buy = issue('buy');
    const sell = issue('sell');
    if (!buy || !sell) return undefined;
    if (reducing)
      return (reducibleFor('sell') ?? 0) >= (reducibleFor('buy') ?? 0)
        ? sell
        : buy;
    return buy;
  };

  const blocked = ((): Block | undefined => {
    // Permission is checked before "no account bound": both lead to
    // hasAccount=false, but the ways out are completely different
    if (noTradePermission)
      return { message: NO_TRADE_PERMISSION_REASON, soft: true };
    if (!hasAccount) return { message: NO_ACCOUNT_REASON, soft: true };
    if (modeBlocked)
      return {
        message: t('perp-current-exchange-account-mode-does-not'),
        soft: true,
      };
    // The loss unit sizes an opening order around its stop; a reduce-only
    // order has no stop to size on (and may carry no strategy)
    if (lossUnit && reducing)
      return { field: 'qty', message: t('perp-loss-reduce-only') };
    if (!(qtyInput > 0))
      return { field: 'qty', message: t('perp-enter-size'), soft: true };
    const lossIssue = bothSides(lossLegsIssueFor);
    if (lossIssue) return lossIssue;
    const sizeIssue = bothSides(qtySizeIssueFor);
    if (sizeIssue) return sizeIssue;
    if (templatesUnready)
      return templatesQ.isError
        ? {
            field: 'template',
            message: t('perp-failed-read-tp-sl-strategy-refresh'),
          }
        : {
            field: 'template',
            message: t('perp-reading-tp-sl-strategy'),
            soft: true,
          };
    if (kind === 'plan' && !(Number(triggerPrice) > 0))
      return {
        field: 'trigger',
        message: t('perp-enter-trigger-price'),
        soft: true,
      };
    if (bboMode) {
      /*
       * Block if the selected level has no price right now. **No fallback to an
       * adjacent level**: the user chose "level 5", and passing off level 3 as
       * it would order at a price never shown on screen.
       * While the book hasn't been read it's only soft — painting the box red
       * the instant it mounts would be a false alarm.
       */
      if (!(bboBuy > 0) || !(bboSell > 0))
        return {
          field: 'price',
          message: book
            ? t('perp-order-book-has-no-v0-level', {
                v0: BBO_REF_LABEL[bboRef],
              })
            : t('perp-reading-order-book'),
          soft: book === undefined,
        };
    } else if (needsPrice && !(Number(price) > 0))
      return {
        field: 'price',
        message:
          kind === 'plan'
            ? t('perp-enter-order-price-used-after-trigger')
            : t('perp-enter-order-price'),
        soft: true,
      };
    if (templateBlocked) return { field: 'template', message: templateBlocked };
    // Block a TTL over the cap on the spot: zod's .max() returns a 400 without
    // a business code, while this can be fully explained locally (same rule as
    // the rest of this panel: "if it can be judged locally, judge it locally")
    if (ttlMinutes !== undefined && ttlMinutes > PERP_MAX_TTL_MINUTES)
      return {
        field: 'ttl',
        message: t('perp-expiry-can-most-v0-days', {
          v0: PERP_MAX_TTL_MINUTES / (60 * 24),
        }),
      };
    return bothSides(qtyCapIssueFor);
  })();
  const blockedReason = blocked?.message;
  /**
   * Whether this field is outlined red with an explanation; soft ones only
   * disable the button without an error
   */
  const fieldError = (f: BlockField) =>
    blocked && !blocked.soft && blocked.field === f
      ? blocked.message
      : undefined;

  /**
   * Order confirmation (#1039): off by default (since launch a click sends),
   * shown only when enabled in settings. It shows a one-screen recap, and
   * confirming goes through the same doSubmit below — best price is taken
   * from the book **at the moment of confirming**, consistent with the
   * no-confirm path
   */
  const confirmOrders = useNeedsConfirm('perp-order-panel');
  const [orderConfirm, setOrderConfirm] = useState<'buy' | 'sell' | null>(null);
  /**
   * The confirm dialog's "交易所" (Exchange) row carries the demo trading
   * marker (same as the cancel confirm dialog): without a confirm dialog the
   * chance of ordering in the wrong environment is highest
   */
  const tradeAccount = useExchangeAccounts().data?.find(
    (a) => a.id === tradeAccountId,
  );
  const submit = (side: 'buy' | 'sell') => {
    if (blockedReason || exchange === undefined) return;
    if (confirmOrders) {
      setOrderConfirm(side);
      return;
    }
    doSubmit(side);
  };

  const doSubmit = (side: 'buy' | 'sell') => {
    if (blockedReason || exchange === undefined) return;
    // Step snapping happens at submit rather than on input: correcting during
    // input would interrupt typing.
    // Per side: under the cost basis this side's qty differs from the other's
    const q = orderQtyFor(side);
    if (!(q > 0)) {
      toast.error(
        t('perp-size-must-multiple-v0-base', { v0: fmtSize(lotSize), base }),
      );
      return;
    }
    const snap = (v: number) =>
      decStr(tickSize > 0 ? snapToStep(v, tickSize, priceDp) : v, priceDp || 8);
    /**
     * The order price actually sent for the limit family: in best-price mode,
     * that level of the book **at the moment of pressing** (recomputed every
     * frame, see bboPriceFor); otherwise the input box. If the level can't be
     * had, blocked has already stopped it earlier and this isn't reached.
     */
    const limitPrice = bboMode ? bboPriceFor(side) : Number(price);
    // Taken now, at the moment of pressing (or confirming): what the confirm
    // dialog just showed is what's sent, even if the loss unit's stop is
    // still being built below
    const note = noteDraft.take();
    /** Sends the order carrying strategy `tplId` (none when undefined) */
    const send = (tplId: string | undefined) => {
      if (kind === 'plan') {
        placePlan.mutate(
          {
            idempotencyKey: `${idem.key}-${side}`,
            exchange,
            accountId: tradeAccountId,
            symbol,
            side,
            quantity: decStr(q, qtyDp || 8),
            // The trigger price is **not snapped to tick on the frontend**:
            // both exchanges infer rises-to/falls-to from "trigger price vs
            // current price at order time", and rounding to nearest could push
            // a trigger hugging the current price to its other side — "buy
            // when it rises to X" instantly becomes "buy when it falls to X".
            // The server has the current price and rounds directionally
            // (lib/perp-plan.ts alignTriggerAway)
            // Decimals definition in planTriggerPriceStr: rounding to nearest
            // at tick decimals = nearest snap
            triggerPrice: planTriggerPriceStr(triggerPrice, priceDp),
            triggerSource,
            execution: planExecution,
            ...(planExecution === 'limit'
              ? { price: snap(Number(price)) }
              : {}),
            marginMode,
            leverage: levFor(side),
            ...(reducing ? { reduceOnly: true } : {}),
            ...(tplId ? { templateId: tplId } : {}),
            ...note.fields,
          },
          {
            onSuccess: (r) => {
              toast.success(
                t('perp-trigger-order-placed-when-v0-reaches', {
                  v0: perpPlanTriggerSourceLabel(triggerSource),
                  v1: fmtPrice(Number(r.triggerPrice), inst?.tickSize),
                  v2: side === 'buy' ? t('order-buy') : t('order-sell'),
                  v3: fmtSize(r.quantity),
                  base,
                  v5: r.tpsl?.attached.length
                    ? t('perp-tp-sl-attached-once-fills')
                    : '',
                }),
              );
              note.accepted(r);
              idem.reset();
              clearQty();
              setTriggerPrice('');
            },
            onError: (e: Error) => {
              toast.error(e.message);
              // Definite rejection → new key (ackUnknown keeps it, so a
              // timeout retry can't become a duplicate order)
              if (isDeterministicPerpReject(e)) idem.reset();
            },
          },
        );
        return;
      }

      place.mutate(
        {
          idempotencyKey: `${idem.key}-${side}`,
          exchange,
          accountId: tradeAccountId,
          symbol,
          side,
          type: kind === 'market' ? 'market' : 'limit',
          ...(kind !== 'market' ? { price: snap(limitPrice) } : {}),
          ...(kind === 'advanced' ? { timeInForce: tif } : {}),
          // Hidden means not sent (see usesTtl): ttlMinutes is always
          // undefined for order types where it doesn't apply
          ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
          quantity: decStr(q, qtyDp || 8),
          marginMode,
          leverage: levFor(side),
          ...(reducing ? { reduceOnly: true } : {}),
          ...(tplId ? { templateId: tplId } : {}),
          ...note.fields,
        },
        {
          onSuccess: (r) => {
            toastPerpPlaced(r, { side, reducing, base });
            // After the placed toast, so the warning stacks under it rather
            // than reading as the order's own outcome
            note.accepted(r);
            idem.reset();
            clearQty();
          },
          onError: (e: Error) => {
            toast.error(e.message);
            // Definite rejection → new key: retrying an "insufficient
            // balance" order after depositing shouldn't hit the cached
            // rejection again
            if (isDeterministicPerpReject(e)) idem.reset();
          },
        },
      );
    };

    const plan = orderStopPlan({
      unit: qtyUnit,
      side,
      templateId: template?.id,
      stopPct,
      rewardRisk,
      leverage: levFor(side),
      marginMode,
    });
    if (plan.kind === 'strategy') {
      send(plan.templateId);
      return;
    }
    // The loss unit (#1972 / #1974): build the one-off stop + TP first,
    // then order with it. Same rules + same leverage + same ratio dedupe to
    // one row on the server, so this spends no quota per order. If it can't
    // be built, nothing is ordered — an order sized on a stop it doesn't
    // carry is exactly the naked position this unit exists to avoid. No
    // retry (trade mutation)
    if (plan.kind === 'blocked') return;
    setStopBuilding(side);
    createStop.mutateAsync(plan.create).then(
      (tpl) => {
        setStopBuilding(undefined);
        send(tpl.id);
      },
      (e: Error) => {
        setStopBuilding(undefined);
        toast.error(t('perp-loss-tpsl-failed', { v0: e.message }));
      },
    );
  };

  /**
   * The "可用" (Available) row.
   *
   * Prints the **wallet balance** (what the user actually holds); falls back
   * to `availableMargin` only when `walletBalance` is absent (the exchange
   * can't distinguish the two, e.g. OKX).
   *
   * Meanwhile the "可开 / 保证金" (Max open / Margin) gate below has always
   * used `availableMargin` — on a Bitget unified account it's `effEquity −
   * imr`, including cross-currency equity and unrealized PnL, observed to be
   * over four thousand above the USDT wallet balance. With two numbers of
   * different definitions stacked together, people will subtract them, and
   * "保证金 19,858 怎么超过可用 15,843 了" (how is margin 19,858 above available
   * 15,843) becomes a question nobody can answer.
   *
   * So: **the number stays** (the balance is "how much money I have"), an ⓘ
   * explains the difference and reports the number the gate actually uses.
   * The criterion is "the two numbers format differently", not some
   * threshold — this ⓘ's only reason to exist is to explain a **visible**
   * mismatch, and when both print the same it's just noise.
   */
  const availableRow = ((): React.ReactNode => {
    const ccy = accountQ.data?.marginCurrency ?? 'USDT';
    const shown =
      accountQ.data?.walletBalance ?? accountQ.data?.availableMargin;
    if (accountError || shown === undefined)
      return <Row label={t('perp-available')} value='—' tone='muted' />;
    const shownText = fmtCcyAmount(shown, ccy);
    // The gate uses available (for isolated already the smaller of it and the
    // wallet balance, see its comment), so the ⓘ must report the same number:
    // reporting availableMargin would, under isolated, explain a number the
    // gate isn't actually using
    const gateText =
      accountQ.data?.availableMargin === undefined ||
      !Number.isFinite(available)
        ? undefined
        : fmtCcyAmount(available, ccy);
    return (
      <Row
        label={t('perp-available')}
        value={shownText}
        tone='muted'
        {...(gateText !== undefined && gateText !== shownText
          ? {
              tip: t('perp-wallet-balance-max-size-margin-below', {
                v0: gateText,
              }),
            }
          : {})}
      />
    );
  })();

  /**
   * The open long / open short blocks: each with its own max open, cost and
   * estimated liquidation price + submit button.
   * Written as render functions, not inline components — an inline component
   * is a new component type on every render, so React would unmount and
   * rebuild the whole block and input focus would be lost.
   */
  const pending =
    place.isPending || placePlan.isPending || stopBuilding !== undefined;
  /**
   * Text on the order button (direction + leverage), copied verbatim into the
   * confirm dialog's "方向" (Direction) row. Under reduce-only it states the
   * **closing direction** (buy = close short) and leverage is no longer
   * printed: this order opens nothing, leverage is irrelevant, and printing it
   * would only be read as "close at 25x"
   */
  const actionLabel = (side: 'buy' | 'sell') => {
    const long = side === 'buy';
    return reducing
      ? kind === 'plan'
        ? long
          ? t('perp-trigger-close-short')
          : t('perp-trigger-close-long')
        : long
          ? t('perp-close-short')
          : t('perp-close-long')
      : kind === 'plan'
        ? `${long ? t('perp-trigger-long') : t('perp-trigger-short')} ${levFor(side)}x`
        : `${long ? t('perp-open-long') : t('perp-open-short')} ${levFor(side)}x`;
  };
  /**
   * Order confirm dialog recap: contract, exchange, direction, type, price,
   * qty
   */
  const confirmRows = (side: 'buy' | 'sell'): [string, string][] => {
    const tick = inst?.tickSize;
    const priceRow: [string, string][] =
      kind === 'market'
        ? [[t('order-order-price'), t('order-market')]]
        : kind === 'plan'
          ? [
              [t('perp-trigger-price'), fmtPrice(Number(triggerPrice), tick)],
              [
                t('order-order-price'),
                planExecution === 'limit'
                  ? fmtPrice(Number(price), tick)
                  : t('order-market'),
              ],
            ]
          : [
              [
                t('order-order-price'),
                bboMode ? BBO_REF_LABEL[bboRef] : fmtPrice(Number(price), tick),
              ],
            ];
    return [
      [t('order-contract'), displaySymbol(symbol)],
      [
        t('perp-exchange'),
        exchange
          ? `${exchangeName(exchange)}${tradeEnvSuffix(tradeAccount?.simulated)}`
          : '—',
      ],
      [t('order-side'), actionLabel(side)],
      [
        t('confirm-order-type'),
        ORDER_KINDS.find((k) => k.value === kind)?.label ?? kind,
      ],
      ...priceRow,
      [t('perp-order-size-col'), `${fmtSize(orderQtyFor(side))} ${base}`],
      ...(lossUnit ? lossConfirmRows(side) : confirmTpslRows(template)),
      ...orderNoteConfirmRow(noteDraft.doc),
    ];
  };
  // The in-flight direction comes from the mutation's variables: both button
  // blocks share one mutation, so looking only at isPending would show
  // "提交中…" (Submitting…) on the block that wasn't pressed too
  const pendingSide = stopBuilding
    ? stopBuilding
    : place.isPending
      ? place.variables?.side
      : placePlan.isPending
        ? placePlan.variables?.side
        : undefined;
  /**
   * Inputs for the strategy preview (shared by the detailed view and the
   * detailed view in the Sheet; don't write separate ones: if the two compute
   * different trigger prices, users can't know which to trust).
   */
  /**
   * Levels where ratio × this order's qty falls below the minimum executable
   * qty (see perpSubLotStages)
   */
  const subLotStages = useMemo(
    () =>
      template && sharedOrderQty > 0 && lotSize > 0
        ? perpSubLotStages(template, sharedOrderQty, lotSize, minSize)
        : [],
    [template, sharedOrderQty, lotSize, minSize],
  );
  const previewTemplateOption = template
    ? {
        id: template.id,
        name: template.adhoc ? t('order-custom') : template.name,
        desc: describeTemplate(template),
        isDefault: false,
        template,
      }
    : undefined;
  /** The preview direction's TP/SL conversion anchor (tpslAnchorFor) */
  const tpslAnchor = tpslAnchorFor(previewSide);
  const previewCtx = {
    perp: {
      side: previewSide,
      // The TP/SL preview converts at the same anchor as the server (#977, see
      // perpTpslPreviewAnchor)
      ...(tpslAnchor.price > 0 ? { anchorPrice: tpslAnchor.price } : {}),
      ...(tickSize > 0 ? { tickSize } : {}),
      // ROE is converted at this side's leverage (#924): the order request also
      // carries levFor(side)
      leverage: levFor(previewSide),
      // The qty given is the one **snapped to the step** (what's really
      // submitted), same source as max open/cost; taken per previewSide: under
      // the cost basis long and short order qtys can be two numbers (see
      // orderQtyFor), and this preview is about "what happens if this side is
      // placed".
      // Left empty when no qty is entered; the preview's PnL column is then
      // omitted entirely
      ...(orderQtyFor(previewSide) > 0
        ? { quantity: orderQtyFor(previewSide) }
        : {}),
    },
    fmtPrice: (n: number) => fmtPrice(n, inst?.tickSize),
    // The quote currency follows the contract (USDT for USDT-margined), lining
    // up with "可用 … USDT" (Available … USDT); positives carry an explicit +
    // so signs are distinguishable at a glance in one column
    fmtPnl: (n: number) => `${n >= 0 ? '+' : ''}${fmtCcyAmount(n, quote)}`,
  };
  /**
   * Open long / open short: only in the details Sheet, as a full-row segmented
   * control (the Sheet is full width, so it's easy to hit)
   */
  const previewSideToggle = (
    <span className='flex overflow-hidden rounded-sm border border-input text-[10px]'>
      {(['buy', 'sell'] as const).map((s) => (
        <button
          key={s}
          type='button'
          onClick={() => setPreviewSide(s)}
          className={cn(
            'flex-1 py-1',
            previewSide === s
              ? s === 'buy'
                ? 'bg-up/15 text-up'
                : 'bg-down/15 text-down'
              : 'text-faint hover:text-foreground',
          )}
        >
          {s === 'buy' ? t('perp-open-long') : t('perp-open-short')}
        </button>
      ))}
    </span>
  );

  /**
   * Open estimate (max open / margin / cost). These three used to be printed
   * once each in the open long and open short blocks, yet they're only two
   * numbers when **long/short leverage differs** — a case only under
   * "isolated + hedge mode", and on most accounts the two columns are
   * identical. So: same leverage merges into one column, different leverage
   * splits into "开多 / 开空" (Open long / Open short) columns, framed
   * (fieldset) to show the group describes one thing.
   */
  const estimateBlock = () => {
    const perSide = levFor('buy') !== levFor('sell');
    const long = riskFor('buy');
    const short = riskFor('sell');
    /**
     * These three rows are computed from the qty **snapped to the step** (see
     * riskFor) — i.e. the order really submitted. When entering by "成本"
     * (Cost) it's therefore slightly less than the number entered (the part
     * trimmed onto the grid), and that's exactly the number users should see:
     * enter 90, actually spend 89.28; without explaining the difference, "but
     * I entered 90" becomes a question nobody can answer.
     */
    const costNote =
      qtyUnit === 'cost'
        ? t('perp-based-size-after-aligned-contract-step')
        : undefined;
    const withCostNote = (tip: string) =>
      costNote ? `${tip}${costNote}` : tip;
    // The quote currency follows the contract (USDT for USDT-margined), not
    // `$`: these numbers are read against the "可用 19,430.28 USDT" (Available
    // 19,430.28 USDT) line above, and different units in the two places would
    // force a mental conversion
    const money = (n: number | null | undefined) =>
      n === null || n === undefined ? '—' : fmtCcyAmount(n, quote);
    const cell = (v: string) => (
      <span className='text-right font-mono text-muted-foreground'>{v}</span>
    );
    // With two columns the unit moves into the label: a cell is only 60px, so
    // "0.4861 BTC" would wrap onto two lines, and printing the same unit in
    // both columns is redundant anyway
    const qtyText = (n: number) =>
      n > 0 ? (perSide ? fmtSize(n) : `${fmtSize(n)} ${base}`) : '—';
    const rows = [
      {
        key: 'max',
        label: perSide
          ? t('perp-max-size-v0', { v0: base })
          : t('perp-max-size'),
        // Only needs explaining when long/short leverage differs: the
        // percentage buttons above have a single number, computed at the
        // **smaller** leverage — filling to 100% opens on both sides, at the
        // cost of the higher-leverage side using only part of its allowance.
        // Said here rather than next to the buttons: this row already prints
        // two different max-open figures, so the answer to "why doesn't 100%
        // reach max open" is in the same glance
        tip: perSide
          ? t('perp-long-short-use-different-leverage-so')
          : undefined,
        long: qtyText(maxQtyFor('buy')),
        short: qtyText(maxQtyFor('sell')),
      },
      {
        key: 'margin',
        label: t('perp-margin'),
        tip: perSide
          ? t('perp-margin-locked-order-notional-leverage-shown')
          : t('perp-margin-locked-order-notional-v0-leverage', {
              v0: money(long?.notional),
              leverage: levFor('buy'),
            }),
        long: money(long?.margin),
        short: money(short?.margin),
      },
      {
        // Cost = margin + fees: reporting only margin makes people think
        // available margin just covering it is enough, when the missing fees
        // get the order rejected by the exchange for insufficient balance
        key: 'cost',
        label: t('perp-cost'),
        tip: withCostNote(
          perSide
            ? t('perp-margin-plus-about-0-05-taker')
            : t('perp-margin-v0-plus-roughly-v1-taker', {
                v0: money(long?.margin),
                v1: money(long?.fee),
              }),
        ),
        long: money(long && long.margin + long.fee),
        short: money(short && short.margin + short.fee),
      },
    ];
    return (
      <fieldset className='rounded-md border border-input px-2.5 pb-1.5 text-[11px]'>
        <legend className='px-1 text-[10px] text-faint'>
          {t('perp-order-estimate')}
        </legend>
        {perSide ? (
          <div className='grid grid-cols-[auto_1fr_1fr] items-center gap-x-2 gap-y-1'>
            <span />
            <span className='text-right text-[10px] text-up'>
              {t('perp-open-long')}
            </span>
            <span className='text-right text-[10px] text-down'>
              {t('perp-open-short')}
            </span>
            {rows.map((r) => (
              <Fragment key={r.key}>
                <span className='flex items-center gap-1 text-muted-foreground'>
                  {r.label}
                  {r.tip ? <InfoTip text={r.tip} /> : null}
                </span>
                {cell(r.long)}
                {cell(r.short)}
              </Fragment>
            ))}
          </div>
        ) : (
          <div className='flex flex-col gap-1'>
            {rows.map((r) => (
              <Row
                key={r.key}
                label={r.label}
                value={r.long}
                tone='muted'
                {...(r.tip ? { tip: r.tip } : {})}
              />
            ))}
          </div>
        )}
      </fieldset>
    );
  };

  const directionBlock = (side: 'buy' | 'sell') => {
    const long = side === 'buy';
    const risk = riskFor(side);
    /**
     * Blocks unique to this side: with different long/short leverage max open
     * is per side, and under the cost basis even the order qty itself is two
     * numbers. The shared blocked only blocks when "both sides fail" (see the
     * comment there); the remaining half lands on the button itself. Same
     * criterion source as blocked, not written twice.
     */
    const sideBlocked =
      blockedReason ??
      lossLegsIssueFor(side)?.message ??
      qtySizeIssueFor(side)?.message ??
      qtyCapIssueFor(side)?.message;
    return (
      <div className='flex flex-col gap-1.5'>
        {/* Only the liquidation price remains above the button: max open /
            margin / cost are usually the same number on both sides (always
            equal when leverage is the same), so two blocks side by side would
            print the same three rows twice. They've moved into the "开仓预估"
            (Open estimate) box above, which splits into two columns only when
            leverage differs per side. The liquidation price can't move with
            them: long and short, one high one low, are **always** two
            numbers, and it's exactly the one to look at before pressing this
            button, so the closer to the button the better */}
        {/* No liquidation price under reduce-only: the number is "where the
            position opened by this order would be liquidated", while reducing
            only pushes the existing position's liquidation price further away
            — printing it here is a false alarm */}
        {reducing ? null : (
          <div className='flex flex-col gap-1 text-[11px]'>
            <Row
              label={t('perp-estimated-liquidation-price')}
              value={
                risk ? fmtPrice(risk.liquidationPrice, inst?.tickSize) : '—'
              }
              tone='warning'
              tip={t('perp-rough-estimate-0-5-maintenance-margin')}
            />
          </div>
        )}
        {/* The button always reads direction + leverage: writing the block
            reason into the button would make it look like the button turned
            into a different function. Hard-block reasons go under the
            offending input with the box outlined red; but the soft ones
            ("请输入数量" (Enter qty), "请输入委托价" (Enter order price),
            "正在读取止盈止损策略…" (Loading TP/SL strategies…)) have not a
            word on screen — on mobile that becomes "the button is gray,
            tapping does nothing, no idea why". So the reason hangs on the
            button itself, readable with a tap. */}
        <DisabledHint text={sideBlocked} className='flex flex-col'>
          <button
            type='button'
            onClick={() => submit(side)}
            disabled={Boolean(sideBlocked) || pending}
            className={cn(
              'rounded-md py-2.25 text-center font-bold text-[13px] transition-[filter]',
              // Blocked (no qty etc.) uses the uniform disabled look;
              // submitting is just waiting, so it keeps the solid fill
              sideBlocked
                ? 'disabled-skin'
                : pending
                  ? 'cursor-not-allowed bg-secondary text-muted-foreground'
                  : long
                    ? 'bg-up text-up-foreground hover:brightness-110'
                    : 'bg-down text-down-foreground hover:brightness-110',
            )}
          >
            {/* Under reduce-only the button states the **closing direction**
                (buy = close short) and leverage is no longer printed: this
                order opens nothing, leverage is irrelevant, and printing it
                would only be read as "close at 25x" */}
            {pendingSide === side ? t('auth-submitting') : actionLabel(side)}
          </button>
        </DisabledHint>
      </div>
    );
  };

  /**
   * The "最新价" (Last price) button in the plan order cell: one tap hands the
   * box back to the market (after clearing touched, the effect above
   * immediately fills in the current last price and keeps following).
   * Highlighted while following, gray once taken over — the state itself
   * answers "is it following now".
   */
  const followLastButton = (
    <button
      type='button'
      onClick={() => setPriceTouched(false)}
      className={cn(
        // No tap-h (40px) on touch: it's the tallest thing in this price box
        // and would stretch the whole box to 69px, noticeably taller than the
        // qty box beside it. Instead it looks 24px, with the hit area still
        // spread to 44px by tap-area's pseudo-element — the extra 10px above
        // and below falls into the label row and box spacing, not biting into
        // the qty box
        'tap-area pointer-coarse:min-h-6 shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px]',
        priceTouched
          ? 'border-input text-muted-foreground hover:border-primary hover:text-primary'
          : 'border-primary/60 text-primary',
      )}
    >
      {t('perp-last-price')}
    </button>
  );

  /**
   * The price box's differing props across three shapes (frame, label and
   * error state all come from Field):
   * ① limit family · last price: price-mode dropdown on the left + typable
   *    number + unit suffix; the resume-following entry is the last price in
   *    the middle of the order book (#490), no hint under the box anymore;
   * ② limit family · best price: the same dropdown + ⓘ, the right side
   *    replaced wholesale by the level dropdown, the number in the
   *    explanation line below;
   * ③ the plan order's "触发后委托价" (post-trigger order price): no price mode
   *    to choose (reasons in PerpPriceMode), keeping the original "最新价"
   *    (Last price) button — one tap hands the box back to the market (the
   *    unit is in the label row, so the value row has room for it).
   */
  const priceFieldProps = supportsBbo
    ? {
        prefix: (
          <Select
            value={priceMode}
            onValueChange={(v) => {
              setPriceMode(v as PerpPriceMode);
              // Back to last price = hand the box back to the market: after
              // clearing touched, the effect above immediately fills in the
              // current last price and keeps following (what the old button
              // did)
              if (v === 'last') setPriceTouched(false);
            }}
          >
            {/* The trigger lives **inside** the input box, so it drops its own
                border and background, using only a right divider to separate
                it from the value (same shape as the qty box's basis
                dropdown) */}
            <SelectTrigger
              aria-label={t('perp-price-source')}
              className='tap-area h-auto pointer-coarse:min-h-7 shrink-0 gap-0.5 rounded-none border-0 border-input border-r bg-transparent py-0 pr-1.5 pl-0 text-[11px] text-muted-foreground hover:text-foreground [&_svg]:size-3'
            >
              <span className='flex min-w-0 items-center gap-0.5'>
                <SelectValue />
                {/* Each item has its own explanation: with "价格" (Price) it
                    explains "follows by default, taken over once edited, how
                    to resume following"; with "最优价" (Best price) it
                    explains what each of the four levels is */}
                <InlineInfo text={PRICE_MODE_HINT[priceMode]} />
              </span>
            </SelectTrigger>
            <SelectContent>
              {/* "价格" (Price) rather than "最新价" (Last price): this item is
                  also this cell's label (the label row is gone), and what it
                  expresses is "set your own price, following the last price
                  by default" */}
              <SelectItem value='last'>{t('perp-price')}</SelectItem>
              <SelectItem value='bbo'>{t('perp-bbo')}</SelectItem>
            </SelectContent>
          </Select>
        ),
        ...(bboMode
          ? {
              hint: bboHint,
              control: (
                <Select
                  value={bboRef}
                  onValueChange={(v) => setBboRef(v as PerpBboRef)}
                >
                  {/* Replaces the input, hence right-aligned with the same font
                      size as the value: the cell still reads "价格：对手价 1"
                      (Price: opponent 1), only the value isn't a number */}
                  <SelectTrigger
                    aria-label={t('perp-bbo-level')}
                    className='h-auto pointer-coarse:min-h-7 w-full min-w-0 justify-end gap-1 rounded-none border-0 bg-transparent px-0 py-0 text-[13px] text-foreground [&_svg]:size-3.5'
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PERP_BBO_REFS.map((r) => (
                      <SelectItem key={r} value={r}>
                        {BBO_REF_LABEL[r]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ),
            }
          : {
              /**
               * Unlike the plan order, no permanent "最新价" (Last price) button
               * in the box: this cell's value row already has the price-mode
               * dropdown + unit, and on mobile the panel is only half the
               * screen wide (≈186px); one more button would leave the input
               * 13px. The resume-following entry is the last price in the
               * middle of the order book (#490), and no hint appears under the
               * box after a price edit either (#452 once added one, duplicating
               * the order book)
               */
              suffix: quote,
            }),
      }
    : { unit: quote, action: followLastButton };

  return (
    <div
      style={padBottom > 0 ? { paddingBottom: padBottom } : undefined}
      className='overflow-hidden rounded-lg border border-input bg-card'
    >
      {orderConfirm ? (
        <ModalSheet onClose={() => setOrderConfirm(null)} className='md:w-100'>
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('confirm-order-title')}
            </div>
            <ConfirmDetail rows={confirmRows(orderConfirm)} />
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setOrderConfirm(null)}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm'
              >
                {t('order-cancel')}
              </button>
              <button
                type='button'
                onClick={() => {
                  const side = orderConfirm;
                  setOrderConfirm(null);
                  doSubmit(side);
                }}
                className={cn(
                  'flex-1 rounded-lg py-2.5 font-bold text-sm hover:brightness-110',
                  orderConfirm === 'buy'
                    ? 'bg-up text-up-foreground'
                    : 'bg-down text-down-foreground',
                )}
              >
                {actionLabel(orderConfirm)}
              </button>
            </div>
          </div>
        </ModalSheet>
      ) : null}
      {/* Open / Close */}
      <div className='flex gap-1 p-2 pb-0'>
        {(['open', 'close'] as const).map((m) => (
          <button
            key={m}
            type='button'
            onClick={() => setMode(m)}
            className={cn(
              'tap-h flex-1 rounded-full py-1.75 text-center text-[13px] transition-colors',
              mode === m
                ? m === 'open'
                  ? 'bg-up font-bold text-up-foreground'
                  : 'bg-secondary font-bold text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {m === 'open' ? t('perp-entry') : t('positions-close')}
          </button>
        ))}
        {/* Trade settings: at the right end of the tab row, present in both
            open and close modes */}
        <PerpTradeSettingsButton />
      </div>

      {/* The read-only Key gate sits above both tabs: neither open nor close
          can be sent, so switching tabs shouldn't make it disappear */}
      {noTradePermission ? <TradePermissionGate exchange={exchange} /> : null}

      {mode === 'close' ? (
        <ClosePane
          exchange={exchange}
          symbol={symbol}
          base={base}
          markPrice={markPrice || lastPrice}
          blockedReason={
            noTradePermission ? NO_TRADE_PERMISSION_REASON : undefined
          }
        />
      ) : (
        <div className='flex flex-col gap-2 p-2'>
          {/* Margin mode + leverage */}
          <div className='grid grid-cols-2 gap-1.5'>
            <Select
              value={marginMode}
              onValueChange={(v) => setMarginMode(v as PerpMarginMode)}
            >
              <SelectTrigger
                className={cn(
                  'w-full justify-between px-2.5 text-xs',
                  fieldError('margin') && 'border-destructive',
                )}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='cross'>{t('positions-cross')}</SelectItem>
                <SelectItem value='isolated'>
                  {t('positions-isolated')}
                </SelectItem>
              </SelectContent>
            </Select>
            {/* Leverage isn't a dropdown: the values are integers 1..the
                contract's cap (up to 150 for Bitget BTC); enumerating options
                can't list them all and would hard-code the cap in the
                frontend. It opens a dialog with a slider, the cap taken
                directly from maxLeverage of /perps/instrument. */}
            <button
              type='button'
              onClick={() => {
                setLeverageOpen(true);
                // A 60s staleTime means the position mode fetched at mount
                // (whether long/short leverage is separate) may be stale — a
                // common case is the user just switched from hedge to net mode
                // in the exchange's own app/web, so force a fresh request here
                // instead of waiting for the cache to expire
                void leverageQ.refetch();
              }}
              aria-haspopup='dialog'
              aria-label={t('perp-adjust-leverage-long-v0-x-short', {
                v0: leverage.long,
                v1: leverage.short,
              })}
              className='flex pointer-coarse:min-h-9 w-full items-center justify-between gap-2 whitespace-nowrap rounded-md border border-input bg-card px-2.5 py-1.5 font-mono text-primary text-xs outline-none hover:border-primary focus-visible:border-primary'
            >
              {/* When the sides differ both numbers must show: showing only one
                  would open the other side's position at a leverage never
                  shown on screen. This cell is only half width and the
                  "（多 / 空）" (long / short) suffix would be clipped — the
                  order (long first) is left to the two adjacent buttons, which
                  already read "开多 25x" (Open long 25x) and "开空 8x" (Open
                  short 8x); screen readers read the aria-label */}
              {leverage.long === leverage.short
                ? `${leverage.long}x`
                : `${leverage.long}x / ${leverage.short}x`}
              <SlidersHorizontal size={13} className='text-muted-foreground' />
            </button>
          </div>
          {fieldError('margin') ? (
            <div className='text-[10px] text-destructive leading-snug'>
              {fieldError('margin')}
            </div>
          ) : null}

          {/* Order type (four categories: limit / market / advanced limit /
              plan order) */}
          <Select
            value={kind}
            onValueChange={(v) => {
              setKind(v as OrderKind);
              if (v === 'plan') setPlanNoticeOpen(true);
            }}
          >
            <SelectTrigger className='w-full justify-between px-2.5 text-xs'>
              <span className='flex min-w-0 items-center gap-1.5'>
                <SelectValue />
                <InlineInfo
                  text={ORDER_KINDS.find((k) => k.value === kind)?.hint ?? ''}
                />
              </span>
            </SelectTrigger>
            <SelectContent>
              {ORDER_KINDS.map((k) => (
                <SelectItem key={k.value} value={k.value}>
                  {k.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Advanced limit: execution constraint (TIF). The explanation of
              how it works goes into the ⓘ on the trigger — read the same way
              as the order-type cell, and avoids another permanent line of
              small text under the dropdown */}
          {kind === 'advanced' ? (
            <Select value={tif} onValueChange={(v) => setTif(v as typeof tif)}>
              <SelectTrigger className='w-full justify-between px-2.5 text-xs'>
                <span className='flex min-w-0 items-center gap-1.5'>
                  <SelectValue />
                  <InlineInfo
                    text={TIF_OPTIONS.find((o) => o.value === tif)?.hint ?? ''}
                  />
                </span>
              </SelectTrigger>
              <SelectContent>
                {TIF_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}

          {/* Order TTL: number + unit-suffix dropdown (same shape as the
              option pro cell). The unit dropdown goes through `action`, not
              `suffix`: suffix only takes a string; and also passing `prefix`
              is **required** — `Field`'s root is a div only when one of
              prefix/suffix/control is present, otherwise the whole box is a
              <label>, and clicks on the dropdown trigger would be forwarded to
              the input, stealing focus (see the note inside Field).
              The explanation text no longer sits permanently under the box —
              it's in the ⓘ, read on hover/tap, leaving the saved line for
              other fields. The prefix is plain text, not a <label>, so an
              onClick forwards focus, otherwise tapping the word "有效期" (TTL)
              does nothing. */}
          {usesTtl ? (
            <Field
              label={t('option-order-lifetime')}
              prefix={
                // biome-ignore lint/a11y/noStaticElementInteractions: purely forwards clicks to the real input below (equivalent to a native <label>); keyboard reachability is the input's own tab order
                // biome-ignore lint/a11y/useKeyWithClickEvents: same as above; no separate keyboard interaction
                <span
                  className='flex shrink-0 cursor-text items-center gap-0.5 whitespace-nowrap text-[11px] text-muted-foreground'
                  onClick={() => ttlInputRef.current?.focus()}
                >
                  {t('perp-expiry')}
                  <InlineInfo text={ttlHint} />
                </span>
              }
              value={ttlInput}
              onChange={(v) => {
                // Drop a non-matching keystroke entirely rather than clearing:
                // one wrong key shouldn't wipe out the number already entered
                if (TTL_INPUT_RE.test(v)) setTtlInput(v);
              }}
              placeholder={t('option-unlimited')}
              inputRef={ttlInputRef}
              inputClassName='text-right placeholder:text-[11px]'
              cursorToEndOnFocus
              action={
                <Select
                  value={ttlUnit}
                  onValueChange={(v) => setTtlUnit(v as TtlUnit)}
                >
                  <SelectTrigger className='h-auto shrink-0 border-none bg-transparent px-1 py-0.5 font-medium text-[11px] text-primary shadow-none hover:brightness-108 focus:ring-0'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align='end'>
                    <SelectItem value='min'>{t('option-minutes')}</SelectItem>
                    <SelectItem value='hour'>{t('option-hours')}</SelectItem>
                  </SelectContent>
                </Select>
              }
              error={fieldError('ttl')}
            />
          ) : null}

          {/* When the account can't be read, sits right by the "可用"
              (Available) row: that row will be a —, with the reason right
              above it, so users needn't guess whether the — means unbound or
              no money. Read-only Key is the exception: it's already pinned at
              the top of the panel, and repeating it here is noise */}
          {accountError && !noTradePermission ? (
            <div className='rounded-md border border-warning/40 px-2.5 py-1.5 text-[10px] text-warning leading-snug'>
              <ReadError code={accountError} exchange={exchange} />
            </div>
          ) : null}

          <div className='text-[11px]'>{availableRow}</div>

          {/* Plan order: trigger price + trigger price type + execution
              mode */}
          {kind === 'plan' ? (
            <>
              <div className='grid grid-cols-[minmax(0,1fr)_auto] gap-1.5'>
                <Field
                  label={t('positions-trigger-price')}
                  value={triggerPrice}
                  onChange={setTriggerPrice}
                  unit={quote}
                  placeholder={fmtPrice(lastPrice, inst?.tickSize)}
                  error={fieldError('trigger')}
                />
                <Select
                  value={triggerSource}
                  onValueChange={(v) =>
                    setTriggerSource(v as PerpPlanTriggerSource)
                  }
                >
                  <SelectTrigger className='h-full justify-between px-2.5 text-xs'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='mark'>
                      {perpPlanTriggerSourceLabel('mark')}
                    </SelectItem>
                    <SelectItem value='last'>
                      {perpPlanTriggerSourceLabel('last')}
                    </SelectItem>
                    {/* Index price: on unsupported exchanges it's grayed out
                        with the reason stated, rather than hidden — a hidden
                        option would "appear out of nowhere" when the user
                        switches exchanges and back, which looks broken */}
                    <SelectItem
                      value='index'
                      disabled={Boolean(indexTriggerBlocked)}
                    >
                      {perpPlanTriggerSourceLabel('index')}
                      {indexTriggerBlocked
                        ? t('option-reason', { reason: indexTriggerBlocked })
                        : ''}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {/* Each execution mode's explanation goes into the ⓘ on its tab
                  (previously a permanent line of small text under the tabs,
                  which only covered the trigger-direction rule both share):
                  the explanation travels with what it explains, so readers
                  needn't first guess which tab the line is about */}
              <div className='flex rounded-md border border-input bg-background p-0.5 text-[11px]'>
                {(['market', 'limit'] as const).map((e) => (
                  <button
                    key={e}
                    type='button'
                    onClick={() => setPlanExecution(e)}
                    className={cn(
                      // On mobile each tab is only 90px: once the ⓘ is in,
                      // "触发后市价" (Market after trigger) would wrap onto two
                      // lines, so tighten padding and pin it to no-wrap
                      'flex flex-1 items-center justify-center gap-0.5 whitespace-nowrap rounded px-1 py-1',
                      planExecution === e
                        ? 'bg-secondary font-semibold text-foreground'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {e === 'market'
                      ? t('perp-market-after-trigger')
                      : t('perp-limit-after-trigger')}
                    <InlineInfo
                      text={
                        e === 'market'
                          ? t('perp-once-price-reaches-trigger-order-fills')
                          : t('perp-once-price-reaches-trigger-limit-order')
                      }
                    />
                  </button>
                ))}
              </div>
            </>
          ) : null}

          {/* Price (shared by limit / advanced limit / the plan order's
              post-trigger limit). For the price-mode dropdown on the left and
              the shape differences on the right see priceFieldProps */}
          {needsPrice ? (
            <Field
              label={
                kind === 'plan'
                  ? t('perp-order-price-after-trigger')
                  : t('perp-price')
              }
              value={price}
              onChange={(v) => {
                // Once edited by hand the box belongs to the user and the
                // market stops writing into it (see the effect above)
                setPriceTouched(true);
                setPrice(v);
              }}
              placeholder={fmtPrice(lastPrice, inst?.tickSize)}
              error={fieldError('price')}
              {...priceFieldProps}
            />
          ) : kind === 'market' ? (
            <div className='rounded-md border border-input border-dashed px-2.5 py-2 text-[11px] text-muted-foreground'>
              {tNodes(
                'perp-fills-immediately-against-opposing-quote-reference',
                {
                  v0: (
                    <span className='font-mono text-foreground'>
                      {fmtPrice(lastPrice, inst?.tickSize)}
                    </span>
                  ),
                },
              )}
            </div>
          ) : null}

          {/* Qty: the left dropdown picks the basis (it's also this row's
              label), the right suffix is the unit */}
          <Field
            label={qtyBasisLabel}
            value={qty}
            onChange={(v) => {
              // Decimals follow this basis's step (BTC step 0.0001 → at most
              // 4): extra digits wouldn't error but would be silently trimmed
              // by floorToStep on submit, so the number entered wouldn't
              // match the qty sent. Amount bases (notional / cost) are fixed at two,
              // see perpQtyUnitDecimals
              if (qtyInputRe.test(v)) setQty(v);
            }}
            placeholder='0'
            error={fieldError('qty')}
            inputTip={
              lossUnit
                ? t('perp-loss-qty-tip-v0-v1-v2', {
                    v0: `${defaultLoss} ${quote}`,
                    v1: stopPctText(stopPct),
                    v2: rewardRisk,
                  })
                : undefined
            }
            suffix={perpQtyUnitLabel(qtyUnit, { base, quote })}
            prefix={
              <Select
                value={qtyUnit}
                onValueChange={(v) => changeQtyUnit(v as PerpQtyUnit)}
              >
                {/* The trigger lives **inside** the input box, so it drops its
                    own border and background, using only a right divider to
                    separate it from the value; wrapping it in a border would
                    distort this row */}
                <SelectTrigger
                  aria-label={t('perp-order-basis')}
                  // On touch, don't take SelectTrigger's base min-h-9: it lives
                  // inside the input box, and 36px would stretch the row to
                  // 54px (taller than the margin/leverage dropdowns beside
                  // it). It looks 28px, with tap-area's pseudo-element
                  // restoring a 44px hit area
                  className='tap-area h-auto pointer-coarse:min-h-7 shrink-0 gap-0.5 rounded-none border-0 border-input border-r bg-transparent py-0 pr-1.5 pl-0 text-[11px] text-muted-foreground hover:text-foreground [&_svg]:size-3'
                >
                  {/* Shows the **basis** (qty/cost) rather than the selected
                      item itself: the concrete unit is already the suffix at
                      the row's end, and the same word in two places is just
                      repetition.
                      Basis explanation + conversion go into the ⓘ (same shape
                      as the price box); previously a permanent line under
                      the box */}
                  <span className='flex min-w-0 items-center gap-0.5'>
                    {qtyBasisLabel}
                    <InlineInfo text={qtyNotes ?? ''} />
                  </span>
                </SelectTrigger>
                <SelectContent>
                  {/* The split between the two groups is two ordering mental
                      models: ordering by qty, changing leverage only changes
                      cost; ordering by cost, changing leverage only changes
                      position size */}
                  <SelectGroup>
                    <SelectLabel>{t('perp-order-size')}</SelectLabel>
                    {qtyUnits
                      .filter((u) => !isPerpMoneyUnit(u))
                      .map((u) => (
                        <SelectItem key={u} value={u}>
                          {perpQtyUnitLabel(u, { base, quote })}
                        </SelectItem>
                      ))}
                  </SelectGroup>
                  <SelectSeparator />
                  <SelectGroup>
                    <SelectLabel>
                      {tNodes('perp-order-cost-quote', { quote })}
                    </SelectLabel>
                    <SelectItem value='cost'>{quote}</SelectItem>
                  </SelectGroup>
                  {qtyUnits.includes('loss') ? (
                    <>
                      <SelectSeparator />
                      <SelectGroup>
                        <SelectLabel>
                          {tNodes('perp-order-loss-quote', { quote })}
                        </SelectLabel>
                        <SelectItem value='loss'>
                          {`${t('perp-loss-amount')} ${quote}`}
                        </SelectItem>
                      </SelectGroup>
                    </>
                  ) : null}
                </SelectContent>
              </Select>
            }
          />
          <div className='grid grid-cols-4 gap-1'>
            {QTY_PERCENTS.map((p) => (
              <button
                key={p}
                type='button'
                disabled={!(maxQty > 0)}
                onClick={() => setQty(qtyValueInUnit((maxQty * p) / 100))}
                // A row of adjacent chips can only get hit area from their own
                // height (tap-area's pseudo-element would make neighbors
                // overlap); 28px is the compromise between "hittable" and "not
                // eating layout"; each is still 80px wide, so the miss risk is
                // mainly vertical
                className='pointer-coarse:min-h-7 rounded border border-input py-0.75 text-[10px] text-muted-foreground hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-40'
              >
                {p}%
              </button>
            ))}
          </div>

          {/* Loss unit (#1972 / #1974): the order carries the stop at the
              trade settings' stop percent and the TP at the reward:risk, so
              the strategy dropdown is hidden and this row stands in its
              place — the two settings and the way to change them.
              What they work out to per side (a long's stop is below, a
              short's above, leverage may differ) sits behind the ⓘ: laid
              flat it was four lines of small print under the size box, more
              than the rest of the form's notes put together (user,
              2026-12-04). Nothing is lost from the page by folding it: a
              side that can't be ordered says why on its own button, a reason
              shared by both sides is the size box's error, and the confirm
              dialog lists the stop and TP again */}
          {lossUnit ? (
            <div className='flex pointer-coarse:min-h-9 items-center justify-between gap-2 rounded-md border border-input bg-card px-2.5 py-1.5 text-xs'>
              <span className='flex min-w-0 items-center gap-1'>
                <span className='truncate'>
                  {t('perp-quick-loss-note-v0-v1', {
                    v0: stopPctText(stopPct),
                    v1: rewardRisk,
                  })}
                </span>
                <InfoTip
                  adjacent
                  text={
                    <span className='flex flex-col gap-1'>
                      {lossHintLines.map((line) => (
                        <span key={line}>{line}</span>
                      ))}
                    </span>
                  }
                />
              </span>
              <button
                type='button'
                aria-label={t('perp-loss-edit-stop-pct-reward-risk')}
                onClick={() => setStopPctSettingsOpen(true)}
                className='tap-h shrink-0 text-primary hover:underline'
              >
                {t('perp-loss-edit')}
              </button>
            </div>
          ) : (
            <>
              {/* TP/SL strategy. An ⓘ follows the selected strategy name: the
                  compact preview shows only "legs + trigger prices", while
                  breakeven/activation/execution live in "详情" (Details) on the
                  preview block's last line, which is below the order button —
                  someone wanting the full picture right after picking a strategy
                  shouldn't have to hunt for it. Both entries open the same Sheet
                  (see TpslTemplateDetailSheet) */}
              <Select
                value={templateId}
                disabled={reducing}
                onValueChange={(v) => {
                  // "止盈止损策略管理" (Manage TP/SL strategies) isn't a
                  // strategy: go to the strategy management page, keeping the
                  // current choice
                  if (v === TEMPLATE_MANAGE_ID)
                    void navigate('/sl-tp-templates', {
                      state: breadcrumbState({
                        label: t('order-contract'),
                        to: '/perps',
                      }),
                    });
                  // "自定义…" (Custom…) isn't a strategy either: the built one
                  // is selected only after confirming the dialog; canceling
                  // keeps the current choice
                  else if (v === TEMPLATE_ADHOC_ID) setAdhocOpen(true);
                  else setTemplateChoice(v);
                }}
              >
                <SelectTrigger
                  className={cn(
                    'w-full justify-between px-2.5 text-xs',
                    fieldError('template') && 'border-destructive',
                  )}
                >
                  {/* Strategy name and ⓘ are grouped: the trigger is
                      justify-between, and ungrouped its three children would be
                      spread evenly with the ⓘ drifting to the middle, while it
                      should hug the name */}
                  <span className='flex min-w-0 items-center gap-2'>
                    <SelectValue placeholder={t('perp-tp-sl')} />
                    {/* The per-leg preview (trigger prices, execution, the long
                        breakeven sentence) goes wholesale into this Sheet and no
                        longer sits on the panel — the ⓘ is its only entry, so it
                        shows on both wide and narrow screens.
                        It lives **inside** the trigger (a <button>), so:
                        ① it's a span, not a button — button-in-button is invalid
                           HTML;
                        ② Radix's dropdown opens on pointerdown, which must be
                           stopped at this layer, otherwise tapping ⓘ pops the
                           dropdown too;
                        ③ no tap-area — a 44px pseudo-element would cover much of
                           the trigger and steal the more common "open dropdown"
                           action, so only its own padding is used.
                        The keyboard path isn't here (tabIndex -1): the "详情"
                        (Details) button on the preview block's last line is the
                        same entry, reachable by Tab */}
                    {previewTemplateOption ? (
                      // biome-ignore lint/a11y/useSemanticElements: the outside is already a <button> (Radix trigger); a second can't nest
                      // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard uses the "详情" (Details) button, see above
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
                <SelectContent>
                  {/* Layout (fixed head and tail, scrolling middle) in
                      TemplateSelectBody, shared by the three order panels */}
                  <TemplateSelectBody
                    head={
                      <SelectItem value='none'>{t('perp-no-tp-sl')}</SelectItem>
                    }
                    adhocId={adhoc?.template.id}
                  >
                    {perpTemplates.map((tpl) => {
                      const reason = perpTemplateUnusableReason(tpl);
                      return (
                        <SelectItem
                          key={tpl.id}
                          value={tpl.id}
                          disabled={Boolean(reason)}
                        >
                          {tpl.name}
                          {reason ? t('option-reason', { reason }) : ''}
                        </SelectItem>
                      );
                    })}
                  </TemplateSelectBody>
                </SelectContent>
              </Select>
              {fieldError('template') ? (
                <div className='text-[10px] text-destructive leading-snug'>
                  {fieldError('template')}
                </div>
              ) : null}
              {!reducing && unusableDefault && templateChoice === null ? (
                <div className='text-[10px] text-warning leading-snug'>
                  {tNodes('perp-default-strategy-v0-v1-so-not', {
                    v0: unusableDefault.name,
                    v1: perpTemplateUnusableReason(unusableDefault),
                  })}
                </div>
              ) : null}
            </>
          )}
          {/* Platform carrier note (plan §7): one inline line of small text,
              no dialog — it manages expectations for this order, not a
              decision needing the user's confirmation. Neutral color (not
              warning): the protection will be attached, just on Hoko's side
              and one sync cycle later; painting it as a warning would make
              users think something went wrong. */}
          {planTpslCarrier === 'platform' ? (
            <div className='text-[10px] text-muted-foreground leading-snug'>
              {PERP_PLAN_PLATFORM_TPSL_HINT}
            </div>
          ) : null}
          {/* Reduce-only. Shown only on accounts that can use it (see
              canReduceOnly) — in hedge mode direction itself distinguishes
              open from close, leaving no place for this checkbox.
              The text is underlined and shows an explanation on hover / touch
              tap: it's a trading semantic rather than a toggle label, and the
              explanation is much longer than the label; a permanent line of
              small text would crowd this column.
              The explanation's trigger is a <button>, not a span: ① keyboard
              can Tab to it (a span can't); ② it's **interactive content**
              inside the label, which by HTML label activation rules doesn't
              forward clicks to the checkbox — someone reading the explanation
              won't tick reduce-only by accident. */}
          {canReduceOnly ? (
            <label className='flex pointer-coarse:min-h-9 w-fit cursor-pointer items-center gap-2 py-0.5 text-xs'>
              <input
                type='checkbox'
                checked={reduceOnly}
                onChange={(e) => setReduceOnly(e.target.checked)}
                className='size-3.5 accent-primary'
              />
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type='button'
                    className='cursor-help underline decoration-faint decoration-dotted underline-offset-2'
                  >
                    {t('order-reduce-only')}
                  </button>
                </TooltipTrigger>
                <TooltipContent
                  side='top'
                  align='start'
                  className='max-w-64 leading-relaxed'
                >
                  {t('perp-reduce-only-order-can-only-decrease')}
                </TooltipContent>
              </Tooltip>
            </label>
          ) : null}
          {/* Why the TP/SL dropdown above is grayed out. Placed **right
              below** the checkbox rather than next to the dropdown: cause
              above, effect below, so readers needn't reason backwards. A
              silent gray dropdown just makes users think the panel is broken;
              this is also the only answer to "I ticked reduce-only, where did
              my default protection strategy go" */}
          {/* Small-position hint: levels where ratio × this order's qty is
              below the minimum executable qty get rounded up to it by engine
              on trigger (not dropped, see perpSubLotStages) — the user set 5%,
              but 1 lot gets closed. Recomputed whenever qty changes, shown
              only with a strategy selected and the qty snapped */}
          {!reducing && subLotStages.length > 0 ? (
            <div className='text-pretty text-[10px] text-warning leading-snug'>
              {t('tpsl-order-size-qty-base-stages-would', {
                qty: fmtSize(sharedOrderQty),
                base,
                stages: subLotStages
                  .map((s) => `${s.label}（${s.ratio}%）`)
                  .join('、'),
                min: fmtSize(Math.max(minSize, lotSize)),
                base_: base,
                min_: fmtSize(Math.max(minSize, lotSize)),
                base__: base,
              })}
            </div>
          ) : null}
          {reducing ? (
            <div className='text-[10px] text-faint leading-snug'>
              {t('perp-reduce-only-orders-carry-no-take')}
            </div>
          ) : null}
          {adhocOpen ? (
            <PerpAdhocTpslDialog
              exchange={exchange}
              symbol={symbol}
              tick={inst?.tickSize}
              anchor={tpslAnchor.price}
              // Given by the same set of branches as tpslAnchor.price (Issue
              // #464 / #977), see perpTpslPreviewAnchor
              anchorLabel={
                tpslAnchor.from === 'order'
                  ? t('order-order-price')
                  : tpslAnchor.from === 'trigger'
                    ? t('positions-trigger-price')
                    : tpslAnchor.from === 'bbo'
                      ? t('perp-bbo')
                      : tpslAnchor.from === 'mark'
                        ? t('order-mark-price')
                        : t('perp-last-price')
              }
              leverage={levFor(previewSide)}
              qty={orderQtyFor(previewSide)}
              side={previewSide}
              sideToggle={previewSideToggle}
              initial={adhoc ?? undefined}
              onConfirm={(next) => {
                setAdhoc(next);
                setTemplateChoice(next.template.id);
                setAdhocOpen(false);
              }}
              onClose={() => setAdhocOpen(false)}
            />
          ) : null}
          {stopPctSettingsOpen ? (
            <PerpTradeSettingsDialog
              initialTab='presets'
              onClose={() => setStopPctSettingsOpen(false)}
            />
          ) : null}
          {tpslDetailOpen && previewTemplateOption ? (
            <TpslTemplateDetailSheet
              option={previewTemplateOption}
              ctx={previewCtx}
              toolbar={previewSideToggle}
              onClose={() => setTpslDetailOpen(false)}
            />
          ) : null}
          {planNoticeOpen ? (
            <PlanOrderNoticeDialog onClose={() => setPlanNoticeOpen(false)} />
          ) : null}
          {leverageOpen && exchange !== undefined ? (
            <PerpLeverageDialog
              accountId={tradeAccountId}
              exchange={exchange}
              symbol={symbol}
              marginMode={marginMode}
              value={leverage}
              /*
               * Whether sides can be split is decided by the server per
               * exchange; **no guessing before it's read** (absent = still
               * reading, the dialog shows a placeholder). Switching margin mode
               * changes the queryKey, and data is empty for that half second —
               * guessing "can't split" would show an isolated hedge-mode
               * account a single shared leverage on open, and users would
               * think "why can't isolated split".
               * Only when read but valueless (invalid Key, the exchange has no
               * such read) does it fall to false: then a value identical on
               * both sides is submitted, which any mode can store.
               */
              perSide={
                leverageQ.isPending
                  ? undefined
                  : leverageQ.data?.perSide === true
              }
              perSideKnown={leverageQ.data?.perSide !== undefined}
              maxLeverage={maxLeverage}
              availableMargin={available}
              price={effectivePrice}
              // Same definition as maxOpenLocalArgs (perpLocalMaxOpen): plan
              // orders carry no mark price (the anchor is the trigger price)
              {...(kind !== 'plan' && markPrice > 0 ? { markPrice } : {})}
              marketOrder={marketExecution}
              quantity={sharedOrderQty}
              base={base}
              tickSize={inst?.tickSize}
              lotSize={lotSize}
              qtyDp={qtyDp}
              onConfirm={(next) => {
                setLeverage(next);
                setLeverageTouched(true);
                setLeverageOpen(false);
              }}
              onClose={() => setLeverageOpen(false)}
            />
          ) : null}

          {modeBlocked && eligibility ? (
            // Until the account-mode gate is cleared, offering the order button
            // would only earn a misleading rejection code
            <AccountModeGate exchange={exchange} eligibility={eligibility} />
          ) : (
            // The block reason isn't stated here: it's already under **the
            // offending input**, with the box outlined red
            <div className='mt-0.5 flex flex-col gap-3'>
              {/* Omitted entirely under reduce-only: max open / margin / cost
                  are all about "how much margin this order ties up", and
                  reducing ties up nothing. Keeping it would only have people
                  judge whether they can close by numbers unrelated to this
                  order */}
              {reducing ? null : estimateBlock()}
              {exchange !== undefined ? (
                <TradeNoteOrderEntry
                  doc={noteDraft.doc}
                  onChange={noteDraft.set}
                  subtitle={displaySymbol(symbol)}
                />
              ) : null}
              {directionBlock('buy')}
              {directionBlock('sell')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
